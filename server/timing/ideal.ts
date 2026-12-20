import {
  formatClockMsNs,
  formatIsoDurationNs,
  formatZdtIsoNs,
  localDateTimeToEpochNs,
} from "../helpers/fast_time.ts";
import { parseEmitText } from "../ingest/emit/parse.ts";
import { timeSignalFromEmit } from "../ingest/emit/to_time_signal.ts";
import type { TimeSignal } from "../kv/time_signal.ts";
import type {
  IdealResultSummary,
  IdealRunDetail,
  RacePassRecord,
  RaceResultRecord,
  RaceRunResultRecord,
  StorageBackend,
} from "../storage/types.ts";
import type {
  EmitStation,
  Race,
  RaceRunConfig,
  Starter,
  StarterStatusFlag,
} from "../types.ts";
import {
  type TimeSignalEvent,
  compareSignalEvents,
  signalDevice,
} from "./signal_event.ts";

export interface CalendarDateParts {
  year: number;
  month: number;
  day: number;
}

export interface RaceRunWindow {
  run: number;
  label?: string;
  startNs: bigint;
  endNs: bigint;
  hasExplicitEnd: boolean;
  minElapsedSeconds: number;
  minElapsedNs: bigint;
}

export interface IdealBucketGroup<T = IdealRankedEntry> {
  bucketSeconds: number;
  label: string;
  rank: number;
  totalCount: number;
  entries: T[];
}

export interface IdealRankedEntry {
  athlete: Starter;
  result: RaceResultRecord;
  ideal: IdealResultSummary;
}

export interface IdealUnpairedRunEntry {
  athlete: Starter;
  bib?: number;
  tag: string;
  used: string;
  clock: string;
  ns: string;
  run1Used?: string;
  run1Clock?: string;
  run2Used?: string;
  run2Clock?: string;
}

export interface IdealDiagnostics {
  run1Count: number;
  run2Count: number;
  pairedCount: number;
  unpairedRun1: IdealUnpairedRunEntry[];
  unpairedRun2: IdealUnpairedRunEntry[];
  outOfWindowCount: number;
  duplicateInWindowCount: number;
}

