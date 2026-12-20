import type { GateSignal, TimeSignal } from "../kv/time_signal.ts";
import type { RaceResultRecord, StorageBackend } from "../storage/types.ts";
import type { EmitStation, Race, Starter } from "../types.ts";
import { computeAthleteResult, computePlannedStartNs } from "./engine.ts";
import { canonicalEmitId, type TimeSignalStart } from "./signal_event.ts";

export interface StartGateMatchOptions {
  /** Maximum allowed deviation (ms) when maxEarlyMs/maxLateMs are omitted. Default: 5000. */
  maxDeviationMs?: number;
  /** Maximum allowed early deviation (ms) before planned start. Defaults to maxDeviationMs. */
  maxEarlyMs?: number;
  /** Maximum allowed late deviation (ms) after planned start. Defaults to maxDeviationMs. */
  maxLateMs?: number;
  /** Allowlist of configured station serials / timer IDs. Defaults to race finish + start timers. */
  stationSerials?: string[];
  /** Expected port status `s` in `Fg-s` (`prefix[1]`). Default: 1 (F0-1). */
  portStatus?: number;
  /** When true, evaluate match without persisting updates to storage. */
  dryRun?: boolean;
  /** When true, skip per-athlete result recomputation (caller will run recomputeRaceResults). */
  deferResultRecompute?: boolean;
}

export interface AmbiguousCandidate {
  athleteId: string;
  bib?: number;
  plannedStartNs: bigint;
  deviationNs: bigint;
}

export type StartGateMatchResult =
  | {
    status: "matched";
    athleteId: string;
    deviationNs: bigint;
    alreadyMatched: boolean;
    starter?: Starter;
    result?: RaceResultRecord;
    startEvent?: TimeSignalStart;
  }
  | {
    status: "ignored_signal";
    reason: "not_start_gate" | "port_status_mismatch" | "receiver_policy";
  }
  | {
    status: "unconfigured_station";
    timer: string;
  }
  | {
    status: "already_started";
    nearestAthleteId: string;
    nearestDeviationNs: bigint;
  }
  | {
    status: "out_of_deviation";
    nearestAthleteId?: string;
    nearestDeviationNs?: bigint;
  }
  | {
    status: "ambiguous";
    candidates: AmbiguousCandidate[];
  };

export interface MatchStartGateSignalParams {
  race: Race;
  signal: GateSignal;
  storage: StorageBackend;
  starters?: Starter[];
  alreadyStartedIds?: Set<string>;
  options?: StartGateMatchOptions;
}

export interface MatchStartGateSignalsBatchParams {
  race: Race;
  storage: StorageBackend;
  signals?: GateSignal[];
  options?: StartGateMatchOptions;
}

export interface StartGateBatchItem {
  signal: GateSignal;
  outcome: StartGateMatchResult;
}

export interface StartGateBatchResult {
  total: number;
  matched: number;
  alreadyMatched: number;
  ignored: number;
  unconfiguredStation: number;
  alreadyStarted: number;
  outOfDeviation: number;
  ambiguous: number;
  results: StartGateBatchItem[];
}

const DEFAULT_MAX_DEVIATION_MS = 5000;
const DEFAULT_PORT_STATUS = 1;

const normalizeTimerId = (raw: string): string => {
  const strippedPrefix = raw.startsWith("emit:") ? raw.slice(5) : raw;
  return strippedPrefix.split(":")[0];
};

const addStationVariants = (set: Set<string>, raw: string): void => {
  const trimmed = raw.trim();
  if (!trimmed) return;
  set.add(trimmed);
  const norm = normalizeTimerId(trimmed);
  if (norm) set.add(norm);
};

const resolveAllowedStations = (
  race: Race,
  stationSerials?: string[],
): Set<string> => {
  const allowed = new Set<string>();
  if (stationSerials !== undefined) {
    for (const serial of stationSerials) {
      addStationVariants(allowed, String(serial));
    }
    return allowed;
  }

  for (const timer of race.timers ?? []) {
    if (timer.role === "finish" || timer.role === "start") {
      addStationVariants(allowed, String(timer.id));
      const serial = (timer as Partial<EmitStation>).serial;
      if (serial !== undefined && serial !== null) {
        addStationVariants(allowed, String(serial));
      }
    }
  }
  return allowed;
};

const msToNs = (ms: number, fieldName: string): bigint => {
  if (!Number.isFinite(ms) || ms < 0) {
    throw new RangeError(`${fieldName} must be a non-negative finite number`);
  }
  if (Number.isInteger(ms)) {
    return BigInt(ms) * 1_000_000n;
  }
  return BigInt(Math.round(ms * 1_000_000));
};

