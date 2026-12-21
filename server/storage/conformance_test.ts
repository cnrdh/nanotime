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
import { DualStorage } from "./dual.ts";
import { createStorage } from "./factory.ts";
import { InMemoryStorage } from "./memory.ts";
import { SqliteStorage } from "./sqlite.ts";
import type {
  AppNotification,
  AthleteExternalBinding,
  AthleteRaceLink,
  EmitIncidentRecord,
  GlobalAthlete,
  PollCheckpoint,
  RaceResultRecord,
  StorageBackend,
} from "./types.ts";

const assertEquals = assert.deepStrictEqual;
const assertNotEquals = assert.notDeepStrictEqual;
const assertStrictEquals = assert.strictEqual;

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
  {
    name: "DualStorage (InMemoryStorage + SqliteStorage :memory:)",
    create: async () => ({
      storage: new DualStorage(
        new InMemoryStorage(),
        new SqliteStorage(":memory:", { watchIntervalMs: 25 }),
      ),
      cleanup: async () => {},
    }),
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

    // 8. Global Athletes (global_athletes)
    assertEquals(await storage.getGlobalAthlete("01missing000000000000000000"), null);
    const ga1: GlobalAthlete = {
      ulid: "01j00000000000000000000001",
      canonicalName: "Birk Helgeland",
      gn: "Birk",
      fn: "Helgeland",
      normalizedName: "birk helgeland",
      birthYear: 2008,
      gender: "m",
      club: "Kvaløysletta Skilag",
      country: "NOR",
      createdAt: "2026-12-21T10:00:00Z",
      updatedAt: "2026-12-21T10:00:00Z",
    };
    const ga2: GlobalAthlete = {
      ulid: "01j00000000000000000000002",
      canonicalName: "Ada Lovelace",
      gn: "Ada",
      fn: "Lovelace",
      normalizedName: "ada lovelace",
      gender: "f",
      club: "Tromsø Skiklubb",
      createdAt: "2026-12-21T10:01:00Z",
      updatedAt: "2026-12-21T10:01:00Z",
    };
    const ga3Merged: GlobalAthlete = {
      ulid: "01j00000000000000000000003",
      canonicalName: "Birk Helgeland",
      gn: "Birk",
      fn: "Helgeland",
      normalizedName: "birk helgeland",
      mergedIntoUlid: ga1.ulid,
      createdAt: "2026-12-21T10:02:00Z",
      updatedAt: "2026-12-21T10:02:00Z",
    };
    await storage.saveGlobalAthlete(ga1);
    assertEquals(await storage.getGlobalAthlete(ga1.ulid), ga1);

    if (storage.saveGlobalAthletes) {
      await storage.saveGlobalAthletes([ga2, ga3Merged]);
    } else {
      await storage.saveGlobalAthlete(ga2);
      await storage.saveGlobalAthlete(ga3Merged);
    }
    assertEquals(await storage.getGlobalAthlete(ga2.ulid), ga2);
    assertEquals(await storage.getGlobalAthlete(ga3Merged.ulid), ga3Merged);

    assertEquals(
      await storage.findGlobalAthletesByNormalizedName("birk helgeland"),
      [ga1],
    );
    assertEquals(
      await storage.findGlobalAthletesByNormalizedName("nobody here"),
      [],
    );

    const activeGlobal = await storage.listGlobalAthletes();
    assertEquals(activeGlobal, [ga2, ga1]);
    const allGlobal = await storage.listGlobalAthletes({ includeMerged: true });
    assertEquals(allGlobal.map((a) => a.ulid).sort(), [
      ga1.ulid,
      ga2.ulid,
      ga3Merged.ulid,
    ]);
    assertEquals(
      await storage.listGlobalAthletes({ query: "kvaloysletta" }),
      [ga1],
    );
    assertEquals(
      await storage.listGlobalAthletes({ query: ga2.ulid }),
      [ga2],
    );

    // 9. Athlete Race Links (athlete_race_links) & deleteRace cleanup
    assertEquals(await storage.getAthleteRaceLink("race_a", "missing"), null);
    const link1: AthleteRaceLink = {
      raceId: "race_a",
      localAthleteId: "688005",
      athleteUlid: ga1.ulid,
      source: "eq",
      matchConfidence: "new",
      gn: "Birk",
      fn: "Helgeland",
      club: "Kvaløysletta Skilag",
      birthYear: 2008,
      gender: "m",
      country: "NOR",
      tags: ["4348504"],
      createdAt: "2026-12-21T10:05:00Z",
      updatedAt: "2026-12-21T10:05:00Z",
    };
    const link2: AthleteRaceLink = {
      raceId: "race_a",
      localAthleteId: "ath_1",
      athleteUlid: ga2.ulid,
      source: "auto",
      matchConfidence: "exact_meta",
      gn: "Ada",
      fn: "Lovelace",
      club: "Tromsø Skiklubb",
      gender: "f",
      tags: ["4343596"],
      createdAt: "2026-12-21T10:05:00Z",
      updatedAt: "2026-12-21T10:05:00Z",
    };
    const raceDel = makeSampleRace("race_link_del");
    await storage.saveRace(raceDel);
    const linkDel1: AthleteRaceLink = {
      raceId: raceDel.id,
      localAthleteId: "8466964",
      athleteUlid: ga3Merged.ulid,
      source: "nsf",
      matchConfidence: "new",
      gn: "Birk",
      fn: "Helgeland",
      club: "Kvaløysletta skilag",
      tags: ["4348504"],
      createdAt: "2026-12-21T10:06:00Z",
      updatedAt: "2026-12-21T10:06:00Z",
    };
    const linkDel2: AthleteRaceLink = {
      raceId: raceDel.id,
      localAthleteId: "688005",
      athleteUlid: ga1.ulid,
      source: "eq",
      matchConfidence: "external_id",
      gn: "Birk",
      fn: "Helgeland",
      createdAt: "2026-12-21T10:06:00Z",
      updatedAt: "2026-12-21T10:06:00Z",
    };
    const linkTemp: AthleteRaceLink = {
      raceId: "race_a",
      localAthleteId: "temp_del",
      athleteUlid: ga2.ulid,
      source: "manual",
      matchConfidence: "manual",
      gn: "Temp",
      fn: "Delete",
      createdAt: "2026-12-21T10:06:00Z",
      updatedAt: "2026-12-21T10:06:00Z",
    };

    await storage.saveAthleteRaceLink(link1);
    assertEquals(await storage.getAthleteRaceLink("race_a", "688005"), link1);
    await storage.saveAthleteRaceLinks([link2, linkDel1, linkDel2, linkTemp]);

    assertEquals(
      (await storage.listAthleteRaceLinksByRace("race_a")).map((l) => l.localAthleteId),
      ["688005", "ath_1", "temp_del"],
    );
    assertEquals(await storage.deleteAthleteRaceLink("race_a", "temp_del"), true);
    assertEquals(await storage.deleteAthleteRaceLink("race_a", "temp_del"), false);
    assertEquals(await storage.getAthleteRaceLink("race_a", "temp_del"), null);

    assertEquals(
      (await storage.listAthleteRaceLinksByUlid(ga1.ulid)).map((l) => [l.raceId, l.localAthleteId]),
      [
        ["race_a", "688005"],
        [raceDel.id, "688005"],
      ],
    );
    if (storage.listAthleteRaceLinksByUlids) {
      assertEquals(
        (await storage.listAthleteRaceLinksByUlids([ga1.ulid, ga2.ulid])).length,
        3,
      );
    }
    assertEquals(
      (await storage.listAthleteRaceLinksByLocalId("688005")).map((l) => l.raceId),
      ["race_a", raceDel.id],
    );
    if (storage.listAthleteRaceLinksByLocalIds) {
      assertEquals(
        (await storage.listAthleteRaceLinksByLocalIds(["688005", "8466964"])).length,
        3,
      );
    }

    assertEquals(await storage.reassignAthleteRaceLinks(ga1.ulid, ga1.ulid), 0);
    assertEquals(await storage.reassignAthleteRaceLinks(ga3Merged.ulid, ga1.ulid), 1);
    assertEquals(await storage.listAthleteRaceLinksByUlid(ga3Merged.ulid), []);
    assertEquals(
      (await storage.listAthleteRaceLinksByUlid(ga1.ulid)).map((l) => [l.raceId, l.localAthleteId]),
      [
        ["race_a", "688005"],
        [raceDel.id, "688005"],
        [raceDel.id, "8466964"],
      ],
    );

    assertNotEquals(await storage.deleteRace(raceDel.id), null);
    assertEquals(await storage.listAthleteRaceLinksByRace(raceDel.id), []);
    assertEquals(await storage.getAthleteRaceLink(raceDel.id, "8466964"), null);
    assertEquals(
      (await storage.listAthleteRaceLinksByUlid(ga1.ulid)).map((l) => [l.raceId, l.localAthleteId]),
      [["race_a", "688005"]],
    );

    // 10. External Bindings (athlete_external_bindings)
    assertEquals(await storage.getExternalBinding("missing_binding"), null);
    const b1: AthleteExternalBinding = {
      id: "bind_1",
      athleteUlid: ga1.ulid,
      provider: "google",
      externalId: "sub-birk",
      externalLabel: "birk@example.com",
      status: "pending",
      submittedByUserId: "sub-birk",
      submittedByEmail: "birk@example.com",
      submittedByName: "Birk Helgeland",
      note: "My profile",
      createdAt: "2026-12-21T10:10:00Z",
      updatedAt: "2026-12-21T10:10:00Z",
    };
    const b2: AthleteExternalBinding = {
      id: "bind_2",
      athleteUlid: ga3Merged.ulid,
      provider: "google",
      externalId: "sub-birk",
      externalLabel: "birk@example.com",
      status: "approved",
      reviewedByEmail: "admin@nanotime.app",
      reviewedAt: "2026-12-21T10:11:00Z",
      createdAt: "2026-12-21T10:09:00Z",
      updatedAt: "2026-12-21T10:11:00Z",
    };
    const b3: AthleteExternalBinding = {
      id: "bind_3",
      athleteUlid: ga1.ulid,
      provider: "fis",
      externalId: "3420001",
      status: "pending",
      createdAt: "2026-12-21T10:12:00Z",
      updatedAt: "2026-12-21T10:12:00Z",
    };
    const b4: AthleteExternalBinding = {
      id: "bind_4",
      athleteUlid: ga3Merged.ulid,
      provider: "fis",
      externalId: "3420001",
      status: "rejected",
      createdAt: "2026-12-21T10:08:00Z",
      updatedAt: "2026-12-21T10:08:00Z",
    };
    const b5: AthleteExternalBinding = {
      id: "bind_5",
      athleteUlid: ga3Merged.ulid,
      provider: "strava",
      externalId: "998877",
      status: "pending",
      createdAt: "2026-12-21T10:07:00Z",
      updatedAt: "2026-12-21T10:07:00Z",
    };
    const bTemp: AthleteExternalBinding = {
      id: "bind_temp",
      athleteUlid: ga2.ulid,
      provider: "eq",
      externalId: "999",
      status: "rejected",
      createdAt: "2026-12-21T10:06:00Z",
      updatedAt: "2026-12-21T10:06:00Z",
    };

    await storage.saveExternalBinding(b1);
    assertEquals(await storage.getExternalBinding("bind_1"), b1);
    await assert.rejects(async () => {
      await storage.saveExternalBinding({ ...b1, id: "bind_1_dup" });
    });

    await storage.saveExternalBinding(b2);
    await storage.saveExternalBinding(b3);
    await storage.saveExternalBinding(b4);
    await storage.saveExternalBinding(b5);
    await storage.saveExternalBinding(bTemp);

    assertEquals(
      (await storage.listExternalBindings({ athleteUlid: ga1.ulid })).map((b) => b.id),
      ["bind_3", "bind_1"],
    );
    assertEquals(
      (await storage.listExternalBindings({
        provider: "google",
        externalId: "sub-birk",
        status: "approved",
      })).map((b) => b.id),
      ["bind_2"],
    );
    assertEquals(await storage.deleteExternalBinding("bind_temp"), true);
    assertEquals(await storage.deleteExternalBinding("bind_temp"), false);
    assertEquals(await storage.getExternalBinding("bind_temp"), null);

    // Deduplication on reassignExternalBindings:
    // - (google, sub-birk): approved (b2) beats pending (b1)
    // - (fis, 3420001): pending (b3) beats rejected (b4)
    // - (strava, 998877): unique (b5) moves to ga1
    assertEquals(await storage.reassignExternalBindings(ga3Merged.ulid, ga1.ulid), 3);
    assertEquals(await storage.listExternalBindings({ athleteUlid: ga3Merged.ulid }), []);
    const reassignedBindings = await storage.listExternalBindings({
      athleteUlid: ga1.ulid,
    });
    assertEquals(
      reassignedBindings.map((b) => [b.id, b.provider, b.status]),
      [
        ["bind_3", "fis", "pending"],
        ["bind_2", "google", "approved"],
        ["bind_5", "strava", "pending"],
      ],
    );
    assertEquals(await storage.getExternalBinding("bind_1"), null);
    assertEquals(await storage.getExternalBinding("bind_4"), null);

    // 11. App Notifications (app_notifications)
    assertEquals(await storage.getNotification("missing_notif"), null);
    const n1: AppNotification = {
      id: "notif_1",
      audienceRole: "admin",
      eventType: "claim_submitted",
      actorEmail: "birk@example.com",
      actorName: "Birk Helgeland",
      athleteUlid: ga1.ulid,
      bindingId: "bind_2",
      provider: "google",
      externalId: "sub-birk",
      messageData: { athleteName: "Birk Helgeland", raceCount: 1 },
      readBy: [],
      dismissedBy: [],
      createdAt: "2026-12-21T10:20:00Z",
    };
    const n2: AppNotification = {
      id: "notif_2",
      audienceRole: "admin",
      eventType: "operator_approved_binding",
      actorEmail: "op@club.no",
      athleteUlid: ga1.ulid,
      bindingId: "bind_3",
      provider: "fis",
      externalId: "3420001",
      messageData: { orgNames: ["Kvaløysletta Skilag"] },
      readBy: ["admin@nanotime.app"],
      dismissedBy: [],
      createdAt: "2026-12-21T10:25:00Z",
    };
    const n3: AppNotification = {
      id: "notif_3",
      audienceRole: "operator",
      eventType: "claim_submitted",
      actorEmail: "ada@example.com",
      athleteUlid: ga2.ulid,
      messageData: {},
      readBy: [],
      dismissedBy: [],
      createdAt: "2026-12-21T10:30:00Z",
    };

    await storage.saveNotification(n1);
    assertEquals(await storage.getNotification("notif_1"), n1);
    const n1Updated: AppNotification = {
      ...n1,
      readBy: ["boss@nanotime.app"],
      dismissedBy: ["boss@nanotime.app"],
    };
    await storage.saveNotification(n1Updated);
    assertEquals(await storage.getNotification("notif_1"), n1Updated);

    await storage.saveNotification(n2);
    await storage.saveNotification(n3);

    assertEquals(
      (await storage.listNotifications({ audienceRole: "admin" })).map((n) => n.id),
      ["notif_2", "notif_1"],
    );
    assertEquals(
      (await storage.listNotifications({ limit: 2 })).map((n) => n.id),
      ["notif_3", "notif_2"],
    );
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

test("DualStorage mirrors athlete identity writes and deleteRace cleanup to secondary", async () => {
  const primary = new InMemoryStorage();
  const secondary = new SqliteStorage(":memory:", { watchIntervalMs: 25 });
  const dual = new DualStorage(primary, secondary);
  try {
    const race = makeSampleRace("dual_race");
    await dual.saveRace(race);
    const ga: GlobalAthlete = {
      ulid: "01dual00000000000000000001",
      canonicalName: "Birk Helgeland",
      gn: "Birk",
      fn: "Helgeland",
      normalizedName: "birk helgeland",
      createdAt: "2026-12-21T12:00:00Z",
      updatedAt: "2026-12-21T12:00:00Z",
    };
    await dual.saveGlobalAthlete(ga);
    await dual.saveAthleteRaceLink({
      raceId: race.id,
      localAthleteId: "8466964",
      athleteUlid: ga.ulid,
      source: "nsf",
      matchConfidence: "new",
      gn: "Birk",
      fn: "Helgeland",
      createdAt: "2026-12-21T12:00:00Z",
      updatedAt: "2026-12-21T12:00:00Z",
    });
    await dual.saveExternalBinding({
      id: "dual_bind_1",
      athleteUlid: ga.ulid,
      provider: "google",
      externalId: "sub-1",
      status: "pending",
      createdAt: "2026-12-21T12:00:00Z",
      updatedAt: "2026-12-21T12:00:00Z",
    });
    await dual.saveNotification({
      id: "dual_notif_1",
      audienceRole: "admin",
      eventType: "claim_submitted",
      actorEmail: "birk@example.com",
      athleteUlid: ga.ulid,
      messageData: {},
      readBy: [],
      dismissedBy: [],
      createdAt: "2026-12-21T12:00:00Z",
    });

    assertEquals(await secondary.getGlobalAthlete(ga.ulid), ga);
    assertEquals((await secondary.listAthleteRaceLinksByRace(race.id)).length, 1);
    assertEquals((await secondary.listExternalBindings({ athleteUlid: ga.ulid })).length, 1);
    assertEquals((await secondary.listNotifications({ audienceRole: "admin" })).length, 1);

    await dual.deleteRace(race.id);
    assertEquals(await primary.listAthleteRaceLinksByRace(race.id), []);
    assertEquals(await secondary.listAthleteRaceLinksByRace(race.id), []);
  } finally {
    await dual.close();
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
