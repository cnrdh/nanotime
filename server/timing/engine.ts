import { isStartGateTagGuessingEnabled } from "./tag_guess.ts";
import {
  formatIsoDurationNs,
  formatZdtIsoNs,
} from "../helpers/fast_time.ts";
import { emitBaseV1 } from "../ingest/emit/incidents_api.ts";
import { parseEmitText } from "../ingest/emit/parse.ts";
import {
  gateSignalFromEmit,
  tagSignalFromEmit,
  timeSignalFromEmit,
} from "../ingest/emit/to_time_signal.ts";
import type {
  EmitIncident,
  EmitPortMessage,
  EmitTagMessage,
} from "../ingest/emit/types.ts";
import type { GateSignal, TimeSignal } from "../kv/time_signal.ts";
import type {
  EmitIncidentRecord,
  RacePassRecord,
  RaceResultRecord,
  RaceRunResultRecord,
  StorageBackend,
} from "../storage/types.ts";
import type { EmitStation, Group, Race, Starter, Timer } from "../types.ts";
import {
  type CalendarDateParts,
  computeIdealAthleteResult,
  raceCalendarDates,
  resolveLocalClockOrIsoNs,
  resolveRaceRunWindows,
  toRaceZonedDateTime,
} from "./ideal.ts";
import type { LiveEventBus, LivePassEvent } from "./live_bus.ts";
import { reduceRaceStateFromStorage, timeSignalToPassEvent } from "./reduce_race.ts";
import { canonicalEmitId, fallbackNsFromRawEmit, type SignalSource } from "./signal_event.ts";

export { type CalendarDateParts, raceCalendarDates };

export const computePlannedStartNs = (
  race: Race,
  athlete: Starter,
): bigint | null => {
  const trimmed = athlete.startplanned?.trim();
  if (trimmed) {
    return resolveLocalClockOrIsoNs(trimmed, race);
  }
  if (race.startType === "mass") {
    const firstRunStart = race.runs?.[0]?.start?.trim();
    if (firstRunStart) {
      const resolved = resolveLocalClockOrIsoNs(firstRunStart, race);
      if (resolved !== null) return resolved;
    }
    if (race.active?.from) {
      try {
        const timeZone = race.active.timeZone || "Europe/Oslo";
        return toRaceZonedDateTime(race.active.from, timeZone).epochNanoseconds;
      } catch {
        return null;
      }
    }
  }
  return null;
};

export const resolveStartNs = (
  race: Race,
  athlete: Starter,
  source?: SignalSource,
): {
  /** Official elapsed-time origin; may differ from the measured start. */
  startNs: bigint | null;
  startSource: "gate" | "planned" | "none";
  /** Actual departure (or planned fallback), used to reject pre-start reads. */
  passStartNs: bigint | null;
} => {
  const plannedNs = computePlannedStartNs(race, athlete);
  if (athlete.start !== undefined && athlete.start !== null) {
    const actualNs = BigInt(athlete.start);
    // Interval-start rule 315.2.4: over three seconds late, the full delay
    // counts. Require gate provenance, keep the measured start intact, and
    // leave operator overrides and legacy starts of unknown origin unchanged.
    if (source === "gate" && race.startType !== "mass" && race.competition !== "ideal" &&
      plannedNs !== null &&
      actualNs - plannedNs > 3_000_000_000n) {
      return { startNs: plannedNs, startSource: "planned", passStartNs: actualNs };
    }
    return { startNs: actualNs, startSource: "gate", passStartNs: actualNs };
  }
  if (plannedNs !== null) {
    return { startNs: plannedNs, startSource: "planned", passStartNs: plannedNs };
  }
  return { startNs: null, startSource: "none", passStartNs: null };
};

const normalizeTimerId = (raw: string): string => {
  const strippedPrefix = raw.startsWith("emit:") ? raw.slice(5) : raw;
  return strippedPrefix.split(":")[0];
};