interface CandidateEval {
  athlete: Starter;
  plannedStartNs: bigint;
  deltaNs: bigint;
  absNs: bigint;
}

const compareCandidateEval = (a: CandidateEval, b: CandidateEval): number =>
  (a.absNs < b.absNs ? -1 : a.absNs > b.absNs ? 1 : 0) ||
  a.athlete.id.localeCompare(b.athlete.id);

interface BatchPersistCollector {
  signalsByTag: Map<string, TimeSignal[]> | null;
  gateUpdates: Array<{
    timer: string;
    signalId: string;
    match: { athleteId: string; deviationNs: bigint };
  }>;
  updatedStarters: Map<string, Starter>;
  updatedResults: Map<string, RaceResultRecord>;
  newEvents: TimeSignalStart[];
}

const loadAthleteSignals = async (
  storage: StorageBackend,
  raceId: string,
  athlete: Starter,
  signalsByTag?: Map<string, TimeSignal[]> | null,
): Promise<TimeSignal[]> => {
  const athleteSignals: TimeSignal[] = [];
  for (const tag of new Set(athlete.tags ?? [])) {
    const key = String(tag);
    if (signalsByTag) {
      const cached = signalsByTag.get(key);
      if (cached) athleteSignals.push(...cached);
    } else {
      athleteSignals.push(
        ...(await storage.listRaceTagSignals(raceId, key)),
      );
    }
  }
  return athleteSignals;
};

export const matchStartGateSignal = async (params: MatchStartGateSignalParams): Promise<StartGateMatchResult> => {
  const race = await params.storage.getRace(params.race.id) ?? params.race;
  return matchStartGateSignalWithRace({ ...params, race });
};

