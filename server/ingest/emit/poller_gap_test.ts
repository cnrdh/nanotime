import "../../helpers/temporal_polyfill.ts";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { InMemoryStorage } from "../../storage/memory.ts";
import {
  buildEmitPortGapUrl,
  buildEmitTagPassGapUrl,
  type EmitTransport,
  findPortMessageIdGaps,
  findTagPassMessageIdGaps,
  parseEmitCursorF,
  pollEmitIncidents,
} from "./poller.ts";
import type { EmitIncident, EmitIncidentApiV1 } from "./types.ts";

const makeTagPass = (
  id: number,
  incidentNumber: number,
  date: string,
  time: string,
  tag = 1001,
  serial = 876200564,
): EmitIncident => ({
  MessageType: "TagPassMessage",
  OriginalMessage:
    `!${id}\tY${serial}\tBM\tE${time}\tT00:00:00.000\tN${tag}\tC248\tO0\tM${incidentNumber}\tz${date} ${time.slice(0, 8)}\t`,
  Id: id,
  UnitId: serial,
  IncidentTimeStamp: time,
  TransponderNumber: tag,
  PostCode: 248,
  IncidentNumber: incidentNumber,
  ServerTimeStamp: `${date}T${time.slice(0, 8)}`,
});

const makePort = (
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

const makePage = (
  incidents: EmitIncident[],
  nextUrl: string,
  nextSet: string,
  serial = 876200564,
): EmitIncidentApiV1 => ({
  Incidents: incidents,
  NextRequest: nextUrl,
  NextSet: nextSet,
  UnitStatus: {
    SerialNumber: serial,
    PostCode: 248,
  } as EmitIncidentApiV1["UnitStatus"],
});

describe("Emit TOP-N Leading ID Gap Pagination & Bisection (M3)", () => {
  it("preserves floorId = undefined backward compatibility while detecting explicit floorId leading gaps", () => {
    const aug1 = makeTagPass(24390296, 1, "2024-08-23", "10:00:00.000");
    const aug2 = makeTagPass(24390297, 2, "2024-08-23", "10:00:01.000");
    const sep1 = makeTagPass(25000000, 1, "2024-09-10", "11:00:00.000");

    // 1. Single-day at pageSize with floorId = undefined -> [] (backward compatible)
    assert.deepEqual(findTagPassMessageIdGaps([aug1, aug2], 2), []);
    // 2. Single-day at pageSize with explicit floorId = 0 -> leading gap [0..24390295]
    assert.deepEqual(findTagPassMessageIdGaps([aug1, aug2], 2, undefined, 0), [
      { minId: 0, maxId: 24390295 },
    ]);
    // 3. Multi-day at pageSize with explicit floorId = 100 -> leading gap + interior gap
    assert.deepEqual(
      findTagPassMessageIdGaps([aug1, aug2, sep1], 3, undefined, 100),
      [
        { minId: 100, maxId: 24390295 },
        { minId: 24390298, maxId: 24999999 },
      ],
    );

    const p1 = makePort(6371847, 1, "2026-02-08", "12:00:01.000");
    const p2 = makePort(6372623, 2, "2026-02-08", "12:05:32.000");
    assert.deepEqual(findPortMessageIdGaps([p1, p2], 2), []);
    assert.deepEqual(findPortMessageIdGaps([p1, p2], 2, undefined, 0), [
      { minId: 0, maxId: 6371846 },
    ]);
  });

  it("recovers 2024-04-22 passings when 2500 TagPassMessage rows return from a single later date (2024-08-23) with recursive bisection", async () => {
    const serial = 876200564;
    const storage = new InMemoryStorage();
    const baseUrl = `https://api.emit.se/v1/incidents/${serial}?MinDate=2024-04-22`;

    // Build realistic 2500 TagPassMessage rows all from 2024-08-23 (Ids 24390296..24392795)
    const augPage: EmitIncident[] = Array.from({ length: 2500 }, (_, idx) =>
      makeTagPass(
        24390296 + idx,
        idx + 1,
        "2024-08-23",
        `10:${String(Math.floor(idx / 60) % 60).padStart(2, "0")}:${String(idx % 60).padStart(2, "0")}.000`,
        5000 + idx,
        serial,
      )
    );

    // Earlier 2024-04-22 passings live below 24390296, split across 2 recursive gap pages:
    // - First leading gap [0..24390295] hits 2500 cap on an intermediate day (2024-06-01, Ids 24000000..24002499)
    // - Recursive leading sub-gap [0..23999999] yields the 3 actual 2024-04-22 race passings!
    const junOverflow: EmitIncident[] = Array.from({ length: 2500 }, (_, idx) =>
      makeTagPass(24000000 + idx, idx + 1, "2024-06-01", "12:00:00.000", 7000, serial)
    );
    const aprRaceRows: EmitIncident[] = [
      makeTagPass(23500010, 1, "2024-04-22", "18:12:48.482", 11, serial),
      makeTagPass(23500011, 2, "2024-04-22", "18:13:05.100", 12, serial),
      makeTagPass(23500050, 42, "2024-04-22", "18:32:48.426", 11, serial),
    ];

    const nextSet1 = btoa("idMmin=24392796&idPmin=0&idRmin=0");
    const nextUrl1 = `${baseUrl}&f=${nextSet1}`;
    const leadingGap1 = buildEmitTagPassGapUrl(baseUrl, {
      idMmin: 0,
      idMmax: 24390295,
      idPmin: 0,
      idRmin: 0,
    });
    const leadingSubGap = buildEmitTagPassGapUrl(baseUrl, {
      idMmin: 0,
      idMmax: 23999999,
      idPmin: 0,
      idRmin: 0,
    });
    const junTailGap = buildEmitTagPassGapUrl(baseUrl, {
      idMmin: 24002500,
      idMmax: 24390295,
      idPmin: 0,
      idRmin: 0,
    });

    const requestedUrls: string[] = [];
    const transport: EmitTransport = {
      async fetchPage(url) {
        requestedUrls.push(url);
        switch (url) {
          case baseUrl:
            return makePage(augPage, nextUrl1, nextSet1, serial);
          case leadingGap1:
            return makePage(junOverflow, nextUrl1, nextSet1, serial);
          case leadingSubGap:
            return makePage(aprRaceRows, nextUrl1, nextSet1, serial);
          case junTailGap:
          case nextUrl1:
            return makePage([], nextUrl1, nextSet1, serial);
          default:
            throw new Error(`Unexpected URL: ${url}`);
        }
      },
    };

    const stats = await pollEmitIncidents({
      serial,
      storage,
      transport,
      from: "2024-04-22",
      maxDate: "2024-04-22",
      once: true,
      onError: (err) => {
        throw err instanceof Error ? err : new Error(String(err));
      },
    });

    assert.equal(requestedUrls.includes(leadingGap1), true);
    assert.equal(requestedUrls.includes(leadingSubGap), true);
    assert.equal(stats.incidentsSeen, 3);
    assert.equal(stats.incidentsInserted, 3);

    const savedApr = await storage.listIncidentsOfDay({
      serial,
      year: 2024,
      month: 4,
      day: 22,
    });
    assert.deepEqual(
      savedApr.map((r) => r.id),
      [23500010, 23500011, 23500050],
    );
  });

  it("recovers multi-day TagPassMessage (2500) + PortMessage (100) leading and nested gaps", async () => {
    const serial = 876200564;
    const storage = new InMemoryStorage();
    const baseUrl = `https://api.emit.se/v1/incidents/${serial}?MinDate=2024-04-22`;

    // Build 100 PortMessage rows + 2500 TagPassMessage rows across 2 later dates (2024-05-10 & 2024-06-20)
    const port100: EmitIncident[] = Array.from({ length: 100 }, (_, i) =>
      makePort(
        i < 50 ? 6100000 + i : 6200000 + i,
        i + 1,
        i < 50 ? "2024-05-10" : "2024-06-20",
        "10:00:00.000",
        "0-1",
        serial,
      )
    );
    const tag2500: EmitIncident[] = Array.from({ length: 2500 }, (_, i) =>
      makeTagPass(
        i < 1250 ? 24100000 + i : 24200000 + i,
        i + 1,
        i < 1250 ? "2024-05-10" : "2024-06-20",
        "10:00:00.000",
        900 + (i % 10),
        serial,
      )
    );

    const aprPortEarly = makePort(6000010, 1, "2024-04-22", "18:10:00.000", "0-1", serial);
    const mayPortNested = makePort(6150000, 1, "2024-05-10", "11:00:00.000", "1-1", serial);
    const aprTagEarly = makeTagPass(24000010, 1, "2024-04-22", "18:12:00.000", 42, serial);
    const mayTagNested = makeTagPass(24150000, 1, "2024-05-10", "11:05:00.000", 43, serial);

    const nextSet1 = btoa("idMmin=24202500&idPmin=6200100&idRmin=0");
    const nextUrl1 = `${baseUrl}&f=${nextSet1}`;

    const portLeadingUrl = buildEmitPortGapUrl(baseUrl, {
      idMmin: 24202500,
      idPmin: 0,
      idPmax: 6099999,
      idRmin: 0,
    });
    const portInteriorUrl = buildEmitPortGapUrl(baseUrl, {
      idMmin: 24202500,
      idPmin: 6100050,
      idPmax: 6200049,
      idRmin: 0,
    });
    const tagLeadingUrl = buildEmitTagPassGapUrl(baseUrl, {
      idMmin: 0,
      idMmax: 24099999,
      idPmin: 6200100,
      idRmin: 0,
    });
    const tagInteriorUrl = buildEmitTagPassGapUrl(baseUrl, {
      idMmin: 24101250,
      idMmax: 24201249,
      idPmin: 6200100,
      idRmin: 0,
    });

    const requestedUrls: string[] = [];
    const transport: EmitTransport = {
      async fetchPage(url) {
        requestedUrls.push(url);
        switch (url) {
          case baseUrl:
            return makePage([...port100, ...tag2500], nextUrl1, nextSet1, serial);
          case portLeadingUrl:
            return makePage([aprPortEarly], nextUrl1, nextSet1, serial);
          case portInteriorUrl:
            return makePage([mayPortNested], nextUrl1, nextSet1, serial);
          case tagLeadingUrl:
            return makePage([aprTagEarly], nextUrl1, nextSet1, serial);
          case tagInteriorUrl:
            return makePage([mayTagNested], nextUrl1, nextSet1, serial);
          case nextUrl1:
            return makePage([], nextUrl1, nextSet1, serial);
          default:
            throw new Error(`Unexpected URL: ${url}`);
        }
      },
    };

    const stats = await pollEmitIncidents({
      serial,
      storage,
      transport,
      from: "2024-04-22",
      once: true,
      resumeFromCheckpoint: false,
    });

    assert.equal(requestedUrls.includes(portLeadingUrl), true);
    assert.equal(requestedUrls.includes(portInteriorUrl), true);
    assert.equal(requestedUrls.includes(tagLeadingUrl), true);
    assert.equal(requestedUrls.includes(tagInteriorUrl), true);
    assert.equal(stats.incidentsSeen, 2604);
    assert.equal(stats.incidentsInserted, 2604);

    const aprSaved = await storage.listIncidentsOfDay({
      serial,
      year: 2024,
      month: 4,
      day: 22,
    });
    assert.deepEqual(
      aprSaved.map((r) => r.id).sort((a, b) => a - b),
      [6000010, 24000010],
    );
  });

  it("terminates cleanly via strict interval shrink + seenRanges guard on intra-day M-reset pages", async () => {
    const serial = 876200564;
    const storage = new InMemoryStorage();
    const baseUrl = `https://api.emit.se/v1/incidents/${serial}?MinDate=2024-04-22`;
    const nextSet1 = btoa("idMmin=500&idPmin=0&idRmin=0");
    const nextUrl1 = `${baseUrl}&f=${nextSet1}`;

    // Page size = 2: main page returns ids [100, 101] on same day -> leading gap [0..99]
    const mainRows = [
      makeTagPass(100, 1, "2024-04-22", "18:20:00.000", 1, serial),
      makeTagPass(101, 2, "2024-04-22", "18:20:01.000", 2, serial),
    ];
    // Gap [0..99] also fills pageSize=2 with an intra-day M-reset returning [50, 51]
    // -> triggers strictly smaller sub-gaps [0..49] and [52..99] (each < pageSize)
    // Even if a broken mock tried returning the same minId=0 / maxId=99, strict shrink blocks infinite loops.
    const subRowsSameBounds = [
      makeTagPass(0, 1, "2024-04-22", "18:16:00.000", 3, serial),
      makeTagPass(99, 1, "2024-04-22", "18:19:00.000", 4, serial),
    ];

    let fetchCount = 0;
    const transport: EmitTransport = {
      async fetchPage(url) {
        fetchCount += 1;
        if (fetchCount > 10) {
          throw new Error("Infinite gap recursion detected");
        }
        const fParam = new URL(url).searchParams.get("f");
        const decodedF = fParam ? atob(fParam) : "";
        const cursor = parseEmitCursorF(fParam);
        if (url === baseUrl) {
          return makePage(mainRows, nextUrl1, nextSet1, serial);
        }
        if (cursor && decodedF.includes("idMmax=99")) {
          // Intentionally returns boundary ids [0, 99] on [0..99] (zero interval shrink!)
          return makePage(subRowsSameBounds, nextUrl1, nextSet1, serial);
        }
        return makePage([], nextUrl1, nextSet1, serial);
      },
    };

    const stats = await pollEmitIncidents({
      serial,
      storage,
      transport,
      from: "2024-04-22",
      once: true,
      tagPassMessagePageSize: 2,
      maxTagPassGapPages: 10,
      resumeFromCheckpoint: false,
    });

    assert.equal(stats.errors, 0);
    // Bounded termination: main + [0..99] + [1..98] + nextUrl1 (no infinite loop)
    assert.ok(fetchCount <= 5, `Expected bounded fetches, got ${fetchCount}`);
    assert.equal(stats.incidentsInserted, 4);
  });

  it("detects same-day receiver reboot M-reset gaps and filters incidents before from date", async () => {
    const serial = 876200564;
    // Same day, receiver rebooted between Id 1001 (M=2) and Id 2000 (M=1)
    const run1a = makePort(1000, 1, "2026-12-20", "09:00:01.000", "0-1", serial);
    const run1b = makePort(1001, 2, "2026-12-20", "09:00:02.000", "0-1", serial);
    const run2a = makePort(2000, 1, "2026-12-20", "10:00:01.000", "0-1", serial);
    const run2b = makePort(2001, 2, "2026-12-20", "10:00:02.000", "0-1", serial);
    assert.deepEqual(findPortMessageIdGaps([run1a, run2a, run1b, run2b], 4), [
      { minId: 1002, maxId: 1999 },
    ]);

    // Incidents before `from` date must be filtered out instead of saved/poisoning outbox
    const storage = new InMemoryStorage();
    const prevDay = makeTagPass(10, 1, "2026-12-19", "23:59:59.000", 50, serial);
    const raceDay = makeTagPass(11, 2, "2026-12-20", "09:05:00.000", 51, serial);
    const nextUrl = `https://api.emit.se/v1/incidents/${serial}?MinDate=20261220000000&f=done`;
    const stats = await pollEmitIncidents({
      serial,
      storage,
      transport: {
        async fetchPage(url) {
          return makePage(url.includes("f=done") ? [] : [prevDay, raceDay], nextUrl, "done", serial);
        },
      },
      from: "2026-12-20",
      maxDate: "2026-12-20",
      once: true,
      continuationOnly: true,
    });
    assert.equal(stats.incidentsSeen, 1);
    assert.equal(stats.incidentsInserted, 1);
    assert.equal((await storage.listIncidentsOfDay({ serial, year: 2026, month: 12, day: 19 })).length, 0);
    assert.equal((await storage.listIncidentsOfDay({ serial, year: 2026, month: 12, day: 20 })).length, 1);
  });
});
