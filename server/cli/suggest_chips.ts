#!/usr/bin/env node
import "../helpers/temporal_polyfill.ts";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { genId } from "../helpers/id.ts";
import { SqliteStorage } from "../storage/sqlite.ts";
import type { StorageBackend } from "../storage/types.ts";
import { computePlannedStartNs, recomputeRaceResults } from "../timing/engine.ts";
import { reduceRaceState } from "../timing/reduce_race.ts";
import type { TimeSignalTag } from "../timing/signal_event.ts";
import type { Race, Starter } from "../types.ts";
import { hydrateRemoteD1Storage } from "./find_dnf.ts";
import {
  applyEnvSelection,
  type CliEnv,
  DEFAULT_D1,
  DEFAULT_SQLITE,
  matchEnvArg,
} from "./remote_cf.ts";

export type ChipConfidence = "high" | "medium" | "low";

const CONFIDENCE_RANK: Record<ChipConfidence, number> = {
  high: 3,
  medium: 2,
  low: 1,
};

export interface SuggestChipsConfig {
  raceId?: string;
  env: CliEnv;
  d1: string;
  sqlitePath: string;
  /** Max |start read - (planned start + typical offset)| in seconds. */
  windowSec: number;
  minConfidence: ChipConfidence;
  /** Only display/apply these bibs; collision checks still use the whole race. */
  bibs: number[];
  apply: boolean;
  json: boolean;
  help: boolean;
}

export interface ChipSuggestion {
  raceId: string;
  athleteId: string;
  bib?: number;
  name: string;
  cat: string;
  plannedStart: string;
  registeredTags: string[];
  tag: string;
  /** First start-station read nearest the planned start (ISO, UTC). */
  startRead: string;
  /** startRead - plannedStart, seconds. */
  deltaSec: number;
  /** |deltaSec - typicalOffsetSec|: lower is better. */
  score: number;
  reads: number;
  stations: number;
  finishRead: string | null;
  /** finishRead - plannedStart, "mm:ss.s", when the tag also has a finish read. */
  elapsed: string | null;
  confidence: ChipConfidence;
  /** Runner-up athlete for the same tag (when close), for manual review. */
  alternative: string | null;
  nearbyAthletes: { athleteId: string; bib: number | null; name: string; deltaSec: number; score: number; existingReads: number; eligibleForSuggestion: boolean; closeScore: boolean }[];
  reasons: string[];
}

export interface SuggestChipsResult {
  typicalOffsetSec: number;
  calibratedFrom: number;
  athletesWithoutReads: number;
  unattributedTags: number;
  suggestions: ChipSuggestion[];
}

export const formatSuggestChipsHelp = (): string =>
  `nt tag find-from-startgate — Suggest the likely chip for athletes with no chip reads

Matches tags that are not registered to any athlete against athletes whose
registered chip was never read, using when the tag crosses the start station
relative to the athlete's planned start (calibrated against athletes whose
registered chip WAS read), then corroborates with the rest of the tag's reads.

Usage:
  nt tag find-from-startgate <race-id> [options]

Options:
  --race, --race-id <id>          Race to inspect
  --env <env>                     local (default) | production
  --window <sec>                  Max seconds from PLANNED start for the start read (default: 3, the NSF start tolerance)
  --bib <n[,n...]>                Only show/apply these bibs; collision checks remain global
  --min-confidence <lvl>          high | medium | low (default: low for listing, high for --apply)
  --apply                         Link suggested chips (op:"tag", local SQLite only) and recompute results
  --json                          Output NDJSON (one suggestion per line)
  --d1 <name>                     D1 database name for production (default: ${DEFAULT_D1})
  --sqlite, --sqlite-path <path>  Local SQLite DB path (default: ${DEFAULT_SQLITE})
  -h, --help                      Show this help text

Confidence:
  high    Start read within ~1.5 s of the expected time, no close competitor, and a finish read
  medium  Start read within 3 seconds, but no finish read yet or only a few reads
  low     Ambiguous match or start discrepancy beyond 3 seconds; widening --window never raises confidence

Examples:
  nt tag find-from-startgate 01m9zqa0b2t4059d5ynjw670w1
  nt tag find-from-startgate 01m9zqa0b2t4059d5ynjw670w1 --bib 112
  nt tag find-from-startgate 01m9zqa0b2t4059d5ynjw670w1 --apply
`;

