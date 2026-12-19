import type { Race, Starter } from "t0/server/types.ts";

const TERMINAL_FLAGS = new Set(["DNS", "DNF", "DSQ", "LPD", "FIN", "COM"]);

export interface ActiveCheckRow extends Starter {
  used?: Temporal.Duration | string | null;
  resultStatus?: string | null;
  passes?: { elapsed?: string | null }[];
}

const parseGroupKm = (groupName?: string): number | null => {
  if (!groupName) return null;
  const m = groupName.match(/(\d+(?:[.,]\d+)?)\s*km/i);
  if (!m) return null;
  const n = Number(m[1].replace(",", "."));
  return Number.isFinite(n) && n > 0 ? n : null;
};

/** Reasonable max elapsed time before an unflagged non-finisher is treated as timed out / DNS. */
const maxCourseDurationMs = (groupName?: string): number => {
  const km = parseGroupKm(groupName);
  if (km === null) return 90 * 60_000; // 90 min fallback
  // e.g. 1 km -> 35 min, 5 km -> 65 min, 10 km -> 110 min
  return Math.max(35, Math.round(25 + km * 8.5)) * 60_000;
};

interface CachedRaceWindow {
  tz: string;
  fromMs: number;
  untilMs: number;
  fromDate: Temporal.PlainDate;
  startCache: Map<string, number | null>;
}

const raceWindowCache = new Map<string, CachedRaceWindow | null>();

const getRaceWindow = (race: Partial<Race>): CachedRaceWindow | null => {
  if (!race.active?.from) return null;
  const key = `${race.id ?? ""}|${String(race.active.from)}|${String(race.active.until ?? "")}|${race.active.timeZone ?? ""}`;
  if (raceWindowCache.has(key)) return raceWindowCache.get(key) ?? null;
  try {
    const tz = race.active.timeZone || "Europe/Oslo";
    const fromZdt = Temporal.ZonedDateTime.from(String(race.active.from))
      .withTimeZone(tz);
    const untilZdt = race.active.until
      ? Temporal.ZonedDateTime.from(String(race.active.until)).withTimeZone(tz)
      : fromZdt.add({ hours: 12 });
    const entry: CachedRaceWindow = {
      tz,
      fromMs: fromZdt.toInstant().epochMilliseconds,
      untilMs: untilZdt.toInstant().epochMilliseconds,
      fromDate: fromZdt.toPlainDate(),
      startCache: new Map(),
    };
    raceWindowCache.set(key, entry);
    return entry;
  } catch {
    raceWindowCache.set(key, null);
    return null;
  }
};

const plannedStartEpochMs = (
  win: CachedRaceWindow,
  startplanned?: string,
): number | null => {
  const trimmed = startplanned?.trim();
  if (!trimmed) return null;
  if (win.startCache.has(trimmed)) return win.startCache.get(trimmed) ?? null;
  let ms: number | null = null;
  try {
    if (trimmed.includes("T")) {
      ms = Temporal.ZonedDateTime.from(trimmed).toInstant().epochMilliseconds;
    } else {
      const plainTime = Temporal.PlainTime.from(trimmed);
      ms = win.fromDate.toZonedDateTime({ timeZone: win.tz, plainTime })
        .toInstant().epochMilliseconds;
    }
  } catch {
    ms = null;
  }
  win.startCache.set(trimmed, ms);
  return ms;
};

/**
 * Returns true when a class or distance currently has skiers out on the course:
 * - Today's race window is open
 * - At least one unflagged skier has started (by planned start or split pass)
 * - Not all unflagged skiers have finished
 * - At least one unfinished unflagged skier is still within a reasonable max course time
 */
export const isSectionActiveNow = (
  rows: ActiveCheckRow[],
  race: Partial<Race>,
  nowMs: number = Date.now(),
): boolean => {
  if (rows.length === 0) return false;
  const win = getRaceWindow(race);
  if (!win) return false;
  if (nowMs < win.fromMs || nowMs > win.untilMs) return false;

  let anyStarted = false;
  let anyActiveOnCourse = false;

  for (const row of rows) {
    const flag = row.status ?? row.resultStatus ?? "";
    if (TERMINAL_FLAGS.has(flag)) continue;

    const isFinished = Boolean(row.used) || row.resultStatus === "FIN";
    if (isFinished) {
      anyStarted = true;
      continue;
    }

    const hasAnyPass = (row.passes ?? []).some((p) => Boolean(p.elapsed));
    const startMs = plannedStartEpochMs(win, row.startplanned);
    const startedByClock = startMs !== null && nowMs >= startMs;

    if (!startedByClock && !hasAnyPass) {
      // Scheduled later in this same class/distance — still counts as unfinished once wave starts
      continue;
    }

    const maxMs = maxCourseDurationMs(row.group);
    const elapsedSinceStartMs = startMs !== null ? nowMs - startMs : 0;

    if (elapsedSinceStartMs <= maxMs) {
      anyStarted = true;
      anyActiveOnCourse = true;
    }
  }

  return anyStarted && anyActiveOnCourse;
};

/** A row has a finish result (time in goal). */
export const hasFinishResult = (row: ActiveCheckRow): boolean => {
  const status = row.status ?? row.resultStatus;
  // Status distinguishes a real finish from a selected intermediate's elapsed time.
  if (status) return status === "FIN" || status === "COM";
  return Boolean(row.used);
};

/**
 * True when the athlete has started: not DNS, and either has a result/split pass,
 * carries a terminal flag (DNF/DSQ/LPD/FIN/COM), or the planned start has passed.
 */
export const isAthleteStarted = (
  row: ActiveCheckRow,
  race: Partial<Race>,
  nowMs: number = Date.now(),
): boolean => {
  const flag = row.status ?? row.resultStatus ?? "";
  if (flag === "DNS") return false;
  if (hasFinishResult(row) || row.resultStatus === "FIN") return true;
  if ((row.passes ?? []).some((p) => Boolean(p.elapsed))) return true;
  if (TERMINAL_FLAGS.has(flag)) return true;
  const win = getRaceWindow(race);
  if (!win) return false;
  const startMs = plannedStartEpochMs(win, row.startplanned);
  return startMs !== null && nowMs >= startMs;
};

/** `finished` = athletes with a result in goal, `started` = athletes that have started (>= finished). */
export const sectionProgress = (
  rows: readonly ActiveCheckRow[],
  race: Partial<Race>,
  nowMs: number = Date.now(),
): { finished: number; started: number } => {
  let finished = 0;
  let started = 0;
  for (const row of rows) {
    const fin = hasFinishResult(row);
    if (fin) finished++;
    if (fin || isAthleteStarted(row, race, nowMs)) started++;
  }
  return { finished, started };
};
