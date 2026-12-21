import { describe, it } from "node:test";
import assert from "node:assert/strict";
import "../helpers/temporal_polyfill.ts";
import { Hono } from "hono";
import { createNanotimeApi } from "../api/api.ts";
import { signPayload } from "../api/auth.ts";
import type { EmitTransport } from "../ingest/emit/poller.ts";
import { raceEmitWindow } from "../ingest/emit/relay_protocol.ts";
import { ingestRaceTimingBatch, pollRaceTimingOnce } from "../ingest/emit/sync_race.ts";
import { raceEmitPollScope } from "../ingest/emit/time_cursor.ts";
import type { EmitIncidentApiV1, EmitUnitStatus } from "../ingest/emit/types.ts";
import { InMemoryStorage } from "./memory.ts";
import {
  publishRaceSnapshots,
  type R2BucketLike,
  type R2HttpMetadata,
  raceSnapshotKey,
  serveR2RawEmitChunk,
  serveR2SignalChunk,
  serveR2Snapshot,
} from "./r2_snapshots.ts";
import {
  appendLiveSignalChunk,
  buildRaceDualChunks,
  geometricChunkLines,
  publishRaceSignalChunks,
  rawEmitChunkKey,
  signalChunkKey,
} from "./signal_chunks.ts";
import { processIncidentIntoSignals } from "../timing/engine.ts";
import { reduceRaceState } from "../timing/reduce_race.ts";
import { decodeSignalFrame } from "../timing/signal_binary.ts";
import type { Race, Starter } from "../types.ts";

class MockR2Bucket implements R2BucketLike {
  store = new Map<
    string,
    { body: string; bytes: Uint8Array; httpMetadata?: R2HttpMetadata; etag: string }
  >();
  #seq = 0;

  async put(
    key: string,
    value: string | ArrayBuffer | ArrayBufferView | ReadableStream,
    options?: { httpMetadata?: R2HttpMetadata },
  ) {
    let bytes: Uint8Array;
    let body: string;
    if (typeof value === "string") {
      body = value;
      bytes = new TextEncoder().encode(value);
    } else if (value instanceof ArrayBuffer) {
      bytes = new Uint8Array(value.slice(0));
      body = new TextDecoder().decode(bytes);
    } else if (ArrayBuffer.isView(value)) {
      bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice();
      body = new TextDecoder().decode(bytes);
    } else {
      body = String(value);
      bytes = new TextEncoder().encode(body);
    }
    const etag = `"v${++this.#seq}"`;
    this.store.set(key, { body, bytes, httpMetadata: options?.httpMetadata, etag });
  }

  async get(key: string) {
    const entry = this.store.get(key);
    if (!entry) return null;
    return {
      body: null,
      httpEtag: entry.etag,
      httpMetadata: entry.httpMetadata,
      async text() {
        return entry.body;
      },
      async arrayBuffer() {
        return entry.bytes.buffer.slice(
          entry.bytes.byteOffset,
          entry.bytes.byteOffset + entry.bytes.byteLength,
        );
      },
    };
  }
}

const sampleRace: Race = {
  id: "01testrace0000000000000000",
  name: "Test Race 2026",
  active: {
    from: "2026-12-12T10:00:00+01:00[Europe/Oslo]",
    until: "2026-12-12T15:00:00+01:00[Europe/Oslo]",
    timeZone: "Europe/Oslo",
  },
  timers: [
    {
      id: "1001",
      type: "emit",
      name: "Mål",
      role: "finish",
      via: "https://api.emit.se/v1",
      serial: 1001,
      code: 248,
    },
  ],
};

const sampleStarter: Starter = {
  id: "ath-1",
  bib: 10,
  gn: "Kari",
  fn: "Nordmann",
  gender: "f",
  cat: "K Senior",
  group: "5 km",
  club: "Kvaløysletta Skilag",
  tags: ["555111"],
  startplanned: "10:00:00",
};

