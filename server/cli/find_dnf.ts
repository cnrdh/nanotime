#!/usr/bin/env node
import "../helpers/temporal_polyfill.ts";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { InMemoryStorage } from "../storage/memory.ts";
import { SqliteStorage } from "../storage/sqlite.ts";
import type { StorageBackend } from "../storage/types.ts";
import {
  type ReducedRaceState,
  reduceRaceStateFromStorage,
} from "../timing/reduce_race.ts";
import { parseTimeSignal } from "../timing/signal_event.ts";
import type { Race, Starter, StarterStatusFlag } from "../types.ts";
import {
  applyEnvSelection,
  type CliEnv,
  DEFAULT_D1,
  DEFAULT_SQLITE,
  matchEnvArg,
  queryRemoteD1,
  sqlString,
} from "./remote_cf.ts";

export type DnfConfidence = "high" | "medium" | "low";

const CONFIDENCE_RANK: Record<DnfConfidence, number> = {
  high: 3,
  medium: 2,
  low: 1,
};

export interface FindDnfCliConfig {
  raceId?: string;
  env: CliEnv;
  d1: string;
  sqlitePath: string;
  minConfidence: DnfConfidence;
  includeFlagged: boolean;
  includeActive: boolean;
  includeDns: boolean;
  overdueFactor: number;
  json: boolean;
  help: boolean;
}

export interface DnfCandidate {
  raceId: string;
  raceName: string;
  raceDate: string;
  athleteId: string;
  bib?: number;
  name: string;
  cat: string;
  group: string;
  club: string;
  currentStatus: StarterStatusFlag | null;
  confidence: DnfConfidence;
  score: number;
  stillActive: boolean;
  startSource: string;
  splits: string[];
  postStartSignals: number;
  preStartSignals: number;
  elapsedMinutes: number | null;
  overdueThresholdMinutes: number | null;
  reasons: string[];
}

export const formatFindDnfHelp = (): string =>
  `nt dnf — Find highly likely DNF athletes

Usage:
  nt dnf [race-id] [options]

Options:
  --race, --race-id <id>          Inspect a single race (scans all races if omitted)
  --env <env>                     Target environment: local (default) | production
  --min-confidence <lvl>          Minimum confidence: high | medium (default) | low
  --include-dns                   Shortcut for --min-confidence=low (includes 0-signal non-finishers)
  --include-flagged               Also include athletes already flagged DNF
  --include-active                During a live race, include started athletes not yet overdue
  --overdue-factor <n>            Multiplier on group median finish for live overdue detection (default: 1.75)
  --json                          Output NDJSON (one candidate object per line)
  --d1 <name>                     Cloudflare D1 database name for production (default: ${DEFAULT_D1})
  --sqlite, --sqlite-path <path>  Local SQLite DB path (default: ${DEFAULT_SQLITE})
  -h, --help                      Show this help text

Confidence tiers:
  high    Started via gate, passed an intermediate split, or partial laps — and no finish (race over or overdue)
  medium  Chip seen at venue before start (pre-start warm-up only) or started and still active (--include-active)
  low     Zero signals and no gate start — likely DNS (--include-dns)

Examples:
  nt dnf
  nt dnf 01m9kc47jfktztms0x6rgpv8h7
  nt dnf --min-confidence high --env=production
  nt dnf --include-dns --json
`;

const parseConfidence = (raw: string): DnfConfidence => {
  const norm = raw.trim().toLowerCase();
  if (norm === "high" || norm === "medium" || norm === "low") return norm;
  throw new Error(
    `Invalid --min-confidence "${raw}". Expected: high | medium | low`,
  );
};