const parseConfidence = (raw: string): ChipConfidence => {
  const norm = raw.trim().toLowerCase();
  if (norm === "high" || norm === "medium" || norm === "low") return norm;
  throw new Error(`Invalid --min-confidence "${raw}". Expected: high | medium | low`);
};

export const parseSuggestChipsArgs = (argv: string[]): SuggestChipsConfig & {
  minConfidenceExplicit: boolean;
} => {
  let raceId: string | undefined;
  let env: CliEnv | undefined;
  let d1 = DEFAULT_D1;
  let sqlitePath = DEFAULT_SQLITE;
  let windowSec = 3;
  let minConfidence: ChipConfidence | undefined;
  const bibs: number[] = [];
  let apply = false;
  let json = false;
  let help = false;

  const value = (i: number, name: string): string => {
    const v = argv[i];
    if (!v || v.startsWith("-")) throw new Error(`Missing value for ${name}`);
    return v;
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const envMatch = matchEnvArg(argv, i);
    if (envMatch) {
      env = applyEnvSelection(env, envMatch.env);
      i += envMatch.consumed - 1;
      continue;
    }
    switch (true) {
      case a === "-h" || a === "--help":
        help = true;
        break;
      case a === "--remote":
        env = applyEnvSelection(env, "production");
        break;
      case a === "--race" || a === "--race-id":
        raceId = value(++i, a);
        break;
      case a.startsWith("--race=") || a.startsWith("--race-id="):
        raceId = a.slice(a.indexOf("=") + 1);
        break;
      case a === "--window":
      case a.startsWith("--window="): {
        const raw = a === "--window" ? value(++i, a) : a.slice("--window=".length);
        const n = Number(raw);
        if (!Number.isFinite(n) || n <= 0) {
          throw new Error(`Invalid --window "${raw}" (must be > 0 seconds)`);
        }
        windowSec = n;
        break;
      }
      case a === "--bib":
      case a.startsWith("--bib="): {
        const raw = a === "--bib" ? value(++i, a) : a.slice("--bib=".length);
        for (const part of raw.split(",")) {
          const n = Number(part.trim());
          if (!Number.isInteger(n) || n < 0) throw new Error(`Invalid --bib "${part}"`);
          bibs.push(n);
        }
        break;
      }
      case a === "--min-confidence":
        minConfidence = parseConfidence(value(++i, a));
        break;
      case a.startsWith("--min-confidence="):
        minConfidence = parseConfidence(a.slice("--min-confidence=".length));
        break;
      case a === "--apply":
        apply = true;
        break;
      case a === "--json":
        json = true;
        break;
      case a === "--d1":
        d1 = value(++i, a);
        break;
      case a.startsWith("--d1="):
        d1 = a.slice("--d1=".length);
        break;
      case a === "--sqlite" || a === "--sqlite-path":
        sqlitePath = value(++i, a);
        break;
      case a.startsWith("--sqlite=") || a.startsWith("--sqlite-path="):
        sqlitePath = a.slice(a.indexOf("=") + 1);
        break;
      case a.startsWith("-"):
        throw new Error(`Unknown option: ${a}`);
      default:
        if (raceId) throw new Error(`Unexpected positional argument: ${a}`);
        raceId = a;
    }
  }

  return {
    raceId,
    env: env ?? "local",
    d1,
    sqlitePath,
    windowSec,
    minConfidence: minConfidence ?? (apply ? "high" : "low"),
    minConfidenceExplicit: minConfidence !== undefined,
    bibs,
    apply,
    json,
    help,
  };
};