describe("R2 per-race snapshots", () => {
  it("publishes per-race v0/race/{id} objects and serves with ETag/304", async () => {
    const storage = new InMemoryStorage();
    const bucket = new MockR2Bucket();
    const startNs = Temporal.ZonedDateTime.from(
      "2026-12-12T10:00:00+01:00[Europe/Oslo]",
    ).epochNanoseconds;
    await storage.saveRace(sampleRace);
    await storage.saveRaceAthlete(sampleRace.id, {
      ...sampleStarter,
      start: startNs,
    });
    const finNs = startNs + 15n * 60n * 1_000_000_000n;
    await storage.saveRaceTagSignal({
      raceId: sampleRace.id,
      timer: "1001",
      tag: "555111",
      seq: 1n,
      ns: finNs,
      code: 248,
    });

    const res = await publishRaceSnapshots(sampleRace, storage, bucket);
    assert.equal(res.signalChunks?.length, 1);
    const sigChunk = res.signalChunks![0];
    assert.match(sigChunk.name, /^000001-[0-9a-f]{12}\.nte0$/);
    assert.match(sigChunk.raw ?? "", /^000001-[0-9a-f]{12}\.txt$/);
    assert.deepEqual(res.written.sort(), [
      rawEmitChunkKey(sampleRace.id, sigChunk.raw!),
      signalChunkKey(sampleRace.id, sigChunk.name),
      raceSnapshotKey(sampleRace.id, "live"),
      raceSnapshotKey(sampleRace.id, "meta"),
      raceSnapshotKey(sampleRace.id, "startlist"),
      raceSnapshotKey(sampleRace.id, "times"),
    ].sort());

    // meta.json embeds signalChunks so completed races need 0 DB calls
    const metaObj = await bucket.get(raceSnapshotKey(sampleRace.id, "meta"));
    const metaJson = JSON.parse(await metaObj!.text());
    assert.equal(metaJson.race.signalChunks.length, 1);
    assert.equal(metaJson.race.signalChunks[0].name, sigChunk.name);

    // Byte-identical raw/emit chunk served with immutable Cache-Control
    const rawRes = await serveR2RawEmitChunk(
      bucket,
      sampleRace.id,
      sigChunk.raw!,
    );
    assert.equal(rawRes?.status, 200);
    assert.match(rawRes?.headers.get("cache-control") ?? "", /immutable/);
    const rawBody = await rawRes!.text();
    assert.match(rawBody, /Y1001\tBM\tE10:15:00\.000\tN555111/);

    // Interpreted signal chunk is compact binary NT0 (raw lives in cold raw/emit/*.txt)
    const sigRes = await serveR2SignalChunk(
      bucket,
      sampleRace.id,
      sigChunk.name,
    );
    assert.equal(sigRes?.status, 200);
    assert.equal(sigRes?.headers.get("content-type"), "application/octet-stream");
    assert.match(sigRes?.headers.get("cache-control") ?? "", /immutable/);
    const sigBytes = new Uint8Array(await sigRes!.arrayBuffer());
    const [sigEvent] = decodeSignalFrame(sigBytes);
    assert.equal(sigEvent.v, 0);
    assert.equal(sigEvent.op, "pass");
    assert.equal(sigEvent.src, "emit");
    assert.equal(sigEvent.timer, "1001");
    assert.equal(sigEvent.by, undefined);
    assert.equal("device" in sigEvent, false);
    assert.equal("code" in sigEvent ? sigEvent.code : undefined, undefined);
    assert.equal("seq" in sigEvent ? sigEvent.seq : undefined, undefined);
    assert.equal("tag" in sigEvent ? sigEvent.tag : undefined, "555111");
    assert.equal(sigEvent.raw, undefined);

    const app = new Hono();
    app.get("/times/:id", async (c) => {
      const hit = await serveR2Snapshot(c, bucket, c.req.param("id"), "times");
      return hit ?? c.text("miss", 404);
    });

    const r1 = await app.request(`/times/${sampleRace.id}`);
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get("x-nanotime-source"), "r2");
    assert.match(r1.headers.get("cache-control") ?? "", /max-age=1/);
    const etag = r1.headers.get("etag")!;
    assert.ok(etag);
    const body = await r1.text();
    const parsed = JSON.parse(body.trim());
    assert.equal(parsed.id, "ath-1");
    assert.equal(parsed.used, "PT15M");

    // Conditional 304
    const r2 = await app.request(`/times/${sampleRace.id}`, {
      headers: { "if-none-match": etag },
    });
    assert.equal(r2.status, 304);

    // Miss falls through
    const r3 = await app.request("/times/nonexistent");
    assert.equal(r3.status, 404);
  });

  it("supports hot-only publish (times + live) without touching meta/startlist", async () => {
    const storage = new InMemoryStorage();
    const bucket = new MockR2Bucket();
    await storage.saveRace(sampleRace);
    await storage.saveRaceAthlete(sampleRace.id, sampleStarter);

    const res = await publishRaceSnapshots(sampleRace, storage, bucket, {
      only: ["times", "live"],
    });
    assert.deepEqual(res.written.sort(), [
      `v0/race/${sampleRace.id}/live.ndjson`,
      `v0/race/${sampleRace.id}/times.ndjson`,
    ]);
    assert.equal(bucket.store.size, 2);
  });

  it("appends incremental dual chunks + operator camera/blame events and serves ?after= deltas", async () => {
    const storage = new InMemoryStorage();
    const bucket = new MockR2Bucket();
    await storage.saveOrg({
      id: "org_r2_test",
      name: "Test IL",
      country: "NO",
      adm1: "",
      adm2: "",
      venues: [],
      operators: ["op@nanotime.app"],
    });
    const raceWithOrg: Race = {
      ...sampleRace,
      orgs: [{ id: "org_r2_test", name: "Test IL", country: "NO" }],
    };
    await storage.saveRace(raceWithOrg);
    await storage.saveRaceAthlete(raceWithOrg.id, sampleStarter);

    const c1 = await appendLiveSignalChunk(
      raceWithOrg,
      {
        rawEmitLines: [
          "!1\tY1001\tBM\tE10:10:00.123\tN555111\tC66\tM1\tz2026-12-12 10:10:00",
        ],
      },
      storage,
      bucket,
    );
    assert.equal(c1?.seq, 1);
    assert.ok(c1?.raw?.endsWith(".txt"));

    const authConfig = {
      authSecret: "test-secret-key",
      operatorEmails: "op@nanotime.app",
    };
    const api = createNanotimeApi(storage, undefined, authConfig, bucket);

    // Unauthenticated POST is rejected
    const unauth = await api.request(`/race/${sampleRace.id}/signal`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        op: "pass",
        src: "camera",
        athleteId: "ath-1",
        station: "finish",
        ns: "1797067200000000000",
        note: "Photo finish",
      }),
    });
    assert.equal(unauth.status, 401);

    // Authenticated operator appends an immutable camera finish with blame
    const cookieVal = await signPayload(
      {
        typ: "session",
        sub: "u1",
        email: "op@nanotime.app",
        name: "Operator",
        exp: Date.now() + 3_600_000,
      },
      authConfig.authSecret,
    );
    const created = await api.request(`/race/${sampleRace.id}/signal`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: `nanotime_session=${cookieVal}`,
      },
      body: JSON.stringify({
        id: "cam-ev-1",
        op: "pass",
        src: "camera",
        athleteId: "ath-1",
        station: "finish",
        ns: "1797067200000000000",
        note: "Photo finish (dead chip)",
      }),
    });
    assert.equal(created.status, 201);
    const createdJson = (await created.json()) as {
      inserted: boolean;
      event: { by: string; src: string; op: string; note: string };
      chunk: { seq: number; name: string };
    };
    assert.equal(createdJson.inserted, true);
    assert.equal(createdJson.event.by, "op@nanotime.app");
    assert.equal(createdJson.event.src, "camera");
    assert.equal(createdJson.event.note, "Photo finish (dead chip)");
    assert.equal(createdJson.chunk.seq, 2);

    // meta.json in R2 was refreshed to include the new operator chunk #2
    const refreshedMetaRaw = bucket.store.get(`v0/race/${sampleRace.id}/meta.json`)?.body;
    assert.ok(refreshedMetaRaw);
    const refreshedMeta = JSON.parse(refreshedMetaRaw) as {
      race: { signalChunks?: { seq: number; name: string }[] };
    };
    assert.equal(refreshedMeta.race.signalChunks?.length, 2);
    assert.equal(refreshedMeta.race.signalChunks?.[1]?.name, createdJson.chunk.name);

    // Retrying the exact same event id is idempotent (no duplicate chunk #3!)
    const dupRetry = await api.request(`/race/${sampleRace.id}/signal`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: `nanotime_session=${cookieVal}`,
      },
      body: JSON.stringify({
        id: "cam-ev-1",
        op: "pass",
        src: "camera",
        athleteId: "ath-1",
        station: "finish",
        ns: "1797067200000000000",
        note: "Photo finish (dead chip)",
      }),
    });
    assert.equal(dupRetry.status, 200);
    const dupJson = (await dupRetry.json()) as { inserted: boolean; chunk: unknown };
    assert.equal(dupJson.inserted, false);
    assert.equal(dupJson.chunk, null);

    // Cross-origin POST is blocked by CSRF guard even with valid operator cookie
    const csrfBlocked = await api.request(`/race/${sampleRace.id}/signal`, {
      method: "POST",
      headers: {
        origin: "https://evil.example",
        "content-type": "application/json",
        cookie: `nanotime_session=${cookieVal}`,
      },
      body: JSON.stringify({
        op: "flag",
        athleteId: "ath-1",
        status: "DNS",
      }),
    });
    assert.equal(csrfBlocked.status, 403);

    // Unauthenticated ?debug=1 live watch stream is rejected
    const debugUnauth = await api.request(`/live/${sampleRace.id}?debug=1`);
    assert.equal(debugUnauth.status, 401);

    // Delta manifest ?after=1 returns ONLY the operator chunk #2
    const rDelta = await api.request(`/race/${sampleRace.id}/chunks?after=1`);
    assert.equal(rDelta.status, 200);
    const deltaBody = (await rDelta.json()) as {
      chunks: { seq: number; name: string }[];
    };
    assert.equal(deltaBody.chunks.length, 1);
    assert.equal(deltaBody.chunks[0].seq, 2);
    assert.equal(deltaBody.chunks[0].name, createdJson.chunk.name);

    // Verify stored event persists for full replay & compaction
    const storedEvents = await storage.listRaceEvents(sampleRace.id);
    assert.equal(storedEvents.length, 1);
    assert.equal(storedEvents[0].by, "op@nanotime.app");
  });

  it("resolves stale manifest chunk hashes by seq in local fallback and 404s unknown chunk names", async () => {
    const storage = new InMemoryStorage();
    await storage.saveRace(sampleRace);
    await storage.saveRaceAthlete(sampleRace.id, sampleStarter);
    await storage.saveRaceTagSignal({
      raceId: sampleRace.id,
      tag: "555111",
      timer: "1001",
      seq: 1n,
      ns: Temporal.ZonedDateTime.from("2026-12-12T10:15:00+01:00[Europe/Oslo]")
        .epochNanoseconds,
      id: "emit:77",
      code: 248,
    });
    // Simulate a pre-migration stored manifest hash that differs from rebuilt hash
    await storage.appendRaceSignalChunk(sampleRace.id, {
      name: "000001-111122223333.ndjson",
      lines: 1,
      raw: "000001-444455556666.txt",
    });

    const api = createNanotimeApi(storage);
    const staleHit = await api.request(
      `/race/${sampleRace.id}/signal/000001-111122223333.ndjson`,
    );
    assert.equal(staleHit.status, 200);
    assert.equal(staleHit.headers.get("cache-control"), "no-store");
    assert.ok((await staleHit.text()).includes('"tag":"555111"'));

    const staleRaw = await api.request(
      `/race/${sampleRace.id}/raw/emit/000001-444455556666.txt`,
    );
    assert.equal(staleRaw.status, 200);

    // Unknown or malformed chunk names must return 404 immediately
    assert.equal(
      (await api.request(`/race/${sampleRace.id}/signal/000001-deadbeef0000.ndjson`)).status,
      404,
    );
    assert.equal(
      (await api.request(`/race/${sampleRace.id}/signal/../../etc/passwd`)).status,
      404,
    );
  });

  it("preserves malformed and future-format Emit lines verbatim in raw/emit and emits op:raw signals", async () => {
    const storage = new InMemoryStorage();
    const bucket = new MockR2Bucket();
    await storage.saveRace(sampleRace);
    await storage.saveRaceAthlete(sampleRace.id, sampleStarter);

    const validLine =
      "!1001\tY1001\tBM\tE10:15:00.000\tT00:15:00.000\tN555111\tC248\tO0\tM1\tz2026-12-12 10:15:01";
    const missingELine =
      "!29534546\tY1001\tBM\tN61\tM885\tz2026-12-12 13:20:59";
    const futureTypeLine =
      "!29534599\tY1001\tBX\tQfuture-payload\tM886\tz2026-12-12 13:21:05";
    const outOfRangeLine =
      "!29534600\tY1001\tBM\tN61\tM887\tz2026-12-11 09:00:00";

    // processIncidentIntoSignals keeps in-range unparsed lines as kind:"raw" and ignores out-of-range
    const rMissing = await processIncidentIntoSignals({
      race: sampleRace,
      incident: {
        OriginalMessage: missingELine,
        ServerTimeStamp: "2026-12-12 13:20:59",
      } as never,
      storage,
    });
    assert.equal(rMissing.kind, "raw");

    const rFuture = await processIncidentIntoSignals({
      race: sampleRace,
      incident: {
        OriginalMessage: futureTypeLine,
        ServerTimeStamp: "2026-12-12 13:21:05",
      } as never,
      storage,
    });
    assert.equal(rFuture.kind, "raw");

    const rOutside = await processIncidentIntoSignals({
      race: sampleRace,
      incident: {
        OriginalMessage: outOfRangeLine,
        ServerTimeStamp: "2026-12-11 09:00:00",
      } as never,
      storage,
    });
    assert.equal(rOutside.kind, "ignored");

    // Store all three race-day incidents in storage and build dual chunks
    for (const [id, msg, ts, seq] of [
      [1001, validLine, "2026-12-12 10:15:01", 1],
      [29534546, missingELine, "2026-12-12 13:20:59", 885],
      [29534599, futureTypeLine, "2026-12-12 13:21:05", 886],
    ] as const) {
      await storage.saveIncident({
        Id: id,
        UnitId: 1001,
        IncidentNumber: seq,
        PostCode: 248,
        MessageType: "TagPassMessage",
        OriginalMessage: msg,
        ServerTimeStamp: ts,
        IncidentTimeStamp: "",
        TransponderNumber: 61,
      });
    }

    const built = await buildRaceDualChunks(sampleRace, storage);
    assert.equal(built.length, 1);
    const rawLines = (built[0].rawBody ?? "").trim().split("\n");
    assert.deepEqual(rawLines, [validLine, missingELine, futureTypeLine]);

    assert.ok(built[0].signalBody instanceof Uint8Array);
    const signalEvents = decodeSignalFrame(built[0].signalBody);
    assert.equal(signalEvents.length, 3);
    assert.equal(signalEvents[0].v, 0);
    assert.equal(signalEvents[0].op, "pass");
    assert.equal(signalEvents[0].raw, undefined);
    assert.equal(signalEvents[1].v, 0);
    assert.equal(signalEvents[1].op, "raw");
    assert.equal(
      signalEvents[1].op === "raw" ? signalEvents[1].reason : undefined,
      "missing-timestamp",
    );
    assert.equal(
      signalEvents[1].op === "raw" ? signalEvents[1].tag : undefined,
      "61",
    );
    assert.equal(signalEvents[1].raw, missingELine);
    assert.equal(signalEvents[2].v, 0);
    assert.equal(signalEvents[2].op, "raw");
    assert.equal(
      signalEvents[2].op === "raw" ? signalEvents[2].reason : undefined,
      "unknown-type:X",
    );
    assert.equal(signalEvents[2].raw, futureTypeLine);

    // reduceRaceState preserves op:raw in signalLog without affecting timing results
    const reduced = reduceRaceState({
      race: sampleRace,
      initialStarters: [sampleStarter],
      events: signalEvents,
    });
    assert.equal(reduced.signalLog.length, 3);
    assert.equal(
      reduced.resultsByAthleteId.get("ath-1")?.usedDurationIso,
      "PT15M",
    );

    // Live append of a batch containing ONLY an unparsed future line still persists raw + signal chunks
    const liveChunk = await appendLiveSignalChunk(
      sampleRace,
      { rawEmitLines: [futureTypeLine] },
      storage,
      bucket,
    );
    assert.ok(liveChunk);
    assert.ok(liveChunk.raw);
    assert.equal(liveChunk.lines, 1);
    const storedRaw = bucket.store.get(
      rawEmitChunkKey(sampleRace.id, liveChunk.raw!),
    );
    assert.equal(storedRaw?.body.trim(), futureTypeLine);
    const storedSig = bucket.store.get(
      signalChunkKey(sampleRace.id, liveChunk.name),
    );
    const [liveEvent] = decodeSignalFrame(storedSig!.bytes);
    assert.equal(liveEvent.v, 0);
    assert.equal(liveEvent.op, "raw");
    assert.equal(liveEvent.raw, futureTypeLine);
  });

  it("emits unified v:0 start signals for gate trigger, start-mat chip, and release telemetry", async () => {
    const storage = new InMemoryStorage();
    const bucket = new MockR2Bucket();
    const raceWithStartMat: Race = {
      ...sampleRace,
      timers: [
        ...sampleRace.timers,
        { id: "2002", serial: 2002, name: "Start", role: "start" } as never,
      ],
    };
    await storage.saveRace(raceWithStartMat);
    await storage.saveRaceAthlete(raceWithStartMat.id, sampleStarter);

    const gateReleaseLine =
      "!6933476\tY1001\tBP\tF0-0 10:00:00.250\tC248\tM64\tW10:00:00.260\tz2026-12-12 10:00:00";
    const gateTriggerLine =
      "!6933477\tY1001\tBP\tF0-1 10:00:00.500\tC248\tM65\tW10:00:00.510\tz2026-12-12 10:00:00";
    const startMatChipLine =
      "!6933478\tY2002\tBM\tE10:00:01.000\tN555111\tC100\tM1\tz2026-12-12 10:00:01";

    const liveChunk = await appendLiveSignalChunk(
      raceWithStartMat,
      { rawEmitLines: [gateReleaseLine, gateTriggerLine, startMatChipLine] },
      storage,
      bucket,
    );
    assert.ok(liveChunk);

    const storedSig = bucket.store.get(
      signalChunkKey(raceWithStartMat.id, liveChunk.name),
    );
    const events = decodeSignalFrame(storedSig!.bytes);
    assert.equal(events.length, 3);

    // F0-0 -> hardware release telemetry (debug only, not a start pulse)
    assert.deepEqual(events[0], {
      v: 0,
      op: "gate",
      id: "emit:1001:6933476",
      ns: Temporal.ZonedDateTime.from(
        "2026-12-12T10:00:00.250+01:00[Europe/Oslo]",
      ).epochNanoseconds,
      src: "gate",
      timer: "1001",
      gate: "start",
      state: "release",
    });

    // F0-1 -> generic start signal from gate
    assert.deepEqual(events[1], {
      v: 0,
      op: "start",
      id: "emit:1001:6933477",
      ns: Temporal.ZonedDateTime.from(
        "2026-12-12T10:00:00.500+01:00[Europe/Oslo]",
      ).epochNanoseconds,
      src: "gate",
      timer: "1001",
    });

    // Dedicated start-only chip mat -> generic start signal from emit with tag
    assert.deepEqual(events[2], {
      v: 0,
      op: "start",
      id: "emit:2002:6933478",
      ns: Temporal.ZonedDateTime.from(
        "2026-12-12T10:00:01.000+01:00[Europe/Oslo]",
      ).epochNanoseconds,
      src: "emit",
      timer: "2002",
      tag: "555111",
    });
  });
});

