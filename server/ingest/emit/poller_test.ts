import "../../helpers/temporal_polyfill.ts";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const assertEquals = assert.deepStrictEqual;
const assertStrictEquals = assert.strictEqual;
import { InMemoryStorage } from "../../storage/memory.ts";
import { parseEmitText } from "./parse.ts";
import { pollIncidentsFromEmitApi } from "./poll.ts";
import {
  buildEmitPortGapUrl,
  buildEmitTagPassGapUrl,
  createNodeEmitTransport,
  EmitHttpError,
  type EmitTransport,
  FetchEmitTransport,
  findPortMessageIdGaps,
  findTagPassMessageIdGaps,
  formatEmitError,
  normalizeNextRequest,
  parseEmitCursorF,
  pollEmitIncidents,
  sleep,
} from "./poller.ts";
import {
  extractNsFromEmit,
  extractPlainDateTime,
  gateSignalFromEmit,
  tagSignalFromEmit,
  timeSignalFromEmit,
} from "./to_time_signal.ts";
import type {
  EmitIncident,
  EmitIncidentApiV1,
  EmitPortMessage,
  EmitTagMessage,
  EmitUnitStatus,
} from "./types.ts";

const makeUnitStatus = (serial = 876200564): EmitUnitStatus => ({
  SerialNumber: serial,
  FirstIncidentNumberToday: 1,
  NextIncidentNumber: 2,
  TimeOnUnit: "12:00:00",
  PostCode: 248,
  OperationMode: 0,
  BatteryVoltage: 12.5,
  ChargerVoltage: 0,
  IsCharging: false,
  BattMilliAmps: 100,
  BattPercent: null,
  HardwareFamily: "ECU",
  HardwareType: 1,
  SoftwareType: 1,
  SoftwareVersion: "1.0",
  IsTurningOff: false,
  LoopType: "A",
  Loop1Status: "OK",
  Loop2Status: "OK",
  RadioStatus: 1,
  MobileSignalQuality: 80,
  LastMessageReceived: new Date("2026-02-08T12:00:00Z"),
});

const makeTagIncident = (
  id: number,
  incidentNumber: number,
  serial = 876200564,
  tag = 112,
  time = "12:05:19.751",
): EmitIncident => ({
  MessageType: "TagPassMessage",
  OriginalMessage:
    `!${id}\tY${serial}\tBM\tE${time}\tT01:55:48.373\tD 02-14\tN${tag}\tC248\tO0\tM${incidentNumber}\tz2026-02-08 12:05:19\t`,
  Id: id,
  UnitId: serial,
  IncidentTimeStamp: time,
  TransponderNumber: tag,
  PostCode: 248,
  IncidentNumber: incidentNumber,
  ServerTimeStamp: "2026-02-08T12:05:19",
});

const makePage = (
  incidents: EmitIncident[],
  nextRequest: string,
  nextSet = "set-1",
  serial = 876200564,
): EmitIncidentApiV1 => ({
  Incidents: incidents,
  UnitStatus: makeUnitStatus(serial),
  NextRequest: nextRequest,
  NextSet: nextSet,
});

test("poller advances relative NextRequest, backs off on unchanged/empty NextRequest, and handles empty Incidents", async () => {
  const storage = new InMemoryStorage();
  const serial = 876200564;
  const requestedUrls: string[] = [];
  const sleepDurations: number[] = [];
  const seenEvents: Array<{ id: number; inserted: boolean }> = [];

  const inc1 = makeTagIncident(101, 1, serial, 501);
  const inc2 = makeTagIncident(102, 2, serial, 502);

  const pages: Array<EmitIncidentApiV1> = [
    // Page 1: advances with relative path
    makePage([inc1], `/v1/incidents/${serial}?Next=2`, "set-2", serial),
    // Page 2: advances with relative query-only NextRequest
    makePage([inc2], `?Next=3`, "set-3", serial),
    // Page 3: unchanged NextRequest & empty Incidents -> backoff
    makePage([], `https://api.emit.se/v1/incidents/${serial}?Next=3`, "set-3", serial),
    // Page 4: unchanged again -> backoff grows
    makePage([], `https://api.emit.se/v1/incidents/${serial}?Next=3`, "set-3", serial),
    // Page 5: empty NextRequest -> backoff grows up to maxWaitMs
    makePage([], "", "set-3", serial),
  ];

  const transport: EmitTransport = {
    fetchPage(url: string) {
      requestedUrls.push(url);
      const page = pages.shift();
      if (!page) throw new Error(`Unexpected fetch for ${url}`);
      return Promise.resolve(page);
    },
  };

  const stats = await pollEmitIncidents({
    serial,
    storage,
    transport,
    minDate: "2026-02-08T11:00:00",
    initialWaitMs: 100,
    maxWaitMs: 350,
    backoffFactor: 2,
    maxPages: 5,
    sleepFn: (ms) => {
      sleepDurations.push(ms);
      return Promise.resolve();
    },
    onIncident: ({ incident, inserted }) => {
      seenEvents.push({ id: incident.Id, inserted });
    },
  });

  assertEquals(requestedUrls, [
    `https://api.emit.se/v1/incidents/${serial}?MinDate=2026-02-08T11%3A00%3A00`,
    `https://api.emit.se/v1/incidents/${serial}?Next=2`,
    `https://api.emit.se/v1/incidents/${serial}?Next=3`,
    `https://api.emit.se/v1/incidents/${serial}?Next=3`,
    `https://api.emit.se/v1/incidents/${serial}?Next=3`,
  ]);

  // Page 1 changed -> 100ms, Page 2 changed -> 100ms,
  // Page 3 unchanged -> 200ms, Page 4 unchanged -> min(400, 350)=350ms,
  // Page 5 stops at maxPages before sleeping.
  assertEquals(sleepDurations, [100, 100, 200, 350]);
  assertEquals(seenEvents, [
    { id: 101, inserted: true },
    { id: 102, inserted: true },
  ]);
  assertEquals(stats.polls, 5);
  assertEquals(stats.successfulPages, 5);
  assertEquals(stats.incidentsSeen, 2);
  assertEquals(stats.incidentsInserted, 2);
  assertEquals(stats.stoppedReason, "max_pages");
  assertEquals(
    stats.currentUrl,
    `https://api.emit.se/v1/incidents/${serial}?Next=3`,
  );

  const cp = await storage.getPollCheckpoint(serial);
  assert(cp !== null);
  assertEquals(cp.nextRequest, `https://api.emit.se/v1/incidents/${serial}?Next=3`);
  assertEquals(cp.nextSet, "set-3");
  assertEquals(cp.lastIncidentId, 102);
  assertEquals(cp.lastIncidentNumber, 2);
});