interface TagRead {
  timer: string;
  ns: bigint;
}

const ownedTags = (a: Starter): string[] =>
  [...new Set([...(a.tags ?? []), a.tag1, a.tag2].filter(Boolean).map(String))];

const nsToSec = (ns: bigint): number => Number(ns) / 1e9;

const isoOf = (ns: bigint): string =>
  new Date(Number(ns / 1_000_000n)).toISOString();

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

const fmtElapsed = (sec: number): string => {
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  return `${m}:${s.toFixed(1).padStart(4, "0")}`;
};

/**
 * Pure matcher. `reads` are all tag reads of the race grouped by tag.
 * `startTimers` are the serials/ids of stations with role `start`; when none are
 * configured the earliest read of each tag is used as its start read.
 */
export const suggestChips = (input: {
  race: Race;
  athletes: readonly Starter[];
  reads: ReadonlyMap<string, readonly TagRead[]>;
  windowSec?: number;
  bibs?: readonly number[];
}): SuggestChipsResult => {
  const { race, athletes, reads } = input;
  const windowSec = input.windowSec ?? 3;

  const startTimers = new Set<string>();
  const finishTimers = new Set<string>();
  for (const t of race.timers ?? []) {
    const ids = [String(t.id), String((t as { serial?: unknown }).serial ?? "")]
      .filter(Boolean);
    if (t.role === "start") ids.forEach((i) => startTimers.add(i));
    if (t.role === "finish") ids.forEach((i) => finishTimers.add(i));
  }

  const owned = new Set<string>();
  for (const a of athletes) ownedTags(a).forEach((t) => owned.add(t));

  const startReads = (tag: string): TagRead[] => {
    const all = reads.get(tag) ?? [];
    if (startTimers.size === 0) return all.length ? [all[0]] : [];
    return all.filter((r) => startTimers.has(r.timer));
  };

  const planned = new Map<string, bigint>();
  for (const a of athletes) {
    const p = computePlannedStartNs(race, a);
    if (p !== null) planned.set(a.id, p);
  }

  const nearest = (tag: string, plannedNs: bigint, expectedSec = 0) => {
    let best: { read: TagRead; deltaSec: number } | null = null;
    for (const r of startReads(tag)) {
      const deltaSec = nsToSec(r.ns - plannedNs);
      if (
        !best ||
        Math.abs(deltaSec - expectedSec) < Math.abs(best.deltaSec - expectedSec)
      ) best = { read: r, deltaSec };
    }
    return best;
  };

  // 1. Calibrate: how long after the planned start does a registered chip cross the start station?
  const offsets: number[] = [];
  for (const a of athletes) {
    const p = planned.get(a.id);
    if (p === undefined) continue;
    for (const tag of ownedTags(a)) {
      const n = nearest(tag, p);
      if (n && Math.abs(n.deltaSec) <= 3) offsets.push(n.deltaSec);
    }
  }
  const typicalOffsetSec = offsets.length ? median(offsets) : 0;

  // 2. Athletes whose registered chip(s) were never read; and tags nobody owns.
  const wanted = input.bibs && input.bibs.length
    ? new Set(input.bibs)
    : null;
  const needy = athletes.filter((a) => {
    if (!planned.has(a.id)) return false;
    return ownedTags(a).every((t) => (reads.get(t)?.length ?? 0) === 0);
  });
  const orphanTags = [...reads.keys()].filter((t) => !owned.has(t));

  // 3. Score every plausible pair.
  interface Pair {
    athlete: Starter;
    tag: string;
    deltaSec: number;
    score: number;
    read: TagRead;
  }
  const pairs: Pair[] = [];
  for (const a of athletes.filter(a => planned.has(a.id))) {
    const p = planned.get(a.id) as bigint;
    for (const tag of orphanTags) {
      const n = nearest(tag, p, typicalOffsetSec);
      if (!n) continue;
      const score = Math.abs(n.deltaSec - typicalOffsetSec);
      if (Math.abs(n.deltaSec) <= windowSec) {
        pairs.push({ athlete: a, tag, deltaSec: n.deltaSec, score, read: n.read });
      }
    }
  }
  pairs.sort((x, y) => x.score - y.score || x.tag.localeCompare(y.tag));

  // 4. Greedy one-to-one assignment, best score first.
  const usedTags = new Set<string>();
  const usedAthletes = new Set<string>();
  const suggestions: ChipSuggestion[] = [];
  const needyIds = new Set(needy.map(a => a.id));
  for (const p of pairs) {
    if (!needyIds.has(p.athlete.id)) continue;
    if (usedTags.has(p.tag) || usedAthletes.has(p.athlete.id)) continue;
    usedTags.add(p.tag);
    usedAthletes.add(p.athlete.id);

    const tagReads = reads.get(p.tag) ?? [];
    const stations = new Set(tagReads.map((r) => r.timer)).size;
    const finish = tagReads
      .filter((r) => finishTimers.has(r.timer))
      .sort((x, y) => (x.ns < y.ns ? -1 : 1))
      .at(-1) ?? null;
    const plannedNs = planned.get(p.athlete.id) as bigint;

    // Competitors include athletes whose registered chips already have reads.
    const rivalAthlete = pairs.find((q) =>
      q.tag === p.tag && q.athlete.id !== p.athlete.id &&
      q.score - p.score < 2
    );
    const rivalTag = pairs.find((q) =>
      q.athlete.id === p.athlete.id && q.tag !== p.tag && q.score - p.score < 2
    );

    const reasons: string[] = [
      `start read ${p.deltaSec >= 0 ? "+" : ""}${p.deltaSec.toFixed(2)}s vs planned (typical ${typicalOffsetSec.toFixed(2)}s)`,
      `${tagReads.length} reads at ${stations} stations`,
    ];
    if (finish) reasons.push("has finish read");
    if (rivalAthlete) {
      reasons.push(
        `also fits bib ${rivalAthlete.athlete.bib ?? rivalAthlete.athlete.id} (${rivalAthlete.score.toFixed(2)}s)`,
      );
    }
    if (rivalTag) reasons.push(`tag ${rivalTag.tag} also fits (${rivalTag.score.toFixed(2)}s)`);

    let confidence: ChipConfidence;
    if (rivalAthlete || rivalTag) confidence = "low";
    else if (Math.abs(p.deltaSec) <= 3 && p.score <= 1.5 && finish && tagReads.length >= 3) confidence = "high";
    else if (Math.abs(p.deltaSec) <= 3) confidence = "medium";
    else confidence = "low";

    suggestions.push({
      raceId: race.id,
      athleteId: p.athlete.id,
      ...(p.athlete.bib !== undefined ? { bib: p.athlete.bib } : {}),
      name: `${p.athlete.gn} ${p.athlete.fn}`.trim(),
      cat: p.athlete.cat,
      plannedStart: isoOf(plannedNs),
      registeredTags: ownedTags(p.athlete),
      tag: p.tag,
      startRead: isoOf(p.read.ns),
      deltaSec: Number(p.deltaSec.toFixed(3)),
      score: Number(p.score.toFixed(3)),
      reads: tagReads.length,
      stations,
      finishRead: finish ? isoOf(finish.ns) : null,
      elapsed: finish ? fmtElapsed(nsToSec(finish.ns - plannedNs)) : null,
      confidence,
      alternative: rivalAthlete
        ? `bib ${rivalAthlete.athlete.bib ?? rivalAthlete.athlete.id}`
        : rivalTag
        ? `tag ${rivalTag.tag}`
        : null,
      nearbyAthletes: pairs.filter(q => q.tag === p.tag && q.athlete.id !== p.athlete.id).map(q => ({
        athleteId: q.athlete.id, bib: q.athlete.bib ?? null, name: `${q.athlete.gn} ${q.athlete.fn}`.trim(),
        deltaSec: Number(q.deltaSec.toFixed(3)), score: Number(q.score.toFixed(3)),
        existingReads: ownedTags(q.athlete).reduce((sum, tag) => sum + (reads.get(tag)?.length ?? 0), 0),
        eligibleForSuggestion: needyIds.has(q.athlete.id), closeScore: q.score - p.score < 2,
      })),
      reasons,
    });
  }

  suggestions.sort((a, b) =>
    CONFIDENCE_RANK[b.confidence] - CONFIDENCE_RANK[a.confidence] ||
    a.score - b.score ||
    (a.bib ?? Number.MAX_SAFE_INTEGER) - (b.bib ?? Number.MAX_SAFE_INTEGER)
  );

  return {
    typicalOffsetSec: Number(typicalOffsetSec.toFixed(3)),
    calibratedFrom: offsets.length,
    athletesWithoutReads: needy.length,
    unattributedTags: orphanTags.length,
    suggestions: suggestions.filter(s => !wanted || (s.bib !== undefined && wanted.has(s.bib))),
  };
};

