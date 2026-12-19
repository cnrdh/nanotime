import "../helpers/temporal_polyfill.ts";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { EmitIncident } from "../ingest/emit/types.ts";
import type { GateSignal, TimeSignal } from "../kv/time_signal.ts";
import type { Org, Race, Starter } from "../types.ts";
import {
  type D1DatabaseLike,
  type D1PreparedStatementLike,
  type D1Result,
  D1Storage,
} from "./d1.ts";
import { createStorage } from "./factory.ts";
import { SqliteStorage } from "./sqlite.ts";
import type {
  EmitIncidentRecord,
  PollCheckpoint,
  RaceResultRecord,
  StorageBackend,
} from "./types.ts";

const assertEquals = assert.deepStrictEqual;
const assertNotEquals = assert.notDeepStrictEqual;
const assertStrictEquals = assert.strictEqual;

const HAS_DENO = typeof (globalThis as { Deno?: unknown }).Deno !== "undefined";

/**
 * In-memory D1Database mock backed by node:sqlite that intentionally casts
 * SQLite INTEGER (bigint) results to float64 Number() on read, simulating
 * Cloudflare D1's JS number coercion and proving TEXT-stored 64-bit ns/seq
 * columns survive without precision loss.
 */
function createMockD1Database(schemaSql: string): {
  db: D1DatabaseLike;
  close: () => void;
} {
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

interface BackendFactory {
  name: string;
  create: () => Promise<{
    storage: StorageBackend;
    cleanup: () => Promise<void>;
  }>;
}

const backends: BackendFactory[] = [
  {
    name: "InMemoryStorage",
    create: async () => ({
      storage: await createStorage({ kind: "memory" }),
      cleanup: async () => {},
    }),
  },
  ...(HAS_DENO
    ? [
      {
        name: "DenoKvStorage (temp file)",
        create: async () => {
          const dir = await mkdtemp(join(tmpdir(), "t0_kv_test_"));
          const kvPath = `${dir}/test.sqlite3`;
          const storage = await createStorage({ kind: "deno-kv", kvPath });
          return {
            storage,
            cleanup: async () => {
              await rm(dir, { recursive: true, force: true });
            },
          };
        },
      },
    ]
    : []),
  {
    name: "SqliteStorage (:memory:)",
    create: async () => ({
      storage: await createStorage({
        kind: "sqlite",
        sqlitePath: ":memory:",
        sqliteOptions: { watchIntervalMs: 25 },
      }),
      cleanup: async () => {},
    }),
  },
  {
    name: "SqliteStorage (temp file WAL)",
    create: async () => {
      const dir = await mkdtemp(join(tmpdir(), "t0_sqlite_test_"));
      const sqlitePath = `${dir}/test.db`;
      const storage = await createStorage({
        kind: "sqlite",
        sqlitePath,
        sqliteOptions: { watchIntervalMs: 25 },
      });
      return {
        storage,
        cleanup: async () => {
          await rm(dir, { recursive: true, force: true });
        },
      };
    },
  },
  {
    name: "D1Storage (in-memory D1 mock with float64 coercion)",
    create: async () => {
      const migrationsDir = new URL("../migrations/", import.meta.url);
      const files = (await readdir(migrationsDir))
        .filter((f) => f.endsWith(".sql"))
        .sort();
      const schemaSql = (
        await Promise.all(
          files.map((f) => readFile(new URL(f, migrationsDir), "utf8")),
        )
      ).join("\n");
      const mock = createMockD1Database(schemaSql);
      return {
        storage: new D1Storage(mock.db, { watchIntervalMs: 25 }),
        cleanup: async () => {
          mock.close();
        },
      };
    },
  },
];

function makeSampleRace(id = "race_1"): Race {
  return {
    id,
    name: "Test Race 10km",
    where: { venue: { name: "Storelva skistadion" } },
    orgs: [{ name: "Test IL", country: "NO" }],
    active: {
      from: Temporal.ZonedDateTime.from("2025-12-13T11:00:00+01:00[Europe/Oslo]"),
      until: Temporal.ZonedDateTime.from("2025-12-13T16:00:00+01:00[Europe/Oslo]"),
      timeZone: "Europe/Oslo",
    },
    timers: [
      {
        id: "876300012",
        type: "emit",
        name: "Forvarsel",
        role: "pass",
        via: "https://api.emit.se/v1",
      },
      {
        id: "876200564",
        type: "emit",
        name: "Mål",
        role: "finish",
        via: "https://api.emit.se/v1",
        required: true,
      },
    ],
    groups: [
      {
        name: "10 km",
        timers: [
          {
            name: "Forvarsel",
            rule: "first",
            role: "pass",
            ids: ["876300012:70"],
          },
          {
            name: "Mål",
            rule: "first",
            role: "finish",
            ids: ["876200564:248"],
          },
        ],
      },
    ],
    categories: [{ name: "M 17 år", gender: "m", minage: 17, maxage: 17 }],
  };
}

async function runConformance(factory: BackendFactory) {
  const { storage, cleanup } = await factory.create();
  try {
    // 1. Org CRUD
    assertEquals(await storage.getOrg("org_missing"), null);
    const org: Org = {
      id: "org_1",
      name: "Kvaløysletta Skilag",
      country: "NO",
      adm1: "Troms",
      adm2: "Tromsø",
      venues: [{ id: "v1", name: "Storelva" }],
    };
    await storage.saveOrg(org);
    assertEquals(await storage.getOrg("org_1"), org);
    assertEquals(await storage.listOrgs(), [org]);

    // 2. Race CRUD (non-mutating + ZonedDateTime normalization + list + delete)
    assertEquals(await storage.getRace("missing"), null);
    const raceA = makeSampleRace("race_a");
    const originalFrom = raceA.active.from;
    const originalUntil = raceA.active.until;
    await storage.saveRace(raceA);
    assertStrictEquals(raceA.active.from, originalFrom);
    assertStrictEquals(raceA.active.until, originalUntil);
    assert(raceA.active.from instanceof Temporal.ZonedDateTime);

    const loadedA = await storage.getRace("race_a");
    assert(loadedA !== null);
    assert(loadedA.active.from instanceof Temporal.ZonedDateTime);
    assert(loadedA.active.until instanceof Temporal.ZonedDateTime);
    assertEquals(
      loadedA.active.from.toString(),
      "2025-12-13T11:00:00+01:00[Europe/Oslo]",
    );
    assertEquals(
      loadedA.active.until.toString(),
      "2025-12-13T16:00:00+01:00[Europe/Oslo]",
    );
    assertEquals(loadedA.groups?.[0].timers?.[1].role, "finish");

    const raceB = makeSampleRace("race_b");
    await storage.saveRace(raceB);
    const asc = await storage.listRaces();
    assertEquals(asc.map((r) => r.id), ["race_a", "race_b"]);
    const descLimited = await storage.listRaces({ reverse: true, limit: 1 });
    assertEquals(descLimited.map((r) => r.id), ["race_b"]);
    assert(descLimited[0].active.from instanceof Temporal.ZonedDateTime);

    const deletedB = await storage.deleteRace("race_b");
    assert(deletedB !== null);
    assertEquals(deletedB.id, "race_b");
    assert(deletedB.active.from instanceof Temporal.ZonedDateTime);
    assertEquals(await storage.getRace("race_b"), null);
    assertEquals(await storage.deleteRace("race_b"), null);

    // 3. Starters CRUD (with bigint start/finish)
    const s1: Starter = {
      id: "ath_1",
      bib: 101,
      gn: "Ada",
      fn: "Lovelace",
      gender: "f",
      startplanned: "11:05:00",
      start: 1765620300123000000n,
      cat: "K senior",
      group: "10 km",
      tags: ["4343596"],
    };
    const s2: Starter = {
      id: "ath_2",
      bib: 102,
      gn: "Grace",
      fn: "Hopper",
      gender: "f",
      startplanned: "11:05:30",
      finish: 1765622100456000000n,
      cat: "K senior",
      group: "10 km",
      tags: ["4343597"],
    };
    await storage.saveRaceAthlete("race_a", s1);
    const loadedS1 = await storage.getRaceAthlete("race_a", "ath_1");
    assertEquals(loadedS1, s1);
    assertEquals(typeof loadedS1?.start, "bigint");
    assertEquals(await storage.getRaceAthlete("race_a", "unknown"), null);

    const savedCount = await storage.saveRaceAthletes("race_a", [s1, s2]);
    assertEquals(savedCount, 2);
    const allAthletes = await storage.listRaceAthletes("race_a");
    assertEquals(allAthletes, [s1, s2]);
    assertEquals(await storage.listRaceAthletes("race_a", "ath_2"), [s2]);
    assertEquals(await storage.listRaceAthletes("race_a", "missing"), []);

    const s3: Starter = {
      id: "ath_3",
      bib: 103,
      gn: "Temp",
      fn: "Starter",
      gender: "m",
      startplanned: "11:06:00",
      cat: "M senior",
      tags: [],
    };
    await storage.saveRaceAthlete("race_a", s3);
    assertEquals(await storage.deleteRaceAthlete("race_a", "ath_3"), true);
    assertEquals(await storage.deleteRaceAthlete("race_a", "ath_3"), false);
    assertEquals(await storage.deleteRaceAthlete("race_a", "missing"), false);
    assertEquals(await storage.getRaceAthlete("race_a", "ath_3"), null);
    assertEquals(await storage.listRaceAthletes("race_a"), [s1, s2]);

    // 4. Incidents (idempotency + normalized EmitIncidentRecord)
    const bmIncident: EmitIncident = {
      MessageType: "TagPassMessage",
      OriginalMessage:
        "!27030720\tY876200564\tBM\tE11:07:32.819\tT03:13:54.781\tD 03-08\tN4\tC248\tO0\tM1988\tz2025-12-13 11:07:33\t",
      Id: 27030720,
      UnitId: 876200564,
      IncidentTimeStamp: "11:07:32.819",
      TransponderNumber: 4,
      PostCode: 248,
      IncidentNumber: 1988,
      ServerTimeStamp: "2025-12-13T11:07:33",
    };
    const bpIncident: EmitIncident = {
      MessageType: "PortMessage",
      OriginalMessage:
        "!6372528\tY876200564\tBP\tF0-1 11:05:00.735\tC248\tM15\tW11:05:00.747\tz2025-12-13 11:05:00\t",
      Id: 6372528,
      UnitId: 876200564,
      IncidentTimeStamp: "11:05:00.735",
      PostCode: 248,
      IncidentNumber: 15,
      ServerTimeStamp: "2025-12-13T11:05:00",
    };

    assertEquals(
      await storage.hasIncident(876200564, "2025-12-13T11:07:33", 27030720),
      false,
    );
    assertEquals(await storage.saveIncident(bmIncident), { inserted: true });
    assertEquals(await storage.saveIncident(bmIncident), { inserted: false });
    assertEquals(await storage.saveIncident(bpIncident), { inserted: true });
    assertEquals(
      await storage.hasIncident(876200564, "2025-12-13 11:07:33", 27030720),
      true,
    );

    const dayIncidents = await storage.listIncidentsOfDay({
      serial: 876200564,
      year: 2025,
      month: 12,
      day: 13,
    });
    const expectedIncidents: EmitIncidentRecord[] = [
      {
        unitId: 876200564,
        year: 2025,
        month: 12,
        day: 13,
        id: 6372528,
        incidentNumber: 15,
        postCode: 248,
        messageType: "PortMessage",
        originalMessage: bpIncident.OriginalMessage,
        serverTimeStamp: "2025-12-13T11:05:00",
        incidentTimeStamp: "11:05:00.735",
      },
      {
        unitId: 876200564,
        year: 2025,
        month: 12,
        day: 13,
        id: 27030720,
        incidentNumber: 1988,
        postCode: 248,
        messageType: "TagPassMessage",
        originalMessage: bmIncident.OriginalMessage,
        serverTimeStamp: "2025-12-13T11:07:33",
        incidentTimeStamp: "11:07:32.819",
        transponderNumber: 4,
      },
    ];
    assertEquals(dayIncidents, expectedIncidents);
    assertEquals(
      await storage.listIncidentsOfDay({
        serial: 876200564,
        year: 2025,
        month: 12,
        day: 14,
      }),
      [],
    );

    // 5. Checkpoints
    assertEquals(await storage.getPollCheckpoint(876200564), null);
    const cp: PollCheckpoint = {
      serial: 876200564,
      nextRequest: "https://api.emit.se/v1/incidents/876200564?From=1989",
      nextSet: "1989",
      lastIncidentId: 27030720,
      lastIncidentNumber: 1988,
      updatedAt: "2025-12-13T11:07:34Z",
    };
    await storage.savePollCheckpoint(cp);
    assertEquals(await storage.getPollCheckpoint(876200564), cp);

    const scoped = { ...cp, latestServerTimeStamp: "2025-12-13T11:07:33", publicationPending: true };
    await storage.savePollCheckpoint(scoped, "race_a");
    assertEquals(await storage.getPollCheckpoint(cp.serial, "race_a"), scoped);
    assertEquals(await storage.getPollCheckpoint(cp.serial, "race_b"), null);
    assertEquals(await storage.getPollCheckpoint(cp.serial), cp);

    // 6. Signals + Cursor + watchRace
    assertEquals(await storage.getRaceSignalCursor("race_a"), 0);

    const watchAc = new AbortController();
    let watchCalls = 0;
    const watchDone = storage.watchRace(
      "race_a",
      () => {
        watchCalls++;
      },
      watchAc.signal,
    );

    // Must skip initial snapshot (no immediate callback)
    await new Promise((r) => setTimeout(r, 60));
    assertEquals(watchCalls, 0);

    const ts1: TimeSignal & { raceId: string } = {
      raceId: "race_a",
      timer: "876200564",
      tag: "4343596",
      ns: 1765622100000000000n,
      seq: 1988n,
      elapsedNs: 1_234_567_000_000n,
    };
    assertEquals(await storage.saveRaceTagSignal(ts1), { inserted: true });
    assertEquals(await storage.saveRaceTagSignal(ts1), { inserted: false });
    assertEquals(await storage.getRaceSignalCursor("race_a"), 1);

    const tagSignals = await storage.listRaceTagSignals("race_a", "4343596");
    assertEquals(tagSignals, [ts1]);
    assertEquals(typeof tagSignals[0].seq, "bigint");
    assertEquals(typeof tagSignals[0].elapsedNs, "bigint");
    assertEquals(await storage.listRaceTagSignals("race_a", "9999"), []);

    const gs1: GateSignal & { raceId: string } = {
      id: "emit:6372528",
      raceId: "race_a",
      timer: "876200564",
      prefix: [0, 1],
      ns: 1765620300735000000n,
      code: 248,
      seq: 15n,
    };
    assertEquals(await storage.saveRaceGateSignal(gs1), { inserted: true });
    assertEquals(await storage.saveRaceGateSignal(gs1), { inserted: false });
    assertEquals(await storage.getRaceSignalCursor("race_a"), 2);
    const gateSignals = await storage.listRaceGateSignals("race_a");
    assertEquals(gateSignals, [gs1]);
    assertEquals(typeof gateSignals[0].seq, "bigint");

    await storage.updateRaceGateSignalMatch("race_a", "876200564", "emit:6372528", {
      athleteId: "ath_1",
      deviationNs: 735000000n,
    });
    const matchedGates = await storage.listRaceGateSignals("race_a");
    assertEquals(matchedGates[0].matchedAthleteId, "ath_1");
    assertEquals(matchedGates[0].deviationNs, 735000000n);
    assertEquals(await storage.getRaceSignalCursor("race_a"), 3);

    await storage.updateRaceGateSignalMatch(
      "race_a",
      "876200564",
      "emit:6372528",
      null,
    );
    const clearedGates = await storage.listRaceGateSignals("race_a");
    assertEquals(clearedGates, [gs1]);

    // Wait briefly so poll-based watcher catches up
    await new Promise((r) => setTimeout(r, 80));
    assert(watchCalls >= 1, `Expected watchRace callback >= 1, got ${watchCalls}`);
    watchAc.abort();
    await watchDone;

    // 7. Race Results
    const result: RaceResultRecord = {
      raceId: "race_a",
      athleteId: "ath_1",
      bib: 101,
      startNs: 1765620300123000000n,
      startSource: "gate",
      finishNs: 1765622100000000000n,
      usedNs: 1799877000000n,
      usedDurationIso: "PT29M59.877S",
      status: "FIN",
      passes: [
        {
          name: "Mål",
          role: "finish",
          rule: "first",
          timer: "876200564",
          tag: "4343596",
          ns: 1765622100000000000n,
          elapsedIso: "PT29M59.877S",
        },
      ],
      updatedAt: "2025-12-13T11:35:00Z",
    };
    await storage.saveRaceResult(result);
    const results = await storage.listRaceResults("race_a");
    assertEquals(results, [result]);
    assertEquals(typeof results[0].passes[0].ns, "bigint");
  } finally {
    await storage.close();
    await cleanup();
  }
}

for (const backend of backends) {
  test(`StorageBackend conformance: ${backend.name}`, async () => {
    await runConformance(backend);
  });
}

test(
  "DenoKvStorage preserves legacy numeric race_tag_timer keys (79991 compatibility)",
  { skip: !HAS_DENO },
  async () => {
    const { DenoKvStorage } = await import("./deno_kv.ts");
    const dir = await mkdtemp(join(tmpdir(), "t0_kv_legacy_"));
    const kvPath = `${dir}/legacy.sqlite3`;
    // deno-lint-ignore no-explicit-any
    const denoGlobal = (globalThis as unknown as {
      Deno: { openKv(path: string): Promise<any> };
    }).Deno;
    const kv = await denoGlobal.openKv(kvPath);
    try {
      // Seed exact legacy race 01m9k487sr3tr2vw2cdp57j233 key shapes
      await kv.set(["race", "01m9k487sr3tr2vw2cdp57j233"], {
        id: "01m9k487sr3tr2vw2cdp57j233",
        name: "Adventsrennet 2025 SNN-Cup klassisk",
        where: { venue: { name: "Storelva skistadion" } },
        orgs: [{ name: "Kvaløysletta Skilag", country: "" }],
        active: {
          from: "2025-12-13T11:00:00+01:00[Europe/Oslo]",
          until: "2025-12-13T23:59:00+01:00[Europe/Oslo]",
          timeZone: "Europe/Oslo",
        },
        timers: [],
        categories: [],
      });
      await kv.set(
        ["race_tag_timer", "01m9k487sr3tr2vw2cdp57j233", "10", "876200564", 2007],
        1765620843951000000n,
      );

      const storage = new DenoKvStorage(kv, false);
      const race = await storage.getRace("01m9k487sr3tr2vw2cdp57j233");
      assert(race !== null);
      assert(race.active.from instanceof Temporal.ZonedDateTime);

      const signals = await storage.listRaceTagSignals(
        "01m9k487sr3tr2vw2cdp57j233",
        "10",
      );
      assertEquals(signals, [
        {
          raceId: "01m9k487sr3tr2vw2cdp57j233",
          timer: "876200564",
          tag: "10",
          ns: 1765620843951000000n,
          seq: 2007n,
        },
      ]);

      const dup = await storage.saveRaceTagSignal({
        raceId: "01m9k487sr3tr2vw2cdp57j233",
        timer: "876200564",
        tag: "10",
        ns: 1765620843951000000n,
        seq: 2007n,
      });
      assertEquals(dup, { inserted: false });

      const fresh = await storage.saveRaceTagSignal({
        raceId: "01m9k487sr3tr2vw2cdp57j233",
        timer: "876200564",
        tag: "10",
        ns: 1765620844000000000n,
        seq: 2008n,
      });
      assertEquals(fresh, { inserted: true });
      const rawEntry = await kv.get<bigint>([
        "race_tag_timer",
        "01m9k487sr3tr2vw2cdp57j233",
        "10",
        "876200564",
        2008,
      ]);
      assertEquals(rawEntry.value, 1765620844000000000n);
      await storage.close();
    } finally {
      kv.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test("SqliteStorage file-backed WAL persistence across reopen", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t0_sqlite_persist_"));
  const sqlitePath = `${dir}/persist.db`;
  try {
    const s1 = new SqliteStorage(sqlitePath);
    await s1.saveRace(makeSampleRace("persist_race"));
    await s1.savePollCheckpoint({
      serial: 876200564,
      nextRequest: "https://api.emit.se/v1/incidents/876200564?From=100",
      updatedAt: "2025-12-13T11:00:00Z",
    });
    await s1.close();

    const s2 = new SqliteStorage(sqlitePath);
    const race = await s2.getRace("persist_race");
    assertNotEquals(race, null);
    assert(race!.active.from instanceof Temporal.ZonedDateTime);
    const cp = await s2.getPollCheckpoint(876200564);
    assertEquals(cp?.nextRequest, "https://api.emit.se/v1/incidents/876200564?From=100");
    await s2.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Portable storage modules have zero Deno.* / forbidden runtime coupling", async () => {
  const typesSrc = await readFile(new URL("./types.ts", import.meta.url), "utf8");
  const memorySrc = await readFile(new URL("./memory.ts", import.meta.url), "utf8");
  const sqliteSrc = await readFile(new URL("./sqlite.ts", import.meta.url), "utf8");
  const d1Src = await readFile(new URL("./d1.ts", import.meta.url), "utf8");

  for (const [name, src] of [
    ["types.ts", typesSrc],
    ["memory.ts", memorySrc],
    ["sqlite.ts", sqliteSrc],
    ["d1.ts", d1Src],
  ] as const) {
    assertEquals(
      /\bDeno\./.test(src),
      false,
      `${name} must not reference Deno.*`,
    );
  }
  for (const [name, src] of [
    ["types.ts", typesSrc],
    ["memory.ts", memorySrc],
    ["d1.ts", d1Src],
  ] as const) {
    assertEquals(
      /["']node:/.test(src),
      false,
      `${name} must not import node:*`,
    );
  }
});
