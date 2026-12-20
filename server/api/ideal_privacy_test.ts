import "../helpers/temporal_polyfill.ts";
import { readdir, readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { RaceStateMachine } from "../../app/timing/race_machine.ts";
import { pollRaceTimingOnce } from "../ingest/emit/sync_race.ts";
import type { EmitTransport } from "../ingest/emit/poller.ts";
import type { EmitIncidentApiV1 } from "../ingest/emit/types.ts";
import {
  type D1DatabaseLike,
  type D1PreparedStatementLike,
  type D1Result,
  D1Storage,
} from "../storage/d1.ts";
import { InMemoryStorage } from "../storage/memory.ts";
import {
  publishRaceSnapshots,
  type R2BucketLike,
  type R2HttpMetadata,
  raceSnapshotKey,
  serveR2SignalChunk,
} from "../storage/r2_snapshots.ts";
import { buildRaceDualChunks } from "../storage/signal_chunks.ts";
import { processIncidentIntoSignals } from "../timing/engine.ts";
import { LiveEventBus } from "../timing/live_bus.ts";
import { decodeSignalFrame } from "../timing/signal_binary.ts";
import type { Org, Race, Starter } from "../types.ts";
import worker from "../worker_app.ts";
import { createNanotimeApi } from "./api.ts";
import { type AuthConfig, signPayload } from "./auth.ts";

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
      bytes = new Uint8Array(
        value.buffer,
        value.byteOffset,
        value.byteLength,
      ).slice();
      body = new TextDecoder().decode(bytes);
    } else {
      body = String(value);
      bytes = new TextEncoder().encode(body);
    }
    const etag = `"v${++this.#seq}"`;
    this.store.set(key, {
      body,
      bytes,
      httpMetadata: options?.httpMetadata,
      etag,
    });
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

  async delete(keys: string | string[]) {
    for (const k of Array.isArray(keys) ? keys : [keys]) {
      this.store.delete(k);
    }
  }
}

async function createMockD1(): Promise<{ db: D1DatabaseLike; close: () => void }> {
  const migrationsDir = new URL("../migrations/", import.meta.url);
  const files = (await readdir(migrationsDir))
    .filter((f) => f.endsWith(".sql"))
    .sort();
  const schemaSql = (
    await Promise.all(
      files.map((f) => readFile(new URL(f, migrationsDir), "utf8")),
    )
  ).join("\n");

  const sqlite = new DatabaseSync(
    ":memory:",
    { readBigInts: true } as unknown as ConstructorParameters<
      typeof DatabaseSync
    >[1],
  );
  sqlite.exec(schemaSql);

  const coerceRow = <T>(row: Record<string, unknown>): T => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(row)) {
      out[k] = typeof v === "bigint" ? Number(v) : v;
    }
    return out as T;
  };

  const makeStmt = (
    sql: string,
    bound: unknown[] = [],
  ): D1PreparedStatementLike & { _runSync: () => D1Result<unknown> } => ({
    bind(...values: unknown[]) {
      return makeStmt(sql, values);
    },
    first<T = Record<string, unknown>>(): Promise<T | null> {
      const row = sqlite.prepare(sql).get(...(bound as never[])) as
        | Record<string, unknown>
        | undefined;
      return Promise.resolve(row ? coerceRow<T>(row) : null);
    },
    _runSync(): D1Result<unknown> {
      const res = sqlite.prepare(sql).run(...(bound as never[]));
      return {
        results: [],
        success: true,
        meta: { changes: Number(res.changes) },
      };
    },
    run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
      const res = sqlite.prepare(sql).run(...(bound as never[]));
      return Promise.resolve({
        results: [],
        success: true,
        meta: { changes: Number(res.changes) },
      });
    },
    all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
      const rows = sqlite.prepare(sql).all(...(bound as never[])) as Array<
        Record<string, unknown>
      >;
      return Promise.resolve({
        results: rows.map((r) => coerceRow<T>(r)),
        success: true,
        meta: {},
      });
    },
  });

  const db: D1DatabaseLike = {
    prepare(query: string) {
      return makeStmt(query);
    },
    batch<T = unknown>(
      statements: D1PreparedStatementLike[],
    ): Promise<D1Result<T>[]> {
      sqlite.exec("BEGIN IMMEDIATE");
      try {
        const results: D1Result<T>[] = [];
        for (const stmt of statements) {
          const s = stmt as D1PreparedStatementLike & {
            _runSync: () => D1Result<T>;
          };
          results.push(s._runSync());
        }
        sqlite.exec("COMMIT");
        return Promise.resolve(results);
      } catch (err) {
        try {
          sqlite.exec("ROLLBACK");
        } catch {
          // ignore
        }
        return Promise.reject(err);
      }
    },
  };

  return { db, close: () => sqlite.close() };
}