describe("geometric signal chunking (R1)", () => {
  it("computes geometricChunkLines doubling from 1000 up to 64000 cap", () => {
    const seqs = [0, 1, 2, 3, 4, 5, 6, 7, 8, 50];
    assert.deepEqual(
      seqs.map((seq) => geometricChunkLines(seq)),
      [1000, 1000, 2000, 4000, 8000, 16000, 32000, 64000, 64000, 64000],
    );
  });

  it("slices 130,000 events + raw emit entries into geometric chunks 1..8, respects maxLinesPerChunk override, and appends seq 9 delta without coalescing", async () => {
    const storage = new InMemoryStorage();
    await storage.saveRace(sampleRace);
    const startNs = Temporal.ZonedDateTime.from(
      "2026-12-12T10:00:00+01:00[Europe/Oslo]",
    ).epochNanoseconds;

    for (let i = 0; i < 130_000; i++) {
      await storage.saveRaceTagSignal({
        raceId: sampleRace.id,
        timer: "1001",
        tag: "555111",
        seq: BigInt(i + 1),
        ns: startNs + BigInt(i) * 100_000_000n,
        code: 248,
      });
    }

    const built = await buildRaceDualChunks(sampleRace, storage);
    const expectedLineCounts = [1000, 2000, 4000, 8000, 16000, 32000, 64000, 3000];
    assert.deepEqual(
      built.map((c) => c.seq),
      [1, 2, 3, 4, 5, 6, 7, 8],
    );
    assert.deepEqual(
      built.map((c) => c.lines),
      expectedLineCounts,
    );

    let prevUntilNs: bigint | undefined;
    for (let idx = 0; idx < built.length; idx++) {
      const chunk = built[idx];
      const expectedLines = expectedLineCounts[idx];
      assert.ok(chunk.rawName);
      assert.ok(chunk.rawBody);
      assert.equal(chunk.rawBody.trimEnd().split("\n").length, expectedLines);
      assert.ok(chunk.signalBody instanceof Uint8Array);
      assert.ok(chunk.fromNs);
      assert.ok(chunk.untilNs);

      const decoded = decodeSignalFrame(chunk.signalBody);
      assert.equal(decoded.length, expectedLines);
      assert.equal(decoded[0]?.ns.toString(), chunk.fromNs);
      assert.equal(decoded[decoded.length - 1]?.ns.toString(), chunk.untilNs);
      assert.ok(BigInt(chunk.fromNs) <= BigInt(chunk.untilNs));
      if (prevUntilNs !== undefined) {
        assert.ok(BigInt(chunk.fromNs) >= prevUntilNs);
      }
      prevUntilNs = BigInt(chunk.untilNs);
    }

    // Explicit maxLinesPerChunk override remains respected
    const smallStorage = new InMemoryStorage();
    await smallStorage.saveRace(sampleRace);
    for (let i = 0; i < 5; i++) {
      await smallStorage.saveRaceTagSignal({
        raceId: sampleRace.id,
        timer: "1001",
        tag: "555111",
        seq: BigInt(i + 1),
        ns: startNs + BigInt(i) * 1_000_000_000n,
        code: 248,
      });
    }
    const fixedChunks = await buildRaceDualChunks(sampleRace, smallStorage, 2);
    assert.deepEqual(
      fixedChunks.map((c) => ({ seq: c.seq, lines: c.lines })),
      [
        { seq: 1, lines: 2 },
        { seq: 2, lines: 2 },
        { seq: 3, lines: 1 },
      ],
    );

    // Seeding then appending live delta writes seq = 9 without rewriting/coalescing chunks 1..8
    const bucket = new MockR2Bucket();
    const published = await publishRaceSignalChunks(sampleRace, storage, bucket);
    assert.equal(published.chunks.length, 8);

    const initialManifest = await storage.listRaceSignalChunks(sampleRace.id);
    assert.equal(initialManifest.length, 8);
    const initialEtags = new Map(
      [...bucket.store.entries()].map(([key, entry]) => [key, entry.etag]),
    );

    const delta = await appendLiveSignalChunk(
      sampleRace,
      {
        rawEmitLines: [
          "!900001\tY1001\tBM\tE14:00:00.000\tN555111\tC248\tM900001\tz2026-12-12 14:00:00",
          "!900002\tY1001\tBM\tE14:00:01.000\tN555111\tC248\tM900002\tz2026-12-12 14:00:01",
        ],
      },
      storage,
      bucket,
    );
    assert.ok(delta);
    assert.equal(delta.seq, 9);
    assert.equal(delta.lines, 2);
    assert.match(delta.name, /^000009-[0-9a-f]{12}\.nte0$/);
    assert.match(delta.raw ?? "", /^000009-[0-9a-f]{12}\.txt$/);

    const afterManifest = await storage.listRaceSignalChunks(sampleRace.id);
    assert.equal(afterManifest.length, 9);
    assert.deepEqual(afterManifest.slice(0, 8), initialManifest);
    assert.deepEqual(afterManifest[8], delta);

    for (const [key, etag] of initialEtags) {
      assert.equal(bucket.store.get(key)?.etag, etag);
    }
    const deltaBytes = bucket.store.get(signalChunkKey(sampleRace.id, delta.name))?.bytes;
    assert.ok(deltaBytes);
    assert.equal(decodeSignalFrame(deltaBytes).length, 2);
  });
});