const NS_PER_MS = 1_000_000n;
const DEFAULT_DAY_NS = 86_400_000_000_000n;
const PLAIN_TIME_RE = /^(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?$/;

const pad2 = (n: number): string => (n < 10 ? `0${n}` : `${n}`);
const pad3 = (n: number): string =>
  n < 10 ? `00${n}` : n < 100 ? `0${n}` : `${n}`;

export const normalizeTimingDeviceId = (raw: string): string => {
  const stripped = raw.startsWith("emit:") ? raw.slice(5) : raw;
  return stripped.split(":")[0].trim();
};

export const toRaceZonedDateTime = (
  val:
    | Temporal.ZonedDateTime
    | Temporal.ZonedDateTimeLike
    | string
    | undefined,
  timeZone: string,
): Temporal.ZonedDateTime => {
  if (!val) {
    throw new Error("Missing ZonedDateTime value");
  }
  if (val instanceof Temporal.ZonedDateTime) {
    return val.withTimeZone(timeZone);
  }
  if (typeof val === "string") {
    return Temporal.ZonedDateTime.from(val).withTimeZone(timeZone);
  }
  return Temporal.ZonedDateTime.from({
    ...val,
    timeZone: val.timeZone ?? timeZone,
  }).withTimeZone(timeZone);
};

export const raceCalendarDates = (race: Race): CalendarDateParts[] => {
  const timeZone = race.active?.timeZone || "Europe/Oslo";
  const fromDate = toRaceZonedDateTime(race.active.from, timeZone).toPlainDate();
  const untilDate = race.active.until
    ? toRaceZonedDateTime(race.active.until, timeZone).toPlainDate()
    : fromDate;

  if (Temporal.PlainDate.compare(untilDate, fromDate) < 0) {
    return [{
      year: fromDate.year,
      month: fromDate.month,
      day: fromDate.day,
    }];
  }

  const dates: CalendarDateParts[] = [];
  let cursor = fromDate;
  let guard = 0;
  while (Temporal.PlainDate.compare(cursor, untilDate) <= 0 && guard < 3650) {
    dates.push({
      year: cursor.year,
      month: cursor.month,
      day: cursor.day,
    });
    cursor = cursor.add({ days: 1 });
    guard += 1;
  }
  return dates;
};

interface CachedRaceWindow {
  key: string;
  timeZone: string;
  fromNs: bigint;
  untilNs: bigint;
  dates: CalendarDateParts[];
}

const raceWindowCache = new WeakMap<Race, CachedRaceWindow>();

const getRaceWindowCached = (race: Race): CachedRaceWindow => {
  const timeZone = race.active?.timeZone || "Europe/Oslo";
  const fromKey = String(race.active?.from ?? "");
  const untilKey = String(race.active?.until ?? "");
  const key = `${timeZone}\0${fromKey}\0${untilKey}`;
  const existing = raceWindowCache.get(race);
  if (existing && existing.key === key) {
    return existing;
  }
  const fromZdt = toRaceZonedDateTime(race.active.from, timeZone);
  const untilZdt = race.active.until
    ? toRaceZonedDateTime(race.active.until, timeZone)
    : fromZdt;
  const dates = raceCalendarDates(race);
  const entry: CachedRaceWindow = {
    key,
    timeZone,
    fromNs: fromZdt.epochNanoseconds,
    untilNs: untilZdt.epochNanoseconds,
    dates: dates.length > 0
      ? dates
      : [{ year: fromZdt.year, month: fromZdt.month, day: fromZdt.day }],
  };
  raceWindowCache.set(race, entry);
  return entry;
};

/**
 * Resolves either a local wall-clock `HH:MM[:SS[.frac]]` string against
 * `race.active` or an ISO date-time string in `race.active.timeZone`.
 */
export const resolveLocalClockOrIsoNs = (
  raw: string | undefined | null,
  race: Race,
  minBoundNs?: bigint,
): bigint | null => {
  const trimmed = raw?.trim();
  if (!trimmed) return null;

  try {
    const timeZone = race.active?.timeZone || "Europe/Oslo";

    if (
      trimmed.includes("[") ||
      trimmed.includes("T") ||
      /^\d{4}-\d{2}-\d{2}/.test(trimmed)
    ) {
      if (trimmed.includes("[")) {
        return Temporal.ZonedDateTime.from(trimmed)
          .withTimeZone(timeZone)
          .epochNanoseconds;
      }
      const normalized = trimmed.replace(" ", "T");
      if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(normalized)) {
        return Temporal.Instant.from(normalized).epochNanoseconds;
      }
      return Temporal.PlainDateTime.from(normalized)
        .toZonedDateTime(timeZone)
        .epochNanoseconds;
    }

    const win = getRaceWindowCached(race);
    const tm = PLAIN_TIME_RE.exec(trimmed);
    let candidates: bigint[];
    if (tm) {
      const hour = Number(tm[1]);
      const minute = Number(tm[2]);
      const second = tm[3] ? Number(tm[3]) : 0;
      const fracStr = tm[4] ? tm[4].padEnd(9, "0") : "";
      const ms = fracStr ? Number(fracStr.slice(0, 3)) : 0;
      const extraNs = fracStr ? BigInt(fracStr.slice(3)) : 0n;
      candidates = [];
      for (const { year, month, day } of win.dates) {
        const ns = localDateTimeToEpochNs(
          year,
          month,
          day,
          hour,
          minute,
          second,
          ms,
          timeZone,
          extraNs,
        );
        if (ns === null) return null;
        candidates.push(ns);
      }
    } else {
      const plainTime = Temporal.PlainTime.from(trimmed);
      candidates = win.dates.map(({ year, month, day }) =>
        Temporal.PlainDate.from({ year, month, day }).toZonedDateTime({
          timeZone,
          plainTime,
        }).epochNanoseconds
      );
    }

    if (minBoundNs !== undefined) {
      const atOrAfterMin = candidates.find((ns) =>
        ns >= minBoundNs && (win.untilNs <= win.fromNs || ns <= win.untilNs)
      );
      if (atOrAfterMin !== undefined) return atOrAfterMin;
      const anyAfterMin = candidates.find((ns) => ns >= minBoundNs);
      if (anyAfterMin !== undefined) return anyAfterMin;
    }

    if (win.untilNs > win.fromNs) {
      const inWindow = candidates.find(
        (ns) => ns >= win.fromNs && ns <= win.untilNs,
      );
      if (inWindow !== undefined) {
        return inWindow;
      }
    }

    const atOrAfterFrom = candidates.find((ns) => ns >= win.fromNs);
    if (atOrAfterFrom !== undefined) {
      return atOrAfterFrom;
    }

    return candidates[0] ?? null;
  } catch {
    return null;
  }
};

export const getIdealBucketResolutionMs = (race: Race): number => {
  const raw = race.timing?.bucketResolutionMs;
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 1) {
    return Math.floor(raw);
  }
  return 1000;
};

/**
 * Resolves configured `race.runs` into chronological nanosecond windows.
 * End precedence: `run.end` -> `run.durationMinutes` -> `nextRun.startNs - 1n` -> `race.active.until`.
 */
