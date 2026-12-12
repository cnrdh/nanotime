#!/usr/bin/env node
import "../helpers/temporal_polyfill.ts";
import { resolve } from "node:path";
import { ndjson } from "../helpers/json.ts";
import { SqliteStorage } from "../storage/sqlite.ts";
import { computeAthleteResult } from "../timing/engine.ts";

const NSF_API_BASE = "https://live.api.nsftiming.no";

const HELP = `Usage: nt elitetiming verify --race-id <id> --id <eliteRaceId> [options]

Compare Nanotime results against EliteTiming / NSF Timing.
Requires NSFTIMING_API_KEY in environment or .env.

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
}

const parseRuntimeMs = (e: EliteTimeEntry): number | null => {
  const raw = e.RealRuntime || e.RunTime;
  if (raw) {
    const m = raw.trim().match(/^(\d+):(\d{2}):(\d{2})(?:\.(\d+))?$/);
    if (m) {
      const h = Number(m[1]);
      const min = Number(m[2]);
      const sec = Number(m[3]);
      const fracMs = m[4] ? Number(m[4].slice(0, 3).padEnd(3, "0")) : 0;
      const total = ((h * 3600 + min * 60 + sec) * 1000) + fracMs;
      if (total > 0) return total;
    }
  }
  return typeof e.RunTimeMS === "number" && e.RunTimeMS > 0 ? e.RunTimeMS : null;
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

const main = async () => {
  const argv = process.argv.slice(2);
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
      console.log(HELP);
      process.exit(0);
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

  const apiKey = process.env.NSFTIMING_API_KEY?.trim();
  if (!apiKey) {
    throw new Error("Missing NSFTIMING_API_KEY environment variable.");
  }

  const headers = { "X-Api-Key": apiKey };
  const fetchJson = async <T>(path: string): Promise<T> => {
    const res = await fetch(`${NSF_API_BASE}${path}`, { headers });
    if (!res.ok) throw new Error(`EliteTiming HTTP ${res.status} for ${path}`);
    return (await res.json()) as T;
  };

  const [rawRace, rawAthletes, timesByLevel] = await Promise.all([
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
  const eliteByKey = new Map<
    string,
    { athleteId: string; bib: number; name: string; elapsedMs: number | null; passes: number }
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

  for (const [nsfAthId, entries] of timesByAth.entries()) {
    const ath = eliteAthById.get(nsfAthId);
    const key = ath?.TaId || nsfAthId;
    const clsId = entries[0]?.ClassID;
    const finIpos = finishIposByClass.get(clsId);
    const finEntry = entries.find((e) => e.Ipos === finIpos);
    const ms = finEntry ? parseRuntimeMs(finEntry) : null;
    eliteByKey.set(key, {
      athleteId: key,
      bib: entries[0]?.Startno ?? 0,
      name: `${ath?.FirstName ?? ""} ${ath?.LastName ?? ""}`.trim(),
      elapsedMs: ms,
      passes: entries.length,
    });
  }

  const storage = new SqliteStorage(resolve(sqlitePath));
  try {
    const race = await storage.getRace(raceId);
    if (!race) throw new Error(`Race ${raceId} not found in ${sqlitePath}`);
    const athletes = await storage.listRaceAthletes(raceId);
    const storedResults = await storage.listRaceResults(raceId);
    const resByAth = new Map(storedResults.map((r) => [r.athleteId, r]));

    const allKeys = new Set<string>([
      ...athletes.map((a) => a.id),
      ...eliteByKey.keys(),
    ]);
    const athById = new Map(athletes.map((a) => [a.id, a]));

    const rows: {
      bib: number | null;
      athleteId: string;
      name: string;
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
      const ntResult = stored ?? (ath
        ? computeAthleteResult({ race, athlete: ath, signals: [] })
        : null);

      const ntRawMs = ntResult?.usedNs !== null && ntResult?.usedNs !== undefined
        ? Number(ntResult.usedNs) / 1_000_000
        : null;
      const ntMs = truncMs(ntRawMs, resolutionMs);
      const elMs = truncMs(elite?.elapsedMs ?? null, resolutionMs);

      let outcome: (typeof rows)[number]["outcome"];
      let diffMs: number | null = null;
      if (!ath) {
        outcome = "missing_in_nanotime";
      } else if (!elite) {
        if (ntMs === null) continue;
        outcome = "missing_in_elite";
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
        bib: ath?.bib ?? (elite?.bib || null),
        athleteId: key,
        name: ath ? `${ath.gn} ${ath.fn}`.trim() : (elite?.name ?? ""),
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
      for (const r of visible) ndjson(r);
    } else {
      console.log(`EliteTiming Verification: ${race.name} (${race.id} vs #${eliteId})`);
      console.log(`Tolerance: +/-${toleranceMs} ms | Resolution: ${resolutionMs} ms`);
      console.log(
        `Summary: total=${rows.length} exact=${exact} withinTolerance=${within} mismatched=${mismatched} missingInNanotime=${missingNt} missingInElite=${missingEl}`,
      );
      if (visible.length > 0) {
        console.log("");
        console.log(
          `${"BIB".padStart(4)} | ${"NAME".padEnd(24)} | ${"NT_TIME".padEnd(12)} | ${"ELITE_TIME".padEnd(12)} | ${"DIFF_MS".padStart(8)} | ${"SPLITS".padEnd(7)} | OUTCOME`,
        );
        console.log(
          `${"-".repeat(4)}-+-${"-".repeat(24)}-+-${"-".repeat(12)}-+-${"-".repeat(12)}-+-${"-".repeat(8)}-+-${"-".repeat(7)}-+-${"-".repeat(18)}`,
        );
        for (const r of visible) {
          const diffStr = r.diffMs === null ? "-" : (r.diffMs >= 0 ? `+${r.diffMs}` : String(r.diffMs));
          console.log(
            `${String(r.bib ?? "-").padStart(4)} | ${r.name.slice(0, 24).padEnd(24)} | ${fmtMs(r.nanotimeElapsedMs).padEnd(12)} | ${fmtMs(r.eliteElapsedMs).padEnd(12)} | ${diffStr.padStart(8)} | ${`${r.ntPasses}/${r.elitePasses}`.padEnd(7)} | ${r.outcome}`,
          );
        }
      }
    }

    if (strict && (mismatched > 0 || missingNt > 0 || missingEl > 0)) {
      process.exit(1);
    }
  } finally {
    await storage.close();
  }
};

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