describe("R2_PRIVATE protected bucket isolation & Cache-Control: private, no-store (R2)", () => {
  it("routes private race ingest, poll, POST /signal, and POST+PATCH /athletes strictly to R2_PRIVATE with private, no-store and keeps private Ideal Run 1 for operators", async () => {
    const storage = new InMemoryStorage();
    const r2Public = new MockR2Bucket();
    const r2Private = new MockR2Bucket();

    await storage.saveOrg({
      id: "org_priv",
      name: "Private IL",
      country: "NO",
      adm1: "",
      adm2: "",
      venues: [],
      operators: ["op@priv.no"],
    });

    const tz = "Europe/Oslo";
    const today = Temporal.Now.plainDateISO(tz).toString();
    const privateRace: Race = {
      ...sampleRace,
      id: "priv_r2_isolation",
      public: false,
      orgs: [{ id: "org_priv", name: "Private IL", country: "NO" }],
      active: {
        from: `${today}T00:00:00+01:00[${tz}]`,
        until: `${today}T23:59:59+01:00[${tz}]`,
        timeZone: tz,
      },
      competition: "ideal",
      startType: "mass",
      runs: [
        { run: 1, start: "10:00:00", end: "10:20:00", durationMinutes: 20 },
        { run: 2, start: "10:30:00", end: "10:50:00", durationMinutes: 20 },
      ],
    };
    await storage.saveRace(privateRace);

    const authConfig = {
      authSecret: "priv-test-secret",
      operatorEmails: "op@priv.no",
    };
    const api = createNanotimeApi(
      storage,
      undefined,
      authConfig,
      r2Public,
      undefined,
      undefined,
      r2Private,
    );
    const cookieVal = await signPayload(
      {
        typ: "session",
        sub: "op1",
        email: "op@priv.no",
        name: "Operator",
        exp: Date.now() + 3_600_000,
      },
      authConfig.authSecret,
    );
    const opHeaders = {
      origin: "https://nanotime.app",
      "content-type": "application/json",
      cookie: `nanotime_session=${cookieVal}`,
    };

    // 1. POST /api/race/:id/athletes writes startlist/meta/times/live ONLY to R2_PRIVATE
    const addAthRes = await api.request(`https://nanotime.app/race/${privateRace.id}/athletes`, {
      method: "POST",
      headers: opHeaders,
      body: JSON.stringify({
        gn: "Ada",
        fn: "Private",
        bib: 10,
        cat: "K",
        tag1: "555111",
        startplanned: "10:00:00",
      }),
    });
    assert.equal(addAthRes.status, 201);
    const addedAth = ((await addAthRes.json()) as { athletes: [{ id: string }] }).athletes[0];
    assert.equal(r2Public.store.size, 0, "POST /athletes on private race must not write to public R2");
    assert.ok(r2Private.store.has(raceSnapshotKey(privateRace.id, "meta")));
    assert.ok(r2Private.store.has(raceSnapshotKey(privateRace.id, "startlist")));
    assert.ok(r2Private.store.has(raceSnapshotKey(privateRace.id, "times")));
    assert.ok(r2Private.store.has(raceSnapshotKey(privateRace.id, "live")));

    // 2. ingestRaceTimingBatch with unpaired Ideal Run 1 writes .nte0, .txt, meta, times, live ONLY to R2_PRIVATE
    const ingestLine = `!1\tY1001\tBM\tE10:05:00.000\tT00:05:00.000\tN555111\tC248\tO0\tM1\tz${today} 10:05:00`;
    await ingestRaceTimingBatch(
      storage,
      privateRace,
      [{
        Id: 1,
        UnitId: 1001,
        IncidentNumber: 1,
        PostCode: 248,
        MessageType: "TagPassMessage",
        OriginalMessage: ingestLine,
        ServerTimeStamp: `${today}T10:05:00`,
        IncidentTimeStamp: "10:05:00.000",
        TransponderNumber: 555111,
      }],
      { r2: r2Public, r2Private },
    );
    assert.equal(r2Public.store.size, 0, "ingestRaceTimingBatch on private race must not write to public R2");

    // Verify private Ideal keeps unpaired Run 1 in R2_PRIVATE for operators
    const timesBody1 = r2Private.store.get(raceSnapshotKey(privateRace.id, "times"))?.body ?? "";
    const timesRow1 = JSON.parse(timesBody1.trim()) as {
      status: string;
      runs?: Array<{ run: number; finish: string | null; used: string | null }>;
    };
    assert.equal(timesRow1.status, "STARTED");
    assert.equal(timesRow1.runs?.length, 2);
    assert.equal(timesRow1.runs?.[0]?.used, "PT5M");
    assert.equal(timesRow1.runs?.[1]?.finish, null);
    const liveBody1 = r2Private.store.get(raceSnapshotKey(privateRace.id, "live"))?.body ?? "";
    assert.match(liveBody1, /555111|Ada/);

    // 3. pollRaceTimingOnce writes ONLY to R2_PRIVATE
    const pollLine = `!2\tY1001\tBM\tE10:06:00.000\tT00:06:00.000\tN555222\tC248\tO0\tM2\tz${today} 10:06:00`;
    const mockTransport: EmitTransport = {
      async fetchPage(url: string): Promise<EmitIncidentApiV1> {
        return {
          Incidents: [{
            Id: 2,
            UnitId: 1001,
            IncidentNumber: 2,
            PostCode: 248,
            MessageType: "TagPassMessage",
            OriginalMessage: pollLine,
            ServerTimeStamp: `${today}T10:06:00`,
            IncidentTimeStamp: "10:06:00.000",
            TransponderNumber: 555222,
          }],
          UnitStatus: { SerialNumber: 1001, PostCode: 248 } as EmitUnitStatus,
          NextRequest: url,
          NextSet: url,
        };
      },
    };
    await pollRaceTimingOnce(storage, privateRace, {
      r2: r2Public,
      r2Private,
      transport: mockTransport,
      maxPages: 1,
    });
    assert.equal(r2Public.store.size, 0, "pollRaceTimingOnce on private race must not write to public R2");

    // 4. POST /api/race/:id/signal writes delta .nte0 + meta/times/live ONLY to R2_PRIVATE
    const sigRes = await api.request(`https://nanotime.app/race/${privateRace.id}/signal`, {
      method: "POST",
      headers: opHeaders,
      body: JSON.stringify({
        id: "priv-cam-1",
        op: "pass",
        src: "camera",
        athleteId: addedAth.id,
        station: "finish",
        ns: Temporal.ZonedDateTime.from(`${today}T10:07:00+01:00[${tz}]`).epochNanoseconds.toString(),
      }),
    });
    assert.equal(sigRes.status, 201);
    assert.equal(r2Public.store.size, 0, "POST /signal on private race must not write to public R2");

    // 5. PATCH /api/race/:id/athletes/:athleteId updates tag chunk + snapshots ONLY in R2_PRIVATE
    const patchAthRes = await api.request(
      `https://nanotime.app/race/${privateRace.id}/athletes/${addedAth.id}`,
      {
        method: "PATCH",
        headers: opHeaders,
        body: JSON.stringify({ tag1: "555999" }),
      },
    );
    assert.equal(patchAthRes.status, 200);
    assert.equal(r2Public.store.size, 0, "PATCH /athletes on private race must not write to public R2");

    // Verify all expected object kinds exist in R2_PRIVATE and every object has cacheControl: "private, no-store"
    const keys = [...r2Private.store.keys()];
    assert.ok(keys.some((k) => k.endsWith(".nte0")), "expected .nte0 signal chunk in R2_PRIVATE");
    assert.ok(keys.some((k) => k.endsWith(".txt")), "expected .txt raw emit chunk in R2_PRIVATE");
    assert.ok(keys.includes(raceSnapshotKey(privateRace.id, "meta")));
    assert.ok(keys.includes(raceSnapshotKey(privateRace.id, "startlist")));
    assert.ok(keys.includes(raceSnapshotKey(privateRace.id, "times")));
    assert.ok(keys.includes(raceSnapshotKey(privateRace.id, "live")));

    for (const [key, entry] of r2Private.store.entries()) {
      assert.equal(
        entry.httpMetadata?.cacheControl,
        "private, no-store",
        `Expected private, no-store cacheControl on R2_PRIVATE object ${key}`,
      );
    }

    // Verify serveR2* helpers enforce Cache-Control: private, no-store and Vary: Cookie
    const sigKey = keys.find((k) => k.endsWith(".nte0"))!;
    const rawKey = keys.find((k) => k.endsWith(".txt"))!;
    const sigName = sigKey.split("/").pop()!;
    const rawName = rawKey.split("/").pop()!;
    const sigServed = await serveR2SignalChunk(r2Private, privateRace.id, sigName, { private: true });
    assert.equal(sigServed?.headers.get("cache-control"), "private, no-store");
    assert.equal(sigServed?.headers.get("vary"), "Cookie");
    const rawServed = await serveR2RawEmitChunk(r2Private, privateRace.id, rawName, { private: true });
    assert.equal(rawServed?.headers.get("cache-control"), "private, no-store");
    assert.equal(rawServed?.headers.get("vary"), "Cookie");

    const snapApp = new Hono();
    snapApp.get("/meta/:id", async (c) =>
      (await serveR2Snapshot(c, r2Private, c.req.param("id"), "meta", { private: true })) ??
      c.text("miss", 404)
    );
    const snapRes = await snapApp.request(`/meta/${privateRace.id}`);
    assert.equal(snapRes.status, 200);
    assert.equal(snapRes.headers.get("cache-control"), "private, no-store");
    assert.equal(snapRes.headers.get("vary"), "Cookie");
    const snap304 = await snapApp.request(`/meta/${privateRace.id}`, {
      headers: { "if-none-match": snapRes.headers.get("etag")! },
    });
    assert.equal(snap304.status, 304);
    assert.equal(snap304.headers.get("cache-control"), "private, no-store");
    assert.equal(snap304.headers.get("vary"), "Cookie");
  });

  it("sets and recovers PollCheckpoint.publicationPending when R2_PRIVATE put fails for a private race", async () => {
    const storage = new InMemoryStorage();
    const r2Public = new MockR2Bucket();
    const r2Private = new MockR2Bucket();

    const tz = "Europe/Oslo";
    const today = Temporal.Now.plainDateISO(tz).toString();
    const privateRace: Race = {
      ...sampleRace,
      id: "priv_pub_pending",
      public: false,
      active: {
        from: `${today}T00:00:00+01:00[${tz}]`,
        until: `${today}T23:59:59+01:00[${tz}]`,
        timeZone: tz,
      },
    };
    await storage.saveRace(privateRace);
    await storage.saveRaceAthlete(privateRace.id, {
      ...sampleStarter,
      startplanned: "10:00:00",
    });

    const { from, until } = raceEmitWindow(privateRace);
    const scope = raceEmitPollScope(privateRace.id, from, until);
    const origPut = r2Private.put.bind(r2Private);
    let failWrites = true;
    r2Private.put = async (key, value, options) => {
      if (failWrites) throw new Error("Simulated R2_PRIVATE outage");
      return await origPut(key, value, options);
    };

    const incident = {
      Id: 501,
      UnitId: 1001,
      IncidentNumber: 501,
      PostCode: 248,
      MessageType: "TagPassMessage",
      OriginalMessage: `!501\tY1001\tBM\tE10:12:00.000\tT00:12:00.000\tN555111\tC248\tO0\tM501\tz${today} 10:12:00`,
      ServerTimeStamp: `${today}T10:12:00`,
      IncidentTimeStamp: "10:12:00.000",
      TransponderNumber: 555111,
    };

    await assert.rejects(
      () => ingestRaceTimingBatch(storage, privateRace, [incident], { r2: r2Public, r2Private }),
      /Simulated R2_PRIVATE outage/,
    );
    assert.equal(r2Public.store.size, 0);

    const pendingCp = await storage.getPollCheckpoint(1001, scope);
    assert.equal(pendingCp?.publicationPending, true);

    // Retry after R2_PRIVATE recovers -> repairs publication & clears publicationPending
    failWrites = false;
    await ingestRaceTimingBatch(storage, privateRace, [incident], { r2: r2Public, r2Private });
    assert.equal(r2Public.store.size, 0);

    const repairedCp = await storage.getPollCheckpoint(1001, scope);
    assert.equal(repairedCp?.publicationPending, undefined);
    assert.ok(r2Private.store.has(raceSnapshotKey(privateRace.id, "meta")));
    assert.ok(r2Private.store.has(raceSnapshotKey(privateRace.id, "times")));
    assert.ok(r2Private.store.has(raceSnapshotKey(privateRace.id, "live")));
    assert.ok([...r2Private.store.keys()].some((k) => k.endsWith(".nte0")));
  });
});