export const resolveRaceRunWindows = (race: Race): RaceRunWindow[] => {
  const runs = [...(race.runs ?? [])].sort((a, b) => a.run - b.run);
  if (runs.length === 0) return [];

  const defaultMinElapsed = race.timing?.minElapsedSeconds ??
    (race.competition === "ideal" ? 2 : 0);

  let raceUntilNs: bigint | null = null;
  try {
    if (race.active?.until) {
      const timeZone = race.active.timeZone || "Europe/Oslo";
      raceUntilNs = toRaceZonedDateTime(race.active.until, timeZone).epochNanoseconds;
    }
  } catch {
    raceUntilNs = null;
  }

  const parsedRuns: { cfg: RaceRunConfig; startNs: bigint }[] = [];
  for (const cfg of runs) {
    const startNs = resolveLocalClockOrIsoNs(cfg.start, race);
    if (startNs === null) continue;
    parsedRuns.push({ cfg, startNs });
  }

  return parsedRuns.map(({ cfg, startNs }, idx) => {
    const nextRun = parsedRuns[idx + 1];
    let endNs: bigint | null = null;
    let hasExplicitEnd = false;

    if (cfg.end !== undefined && cfg.end !== null && cfg.end.trim()) {
      const resolvedEnd = resolveLocalClockOrIsoNs(cfg.end, race, startNs);
      if (resolvedEnd !== null) {
        endNs = resolvedEnd;
        hasExplicitEnd = true;
      }
    }

    if (
      endNs === null &&
      typeof cfg.durationMinutes === "number" &&
      Number.isFinite(cfg.durationMinutes) &&
      cfg.durationMinutes > 0
    ) {
      endNs = startNs + BigInt(Math.round(cfg.durationMinutes * 60_000)) * NS_PER_MS;
      hasExplicitEnd = true;
    }

    if (endNs === null && nextRun) {
      endNs = nextRun.startNs - 1n;
    }

    if (endNs === null && raceUntilNs !== null && raceUntilNs >= startNs) {
      endNs = raceUntilNs;
    }

    if (endNs === null) {
      endNs = startNs + DEFAULT_DAY_NS;
    }

    const minElapsedSeconds = Math.max(
      0,
      cfg.minElapsedSeconds ?? defaultMinElapsed,
    );
    const minElapsedNs = BigInt(Math.round(minElapsedSeconds * 1000)) * NS_PER_MS;

    return {
      run: cfg.run,
      ...(cfg.label !== undefined ? { label: cfg.label } : {}),
      startNs,
      endNs,
      hasExplicitEnd,
      minElapsedSeconds,
      minElapsedNs,
    };
  });
};

export const formatIdealElapsedMs = (ms: number): string => {
  const totalMs = Math.max(0, Math.round(ms));
  const hours = Math.floor(totalMs / 3_600_000);
  const mins = Math.floor((totalMs % 3_600_000) / 60_000);
  const secs = Math.floor((totalMs % 60_000) / 1000);
  const remMs = totalMs % 1000;
  if (hours > 0) {
    return `${pad2(hours)}:${pad2(mins)}:${pad2(secs)}.${pad3(remMs)}`;
  }
  return `${pad2(mins)}:${pad2(secs)}.${pad3(remMs)}`;
};

export const formatIdealFinishPair = (
  ideal: Pick<IdealResultSummary, "run1" | "run2">,
): string => `${ideal.run1.finishClock} / ${ideal.run2.finishClock}`;

export const formatIdealRunsPair = (
  ideal: Pick<IdealResultSummary, "run1" | "run2">,
): string => `${ideal.run1.used} / ${ideal.run2.used}`;

export const isTerminalNonFinishStatus = (
  status: string | null | undefined,
): status is Exclude<StarterStatusFlag, "FIN"> => {
  switch (status) {
    case "DNS":
    case "DNF":
    case "DSQ":
    case "LPD":
      return true;
    default:
      return false;
  }
};

/**
 * Discovers finish timers for Ideal-time races directly from `race.timers`
 * (preferring `role === "finish"`, falling back to `race.timers` when none are
 * marked `"finish"`), accepting manual/camera passes and never requiring
 * `group.timers` `role === "finish"` or exact `athlete.group === group.name`.
 */
export const isIdealFinishTimer = (
  race: Race,
  timer: string | undefined | null,
): boolean => {
  const timers = race.timers ?? [];
  const raw = (timer ?? "").trim();
  const norm = raw ? normalizeTimingDeviceId(raw) : "";
  const lower = raw.toLowerCase();
  const normLower = norm.toLowerCase();

  if (
    !raw ||
    lower === "finish" ||
    lower === "manual" ||
    lower.startsWith("manual:")
  ) {
    return true;
  }

  if (timers.length === 0) {
    return true;
  }

  const explicitFinish = timers.filter((t) => t.role === "finish");
  const targetTimers = explicitFinish.length > 0 ? explicitFinish : timers;

  const allowed = new Set<string>(["finish", "manual", "mål", "goal"]);
  for (const t of targetTimers) {
    const idStr = String(t.id ?? "").trim();
    if (idStr) {
      allowed.add(idStr);
      allowed.add(idStr.toLowerCase());
      const idNorm = normalizeTimingDeviceId(idStr);
      allowed.add(idNorm);
      allowed.add(idNorm.toLowerCase());
    }
    const serial = (t as Partial<EmitStation>).serial;
    if (serial !== undefined && serial !== null) {
      const sStr = String(serial);
      allowed.add(sStr);
    }
    if (t.name && t.name.trim()) {
      allowed.add(t.name.trim());
      allowed.add(t.name.trim().toLowerCase());
    }
  }

  if (
    allowed.has(raw) ||
    allowed.has(lower) ||
    allowed.has(norm) ||
    allowed.has(normLower)
  ) {
    return true;
  }

  return false;
};

const isPassingInWindow = (ns: bigint, win: RaceRunWindow): boolean =>
  ns - win.startNs >= win.minElapsedNs && ns <= win.endNs;

const toIdealRunDetail = (
  win: RaceRunWindow,
  sig: TimeSignal,
  timeZone: string,
): IdealRunDetail => {
  const elapsedNs = sig.ns - win.startNs;
  const ms = Number(elapsedNs / NS_PER_MS);
  return {
    run: win.run,
    ms,
    used: formatIdealElapsedMs(ms),
    when: formatZdtIsoNs(sig.ns, timeZone),
    finishClock: formatClockMsNs(sig.ns, timeZone).slice(0, 8),
    ns: sig.ns.toString(),
    ...(sig.id ? { eventId: sig.id } : {}),
  };
};

