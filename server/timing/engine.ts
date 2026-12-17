import {
  formatIsoDurationNs,
  formatZdtIsoNs,
  localDateTimeToEpochNs,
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
  StorageBackend,
} from "../storage/types.ts";
import type { EmitStation, Race, Starter, Timer } from "../types.ts";
import type { LiveEventBus, LivePassEvent } from "./live_bus.ts";
import { reduceRaceStateFromStorage } from "./reduce_race.ts";
import { fallbackNsFromRawEmit } from "./signal_event.ts";

export interface CalendarDateParts {
  year: number;
  month: number;
  day: number;
}

const toZonedDateTime = (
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
  const fromDate = toZonedDateTime(race.active.from, timeZone).toPlainDate();
  const untilDate = race.active.until
    ? toZonedDateTime(race.active.until, timeZone).toPlainDate()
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

const plainTimeRegex =
  /^(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?$/;

interface CachedRaceWindow {
  key: string;
  timeZone: string;
  fromNs: bigint;
  untilNs: bigint;
  dates: CalendarDateParts[];
}

const raceWindowCache = new WeakMap<Race, CachedRaceWindow>();

const getRaceWindowCached = (race: Race): CachedRaceWindow => {
  const timeZone = race.active.timeZone || "Europe/Oslo";
  const fromKey = String(race.active?.from ?? "");
  const untilKey = String(race.active?.until ?? "");
  const key = `${timeZone}\0${fromKey}\0${untilKey}`;
  const existing = raceWindowCache.get(race);
  if (existing && existing.key === key) {
    return existing;
  }
  const fromZdt = toZonedDateTime(race.active.from, timeZone);
  const untilZdt = race.active.until
    ? toZonedDateTime(race.active.until, timeZone)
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

export const computePlannedStartNs = (
  race: Race,
  athlete: Starter,
): bigint | null => {
  const trimmed = athlete.startplanned?.trim();
  if (!trimmed) return null;

  try {
    const timeZone = race.active.timeZone || "Europe/Oslo";

    // Full ZonedDateTime / Instant / PlainDateTime strings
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

    // Fast path for standard HH:MM[:SS[.frac]] PlainTime strings
    const win = getRaceWindowCached(race);
    const tm = plainTimeRegex.exec(trimmed);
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

export const resolveStartNs = (
  race: Race,
  athlete: Starter,
): { startNs: bigint | null; startSource: "gate" | "planned" | "none" } => {
  if (athlete.start !== undefined && athlete.start !== null) {
    return { startNs: BigInt(athlete.start), startSource: "gate" };
  }
  const plannedNs = computePlannedStartNs(race, athlete);
  if (plannedNs !== null) {
    return { startNs: plannedNs, startSource: "planned" };
  }
  return { startNs: null, startSource: "none" };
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

export const computeAthleteResult = ({
  race,
  athlete,
  signals,
  nowIso,
}: {
  race: Race;
  athlete: Starter;
  signals: TimeSignal[];
  nowIso?: string;
}): RaceResultRecord => {
  const sorted = [...signals].sort((a, b) =>
    a.ns < b.ns ? -1 : a.ns > b.ns ? 1 : a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : 0
  );

  const { startNs, startSource } = resolveStartNs(race, athlete);
  const afterStart = startNs !== null
    ? sorted.filter((s) => s.ns > startNs)
    : sorted;

  const group = (race.groups ?? []).find((g) => g.name === athlete.group);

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

  const finishSignals = afterStart.filter(
    (s) =>
      finishTimerIds.has(s.timer) ||
      finishTimerIds.has(normalizeTimerId(s.timer)),
  );
  const groupTimers = group?.timers ?? [];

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

  const groupHasFinishSpec = groupTimers.some((gt) => gt.role === "finish");
  let matchedFinishPass: RacePassRecord | undefined;
  for (let i = passes.length - 1; i >= 0; i--) {
    const p = passes[i];
    if (p.role === "finish" && p.ns !== undefined) {
      matchedFinishPass = p;
      break;
    }
  }
  const firstFinishSignal = finishSignals[0];

  let finishNs: bigint | null = matchedFinishPass?.ns !== undefined
    ? matchedFinishPass.ns
    : groupHasFinishSpec
    ? null
    : firstFinishSignal?.ns ?? null;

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

  const record: RaceResultRecord = {
    raceId: race.id,
    athleteId: athlete.id,
    startNs,
    startSource,
    finishNs,
    usedNs,
    usedDurationIso,
    status,
    passes,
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
  const { startNs } = resolveStartNs(race, athlete);
  if (startNs !== null && signal.ns <= startNs) {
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
    const fromDate = toZonedDateTime(race.active.from, timeZone).toPlainDate();
    const untilDate = race.active.until
      ? toZonedDateTime(race.active.until, timeZone).toPlainDate()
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

export const processIncidentIntoSignals = async ({
  race,
  incident,
  storage,
  bus,
  tagBearers,
}: {
  race: Race;
  incident: Pick<EmitIncident, "OriginalMessage"> | EmitIncidentRecord;
  storage: StorageBackend;
  bus?: LiveEventBus;
  tagBearers?: TagBearerLookup;
}): Promise<ProcessIncidentOutcome> => {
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
      return { kind: "raw", inserted: false };
    }
    return { kind: "ignored", inserted: false };
  }

  if (!isSignalWithinRaceDates(race, parsed.ns)) {
    return { kind: "ignored", inserted: false };
  }

  if ("tag" in parsed) {
    const tagSignal: TimeSignal & { raceId: string } = {
      ...parsed,
      raceId: race.id,
    };
    const { inserted } = await storage.saveRaceTagSignal(tagSignal);
    const results: RaceResultRecord[] = [];
    const liveEvents: LivePassEvent[] = [];

    if (inserted) {
      const bearers = tagBearers ??
        (await buildTagBearerLookup(storage, race.id));
      const matchedAthletes = getAthletesForTag(bearers, tagSignal.tag);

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
  return {
    kind: "gate",
    inserted,
    signal: gateSignal,
  };
};

export const recomputeRaceResults = async (
  race: Race,
  storage: StorageBackend,
  athleteId?: string,
): Promise<RaceResultRecord[]> => {
  const athletes = await storage.listRaceAthletes(race.id);
  if (athletes.length === 0) return [];

  const reduced = await reduceRaceStateFromStorage(race, storage, {
    athletes,
    includeGates: false,
    includeLiveEvents: false,
  });

  const targets = athleteId !== undefined
    ? reduced.athletes.filter((a) => a.id === athleteId)
    : reduced.athletes;

  const results: RaceResultRecord[] = [];
  for (const athlete of targets) {
    const result = reduced.resultsByAthleteId.get(athlete.id);
    if (!result) continue;
    await storage.saveRaceResult(result);
    results.push(result);
  }

  return results;
};

export const listLivePassEventsFromStorage = async (
  race: Race,
  storage: StorageBackend,
): Promise<LivePassEvent[]> => {
  const timeZone = race.active.timeZone || "Europe/Oslo";
  const dates = raceCalendarDates(race);
  const serials = emitTimerSerials(race);
  const tagBearers = await buildTagBearerLookup(storage, race.id);

  // Collect all post-start candidate signals per athlete so we only emit valid
  // race passes (ignoring post-finish wandering, non-group stations, and dual-chip dupes).
  const rawEntries: {
    athlete: Starter;
    emit: EmitTagMessage;
    sig: TimeSignal;
    timer?: Timer;
  }[] = [];
  const signalsByAthlete = new Map<string, TimeSignal[]>();

  for (const { year, month, day } of dates) {
    for (const serial of serials) {
      const timer = findMatchingTimer(race, String(serial));
      const records = await storage.listIncidentsOfDay({
        serial,
        year,
        month,
        day,
      });

      for (const rec of records) {
        const emit = parseEmitText(rec.originalMessage);
        if (emit.B !== "M") continue;
        const tagEmit = emit as EmitTagMessage;
        const sig = tagSignalFromEmit(tagEmit, timeZone);
        if (!sig) continue;

        const athletes = tagBearers.get(sig.tag) ?? [];
        for (const athlete of athletes) {
          rawEntries.push({ athlete, emit: tagEmit, sig, timer });
          const list = signalsByAthlete.get(athlete.id) ?? [];
          list.push(sig);
          signalsByAthlete.set(athlete.id, list);
        }
      }
    }
  }

  // Compute valid passes per athlete
  const validPassLookup = new Map<string, Map<string, { name: string; role: string }>>();
  const hasGroupTimersSet = new Set<string>();
  for (const [athleteId, sigs] of signalsByAthlete) {
    const sampleEntry = rawEntries.find((e) => e.athlete.id === athleteId);
    if (!sampleEntry) continue;
    const athlete = sampleEntry.athlete;
    const groupTimers = (race.groups ?? []).find((g) => g.name === athlete.group)
      ?.timers ?? [];
    if (groupTimers.length === 0) continue;
    hasGroupTimersSet.add(athleteId);

    const res = computeAthleteResult({ race, athlete, signals: sigs });
    const passMap = new Map<string, { name: string; role: string }>();
    for (const p of res.passes) {
      if (p.ns !== undefined && p.timer !== undefined) {
        passMap.set(`${normalizeTimerId(p.timer)}:${p.ns}`, {
          name: p.name,
          role: p.role,
        });
      }
    }
    validPassLookup.set(athleteId, passMap);
  }

  const events: LivePassEvent[] = [];
  for (const { athlete, emit: tagEmit, sig, timer } of rawEntries) {
    let effectiveTimer = timer;
    if (hasGroupTimersSet.has(athlete.id)) {
      const matched = validPassLookup
        .get(athlete.id)
        ?.get(`${normalizeTimerId(sig.timer)}:${sig.ns}`);
      if (!matched) continue;
      effectiveTimer = {
        id: normalizeTimerId(sig.timer),
        type: "emit",
        name: matched.name,
        role: matched.role as "finish" | "start" | "pass",
        via: emitBaseV1,
      };
    }

    const ev = buildLivePassEvent({
      race,
      athlete,
      emit: tagEmit,
      signal: sig,
      timer: effectiveTimer,
    });
    if (ev) {
      events.push(ev);
    }
  }

  events.sort((a, b) =>
    a.ns < b.ns ? -1 : a.ns > b.ns ? 1 : a.eventId.localeCompare(b.eventId)
  );
  return events;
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
              const { startNs } = resolveStartNs(race, athlete);
              let phase = "pass";
              let used: string | null = null;
              let deltaMs: number | null = null;
              if (sig && startNs !== null) {
                deltaMs = Number(sig.ns - startNs) / 1_000_000;
                if (sig.ns <= startNs) {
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
