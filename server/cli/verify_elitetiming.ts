#!/usr/bin/env node
import "../helpers/temporal_polyfill.ts";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ndjson } from "../helpers/json.ts";
import { SqliteStorage } from "../storage/sqlite.ts";
import type { StorageBackend } from "../storage/types.ts";
import { computeAthleteResult } from "../timing/engine.ts";
import { reduceRaceStateFromStorage } from "../timing/reduce_race.ts";

import { parseEliteRuntimeNs, eliteStatus } from "../repair/elite_evidence.ts";

const NSF_API_BASE = "https://live.api.nsftiming.no";

const HELP = `Usage: nt elitetiming verify --race-id <id> --id <eliteRaceId> [options]

Compare Nanotime results against EliteTiming / NSF Timing.
Requires NSFTIMING_API_KEY in environment or .env.
Start/finish timestamps use the race timezone and retain source precision.
Sources distinguish planned starts and derived finishes. Diffs are Nanotime minus Elite.
If ET omits its used start, derive it from PassTime minus raw runtime, then fall back to planned.
ET clock resolution fields describe source precision (PassTime is often whole seconds).
Elapsed-time resolution/tolerance determines the outcome; clock diffs are unrounded.

Options:
  --race-id <id>          Nanotime race ID in storage
  --id <eliteRaceId>      EliteTiming / NSF Timing race ID (e.g. 2876)
  --sqlite <path>         SQLite DB path (default: server/t0.db)
  --tolerance-ms <ms>     Allowed timing diff in ms (default: 0)
  --resolution-ms <ms>    Truncate both times to this resolution in ms (default: 100)
  --all                   Show all rows (default shows only mismatches/missing)
  --json                  Output NDJSON (one comparison row per line)
  --strict                Exit non-zero if mismatches or missing rows exist
  -h, --help              Show this help
`;

interface EliteTimeEntry {
  ClassID: string;
  AthleteID: string;
  IntermediateID?: string;
  Ipos: number;
  Startno: number;
  RunTime?: string;
  RealRuntime?: string;
  RunTimeMS?: number;
  PassTime?: string | null;
  Level?: string;
  AthleteLevelID?: string;
}

interface EliteStartEntry {
  Status?: number;
  RaceStatus?: string | null;
  ID?: string;
  AthleteID: string;
  LevelID?: string;
  Startno?: number;
  StartTime?: string | null;
  UsedStartTime?: string | null;
}

const parseRuntimeNs = parseEliteRuntimeNs;

const parseEliteTimestamp = (value: string | null | undefined, timeZone: string): bigint | null => {
  if (!value || value.startsWith("0001-")) return null;
  try {
    return Temporal.Instant.from(value).epochNanoseconds;
  } catch {
    try {
      return Temporal.PlainDateTime.from(value).toZonedDateTime(timeZone).epochNanoseconds;
    } catch {
      return null;
    }
  }
};

const formatTimestamp = (ns: bigint | null, timeZone: string): string | null =>
  ns === null ? null : Temporal.Instant.fromEpochNanoseconds(ns)
    .toZonedDateTimeISO(timeZone).toString({ timeZoneName: "never" });

const diffTimestampMs = (nt: bigint | null, elite: bigint | null): number | null =>
  nt === null || elite === null ? null : Number(nt - elite) / 1_000_000;

const clockResolutionMs = (value: string | null | undefined): number => {
  const fraction = value?.match(/\d+:\d{2}:\d{2}(?:\.(\d+))?/)?.[1];
  return 1000 / 10 ** Math.min(fraction?.length ?? 0, 9);
};

const runtimeResolutionMs = (entry: EliteTimeEntry | undefined): number => {
  const raw = entry?.RealRuntime || entry?.RunTime;
  return raw && /^\d+:\d{2}:\d{2}(?:\.\d+)?$/.test(raw.trim())
    ? clockResolutionMs(raw)
    : 1;
};

const truncMs = (ms: number | null, res: number): number | null => {
  if (ms === null) return null;
  if (res <= 1) return Math.round(ms);
  return Math.floor(ms / res) * res;
};