export const computeIdealAthleteResult = ({
  race,
  athlete,
  signals,
  startNs,
  startSource,
  nowIso,
}: {
  race: Race;
  athlete: Starter;
  signals: readonly TimeSignal[];
  startNs: bigint | null;
  startSource: RaceResultRecord["startSource"];
  nowIso?: string;
}): RaceResultRecord => {
  const timeZone = race.active?.timeZone || "Europe/Oslo";
  const windows = resolveRaceRunWindows(race);
  const w1 = windows[0];
  const w2 = windows[1];

  const sorted = [...signals].sort((a, b) =>
    a.ns < b.ns ? -1 : a.ns > b.ns ? 1 : a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : 0
  );

  let run1Sig: TimeSignal | undefined;
  let run2Sig: TimeSignal | undefined;

  if (w1 && w2) {
    for (const sig of sorted) {
      if (!isIdealFinishTimer(race, sig.timer)) continue;
      if (!run1Sig && isPassingInWindow(sig.ns, w1)) {
        run1Sig = sig;
        continue;
      }
      if (!run2Sig && isPassingInWindow(sig.ns, w2)) {
        run2Sig = sig;
      }
    }
  }

  const runs: RaceRunResultRecord[] = [];
  if (w1) {
    const label1 = w1.label ?? "Run 1";
    const used1 = run1Sig ? run1Sig.ns - w1.startNs : null;
    runs.push({
      run: w1.run,
      label: label1,
      startNs: w1.startNs,
      finishNs: run1Sig ? run1Sig.ns : null,
      usedNs: used1,
      usedDurationIso: used1 !== null ? formatIsoDurationNs(used1) : null,
      ...(run1Sig ? { timer: run1Sig.timer, tag: run1Sig.tag } : {}),
      passes: run1Sig
        ? [{
          ...(run1Sig.id ? { id: run1Sig.id } : {}),
          name: label1,
          role: "pass",
          timer: run1Sig.timer,
          tag: run1Sig.tag,
          ns: run1Sig.ns,
          elapsedIso: formatIsoDurationNs(used1!),
        }]
        : [],
    });
  }
  if (w2) {
    const label2 = w2.label ?? "Run 2";
    const used2 = run2Sig ? run2Sig.ns - w2.startNs : null;
    runs.push({
      run: w2.run,
      label: label2,
      startNs: w2.startNs,
      finishNs: run2Sig ? run2Sig.ns : null,
      usedNs: used2,
      usedDurationIso: used2 !== null ? formatIsoDurationNs(used2) : null,
      ...(run2Sig ? { timer: run2Sig.timer, tag: run2Sig.tag } : {}),
      passes: run2Sig
        ? [{
          ...(run2Sig.id ? { id: run2Sig.id } : {}),
          name: label2,
          role: "finish",
          timer: run2Sig.timer,
          tag: run2Sig.tag,
          ns: run2Sig.ns,
          elapsedIso: formatIsoDurationNs(used2!),
        }]
        : [],
    });
  }

  const nonFinishFlag = isTerminalNonFinishStatus(athlete.status);
  const effectiveStartNs = startNs ?? w1?.startNs ?? null;
  const effectiveStartSource: RaceResultRecord["startSource"] =
    effectiveStartNs !== null
      ? startNs !== null ? startSource : "planned"
      : "none";

  let finishNs: bigint | null = null;
  let usedNs: bigint | null = null;
  let usedDurationIso: string | null = null;
  let status: RaceResultRecord["status"] = "UNKNOWN";
  let passes: RacePassRecord[] = [];
  let ideal: IdealResultSummary | undefined;

  if (nonFinishFlag) {
    status = athlete.status as RaceResultRecord["status"];
  } else if (w1 && w2 && run1Sig && run2Sig) {
    const run1ElapsedNs = run1Sig.ns - w1.startNs;
    const run2ElapsedNs = run2Sig.ns - w2.startNs;
    const diffNs = run2ElapsedNs >= run1ElapsedNs
      ? run2ElapsedNs - run1ElapsedNs
      : run1ElapsedNs - run2ElapsedNs;
    const diffMs = Number(diffNs / NS_PER_MS);
    const bucketResMs = getIdealBucketResolutionMs(race);

    ideal = {
      diffMs,
      diffFormatted: (diffMs / 1000).toFixed(3),
      bucketSeconds: Math.floor(diffMs / bucketResMs) + 1,
      rank: null,
      run1: toIdealRunDetail(w1, run1Sig, timeZone),
      run2: toIdealRunDetail(w2, run2Sig, timeZone),
    };
    finishNs = run2Sig.ns;
    usedNs = diffNs;
    usedDurationIso = formatIsoDurationNs(diffNs);
    status = "FIN";
    passes = [
      {
        ...(run1Sig.id ? { id: run1Sig.id } : {}),
        name: w1.label ?? "Run 1",
        role: "pass",
        timer: run1Sig.timer,
        tag: run1Sig.tag,
        ns: run1Sig.ns,
        elapsedIso: formatIsoDurationNs(run1ElapsedNs),
      },
      {
        ...(run2Sig.id ? { id: run2Sig.id } : {}),
        name: w2.label ?? "Run 2",
        role: "finish",
        timer: run2Sig.timer,
        tag: run2Sig.tag,
        ns: run2Sig.ns,
        elapsedIso: formatIsoDurationNs(run2ElapsedNs),
      },
    ];
  } else if (athlete.status) {
    status = athlete.status;
  } else if (run1Sig || run2Sig || (athlete.start !== undefined && athlete.start !== null)) {
    status = "STARTED";
  }

  const record: RaceResultRecord = {
    raceId: race.id,
    athleteId: athlete.id,
    startNs: effectiveStartNs,
    startSource: effectiveStartSource,
    finishNs,
    usedNs,
    usedDurationIso,
    status,
    passes,
    runs,
    ...(ideal ? { ideal } : {}),
    updatedAt: nowIso ?? Temporal.Now.instant().toString(),
  };

  if (athlete.bib !== undefined) {
    record.bib = athlete.bib;
  }

  return record;
};