const matchStartGateSignalWithRace = async ({
  race,
  signal,
  storage,
  starters,
  alreadyStartedIds,
  options,
  collector,
}: MatchStartGateSignalParams & { collector?: BatchPersistCollector }): Promise<StartGateMatchResult> => {
  // Reviewed races derive starts from the complete signal log. Never freeze a
  // new first-arriving receiver into the starter or append a legacy assignment.
  if (race.timing?.startGate) return { status: "ignored_signal", reason: "receiver_policy" };
  if (
    signal.matchedAthleteId !== undefined &&
    signal.matchedAthleteId !== null &&
    signal.matchedAthleteId !== ""
  ) {
    const matchedId = signal.matchedAthleteId;
    const raceStarters = starters ??
      (await storage.listRaceAthletes(race.id, matchedId));
    const existing = raceStarters.find((s) => s.id === matchedId);
    if (existing && (existing.start === undefined || existing.start === null)) {
      const healedAthlete: Starter = { ...existing, start: signal.ns };
      if (starters) {
        const idx = starters.findIndex((s) => s.id === matchedId);
        if (idx >= 0) starters[idx] = healedAthlete;
      }
      alreadyStartedIds?.add(matchedId);
      if (collector) {
        collector.updatedStarters.set(matchedId, healedAthlete);
        if (!options?.deferResultRecompute) {
          const athleteSignals = await loadAthleteSignals(
            storage,
            race.id,
            healedAthlete,
            collector.signalsByTag,
          );
          const recomputed = computeAthleteResult({
            race,
            athlete: healedAthlete,
            signals: athleteSignals,
            startSignalSource: "gate",
          });
          collector.updatedResults.set(matchedId, recomputed);
        }
      } else {
        await storage.saveRaceAthlete(race.id, healedAthlete);
        if (!options?.deferResultRecompute) {
          const athleteSignals = await loadAthleteSignals(
            storage,
            race.id,
            healedAthlete,
          );
          const recomputed = computeAthleteResult({
            race,
            athlete: healedAthlete,
            signals: athleteSignals,
            startSignalSource: "gate",
          });
          await storage.saveRaceResult(recomputed);
        }
      }
    }
    return {
      status: "matched",
      athleteId: matchedId,
      deviationNs: signal.deviationNs ?? 0n,
      alreadyMatched: true,
    };
  }

  const portStatus = options?.portStatus ?? DEFAULT_PORT_STATUS;
  if (signal.prefix[0] !== 0) {
    return { status: "ignored_signal", reason: "not_start_gate" };
  }
  if (signal.prefix[1] !== portStatus) {
    return { status: "ignored_signal", reason: "port_status_mismatch" };
  }

  const allowedStations = resolveAllowedStations(race, options?.stationSerials);
  const normalizedSignalTimer = normalizeTimerId(signal.timer);
  if (
    !allowedStations.has(signal.timer) &&
    !allowedStations.has(normalizedSignalTimer)
  ) {
    return { status: "unconfigured_station", timer: signal.timer };
  }

  const maxDeviationMs = options?.maxDeviationMs ?? DEFAULT_MAX_DEVIATION_MS;
  const maxEarlyNs = msToNs(
    options?.maxEarlyMs ?? maxDeviationMs,
    "maxEarlyMs",
  );
  const maxLateNs = msToNs(
    options?.maxLateMs ?? maxDeviationMs,
    "maxLateMs",
  );

  const raceStarters = starters ?? (await storage.listRaceAthletes(race.id));
  const startedSet = alreadyStartedIds ??
    new Set(
      raceStarters
        .filter((s) => s.start !== undefined && s.start !== null)
        .map((s) => s.id),
    );

  const eligible: CandidateEval[] = [];
  const startedWithinBounds: CandidateEval[] = [];
  const allPlanned: CandidateEval[] = [];

  for (const athlete of raceStarters) {
    const plannedStartNs = computePlannedStartNs(race, athlete);
    if (plannedStartNs === null) continue;

    const deltaNs = signal.ns - plannedStartNs;
    const absNs = deltaNs < 0n ? -deltaNs : deltaNs;
    const entry: CandidateEval = {
      athlete,
      plannedStartNs,
      deltaNs,
      absNs,
    };
    allPlanned.push(entry);

    const withinBounds = -maxEarlyNs <= deltaNs && deltaNs <= maxLateNs;
    if (!withinBounds) continue;

    if (startedSet.has(athlete.id) || athlete.start != null) {
      startedWithinBounds.push(entry);
    } else {
      eligible.push(entry);
    }
  }

  if (eligible.length === 0) {
    if (startedWithinBounds.length > 0) {
      startedWithinBounds.sort(compareCandidateEval);
      const nearest = startedWithinBounds[0];
      return {
        status: "already_started",
        nearestAthleteId: nearest.athlete.id,
        nearestDeviationNs: nearest.deltaNs,
      };
    }

    if (allPlanned.length > 0) {
      allPlanned.sort(compareCandidateEval);
      const nearest = allPlanned[0];
      return {
        status: "out_of_deviation",
        nearestAthleteId: nearest.athlete.id,
        nearestDeviationNs: nearest.deltaNs,
      };
    }

    return { status: "out_of_deviation" };
  }

  eligible.sort(compareCandidateEval);

  if (eligible.length >= 2 && eligible[0].absNs === eligible[1].absNs) {
    const minAbs = eligible[0].absNs;
    const tied = eligible.filter((c) => c.absNs === minAbs);
    return {
      status: "ambiguous",
      candidates: tied.map((c) => ({
        athleteId: c.athlete.id,
        ...(c.athlete.bib !== undefined ? { bib: c.athlete.bib } : {}),
        plannedStartNs: c.plannedStartNs,
        deviationNs: c.deltaNs,
      })),
    };
  }

  const winner = eligible[0];
  const updatedStarter: Starter = {
    ...winner.athlete,
    start: signal.ns,
  };
  if (starters) {
    const idx = starters.findIndex((s) => s.id === updatedStarter.id);
    if (idx >= 0) starters[idx] = updatedStarter;
  }

  let result: RaceResultRecord | undefined;
  if (!options?.deferResultRecompute) {
    const athleteSignals = await loadAthleteSignals(
      storage,
      race.id,
      updatedStarter,
      collector?.signalsByTag,
    );
    result = computeAthleteResult({
      race,
      athlete: updatedStarter,
      signals: athleteSignals,
      startSignalSource: "gate",
    });
  }

  const cleanGateId = canonicalEmitId(signal.id) || signal.seq.toString();
  const startEvent: TimeSignalStart = {
    v: 0,
    op: "start",
    id: `gate-match:${signal.timer}:${cleanGateId}`,
    ns: signal.ns,
    src: "gate",
    device: signal.timer,
    athleteId: updatedStarter.id,
    ...(updatedStarter.bib !== undefined ? { bib: updatedStarter.bib } : {}),
  };

  if (!options?.dryRun) {
    if (collector) {
      collector.gateUpdates.push({
        timer: signal.timer,
        signalId: signal.id,
        match: { athleteId: updatedStarter.id, deviationNs: winner.deltaNs },
      });
      collector.updatedStarters.set(updatedStarter.id, updatedStarter);
      if (result) collector.updatedResults.set(updatedStarter.id, result);
      collector.newEvents.push(startEvent);
    } else {
      await storage.updateRaceGateSignalMatch(race.id, signal.timer, signal.id, {
        athleteId: updatedStarter.id,
        deviationNs: winner.deltaNs,
      });
      await storage.saveRaceAthlete(race.id, updatedStarter);
      if (result) await storage.saveRaceResult(result);
      await storage.saveRaceEvent(race.id, startEvent);
    }
  }

  return {
    status: "matched",
    athleteId: updatedStarter.id,
    deviationNs: winner.deltaNs,
    alreadyMatched: false,
    starter: updatedStarter,
    ...(result ? { result } : {}),
    startEvent,
  };
};