export const formatSuggestChipsTable = (
  result: SuggestChipsResult,
  shown: ChipSuggestion[],
): string => {
  const head =
    `Typical start-read offset ${result.typicalOffsetSec.toFixed(2)}s (from ${result.calibratedFrom} registered chips); ` +
    `${result.athletesWithoutReads} athlete(s) without chip reads, ${result.unattributedTags} unattributed tag(s).`;
  if (shown.length === 0) return `${head}\nNo chip suggestions.`;
  const rows = shown.map((s) => [
    String(s.bib ?? "-"),
    s.name.slice(0, 24),
    s.plannedStart.slice(11, 19),
    s.registeredTags.join(",") || "-",
    s.tag,
    `${s.deltaSec >= 0 ? "+" : ""}${s.deltaSec.toFixed(2)}s`,
    `${s.reads}/${s.stations}`,
    s.elapsed ?? "-",
    s.confidence,
    s.alternative ?? "",
  ]);
  const header = [
    "BIB",
    "ATHLETE",
    "PLAN(UTC)",
    "REGISTERED",
    "LIKELY TAG",
    "START Δ",
    "READS/ST",
    "ELAPSED",
    "CONF",
    "ALSO FITS",
  ];
  const widths = header.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => r[i].length))
  );
  const line = (r: string[]) =>
    r.map((c, i) => c.padEnd(widths[i])).join(" | ").trimEnd();
  return [
    head,
    line(header),
    widths.map((w) => "-".repeat(w)).join("-+-"),
    ...rows.map(line),
    ...shown.filter(s => s.nearbyAthletes.length).map(s =>
      `Bib ${s.bib ?? s.athleteId}, tag ${s.tag}: nearby = ` + s.nearbyAthletes.map(a =>
        `bib ${a.bib ?? a.athleteId} (${a.deltaSec >= 0 ? "+" : ""}${a.deltaSec.toFixed(2)}s; ${a.eligibleForSuggestion ? "eligible" : `already has ${a.existingReads} chip reads`}; ${a.closeScore ? "competing score" : "outside ALSO FITS score threshold"})`
      ).join(", ")),
    "",
    "Link with: nt tag find-from-startgate <race-id> --apply   (or add the tag in the athlete's Tag editor)",
  ].join("\n");
};