/**
 * Assigns dense sequential ranks (1, 2, 3, ...) across non-empty whole-second
 * buckets for all paired Ideal finishers. Must run AFTER Step 7b photocell pairing.
 */
export const assignIdealBucketRanks = (
  race: Race,
  resultsByAthleteId: Map<string, RaceResultRecord>,
  athletesById: ReadonlyMap<string, Starter>,
): IdealBucketGroup<IdealRankedEntry>[] => {
  if (race.competition !== "ideal") return [];

  const bucketResMs = getIdealBucketResolutionMs(race);
  const paired: {
    athlete: Starter;
    result: RaceResultRecord;
    ideal: IdealResultSummary;
    diffNs: bigint;
    diffMs: number;
    bucketSeconds: number;
  }[] = [];

  for (const [athleteId, result] of resultsByAthleteId) {
    if (!result.ideal || result.status !== "FIN") continue;
    const athlete = athletesById.get(athleteId);
    if (!athlete) continue;
    const diffMs = result.ideal.diffMs;
    const bucketSeconds = Math.floor(diffMs / bucketResMs) + 1;
    const diffNs = result.usedNs ?? BigInt(Math.round(diffMs)) * NS_PER_MS;
    paired.push({
      athlete,
      result,
      ideal: result.ideal,
      diffNs,
      diffMs,
      bucketSeconds,
    });
  }

  paired.sort((a, b) => {
    if (a.diffNs < b.diffNs) return -1;
    if (a.diffNs > b.diffNs) return 1;
    if (a.diffMs !== b.diffMs) return a.diffMs - b.diffMs;
    const bibDiff = (a.athlete.bib ?? 999_999) - (b.athlete.bib ?? 999_999);
    if (bibDiff !== 0) return bibDiff;
    return a.athlete.id.localeCompare(b.athlete.id);
  });

  const groups: IdealBucketGroup<IdealRankedEntry>[] = [];
  let currentGroup: IdealBucketGroup<IdealRankedEntry> | null = null;
  let currentRank = 0;

  for (const item of paired) {
    if (!currentGroup || currentGroup.bucketSeconds !== item.bucketSeconds) {
      currentRank += 1;
      currentGroup = {
        bucketSeconds: item.bucketSeconds,
        label: `<${item.bucketSeconds} s`,
        rank: currentRank,
        totalCount: 0,
        entries: [],
      };
      groups.push(currentGroup);
    }

    const updatedIdeal: IdealResultSummary = {
      ...item.ideal,
      bucketSeconds: item.bucketSeconds,
      rank: currentRank,
    };
    item.result.ideal = updatedIdeal;
    currentGroup.entries.push({
      athlete: item.athlete,
      result: item.result,
      ideal: updatedIdeal,
    });
    currentGroup.totalCount = currentGroup.entries.length;
  }

  return groups;
};

interface NormalizedDiagnosticPass {
  ns: bigint;
  seq: bigint;
  id: string;
  timer: string;
  tag?: string;
  athleteId?: string;
  bib?: number;
}

const isSignalEventItem = (
  item: TimeSignalEvent | TimeSignal,
): item is TimeSignalEvent => "op" in item;

/**
 * Computes operator diagnostics from unredacted signals/events (`Run 1`, `Run 2`,
 * paired finishers, unpaired Round 1 / Round 2 skiers, out-of-window passings,
 * and duplicate in-window passings).
 */