export const matchStartGateSignalsBatch = async ({
  race,
  storage,
  signals,
  options,
}: MatchStartGateSignalsBatchParams): Promise<StartGateBatchResult> => {
  race = await storage.getRace(race.id) ?? race;
  const rawSignals = signals ?? (await storage.listRaceGateSignals(race.id));
  const sortedSignals = [...rawSignals].sort((a, b) =>
    (a.ns < b.ns ? -1 : a.ns > b.ns ? 1 : 0) ||
    (a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : 0) ||
    a.id.localeCompare(b.id)
  );

  const starters = await storage.listRaceAthletes(race.id);
  const alreadyStartedIds = new Set<string>(
    starters
      .filter((s) => s.start !== undefined && s.start !== null)
      .map((s) => s.id),
  );
  for (const sig of sortedSignals) {
    if (sig.matchedAthleteId) {
      alreadyStartedIds.add(sig.matchedAthleteId);
    }
  }

  let signalsByTag: Map<string, TimeSignal[]> | null = null;
  if (!options?.deferResultRecompute && sortedSignals.length > 0 && !race.timing?.startGate) {
    const allTagSignals = await storage.listRaceTagSignals(race.id);
    signalsByTag = new Map();
    for (const sig of allTagSignals) {
      const list = signalsByTag.get(sig.tag);
      if (list) list.push(sig);
      else signalsByTag.set(sig.tag, [sig]);
    }
  }
  const collector: BatchPersistCollector = {
    signalsByTag,
    gateUpdates: [],
    updatedStarters: new Map(),
    updatedResults: new Map(),
    newEvents: [],
  };

  const summary: StartGateBatchResult = {
    total: sortedSignals.length,
    matched: 0,
    alreadyMatched: 0,
    ignored: 0,
    unconfiguredStation: 0,
    alreadyStarted: 0,
    outOfDeviation: 0,
    ambiguous: 0,
    results: [],
  };

  for (const signal of sortedSignals) {
    const outcome = await matchStartGateSignalWithRace({
      race,
      signal,
      storage,
      starters,
      alreadyStartedIds,
      options,
      collector,
    });

    summary.results.push({ signal, outcome });

    switch (outcome.status) {
      case "matched":
        alreadyStartedIds.add(outcome.athleteId);
        if (outcome.alreadyMatched) {
          summary.alreadyMatched += 1;
        } else {
          summary.matched += 1;
        }
        break;
      case "ignored_signal":
        summary.ignored += 1;
        break;
      case "unconfigured_station":
        summary.unconfiguredStation += 1;
        break;
      case "already_started":
        summary.alreadyStarted += 1;
        break;
      case "out_of_deviation":
        summary.outOfDeviation += 1;
        break;
      case "ambiguous":
        summary.ambiguous += 1;
        break;
    }
  }

  if (!options?.dryRun) {
    if (collector.gateUpdates.length > 0) {
      if (storage.updateRaceGateSignalMatches) {
        await storage.updateRaceGateSignalMatches(race.id, collector.gateUpdates);
      } else {
        for (const u of collector.gateUpdates) {
          await storage.updateRaceGateSignalMatch(race.id, u.timer, u.signalId, u.match);
        }
      }
    }
    if (collector.updatedStarters.size > 0) {
      await storage.saveRaceAthletes(race.id, [...collector.updatedStarters.values()]);
    }
    if (collector.updatedResults.size > 0) {
      const results = [...collector.updatedResults.values()];
      if (storage.saveRaceResults) await storage.saveRaceResults(results);
      else for (const r of results) await storage.saveRaceResult(r);
    }
    if (collector.newEvents.length > 0) {
      if (storage.saveRaceEvents) {
        await storage.saveRaceEvents(race.id, collector.newEvents);
      } else {
        for (const ev of collector.newEvents) {
          await storage.saveRaceEvent(race.id, ev);
        }
      }
    }
  }

  return summary;
};