export const parseFindDnfArgs = (argv: string[]): FindDnfCliConfig => {
  let raceId: string | undefined;
  let env: CliEnv | undefined;
  let d1 = DEFAULT_D1;
  let sqlitePath = DEFAULT_SQLITE;
  let minConfidence: DnfConfidence | undefined;
  let includeFlagged = false;
  let includeActive = false;
  let includeDns = false;
  let overdueFactor = 1.75;
  let json = false;
  let help = false;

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
    if (a === "--min-confidence") {
      const val = argv[++i];
      if (!val || val.startsWith("-")) {
        throw new Error("Missing value for --min-confidence");
      }
      minConfidence = parseConfidence(val);
      continue;
    }
    if (a.startsWith("--min-confidence=")) {
      minConfidence = parseConfidence(a.slice("--min-confidence=".length));
      continue;
    }
    if (a === "--include-dns") {
      includeDns = true;
      continue;
    }
    if (a === "--include-flagged") {
      includeFlagged = true;
      continue;
    }
    if (a === "--include-active") {
      includeActive = true;
      continue;
    }
    if (a === "--overdue-factor") {
      const raw = argv[++i];
      const n = Number(raw);
      if (!Number.isFinite(n) || n <= 1) {
        throw new Error(`Invalid --overdue-factor "${raw}" (must be > 1)`);
      }
      overdueFactor = n;
      continue;
    }
    if (a.startsWith("--overdue-factor=")) {
      const raw = a.slice("--overdue-factor=".length);
      const n = Number(raw);
      if (!Number.isFinite(n) || n <= 1) {
        throw new Error(`Invalid --overdue-factor "${raw}" (must be > 1)`);
      }
      overdueFactor = n;
      continue;
    }
    if (a === "--json") {
      json = true;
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
    if (a.startsWith("-")) {
      throw new Error(`Unknown option: ${a}`);
    }
    if (!raceId) {
      raceId = a;
    } else {
      throw new Error(`Unexpected positional argument: ${a}`);
    }
  }

  return {
    raceId,
    env: env ?? "local",
    d1,
    sqlitePath,
    minConfidence: minConfidence ?? (includeDns ? "low" : "medium"),
    includeFlagged,
    includeActive,
    includeDns,
    overdueFactor,
    json,
    help,
  };
};

const parseGroupKm = (groupName?: string): number | null => {
  if (!groupName) return null;
  const m = groupName.match(/(\d+(?:[.,]\d+)?)\s*km/i);
  if (!m) return null;
  const n = Number(m[1].replace(",", "."));
  return Number.isFinite(n) && n > 0 ? n : null;
};

const fallbackCourseMaxMs = (groupName?: string): number => {
  const km = parseGroupKm(groupName);
  if (km === null) return 90 * 60_000;
  return Math.max(35, Math.round(25 + km * 8.5)) * 60_000;
};