const fmtMs = (ms: number | null): string => {
  if (ms === null) return "-";
  const totalSec = Math.floor(ms / 1000);
  const rem = Math.round(ms % 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const dd = (n: number) => String(n).padStart(2, "0");
  return `${dd(h)}:${dd(m)}:${dd(s)}.${String(rem).padStart(3, "0")}`;
};

export const runVerifyEliteTiming = async (
  argv: string[],
  deps: { storage?: StorageBackend; fetchFn?: typeof fetch; apiKey?: string; log?: (line: string) => void } = {},
): Promise<number> => {
  const log = deps.log ?? console.log;
  let raceId = "";
  let eliteId: number | null = null;
  let sqlitePath = "server/t0.db";
  let toleranceMs = 0;
  let resolutionMs = 100;
  let showAll = false;
  let asJson = false;
  let strict = false;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") {
      log(HELP);
      return 0;
    } else if (a === "--race-id") {
      raceId = argv[++i] ?? "";
    } else if (a === "--id") {
      eliteId = Number(argv[++i]);
    } else if (a === "--sqlite") {
      sqlitePath = argv[++i] ?? sqlitePath;
    } else if (a === "--tolerance-ms") {
      toleranceMs = Number(argv[++i]);
    } else if (a === "--resolution-ms") {
      resolutionMs = Number(argv[++i]);
    } else if (a === "--all") {
      showAll = true;
    } else if (a === "--json") {
      asJson = true;
    } else if (a === "--strict") {
      strict = true;
    } else if (/^\d+$/.test(a) && eliteId === null) {
      eliteId = Number(a);
    } else {
      throw new Error(`Unknown option: ${a}`);
    }
  }

  if (!raceId || !eliteId) {
    throw new Error(
      "Both --race-id <id> and --id <eliteRaceId> are required. Run with --help.",
    );
  }

  const apiKey = (deps.apiKey ?? process.env.NSFTIMING_API_KEY)?.trim();
  if (!apiKey) {
    throw new Error("Missing NSFTIMING_API_KEY environment variable.");
  }

  const headers = { "X-Api-Key": apiKey };
  const fetchJson = async <T>(path: string): Promise<T> => {
    const res = await (deps.fetchFn ?? fetch)(`${NSF_API_BASE}${path}`, { headers });
    if (!res.ok) throw new Error(`EliteTiming HTTP ${res.status} for ${path}`);
    return (await res.json()) as T;
  };

  const [rawRace, rawAthletes, timesByLevel, rawStarts] = await Promise.all([
    fetchJson<{
      Name: string;
      Class?: Record<string, { ID: string; Level?: Record<string, { CourseID?: string }> }>;
      Courses?: { ID: string; Intermediates?: { ID: string; Ipos: number; IsStart?: boolean; IsFinnish?: boolean; IsVisible?: boolean }[] }[] | Record<string, { ID: string; Intermediates?: { ID: string; Ipos: number; IsStart?: boolean; IsFinnish?: boolean; IsVisible?: boolean }[] }>;
    }>(`/api/livePG/GetRace/${eliteId}`),
    fetchJson<{ ID: string; TaId?: string | null; FirstName?: string; LastName?: string }[]>(
      `/api/livePG/GetAthletes/${eliteId}`,
    ),
    fetchJson<Record<string, Record<string, EliteTimeEntry[]>>>(
      `/api/livePG/GetTimes/${eliteId}`,
    ),
    fetchJson<EliteStartEntry[] | Record<string, EliteStartEntry>>(
      `/api/livePG/GetAthleteLevels/${eliteId}`,
    ),
  ]);

  const coursesArr = Array.isArray(rawRace.Courses)
    ? rawRace.Courses
    : Object.values(rawRace.Courses ?? {});
  const courseById = new Map(coursesArr.map((c) => [c.ID, c]));
  const finishIposByClass = new Map<string, number>();
  for (const cls of Object.values(rawRace.Class ?? {})) {
    const firstLevel = Object.values(cls.Level ?? {})[0];
    const course = firstLevel?.CourseID
      ? courseById.get(firstLevel.CourseID)
      : undefined;
    const vis = (course?.Intermediates ?? [])
      .filter((i) => !i.IsStart && i.IsVisible !== false)
      .sort((a, b) => a.Ipos - b.Ipos);
    const fin = vis.find((i) => i.IsFinnish) ?? vis.at(-1);
    if (fin) finishIposByClass.set(cls.ID, fin.Ipos);
  }

  const eliteAthById = new Map(rawAthletes.map((a) => [a.ID, a]));
  const startsByAth = new Map<string, EliteStartEntry[]>();
  for (const entry of Array.isArray(rawStarts) ? rawStarts : Object.values(rawStarts ?? {})) {
    const list = startsByAth.get(entry.AthleteID) ?? [];
    list.push(entry);
    startsByAth.set(entry.AthleteID, list);
  }
  const eliteByKey = new Map<
    string,
    { athleteId: string; bib: number; name: string; elapsedMs: number | null; passes: number;
      start?: EliteStartEntry; finish?: EliteTimeEntry; elapsedNs: bigint | null; status: string | null }
  >();

  const timesByAth = new Map<string, EliteTimeEntry[]>();
  for (const byIpos of Object.values(timesByLevel ?? {})) {
    for (const list of Object.values(byIpos ?? {})) {
      for (const e of list ?? []) {
        const arr = timesByAth.get(e.AthleteID) ?? [];
        arr.push(e);
        timesByAth.set(e.AthleteID, arr);
      }
    }
  }

  for (const nsfAthId of new Set([...timesByAth.keys(), ...startsByAth.keys()])) {
    const entries = timesByAth.get(nsfAthId) ?? [];
    const ath = eliteAthById.get(nsfAthId);
    const key = ath?.TaId || nsfAthId;
    const clsId = entries[0]?.ClassID;
    const finIpos = finishIposByClass.get(clsId);
    const finEntry = entries.find((e) => e.Ipos === finIpos);
    let elapsedNs = finEntry ? parseRuntimeNs(finEntry) : null;
    const starts = startsByAth.get(nsfAthId) ?? [];
    const start = starts.find((s) =>
      (s.ID !== undefined && s.ID === entries[0]?.AthleteLevelID) ||
      (s.LevelID !== undefined && s.LevelID === entries[0]?.Level)
    ) ?? starts[0];
    const status = start ? eliteStatus(start) : null;
    if (status && status !== "FIN") elapsedNs = null;
    eliteByKey.set(key, {
      status,
      athleteId: key,
      bib: start?.Startno || entries[0]?.Startno || 0,
      name: `${ath?.FirstName ?? ""} ${ath?.LastName ?? ""}`.trim(),
      elapsedMs: elapsedNs === null ? null : Number(elapsedNs / 1_000_000n),
      passes: entries.length,
      start,
      finish: finEntry,
      elapsedNs,
    });
  }

  const storage = deps.storage ?? new SqliteStorage(resolve(sqlitePath));
  try {
    const race = await storage.getRace(raceId);
    if (!race) throw new Error(`Race ${raceId} not found in ${sqlitePath}`);
    const timeZone = race.active.timeZone || "Europe/Oslo";
    const initialStarters = await storage.listRaceAthletes(raceId);
    const [reduced, storedResults] = await Promise.all([
      reduceRaceStateFromStorage(race, storage, { athletes: initialStarters, includeGates: true, includeLiveEvents: false }),
      storage.listRaceResults(raceId),
    ]);
    const athletes = reduced.athletes;
    const resByAth = new Map(storedResults.map((r) => [r.athleteId, r]));

    const allKeys = new Set<string>([
      ...athletes.map((a) => a.id),
      ...eliteByKey.keys(),
    ]);
    const athById = new Map(athletes.map((a) => [a.id, a]));

    const rows: {
      nanotimeStatus: string | null;
      eliteStatus: string | null;
      nanotimeRawElapsedNs: string | null;
      eliteRawElapsedNs: string | null;
      rawDiffNs: string | null;
      bib: number | null;
      athleteId: string;
      name: string;
      nanotimeStart: string | null;
      nanotimeStartSource: string | null;
      eliteStart: string | null;
      eliteStartSource: string | null;
      eliteStartResolutionMs: number | null;
      startDiffMs: number | null;
      nanotimeFinish: string | null;
      eliteFinish: string | null;
      eliteFinishSource: string | null;
      eliteFinishResolutionMs: number | null;
      finishDiffMs: number | null;
      nanotimeElapsedMs: number | null;
      eliteElapsedMs: number | null;
      diffMs: number | null;
      ntPasses: number;
      elitePasses: number;
      outcome: "exact" | "within_tolerance" | "mismatched" | "missing_in_nanotime" | "missing_in_elite";
    }[] = [];

    for (const key of allKeys) {
      const ath = athById.get(key);
      const elite = eliteByKey.get(key);
      const stored = resByAth.get(key);
      const hasSignals = (reduced.activeSignalCountByAthleteId.get(key) ?? 0) > 0 || reduced.touchedAthleteIds.has(key);
      const ntResult = ath && (hasSignals || !stored)
        ? reduced.resultsByAthleteId.get(key) ?? computeAthleteResult({ race, athlete: ath, signals: [] })
        : stored ?? null;

      const ntRawMs = ntResult?.usedNs !== null && ntResult?.usedNs !== undefined
        ? Number(ntResult.usedNs) / 1_000_000
        : null;
      const ntMs = truncMs(ntRawMs, resolutionMs);
      const elMs = truncMs(elite?.elapsedMs ?? null, resolutionMs);
      const ntStartNs = ntResult?.startNs ?? null;
      const ntFinishNs = ntResult?.finishNs ?? null;
      const usedStartNs = parseEliteTimestamp(elite?.start?.UsedStartTime, timeZone);
      const plannedStartNs = parseEliteTimestamp(elite?.start?.StartTime, timeZone);
      const passNs = elite?.elapsedNs !== null ? parseEliteTimestamp(elite?.finish?.PassTime, timeZone) : null;
      const elapsedNs = elite?.elapsedNs ?? null;
      const inferredStartNs = passNs !== null && elapsedNs !== null ? passNs - elapsedNs : null;
      const eliteStartNs = usedStartNs ?? inferredStartNs ?? plannedStartNs;
      const eliteStartSource = usedStartNs !== null ? "used"
        : inferredStartNs !== null ? "finish-runtime"
        : plannedStartNs !== null ? "planned" : null;
      const passResolution = clockResolutionMs(elite?.finish?.PassTime);
      const runtimeResolution = runtimeResolutionMs(elite?.finish);
      const eliteStartResolutionMs = usedStartNs !== null ? clockResolutionMs(elite?.start?.UsedStartTime)
        : inferredStartNs !== null ? Math.max(passResolution, runtimeResolution)
        : plannedStartNs !== null ? clockResolutionMs(elite?.start?.StartTime) : null;
      // PassTime is often only whole seconds. Use the precise runtime when an
      // actual start is available; never present planned + runtime as observed.
      let eliteFinishNs = passNs;
      let eliteFinishSource: string | null = passNs !== null ? "pass_time" : null;
      let eliteFinishResolutionMs = passNs !== null ? passResolution : null;
      if (usedStartNs !== null && elapsedNs !== null) {
        eliteFinishNs = usedStartNs + elapsedNs;
        eliteFinishSource = "used_start+runtime";
        eliteFinishResolutionMs = Math.max(clockResolutionMs(elite?.start?.UsedStartTime), runtimeResolution);
      } else if (passNs === null && plannedStartNs !== null && elapsedNs !== null) {
        eliteFinishNs = plannedStartNs + elapsedNs;
        eliteFinishSource = "planned_start+runtime";
        eliteFinishResolutionMs = Math.max(clockResolutionMs(elite?.start?.StartTime), runtimeResolution);
      }

      let outcome: (typeof rows)[number]["outcome"];
      let diffMs: number | null = null;
      if (!ath) {
        outcome = "missing_in_nanotime";
      } else if (!elite) {
        if (ntMs === null) continue;
        outcome = "missing_in_elite";
      } else if (elite.status && ntResult?.status !== elite.status) {
        outcome = "mismatched";
      } else if (ntMs === null && elMs === null) {
        outcome = "exact";
      } else if (ntMs !== null && elMs !== null) {
        diffMs = ntMs - elMs;
        if (diffMs === 0) outcome = "exact";
        else if (Math.abs(diffMs) <= toleranceMs) outcome = "within_tolerance";
        else outcome = "mismatched";
      } else {
        outcome = "mismatched";
      }

      rows.push({
        nanotimeStatus: ntResult?.status ?? null,
        eliteStatus: elite?.status ?? null,
        nanotimeRawElapsedNs: ntResult?.usedNs?.toString() ?? null,
        eliteRawElapsedNs: elapsedNs?.toString() ?? null,
        rawDiffNs: ntResult?.usedNs !== null && ntResult?.usedNs !== undefined && elapsedNs !== null ? (ntResult.usedNs - elapsedNs).toString() : null,
        bib: ath?.bib ?? (elite?.bib || null),
        athleteId: key,
        name: ath ? `${ath.gn} ${ath.fn}`.trim() : (elite?.name ?? ""),
        nanotimeStart: formatTimestamp(ntStartNs, timeZone),
        nanotimeStartSource: ntResult?.startSource ?? null,
        eliteStart: formatTimestamp(eliteStartNs, timeZone),
        eliteStartSource,
        eliteStartResolutionMs,
        startDiffMs: diffTimestampMs(ntStartNs, eliteStartNs),
        nanotimeFinish: formatTimestamp(ntFinishNs, timeZone),
        eliteFinish: formatTimestamp(eliteFinishNs, timeZone),
        eliteFinishSource,
        eliteFinishResolutionMs,
        finishDiffMs: diffTimestampMs(ntFinishNs, eliteFinishNs),
        nanotimeElapsedMs: ntMs,
        eliteElapsedMs: elMs,
        diffMs,
        ntPasses: ntResult?.passes.length ?? 0,
        elitePasses: elite?.passes ?? 0,
        outcome,
      });
    }

    rows.sort((a, b) => (a.bib ?? 999999) - (b.bib ?? 999999));

    const visible = showAll
      ? rows
      : rows.filter((r) => r.outcome !== "exact" && r.outcome !== "within_tolerance");

    const exact = rows.filter((r) => r.outcome === "exact").length;
    const within = rows.filter((r) => r.outcome === "within_tolerance").length;
    const mismatched = rows.filter((r) => r.outcome === "mismatched").length;
    const missingNt = rows.filter((r) => r.outcome === "missing_in_nanotime").length;
    const missingEl = rows.filter((r) => r.outcome === "missing_in_elite").length;

    if (asJson) {
      for (const r of visible) ndjson(r, log);
    } else {
      log(`EliteTiming Verification: ${race.name} (${race.id} vs #${eliteId})`);
      log(`Tolerance: +/-${toleranceMs} ms | Resolution: ${resolutionMs} ms`);
      log(`Clocks: ${timeZone} | Clock diffs: Nanotime - Elite (unrounded) | Outcome compares elapsed time`);
      log(
        `Summary: total=${rows.length} exact=${exact} withinTolerance=${within} mismatched=${mismatched} missingInNanotime=${missingNt} missingInElite=${missingEl}`,
      );
      if (visible.length > 0) {
        log("");
        log(
          `${"BIB".padStart(4)} | ${"NAME".padEnd(24)} | ${"NT_TIME".padEnd(12)} | ${"ELITE_TIME".padEnd(12)} | ${"DIFF_MS".padStart(8)} | ${"SPLITS".padEnd(7)} | OUTCOME`,
        );
        log(
          `${"-".repeat(4)}-+-${"-".repeat(24)}-+-${"-".repeat(12)}-+-${"-".repeat(12)}-+-${"-".repeat(8)}-+-${"-".repeat(7)}-+-${"-".repeat(18)}`,
        );
        for (const r of visible) {
          const diffStr = r.diffMs === null ? "-" : (r.diffMs >= 0 ? `+${r.diffMs}` : String(r.diffMs));
          log(
            `${String(r.bib ?? "-").padStart(4)} | ${r.name.slice(0, 24).padEnd(24)} | ${fmtMs(r.nanotimeElapsedMs).padEnd(12)} | ${fmtMs(r.eliteElapsedMs).padEnd(12)} | ${diffStr.padStart(8)} | ${`${r.ntPasses}/${r.elitePasses}`.padEnd(7)} | ${r.outcome}`,
          );
          const clock = (value: string | null, source: string | null, resolution: number | null = null) =>
            value === null ? "-" : `${value}${source ? ` (${source}${resolution === null ? "" : `; source resolution ${resolution} ms`})` : ""}`;
          const delta = (value: number | null) => value === null ? "-" : `${value >= 0 ? "+" : ""}${value} ms`;
          log(`     START  NT ${clock(r.nanotimeStart, r.nanotimeStartSource)} | ET ${clock(r.eliteStart, r.eliteStartSource, r.eliteStartResolutionMs)} | Δ ${delta(r.startDiffMs)}`);
          log(`     FINISH NT ${clock(r.nanotimeFinish, null)} | ET ${clock(r.eliteFinish, r.eliteFinishSource, r.eliteFinishResolutionMs)} | Δ ${delta(r.finishDiffMs)}`);
        }
      }
    }

    if (strict && (mismatched > 0 || missingNt > 0 || missingEl > 0)) {
      return 1;
    }
    return 0;
  } finally {
    if (!deps.storage) await (storage as SqliteStorage).close();
  }
};

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runVerifyEliteTiming(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