export const computeIdealDiagnostics = (
  race: Race,
  signalsOrEvents: readonly (TimeSignalEvent | TimeSignal)[],
  athletes: readonly Starter[],
): IdealDiagnostics => {
  const timeZone = race.active?.timeZone || "Europe/Oslo";
  const windows = resolveRaceRunWindows(race);
  const w1 = windows[0];
  const w2 = windows[1];

  const athletesById = new Map<string, Starter>();
  const athletesByBib = new Map<number, Starter>();
  const tagToAthletes = new Map<string, Starter[]>();

  const linkTag = (athlete: Starter, tag: string) => {
    const key = tag.trim();
    if (!key) return;
    const list = tagToAthletes.get(key) ?? [];
    if (!list.some((x) => x.id === athlete.id)) {
      list.push(athlete);
      tagToAthletes.set(key, list);
    }
  };

  const unlinkTag = (athlete: Starter, tag: string) => {
    const key = tag.trim();
    const list = tagToAthletes.get(key);
    if (!list) return;
    const next = list.filter((x) => x.id !== athlete.id);
    if (next.length > 0) tagToAthletes.set(key, next);
    else tagToAthletes.delete(key);
  };

  for (const a of athletes) {
    const copy: Starter = { ...a, tags: [...(a.tags ?? [])] };
    athletesById.set(copy.id, copy);
    if (copy.bib !== undefined) athletesByBib.set(copy.bib, copy);
    for (const t of copy.tags ?? []) {
      linkTag(copy, String(t));
    }
  }

  const eventItems: TimeSignalEvent[] = [];
  const rawSignals: TimeSignal[] = [];
  for (const item of signalsOrEvents) {
    if (isSignalEventItem(item)) eventItems.push(item);
    else rawSignals.push(item);
  }

  const voidedTargets = new Set<string>();
  if (eventItems.length > 0) {
    const sortedEvents = [...eventItems].sort(compareSignalEvents);
    for (let i = sortedEvents.length - 1; i >= 0; i--) {
      const ev = sortedEvents[i];
      if (ev.op !== "void") continue;
      if (voidedTargets.has(ev.id)) continue;
      voidedTargets.add(ev.target);
    }
    for (const ev of sortedEvents) {
      if (voidedTargets.has(ev.id)) continue;
      switch (ev.op) {
        case "tag": {
          const ath = athletesById.get(ev.athleteId);
          if (ath) {
            for (const t of ev.add ?? []) linkTag(ath, t);
            for (const t of ev.remove ?? []) unlinkTag(ath, t);
            const tagSet = new Set(ath.tags ?? []);
            for (const t of ev.add ?? []) tagSet.add(t);
            for (const t of ev.remove ?? []) tagSet.delete(t);
            ath.tags = [...tagSet];
          }
          break;
        }
        case "flag": {
          const ath = athletesById.get(ev.athleteId);
          if (ath) {
            if (ev.status === null) delete ath.status;
            else ath.status = ev.status;
          }
          break;
        }
        default:
          break;
      }
    }
  }

  const passes: NormalizedDiagnosticPass[] = [];
  for (let i = 0; i < eventItems.length; i++) {
    const ev = eventItems[i];
    if (voidedTargets.has(ev.id)) continue;
    if (ev.op !== "pass") continue;
    const hasIdentity = Boolean(
      ev.athleteId || ev.bib !== undefined || ev.tag,
    );
    if (!hasIdentity && ev.src === "photocell") continue;
    const timer = signalDevice(ev) ?? ev.station ?? "";
    if (!isIdealFinishTimer(race, timer)) continue;
    passes.push({
      ns: ev.ns,
      seq: BigInt(ev.seq ?? i),
      id: ev.id,
      timer,
      ...(ev.tag ? { tag: ev.tag } : {}),
      ...(ev.athleteId ? { athleteId: ev.athleteId } : {}),
      ...(ev.bib !== undefined ? { bib: ev.bib } : {}),
    });
  }

  for (const sig of rawSignals) {
    if (!isIdealFinishTimer(race, sig.timer)) continue;
    passes.push({
      ns: sig.ns,
      seq: sig.seq,
      id: sig.id ?? `${sig.timer}:${sig.tag}:${sig.seq}`,
      timer: sig.timer,
      tag: sig.tag,
    });
  }

  passes.sort((a, b) =>
    a.ns < b.ns
      ? -1
      : a.ns > b.ns
      ? 1
      : a.seq < b.seq
      ? -1
      : a.seq > b.seq
      ? 1
      : a.id.localeCompare(b.id)
  );

  const run1ByAthlete = new Map<string, NormalizedDiagnosticPass>();
  const run2ByAthlete = new Map<string, NormalizedDiagnosticPass>();
  const unlinkedRun1Tags = new Set<string>();
  const unlinkedRun2Tags = new Set<string>();

  let outOfWindowCount = 0;
  let duplicateInWindowCount = 0;

  const resolveBearers = (p: NormalizedDiagnosticPass): Starter[] => {
    if (p.athleteId) {
      const a = athletesById.get(p.athleteId);
      return a ? [a] : [];
    }
    if (p.bib !== undefined) {
      const a = athletesByBib.get(p.bib);
      return a ? [a] : [];
    }
    if (p.tag) {
      return tagToAthletes.get(p.tag) ?? [];
    }
    return [];
  };

  for (const p of passes) {
    const inRun1 = w1 ? isPassingInWindow(p.ns, w1) : false;
    const inRun2 = !inRun1 && w2 ? isPassingInWindow(p.ns, w2) : false;

    if (!inRun1 && !inRun2) {
      outOfWindowCount += 1;
      continue;
    }

    const bearers = resolveBearers(p);
    if (bearers.length === 0) {
      const key = p.tag ?? p.id;
      if (inRun1) {
        if (unlinkedRun1Tags.has(key)) duplicateInWindowCount += 1;
        else unlinkedRun1Tags.add(key);
      } else if (inRun2) {
        if (unlinkedRun2Tags.has(key)) duplicateInWindowCount += 1;
        else unlinkedRun2Tags.add(key);
      }
      continue;
    }

    for (const ath of bearers) {
      if (inRun1) {
        if (run1ByAthlete.has(ath.id)) {
          duplicateInWindowCount += 1;
        } else {
          run1ByAthlete.set(ath.id, p);
        }
      } else if (inRun2) {
        if (run2ByAthlete.has(ath.id)) {
          duplicateInWindowCount += 1;
        } else {
          run2ByAthlete.set(ath.id, p);
        }
      }
    }
  }

  let run1Count = 0;
  let run2Count = 0;
  let pairedCount = 0;
  const unpairedRun1: IdealUnpairedRunEntry[] = [];
  const unpairedRun2: IdealUnpairedRunEntry[] = [];

  for (const ath of athletesById.values()) {
    const r1 = run1ByAthlete.get(ath.id);
    const r2 = run2ByAthlete.get(ath.id);
    if (r1) run1Count += 1;
    if (r2) run2Count += 1;

    if (isTerminalNonFinishStatus(ath.status)) {
      continue;
    }

    if (r1 && r2) {
      pairedCount += 1;
    } else if (r1 && w1) {
      const ms = Number((r1.ns - w1.startNs) / NS_PER_MS);
      const used = formatIdealElapsedMs(ms);
      const clock = formatClockMsNs(r1.ns, timeZone).slice(0, 8);
      unpairedRun1.push({
        athlete: ath,
        ...(ath.bib !== undefined ? { bib: ath.bib } : {}),
        tag: r1.tag ?? ath.tags?.[0] ?? ath.tag1 ?? "",
        used,
        clock,
        ns: r1.ns.toString(),
        run1Used: used,
        run1Clock: clock,
      });
    } else if (r2 && w2) {
      const ms = Number((r2.ns - w2.startNs) / NS_PER_MS);
      const used = formatIdealElapsedMs(ms);
      const clock = formatClockMsNs(r2.ns, timeZone).slice(0, 8);
      unpairedRun2.push({
        athlete: ath,
        ...(ath.bib !== undefined ? { bib: ath.bib } : {}),
        tag: r2.tag ?? ath.tags?.[0] ?? ath.tag1 ?? "",
        used,
        clock,
        ns: r2.ns.toString(),
        run2Used: used,
        run2Clock: clock,
      });
    }
  }

  unpairedRun1.sort(
    (a, b) =>
      (a.bib ?? 999_999) - (b.bib ?? 999_999) ||
      a.athlete.id.localeCompare(b.athlete.id),
  );
  unpairedRun2.sort(
    (a, b) =>
      (a.bib ?? 999_999) - (b.bib ?? 999_999) ||
      a.athlete.id.localeCompare(b.athlete.id),
  );

  return {
    run1Count,
    run2Count,
    pairedCount,
    unpairedRun1,
    unpairedRun2,
    outOfWindowCount,
    duplicateInWindowCount,
  };
};

