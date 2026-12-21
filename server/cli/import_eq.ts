#!/usr/bin/env node
import "../helpers/temporal_polyfill.ts";
import { DEFAULT_EMIT_OVERLAP_MS, raceEmitPollScope } from "../ingest/emit/time_cursor.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  createNodeEmitTransport,
  type EmitTransport,
  formatEmitError,
  pollEmitIncidents,
} from "../ingest/emit/poller.ts";
import {
  type EqContestantInput,
  type EqMetadataClient,
  FetchEqMetadataClient,
  ingestEqMetadata,
} from "../ingest/eq/metadata_ingest.ts";
import { isRacePublic } from "../api/auth.ts";
import {
  publishRaceSnapshots,
  type R2BucketLike,
} from "../storage/r2_snapshots.ts";
import { SqliteStorage } from "../storage/sqlite.ts";
import type { GlobalAthlete, StorageBackend } from "../storage/types.ts";
import { syncRaceToRegistry } from "../timing/athlete_registry.ts";
import {
  emitTimerSerials,
  processIncidentsIntoSignals,
  raceCalendarDates,
  recomputeRaceResults,
} from "../timing/engine.ts";
import {
  signalActor,
  stringifyTimeSignal,
} from "../timing/signal_event.ts";
import { matchStartGateSignalsBatch } from "../timing/start_gate.ts";
import type { Race, SignalChunk, StarterStatusFlag } from "../types.ts";
import {
  applyEnvSelection,
  type CliEnv,
  createWranglerR2Bucket,
  DEFAULT_BUCKET,
  DEFAULT_D1,
  DEFAULT_JURISDICTION,
  DEFAULT_SQLITE,
  execRemoteD1,
  matchEnvArg,
  sqlNullableString,
  sqlString,
} from "./remote_cf.ts";

export interface ImportEqCliConfig {
  eqEventId?: number;
  raceId?: string;
  forceNew: boolean;
  env: CliEnv;
  onlyWithBib: boolean;
  pollEmit: boolean;
  emitSerials: number[];
  from?: string;
  matchStartGate: boolean;
  maxGateDeviationMs?: number;
  importFlags: boolean;
  d1: string;
  bucket: string;
  jurisdiction: string;
  sqlitePath: string;
  json: boolean;
  help: boolean;
}

export interface ImportEqSummary {
  raceId: string;
  eqEventId: number;
  name: string;
  date: string;
  env: CliEnv;
  reusedExistingRace: boolean;
  starters: number;
  flagsApplied: number;
  emitStations: number[];
  emitPolled: boolean;
  incidentsSeen: number;
  tagSignalsInserted: number;
  gateSignalsInserted: number;
  rawIncidentsSeen: number;
  gatesMatched: number;
  finishers: number;
  r2ObjectsWritten: number;
  syncedToD1: boolean;
  warnings: string[];
  emitComplete: boolean;
  errors: string[];
}

export const formatImportEqHelp = (): string =>
  `nt eq import — Import a race from EQ Timing (metadata, startlist, and Emit timing)

Usage:
  nt eq import <eq-event-id> [options]

Options:
  --eq-event <id>                 EQ Timing event ID (or pass as first positional arg)
  --race, --race-id <id>          Existing race ID to update/re-import (auto-reuses matching eqEventId if omitted)
  --new                           Force creating a new race ID even if eqEventId already exists in storage
  --only-with-bib                 Skip contestants without a bib number
  --no-flags                      Skip importing DNS/DNF/DSQ/LPD flags from EQ Contestants metadata
  --no-emit                       Import race metadata + startlist only (skip Emit API polling)
  --emit-serial <n[,n2...]>       Additional Emit station serial(s) to poll (comma-separated or repeated)
  --from <YYYY-MM-DD|ISO>         Override Emit MinDate cursor (defaults to race start date)
  --no-match-start-gate           Skip start-gate matching after Emit polling
  --max-gate-deviation-ms <ms>    Maximum allowed start-gate deviation in ms (default: 5000)
  --env <env>                     Target environment: local (default) | production (syncs to D1 + EU R2)
  --d1 <name>                     Cloudflare D1 database name for production (default: ${DEFAULT_D1})
  --bucket <name>                 Cloudflare R2 bucket name for production (default: ${DEFAULT_BUCKET})
  --jurisdiction <j>              Cloudflare R2 jurisdiction for production (default: ${DEFAULT_JURISDICTION})
  --sqlite, --sqlite-path <path>  Local SQLite DB path (default: ${DEFAULT_SQLITE})
  --json                          Output JSON summary
  -h, --help                      Show this help text

Examples:
  nt eq import 85443
  nt eq import 85443 --no-emit
  nt eq import 85443 --env=production
  nt eq import 85443 --no-flags --env=production
  nt eq import 85443 --race 01m9kc47jfktztms0x6rgpv8h7 --env=production
`;