const extractEmitSerialFromTimer = (timer: Timer): number | null => {
  const serial = (timer as Partial<EmitStation>).serial;
  if (typeof serial === "number" && Number.isFinite(serial)) {
    return serial;
  }
  if (timer.type === "emit" || timer.via === emitBaseV1) {
    const parsed = Number(normalizeTimerId(String(timer.id)));
    if (Number.isInteger(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return null;
};

export const emitTimerSerials = (race: Race): number[] => {
  const seen = new Set<number>();
  const serials: number[] = [];
  for (const timer of race.timers ?? []) {
    const serial = extractEmitSerialFromTimer(timer);
    if (serial !== null && !seen.has(serial)) {
      seen.add(serial);
      serials.push(serial);
    }
  }
  return serials;
};

const findMatchingTimer = (race: Race, timerId: string): Timer | undefined => {
  const norm = normalizeTimerId(timerId);
  return (race.timers ?? []).find((t) => {
    const tid = String(t.id);
    const tSerial = (t as Partial<EmitStation>).serial;
    return tid === timerId ||
      normalizeTimerId(tid) === norm ||
      (tSerial !== undefined && String(tSerial) === norm);
  });
};

export const buildFinishTimerIdSet = (
  race: Race,
  group: Group | undefined,
): Set<string> => {
  const finishTimerIds = new Set<string>(["finish"]);
  for (const t of race.timers ?? []) {
    if (t.role === "finish") {
      finishTimerIds.add(String(t.id));
      finishTimerIds.add(normalizeTimerId(String(t.id)));
      const serial = (t as Partial<EmitStation>).serial;
      if (serial !== undefined && serial !== null) {
        finishTimerIds.add(String(serial));
      }
    }
  }
  for (const gt of group?.timers ?? []) {
    if (gt.role === "finish") {
      for (const rawId of gt.ids ?? []) {
        finishTimerIds.add(String(rawId));
        finishTimerIds.add(normalizeTimerId(String(rawId)));
      }
      if (gt.id && gt.id.trim()) {
        finishTimerIds.add(gt.id.trim());
        finishTimerIds.add(normalizeTimerId(gt.id.trim()));
      }
      if (gt.name && gt.name.trim()) {
        finishTimerIds.add(gt.name.trim());
      }
    }
  }
  return finishTimerIds;
};

const DISTANCE_TOKEN_RE =
  /(?:(\d+)\s*[x×]\s*)?(\d+(?:[.,]\d+)?)\s*(km|m)(?![a-zA-ZæøåÆØÅ])/gi;

const isAutomaticTagSignal = (sig: TimeSignal): boolean => {
  if (sig.tag.startsWith("manual:")) return false;
  switch (sig.src) {
    case "operator":
    case "manual":
    case "camera":
    case "photocell":
      return false;
    default:
      return true;
  }
};

/**
 * Resolve the official course distance (in km) used for finish-speed sanity checks.
 * Prefers an explicit `km` on the group's finish timer spec; otherwise parses all
 * distance tokens from the group name (e.g. `"4x5km"`, `"7.5 km og 5 km"`) and
 * returns the smallest positive distance so multi-distance group labels never
 * over-reject legitimate shorter-course finishers.
 */
export const resolveCourseFinishKm = (
  group: Group | undefined,
  athlete: Starter,
): number | null => {
  const groupTimers = group?.timers ?? [];
  let finalFinishSpecIdx = -1;
  for (let i = groupTimers.length - 1; i >= 0; i--) {
    if (groupTimers[i].role === "finish") {
      finalFinishSpecIdx = i;
      break;
    }
  }
  for (let i = groupTimers.length - 1; i >= 0; i--) {
    const t = groupTimers[i];
    if (
      t.role === "finish" &&
      typeof t.km === "number" &&
      Number.isFinite(t.km) &&
      t.km > 0
    ) {
      return t.km;
    }
  }
  const label = (group?.name ?? athlete.group ?? "").trim();
  if (!label) return null;

  let minKm: number | null = null;
  for (const match of label.matchAll(DISTANCE_TOKEN_RE)) {
    const laps = match[1] ? Number(match[1]) : 1;
    const rawVal = Number(match[2].replace(",", "."));
    const unit = match[3].toLowerCase();
    if (!Number.isFinite(laps) || laps <= 0 || !Number.isFinite(rawVal) || rawVal <= 0) {
      continue;
    }
    const km = laps * (unit === "m" ? rawVal / 1000 : rawVal);
    if (km > 0 && (minKm === null || km < minKm)) {
      minKm = km;
    }
  }
  return minKm;
};

/**
 * Minimum physically plausible elapsed time for an automatic chip/Emit finish
 * crossing on cross-country / roller-ski courses, preventing short-lap DNFs or
 * start-area finish-mat glitches from being ranked as winners:
 *   - >= 5 km: 36 km/h ceiling (100 s/km = 1:40 /km)
 *   - 1..5 km: 50 km/h ceiling (72 s/km = 1:12 /km, safe for fast roller-ski sprints)
 *   - < 1 km, unknown distance, or Ideal Time: disabled (`0n`).
 */
export const minPlausibleFinishNs = (
  race: Race,
  group: Group | undefined,
  athlete: Starter,
  runCount = 1,
): bigint => {
  if (race.competition === "ideal") return 0n;
  const km = resolveCourseFinishKm(group, athlete);
  if (km === null) return 0n;
  const effectiveKm = runCount > 1 ? km / runCount : km;
  if (effectiveKm >= 5) {
    return BigInt(Math.floor(effectiveKm * 100)) * 1_000_000_000n;
  }
  if (effectiveKm >= 1) {
    return BigInt(Math.floor(effectiveKm * 72)) * 1_000_000_000n;
  }
  return 0n;
};

const evaluateStandardRunPasses = ({
  group,
  startNs,
  passStartNs,
  afterStart,
  finishTimerIds,
  minFinishNs = 0n,
}: {
  group: Group | undefined;
  startNs: bigint | null;
  passStartNs?: bigint | null;
  afterStart: TimeSignal[];
  finishTimerIds: Set<string>;
  minFinishNs?: bigint;
}): {
  passes: RacePassRecord[];
  finishNs: bigint | null;
  matchedFinishPass?: RacePassRecord;
  firstFinishSignal?: TimeSignal;
} => {
  const finishOriginNs = passStartNs ?? startNs;
  const isPlausibleFinishSignal = (sig: TimeSignal): boolean => {
    if (finishOriginNs === null || minFinishNs <= 0n) return true;
    if (!isAutomaticTagSignal(sig)) return true;
    return sig.ns - finishOriginNs >= minFinishNs;
  };

  const finishSignals = afterStart.filter(
    (s) =>
      (finishTimerIds.has(s.timer) ||
        finishTimerIds.has(normalizeTimerId(s.timer))) &&
      isPlausibleFinishSignal(s),
  );
  const groupTimers = group?.timers ?? [];
  let finalFinishSpecIdx = -1;
  for (let i = groupTimers.length - 1; i >= 0; i--) {
    if (groupTimers[i].role === "finish") {
      finalFinishSpecIdx = i;
      break;
    }
  }

  const usedIndices = new Set<number>();
  let prevNs = startNs ?? 0n;
  let prevStationIds: Set<string> | null = null;
  const MIN_SAME_STATION_LAP_NS = 30_000_000_000n; // 30s debounce for dual-chip / parallel backup loops on same station

  const stationIdSetFor = (spec: {
    id?: string;
    name?: string;
    role?: string;
    ids?: readonly (string | number)[];
  }) => {
    const s = new Set<string>();
    for (const rawId of spec.ids ?? []) {
      s.add(String(rawId));
      s.add(normalizeTimerId(String(rawId)));
    }
    if (spec.id && spec.id.trim()) {
      const idTrimmed = spec.id.trim();
      s.add(idTrimmed);
      s.add(normalizeTimerId(idTrimmed));
    }
    if (spec.name && spec.name.trim()) {
      s.add(spec.name.trim());
    }
    if (spec.role === "finish") {
      s.add("finish");
    }
    return s;
  };

  const groupTimerIdSets = groupTimers.map((gt) => stationIdSetFor(gt));

  const passes: RacePassRecord[] = groupTimers.map((timerSpec, specIdx) => {
    const stationIds = groupTimerIdSets[specIdx];

    const laterFinishSpecs = timerSpec.role !== "finish"
      ? groupTimers.slice(specIdx + 1).filter((gt) => gt.role === "finish")
      : [];
    const sharesTimerWithLaterFinish = laterFinishSpecs.some((gt) =>
      (gt.ids ?? []).some((id) =>
        stationIds.has(String(id)) || stationIds.has(normalizeTimerId(String(id)))
      )
    );
    const upperBoundFinishSig =
      laterFinishSpecs.length > 0 && !sharesTimerWithLaterFinish
        ? finishSignals.find((s) => s.ns > prevNs)
        : undefined;

    // If this intermediate split shares a station with a later finish (multi-lap course),
    // also bound it before any unused signal on a *subsequent distinct* intermediate split
    // so a missed lap cannot greedily steal the final finish crossing.
    let upperBoundLaterSplitNs: bigint | undefined;
    if (sharesTimerWithLaterFinish) {
      for (let laterIdx = specIdx + 1; laterIdx < groupTimers.length; laterIdx++) {
        if (groupTimers[laterIdx].role === "finish") break;
        const laterIds = groupTimerIdSets[laterIdx];
        const overlapsCurrent = [...laterIds].some((id) => stationIds.has(id));
        if (overlapsCurrent) continue;
        for (let i = 0; i < afterStart.length; i++) {
          if (usedIndices.has(i)) continue;
          const sig = afterStart[i];
          const sigNorm = normalizeTimerId(sig.timer);
          const sameAsPrev = prevStationIds !== null &&
            (prevStationIds.has(sig.timer) || prevStationIds.has(sigNorm));
          const minLaterNs = sameAsPrev
            ? prevNs + MIN_SAME_STATION_LAP_NS
            : prevNs + 1n;
          if (
            sig.ns >= minLaterNs &&
            (laterIds.has(sig.timer) || laterIds.has(sigNorm))
          ) {
            if (upperBoundLaterSplitNs === undefined || sig.ns < upperBoundLaterSplitNs) {
              upperBoundLaterSplitNs = sig.ns;
            }
            break;
          }
        }
      }
    }

    let matchIdx = -1;
    for (let i = 0; i < afterStart.length; i++) {
      if (usedIndices.has(i)) continue;
      const sig = afterStart[i];
      if (upperBoundFinishSig && sig.ns >= upperBoundFinishSig.ns) {
        break;
      }
      if (upperBoundLaterSplitNs !== undefined && sig.ns >= upperBoundLaterSplitNs) {
        break;
      }
      const sigNorm = normalizeTimerId(sig.timer);
      const isSameStationAsPrev = prevStationIds !== null &&
        (prevStationIds.has(sig.timer) || prevStationIds.has(sigNorm));
      const minAllowedNs = isSameStationAsPrev
        ? prevNs + MIN_SAME_STATION_LAP_NS
        : prevNs + 1n;
      if (specIdx === finalFinishSpecIdx && !isPlausibleFinishSignal(sig)) {
        continue;
      }
      if (
        (stationIds.has(sig.timer) || stationIds.has(sigNorm)) &&
        sig.ns >= minAllowedNs
      ) {
        matchIdx = i;
        break;
      }
    }

    let passSig: TimeSignal | undefined;
    if (matchIdx >= 0) {
      usedIndices.add(matchIdx);
      passSig = afterStart[matchIdx];
      prevNs = passSig.ns;
      prevStationIds = stationIds;
    }

    const elapsedIso = startNs !== null && passSig
      ? formatIsoDurationNs(passSig.ns - startNs)
      : null;

    const rec: RacePassRecord = {
      name: timerSpec.name,
      role: timerSpec.role,
      elapsedIso,
    };
    if (timerSpec.id !== undefined) rec.id = timerSpec.id;
    if (timerSpec.rule !== undefined) rec.rule = timerSpec.rule;
    if (timerSpec.km !== undefined) rec.km = timerSpec.km;
    if (passSig) {
      rec.timer = passSig.timer;
      rec.tag = passSig.tag;
      rec.ns = passSig.ns;
    }
    return rec;
  });

  const groupHasFinishSpec = finalFinishSpecIdx >= 0;
  const finalFinishPass = finalFinishSpecIdx >= 0
    ? passes[finalFinishSpecIdx]
    : undefined;
  const matchedFinishPass = finalFinishPass?.ns !== undefined
    ? finalFinishPass
    : undefined;
  const firstFinishSignal = finishSignals[0];

  const finishNs: bigint | null = matchedFinishPass?.ns !== undefined
    ? matchedFinishPass.ns
    : groupHasFinishSpec
    ? null
    : firstFinishSignal?.ns ?? null;

  return {
    passes,
    finishNs,
    matchedFinishPass,
    firstFinishSignal,
  };
};

export const computeAthleteResult = ({
  race,
  athlete,
  signals,
  nowIso,
  startSignalSource,
  skipFinishSanity = false,
}: {
  race: Race;
  athlete: Starter;
  signals: TimeSignal[];
  nowIso?: string;
  /** Gate provenance enables the late-start rule; operator/unknown starts retain their time. */
  startSignalSource?: SignalSource;
  /** Disables course-speed finish sanity checks (used for synthetic mid-course chip probes). */
  skipFinishSanity?: boolean;
}): RaceResultRecord => {
  const sorted = [...signals].sort((a, b) =>
    a.ns < b.ns ? -1 : a.ns > b.ns ? 1 : a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : 0
  );

  const { startNs, startSource, passStartNs } = resolveStartNs(race, athlete, startSignalSource);

  if (race.competition === "ideal") {
    return computeIdealAthleteResult({
      race,
      athlete,
      signals: sorted,
      startNs,
      startSource,
      nowIso,
    });
  }

  const group = (race.groups ?? []).find((g) => g.name === athlete.group);
  const finishTimerIds = buildFinishTimerIdSet(race, group);
  const windows = (race.runs?.length ?? 0) > 0 ? resolveRaceRunWindows(race) : [];
  const minFinishNs = skipFinishSanity
    ? 0n
    : minPlausibleFinishNs(race, group, athlete, Math.max(1, windows.length));

  if (windows.length >= 2) {
    const runRecords: RaceRunResultRecord[] = [];
    for (let k = 0; k < windows.length; k++) {
      const w = windows[k];
      let runStartNs = w.startNs;
      if (k === 0) {
        if (race.startType !== "mass") {
          if (startNs !== null) runStartNs = startNs;
        } else if (athlete.start !== undefined && athlete.start !== null) {
          const gateStart = BigInt(athlete.start);
          if (gateStart < w.endNs) runStartNs = gateStart;
        }
      }

      const runPassStartNs = k === 0 && passStartNs !== null && passStartNs > runStartNs
        ? passStartNs : runStartNs;
      const windowSignals = sorted.filter((s) =>
        (w.minElapsedNs > 0n
          ? s.ns - runPassStartNs >= w.minElapsedNs
          : s.ns > runPassStartNs) &&
        s.ns <= w.endNs
      );

      const evaluated = evaluateStandardRunPasses({
        group,
        startNs: runStartNs,
        passStartNs: runPassStartNs,
        afterStart: windowSignals,
        finishTimerIds,
        minFinishNs,
      });

      const runLabel = w.label ?? `Run ${w.run}`;
      const runPasses: RacePassRecord[] = evaluated.passes.length > 0
        ? evaluated.passes
        : evaluated.firstFinishSignal
        ? [{
          ...(evaluated.firstFinishSignal.id
            ? { id: evaluated.firstFinishSignal.id }
            : {}),
          name: runLabel,
          role: "finish",
          timer: evaluated.firstFinishSignal.timer,
          tag: evaluated.firstFinishSignal.tag,
          ns: evaluated.firstFinishSignal.ns,
          elapsedIso: evaluated.firstFinishSignal.ns > runStartNs
            ? formatIsoDurationNs(evaluated.firstFinishSignal.ns - runStartNs)
            : null,
        }]
        : [];

      const runUsedNs = evaluated.finishNs !== null && evaluated.finishNs > runStartNs
        ? evaluated.finishNs - runStartNs
        : null;
      const runTimer = evaluated.matchedFinishPass?.timer ??
        evaluated.firstFinishSignal?.timer;
      const runTag = evaluated.matchedFinishPass?.tag ??
        evaluated.firstFinishSignal?.tag;

      runRecords.push({
        run: w.run,
        label: runLabel,
        startNs: runStartNs,
        finishNs: evaluated.finishNs,
        usedNs: runUsedNs,
        usedDurationIso: runUsedNs !== null
          ? formatIsoDurationNs(runUsedNs)
          : null,
        ...(runTimer !== undefined ? { timer: runTimer } : {}),
        ...(runTag !== undefined ? { tag: runTag } : {}),
        passes: runPasses,
      });
    }

    const flattenedPasses: RacePassRecord[] = [];
    for (const rr of runRecords) {
      const labelPrefix = rr.label ?? `Run ${rr.run}`;
      for (const p of rr.passes) {
        flattenedPasses.push({
          ...p,
          name: p.name === labelPrefix ? p.name : `${labelPrefix} · ${p.name}`,
        });
      }
    }

    const overallStartNs = runRecords[0].startNs;
    const overallStartSource: RaceResultRecord["startSource"] =
      overallStartNs === startNs ? startSource : "planned";
    const allFinished = runRecords.every(
      (r) => r.finishNs !== null && r.usedNs !== null,
    );
    const anyStarted = startNs !== null ||
      runRecords.some(
        (r) => r.finishNs !== null || r.passes.some((p) => p.ns !== undefined),
      );

    let finishNs: bigint | null = null;
    let usedNs: bigint | null = null;
    let usedDurationIso: string | null = null;
    let status: RaceResultRecord["status"] = "UNKNOWN";

    if (athlete.status) {
      status = athlete.status;
    } else if (allFinished) {
      finishNs = runRecords[runRecords.length - 1].finishNs;
      usedNs = runRecords.reduce((sum, r) => sum + (r.usedNs ?? 0n), 0n);
      usedDurationIso = formatIsoDurationNs(usedNs);
      status = "FIN";
    } else if (anyStarted) {
      status = "STARTED";
    }

    const isDns = status === "DNS";
    const record: RaceResultRecord = {
      raceId: race.id,
      athleteId: athlete.id,
      startNs: isDns ? null : overallStartNs,
      startSource: isDns ? "none" : overallStartSource,
      finishNs: isDns ? null : finishNs,
      usedNs: isDns ? null : usedNs,
      usedDurationIso: isDns ? null : usedDurationIso,
      status,
      passes: isDns ? [] : flattenedPasses,
      runs: isDns ? [] : runRecords,
      updatedAt: nowIso ?? Temporal.Now.instant().toString(),
    };
    if (athlete.bib !== undefined) {
      record.bib = athlete.bib;
    }
    return record;
  }

  const w1 = windows[0];
  let afterStart: TimeSignal[];
  if (w1) {
    afterStart = sorted.filter((s) => {
      if (passStartNs !== null) {
        const afterMin = w1.minElapsedNs > 0n
          ? s.ns - passStartNs >= w1.minElapsedNs
          : s.ns > passStartNs;
        if (!afterMin) return false;
      }
      if (w1.hasExplicitEnd && s.ns > w1.endNs) return false;
      return true;
    });
  } else {
    afterStart = passStartNs !== null
      ? sorted.filter((s) => s.ns > passStartNs)
      : sorted;
  }

  const evaluated = evaluateStandardRunPasses({
    group,
    startNs,
    passStartNs,
    afterStart,
    finishTimerIds,
    minFinishNs,
  });

  let finishNs = evaluated.finishNs;
  let usedNs: bigint | null = null;
  let usedDurationIso: string | null = null;
  let status: RaceResultRecord["status"] = "UNKNOWN";

  if (athlete.status) {
    status = athlete.status;
    finishNs = null;
  } else if (startNs !== null && finishNs !== null && finishNs > startNs) {
    usedNs = finishNs - startNs;
    usedDurationIso = formatIsoDurationNs(usedNs);
    status = "FIN";
  } else if (startNs !== null) {
    status = "STARTED";
  }

  const isDns = status === "DNS";
  const record: RaceResultRecord = {
    raceId: race.id,
    athleteId: athlete.id,
    startNs: isDns ? null : startNs,
    startSource: isDns ? "none" : startSource,
    finishNs: isDns ? null : finishNs,
    usedNs: isDns ? null : usedNs,
    usedDurationIso: isDns ? null : usedDurationIso,
    status,
    passes: isDns ? [] : evaluated.passes,
    updatedAt: nowIso ?? Temporal.Now.instant().toString(),
  };

  if (athlete.bib !== undefined) {
    record.bib = athlete.bib;
  }

  return record;
};

export const buildLivePassEvent = ({
  race,
  athlete,
  emit,
  signal,
  timer,
}: {
  race: Race;
  athlete: Starter;
  emit: EmitTagMessage;
  signal: TimeSignal;
  timer?: Timer;
}): LivePassEvent | null => {
  const { startNs, passStartNs } = resolveStartNs(race, athlete);
  if (passStartNs !== null && signal.ns <= passStartNs) {
    return null;
  }

  const timeZone = race.active.timeZone || "Europe/Oslo";
  const timeStr = formatZdtIsoNs(signal.ns, timeZone);
  const used = startNs !== null
    ? formatIsoDurationNs(signal.ns - startNs)
    : null;

  const matchedTimer = timer ?? findMatchingTimer(race, signal.timer);
  const station = {
    id: matchedTimer ? String(matchedTimer.id) : signal.timer,
    name: matchedTimer?.name ?? signal.timer,
    role: matchedTimer?.role ?? "pass",
  };
  if (station.role === "finish" && isAutomaticTagSignal(signal)) {
    const group = (race.groups ?? []).find((g) => g.name === athlete.group);
    const minFinishNs = minPlausibleFinishNs(race, group, athlete);
    const finishOriginNs = passStartNs ?? startNs;
    if (
      minFinishNs > 0n &&
      finishOriginNs !== null &&
      signal.ns - finishOriginNs < minFinishNs
    ) {
      return null;
    }
  }

  return {
    raceId: race.id,
    eventId: String(emit["!"]),
    ns: signal.ns,
    payload: {
      MessageType: "TagPassMessage",
      Id: emit["!"],
      UnitId: emit.Y,
      PostCode: emit.C,
      IncidentNumber: emit.M,
      TransponderNumber: emit.N,
      IncidentTimeStamp: emit.E ?? "",
      time: timeStr,
      used,
      station,
      athlete,
    },
  };
};

export type TagBearerLookup = Map<string, Starter | Starter[]>;

export const buildTagBearerLookup = async (
  storage: StorageBackend,
  raceId: string,
): Promise<Map<string, Starter[]>> => {
  const map = new Map<string, Starter[]>();
  const athletes = await storage.listRaceAthletes(raceId);
  for (const athlete of athletes) {
    for (const tag of new Set(athlete.tags ?? [])) {
      const key = String(tag);
      const list = map.get(key) ?? [];
      list.push(athlete);
      map.set(key, list);
    }
  }
  return map;
};

const getAthletesForTag = (
  tagBearers: TagBearerLookup,
  tag: string,
): Starter[] => {
  const found = tagBearers.get(tag);
  if (!found) return [];
  return Array.isArray(found) ? found : [found];
};

export type ProcessIncidentOutcome =
  | { kind: "ignored"; inserted: false }
  | { kind: "raw"; inserted: false }
  | {
    kind: "tag";
    inserted: boolean;
    signal: TimeSignal & { raceId: string };
    results: RaceResultRecord[];
    liveEvents: LivePassEvent[];
  }
  | {
    kind: "gate";
    inserted: boolean;
    signal: GateSignal & { raceId: string };
  };

export const isSignalWithinRaceDates = (
  race: Race,
  ns: bigint,
): boolean => {
  if (!race.active?.from) return true;
  try {
    const timeZone = race.active.timeZone || "Europe/Oslo";
    const fromDate = toRaceZonedDateTime(race.active.from, timeZone).toPlainDate();
    const untilDate = race.active.until
      ? toRaceZonedDateTime(race.active.until, timeZone).toPlainDate()
      : fromDate;
    const endDate = Temporal.PlainDate.compare(untilDate, fromDate) >= 0
      ? untilDate
      : fromDate;
    const windowStartNs = fromDate
      .toZonedDateTime({ timeZone, plainTime: "00:00:00" })
      .epochNanoseconds;
    const windowEndNs = endDate
      .add({ days: 1 })
      .toZonedDateTime({ timeZone, plainTime: "00:00:00" })
      .epochNanoseconds;
    return ns >= windowStartNs && ns < windowEndNs;
  } catch {
    return true;
  }
};

const decodeIncidentSignal = (
  race: Race,
  incident: Pick<EmitIncident, "OriginalMessage"> | EmitIncidentRecord,
) => {
  const originalMessage = "OriginalMessage" in incident
    ? incident.OriginalMessage
    : incident.originalMessage;
  const serverTimeStamp = "ServerTimeStamp" in incident
    ? (incident as Partial<EmitIncident>).ServerTimeStamp
    : "serverTimeStamp" in incident
    ? (incident as EmitIncidentRecord).serverTimeStamp
    : undefined;
  const timeZone = race.active.timeZone || "Europe/Oslo";
  let emit: ReturnType<typeof parseEmitText> | null = null;
  let parsed = null;
  try {
    emit = parseEmitText(originalMessage);
    parsed = timeSignalFromEmit(emit, timeZone);
  } catch {
    emit = null;
    parsed = null;
  }

  if (!parsed) {
    const fallbackNs = fallbackNsFromRawEmit(
      originalMessage,
      timeZone,
      serverTimeStamp,
    );
    if (fallbackNs !== null && isSignalWithinRaceDates(race, fallbackNs)) {
      return { kind: "raw" as const };
    }
    return { kind: "ignored" as const };
  }

  if (!isSignalWithinRaceDates(race, parsed.ns)) {
    return { kind: "ignored" as const };
  }

  return { kind: "signal" as const, signal: parsed, emit };
};

/** Persist a page without per-incident queries or recomputing results. */
export const processIncidentsIntoSignals = async (
  race: Race, incidents: EmitIncident[], storage: StorageBackend,
): Promise<ProcessIncidentOutcome[]> => {
  const decoded = incidents.map(incident => decodeIncidentSignal(race, incident));
  const tags: (TimeSignal & { raceId: string })[] = [];
  const gates: (GateSignal & { raceId: string })[] = [];
  for (const value of decoded) {
    if (value.kind !== "signal") continue;
    const signal = { ...value.signal, raceId: race.id };
    if ("tag" in signal) tags.push(signal); else gates.push(signal);
  }
  const tagResults = storage.saveRaceTagSignals
    ? await storage.saveRaceTagSignals(tags)
    : await saveSequentially(tags, signal => storage.saveRaceTagSignal(signal));
  const gateResults = storage.saveRaceGateSignals
    ? await storage.saveRaceGateSignals(gates)
    : await saveSequentially(gates, signal => storage.saveRaceGateSignal(signal));
  let tagIndex = 0, gateIndex = 0;
  return decoded.map(value => {
    if (value.kind !== "signal") return { kind: value.kind, inserted: false };
    if ("tag" in value.signal) {
      const i = tagIndex++;
      return { kind: "tag", inserted: tagResults[i].inserted, signal: tags[i], results: [], liveEvents: [] };
    }
    const i = gateIndex++;
    return { kind: "gate", inserted: gateResults[i].inserted, signal: gates[i] };
  });
};

const saveSequentially = async <T, R>(items: T[], save: (item: T) => Promise<R>): Promise<R[]> => {
  const results: R[] = [];
  for (const item of items) results.push(await save(item));
  return results;
};

export const processIncidentIntoSignals = async ({
  race,
  incident,
  storage,
  bus,
  tagBearers,
  deferRecompute = false,
}: {
  race: Race;
  incident: Pick<EmitIncident, "OriginalMessage"> | EmitIncidentRecord;
  storage: StorageBackend;
  bus?: LiveEventBus;
  tagBearers?: TagBearerLookup;
  /** Batch callers recompute once after ingesting a page/sweep. */
  deferRecompute?: boolean;
}): Promise<ProcessIncidentOutcome> => {
  race = await storage.getRace(race.id) ?? race;
  const decoded = decodeIncidentSignal(race, incident);
  if (decoded.kind !== "signal") return { kind: decoded.kind, inserted: false };
  const { signal: parsed, emit } = decoded;
  if ("tag" in parsed) {
    const tagSignal: TimeSignal & { raceId: string } = {
      ...parsed,
      raceId: race.id,
    };
    const { inserted } = await storage.saveRaceTagSignal(tagSignal);
    const results: RaceResultRecord[] = [];
    const liveEvents: LivePassEvent[] = [];

    const bearers = inserted && !race.timing?.startGate && !isStartGateTagGuessingEnabled(race)
      ? tagBearers ?? await buildTagBearerLookup(storage, race.id)
      : undefined;
    const matchedAthletes = bearers ? getAthletesForTag(bearers, tagSignal.tag) : [];
    const hasLateStart = matchedAthletes.some((athlete) =>
      athlete.start != null && resolveStartNs(race, athlete, "gate").startSource === "planned"
    );
    if (race.competition === "sprint" || race.timing?.startGate || isStartGateTagGuessingEnabled(race) || hasLateStart) {
      // The shared reducer owns start provenance and photocell allocation.
      // A cached late start may be an operator override: replay its source.
      const results = inserted && !deferRecompute ? await recomputeRaceResults(race, storage) : [];
      const eventId = timeSignalToPassEvent(tagSignal).id;
      const liveEvents = inserted && !deferRecompute && bus
        ? (await listLivePassEventsFromStorage(race, storage)).filter(e => e.eventId === eventId || e.eventId.startsWith(`${eventId}:`))
        : [];
      for (const event of liveEvents) bus?.publish(event);
      return { kind: "tag", inserted, signal: tagSignal, results, liveEvents };
    }
    if (inserted) {
      for (const athlete of matchedAthletes) {
        const athleteSignals: TimeSignal[] = [];
        for (const tag of new Set(athlete.tags ?? [])) {
          athleteSignals.push(
            ...(await storage.listRaceTagSignals(race.id, String(tag))),
          );
        }
        const result = computeAthleteResult({
          race,
          athlete,
          signals: athleteSignals,
        });
        await storage.saveRaceResult(result);
        results.push(result);

        if (race.competition === "ideal" && !result.ideal) {
          continue;
        }
        const matchingPass = result.passes.find(
          (p) =>
            p.ns === tagSignal.ns &&
            p.timer !== undefined &&
            normalizeTimerId(p.timer) === normalizeTimerId(tagSignal.timer),
        );
        const hasGroupTimers =
          ((race.groups ?? []).find((g) => g.name === athlete.group)?.timers
            ?.length ?? 0) > 0;
        if (!hasGroupTimers || matchingPass) {
          const liveEvent = buildLivePassEvent({
            race,
            athlete,
            emit: emit as EmitTagMessage,
            signal: tagSignal,
            timer: matchingPass
              ? {
                id: normalizeTimerId(tagSignal.timer),
                type: "emit",
                name: matchingPass.name,
                role: matchingPass.role as "finish" | "start" | "pass",
                via: emitBaseV1,
              }
              : undefined,
          });
          if (liveEvent) {
            liveEvents.push(liveEvent);
            bus?.publish(liveEvent);
          }
        }
      }
    }

    return {
      kind: "tag",
      inserted,
      signal: tagSignal,
      results,
      liveEvents,
    };
  }

  const gateSignal: GateSignal & { raceId: string } = {
    ...parsed,
    raceId: race.id,
  };
  const { inserted } = await storage.saveRaceGateSignal(gateSignal);
  if (inserted && (race.competition === "sprint" || race.timing?.startGate || isStartGateTagGuessingEnabled(race)) && !deferRecompute) await recomputeRaceResults(race, storage);
  return {
    kind: "gate",
    inserted,
    signal: gateSignal,
  };
};

const resultContentKey = (r: RaceResultRecord): string =>
  JSON.stringify({ ...r, updatedAt: "" }, (_k, v) => (typeof v === "bigint" ? `${v}n` : v));

export const recomputeRaceResultsWithState = async (
  race: Race,
  storage: StorageBackend,
  athleteId?: string,
  opts: { includeLiveEvents?: boolean } = {},
): Promise<{ results: RaceResultRecord[]; reduced: Awaited<ReturnType<typeof reduceRaceStateFromStorage>> | null }> => {
  race = await storage.getRace(race.id) ?? race;
  const athletes = await storage.listRaceAthletes(race.id);
  if (athletes.length === 0) return { results: [], reduced: null };

  const [reduced, existingResults] = await Promise.all([
    reduceRaceStateFromStorage(race, storage, {
      athletes,
      includeGates: true,
      includeFinishPhotocells: race.competition === "ideal",
      includeLiveEvents: opts.includeLiveEvents ?? false,
    }),
    storage.listRaceResults(race.id),
  ]);
  const existingByAthlete = new Map(existingResults.map((r) => [r.athleteId, r]));

  const targets = athleteId !== undefined
    ? reduced.athletes.filter((a) => a.id === athleteId)
    : reduced.athletes;

  const results: RaceResultRecord[] = [];
  const changedResults: RaceResultRecord[] = [];
  for (const athlete of targets) {
    const result = reduced.resultsByAthleteId.get(athlete.id);
    if (!result) continue;
    const prev = existingByAthlete.get(athlete.id);
    if (prev && resultContentKey(prev) === resultContentKey(result)) {
      results.push(prev);
    } else {
      results.push(result);
      changedResults.push(result);
    }
  }
  if (changedResults.length > 0) {
    if (storage.saveRaceResults) await storage.saveRaceResults(changedResults);
    else for (const result of changedResults) await storage.saveRaceResult(result);
  }

  return { results, reduced };
};

export const recomputeRaceResults = async (
  race: Race,
  storage: StorageBackend,
  athleteId?: string,
): Promise<RaceResultRecord[]> => {
  const { results } = await recomputeRaceResultsWithState(race, storage, athleteId);
  return results;
};

export const listLivePassEventsFromStorage = async (
  race: Race,
  storage: StorageBackend,
  opts: { includeUnpaired?: boolean } = {},
): Promise<LivePassEvent[]> => {
  const timeZone = race.active.timeZone || "Europe/Oslo";
  const [reduced, tagSignals] = await Promise.all([
    reduceRaceStateFromStorage(race, storage, {
      includeLiveEvents: true,
      includeUnpairedIdeal: opts.includeUnpaired,
    }),
    storage.listRaceTagSignals(race.id),
  ]);

  const sigByEventId = new Map<string, TimeSignal>();
  const sigByNsTag = new Map<string, TimeSignal>();
  for (const sig of tagSignals) {
    const cleanId = canonicalEmitId(sig.id);
    const evId = cleanId
      ? `emit:${sig.timer}:${cleanId}`
      : `emit:${sig.timer}:${sig.tag}:${sig.seq}`;
    sigByEventId.set(evId, sig);
    sigByNsTag.set(`${sig.ns}\0${sig.tag}`, sig);
  }

  return reduced.liveEvents.map((ev) => {
    const ns = BigInt(ev.ns);
    const baseEventId = ev.eventId.includes(":") && ev.athlete?.id &&
        ev.eventId.endsWith(`:${ev.athlete.id}`)
      ? ev.eventId.slice(0, ev.eventId.length - ev.athlete.id.length - 1)
      : ev.eventId;

    let sigMatch = sigByEventId.get(baseEventId);
    if (!sigMatch) {
      for (const tag of ev.athlete.tags ?? []) {
        const found = sigByNsTag.get(`${ns}\0${tag}`);
        if (found) {
          sigMatch = found;
          break;
        }
      }
    }

    const cleanSigId = canonicalEmitId(sigMatch?.id ?? "");
    const rawNumericId = /^\d+$/.test(cleanSigId)
      ? Number(cleanSigId)
      : (() => {
        const parts = baseEventId.split(":");
        const tail = parts[parts.length - 1] ?? "";
        return /^\d+$/.test(tail) ? Number(tail) : 0;
      })();

    const transponderNum = sigMatch && /^\d+$/.test(sigMatch.tag)
      ? Number(sigMatch.tag)
      : (() => {
        const firstTag = ev.athlete.tags?.[0];
        return firstTag && /^\d+$/.test(firstTag) ? Number(firstTag) : null;
      })();

    return {
      raceId: race.id,
      eventId: ev.eventId,
      ns,
      payload: {
        MessageType: "TagPassMessage",
        Id: Number.isSafeInteger(rawNumericId) ? rawNumericId : 0,
        UnitId: ev.UnitId,
        PostCode: sigMatch?.code ?? 0,
        IncidentNumber: sigMatch ? Number(sigMatch.seq) : ev.IncidentNumber,
        TransponderNumber: transponderNum,
        IncidentTimeStamp: ev.IncidentTimeStamp,
        time: formatZdtIsoNs(ns, timeZone),
        used: ev.used,
        station: {
          id: ev.station.id,
          name: ev.station.name,
          role: ev.station.role,
        },
        athlete: ev.athlete,
      },
    };
  });
};

/**
 * Unfiltered debug event listing: includes EVERY Emit incident on race day(s) —
 * pre-start passes, post-finish passes, unknown/unlinked chips, and BP gate signals.
 */
export const listDebugEventsFromStorage = async (
  race: Race,
  storage: StorageBackend,
): Promise<LivePassEvent[]> => {
  const timeZone = race.active.timeZone || "Europe/Oslo";
  const dates = raceCalendarDates(race);
  const serials = emitTimerSerials(race);
  const tagBearers = await buildTagBearerLookup(storage, race.id);

  const events: LivePassEvent[] = [];

  for (const { year, month, day } of dates) {
    for (const serial of serials) {
      const timer = findMatchingTimer(race, String(serial));
      const station = {
        id: timer?.id ?? String(serial),
        name: timer?.name ?? String(serial),
        role: timer?.role ?? "pass",
      };
      const records = await storage.listIncidentsOfDay({
        serial,
        year,
        month,
        day,
      });

      for (const rec of records) {
        const emit = parseEmitText(rec.originalMessage);

        if (emit.B === "M") {
          const tagEmit = emit as EmitTagMessage;
          const sig = tagSignalFromEmit(tagEmit, timeZone);
          const ns = sig?.ns ?? BigInt(rec.id);
          const timeStr = sig
            ? formatZdtIsoNs(sig.ns, timeZone)
            : rec.serverTimeStamp;
          const athletes = sig ? (tagBearers.get(sig.tag) ?? []) : [];

          if (athletes.length === 0) {
            events.push({
              eventId: `dbg:${rec.id}:unlinked`,
              raceId: race.id,
              ns,
              payload: {
                MessageType: "TagPassMessage",
                debugPhase: "unknown-chip",
                Id: tagEmit["!"] ?? rec.id,
                UnitId: tagEmit.Y ?? rec.unitId,
                PostCode: tagEmit.C ?? rec.postCode,
                IncidentNumber: tagEmit.M ?? rec.incidentNumber,
                TransponderNumber: tagEmit.N ?? rec.transponderNumber ?? null,
                IncidentTimeStamp: tagEmit.E ?? rec.incidentTimeStamp ?? "",
                OriginalMessage: rec.originalMessage,
                time: timeStr,
                used: null,
                deltaMs: null,
                station,
                athlete: null,
              },
            });
          } else {
            for (const athlete of athletes) {
              const { startNs, passStartNs } = resolveStartNs(race, athlete);
              let phase = "pass";
              let used: string | null = null;
              let deltaMs: number | null = null;
              if (sig && startNs !== null) {
                deltaMs = Number(sig.ns - startNs) / 1_000_000;
                if (passStartNs !== null && sig.ns <= passStartNs) {
                  phase = "pre-start";
                } else {
                  phase = station.role === "finish" ? "finish" : "pass";
                  used = formatIsoDurationNs(sig.ns - startNs);
                }
              }

              events.push({
                eventId: `dbg:${rec.id}:${athlete.id}`,
                raceId: race.id,
                ns,
                payload: {
                  MessageType: "TagPassMessage",
                  debugPhase: phase,
                  Id: tagEmit["!"] ?? rec.id,
                  UnitId: tagEmit.Y ?? rec.unitId,
                  PostCode: tagEmit.C ?? rec.postCode,
                  IncidentNumber: tagEmit.M ?? rec.incidentNumber,
                  TransponderNumber: tagEmit.N ?? rec.transponderNumber ?? null,
                  IncidentTimeStamp: tagEmit.E ?? rec.incidentTimeStamp ?? "",
                  OriginalMessage: rec.originalMessage,
                  time: timeStr,
                  used,
                  deltaMs,
                  station,
                  athlete,
                },
              });
            }
          }
        } else if (emit.B === "P") {
          const portEmit = emit as EmitPortMessage;
          const gate = gateSignalFromEmit(portEmit, timeZone);
          const ns = gate?.ns ?? BigInt(rec.id);
          const gateTimeStr = gate
            ? formatZdtIsoNs(gate.ns, timeZone)
            : rec.serverTimeStamp;
          events.push({
            eventId: `dbg:gate:${rec.id}`,
            raceId: race.id,
            ns,
            payload: {
              MessageType: "PortMessage",
              debugPhase: "gate",
              Id: portEmit["!"] ?? rec.id,
              UnitId: portEmit.Y ?? rec.unitId,
              PostCode: portEmit.C ?? rec.postCode,
              IncidentNumber: portEmit.M ?? rec.incidentNumber,
              TransponderNumber: null,
              IncidentTimeStamp: portEmit.F ?? rec.incidentTimeStamp ?? "",
              OriginalMessage: rec.originalMessage,
              time: gateTimeStr,
              used: null,
              deltaMs: null,
              station,
              athlete: null,
            },
          });
        } else {
          events.push({
            eventId: `dbg:raw:${rec.id}`,
            raceId: race.id,
            ns: BigInt(rec.id),
            payload: {
              MessageType: rec.messageType || "RawMessage",
              debugPhase: "raw",
              Id: rec.id,
              UnitId: rec.unitId,
              PostCode: rec.postCode,
              IncidentNumber: rec.incidentNumber,
              TransponderNumber: rec.transponderNumber ?? null,
              IncidentTimeStamp: rec.incidentTimeStamp ?? "",
              OriginalMessage: rec.originalMessage,
              time: rec.serverTimeStamp,
              used: null,
              deltaMs: null,
              station,
              athlete: null,
            },
          });
        }
      }
    }
  }

  events.sort((a, b) =>
    a.ns < b.ns ? -1 : a.ns > b.ns ? 1 : a.eventId.localeCompare(b.eventId)
  );
  return events;
};