const AUTH_CONFIG: AuthConfig = {
  googleClientId: "cid",
  googleClientSecret: "csec",
  authSecret: "ideal-privacy-test-secret",
  adminEmails: "admin@nanotime.app",
};

const makeCookie = async (email: string, name: string): Promise<string> => {
  const tok = await signPayload(
    {
      typ: "session",
      sub: email,
      email,
      name,
      exp: Date.now() + 60_000,
    },
    AUTH_CONFIG.authSecret!,
  );
  return `nanotime_session=${tok}`;
};

const buildTodayIdealFixture = (id = "race_ideal_priv_1") => {
  const tz = "Europe/Oslo";
  const today = Temporal.Now.plainDateISO(tz).toString();
  const from = Temporal.ZonedDateTime.from(`${today}T00:00:00+01:00[${tz}]`);
  const until = Temporal.ZonedDateTime.from(`${today}T23:59:59+01:00[${tz}]`);
  const org: Org = {
    id: "org_ksl",
    name: "Kvaløysletta Skilag",
    country: "NO",
    adm1: "Troms",
    adm2: "Tromsø",
    venues: [],
    operators: ["op@ksl.no"],
  };

  const race: Race = {
    id,
    name: "Klubbmesterskap Privacy Test",
    public: true,
    competition: "ideal",
    startType: "mass",
    timing: {
      resolution: 1000,
      minElapsedSeconds: 2,
      bucketResolutionMs: 1000,
    },
    runs: [
      { run: 1, label: "Run 1", start: "10:00:00", end: "10:20:00", durationMinutes: 20 },
      { run: 2, label: "Run 2", start: "10:30:00", end: "10:50:00", durationMinutes: 20 },
    ],
    orgs: [{ id: org.id, name: org.name, country: org.country }],
    active: { from, until, timeZone: tz },
    timers: [
      { id: "870100044", serial: 870100044, type: "emit", name: "Mål", role: "finish", via: "emittiming", code: 248 },
    ],
    groups: [
      {
        name: "1 km",
        timers: [{ id: "pass-1", name: "Mål", role: "pass", ids: ["870100044"] }],
      },
    ],
    categories: [{ id: "cat_ideal", name: "Idealtid", gender: "" }],
  };

  const pairedAth: Starter = {
    id: "ath_paired",
    bib: 201,
    gn: "Paired",
    fn: "Skier",
    gender: "",
    cat: "Idealtid",
    group: "1 km idealtid",
    tags: ["11"],
    tag1: "11",
    startplanned: "10:00:00",
  };
  const unpairedAth: Starter = {
    id: "ath_unpaired",
    bib: 246,
    gn: "Unpaired",
    fn: "RoundOne",
    gender: "",
    cat: "Idealtid",
    group: "1 km idealtid",
    tags: ["46"],
    tag1: "46",
    startplanned: "10:00:00",
  };

  const rawLines = {
    oow: `!901\tY870100044\tBM\tE09:50:00.000\tT00:01:00.000\tN46\tC248\tO0\tM1\tz${today} 09:50:00\t`,
    pR1: `!902\tY870100044\tBM\tE10:05:00.000\tT00:05:00.000\tN11\tC248\tO0\tM2\tz${today} 10:05:00\t`,
    pR1Dup: `!903\tY870100044\tBM\tE10:07:00.000\tT00:07:00.000\tN11\tC248\tO0\tM3\tz${today} 10:07:00\t`,
    pR2: `!904\tY870100044\tBM\tE10:35:00.250\tT00:35:00.250\tN11\tC248\tO0\tM4\tz${today} 10:35:00\t`,
    // Unpaired Round 1 pass occurs AFTER paired R2 so lastEventAt can be verified not to leak unpaired Round 1
    uR1: `!905\tY870100044\tBM\tE10:06:00.000\tT00:06:00.000\tN46\tC248\tO0\tM5\tz${today} 10:06:00\t`,
    // Gate pulse (must also be omitted from public Ideal chunks/emits)
    gate: `!906\tY870100044\tBP\tF0-1 10:00:00.100\tC248\tM6\tz${today} 10:00:00\t`,
  };

  return { today, org, race, pairedAth, unpairedAth, rawLines };
};