const parseIntStrict = (raw: string, label: string): number => {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid integer for ${label}: "${raw}"`);
  }
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new Error(`Out-of-range integer for ${label}: "${raw}"`);
  }
  return n;
};

export const parseImportEqArgs = (argv: string[]): ImportEqCliConfig => {
  let eqEventId: number | undefined;
  let raceId: string | undefined;
  let forceNew = false;
  let env: CliEnv | undefined;
  let onlyWithBib = false;
  let pollEmit = true;
  const emitSerials: number[] = [];
  let from: string | undefined;
  let matchStartGate = true;
  let maxGateDeviationMs: number | undefined;
  let importFlags = true;
  let d1 = DEFAULT_D1;
  let bucket = DEFAULT_BUCKET;
  let jurisdiction = DEFAULT_JURISDICTION;
  let sqlitePath = DEFAULT_SQLITE;
  let json = false;
  let help = false;

  const pushSerials = (raw: string) => {
    for (const part of raw.split(",")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const n = parseIntStrict(trimmed, "--emit-serial");
      if (!emitSerials.includes(n)) emitSerials.push(n);
    }
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") {
      help = true;
      continue;
    }
    const envMatch = matchEnvArg(argv, i);
    if (envMatch) {
      env = applyEnvSelection(env, envMatch.env);
      i += envMatch.consumed - 1;
      continue;
    }
    if (a === "--remote") {
      env = applyEnvSelection(env, "production");
      continue;
    }
    if (a === "--eq-event") {
      const v = argv[++i];
      if (!v) throw new Error("Missing value for --eq-event");
      eqEventId = parseIntStrict(v, "--eq-event");
      continue;
    }
    if (a.startsWith("--eq-event=")) {
      eqEventId = parseIntStrict(a.slice("--eq-event=".length), "--eq-event");
      continue;
    }
    if (a === "--race" || a === "--race-id") {
      raceId = argv[++i];
      if (!raceId || raceId.startsWith("-")) {
        throw new Error(`Missing value for ${a}`);
      }
      continue;
    }
    if (a.startsWith("--race=") || a.startsWith("--race-id=")) {
      raceId = a.slice(a.indexOf("=") + 1);
      continue;
    }
    if (a === "--new") {
      forceNew = true;
      continue;
    }
    if (a === "--only-with-bib") {
      onlyWithBib = true;
      continue;
    }
    if (a === "--flags") {
      importFlags = true;
      continue;
    }
    if (a === "--no-flags") {
      importFlags = false;
      continue;
    }
    if (a === "--no-emit") {
      pollEmit = false;
      continue;
    }
    if (a === "--emit-serial") {
      const v = argv[++i];
      if (!v) throw new Error("Missing value for --emit-serial");
      pushSerials(v);
      continue;
    }
    if (a.startsWith("--emit-serial=")) {
      pushSerials(a.slice("--emit-serial=".length));
      continue;
    }
    if (a === "--from") {
      from = argv[++i];
      if (!from || from.startsWith("-")) {
        throw new Error("Missing value for --from");
      }
      continue;
    }
    if (a.startsWith("--from=")) {
      from = a.slice("--from=".length);
      continue;
    }
    if (a === "--no-match-start-gate") {
      matchStartGate = false;
      continue;
    }
    if (a === "--max-gate-deviation-ms") {
      const v = argv[++i];
      if (!v) throw new Error("Missing value for --max-gate-deviation-ms");
      maxGateDeviationMs = parseIntStrict(v, "--max-gate-deviation-ms");
      continue;
    }
    if (a.startsWith("--max-gate-deviation-ms=")) {
      maxGateDeviationMs = parseIntStrict(
        a.slice("--max-gate-deviation-ms=".length),
        "--max-gate-deviation-ms",
      );
      continue;
    }
    if (a === "--d1") {
      d1 = argv[++i] ?? "";
      if (!d1 || d1.startsWith("-")) throw new Error("Missing value for --d1");
      continue;
    }
    if (a.startsWith("--d1=")) {
      d1 = a.slice("--d1=".length);
      continue;
    }
    if (a === "--bucket") {
      bucket = argv[++i] ?? "";
      if (!bucket || bucket.startsWith("-")) {
        throw new Error("Missing value for --bucket");
      }
      continue;
    }
    if (a.startsWith("--bucket=")) {
      bucket = a.slice("--bucket=".length);
      continue;
    }
    if (a === "--jurisdiction") {
      jurisdiction = argv[++i] ?? "";
      if (!jurisdiction || jurisdiction.startsWith("-")) {
        throw new Error("Missing value for --jurisdiction");
      }
      continue;
    }
    if (a.startsWith("--jurisdiction=")) {
      jurisdiction = a.slice("--jurisdiction=".length);
      continue;
    }
    if (a === "--sqlite" || a === "--sqlite-path") {
      sqlitePath = argv[++i] ?? "";
      if (!sqlitePath || sqlitePath.startsWith("-")) {
        throw new Error(`Missing value for ${a}`);
      }
      continue;
    }
    if (a.startsWith("--sqlite=") || a.startsWith("--sqlite-path=")) {
      sqlitePath = a.slice(a.indexOf("=") + 1);
      continue;
    }
    if (a === "--json") {
      json = true;
      continue;
    }
    if (a.startsWith("-")) {
      throw new Error(`Unknown option: ${a}`);
    }
    if (eqEventId === undefined) {
      eqEventId = parseIntStrict(a, "eq-event-id");
    } else if (!raceId) {
      raceId = a;
    } else {
      throw new Error(`Unexpected positional argument: ${a}`);
    }
  }

  return {
    eqEventId,
    raceId,
    forceNew,
    env: env ?? "local",
    onlyWithBib,
    pollEmit,
    emitSerials,
    from,
    matchStartGate,
    maxGateDeviationMs,
    importFlags,
    d1,
    bucket,
    jurisdiction,
    sqlitePath,
    json,
    help,
  };
};

const extractEqFlag = (
  contestant: EqContestantInput,
): StarterStatusFlag | null => {
  for (const et of Object.values(contestant.EtappeDeltaker ?? {})) {
    const rec = et as Record<string, unknown> | null | undefined;
    if (!rec) continue;
    if (rec.DNS === true) return "DNS";
    if (rec.DNF === true) return "DNF";
    if (rec.DSQ === true || rec.Disk === true) return "DSQ";
    if (rec.LPD === true) return "LPD";
  }
  const statusName = contestant.Status?.Navn?.trim() ?? "";
  if (statusName) {
    if (/dns|ikke\s*start/i.test(statusName)) return "DNS";
    if (/dnf|brutt/i.test(statusName)) return "DNF";
    if (/dsq|disk/i.test(statusName)) return "DSQ";
    if (/lpd|tatt\s*igjen/i.test(statusName)) return "LPD";
  }
  return null;
};

const bigintReplacer = (_key: string, value: unknown): unknown => {
  if (typeof value === "bigint") {
    return { __bigint: value.toString() };
  }
  return value;
};

const serializeRaceForDb = (race: Race): string =>
  JSON.stringify(
    {
      ...race,
      active: {
        ...race.active,
        from: String(race.active.from),
        until: race.active.until !== undefined
          ? String(race.active.until)
          : String(race.active.from),
      },
    },
    bigintReplacer,
  );

const buildSingleRaceD1SyncSql = async (
  race: Race,
  storage: StorageBackend,
  signalChunks?: SignalChunk[],
): Promise<string> => {
  const rid = sqlString(race.id);
  const [athletes, tagSignals, gateSignals, results, events, raceLinks] = await Promise
    .all([
      storage.listRaceAthletes(race.id),
      storage.listRaceTagSignals(race.id),
      storage.listRaceGateSignals(race.id),
      storage.listRaceResults(race.id),
      storage.listRaceEvents(race.id),
      storage.listAthleteRaceLinksByRace(race.id),
    ]);

  const referencedAthletes = new Map<string, GlobalAthlete>();
  for (const link of raceLinks) {
    let curUlid: string | undefined = link.athleteUlid;
    let depth = 0;
    while (curUlid && !referencedAthletes.has(curUlid) && depth < 8) {
      const ga = await storage.getGlobalAthlete(curUlid);
      if (!ga) break;
      referencedAthletes.set(ga.ulid, ga);
      curUlid = ga.mergedIntoUlid;
      depth++;
    }
  }

  const stmts: string[] = [
    `INSERT INTO races (id, data) VALUES (${rid}, ${sqlString(serializeRaceForDb(race))}) ON CONFLICT(id) DO UPDATE SET data = excluded.data;`,
    `DELETE FROM race_athletes WHERE race_id = ${rid};`,
  ];

  for (const a of athletes) {
    stmts.push(
      `INSERT INTO race_athletes (race_id, athlete_id, data) VALUES (${rid}, ${
        sqlString(a.id)
      }, ${sqlString(JSON.stringify(a, bigintReplacer))});`,
    );
  }

  for (const s of tagSignals) {
    stmts.push(
      `INSERT OR IGNORE INTO race_tag_signals (race_id, tag, timer, seq, ns, id, code, elapsed_ns) VALUES (${rid}, ${
        sqlString(s.tag)
      }, ${sqlString(s.timer)}, ${sqlString(s.seq.toString())}, ${
        sqlString(s.ns.toString())
      }, ${sqlNullableString(s.id)}, ${
        s.code !== undefined ? Number(s.code) : "NULL"
      }, ${s.elapsedNs !== undefined ? sqlString(s.elapsedNs.toString()) : "NULL"});`,
    );
  }

  for (const g of gateSignals) {
    stmts.push(
      `INSERT INTO race_gate_signals (race_id, timer, id, prefix_0, prefix_1, ns, code, seq, matched_athlete_id, deviation_ns) VALUES (${rid}, ${
        sqlString(g.timer)
      }, ${sqlString(g.id)}, ${Number(g.prefix[0])}, ${Number(g.prefix[1])}, ${
        sqlString(g.ns.toString())
      }, ${Number(g.code)}, ${sqlString(g.seq.toString())}, ${
        sqlNullableString(g.matchedAthleteId)
      }, ${
        g.deviationNs !== undefined
          ? sqlString(g.deviationNs.toString())
          : "NULL"
      }) ON CONFLICT(race_id, timer, id) DO UPDATE SET matched_athlete_id = excluded.matched_athlete_id, deviation_ns = excluded.deviation_ns;`,
    );
  }

  stmts.push(`DELETE FROM race_results WHERE race_id = ${rid};`);
  for (const r of results) {
    stmts.push(
      `INSERT INTO race_results (race_id, athlete_id, data) VALUES (${rid}, ${
        sqlString(r.athleteId)
      }, ${sqlString(JSON.stringify(r, bigintReplacer))});`,
    );
  }

  for (const ev of events) {
    stmts.push(
      `INSERT OR IGNORE INTO race_events (race_id, id, ns, at, op, by, src, data) VALUES (${rid}, ${
        sqlString(ev.id)
      }, ${sqlString(ev.ns.toString())}, ${
        sqlString(Temporal.Instant.fromEpochNanoseconds(ev.ns).toString())
      }, ${
        sqlString(ev.op)
      }, ${sqlString(signalActor(ev))}, ${sqlString(ev.src)}, ${
        sqlString(stringifyTimeSignal(ev))
      });`,
    );
  }

  if (signalChunks) {
    stmts.push(`DELETE FROM race_signal_chunks WHERE race_id = ${rid};`);
    for (const c of signalChunks) {
      stmts.push(
        `INSERT INTO race_signal_chunks (race_id, seq, name, line_count, from_ns, until_ns, raw_name, created_at) VALUES (${rid}, ${c.seq}, ${
          sqlString(c.name)
        }, ${c.lines}, ${sqlNullableString(c.fromNs)}, ${
          sqlNullableString(c.untilNs)
        }, ${sqlNullableString(c.raw)}, ${
          sqlString(c.createdAt ?? new Date().toISOString())
        });`,
      );
    }
  }

  for (const ga of referencedAthletes.values()) {
    stmts.push(
      `INSERT INTO global_athletes (ulid, canonical_name, gn, fn, normalized_name, birth_year, gender, club, country, merged_into_ulid, created_at, updated_at) VALUES (${
        sqlString(ga.ulid)
      }, ${sqlString(ga.canonicalName)}, ${sqlString(ga.gn)}, ${
        sqlString(ga.fn)
      }, ${sqlString(ga.normalizedName)}, ${
        ga.birthYear !== undefined ? Number(ga.birthYear) : "NULL"
      }, ${sqlNullableString(ga.gender)}, ${sqlNullableString(ga.club)}, ${
        sqlNullableString(ga.country)
      }, ${sqlNullableString(ga.mergedIntoUlid)}, ${
        sqlString(ga.createdAt)
      }, ${sqlString(ga.updatedAt)}) ON CONFLICT(ulid) DO UPDATE SET canonical_name = excluded.canonical_name, gn = excluded.gn, fn = excluded.fn, normalized_name = excluded.normalized_name, birth_year = COALESCE(global_athletes.birth_year, excluded.birth_year), gender = COALESCE(global_athletes.gender, excluded.gender), club = COALESCE(global_athletes.club, excluded.club), country = COALESCE(global_athletes.country, excluded.country), merged_into_ulid = COALESCE(global_athletes.merged_into_ulid, excluded.merged_into_ulid), updated_at = excluded.updated_at;`,
    );
  }

  stmts.push(`DELETE FROM athlete_race_links WHERE race_id = ${rid};`);
  for (const l of raceLinks) {
    stmts.push(
      `INSERT INTO athlete_race_links (race_id, local_athlete_id, athlete_ulid, source, match_confidence, gn, fn, club, birth_year, gender, country, tags_json, created_at, updated_at) VALUES (${rid}, ${
        sqlString(l.localAthleteId)
      }, ${sqlString(l.athleteUlid)}, ${sqlString(l.source)}, ${
        sqlString(l.matchConfidence)
      }, ${sqlString(l.gn)}, ${sqlString(l.fn)}, ${sqlNullableString(l.club)}, ${
        l.birthYear !== undefined ? Number(l.birthYear) : "NULL"
      }, ${sqlNullableString(l.gender)}, ${sqlNullableString(l.country)}, ${
        sqlNullableString(l.tags !== undefined ? JSON.stringify(l.tags) : null)
      }, ${sqlString(l.createdAt)}, ${sqlString(l.updatedAt)});`,
    );
  }

  return stmts.join("\n");
};

const raceDateString = (race: Race): string => {
  try {
    return Temporal.ZonedDateTime.from(String(race.active.from))
      .toPlainDate()
      .toString();
  } catch {
    return String(race.active?.from ?? "").slice(0, 10);
  }
};

const isUpcoming = (race: Race, now: Temporal.Instant): boolean => {
  try {
    const from = Temporal.ZonedDateTime.from(String(race.active.from))
      .toInstant();
    return Temporal.Instant.compare(now, from) < 0;
  } catch {
    return false;
  }
};

export const runImportEqCli = async (
  config: ImportEqCliConfig,
  deps?: {
    storage?: StorageBackend;
    eqClient?: EqMetadataClient;
    transport?: EmitTransport;
    now?: Temporal.Instant;
    log?: (s: string) => void;
    remoteR2Bucket?: R2BucketLike;
    execRemoteD1?: (d1Name: string, sql: string) => void;
  },
): Promise<{ exitCode: number; summary?: ImportEqSummary }> => {
  const log = deps?.log ?? ((s: string) => console.log(s));
  if (config.help) {
    log(formatImportEqHelp());
    return { exitCode: 0 };
  }
  if (config.eqEventId === undefined) {
    throw new Error(
      "Missing EQ event ID. Usage: nt eq import <eq-event-id> [options]",
    );
  }

  const ownsSqlite = !deps?.storage;
  const storage: StorageBackend = deps?.storage ??
    new SqliteStorage(resolve(config.sqlitePath));
  const eqClient = deps?.eqClient ?? new FetchEqMetadataClient();
  const now = deps?.now ?? Temporal.Now.instant();

  try {
    // 1. Resolve target raceId (reuse existing race with same eqEventId unless --race or --new)
    let targetRaceId = config.raceId;
    let reusedExistingRace = false;
    if (!targetRaceId && !config.forceNew) {
      const existingRaces = await storage.listRaces({ reverse: true, limit: 500 });
      const match = existingRaces.find((r) => r.eqEventId === config.eqEventId);
      if (match) {
        targetRaceId = match.id;
        reusedExistingRace = true;
      }
    } else if (targetRaceId) {
      reusedExistingRace = (await storage.getRace(targetRaceId)) !== null;
    }

    // 2. Ingest EQ metadata + startlist (never copies EQ timing/results!)
    const ingested = await ingestEqMetadata({
      eventId: config.eqEventId,
      raceId: targetRaceId,
      storage,
      client: eqClient,
      onlyWithBib: config.onlyWithBib,
    });
    const race = ingested.race;

    // 3. Optional metadata-only flag sync (--flags)
    let flagsApplied = 0;
    if (config.importFlags) {
      const contestants = await eqClient.getContestants(config.eqEventId);
      const athletes = await storage.listRaceAthletes(race.id);
      const byId = new Map(athletes.map((a) => [a.id, a]));
      for (const c of Object.values(contestants ?? {})) {
        const uid = c?.Utover?.UID;
        if (uid === undefined || uid === null) continue;
        const flag = extractEqFlag(c);
        if (!flag) continue;
        const ath = byId.get(String(uid));
        if (!ath || ath.status === flag) continue;
        await storage.saveRaceAthlete(race.id, { ...ath, status: flag });
        flagsApplied++;
      }
    }

    const latestStarters = await storage.listRaceAthletes(race.id);
    await syncRaceToRegistry(race, latestStarters, storage);

    // 4. Resolve Emit station serials & optionally poll Emit once (unless --no-emit or upcoming race)
    const serials = [...emitTimerSerials(race)];
    for (const s of config.emitSerials) {
      if (!serials.includes(s)) serials.push(s);
    }

    let emitPolled = false;
    let incidentsSeen = 0;
    let tagSignalsInserted = 0;
    let gateSignalsInserted = 0;
    let rawIncidentsSeen = 0;
    let gatesMatched = 0;
    let emitComplete = false;
    const errors: string[] = [];

    const shouldPollEmit =
      config.pollEmit && serials.length > 0 && !isUpcoming(race, now);

    if (shouldPollEmit) {
      emitPolled = true;
      const transport = deps?.transport ?? createNodeEmitTransport();
      const minDate = config.from ?? raceDateString(race);
      const raceDays = raceCalendarDates(race);
      const lastDay = raceDays.at(-1);
      const maxDate = lastDay
        ? `${lastDay.year}-${String(lastDay.month).padStart(2, "0")}-${String(lastDay.day).padStart(2, "0")}`
        : raceDateString(race);

      let signalChain: Promise<void> = Promise.resolve();
      const enqueue = (fn: () => Promise<void>): Promise<void> => {
        const next = signalChain.then(fn, fn);
        signalChain = next.catch(() => {});
        return next;
      };

      const pollStats = await Promise.all(
        serials.map((serial) =>
          pollEmitIncidents({
            serial,
            storage,
            transport,
            from: minDate,
            maxDate,
            checkpointScope: raceEmitPollScope(race.id, minDate, maxDate),
            saveCheckpoint: true, resumeFromCheckpoint: config.from === undefined,
            timeOverlapMs: DEFAULT_EMIT_OVERLAP_MS,
            once: true,
            onError: error => { errors.push(`Emit ${serial}: ${formatEmitError(error)}`); },
            onIncidents: (events) =>
              enqueue(async () => {
                const outcomes = await processIncidentsIntoSignals(
                  race,
                  events.map((e) => e.incident),
                  storage,
                );
                for (const outcome of outcomes) {
                  if (outcome.kind === "tag" && outcome.inserted) {
                    tagSignalsInserted++;
                  } else if (outcome.kind === "gate" && outcome.inserted) {
                    gateSignalsInserted++;
                  } else if (outcome.kind === "raw") {
                    rawIncidentsSeen++;
                  }
                }
              }),
          })
        ),
      );
      await signalChain;
      incidentsSeen = pollStats.reduce((s, st) => s + st.incidentsSeen, 0);
      emitComplete = pollStats.every(s => s.stoppedReason === "once_complete");

      if (config.matchStartGate) {
        const batch = await matchStartGateSignalsBatch({
          race,
          storage,
          options: config.maxGateDeviationMs !== undefined
            ? { maxDeviationMs: config.maxGateDeviationMs }
            : undefined,
        });
        gatesMatched = batch.matched;
      }
    }

    // 5. Recompute authoritative results
    const results = await recomputeRaceResults(race, storage);
    const finishers = results.filter((r) => r.status === "FIN").length;

    // 6. In --env=production, publish R2 snapshots + sync race tables & chunk manifest to Cloudflare D1
    let r2ObjectsWritten = 0;
    let syncedToD1 = false;
    if (config.env === "production") {
      const tmpDir = mkdtempSync(resolve(tmpdir(), "nanotime-eq-imp-"));
      try {
        const bucket = deps?.remoteR2Bucket ??
          createWranglerR2Bucket({
            bucket: config.bucket,
            jurisdiction: config.jurisdiction,
            remote: true,
            tmpDir,
          });
        const freshRace = (await storage.getRace(race.id)) ?? race;
        const pub = isRacePublic(freshRace)
          ? await publishRaceSnapshots(freshRace, storage, bucket, {
            persistManifest: true,
          })
          : null;
        r2ObjectsWritten = pub?.written.length ?? 0;
        const sql = await buildSingleRaceD1SyncSql(
          (await storage.getRace(race.id)) ?? freshRace,
          storage,
          pub?.signalChunks,
        );
        const runD1 = deps?.execRemoteD1 ?? execRemoteD1;
        runD1(config.d1, sql);
        syncedToD1 = true;
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    }

    const summary: ImportEqSummary = {
      raceId: race.id,
      eqEventId: config.eqEventId,
      name: race.name,
      date: raceDateString(race),
      env: config.env,
      reusedExistingRace,
      starters: ingested.starters.length,
      flagsApplied,
      emitStations: serials,
      emitPolled,
      incidentsSeen,
      tagSignalsInserted,
      gateSignalsInserted,
      rawIncidentsSeen,
      gatesMatched,
      finishers,
      r2ObjectsWritten,
      syncedToD1,
      warnings: ingested.warnings,
      emitComplete,
      errors,
    };

    if (config.json) {
      log(JSON.stringify(summary));
    } else {
      const action = reusedExistingRace ? "Updated" : "Imported";
      log(`${action} race ${summary.raceId} (EQ ${summary.eqEventId})`);
      log(`  Name:     ${summary.name}`);
      log(`  Date:     ${summary.date}`);
      log(
        `  Starters: ${summary.starters}${flagsApplied > 0 ? ` (${flagsApplied} flag(s) synced)` : ""}`,
      );
      log(
        `  Stations: ${serials.length > 0 ? serials.join(", ") : "(none)"}`,
      );
      for (const warning of summary.warnings) log(`  Warning: ${warning}`);
      for (const error of summary.errors) log(`  Error: ${error}`);
      if (emitPolled && !emitComplete) log("  Emit history is incomplete; rerun to resume saved progress.");
      if (emitPolled) {
        log(
          `  Emit:     ${incidentsSeen} incident(s) -> +${tagSignalsInserted} tag, +${gateSignalsInserted} gate, ${gatesMatched} start gate matched, ${finishers} finisher(s)`,
        );
      } else if (config.pollEmit && serials.length > 0 && isUpcoming(race, now)) {
        log("  Emit:     skipped (upcoming race)");
      } else if (!config.pollEmit) {
        log("  Emit:     skipped (--no-emit)");
      }
      if (syncedToD1) {
        log(
          `  Prod:     synced to D1 (${config.d1}) + published ${r2ObjectsWritten} R2 object(s) to ${config.bucket}`,
        );
      }
    }

    return { exitCode: emitPolled && !emitComplete ? 1 : 0, summary };
  } finally {
    if (ownsSqlite && storage instanceof SqliteStorage) {
      storage.close();
    }
  }
};

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const cfg = parseImportEqArgs(process.argv.slice(2));
    const { exitCode } = await runImportEqCli(cfg);
    process.exit(exitCode);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