const median = (sorted: number[]): number => {
  const n = sorted.length;
  if (n === 0) return 0;
  const mid = Math.floor(n / 2);
  return n % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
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

const isRaceCompleted = (race: Race, now: Temporal.Instant): boolean => {
  try {
    const tz = race.active?.timeZone || "Europe/Oslo";
    const from = Temporal.ZonedDateTime.from(String(race.active.from))
      .withTimeZone(tz);
    const until = race.active?.until
      ? Temporal.ZonedDateTime.from(String(race.active.until)).withTimeZone(tz)
      : from;
    const effectiveEnd = Temporal.Instant.compare(
        until.toInstant(),
        from.toInstant(),
      ) > 0
      ? until.toInstant()
      : from.add({ hours: 12 }).toInstant();
    return Temporal.Instant.compare(now, effectiveEnd) > 0;
  } catch {
    return true;
  }
};

const isRaceUpcoming = (race: Race, now: Temporal.Instant): boolean => {
  try {
    const from = Temporal.ZonedDateTime.from(String(race.active.from))
      .toInstant();
    return Temporal.Instant.compare(now, from) < 0;
  } catch {
    return false;
  }
};

export interface FindLikelyDnfsOptions {
  now?: Temporal.Instant;
  minConfidence?: DnfConfidence;
  includeFlagged?: boolean;
  includeActive?: boolean;
  overdueFactor?: number;
}

/**
 * Pure detector for highly likely DNF athletes in a race.
 *
 * Uses start-gate matches, intermediate split passes, partial-lap chip reads,
 * pre-start venue reads, and peer finish times (median/max in the same distance
 * group) to separate likely DNFs from DNSs and athletes still actively racing.
 */
export const findLikelyDnfs = (
  race: Race,
  reduced: ReducedRaceState,
  opts: FindLikelyDnfsOptions = {},
): DnfCandidate[] => {
  const now = opts.now ?? Temporal.Now.instant();
  const minConf = opts.minConfidence ?? "medium";
  const includeFlagged = opts.includeFlagged ?? false;
  const includeActive = opts.includeActive ?? false;
  const overdueFactor = opts.overdueFactor ?? 1.75;

  if (isRaceUpcoming(race, now) && !includeFlagged) {
    return [];
  }

  const completed = isRaceCompleted(race, now);
  const raceDate = raceDateString(race);
  const nowNs = now.epochNanoseconds;

  // Compute finisher duration stats per distance group (and per class)
  const finishMsByGroup = new Map<string, number[]>();
  const finishMsByCat = new Map<string, number[]>();
  for (const ath of reduced.athletes) {
    const res = reduced.resultsByAthleteId.get(ath.id);
    if (!res?.usedNs || ath.status) continue;
    const ms = Number(res.usedNs) / 1_000_000;
    if (!(ms > 0)) continue;
    const g = ath.group ?? "";
    const gList = finishMsByGroup.get(g) ?? [];
    gList.push(ms);
    finishMsByGroup.set(g, gList);
    const cList = finishMsByCat.get(ath.cat ?? "") ?? [];
    cList.push(ms);
    finishMsByCat.set(ath.cat ?? "", cList);
  }
  for (const list of finishMsByGroup.values()) list.sort((a, b) => a - b);
  for (const list of finishMsByCat.values()) list.sort((a, b) => a - b);

  const overdueThresholdFor = (ath: Starter): number => {
    const groupList = finishMsByGroup.get(ath.group ?? "") ?? [];
    const catList = finishMsByCat.get(ath.cat ?? "") ?? [];
    const peer = groupList.length >= 3
      ? groupList
      : catList.length >= 2
      ? catList
      : groupList;
    if (peer.length > 0) {
      const med = median(peer);
      const max = peer[peer.length - 1];
      return Math.max(med * overdueFactor, max * 1.25);
    }
    return fallbackCourseMaxMs(ath.group);
  };

  const candidates: DnfCandidate[] = [];

  for (const ath of reduced.athletes) {
    const res = reduced.resultsByAthleteId.get(ath.id);
    const currentStatus = ath.status ?? null;

    // Skip athletes with a recorded finish (unless already explicitly flagged DNF and includeFlagged)
    if (res?.usedDurationIso && currentStatus !== "DNF") continue;

    // Skip resolved non-DNF terminal flags (DNS, DSQ, LPD, COM)
    if (currentStatus && currentStatus !== "DNF") continue;
    if (currentStatus === "DNF" && !includeFlagged) continue;

    const audit = (reduced.auditSignalsByAthleteId.get(ath.id) ?? []).filter(
      (s) => !s.voided,
    );
    const startNs = res?.startNs ?? null;
    const startSource = res?.startSource ?? "none";
    const gateMatched = startSource === "gate";

    const passedSplits = (res?.passes ?? [])
      .filter((p) => p.ns !== undefined && p.role !== "finish")
      .map((p) => p.name);

    let postStartSignals = 0;
    let preStartSignals = 0;
    for (const sig of audit) {
      const sigNs = BigInt(sig.ns);
      if (startNs !== null && sigNs <= startNs) {
        preStartSignals++;
      } else {
        postStartSignals++;
      }
    }

    const elapsedMs = !completed && startNs !== null && nowNs > startNs
      ? Number(nowNs - startNs) / 1_000_000
      : null;
    const thresholdMs = !completed ? overdueThresholdFor(ath) : null;
    const overdue = completed ||
      (elapsedMs !== null && thresholdMs !== null && elapsedMs >= thresholdMs);

    const hasCourseEvidence =
      passedSplits.length > 0 || gateMatched || postStartSignals > 0;

    // During a live race, skip athletes who haven't reached their planned start yet
    if (!completed && !hasCourseEvidence && startNs !== null && nowNs < startNs) {
      continue;
    }

    const stillActive = !completed && !overdue && hasCourseEvidence;
    if (stillActive && !includeActive) {
      continue;
    }
    // During a live race, never flag someone without course evidence who isn't overdue
    if (!completed && !overdue && !hasCourseEvidence) {
      continue;
    }

    let confidence: DnfConfidence;
    let score: number;
    const reasons: string[] = [];

    if (currentStatus === "DNF") {
      reasons.push("flagged DNF");
    }
    if (gateMatched) {
      reasons.push("start gate matched");
    }
    if (passedSplits.length > 0) {
      reasons.push(`passed ${passedSplits.join(", ")}`);
    } else if (postStartSignals > 0) {
      reasons.push(
        `${postStartSignals} post-start signal${postStartSignals === 1 ? "" : "s"} (incomplete laps)`,
      );
    }
    if (preStartSignals > 0 && !hasCourseEvidence) {
      reasons.push(
        `seen at venue before start (${preStartSignals} pre-start read${preStartSignals === 1 ? "" : "s"})`,
      );
    }

    if (hasCourseEvidence && overdue) {
      confidence = "high";
      score = passedSplits.length > 0 && gateMatched
        ? 100
        : passedSplits.length > 0
        ? 95
        : gateMatched
        ? 90
        : 85;
      reasons.push(
        completed
          ? "no finish (race completed)"
          : `no finish (overdue ${Math.round((elapsedMs ?? 0) / 60_000)}m > ${Math.round((thresholdMs ?? 0) / 60_000)}m)`,
      );
    } else if (stillActive) {
      confidence = "medium";
      score = 60;
      reasons.push(
        `still on course (${Math.round((elapsedMs ?? 0) / 60_000)}m elapsed, threshold ${Math.round((thresholdMs ?? 0) / 60_000)}m)`,
      );
    } else if (preStartSignals > 0) {
      confidence = "medium";
      score = 55;
      reasons.push(
        completed ? "no start gate or finish" : "overdue, no start gate or finish",
      );
    } else {
      confidence = "low";
      score = currentStatus === "DNF" ? 50 : 20;
      reasons.push("no start gate or chip reads (likely DNS)");
    }

    if (CONFIDENCE_RANK[confidence] < CONFIDENCE_RANK[minConf]) {
      continue;
    }

    candidates.push({
      raceId: race.id,
      raceName: race.name,
      raceDate,
      athleteId: ath.id,
      bib: ath.bib,
      name: `${ath.gn ?? ""} ${ath.fn ?? ""}`.trim(),
      cat: ath.cat ?? "",
      group: ath.group ?? "",
      club: ath.club ?? "",
      currentStatus,
      confidence,
      score,
      stillActive,
      startSource,
      splits: passedSplits,
      postStartSignals,
      preStartSignals,
      elapsedMinutes: elapsedMs !== null ? Math.round(elapsedMs / 60_000) : null,
      overdueThresholdMinutes: thresholdMs !== null
        ? Math.round(thresholdMs / 60_000)
        : null,
      reasons,
    });
  }

  candidates.sort((a, b) =>
    CONFIDENCE_RANK[b.confidence] - CONFIDENCE_RANK[a.confidence] ||
    b.score - a.score ||
    (a.bib ?? Number.MAX_SAFE_INTEGER) - (b.bib ?? Number.MAX_SAFE_INTEGER) ||
    a.name.localeCompare(b.name)
  );

  return candidates;
};

const bigintReviver = (_key: string, value: unknown): unknown => {
  if (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === 1 &&
    "__bigint" in value &&
    typeof (value as { __bigint: unknown }).__bigint === "string"
  ) {
    return BigInt((value as { __bigint: string }).__bigint);
  }
  return value;
};

export const hydrateRemoteD1Storage = async (
  d1Name: string,
  raceId?: string,
): Promise<{ storage: InMemoryStorage; races: Race[] }> => {
  const storage = new InMemoryStorage();
  const raceSql = raceId
    ? `SELECT data FROM races WHERE id = ${sqlString(raceId)};`
    : "SELECT data FROM races ORDER BY id DESC;";
  const raceRows = queryRemoteD1<{ data: string }>(d1Name, raceSql);
  const races: Race[] = [];
  for (const r of raceRows) {
    const parsed = JSON.parse(r.data, bigintReviver) as Race;
    await storage.saveRace(parsed);
    const stored = await storage.getRace(parsed.id);
    if (stored) races.push(stored);
  }

  for (const race of races) {
    const rid = sqlString(race.id);
    const athRows = queryRemoteD1<{ data: string }>(
      d1Name,
      `SELECT data FROM race_athletes WHERE race_id = ${rid};`,
    );
    for (const r of athRows) {
      await storage.saveRaceAthlete(
        race.id,
        JSON.parse(r.data, bigintReviver) as Starter,
      );
    }

    const tagRows = queryRemoteD1<{
      race_id: string;
      tag: string;
      timer: string;
      seq: string;
      ns: string;
      id: string | null;
      code: number | null;
      elapsed_ns: string | null;
    }>(
      d1Name,
      `SELECT race_id, tag, timer, seq, ns, id, code, elapsed_ns FROM race_tag_signals WHERE race_id = ${rid};`,
    );
    for (const r of tagRows) {
      await storage.saveRaceTagSignal({
        raceId: r.race_id,
        tag: r.tag,
        timer: r.timer,
        seq: BigInt(r.seq),
        ns: BigInt(r.ns),
        ...(r.id !== null ? { id: r.id } : {}),
        ...(r.code !== null ? { code: Number(r.code) } : {}),
        ...(r.elapsed_ns !== null && r.elapsed_ns !== undefined ? { elapsedNs: BigInt(r.elapsed_ns) } : {}),
      });
    }

    const gateRows = queryRemoteD1<{
      race_id: string;
      timer: string;
      id: string;
      prefix_0: number;
      prefix_1: number;
      ns: string;
      code: number;
      seq: string;
      matched_athlete_id: string | null;
      deviation_ns: string | null;
    }>(
      d1Name,
      `SELECT race_id, timer, id, prefix_0, prefix_1, ns, code, seq, matched_athlete_id, deviation_ns FROM race_gate_signals WHERE race_id = ${rid};`,
    );
    for (const r of gateRows) {
      await storage.saveRaceGateSignal({
        id: r.id,
        raceId: r.race_id,
        timer: r.timer,
        prefix: [Number(r.prefix_0), Number(r.prefix_1)],
        ns: BigInt(r.ns),
        code: Number(r.code),
        seq: BigInt(r.seq),
        ...(r.matched_athlete_id !== null
          ? { matchedAthleteId: r.matched_athlete_id }
          : {}),
        ...(r.deviation_ns !== null
          ? { deviationNs: BigInt(r.deviation_ns) }
          : {}),
      });
    }

    const evRows = queryRemoteD1<{ data: string }>(
      d1Name,
      `SELECT data FROM race_events WHERE race_id = ${rid};`,
    );
    for (const r of evRows) {
      await storage.saveRaceEvent(race.id, parseTimeSignal(JSON.parse(r.data)));
    }
  }

  return { storage, races };
};

export const formatDnfTable = (
  candidates: DnfCandidate[],
  opts: { singleRace: boolean; env: CliEnv },
): string => {
  if (candidates.length === 0) {
    return "No likely DNF candidates found.";
  }

  const headers = opts.singleRace
    ? ["CONF", "BIB", "NAME", "CLASS", "DIST", "EVIDENCE"]
    : ["CONF", "RACE", "BIB", "NAME", "CLASS", "DIST", "EVIDENCE"];

  const rows = candidates.map((c) => {
    const conf = c.currentStatus === "DNF"
      ? `${c.confidence.toUpperCase()}*`
      : c.confidence.toUpperCase();
    const bib = c.bib !== undefined ? String(c.bib) : "-";
    const evidence = c.reasons.join("; ");
    return opts.singleRace
      ? [conf, bib, c.name, c.cat, c.group, evidence]
      : [conf, `${c.raceDate} ${c.raceName}`, bib, c.name, c.cat, c.group, evidence];
  });

  const widths = headers.map((h, col) =>
    Math.max(h.length, ...rows.map((r) => r[col].length))
  );
  // Keep evidence column uncapped, pad all preceding columns
  const formatRow = (cols: string[]) =>
    cols
      .map((val, i) => (i === cols.length - 1 ? val : val.padEnd(widths[i])))
      .join("  ");

  const lines: string[] = [
    formatRow(headers),
    widths.map((w, i) => "-".repeat(i === widths.length - 1 ? Math.min(w, 48) : w)).join("  "),
    ...rows.map(formatRow),
  ];

  // Suggest ready-to-run `nt flag` commands for unflagged high/medium DNF candidates
  const byRace = new Map<string, number[]>();
  for (const c of candidates) {
    if (c.currentStatus !== null || c.stillActive || c.confidence === "low") {
      continue;
    }
    if (c.bib === undefined) continue;
    const list = byRace.get(c.raceId) ?? [];
    list.push(c.bib);
    byRace.set(c.raceId, list);
  }
  if (byRace.size > 0) {
    const envFlag = opts.env === "production" ? " --env=production" : "";
    lines.push("");
    lines.push("Suggested commands:");
    for (const [raceId, bibs] of byRace) {
      lines.push(
        `  nt flag --race ${raceId} --bib ${bibs.join(",")} --set DNF${envFlag}`,
      );
    }
  }

  return lines.join("\n");
};

export const runFindDnfCli = async (
  config: FindDnfCliConfig,
  deps?: {
    storage?: StorageBackend;
    now?: Temporal.Instant;
    log?: (s: string) => void;
    loadRemote?: (
      d1Name: string,
      raceId?: string,
    ) => Promise<{ storage: StorageBackend; races: Race[] }>;
  },
): Promise<{ exitCode: number; candidates: DnfCandidate[] }> => {
  const log = deps?.log ?? ((s: string) => console.log(s));
  if (config.help) {
    log(formatFindDnfHelp());
    return { exitCode: 0, candidates: [] };
  }

  let storage: StorageBackend;
  let ownsSqlite = false;
  let races: Race[];

  if (deps?.storage) {
    storage = deps.storage;
    if (config.raceId) {
      const r = await storage.getRace(config.raceId);
      if (!r) throw new Error(`Race "${config.raceId}" not found`);
      races = [r];
    } else {
      races = await storage.listRaces({ reverse: true, limit: 200 });
    }
  } else if (config.env === "production") {
    const loader = deps?.loadRemote ?? hydrateRemoteD1Storage;
    const loaded = await loader(config.d1, config.raceId);
    storage = loaded.storage;
    races = loaded.races;
    if (config.raceId && races.length === 0) {
      throw new Error(
        `Race "${config.raceId}" not found in production D1 (${config.d1})`,
      );
    }
  } else {
    const sqlite = new SqliteStorage(resolve(config.sqlitePath));
    storage = sqlite;
    ownsSqlite = true;
    if (config.raceId) {
      const r = await storage.getRace(config.raceId);
      if (!r) {
        sqlite.close();
        throw new Error(
          `Race "${config.raceId}" not found in local SQLite (${config.sqlitePath})`,
        );
      }
      races = [r];
    } else {
      races = await storage.listRaces({ reverse: true, limit: 200 });
    }
  }

  try {
    const allCandidates: DnfCandidate[] = [];
    for (const race of races) {
      const reduced = await reduceRaceStateFromStorage(race, storage, {
        includeGates: true,
      });
      const found = findLikelyDnfs(race, reduced, {
        now: deps?.now,
        minConfidence: config.minConfidence,
        includeFlagged: config.includeFlagged,
        includeActive: config.includeActive,
        overdueFactor: config.overdueFactor,
      });
      allCandidates.push(...found);
    }

    allCandidates.sort((a, b) =>
      CONFIDENCE_RANK[b.confidence] - CONFIDENCE_RANK[a.confidence] ||
      b.score - a.score ||
      b.raceDate.localeCompare(a.raceDate) ||
      (a.bib ?? Number.MAX_SAFE_INTEGER) - (b.bib ?? Number.MAX_SAFE_INTEGER) ||
      a.name.localeCompare(b.name)
    );

    if (config.json) {
      for (const c of allCandidates) {
        log(JSON.stringify(c));
      }
    } else {
      log(
        formatDnfTable(allCandidates, {
          singleRace: Boolean(config.raceId),
          env: config.env,
        }),
      );
    }

    return { exitCode: 0, candidates: allCandidates };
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
    const cfg = parseFindDnfArgs(process.argv.slice(2));
    const { exitCode } = await runFindDnfCli(cfg);
    process.exit(exitCode);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