test("poller persists checkpoint and resumes across restarts", async () => {
  const storage = new InMemoryStorage();
  const serial = 876200564;
  const inc1 = makeTagIncident(201, 10, serial, 601);
  const inc2 = makeTagIncident(202, 11, serial, 602);

  // Run 1 (--once drains page 1 then stops when page 2 NextRequest is unchanged)
  const run1Urls: string[] = [];
  const transport1: EmitTransport = {
    fetchPage(url) {
      run1Urls.push(url);
      if (run1Urls.length === 1) {
        return Promise.resolve(
          makePage([inc1], `https://api.emit.se/v1/incidents/${serial}?Next=11`, "s1", serial),
        );
      }
      return Promise.resolve(
        makePage([], `https://api.emit.se/v1/incidents/${serial}?Next=11`, "s1", serial),
      );
    },
  };

  const stats1 = await pollEmitIncidents({
    serial,
    storage,
    transport: transport1,
    minDate: "2026-02-08T10:00:00",
    once: true,
    initialWaitMs: 10,
    sleepFn: () => Promise.resolve(),
  });
  assertEquals(stats1.stoppedReason, "once_complete");
  assertEquals(run1Urls, [
    `https://api.emit.se/v1/incidents/${serial}?MinDate=2026-02-08T10%3A00%3A00`,
    `https://api.emit.se/v1/incidents/${serial}?Next=11`,
  ]);

  // Run 2 resumes from saved checkpoint even when minDate is passed
  const run2Urls: string[] = [];
  const transport2: EmitTransport = {
    fetchPage(url) {
      run2Urls.push(url);
      if (run2Urls.length === 1) {
        return Promise.resolve(
          makePage([inc2], `https://api.emit.se/v1/incidents/${serial}?Next=12`, "s2", serial),
        );
      }
      return Promise.resolve(
        makePage([], `https://api.emit.se/v1/incidents/${serial}?Next=12`, "s2", serial),
      );
    },
  };

  const stats2 = await pollEmitIncidents({
    serial,
    storage,
    transport: transport2,
    minDate: "2026-02-08T10:00:00",
    once: true,
    initialWaitMs: 10,
    sleepFn: () => Promise.resolve(),
  });

  assertEquals(run2Urls[0], `https://api.emit.se/v1/incidents/${serial}?Next=11`);
  assertEquals(stats2.incidentsInserted, 1);
  const cp2 = await storage.getPollCheckpoint(serial);
  assertEquals(cp2?.nextRequest, `https://api.emit.se/v1/incidents/${serial}?Next=12`);
  assertEquals(cp2?.lastIncidentId, 202);
  assertEquals(cp2?.lastIncidentNumber, 11);

  // Run 3 with resumeFromCheckpoint: false ignores checkpoint
  const run3Urls: string[] = [];
  await pollEmitIncidents({
    serial,
    storage,
    transport: {
      fetchPage(url) {
        run3Urls.push(url);
        return Promise.resolve(makePage([], url, "s3", serial));
      },
    },
    minDate: "2026-02-08T10:00:00",
    resumeFromCheckpoint: false,
    once: true,
  });
  assertEquals(run3Urls, [
    `https://api.emit.se/v1/incidents/${serial}?MinDate=2026-02-08T10%3A00%3A00`,
  ]);
});