// ---------------------------------------------------------------------------
// Public Ideal-Time Round 1 Redaction Helpers (SPEC §4.2)
// ---------------------------------------------------------------------------

export const buildTagToAthleteIdsMap = (
  athletes: readonly Starter[],
): Map<string, string[]> => {
  const map = new Map<string, string[]>();
  for (const athlete of athletes) {
    for (const rawTag of new Set(athlete.tags ?? [])) {
      const key = String(rawTag).trim();
      if (!key) continue;
      const list = map.get(key) ?? [];
      if (!list.includes(athlete.id)) {
        list.push(athlete.id);
        map.set(key, list);
      }
    }
  }
  return map;
};

const toResultsIterable = (
  reducedOrResults:
    | { resultsByAthleteId: ReadonlyMap<string, RaceResultRecord> }
    | ReadonlyMap<string, RaceResultRecord>
    | Iterable<RaceResultRecord>,
): Iterable<RaceResultRecord> => {
  if ("resultsByAthleteId" in reducedOrResults) {
    return reducedOrResults.resultsByAthleteId.values();
  }
  if (
    typeof (reducedOrResults as ReadonlyMap<string, RaceResultRecord>).get ===
      "function" &&
    typeof (reducedOrResults as ReadonlyMap<string, RaceResultRecord>).values ===
      "function"
  ) {
    return (reducedOrResults as ReadonlyMap<string, RaceResultRecord>).values();
  }
  return reducedOrResults as Iterable<RaceResultRecord>;
};

export const getPairedIdealAthleteIds = (
  race: Race,
  reducedOrResults:
    | { resultsByAthleteId: ReadonlyMap<string, RaceResultRecord> }
    | ReadonlyMap<string, RaceResultRecord>
    | Iterable<RaceResultRecord>,
): Set<string> => {
  const paired = new Set<string>();
  if (race.competition !== "ideal") return paired;

  for (const res of toResultsIterable(reducedOrResults)) {
    if (res.ideal != null && res.status === "FIN") {
      paired.add(res.athleteId);
    }
  }
  return paired;
};