describe("Ideal-time Round 1 visibility & privacy enforcement (M3 + Worker)", () => {
  it("redacts unpaired Round 1 data across R2 snapshots, all public API endpoints, and Worker R2 fast-path while serving ?operator=1", async () => {
    const { db, close } = await createMockD1();
    try {
      const storage = new D1Storage(db);
      const r2 = new MockR2Bucket();
      const { today, org, race, pairedAth, unpairedAth, rawLines } =
        buildTodayIdealFixture("race_ideal_worker_1");

      await storage.saveOrg(org);
      await storage.saveRace(race);
      await storage.saveRaceAthletes(race.id, [pairedAth, unpairedAth]);

      for (const line of Object.values(rawLines)) {
        const inc = {
          MessageType: line.includes("\tBP\t") ? "PortMessage" : "TagPassMessage",
          OriginalMessage: line,
          Id: Number(line.match(/^!(\d+)/)![1]),
          UnitId: 870100044,
          IncidentTimeStamp: "10:00:00.000",
          PostCode: 248,
          IncidentNumber: 1,
          ServerTimeStamp: `${today}T10:00:00`,
        };
        await storage.saveIncident(inc as never);
        await processIncidentIntoSignals({ race, incident: inc, storage });
      }

      // Persist results so /api/race/list reads stored RaceResultRecords
      const pairedRes = (await import("../timing/engine.ts")).recomputeRaceResults;
      await pairedRes(race, storage);
      const snap = await publishRaceSnapshots(race, storage, r2);

      // 1. Inspect R2 snapshots directly
      const metaRaw = await (await r2.get(raceSnapshotKey(race.id, "meta")))!.text();
      const metaJson = JSON.parse(metaRaw) as {
        race: { signalChunks: Array<{ name: string; raw?: string }> };
      };
      assert.equal(metaJson.race.signalChunks.length, 1);

      const timesR2 = await (await r2.get(raceSnapshotKey(race.id, "times")))!.text();
      const timesRows = timesR2.trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
      const tPaired = timesRows.find((r) => r.id === pairedAth.id)!;
      const tUnpaired = timesRows.find((r) => r.id === unpairedAth.id)!;
      assert.equal(tPaired.status, "FIN");
      assert.ok(tPaired.ideal);
      assert.equal(tUnpaired.status, "UNKNOWN");
      assert.equal(tUnpaired.finish, null);
      assert.equal(tUnpaired.used, null);
      assert.equal(tUnpaired.runs, undefined);
      assert.equal(tUnpaired.ideal, undefined);
      assert.deepEqual(tUnpaired.passes, []);

      const liveR2 = await (await r2.get(raceSnapshotKey(race.id, "live")))!.text();
      const liveRows = liveR2.trim().split("\n").map((l) => JSON.parse(l) as { athlete: { id: string } });
      assert.equal(liveRows.length, 2);
      assert.ok(liveRows.every((r) => r.athlete.id === pairedAth.id));

      // Public raw/emit R2 chunk keeps ONLY paired selected Run 1 + Run 2 lines (2 lines, no 46, no OOW, no dup, no BP gate)
      const pubChunk = snap.signalChunks![0];
      const pubRaw = await (await r2.get(`v0/race/${race.id}/raw/emit/${pubChunk.raw}`))!.text();
      assert.equal(pubRaw.trim().split("\n").length, 2);
      assert.equal(pubRaw.includes("N46"), false);
      assert.equal(pubRaw.includes("10:07:00"), false);
      assert.equal(pubRaw.includes("\tBP\t"), false);

      // 2. Test Worker fetch (R2 fast-path vs ?operator=1 bypass)
      const opCookie = await makeCookie("op@ksl.no", "Op");
      const viewerCookie = await makeCookie("viewer@example.com", "Viewer");
      const env = {
        DB: db,
        R2: r2,
        NANOTIME_AUTH_SECRET: AUTH_CONFIG.authSecret,
        NANOTIME_ADMIN_EMAILS: AUTH_CONFIG.adminEmails,
      };
      const ctx = {} as ExecutionContext;
      const wReq = (path: string, cookie?: string) =>
        worker.fetch(
          new Request(`https://nanotime.app${path}`, {
            headers: cookie ? { cookie } : {},
          }),
          env,
          ctx,
        );

      // Worker R2 fast-path for public /api/times, /api/live/snapshot, /api/race/signal, /api/race/raw/emit
      const wTimesPub = await wReq(`/api/times/${race.id}`);
      assert.equal(wTimesPub.status, 200);
      assert.equal(wTimesPub.headers.get("x-nanotime-source"), "r2");
      assert.equal((await wTimesPub.text()).includes("PT6M"), false);

      const wLivePub = await wReq(`/api/live/${race.id}/snapshot`);
      assert.equal(wLivePub.status, 200);
      assert.equal(wLivePub.headers.get("x-nanotime-source"), "r2");
      assert.equal((await wLivePub.text()).includes(unpairedAth.id), false);

      const wRawPub = await wReq(`/api/race/${race.id}/raw/emit/${pubChunk.raw}`);
      assert.equal(wRawPub.status, 200);
      assert.equal(wRawPub.headers.get("x-nanotime-source"), "r2");
      assert.equal((await wRawPub.text()).includes("N46"), false);

      // Non-operator ?operator=1 is blocked with 401 / 403 on chunk/live endpoints,
      // and /api/times?operator=1 bypasses R2 but still redacts Round 1 for non-operators
      assert.equal((await wReq(`/api/race/${race.id}/chunks?operator=1`)).status, 401);
      assert.equal((await wReq(`/api/race/${race.id}/chunks?operator=1`, viewerCookie)).status, 403);
      assert.equal((await wReq(`/api/live/${race.id}/snapshot?operator=1&debug=1`, viewerCookie)).status, 403);
      // ?debug=1 alone on Worker hits public R2 (zero Round 1 leakage)
      const wLiveDebugPublicHit = await wReq(`/api/live/${race.id}/snapshot?debug=1`, viewerCookie);
      assert.equal(wLiveDebugPublicHit.status, 200);
      assert.equal(wLiveDebugPublicHit.headers.get("x-nanotime-source"), "r2");
      assert.equal((await wLiveDebugPublicHit.text()).includes(unpairedAth.id), false);
      const wTimesViewerOp = await wReq(`/api/times/${race.id}?operator=1`, viewerCookie);
      assert.equal(wTimesViewerOp.status, 200);
      assert.equal(wTimesViewerOp.headers.get("x-nanotime-source"), null);
      assert.equal((await wTimesViewerOp.text()).includes("PT6M"), false);

      // Operator ?operator=1 bypasses R2 and returns unredacted Round 1 data with private, no-store
      const wChunksOp = await wReq(`/api/race/${race.id}/chunks?operator=1`, opCookie);
      assert.equal(wChunksOp.status, 200);
      assert.equal(wChunksOp.headers.get("cache-control"), "private, no-store");
      const opManifest = (await wChunksOp.json()) as {
        chunks: Array<{ name: string; raw: string; lines: number }>;
      };
      assert.equal(opManifest.chunks.length, 1);
      assert.ok(opManifest.chunks[0].lines >= 5);

      const wSigOp = await wReq(`/api/race/${race.id}/signal/${opManifest.chunks[0].name}?operator=1`, opCookie);
      assert.equal(wSigOp.status, 200);
      assert.equal(wSigOp.headers.get("cache-control"), "private, no-store");
      const decodedOp = decodeSignalFrame(new Uint8Array(await wSigOp.arrayBuffer()));
      assert.ok(decodedOp.some((ev) => "tag" in ev && ev.tag === "46"));

      const wRawOp = await wReq(`/api/race/${race.id}/raw/emit/${opManifest.chunks[0].raw}?operator=1`, opCookie);
      assert.equal(wRawOp.status, 200);
      assert.equal((await wRawOp.text()).includes("N46"), true);

      // /api/times/:raceid/:athleteid single-athlete public vs operator
      const wSinglePub = await wReq(`/api/times/${race.id}/${unpairedAth.id}`);
      const singlePubJson = JSON.parse((await wSinglePub.text()).trim()) as {
        status: string;
        times: unknown[];
        allSignals: unknown[];
        runs?: unknown;
      };
      assert.equal(singlePubJson.status, "UNKNOWN");
      assert.deepEqual(singlePubJson.times, []);
      assert.deepEqual(singlePubJson.allSignals, []);
      assert.equal(singlePubJson.runs, undefined);

      const wSingleOp = await wReq(`/api/times/${race.id}/${unpairedAth.id}`, opCookie);
      assert.equal(wSingleOp.headers.get("cache-control"), "private, no-store");
      const singleOpJson = JSON.parse((await wSingleOp.text()).trim()) as {
        status: string;
        times: unknown[];
        allSignals: unknown[];
        runs?: unknown[];
      };
      assert.equal(singleOpJson.status, "STARTED");
      assert.equal(singleOpJson.times.length, 1);
      assert.equal(singleOpJson.allSignals.length, 2); // OOW + Run 1
      assert.equal(singleOpJson.runs?.length, 2);

      // /api/live/:id/sim omits unpaired ath-2
      const wSim = await wReq(`/api/live/${race.id}/sim?sleep=50`);
      assert.equal(wSim.status, 200);
      const simText = await wSim.text();
      assert.equal(simText.includes(pairedAth.id), true);
      assert.equal(simText.includes(unpairedAth.id), false);

      // /api/live/:id/snapshot?operator=1&debug=1 exposes unpaired Round 1 to operator
      const wLiveDebug = await wReq(`/api/live/${race.id}/snapshot?operator=1&debug=1`, opCookie);
      assert.equal(wLiveDebug.status, 200);
      assert.equal(wLiveDebug.headers.get("cache-control"), "private, no-store");
      assert.equal((await wLiveDebug.text()).includes(unpairedAth.id), true);

      // /api/emits/:raceid/:serial filters out N46/OOW/dup/gate for public, shows all for operator
      const wEmitsPub = await wReq(`/api/emits/${race.id}/870100044`);
      const emitsPubLines = (await wEmitsPub.text()).trim().split("\n");
      assert.equal(emitsPubLines.length, 2);
      assert.equal(emitsPubLines.some((l) => l.includes("N46")), false);

      const wEmitsOp = await wReq(`/api/emits/${race.id}/870100044`, opCookie);
      assert.equal(wEmitsOp.headers.get("cache-control"), "private, no-store");
      const emitsOpLines = (await wEmitsOp.text()).trim().split("\n");
      assert.equal(emitsOpLines.length, 6);

      // /api/race/list today race liveMeta counts ONLY paired finishers for public (finishedStarters: 1)
      const wListPub = await wReq("/api/race/list");
      const listPub = JSON.parse((await wListPub.text()).trim()) as {
        liveMeta: { finishedStarters: number };
      };
      assert.equal(listPub.liveMeta.finishedStarters, 1);
    } finally {
      close();
    }
  });

  it("isolates :public and :operator dual-chunk caches regardless of request order", async () => {
    const setupCacheRace = async (id: string) => {
      const storage = new InMemoryStorage();
      const { org, race, pairedAth, unpairedAth, rawLines } =
        buildTodayIdealFixture(id);
      await storage.saveOrg(org);
      await storage.saveRace(race);
      await storage.saveRaceAthletes(race.id, [pairedAth, unpairedAth]);
      for (const line of [rawLines.pR1, rawLines.pR2, rawLines.uR1]) {
        await processIncidentIntoSignals({
          race,
          incident: { OriginalMessage: line },
          storage,
        });
      }
      const api = createNanotimeApi(storage, new LiveEventBus(), AUTH_CONFIG);
      return { race, api };
    };

    const opCookie = await makeCookie("op@ksl.no", "Op");

    // Order A: Public first -> Operator second
    {
      const { race, api } = await setupCacheRace("cache_pub_first");
      const pubChunksRes = await api.fetch(
        new Request(`https://nanotime.app/race/${race.id}/chunks`),
      );
      const pubJson = (await pubChunksRes.json()) as {
        chunks: Array<{ name: string; raw: string; lines: number }>;
      };
      assert.equal(pubJson.chunks[0].lines, 2);

      const opChunksRes = await api.fetch(
        new Request(`https://nanotime.app/race/${race.id}/chunks?operator=1`, {
          headers: { cookie: opCookie },
        }),
      );
      const opJson = (await opChunksRes.json()) as {
        chunks: Array<{ name: string; raw: string; lines: number }>;
      };
      assert.equal(opJson.chunks[0].lines, 3);

      const opRawRes = await api.fetch(
        new Request(
          `https://nanotime.app/race/${race.id}/raw/emit/${opJson.chunks[0].raw}?operator=1`,
          { headers: { cookie: opCookie } },
        ),
      );
      assert.equal(opRawRes.status, 200);
      assert.equal((await opRawRes.text()).includes("N46"), true);
    }

    // Order B: Operator first -> Public second (must NEVER poison public cache!)
    {
      const { race, api } = await setupCacheRace("cache_op_first");
      const opChunksRes = await api.fetch(
        new Request(`https://nanotime.app/race/${race.id}/chunks?operator=1`, {
          headers: { cookie: opCookie },
        }),
      );
      const opJson = (await opChunksRes.json()) as {
        chunks: Array<{ name: string; raw: string; lines: number }>;
      };
      assert.equal(opJson.chunks[0].lines, 3);

      const pubChunksRes = await api.fetch(
        new Request(`https://nanotime.app/race/${race.id}/chunks`),
      );
      const pubJson = (await pubChunksRes.json()) as {
        chunks: Array<{ name: string; raw: string; lines: number }>;
      };
      assert.equal(pubJson.chunks[0].lines, 2);

      const pubRawRes = await api.fetch(
        new Request(
          `https://nanotime.app/race/${race.id}/raw/emit/${pubJson.chunks[0].raw}`,
        ),
      );
      assert.equal(pubRawRes.status, 200);
      assert.equal((await pubRawRes.text()).includes("N46"), false);
    }
  });

  it("handles monotonic live chunk pairing on POST /signal and pollRaceTimingOnce, and scrubs R2 on void/flag/PATCH", async () => {
    const storage = new InMemoryStorage();
    const r2 = new MockR2Bucket();
    const { today, org, race, pairedAth, unpairedAth, rawLines } =
      buildTodayIdealFixture("race_ideal_live_1");

    await storage.saveOrg(org);
    await storage.saveRace(race);
    await storage.saveRaceAthletes(race.id, [pairedAth, unpairedAth]);
    for (const line of [rawLines.pR1, rawLines.pR2]) {
      await processIncidentIntoSignals({
        race,
        incident: { OriginalMessage: line },
        storage,
      });
    }
    await publishRaceSnapshots(race, storage, r2);

    const api = createNanotimeApi(storage, new LiveEventBus(), AUTH_CONFIG, r2);
    const opCookie = await makeCookie("op@ksl.no", "Op");

    // Hydrate client RaceStateMachine from initial public chunk (seq 1)
    const machine = new RaceStateMachine(race, [pairedAth, unpairedAth]);
    const fetchers = {
      fetchChunkManifest: async (raceId: string, afterSeq: number) => {
        const res = await api.fetch(
          new Request(
            `https://nanotime.app/race/${raceId}/chunks?after=${afterSeq}`,
          ),
        );
        return (await res.json()) as {
          raceId: string;
          status: "upcoming" | "live" | "completed";
          chunks: Race["signalChunks"] & object[];
        };
      },
      fetchSignalChunk: async (raceId: string, name: string) => {
        const r2Hit = await serveR2SignalChunk(r2, raceId, name);
        const res = r2Hit ?? await api.fetch(
          new Request(`https://nanotime.app/race/${raceId}/signal/${name}`),
        );
        if (!res.ok) return null;
        return new Uint8Array(await res.arrayBuffer());
      },
    };
    await machine.syncOnce(fetchers);
    assert.equal(machine.lastChunkSeq, 1);
    assert.equal(machine.getIdealGroups()[0].entries.length, 1);

    // 1. POST /signal unpaired Run 1 pass for ath_unpaired -> NO public chunk appended, NO leakage
    const postPass = (body: Record<string, unknown>) =>
      api.fetch(
        new Request(`https://nanotime.app/race/${race.id}/signal`, {
          method: "POST",
          headers: {
            cookie: opCookie,
            origin: "https://nanotime.app",
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        }),
      );

    const r1Post = await postPass({
      op: "pass",
      id: "cam-u-r1",
      athleteId: unpairedAth.id,
      station: "finish",
      src: "camera",
      ns: Temporal.ZonedDateTime.from(
        `${today}T10:06:00.000+01:00[Europe/Oslo]`,
      ).epochNanoseconds.toString(),
    });
    assert.equal(r1Post.status, 201);
    const r1Json = (await r1Post.json()) as { chunk: unknown };
    assert.equal(r1Json.chunk, null);
    assert.equal((await storage.listRaceSignalChunks(race.id, 1)).length, 0);

    // 2. POST /signal Run 2 pass pairs ath_unpaired -> appends seq 2 with BOTH Run 1 + Run 2!
    const r2Post = await postPass({
      op: "pass",
      id: "cam-u-r2",
      athleteId: unpairedAth.id,
      station: "finish",
      src: "camera",
      ns: Temporal.ZonedDateTime.from(
        `${today}T10:36:00.500+01:00[Europe/Oslo]`,
      ).epochNanoseconds.toString(),
    });
    assert.equal(r2Post.status, 201);
    const r2Json = (await r2Post.json()) as { chunk: { seq: number } | null };
    assert.equal(r2Json.chunk?.seq, 2);

    // Live RaceStateMachine polling ?after=1 immediately receives seq 2 and pairs ath_unpaired!
    await machine.syncOnce(fetchers);
    assert.equal(machine.lastChunkSeq, 2);
    assert.equal(
      machine.getIdealGroups().flatMap((g) => g.entries).length,
      2,
    );

    // 3. Flagging ath_unpaired DSQ triggers R2 rebuild removing ath_unpaired from public R2
    const flagPost = await postPass({
      op: "flag",
      athleteId: unpairedAth.id,
      status: "DSQ",
    });
    assert.equal(flagPost.status, 201);
    const timesAfterFlag = await (
      await r2.get(raceSnapshotKey(race.id, "times"))
    )!.text();
    const uRowAfterFlag = timesAfterFlag
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { id: string; status: string; ideal?: unknown })
      .find((r) => r.id === unpairedAth.id)!;
    assert.equal(uRowAfterFlag.status, "DSQ");
    assert.equal(uRowAfterFlag.ideal, undefined);

    // 4. Verify pollRaceTimingOnce monotonic seq emission for Ideal race
    const pollStorage = new InMemoryStorage();
    const pollR2 = new MockR2Bucket();
    const {
      org: pOrg,
      race: pRace,
      pairedAth: p1,
      unpairedAth: p2,
      rawLines: pLines,
    } = buildTodayIdealFixture("race_ideal_poll_live");
    await pollStorage.saveOrg(pOrg);
    await pollStorage.saveRace(pRace);
    await pollStorage.saveRaceAthletes(pRace.id, [p1, p2]);
    // Seed p1 paired and publish initial R2 chunk (seq 1)
    for (const line of [pLines.pR1, pLines.pR2]) {
      await processIncidentIntoSignals({
        race: pRace,
        incident: { OriginalMessage: line },
        storage: pollStorage,
      });
    }
    await publishRaceSnapshots(pRace, pollStorage, pollR2);

    // Poll 1: delivers only unpaired Round 1 for p2 -> seq stays at 1 (no new chunk)
    let pollStep = 1;
    const makePollTransport = (): EmitTransport => ({
      fetchPage: async (url: string) =>
        ({
          Incidents:
            pollStep === 1
              ? [
                {
                  MessageType: "TagPassMessage",
                  OriginalMessage: pLines.uR1,
                  Id: 905,
                  UnitId: 870100044,
                  IncidentTimeStamp: "10:06:00.000",
                  TransponderNumber: 46,
                  PostCode: 248,
                  IncidentNumber: 5,
                  ServerTimeStamp: `${today}T10:06:00`,
                },
              ]
              : [
                {
                  MessageType: "TagPassMessage",
                  OriginalMessage: `!907\tY870100044\tBM\tE10:36:00.100\tT00:36:00.100\tN46\tC248\tO0\tM7\tz${today} 10:36:00\t`,
                  Id: 907,
                  UnitId: 870100044,
                  IncidentTimeStamp: "10:36:00.100",
                  TransponderNumber: 46,
                  PostCode: 248,
                  IncidentNumber: 7,
                  ServerTimeStamp: `${today}T10:36:00`,
                },
              ],
          NextRequest: url,
          NextSet: "",
        }) as unknown as EmitIncidentApiV1,
    });

    await pollRaceTimingOnce(pollStorage, pRace, {
      r2: pollR2,
      transport: makePollTransport(),
    });
    assert.equal((await pollStorage.listRaceSignalChunks(pRace.id, 0)).length, 1);

    // Poll 2: delivers Run 2 for p2 -> appends seq 2 monotonically with BOTH Run 1 & Run 2!
    pollStep = 2;
    await pollRaceTimingOnce(pollStorage, pRace, {
      r2: pollR2,
      transport: makePollTransport(),
    });
    const chunksAfterPoll2 = await pollStorage.listRaceSignalChunks(pRace.id, 0);
    assert.equal(chunksAfterPoll2.length, 2);
    assert.equal(chunksAfterPoll2[1].seq, 2);
    const seq2Raw = await (
      await pollR2.get(`v0/race/${pRace.id}/raw/emit/${chunksAfterPoll2[1].raw}`)
    )!.text();
    assert.equal(seq2Raw.includes("10:06:00.000"), true);
    assert.equal(seq2Raw.includes("10:36:00.100"), true);

    // 5. Verify PATCH /api/race/:id switching standard -> ideal scrubs pre-existing Round 1 R2 chunks
    const switchStorage = new InMemoryStorage();
    const switchR2 = new MockR2Bucket();
    const { org: sOrg, race: sRace, pairedAth: s1, unpairedAth: s2, rawLines: sLines } =
      buildTodayIdealFixture("race_switch_ideal");
    const stdRace: Race = {
      ...sRace,
      competition: "standard",
      startType: "mass",
      runs: undefined,
    };
    await switchStorage.saveOrg(sOrg);
    await switchStorage.saveRace(stdRace);
    await switchStorage.saveRaceAthletes(stdRace.id, [s1, s2]);
    await processIncidentIntoSignals({
      race: stdRace,
      incident: { OriginalMessage: sLines.uR1 },
      storage: switchStorage,
    });
    const beforeSwitch = await publishRaceSnapshots(stdRace, switchStorage, switchR2);
    assert.equal(beforeSwitch.signalChunks?.length, 1);

    const switchApi = createNanotimeApi(
      switchStorage,
      new LiveEventBus(),
      AUTH_CONFIG,
      switchR2,
    );
    const patchRes = await switchApi.fetch(
      new Request(`https://nanotime.app/race/${stdRace.id}`, {
        method: "PATCH",
        headers: {
          cookie: opCookie,
          origin: "https://nanotime.app",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          competition: "ideal",
          startType: "mass",
          runs: sRace.runs,
        }),
      }),
    );
    assert.equal(patchRes.status, 200);
    // Unpaired Round 1 chunk is scrubbed from R2 & stored manifest!
    assert.equal((await switchStorage.listRaceSignalChunks(stdRace.id, 0)).length, 0);
    const timesAfterSwitch = await (
      await switchR2.get(raceSnapshotKey(stdRace.id, "times"))
    )!.text();
    assert.equal(timesAfterSwitch.includes("PT6M"), false);
  });

  it("serves public standard-race ?operator=1 signal chunks from R2 without rebuilding from storage", async () => {
    const storage = new InMemoryStorage();
    const r2 = new MockR2Bucket();
    const { org, race: idealBase, pairedAth, rawLines } = buildTodayIdealFixture(
      "race_std_op_r2",
    );
    const race: Race = {
      ...idealBase,
      competition: "standard",
      startType: "mass",
      runs: undefined,
    };
    await storage.saveOrg(org);
    await storage.saveRace(race);
    await storage.saveRaceAthletes(race.id, [pairedAth]);
    await processIncidentIntoSignals({
      race,
      incident: { OriginalMessage: rawLines.pR1 },
      storage,
    });
    const pub = await publishRaceSnapshots(race, storage, r2);
    const chunk = pub.signalChunks?.[0];
    assert.ok(chunk?.name);

    let signalListCalls = 0;
    const origListTags = storage.listRaceTagSignals.bind(storage);
    storage.listRaceTagSignals = async (...args) => {
      signalListCalls++;
      return origListTags(...args);
    };

    const api = createNanotimeApi(storage, new LiveEventBus(), AUTH_CONFIG, r2);
    const opCookie = await makeCookie("op@ksl.no", "Op");

    // Unauthenticated ?operator=1 still rejected with 401
    const unauthRes = await api.fetch(
      new Request(`https://nanotime.app/race/${race.id}/signal/${chunk.name}?operator=1`),
    );
    assert.equal(unauthRes.status, 401);

    // Authenticated operator ?operator=1 serves directly from R2 with 0 storage signal reads
    const opRes = await api.fetch(
      new Request(`https://nanotime.app/race/${race.id}/signal/${chunk.name}?operator=1`, {
        headers: { cookie: opCookie },
      }),
    );
    assert.equal(opRes.status, 200);
    assert.equal(opRes.headers.get("vary"), "Cookie");
    assert.equal(opRes.headers.get("cache-control"), "private, no-store");
    assert.equal(signalListCalls, 0);
  });
});