const loadReads = async (
  storage: StorageBackend,
  raceId: string,
): Promise<Map<string, TagRead[]>> => {
  const signals = await storage.listRaceTagSignals(raceId);
  const map = new Map<string, TagRead[]>();
  for (const s of signals) {
    const tag = String(s.tag);
    const list = map.get(tag) ?? [];
    list.push({ timer: String(s.timer), ns: s.ns });
    map.set(tag, list);
  }
  for (const list of map.values()) list.sort((a, b) => (a.ns < b.ns ? -1 : 1));
  return map;
};

export const runSuggestChipsCli = async (
  config: SuggestChipsConfig,
  deps?: { storage?: StorageBackend; log?: (s: string) => void },
): Promise<{ exitCode: number; result: SuggestChipsResult | null; applied: number }> => {
  const log = deps?.log ?? ((s: string) => console.log(s));
  if (config.help) {
    log(formatSuggestChipsHelp());
    return { exitCode: 0, result: null, applied: 0 };
  }
  if (!config.raceId) throw new Error("Missing race id. Usage: nt tag find-from-startgate <race-id>");
  if (config.apply && config.env === "production" && !deps?.storage) {
    throw new Error(
      "--apply writes to local SQLite only. For production, link the chip in the web UI (Tag editor) or review with --env=production without --apply.",
    );
  }

  let storage: StorageBackend;
  let sqlite: SqliteStorage | null = null;
  let race: Race | null;
  if (deps?.storage) {
    storage = deps.storage;
    race = await storage.getRace(config.raceId);
  } else if (config.env === "production") {
    const loaded = await hydrateRemoteD1Storage(config.d1, config.raceId);
    storage = loaded.storage;
    race = loaded.races[0] ?? null;
  } else {
    sqlite = new SqliteStorage(resolve(config.sqlitePath));
    storage = sqlite;
    race = await storage.getRace(config.raceId);
  }

  try {
    if (!race) throw new Error(`Race "${config.raceId}" not found`);
    const [initialStarters, events, reads] = await Promise.all([
      storage.listRaceAthletes(race.id),
      storage.listRaceEvents(race.id),
      loadReads(storage, race.id),
    ]);
    // --apply and the UI tag editor append events; the imported startlist stays
    // unchanged. Replay the same assignments/removals/voids the UI sees before
    // deciding which athletes have no reads and which tags are unclaimed.
    const { athletes } = reduceRaceState({
      race,
      initialStarters,
      events,
      includeLiveEvents: false,
    });
    const result = suggestChips({
      race,
      athletes,
      reads,
      windowSec: config.windowSec,
      bibs: config.bibs,
    });
    const shown = result.suggestions.filter((s) =>
      CONFIDENCE_RANK[s.confidence] >= CONFIDENCE_RANK[config.minConfidence]
    );

    if (config.json) {
      for (const s of shown) log(JSON.stringify(s));
    } else {
      log(formatSuggestChipsTable(result, shown));
    }

    let applied = 0;
    if (config.apply) {
      for (const s of shown) {
        const ev: TimeSignalTag = {
          v: 0,
          id: genId(),
          ns: BigInt(Date.now()) * 1_000_000n,
          src: "operator",
          by: "nt tag find-from-startgate",
          note:
            `nt tag find-from-startgate: start read ${s.deltaSec >= 0 ? "+" : ""}${s.deltaSec}s vs planned, ${s.reads} reads (${s.confidence})`,
          op: "tag",
          athleteId: s.athleteId,
          add: [s.tag],
        };
        const { inserted } = await storage.saveRaceEvent(race.id, ev);
        if (inserted) applied++;
      }
      if (applied > 0) {
        await recomputeRaceResults(race, storage);
        log(`Linked ${applied} chip(s) and recomputed results.`);
      } else {
        log("No new chip links; results unchanged.");
      }
    }
    return { exitCode: 0, result, applied };
  } finally {
    await sqlite?.close();
  }
};

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const cfg = parseSuggestChipsArgs(process.argv.slice(2));
    const { exitCode } = await runSuggestChipsCli(cfg);
    process.exit(exitCode);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