test("poller recovers from HTTP 503 and thrown network errors without losing currentUrl or checkpoint", async () => {
  const storage = new InMemoryStorage();
  const serial = 876200564;
  const startUrl = `https://api.emit.se/v1/incidents/${serial}?Next=50`;
  await storage.savePollCheckpoint({
    serial,
    nextRequest: startUrl,
    updatedAt: "2026-02-08T12:00:00Z",
  });

  const errorsSeen: Array<{ message: string; consecutiveErrors: number; waitMs: number }> = [];
  const sleepWaits: number[] = [];
  const inc = makeTagIncident(301, 50, serial, 701);

  let attempt = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request) => {
    attempt += 1;
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.href
      : input.url;
    assertEquals(url, startUrl);
    if (attempt === 1) {
      return Promise.resolve(
        new Response("Service Unavailable", {
          status: 503,
          statusText: "Service Unavailable",
        }),
      );
    }
    if (attempt === 2) {
      return Promise.reject(new TypeError("network reset"));
    }
    return Promise.resolve(
      new Response(
        JSON.stringify(
          makePage([inc], `https://api.emit.se/v1/incidents/${serial}?Next=51`, "s51", serial),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
  }) as typeof fetch;

  try {
    const stats = await pollEmitIncidents({
      serial,
      storage,
      transport: new FetchEmitTransport(),
      initialWaitMs: 50,
      maxWaitMs: 500,
      backoffFactor: 2,
      maxPages: 3,
      sleepFn: (ms) => {
        sleepWaits.push(ms);
        return Promise.resolve();
      },
      onError: (err, ctx) => {
        errorsSeen.push({
          message: err instanceof Error ? err.message : String(err),
          consecutiveErrors: ctx.consecutiveErrors,
          waitMs: ctx.waitMs,
        });
      },
    });

    assertEquals(errorsSeen.length, 2);
    assert(errorsSeen[0].message.includes("503"));
    assertEquals(errorsSeen[0].consecutiveErrors, 1);
    assertEquals(errorsSeen[0].waitMs, 100);
    assertEquals(errorsSeen[1].message, "network reset");
    assertEquals(errorsSeen[1].consecutiveErrors, 2);
    assertEquals(errorsSeen[1].waitMs, 200);
    assertEquals(sleepWaits, [100, 200]);

    assertEquals(stats.errors, 2);
    assertEquals(stats.consecutiveErrors, 0);
    assertEquals(stats.successfulPages, 1);
    assertEquals(stats.incidentsInserted, 1);
    assertEquals(
      stats.currentUrl,
      `https://api.emit.se/v1/incidents/${serial}?Next=51`,
    );

    const cp = await storage.getPollCheckpoint(serial);
    assertEquals(
      cp?.nextRequest,
      `https://api.emit.se/v1/incidents/${serial}?Next=51`,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("poller stops and throws when maxConsecutiveErrors is exceeded", async () => {
  const storage = new InMemoryStorage();
  const serial = 876200564;
  const initialUrl = `https://api.emit.se/v1/incidents/${serial}`;
  await storage.savePollCheckpoint({
    serial,
    nextRequest: initialUrl,
    updatedAt: "2026-02-08T12:00:00Z",
  });

  let calls = 0;
  const transport: EmitTransport = {
    fetchPage(url) {
      calls += 1;
      return Promise.reject(new EmitHttpError(503, "Service Unavailable", url));
    },
  };

  await assert.rejects(
    () =>
      pollEmitIncidents({
        serial,
        storage,
        transport,
        initialWaitMs: 10,
        maxWaitMs: 100,
        maxConsecutiveErrors: 2,
        sleepFn: () => Promise.resolve(),
      }),
    (err: unknown) =>
      err instanceof EmitHttpError && err.message.includes("503"),
  );

  assertEquals(calls, 2);
  const cp = await storage.getPollCheckpoint(serial);
  assertEquals(cp?.nextRequest, initialUrl);
});

test("poller handles duplicate incidents idempotently", async () => {
  const storage = new InMemoryStorage();
  const serial = 876200564;
  const inc1 = makeTagIncident(401, 20, serial, 801);
  const inc2 = makeTagIncident(402, 21, serial, 802);

  const events: Array<{ id: number; inserted: boolean }> = [];
  let pageIdx = 0;
  const transport: EmitTransport = {
    fetchPage() {
      pageIdx += 1;
      if (pageIdx === 1) {
        return Promise.resolve(
          makePage(
            [inc1, inc2],
            `https://api.emit.se/v1/incidents/${serial}?Next=21`,
            "s1",
            serial,
          ),
        );
      }
      return Promise.resolve(
        makePage(
          [inc2], // overlapping duplicate
          `https://api.emit.se/v1/incidents/${serial}?Next=21`,
          "s1",
          serial,
        ),
      );
    },
  };

  const stats = await pollEmitIncidents({
    serial,
    storage,
    transport,
    once: true,
    initialWaitMs: 0,
    onIncident: ({ incident, inserted }) => {
      events.push({ id: incident.Id, inserted });
    },
  });

  assertEquals(events, [
    { id: 401, inserted: true },
    { id: 402, inserted: true },
    { id: 402, inserted: false },
  ]);
  assertEquals(stats.incidentsSeen, 3);
  assertEquals(stats.incidentsInserted, 2);

  const stored = await storage.listIncidentsOfDay({
    serial,
    year: 2026,
    month: 2,
    day: 8,
  });
  assertEquals(stored.map((r) => r.id), [401, 402]);
});

test("poller shuts down cleanly on AbortSignal during wait and during fetch", async () => {
  // 1. Abort during sleep wait
  {
    const storage = new InMemoryStorage();
    const serial = 876200564;
    const ac = new AbortController();

    const transport: EmitTransport = {
      fetchPage(url) {
        setTimeout(() => ac.abort(), 15);
        return Promise.resolve(makePage([], url, "s1", serial));
      },
    };

    const stats = await pollEmitIncidents({
      serial,
      storage,
      transport,
      initialWaitMs: 10_000, // long wait; must abort promptly
      maxWaitMs: 10_000,
      signal: ac.signal,
    });

    assertEquals(stats.stoppedReason, "aborted");
    assertEquals(stats.polls, 1);
    assertEquals(stats.errors, 0);
  }

  // 2. Abort during in-flight fetch
  {
    const storage = new InMemoryStorage();
    const serial = 876200564;
    const ac = new AbortController();

    const transport: EmitTransport = {
      fetchPage(_url, signal) {
        return new Promise((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
          setTimeout(() => ac.abort(), 10);
        });
      },
    };

    const stats = await pollEmitIncidents({
      serial,
      storage,
      transport,
      signal: ac.signal,
    });

    assertEquals(stats.stoppedReason, "aborted");
    assertEquals(stats.errors, 0);
  }

  // 3. sleep resolves immediately if already aborted
  const preAborted = new AbortController();
  preAborted.abort();
  await sleep(5_000, preAborted.signal);
});

test("pollIncidentsFromEmitApi advances NextRequest !== currentUrl, handles !ok, and backs off on unchanged cursor", async () => {
  const serial = 876200564;
  const initialUrl = `https://api.emit.se/v1/incidents/${serial}?MinDate=2026-02-08`;
  const inc1 = makeTagIncident(501, 1, serial, 901);
  const inc2 = makeTagIncident(502, 2, serial, 902);

  const ac = new AbortController();
  const seenUrls: string[] = [];
  const yielded: number[] = [];

  const originalFetch = globalThis.fetch;
  let call = 0;
  globalThis.fetch = ((input: string | URL | Request) => {
    call += 1;
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.href
      : input.url;
    seenUrls.push(url);

    if (call === 1) {
      return Promise.resolve(
        new Response("Bad Gateway", { status: 502, statusText: "Bad Gateway" }),
      );
    }
    if (call === 2) {
      return Promise.resolve(
        new Response(
          JSON.stringify(
            makePage([inc1], `/v1/incidents/${serial}?Next=2`, "s2", serial),
          ),
          { status: 200 },
        ),
      );
    }
    if (call === 3) {
      return Promise.resolve(
        new Response(
          JSON.stringify(
            makePage([inc2], `https://api.emit.se/v1/incidents/${serial}?Next=2`, "s2", serial),
          ),
          { status: 200 },
        ),
      );
    }
    // 4th call: unchanged cursor -> abort right after
    ac.abort();
    return Promise.resolve(
      new Response(
        JSON.stringify(
          makePage([], `https://api.emit.se/v1/incidents/${serial}?Next=2`, "s2", serial),
        ),
        { status: 200 },
      ),
    );
  }) as typeof fetch;

  try {
    for await (
      const inc of pollIncidentsFromEmitApi({
        initialUrl,
        serial,
        code: 248,
        initialWaitMs: 5,
        maxWaitMs: 20,
        signal: ac.signal,
      })
    ) {
      yielded.push(inc.Id);
    }

    assertEquals(yielded, [501, 502]);
    assertEquals(seenUrls, [
      initialUrl,
      initialUrl,
      `https://api.emit.se/v1/incidents/${serial}?Next=2`,
      `https://api.emit.se/v1/incidents/${serial}?Next=2`,
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("to_time_signal parses BM and BP messages, handles msec padding/omission, and guards missing E / corrupt F", () => {
  const tz = "Europe/Oslo";

  // 1. Valid BM message
  const bm: EmitTagMessage = {
    "!": 23478410,
    Y: 870100044,
    B: "M",
    D: " 00-05",
    E: "14:44:32.032",
    T: "00:28:42.141",
    C: 0, // test code 0 is preserved
    M: 802,
    N: 112,
    O: 3,
    z: "2024-02-25 14:44:32",
  };
  const bmSignal = tagSignalFromEmit(bm, tz);
  assertStrictEquals(typeof bmSignal?.ns, "bigint");
  assertStrictEquals(typeof bmSignal?.seq, "bigint");
  assertEquals(bmSignal, {
    id: "emit:23478410",
    timer: "870100044",
    tag: "112",
    ns: Temporal.ZonedDateTime.from("2024-02-25T14:44:32.032[Europe/Oslo]")
      .epochNanoseconds,
    seq: 802n,
    code: 0,
    elapsedNs: 1_722_141_000_000n,
  });
  assertEquals(timeSignalFromEmit(bm, tz), bmSignal);

  // 2. Valid BP message (F0-1 and F1-0)
  const bp: EmitPortMessage = {
    "!": 6372528,
    Y: 876200564,
    B: "P",
    F: "0-1 12:00:45.735",
    C: 248,
    M: 15,
    W: "12:00:45.747",
    z: "2026-02-08 12:00:45",
  };
  const bpSignal = gateSignalFromEmit(bp, tz);
  assertStrictEquals(typeof bpSignal?.ns, "bigint");
  assertStrictEquals(typeof bpSignal?.seq, "bigint");
  assertEquals(bpSignal, {
    id: "emit:6372528",
    prefix: [0, 1],
    timer: "876200564",
    ns: Temporal.ZonedDateTime.from("2026-02-08T12:00:45.735[Europe/Oslo]")
      .epochNanoseconds,
    code: 248,
    seq: 15n,
  });
  assertEquals(timeSignalFromEmit(bp, tz), bpSignal);

  // 3. Omitted msec and 1-2 digit msec right-padding
  assertEquals(
    extractPlainDateTime("12:05:19", "2026-02-08 12:05:19")?.toString(),
    "2026-02-08T12:05:19",
  );
  assertEquals(
    extractPlainDateTime("12:05:19.5", "2026-02-08 12:05:19")?.millisecond,
    500,
  );
  assertEquals(
    extractPlainDateTime("12:05:19.12", "2026-02-08 12:05:19")?.millisecond,
    120,
  );
  assertEquals(
    extractNsFromEmit("12:05:19.5", "2026-02-08 12:05:19", tz),
    Temporal.ZonedDateTime.from("2026-02-08T12:05:19.500[Europe/Oslo]")
      .epochNanoseconds,
  );
  assertEquals(
    extractNsFromEmit("12:05:19", "2026-02-08 12:05:19", tz),
    Temporal.ZonedDateTime.from("2026-02-08T12:05:19[Europe/Oslo]")
      .epochNanoseconds,
  );

  // 4. Missing/undefined E on EmitTagMessage returns null safely (no RangeError)
  const missingE = {
    "!": 999,
    Y: 876200564,
    B: "M",
    D: " 00-00",
    T: "00:00:00.000",
    C: 248,
    M: 1,
    N: 42,
    O: 0,
    z: "2026-02-08 12:05:19",
  } as unknown as EmitTagMessage;
  assertEquals(tagSignalFromEmit(missingE, tz), null);
  assertEquals(extractPlainDateTime(undefined, "2026-02-08"), null);

  // 5. Corrupt F on EmitPortMessage returns null safely
  const corruptFs = [
    "1-0 \uFFFD\uFFFD:07:00.515",
    "1-0 :07:00.515",
    "0-0",
    "invalid",
    "9-9 12:00:00.000",
    "0-0 25:00:00.000",
  ];
  for (const badF of corruptFs) {
    const corruptBp: EmitPortMessage = {
      "!": 6372647,
      Y: 876200564,
      B: "P",
      F: badF,
      C: 248,
      M: 61,
      W: "12:07:00.586",
      z: "2026-02-08 12:06:59",
    };
    assertEquals(gateSignalFromEmit(corruptBp, tz), null);
  }
});

test("to_time_signal rejects empty numeric tab fields, negative numbers, and non-safe integers, and handles midnight transit rollover", () => {
  const tz = "Europe/Oslo";

  // 1. Empty numeric tab fields in parseEmitText must yield NaN (not 0), and signal conversion returns null
  const emptyNumLine =
    "!\tY876200564\tBM\tE12:00:00.000\tN\tC\tM\tz2026-02-08 12:00:00\t";
  const parsedEmpty = parseEmitText(emptyNumLine);
  assert(Number.isNaN(parsedEmpty["!"]));
  assert(Number.isNaN((parsedEmpty as EmitTagMessage).N));
  assert(Number.isNaN(parsedEmpty.C));
  assert(Number.isNaN(parsedEmpty.M));
  assertEquals(timeSignalFromEmit(parsedEmpty, tz), null);

  // Valid C0 / O0 still parses as 0
  const zeroCodeLine =
    "!27519162\tY876300012\tBM\tE12:21:06.141\tT00:00:00.000\tN4539219\tC0\tO0\tM105\tz2026-01-31 12:21:07\t";
  const zeroCodeSig = timeSignalFromEmit(parseEmitText(zeroCodeLine), tz);
  assertEquals(zeroCodeSig?.code, 0);

  // Empty numeric tab fields on BP message
  const emptyBpLine =
    "!\tY876200564\tBP\tF0-1 12:00:00.000\tC\tM\tz2026-02-08 12:00:00\t";
  assertEquals(timeSignalFromEmit(parseEmitText(emptyBpLine), tz), null);

  // 2. Negative numbers & zero id/tag/serial & unsafe integers rejected
  const baseBm: EmitTagMessage = {
    "!": 100,
    Y: 876200564,
    B: "M",
    D: " 00-00",
    E: "12:00:00.000",
    T: "00:00:00.000",
    C: 248,
    M: 1,
    N: 42,
    O: 0,
    z: "2026-02-08 12:00:00",
  };
  assertEquals(tagSignalFromEmit({ ...baseBm, "!": 0 }, tz), null);
  assertEquals(tagSignalFromEmit({ ...baseBm, "!": -1 }, tz), null);
  assertEquals(tagSignalFromEmit({ ...baseBm, Y: 0 }, tz), null);
  assertEquals(tagSignalFromEmit({ ...baseBm, Y: -5 }, tz), null);
  assertEquals(tagSignalFromEmit({ ...baseBm, N: 0 }, tz), null);
  assertEquals(tagSignalFromEmit({ ...baseBm, N: -42 }, tz), null);
  assertEquals(tagSignalFromEmit({ ...baseBm, M: -1 }, tz), null);
  assertEquals(tagSignalFromEmit({ ...baseBm, C: -1 }, tz), null);
  assertEquals(
    tagSignalFromEmit({ ...baseBm, M: Number.MAX_SAFE_INTEGER + 1 }, tz),
    null,
  );

  const baseBp: EmitPortMessage = {
    "!": 100,
    Y: 876200564,
    B: "P",
    F: "0-1 12:00:00.000",
    C: 248,
    M: 1,
    W: "12:00:00.000",
    z: "2026-02-08 12:00:00",
  };
  assertEquals(gateSignalFromEmit({ ...baseBp, "!": 0 }, tz), null);
  assertEquals(gateSignalFromEmit({ ...baseBp, Y: -1 }, tz), null);
  assertEquals(gateSignalFromEmit({ ...baseBp, C: -1 }, tz), null);
  assertEquals(gateSignalFromEmit({ ...baseBp, M: -1 }, tz), null);

  // 3. Midnight transit rollover
  assertEquals(
    extractPlainDateTime("23:59:58.500", "2026-02-09 00:00:01")?.toString(),
    "2026-02-08T23:59:58.5",
  );
  assertEquals(
    extractPlainDateTime("00:00:01.000", "2026-02-08 23:59:59")?.toString(),
    "2026-02-09T00:00:01",
  );
  // Date-only z (no server time) must NOT shift
  assertEquals(
    extractPlainDateTime("23:59:58.500", "2026-02-09")?.toString(),
    "2026-02-09T23:59:58.5",
  );
  // Normal same-day delayed message must NOT shift
  assertEquals(
    extractPlainDateTime("11:00:00.000", "2026-02-09 14:00:00")?.toString(),
    "2026-02-09T11:00:00",
  );
});

test("normalizeNextRequest handles relative, query-only, and empty NextRequest values", () => {
  const cur = "https://api.emit.se/v1/incidents/876200564?MinDate=2026-02-08";
  assertEquals(normalizeNextRequest("", cur), "");
  assertEquals(normalizeNextRequest("   ", cur), "");
  assertEquals(normalizeNextRequest(undefined, cur), "");
  assertEquals(
    normalizeNextRequest("/v1/incidents/876200564?Next=10", cur),
    "https://api.emit.se/v1/incidents/876200564?Next=10",
  );
  assertEquals(
    normalizeNextRequest("?Next=10", cur),
    "https://api.emit.se/v1/incidents/876200564?Next=10",
  );
});

const makePortIncident = (
  id: number,
  incidentNumber: number,
  date: string,
  time: string,
  port = "0-1",
  serial = 876200564,
): EmitIncident => ({
  MessageType: "PortMessage",
  OriginalMessage:
    `!${id}\tY${serial}\tBP\tF${port} ${time}\tC248\tM${incidentNumber}\tW${time}\tz${date} ${time.slice(0, 8)}\t`,
  Id: id,
  UnitId: serial,
  IncidentTimeStamp: time,
  PostCode: 248,
  IncidentNumber: incidentNumber,
  ServerTimeStamp: `${date}T${time.slice(0, 8)}`,
});

test("poller recovers skipped PortMessages via idPmin..idPmax when Emit TOP-N spans multiple dates", async () => {
  assertEquals(
    parseEmitCursorF(btoa("idMmin=29535247&idPmin=6533749&idRmin=0")),
    { idMmin: 29535247, idPmin: 6533749, idRmin: 0 },
  );
  assertEquals(parseEmitCursorF("set-1"), null);

  const feb1 = makePortIncident(6371847, 1, "2026-02-08", "12:00:01.000");
  const feb2 = makePortIncident(6372623, 46, "2026-02-08", "12:05:32.000");
  const febSkipped1 = makePortIncident(6372630, 48, "2026-02-08", "12:06:12.564", "1-1");
  const febSkipped2 = makePortIncident(6374015, 353, "2026-02-08", "12:42:45.945", "0-1");
  const febSkipped3 = makePortIncident(6374484, 480, "2026-02-08", "13:11:07.570", "1-1");
  const mar1 = makePortIncident(6533710, 3, "2026-03-15", "10:41:21.380");

  // Below pageSize -> no gap
  assertEquals(findPortMessageIdGaps([feb1, feb2, mar1], 100), []);
  // At pageSize=3 across two dates -> detects exact gap [6372624..6533709]
  assertEquals(findPortMessageIdGaps([feb1, feb2, mar1], 3), [
    { minId: 6372624, maxId: 6533709 },
  ]);
  // Single-date at pageSize without floorId -> backward-compatible []
  assertEquals(findPortMessageIdGaps([feb1, feb2, febSkipped1], 3), []);
  // Single-date at pageSize with explicit floorId -> leading gap [0..6371846]
  assertEquals(findPortMessageIdGaps([feb1, feb2, febSkipped1], 3, undefined, 0), [
    { minId: 0, maxId: 6371846 },
  ]);

  // End-to-end pollEmitIncidents drains multi-page gap and preserves main forward checkpoint
  const storage = new InMemoryStorage();
  const serial = 876200564;
  const requestedUrls: string[] = [];
  const seenIds: number[] = [];

  const nextSet1 = btoa("idMmin=29535247&idPmin=6533749&idRmin=0");
  const nextUrl1 = `https://api.emit.se/v1/incidents/${serial}?MinDate=2026-02-08&f=${nextSet1}`;

  const leadingGapUrl = buildEmitPortGapUrl(
    `https://api.emit.se/v1/incidents/${serial}?MinDate=2026-02-08`,
    { idMmin: 29535247, idPmin: 0, idPmax: 6371846, idRmin: 0 },
  );
  const gapUrl1 = buildEmitPortGapUrl(
    `https://api.emit.se/v1/incidents/${serial}?MinDate=2026-02-08`,
    { idMmin: 29535247, idPmin: 6372624, idPmax: 6533709, idRmin: 0 },
  );
  const subLeadingGapUrl = buildEmitPortGapUrl(
    `https://api.emit.se/v1/incidents/${serial}?MinDate=2026-02-08`,
    { idMmin: 29535247, idPmin: 6372624, idPmax: 6372629, idRmin: 0 },
  );
  const gapUrl2 = buildEmitPortGapUrl(
    `https://api.emit.se/v1/incidents/${serial}?MinDate=2026-02-08`,
    { idMmin: 29535247, idPmin: 6374016, idPmax: 6533709, idRmin: 0 },
  );

  const transport: EmitTransport = {
    async fetchPage(url) {
      requestedUrls.push(url);
      if (url === `https://api.emit.se/v1/incidents/${serial}?MinDate=2026-02-08`) {
        return makePage([feb1, feb2, mar1], nextUrl1, nextSet1, serial);
      }
      if (url === leadingGapUrl || url === subLeadingGapUrl) {
        return makePage([], nextUrl1, nextSet1, serial);
      }
      if (url === gapUrl1) {
        // First gap page fills pageSize=2 (returns febSkipped1 + febSkipped2) -> triggers sub-leading + second gap page
        return makePage([febSkipped1, febSkipped2], nextUrl1, nextSet1, serial);
      }
      if (url === gapUrl2) {
        // Final gap page (< pageSize=2) -> completes gap drain
        return makePage([febSkipped3], nextUrl1, nextSet1, serial);
      }
      if (url === nextUrl1) {
        return makePage([], nextUrl1, nextSet1, serial);
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  };

  const stats = await pollEmitIncidents({
    serial,
    storage,
    transport,
    from: "2026-02-08",
    resumeFromCheckpoint: false,
    once: true,
    portMessagePageSize: 2,
    onIncident: ({ incident }) => {
      seenIds.push(incident.Id);
    },
  });

  assertEquals(requestedUrls, [
    `https://api.emit.se/v1/incidents/${serial}?MinDate=2026-02-08`,
    leadingGapUrl,
    gapUrl1,
    subLeadingGapUrl,
    gapUrl2,
    nextUrl1,
  ]);
  assertEquals(seenIds, [6371847, 6372623, 6533710, 6372630, 6374015, 6374484]);
  assertEquals(stats.incidentsSeen, 6);
  assertEquals(stats.incidentsInserted, 6);

  const cp = await storage.getPollCheckpoint(serial);
  assertEquals(cp?.nextRequest, nextUrl1);
  assertEquals(cp?.lastIncidentId, 6533710);
});

test("poller maxDate skips future-day incidents, stops early past maxDate, and does not overwrite checkpoint", async () => {
  const storage = new InMemoryStorage();
  const serial = 876200564;

  // Pre-seed a live checkpoint that maxDate-bounded historical import must not clobber
  await storage.savePollCheckpoint({
    serial,
    nextRequest: `https://api.emit.se/v1/incidents/${serial}?live=1`,
    updatedAt: "2026-12-14T10:00:00Z",
    lastIncidentId: 99999999,
  });

  const feb1 = makePortIncident(6371847, 1, "2026-02-08", "12:00:01.000");
  const feb2 = makePortIncident(6372623, 46, "2026-02-08", "12:05:32.000");
  const febSkipped = makePortIncident(6374015, 353, "2026-02-08", "12:42:45.945");
  const mar1 = makePortIncident(6533710, 3, "2026-03-15", "10:41:21.380");
  const dec1 = makePortIncident(6933900, 10, "2026-12-12", "11:00:00.000");

  // findPortMessageIdGaps skips gaps whose lower date is strictly after maxDate
  assertEquals(findPortMessageIdGaps([mar1, dec1], 2, "2026-02-08"), []);
  assertEquals(findPortMessageIdGaps([feb2, mar1], 2, "2026-02-08"), [
    { minId: 6372624, maxId: 6533709 },
  ]);

  const nextSet1 = btoa("idMmin=29535247&idPmin=6533749&idRmin=0");
  const nextUrl1 = `https://api.emit.se/v1/incidents/${serial}?MinDate=2026-02-08&f=${nextSet1}`;
  const nextSet2 = btoa("idMmin=29535247&idPmin=6933904&idRmin=0");
  const nextUrl2 = `https://api.emit.se/v1/incidents/${serial}?MinDate=2026-02-08&f=${nextSet2}`;
  const leadingGapUrl = buildEmitPortGapUrl(
    `https://api.emit.se/v1/incidents/${serial}?MinDate=2026-02-08`,
    { idMmin: 29535247, idPmin: 0, idPmax: 6371846, idRmin: 0 },
  );
  const gapUrl1 = buildEmitPortGapUrl(
    `https://api.emit.se/v1/incidents/${serial}?MinDate=2026-02-08`,
    { idMmin: 29535247, idPmin: 6372624, idPmax: 6533709, idRmin: 0 },
  );

  const requestedUrls: string[] = [];
  const seenIds: number[] = [];
  const transport: EmitTransport = {
    async fetchPage(url) {
      requestedUrls.push(url);
      if (url === `https://api.emit.se/v1/incidents/${serial}?MinDate=2026-02-08`) {
        return makePage([feb1, feb2, mar1], nextUrl1, nextSet1, serial);
      }
      if (url === leadingGapUrl) {
        return makePage([], nextUrl1, nextSet1, serial);
      }
      if (url === gapUrl1) {
        return makePage([febSkipped], nextUrl1, nextSet1, serial);
      }
      if (url === nextUrl1) {
        // Page 2 has ONLY post-maxDate rows -> must stop immediately without fetching nextUrl2 or draining Mar->Dec gap
        return makePage([mar1, dec1], nextUrl2, nextSet2, serial);
      }
      throw new Error(`Should not have fetched ${url}`);
    },
  };

  const stats = await pollEmitIncidents({
    serial,
    storage,
    transport,
    from: "2026-02-08",
    maxDate: "2026-02-08",
    once: true,
    portMessagePageSize: 2,
    onIncident: ({ incident }) => {
      seenIds.push(incident.Id);
    },
  });

  assertEquals(requestedUrls, [
    `https://api.emit.se/v1/incidents/${serial}?MinDate=2026-02-08`,
    leadingGapUrl,
    gapUrl1,
    nextUrl1,
  ]);
  // Only 2026-02-08 incidents saved/seen; zero Mar/Dec rows polluted storage
  assertEquals(seenIds, [6371847, 6372623, 6374015]);
  assertEquals(stats.incidentsSeen, 3);
  assertEquals(stats.incidentsInserted, 3);
  assertEquals(stats.stoppedReason, "once_complete");

  const marStored = await storage.listIncidentsOfDay({ serial, year: 2026, month: 3, day: 15 });
  const decStored = await storage.listIncidentsOfDay({ serial, year: 2026, month: 12, day: 12 });
  assertEquals(marStored.length, 0);
  assertEquals(decStored.length, 0);

  // Live checkpoint untouched
  const cp = await storage.getPollCheckpoint(serial);
  assertEquals(cp?.nextRequest, `https://api.emit.se/v1/incidents/${serial}?live=1`);
  assertEquals(cp?.lastIncidentId, 99999999);
});

const makeTagPassIncident = (
  id: number,
  incidentNumber: number,
  date: string,
  time: string,
  tag = 4233292,
  serial = 876200569,
): EmitIncident => ({
  MessageType: "TagPassMessage",
  OriginalMessage:
    `!${id}\tY${serial}\tBM\tE${time}\tT00:00:00.000\tD 00-00\tN${tag}\tC248\tO0\tM${incidentNumber}\tz${date} ${time.slice(0, 8)}\t`,
  Id: id,
  UnitId: serial,
  IncidentTimeStamp: time,
  TransponderNumber: tag,
  PostCode: 248,
  IncidentNumber: incidentNumber,
  ServerTimeStamp: `${date}T${time.slice(0, 8)}`,
});

test("poller recovers skipped TagPassMessages via idMmin..idMmax when Emit TOP-2500 spans multiple dates", async () => {
  const mar1 = makeTagPassIncident(28186378, 1, "2026-03-21", "09:31:13.978", 1001);
  const mar2 = makeTagPassIncident(28212597, 496, "2026-03-21", "13:43:44.765", 1002);
  const marSkipped1 = makeTagPassIncident(28212600, 497, "2026-03-21", "13:43:50.216", 1003);
  const marSkipped2 = makeTagPassIncident(28213500, 700, "2026-03-21", "14:40:00.000", 1004);
  const marSkipped3 = makeTagPassIncident(28215000, 849, "2026-03-21", "15:59:24.613", 1005);
  const intermediateApr = makeTagPassIncident(28350000, 1, "2026-04-01", "10:00:00.000", 2001);
  const intermediateApr2 = makeTagPassIncident(28350005, 2, "2026-04-01", "10:00:05.000", 2002);
  const oct1 = makeTagPassIncident(29237256, 1, "2026-10-03", "11:00:00.000", 3001);

  assertEquals(findTagPassMessageIdGaps([mar1, mar2, oct1], 2500), []);
  assertEquals(findTagPassMessageIdGaps([mar1, mar2, oct1], 3, "2026-03-21"), [
    { minId: 28212598, maxId: 29237255 },
  ]);
  assertEquals(findTagPassMessageIdGaps([intermediateApr, oct1], 2, "2026-03-21"), []);
  assertEquals(
    findTagPassMessageIdGaps([intermediateApr, oct1], 2, "2026-03-21", 0),
    [{ minId: 0, maxId: 28349999 }],
  );

  const storage = new InMemoryStorage();
  const serial = 876200569;
  const requestedUrls: string[] = [];
  const seenIds: number[] = [];

  const baseUrl = `https://api.emit.se/v1/incidents/${serial}?MinDate=2026-03-21`;
  const nextSet1 = btoa("idMmin=29237257&idPmin=0&idRmin=0");
  const nextUrl1 = `${baseUrl}&f=${nextSet1}`;
  const nextSet2 = btoa("idMmin=29242664&idPmin=0&idRmin=0");
  const nextUrl2 = `${baseUrl}&f=${nextSet2}`;

  const leadingGapUrl = buildEmitTagPassGapUrl(baseUrl, {
    idMmin: 0,
    idMmax: 28186377,
    idPmin: 0,
    idRmin: 0,
  });

  // Initial gap [28212598..29237255] returns only post-maxDate intermediateApr rows at cap=2
  // -> poller narrows leftward to [28212598..28349999] -> drains multi-page Mar 21 rows!
  const gapUrl1 = buildEmitTagPassGapUrl(baseUrl, {
    idMmin: 28212598,
    idMmax: 29237255,
    idPmin: 0,
    idRmin: 0,
  });
  const gapUrl2 = buildEmitTagPassGapUrl(baseUrl, {
    idMmin: 28212598,
    idMmax: 28349999,
    idPmin: 0,
    idRmin: 0,
  });
  const subLeadingGapUrl = buildEmitTagPassGapUrl(baseUrl, {
    idMmin: 28212598,
    idMmax: 28212599,
    idPmin: 0,
    idRmin: 0,
  });
  const gapUrl3 = buildEmitTagPassGapUrl(baseUrl, {
    idMmin: 28213501,
    idMmax: 28349999,
    idPmin: 0,
    idRmin: 0,
  });

  const transport: EmitTransport = {
    async fetchPage(url) {
      requestedUrls.push(url);
      if (url === baseUrl) {
        return makePage([mar1, mar2, oct1], nextUrl1, nextSet1, serial);
      }
      if (url === leadingGapUrl || url === subLeadingGapUrl) {
        return makePage([], nextUrl1, nextSet1, serial);
      }
      if (url === gapUrl1) {
        return makePage([intermediateApr, intermediateApr2], nextUrl1, nextSet1, serial);
      }
      if (url === gapUrl2) {
        return makePage([marSkipped1, marSkipped2], nextUrl1, nextSet1, serial);
      }
      if (url === gapUrl3) {
        return makePage([marSkipped3], nextUrl1, nextSet1, serial);
      }
      if (url === nextUrl1) {
        return makePage([oct1], nextUrl2, nextSet2, serial);
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  };

  const stats = await pollEmitIncidents({
    serial,
    storage,
    transport,
    from: "2026-03-21",
    maxDate: "2026-03-21",
    once: true,
    tagPassMessagePageSize: 2,
    onIncident: ({ incident }) => {
      seenIds.push(incident.Id);
    },
  });

  assertEquals(requestedUrls, [
    baseUrl,
    leadingGapUrl,
    gapUrl1,
    gapUrl2,
    subLeadingGapUrl,
    gapUrl3,
    nextUrl1,
  ]);
  assertEquals(seenIds, [28186378, 28212597, 28212600, 28213500, 28215000]);
  assertEquals(stats.incidentsSeen, 5);
  assertEquals(stats.incidentsInserted, 5);
  assertEquals(stats.stoppedReason, "once_complete");
});

test("poller recovers earlier race-day TagPassMessages via leading gap even when page 1 only shows 1 later date", async () => {
  const aprRace1 = makeTagPassIncident(28350001, 1, "2026-04-20", "18:20:00.000", 101);
  const aprRace2 = makeTagPassIncident(28350002, 2, "2026-04-20", "18:21:00.000", 102);
  const mayLater1 = makeTagPassIncident(29000100, 1, "2026-05-01", "10:00:00.000", 201);
  const mayLater2 = makeTagPassIncident(29000101, 2, "2026-05-01", "10:00:05.000", 202);

  assertEquals(
    findTagPassMessageIdGaps([mayLater1, mayLater2], 2, "2026-04-20", 0),
    [{ minId: 0, maxId: 29000099 }],
  );

  const storage = new InMemoryStorage();
  const serial = 870100044;
  const baseUrl = `https://api.emit.se/v1/incidents/${serial}?MinDate=2026-04-20`;
  const nextSet1 = btoa("idMmin=29000102&idPmin=0&idRmin=0");
  const nextUrl1 = `${baseUrl}&f=${nextSet1}`;
  const leadingGapUrl = buildEmitTagPassGapUrl(baseUrl, {
    idMmin: 0,
    idMmax: 29000099,
    idPmin: 0,
    idRmin: 0,
  });

  const seenIds: number[] = [];
  const transport: EmitTransport = {
    async fetchPage(url) {
      if (url === baseUrl) {
        return makePage([mayLater1, mayLater2], nextUrl1, nextSet1, serial);
      }
      if (url === leadingGapUrl) {
        return makePage([aprRace1, aprRace2], nextUrl1, nextSet1, serial);
      }
      if (url.includes("&f=")) return makePage([], url, "", serial);
      throw new Error(`Unexpected URL: ${url}`);
    },
  };

  const stats = await pollEmitIncidents({
    serial,
    storage,
    transport,
    from: "2026-04-20",
    maxDate: "2026-04-20",
    once: true,
    tagPassMessagePageSize: 2,
    onIncident: ({ incident }) => {
      seenIds.push(incident.Id);
    },
  });

  assertEquals(seenIds, [28350001, 28350002]);
  assertEquals(stats.incidentsSeen, 2);
  assertEquals(stats.incidentsInserted, 2);
  assertEquals(stats.stoppedReason, "once_complete");
});

test("formatEmitError surfaces nested cause codes and AggregateError details", () => {
  const socketErr = Object.assign(new Error("other side closed"), {
    code: "UND_ERR_SOCKET",
  });
  const fetchErr = new TypeError("fetch failed", { cause: socketErr });
  assertStrictEquals(
    formatEmitError(fetchErr),
    "fetch failed (UND_ERR_SOCKET: other side closed)",
  );

  const agg = new AggregateError(
    [
      Object.assign(new Error("connect ECONNREFUSED ::1:443"), { code: "ECONNREFUSED" }),
      Object.assign(new Error("connect ETIMEDOUT 1.2.3.4:443"), { code: "ETIMEDOUT" }),
    ],
    "",
  );
  const aggFetchErr = new TypeError("fetch failed", { cause: agg });
  assertStrictEquals(
    formatEmitError(aggFetchErr),
    "fetch failed (connect ECONNREFUSED ::1:443; connect ETIMEDOUT 1.2.3.4:443)",
  );

  assertStrictEquals(formatEmitError(new Error("plain error")), "plain error");
});

test("createNodeEmitTransport retries transient fetch failed / 503 with connection: close and skips non-retryable 404", async () => {
  const serial = 876200503;
  const url = `https://api.emit.se/v1/incidents/${serial}?MinDate=20261220000000`;
  const delays: number[] = [];
  const headersSeen: Array<string | null> = [];
  let attempt = 0;

  const transport = createNodeEmitTransport({
    maxRetries: 3,
    retryDelayMs: 100,
    sleepFn: (ms) => {
      delays.push(ms);
      return Promise.resolve();
    },
    fetchFn: async (_input, init) => {
      attempt += 1;
      headersSeen.push(new Headers(init?.headers).get("connection"));
      if (attempt === 1) {
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }),
        });
      }
      if (attempt === 2) {
        return new Response("busy", { status: 503, statusText: "Service Unavailable" });
      }
      return new Response(
        JSON.stringify(makePage([makeTagIncident(1, 1, serial)], url, "s1", serial)),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });

  const page = await transport.fetchPage(url);
  assertStrictEquals(page.Incidents.length, 1);
  assertEquals(delays, [100, 200]);
  assertEquals(headersSeen, ["close", "close", "close"]);

  // 404 must NOT retry
  let notFoundAttempts = 0;
  const nonRetryTransport = createNodeEmitTransport({
    maxRetries: 3,
    retryDelayMs: 100,
    sleepFn: () => Promise.resolve(),
    fetchFn: async () => {
      notFoundAttempts += 1;
      return new Response("not found", { status: 404, statusText: "Not Found" });
    },
  });
  await assert.rejects(
    () => nonRetryTransport.fetchPage(url),
    (err: unknown) => err instanceof EmitHttpError && err.status === 404,
  );
  assertStrictEquals(notFoundAttempts, 1);
});

test("poller reports failing gapUrl instead of main pageUrl on gap fetch error", async () => {
  const storage = new InMemoryStorage();
  const serial = 876300043;
  const page1Url = `https://api.emit.se/v1/incidents/${serial}?MinDate=2026-04-20`;
  const nextSet1 = btoa("idMmin=28350101&idPmin=0&idRmin=0");
  const nextUrl1 = `https://api.emit.se/v1/incidents/${serial}?MinDate=2026-04-20&f=${nextSet1}`;
  const expectedGapUrl = buildEmitTagPassGapUrl(page1Url, {
    idMmin: 0,
    idMmax: 28350098,
    idPmin: 0,
    idRmin: 0,
  });

  const inc1: EmitIncident = {
    ...makeTagIncident(28350099, 1, serial, 101, "10:00:00.000"),
    ServerTimeStamp: "2026-04-21T10:00:00",
  };
  const inc2: EmitIncident = {
    ...makeTagIncident(28350100, 2, serial, 102, "10:00:05.000"),
    ServerTimeStamp: "2026-04-21T10:00:05",
  };

  const errorUrls: string[] = [];
  const transport: EmitTransport = {
    async fetchPage(url) {
      if (url === page1Url) return makePage([inc1, inc2], nextUrl1, nextSet1, serial);
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }),
      });
    },
  };

  const stats = await pollEmitIncidents({
    serial,
    storage,
    transport,
    from: "2026-04-20",
    maxDate: "2026-04-20",
    once: true,
    tagPassMessagePageSize: 2,
    onError: (_err, ctx) => {
      errorUrls.push(ctx.url);
    },
  });

  assertStrictEquals(stats.stoppedReason, "error");
  assertEquals(errorUrls, [expectedGapUrl]);
});

test("poller drainGaps skips redundant leading floor probes on monotonic same-day tail continuations", async () => {
  const storage = new InMemoryStorage();
  const serial = 876100193;
  const page1Url = `https://api.emit.se/v1/incidents/${serial}?MinDate=2026-12-18`;
  const nextSet1 = btoa("idMmin=0&idPmin=6955613&idRmin=0");
  const nextUrl1 = `https://api.emit.se/v1/incidents/${serial}?MinDate=2026-12-18&f=${nextSet1}`;

  const makePort = (id: number, m: number, day: string): EmitIncident => ({
    MessageType: "PortMessage",
    OriginalMessage: `!${id}\tY${serial}\tBP\tF10:00:00.000\tC0\tM${m}\tz${day} 10:00:00\t`,
    Id: id,
    UnitId: serial,
    IncidentTimeStamp: "10:00:00.000",
    PostCode: 0,
    IncidentNumber: m,
    ServerTimeStamp: `${day}T10:00:00`,
  });

  // Page 1 spans 2 days -> triggers gap [6948916, 6955611]
  // Gap page 1 returns M=2,3 at IDs 6948937, 6949615 (leaving [6948916..6948936] as first-probe floor, then tail [6949616..6955611] with prevRun {day:"2026-12-18", lastM:3})
  // Tail page 2 returns M=4,5 at IDs 6949634, 6950569 -> MUST NOT probe [6949616..6949633]!
  // Tail page 3 returns M=6 at ID 6950573 -> done!
  const requested: string[] = [];
  const gap1Url = buildEmitPortGapUrl(page1Url, { idMmin: 0, idPmin: 6948916, idPmax: 6955611, idRmin: 0 });
  const tail2Url = buildEmitPortGapUrl(page1Url, { idMmin: 0, idPmin: 6949616, idPmax: 6955611, idRmin: 0 });
  const uselessFloor2Url = buildEmitPortGapUrl(page1Url, { idMmin: 0, idPmin: 6949616, idPmax: 6949633, idRmin: 0 });
  const tail3Url = buildEmitPortGapUrl(page1Url, { idMmin: 0, idPmin: 6950570, idPmax: 6955611, idRmin: 0 });

  const transport: EmitTransport = {
    async fetchPage(url) {
      requested.push(url);
      if (url === page1Url) {
        return makePage(
          [makePort(6948915, 1, "2026-12-18"), makePort(6955612, 1, "2026-12-19")],
          nextUrl1,
          nextSet1,
          serial,
        );
      }
      if (url === gap1Url) {
        return makePage(
          [makePort(6948937, 2, "2026-12-18"), makePort(6949615, 3, "2026-12-18")],
          nextUrl1,
          nextSet1,
          serial,
        );
      }
      if (url === tail2Url) {
        return makePage(
          [makePort(6949634, 4, "2026-12-18"), makePort(6950569, 5, "2026-12-18")],
          nextUrl1,
          nextSet1,
          serial,
        );
      }
      if (url === tail3Url) {
        return makePage([makePort(6950573, 6, "2026-12-18")], nextUrl1, nextSet1, serial);
      }
      return makePage([], url, "", serial);
    },
  };

  const stats = await pollEmitIncidents({
    serial,
    storage,
    transport,
    from: "2026-12-18",
    maxDate: "2026-12-18",
    once: true,
    portMessagePageSize: 2,
  });

  assertStrictEquals(stats.stoppedReason, "once_complete");
  assertStrictEquals(stats.incidentsInserted, 6);
  assert(!requested.includes(uselessFloor2Url), "must not probe empty global-ID gap before monotonic tail continuation");
});

test("static check: poller.ts, poll.ts, and to_time_signal.ts have zero Deno.openKv, node:sqlite, or Date.now coupling", async () => {
  const files = [
    new URL("./poller.ts", import.meta.url),
    new URL("./poll.ts", import.meta.url),
    new URL("./to_time_signal.ts", import.meta.url),
  ];

  for (const fileUrl of files) {
    const src = await readFile(fileUrl, "utf8");
    assert(
      !src.includes("Deno.openKv") && !src.includes("Deno."),
      `${fileUrl.pathname} must not reference Deno.*`,
    );
    assert(
      !src.includes("node:sqlite") && !src.includes("node:"),
      `${fileUrl.pathname} must not import node:*`,
    );
    assert(
      !src.includes("kv/kv.ts"),
      `${fileUrl.pathname} must not import kv/kv.ts`,
    );
    assert(
      !src.includes("Date.now"),
      `${fileUrl.pathname} must use Temporal instead of Date.now`,
    );
  }
});
