import { describe, it } from "node:test";
import assert from "node:assert/strict";
import "../helpers/temporal_polyfill.ts";
import { Hono } from "hono";
import { createNanotimeApi } from "../api/api.ts";
import { signPayload } from "../api/auth.ts";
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
    assert.equal(sigEvent.device, "1001");
    assert.equal(sigEvent.by, undefined);
    assert.equal("timer" in sigEvent ? sigEvent.timer : undefined, undefined);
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
      device: "1001",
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
      device: "1001",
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
      device: "2002",
      tag: "555111",
    });
  });
});