export const getSelectedIdealEventIds = (
  race: Race,
  reducedState: {
    resultsByAthleteId: ReadonlyMap<string, RaceResultRecord>;
    matchedPhotocellByEventId?: ReadonlyMap<string, string>;
  },
): Set<string> => {
  const selected = new Set<string>();
  if (race.competition !== "ideal") return selected;

  const pairedIds = getPairedIdealAthleteIds(race, reducedState);
  for (const id of pairedIds) {
    const res = reducedState.resultsByAthleteId.get(id);
    if (!res?.ideal) continue;
    if (res.ideal.run1.eventId) selected.add(res.ideal.run1.eventId);
    if (res.ideal.run2.eventId) selected.add(res.ideal.run2.eventId);
    for (const p of res.passes) {
      if (p.id) selected.add(p.id);
    }
  }

  if (reducedState.matchedPhotocellByEventId) {
    for (const [pcEventId, athleteId] of reducedState.matchedPhotocellByEventId) {
      if (pairedIds.has(athleteId)) {
        selected.add(pcEventId);
      }
    }
  }

  return selected;
};

export const isEventVisibleToPublicIdeal = (
  ev: TimeSignalEvent,
  pairedIds: ReadonlySet<string>,
  tagToAthleteIds: ReadonlyMap<string, readonly string[]>,
  selectedEventIds?: ReadonlySet<string>,
  bibToAthleteId?: ReadonlyMap<number, string>,
): boolean => {
  switch (ev.op) {
    case "tag":
    case "flag":
    case "void":
      return true;
    case "pass":
    case "raw":
    case "gate":
    case "start": {
      if (selectedEventIds?.has(ev.id)) {
        return true;
      }
      const ids = new Set<string>();
      if ("athleteId" in ev && ev.athleteId) {
        ids.add(ev.athleteId);
      }
      if ("bib" in ev && ev.bib !== undefined && bibToAthleteId) {
        const byBib = bibToAthleteId.get(ev.bib);
        if (byBib) ids.add(byBib);
      }
      if ("tag" in ev && ev.tag) {
        for (const id of tagToAthleteIds.get(ev.tag) ?? []) {
          ids.add(id);
        }
      }
      if (ids.size === 0) return false;
      for (const id of ids) {
        if (!pairedIds.has(id)) return false;
      }
      if (ev.op === "pass" && selectedEventIds !== undefined) {
        return false;
      }
      return true;
    }
    default:
      return false;
  }
};

export const redactResultForPublicIdeal = (
  result: RaceResultRecord,
  pairedIds: ReadonlySet<string>,
): RaceResultRecord => {
  if (pairedIds.has(result.athleteId)) return result;
  const status: RaceResultRecord["status"] = isTerminalNonFinishStatus(result.status)
    ? result.status
    : "UNKNOWN";
  const out: RaceResultRecord = {
    ...result,
    finishNs: null,
    usedNs: null,
    usedDurationIso: null,
    status,
    passes: [],
  };
  delete out.runs;
  delete out.ideal;
  return out;
};

export const buildSelectedIdealPassKeys = (
  race: Race,
  reducedOrResults:
    | { resultsByAthleteId: ReadonlyMap<string, RaceResultRecord> }
    | ReadonlyMap<string, RaceResultRecord>
    | Iterable<RaceResultRecord>,
): Set<string> => {
  const keys = new Set<string>();
  if (race.competition !== "ideal") return keys;

  for (const res of toResultsIterable(reducedOrResults)) {
    if (!res.ideal || res.status !== "FIN") continue;
    for (const p of res.passes) {
      if (p.ns === undefined) continue;
      const timer = p.timer ? normalizeTimingDeviceId(p.timer) : "";
      const tag = p.tag ?? "";
      keys.add(`${timer}\0${p.ns}\0${tag}`);
    }
  }
  return keys;
};

export const isRawEmitLineVisibleToPublicIdeal = (
  rawLine: string,
  timeZone: string,
  pairedIds: ReadonlySet<string>,
  tagToAthleteIds: ReadonlyMap<string, readonly string[]>,
  selectedPassKeys: ReadonlySet<string>,
): boolean => {
  const trimmed = rawLine.trim();
  if (!trimmed) return false;
  try {
    const emit = parseEmitText(trimmed);
    const sig = timeSignalFromEmit(emit, timeZone);
    if (!sig || !("tag" in sig)) return false;

    const ids = tagToAthleteIds.get(sig.tag) ?? [];
    if (ids.length === 0) return false;
    for (const id of ids) {
      if (!pairedIds.has(id)) return false;
    }

    const timer = normalizeTimingDeviceId(sig.timer);
    return selectedPassKeys.has(`${timer}\0${sig.ns}\0${sig.tag}`);
  } catch {
    return false;
  }
};

export const filterRawEmitLinesForPublicIdeal = (
  rawLines: readonly string[],
  timeZone: string,
  pairedIds: ReadonlySet<string>,
  tagToAthleteIds: ReadonlyMap<string, readonly string[]>,
  selectedPassKeys: ReadonlySet<string>,
): string[] =>
  rawLines.filter((line) =>
    isRawEmitLineVisibleToPublicIdeal(
      line,
      timeZone,
      pairedIds,
      tagToAthleteIds,
      selectedPassKeys,
    )
  );

// Keep StorageBackend import type-only and unused unless referenced by callers
export type { StorageBackend };
