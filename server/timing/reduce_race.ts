import { reduceSprintRace, type SprintState } from "./sprint.ts";
import { hydrateEmitElapsedCounters } from "../storage/emit_elapsed_evidence.ts";
import { guessTagsFromStartGate, supportsStartGateTagGuessing, type GuessStart } from "./tag_guess.ts";
import {
  formatClockMsNs,
  formatIsoDurationNs,
  formatZdtIsoNs,
} from "../helpers/fast_time.ts";
import type { GateSignal, TimeSignal } from "../kv/time_signal.ts";
import type { RaceResultRecord, StorageBackend } from "../storage/types.ts";
import type { EmitStation, Race, Starter } from "../types.ts";
import {
  buildFinishTimerIdSet,
  computeAthleteResult,
  computePlannedStartNs,
  minPlausibleFinishNs,
  resolveStartNs,
} from "./engine.ts";
import { assignIdealBucketRanks } from "./ideal.ts";
import {
  canonicalEmitId,
  compareSignalEvents,
  emitPortToGate,
  isOperatorSource,
  resolveGateChannel,
  SIGNAL_EVENT_VERSION,
  signalActor,
  signalDevice,
  type TimeSignalEvent,
  type TimeSignalGate,
  type TimeSignalPass,
  type TimeSignalStart,
} from "./signal_event.ts";

export interface ReducedStationInfo {
  id: string;
  name: string;
  role: string;
  km?: number;
}

export interface ReducedLiveEvent {
  eventId: string;
  ns: string;
  UnitId: number;
  IncidentNumber: number;
  IncidentTimeStamp: string;
  used: string | null;
  src: TimeSignalEvent["src"];
  by: string;
  note?: string;
  raw?: string;
  station: ReducedStationInfo;
  athlete: Starter;
}

export interface ReducedAthleteSignal {
  eventId: string;
  timer: string;
  tag?: string;
  ns: string;
  z: string;
  seq?: string;
  src: TimeSignalEvent["src"];
  by: string;
  note?: string;
  raw?: string;
  voided?: boolean;
}

export interface PureGateMatchOptions {
  /** Maximum allowed deviation (ms) when maxEarlyMs/maxLateMs are omitted. Default: 5000. */
  maxDeviationMs?: number;
  maxEarlyMs?: number;
  maxLateMs?: number;
  stationSerials?: string[];
  /** Expected port status `s` in `Fg-s` (`port[1]`). Default: 1 (F0-1). */
  portStatus?: number;
}

export interface PurePhotocellMatchOptions {
  /** Enable automatic finish photocell (F1-1) pairing with finish chip (BM) passes. Default: true. */
  enabled?: boolean;
  /** Maximum ms a photocell beam break may precede the finish chip pass (e.g. lunging front boot before trailing-ankle chip). Default: 200. */
  maxBeforeMs?: number;
  /** Maximum ms a photocell beam break may follow the finish chip pass (chip loop ahead of finish line). Default: 2000. */
  maxAfterMs?: number;
  /** Optional narrower early-pulse preference. Default: the entire accepted window, choosing its earliest eligible pulse. */
  preferredBeforeMs?: number;
  /** Debounce window (ms) after a claimed beam break to ignore trailing-leg/pole double breaks when athletes are separated. Default: 180. */
  bounceWindowMs?: number;
  /** Chip separation (ms) below which consecutive finishers are treated as a bunch/photo finish so close beams are not debounced. Default: 250. */
  bunchSeparationMs?: number;
}

export interface ReduceRaceStateParams {
  race: Race;
  initialStarters: readonly Starter[];
  events: readonly TimeSignalEvent[];
  gateOptions?: PureGateMatchOptions;
  photocellOptions?: PurePhotocellMatchOptions;
  /** When false, skip building the live pass feed (useful for server results-only recompute). Default: true. */
  includeLiveEvents?: boolean;
  /** When true on Ideal-time races, include unpaired Round 1/2 run passes in `liveEvents` (operator-only). Default: false. */
  includeUnpairedIdeal?: boolean;
}

export interface ReducedRaceState {
  sprint?: SprintState;
  signalLog: TimeSignalEvent[];
  voidedTargets: Set<string>;
  athletesById: Map<string, Starter>;
  athletes: Starter[];
  resultsByAthleteId: Map<string, RaceResultRecord>;
  auditSignalsByAthleteId: Map<string, ReducedAthleteSignal[]>;
  activeSignalCountByAthleteId: Map<string, number>;
  touchedAthleteIds: Set<string>;
  matchedPhotocellByEventId: Map<string, string>;
  startSignalByAthleteId: Map<string, { eventId: string; receiver: string | null; source: TimeSignalEvent["src"] }>;
  liveEvents: ReducedLiveEvent[];
}

const DEFAULT_MAX_DEVIATION_MS = 5000;
const DEFAULT_PORT_STATUS = 1;
const DEFAULT_PHOTOCELL_MAX_BEFORE_MS = 200;
const DEFAULT_PHOTOCELL_MAX_AFTER_MS = 2000;
const DEFAULT_PHOTOCELL_BOUNCE_MS = 180;
const DEFAULT_PHOTOCELL_BUNCH_MS = 250;

export const zdtIsoFromNs = (ns: bigint, timeZone: string): string =>
  formatZdtIsoNs(ns, timeZone);

export const clockFromNs = (ns: bigint, timeZone: string): string =>
  formatClockMsNs(ns, timeZone);

const normalizeTimerId = (raw: string): string => {
  const stripped = raw.startsWith("emit:") ? raw.slice(5) : raw;
  return stripped.split(":")[0];
};

const coerceBigIntOpt = (v: unknown): bigint | undefined => {
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v === "bigint") return v;
  try {
    return BigInt(v as string | number);
  } catch {
    return undefined;
  }
};

/**
 * Returns device serials whose ONLY configured role in this race is `"start"`
 * (i.e. a dedicated chip start mat without a shared finish/split loop), so
 * chip passes from those devices emit `op: "start"` directly.
 */
export const dedicatedStartDevices = (race: Race): Set<string> => {
  const startIds = new Set<string>();
  const nonStartIds = new Set<string>();
  const record = (id: unknown, role: string | undefined) => {
    const s = String(id ?? "").trim();
    if (!s) return;
    const norm = s.startsWith("emit:") ? s.slice(5) : s;
    if (role === "start") {
      startIds.add(s);
      startIds.add(norm);
    } else {
      nonStartIds.add(s);
      nonStartIds.add(norm);
    }
  };
  for (const t of race.timers ?? []) {
    record(t.id, t.role);
    if ("serial" in t && t.serial !== undefined) record(t.serial, t.role);
  }
  for (const g of race.groups ?? []) {
    for (const gt of g.timers ?? []) {
      for (const id of gt.ids ?? []) record(id, gt.role);
    }
  }
  const onlyStart = new Set<string>();
  for (const id of startIds) {
    if (!nonStartIds.has(id)) onlyStart.add(id);
  }
  return onlyStart;
};

const addStationVariants = (set: Set<string>, raw: string): void => {
  const trimmed = raw.trim();
  if (!trimmed) return;
  set.add(trimmed);
  const norm = normalizeTimerId(trimmed);
  if (norm) set.add(norm);
};

const resolveAllowedGateStations = (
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

const msToNs = (ms: number): bigint => {
  if (!Number.isFinite(ms) || ms < 0) return 0n;
  return Number.isInteger(ms)
    ? BigInt(ms) * 1_000_000n
    : BigInt(Math.round(ms * 1_000_000));
};

export const resolveStationInfo = (
  race: Race,
  timer?: string,
  stationHint?: string,
): ReducedStationInfo => {
  const timerId = timer ? String(timer) : "";
  const norm = timerId ? normalizeTimerId(timerId) : "";
  const raceTimer = (race.timers ?? []).find(
    (t) =>
      String(t.id) === timerId ||
      String(t.id) === norm ||
      String((t as Partial<EmitStation>).serial ?? "") === norm,
  );
  if (raceTimer) {
    return {
      id: String(raceTimer.id),
      name: raceTimer.name || String(raceTimer.id),
      role: raceTimer.role || "pass",
    };
  }
  for (const g of race.groups ?? []) {
    for (const gt of g.timers ?? []) {
      const ids = (gt.ids ?? []).map(String);
      if (
        (timerId && (ids.includes(timerId) || ids.includes(norm))) ||
        (stationHint &&
          (gt.id === stationHint ||
            gt.role === stationHint ||
            gt.name === stationHint))
      ) {
        return {
          id: gt.id ?? ids[0] ?? timerId,
          name: gt.name,
          role: gt.role || "pass",
          ...(gt.km !== undefined ? { km: gt.km } : {}),
        };
      }
    }
  }
  if (stationHint === "finish") {
    return { id: "finish", name: "Mål", role: "finish" };
  }
  return {
    id: timerId || stationHint || "manual",
    name: stationHint || timerId || "Pass",
    role: stationHint === "start" ? "start" : "pass",
  };
};

export const resolveTimerIdForPass = (
  race: Race,
  athlete: Starter,
  ev: TimeSignalPass,
): string => {
  const hint = typeof ev.station === "string" ? ev.station.trim() : "";
  if (hint) {
    const hintLower = hint.toLowerCase();
    const group = (race.groups ?? []).find((g) => g.name === athlete.group);
    const matchedSpec = (group?.timers ?? []).find(
      (gt) =>
        gt.id === hint ||
        gt.role === hint ||
        gt.name?.toLowerCase() === hintLower,
    );
    if (matchedSpec) {
      if (matchedSpec.ids?.length) {
        return String(matchedSpec.ids[0]);
      }
      if (matchedSpec.id) {
        return String(matchedSpec.id);
      }
      if (matchedSpec.name) {
        return matchedSpec.name;
      }
    }
    const raceTimer = (race.timers ?? []).find(
      (t) =>
        t.role === hint ||
        t.id === hint ||
        t.name?.toLowerCase() === hintLower,
    );
    if (raceTimer) {
      return String((raceTimer as Partial<EmitStation>).serial ?? raceTimer.id);
    }
  }
  const dev = signalDevice(ev);
  if (dev) return String(dev);
  return hint || "finish";
};

/**
 * Pure, deterministic single-source-of-truth reducer shared by both the
 * browser `RaceStateMachine` and server result/snapshot/verification paths.
 *
 * Guarantees:
 * - Never mutates `initialStarters` or input `events`.
 * - Deduplicates events by `ev.id` and sorts canonically via `compareSignalEvents`.
 * - Replays `tag`, `flag`, `start`, `gate`, and `pass` cleanly from `initialStarters`
 *   so `op: "void"` genuinely retracts any event type (including `start`, `tag`, `flag`, `gate`, `pass`, and even a prior `void`).
 * - Applies explicit `op: "start"` overrides before automatic `op: "gate"` matching so
 *   operator overrides always win and voiding an override restores gate matching.
 */
export const reduceRaceState = (params: ReduceRaceStateParams): ReducedRaceState =>
  params.race.competition === "sprint" ? reduceSprintRace(params, reduceStandardRaceState) : reduceStandardRaceState(params);

const reduceStandardRaceState = ({
  race,
  initialStarters,
  events,
  gateOptions,
  photocellOptions,
  includeLiveEvents = true,
  includeUnpairedIdeal = false,
}: ReduceRaceStateParams): ReducedRaceState => {
  const timeZone = race.active?.timeZone || "Europe/Oslo";

  // 1. Deduplicate by event.id and sort canonically
  const seenIds = new Set<string>();
  const signalLog: TimeSignalEvent[] = [];
  for (const ev of events) {
    if (!ev || !ev.id || seenIds.has(ev.id)) continue;
    seenIds.add(ev.id);
    signalLog.push(ev);
  }
  signalLog.sort(compareSignalEvents);

  // 2. Resolve active voids (reverse walk so a later void can retract an earlier void)
  const voidedTargets = new Set<string>();
  for (let i = signalLog.length - 1; i >= 0; i--) {
    const ev = signalLog[i];
    if (ev.op !== "void") continue;
    if (voidedTargets.has(ev.id)) continue;
    voidedTargets.add(ev.target);
  }

  const startPolicy = race.timing?.startGate;
  const legacyAutomatic = (ev: TimeSignalEvent) => ev.op === "start" && ev.src === "gate" && ev.id.startsWith("gate-match:");
  const legacyStarts = startPolicy?.replayAutomatic ? signalLog.filter(legacyAutomatic) : [];

  // 3. Deep-copy initial starters into fresh working maps
  const athletesById = new Map<string, Starter>();
  const athletesByBib = new Map<number, Starter>();
  const tagToAthletes = new Map<string, Starter[]>();
  const touchedAthleteIds = new Set<string>();
  const rejectedGuesses = new Map<string, Set<string>>();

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

  for (const a of initialStarters) {
    const derivedTags = new Set(a.tagGuesses?.filter(g => g.applied).map(g => g.tag) ?? []);
    const coercedStart = coerceBigIntOpt(a.start);
    const coercedFinish = coerceBigIntOpt(a.finish);
    const copy: Starter = {
      ...a,
      tags: (a.tags ?? []).filter(t => !derivedTags.has(t)),
      ...(coercedStart !== undefined ? { start: coercedStart } : {}),
      ...(coercedFinish !== undefined ? { finish: coercedFinish } : {}),
    };
    if (coercedStart === undefined && "start" in copy) delete copy.start;
    if (coercedFinish === undefined && "finish" in copy) delete copy.finish;
    delete copy.tagGuesses;
    // Clear a cached start only when its exact value is proven to have come
    // from the legacy automatic matcher. Explicit operator events replay below.
    if (legacyStarts.some((ev) => ev.op === "start" && ev.athleteId === a.id && ev.ns === copy.start)) {
      copy.start = undefined;
    }
    athletesById.set(copy.id, copy);
    if (copy.bib !== undefined) athletesByBib.set(copy.bib, copy);
    for (const tag of copy.tags ?? []) {
      linkTag(copy, String(tag));
    }
  }

  // 4. Pass 1a: Replay non-voided tag & flag mutations first (so retroactive chip links apply to start events too)
  const startSignalByAthleteId = new Map<string, { eventId: string; receiver: string | null; source: TimeSignalEvent["src"] }>();
  const operatorStarts: TimeSignalStart[] = [];
  const startDeviceByAthleteId = new Map<string, string>();
  const attributedHardwareStarts: TimeSignalStart[] = [];
  const unattributedStartTriggers: (TimeSignalStart | TimeSignalGate)[] = [];

  for (const ev of signalLog) {
    if (voidedTargets.has(ev.id)) {
      if ("athleteId" in ev && ev.athleteId && athletesById.has(ev.athleteId)) {
        touchedAthleteIds.add(ev.athleteId);
      } else if ("bib" in ev && ev.bib !== undefined) {
        const ath = athletesByBib.get(ev.bib);
        if (ath) touchedAthleteIds.add(ath.id);
      }
      continue;
    }
    if (startPolicy?.replayAutomatic && legacyAutomatic(ev)) continue;

    if (ev.op === "tag") {
      const ath = athletesById.get(ev.athleteId);
      if (ath) {
        for (const t of ev.add ?? []) linkTag(ath, t);
        for (const t of ev.remove ?? []) unlinkTag(ath, t);
        const tagSet = new Set(ath.tags ?? []);
        for (const t of ev.add ?? []) tagSet.add(t);
        for (const t of ev.remove ?? []) tagSet.delete(t);
        ath.tags = [...tagSet];
        const rejected = rejectedGuesses.get(ath.id) ?? new Set<string>();
        for (const tag of ev.add ?? []) rejected.delete(tag);
        for (const tag of ev.remove ?? []) rejected.add(tag);
        rejectedGuesses.set(ath.id, rejected);
        touchedAthleteIds.add(ath.id);
      }
      continue;
    }

    if (ev.op === "flag") {
      const ath = athletesById.get(ev.athleteId);
      if (ath) {
        if (ev.status === null) delete ath.status;
        else ath.status = ev.status;
        touchedAthleteIds.add(ath.id);
      }
      continue;
    }

    if (ev.op === "start") {
      const hasIdentity = Boolean(
        ev.athleteId || ev.bib !== undefined || ev.tag,
      );
      if (!hasIdentity) {
        unattributedStartTriggers.push(ev);
      } else if (isOperatorSource(ev.src)) {
        operatorStarts.push(ev);
      } else {
        attributedHardwareStarts.push(ev);
      }
      continue;
    }

    if (ev.op === "gate") {
      unattributedStartTriggers.push(ev);
    }
  }

  const resolveStartBearers = (ev: TimeSignalStart): Starter[] => {
    if (ev.athleteId) {
      const a = athletesById.get(ev.athleteId);
      return a ? [a] : [];
    }
    if (ev.bib !== undefined) {
      const a = athletesByBib.get(ev.bib);
      return a ? [a] : [];
    }
    if (ev.tag) {
      return tagToAthletes.get(ev.tag) ?? [];
    }
    return [];
  };

  // Precedence: operator start overrides always win; then attributed hardware starts (e.g. start-mat chip read)
  const operatorStartedIds = new Set<string>();
  for (const ev of operatorStarts) {
    for (const ath of resolveStartBearers(ev)) {
      ath.start = ev.ns;
      operatorStartedIds.add(ath.id);
      startSignalByAthleteId.set(ath.id, { eventId: ev.id, receiver: null, source: ev.src });
      touchedAthleteIds.add(ath.id);
    }
  }
  const chipStartFallbacks: TimeSignalStart[] = [];
  const preferGateStart = supportsStartGateTagGuessing(race) || race.timing?.guessTagsFromStartGate !== undefined || startPolicy ||
    signalLog.some(e => e.op === "tag" && e.guess);
  for (const ev of attributedHardwareStarts) {
    // Dedicated chip readers encode starts differently from stored tag passes.
    // Keep physical gate selection independent of whether a tag is confirmed.
    if (preferGateStart && ev.tag && !ev.athleteId && ev.bib === undefined && ev.src !== "gate") {
      chipStartFallbacks.push(ev);
      continue;
    }
    for (const ath of resolveStartBearers(ev)) {
      if (operatorStartedIds.has(ath.id)) continue;
      ath.start = ev.ns;
      const device = signalDevice(ev);
      if (device) startDeviceByAthleteId.set(ath.id, normalizeTimerId(device));
      startSignalByAthleteId.set(ath.id, { eventId: ev.id, receiver: device ? normalizeTimerId(device) : null, source: ev.src });
      touchedAthleteIds.add(ath.id);
    }
  }

  // 5. Pass 1b: Pure start-gate matching for unattributed start triggers (`op: "start", src: "gate"` & legacy `op: "gate"`)
  if (unattributedStartTriggers.length > 0) {
    const portStatus = gateOptions?.portStatus ?? DEFAULT_PORT_STATUS;
    const allowedStations = resolveAllowedGateStations(
      race,
      gateOptions?.stationSerials ?? startPolicy?.receiverPriority,
    );
    const maxDeviationMs = gateOptions?.maxDeviationMs ?? DEFAULT_MAX_DEVIATION_MS;
    const maxEarlyNs = msToNs(gateOptions?.maxEarlyMs ?? maxDeviationMs);
    const maxLateNs = msToNs(gateOptions?.maxLateMs ?? maxDeviationMs);

    const allAthletes = [...athletesById.values()];
    const startedSet = new Set<string>(
      allAthletes
        .filter((s) => s.start !== undefined && s.start !== null)
        .map((s) => s.id),
    );
    const plannedStartCache = new Map<string, bigint | null>();
    for (const ath of allAthletes) {
      plannedStartCache.set(ath.id, computePlannedStartNs(race, ath));
    }

    // Prefer receiver identity, not network arrival order or earliest clock.
    // Canonical time/id order within a receiver is preserved, including ties.
    const priority = startPolicy?.receiverPriority;
    if (priority) unattributedStartTriggers.sort((a, b) => {
      const rank = (ev: TimeSignalEvent) => {
        const i = priority.indexOf(normalizeTimerId(signalDevice(ev) ?? ""));
        return i < 0 ? Number.MAX_SAFE_INTEGER : i;
      };
      return rank(a) - rank(b) || compareSignalEvents(a, b);
    });
    for (const ev of unattributedStartTriggers) {
      if (ev.op === "gate") {
        const { gate, state } = resolveGateChannel(ev);
        const expectedState = portStatus === 1 ? "trigger" : "release";
        if (gate !== "start" || state !== expectedState) continue;
      } else if (portStatus !== 1) {
        // Explicit non-default portStatus=0 disables trigger-only v0 start matching
        continue;
      }
      const dev = signalDevice(ev);
      if (!dev) continue;
      const normTimer = normalizeTimerId(dev);
      if (!allowedStations.has(dev) && !allowedStations.has(normTimer)) {
        continue;
      }

      const gateNs = ev.ns;
      let best: { athlete: Starter; absNs: bigint } | null = null;
      let tied = false;

      for (const ath of allAthletes) {
        if (startedSet.has(ath.id) || ath.start != null) continue;
        const plannedNs = plannedStartCache.get(ath.id) ?? null;
        if (plannedNs === null) continue;
        const deltaNs = gateNs - plannedNs;
        if (deltaNs < -maxEarlyNs || deltaNs > maxLateNs) continue;
        const absNs = deltaNs < 0n ? -deltaNs : deltaNs;

        if (!best || absNs < best.absNs) {
          best = { athlete: ath, absNs };
          tied = false;
        } else if (absNs === best.absNs) {
          tied = true;
        }
      }

      if (best && !tied) {
        best.athlete.start = gateNs;
        startDeviceByAthleteId.set(best.athlete.id, normTimer);
        startSignalByAthleteId.set(best.athlete.id, { eventId: ev.id, receiver: normTimer, source: ev.src });
        startedSet.add(best.athlete.id);
        touchedAthleteIds.add(best.athlete.id);
      }
    }
  }

  const fixedStartIds = new Set([...athletesById.values()].filter(a => a.start != null).map(a => a.id));
  for (const ev of chipStartFallbacks) {
    for (const ath of resolveStartBearers(ev)) {
      if (fixedStartIds.has(ath.id)) continue;
      ath.start = ev.ns;
      const device = signalDevice(ev);
      if (device) startDeviceByAthleteId.set(ath.id, normalizeTimerId(device));
      startSignalByAthleteId.set(ath.id, { eventId: ev.id, receiver: device ? normalizeTimerId(device) : null, source: ev.src });
      touchedAthleteIds.add(ath.id);
    }
  }

  // Inference is rebuilt from confirmed ownership and physical gate evidence on every replay.
  // No automatic events are appended, so disabling the setting retracts provisional links.
  const gateStarts = new Map<string, GuessStart>();
  const allStarts = new Map<string, GuessStart>();
  const eventById = new Map(signalLog.map(e => [e.id, e]));
  for (const athlete of athletesById.values()) {
    const provenance = startSignalByAthleteId.get(athlete.id);
    const event = provenance ? eventById.get(provenance.eventId) : undefined;
    const ns = athlete.start ?? computePlannedStartNs(race, athlete);
    if (ns != null) allStarts.set(athlete.id, { ns, receiver: provenance?.receiver });
    if (athlete.start != null && provenance && event &&
      (provenance.source === "gate" || (event.op === "gate" && resolveGateChannel(event).gate === "start"))) {
      gateStarts.set(athlete.id, { ns: athlete.start, eventId: provenance.eventId, receiver: provenance.receiver });
    }
  }
  const guesses = guessTagsFromStartGate({ race, athletes: [...athletesById.values()],
    events: signalLog.filter(e => !voidedTargets.has(e.id)), gateStarts, allStarts, rejected: rejectedGuesses });
  for (const [id, tagGuesses] of guesses) {
    const athlete = athletesById.get(id)!;
    athlete.tagGuesses = tagGuesses;
    for (const guess of tagGuesses) if (guess.applied) {
      athlete.tags.push(guess.tag);
      linkTag(athlete, guess.tag);
      touchedAthleteIds.add(id);
    }
  }

  // 6. Pass 2: Resolve pass events against final tag links & build live feed + audit + results
  const resolvePassBearers = (ev: TimeSignalPass): Starter[] => {
    if (ev.athleteId) {
      const a = athletesById.get(ev.athleteId);
      return a ? [a] : [];
    }
    if (ev.bib !== undefined) {
      const a = athletesByBib.get(ev.bib);
      return a ? [a] : [];
    }
    if (ev.tag) {
      return tagToAthletes.get(ev.tag) ?? [];
    }
    return [];
  };

  interface LivePassCandidate {
    ev: TimeSignalPass;
    nsBig: bigint;
    timerId: string;
    dev: string | undefined;
    actor: string;
    bearersCount: number;
    station: ReducedStationInfo;
  }

  const signalsByAthlete = new Map<
    string,
    {
      active: TimeSignal[];
      audit: ReducedAthleteSignal[];
      liveCandidates: LivePassCandidate[];
    }
  >();
  const bucketFor = (athleteId: string) => {
    let b = signalsByAthlete.get(athleteId);
    if (!b) {
      b = { active: [], audit: [], liveCandidates: [] };
      signalsByAthlete.set(athleteId, b);
    }
    return b;
  };

  const liveEvents: ReducedLiveEvent[] = [];

  interface UnattributedPhotocellTrigger {
    ev: TimeSignalPass | TimeSignalGate;
    deviceNorm: string;
    ns: bigint;
  }

  const finishPhotocells: UnattributedPhotocellTrigger[] = [];

  for (let idx = 0; idx < signalLog.length; idx++) {
    const ev = signalLog[idx];
    const isVoided = voidedTargets.has(ev.id);

    if (ev.op === "gate") {
      if (!isVoided) {
        const { gate, state } = resolveGateChannel(ev);
        if (gate === "finish" && state === "trigger") {
          const dev = signalDevice(ev);
          if (dev) {
            finishPhotocells.push({
              ev,
              deviceNorm: normalizeTimerId(dev),
              ns: ev.ns,
            });
          }
        }
      }
      continue;
    }

    if (ev.op !== "pass") continue;
    const hasIdentity = Boolean(
      ev.athleteId || ev.bib !== undefined || ev.tag,
    );
    if (!hasIdentity && ev.src === "photocell") {
      if (!isVoided) {
        const dev = signalDevice(ev);
        if (dev) {
          finishPhotocells.push({
            ev,
            deviceNorm: normalizeTimerId(dev),
            ns: ev.ns,
          });
        }
      }
      continue;
    }

    const bearers = resolvePassBearers(ev);
    if (bearers.length === 0) continue;

    const nsBig = ev.ns;
    const nsStr = nsBig.toString();
    const z = zdtIsoFromNs(nsBig, timeZone);
    const dev = signalDevice(ev);
    const actor = signalActor(ev);
    const seqBig = BigInt(ev.seq ?? idx);
    const station = includeLiveEvents && !isVoided
      ? resolveStationInfo(race, dev, ev.station)
      : null;

    for (const athlete of bearers) {
      const b = bucketFor(athlete.id);
      const timerId = resolveTimerIdForPass(race, athlete, ev);
      b.audit.push({
        eventId: ev.id,
        timer: timerId,
        ...(ev.tag ? { tag: ev.tag } : {}),
        ns: nsStr,
        z,
        ...(ev.seq !== undefined ? { seq: ev.seq } : {}),
        src: ev.src,
        by: actor,
        ...(ev.note ? { note: ev.note } : {}),
        ...(ev.raw ? { raw: ev.raw } : {}),
        ...(isVoided ? { voided: true } : {}),
      });

      touchedAthleteIds.add(athlete.id);
      if (!isVoided) {
        b.active.push({
          tag: ev.tag ?? `manual:${athlete.id}`,
          timer: timerId,
          seq: seqBig,
          ns: nsBig,
          id: ev.id,
          src: ev.src,
          ...(ev.code !== undefined ? { code: ev.code } : {}),
        });

        if (includeLiveEvents && station) {
          b.liveCandidates.push({
            ev,
            nsBig,
            timerId,
            dev,
            actor,
            bearersCount: bearers.length,
            station,
          });
        }
      }
    }
  }

  // 7a. Compute initial per-athlete RaceResultRecords
  const resultsByAthleteId = new Map<string, RaceResultRecord>();
  const auditSignalsByAthleteId = new Map<string, ReducedAthleteSignal[]>();
  const activeSignalCountByAthleteId = new Map<string, number>();
  const matchedPhotocellByEventId = new Map<string, string>();
  const passEventsById = new Map<string, TimeSignalPass>();
  for (const ev of signalLog) {
    if (ev.op === "pass") passEventsById.set(ev.id, ev);
  }

  const nowIso = Temporal.Now.instant().toString();
  for (const athlete of athletesById.values()) {
    const bucket = signalsByAthlete.get(athlete.id);
    const active = bucket?.active ?? [];
    auditSignalsByAthleteId.set(athlete.id, bucket?.audit ?? []);
    activeSignalCountByAthleteId.set(athlete.id, active.length);
    const result = computeAthleteResult({
      race,
      athlete,
      signals: active,
      nowIso,
      startSignalSource: startSignalByAthleteId.get(athlete.id)?.source,
    });
    resultsByAthleteId.set(athlete.id, result);
  }

  // 7b. Pair finish photocells, then select a consistent receiver for chip fallback.
  {
    const maxBeforeNs = msToNs(
      photocellOptions?.maxBeforeMs ?? DEFAULT_PHOTOCELL_MAX_BEFORE_MS,
    );
    const maxAfterNs = msToNs(
      photocellOptions?.maxAfterMs ?? DEFAULT_PHOTOCELL_MAX_AFTER_MS,
    );
    // An accepted early pulse may precede the ankle chip by more than 50 ms.
    // Skipping it in favor of a later pulse can steal the next racer's finish.
    // Keep an explicit caller override, but default to the full accepted window.
    const preferredBeforeNs = photocellOptions?.preferredBeforeMs !== undefined
      ? msToNs(photocellOptions.preferredBeforeMs)
      : maxBeforeNs;
    const bounceNs = msToNs(
      photocellOptions?.bounceWindowMs ?? DEFAULT_PHOTOCELL_BOUNCE_MS,
    );
    const bunchNs = msToNs(
      photocellOptions?.bunchSeparationMs ?? DEFAULT_PHOTOCELL_BUNCH_MS,
    );

    const photocellsByDevice = new Map<string, UnattributedPhotocellTrigger[]>();
    for (const pc of photocellOptions?.enabled === false ? [] : finishPhotocells) {
      const list = photocellsByDevice.get(pc.deviceNorm) ?? [];
      list.push(pc);
      photocellsByDevice.set(pc.deviceNorm, list);
    }

    interface FinishChipCandidate {
      athlete: Starter;
      activeIdx: number;
      timerId: string;
      deviceNorm: string;
      bmNs: bigint;
      minAllowedNs: bigint;
    }

    const chipFinishesByDevice = new Map<string, FinishChipCandidate[]>();
    const crossingsByAthlete = new Map<string, { originalIdx: number; indices: Set<number>; candidates: Map<string, FinishChipCandidate> }>();
    const pairedByAthlete = new Map<string, { fin: FinishChipCandidate; pc: UnattributedPhotocellTrigger }[]>();
    for (const athlete of athletesById.values()) {
      const result = resultsByAthleteId.get(athlete.id);
      if (!result || result.status !== "FIN" || result.finishNs === null) {
        continue;
      }
      const bucket = signalsByAthlete.get(athlete.id);
      if (!bucket) continue;

      let finishPassTimer: string | undefined;
      let prevSplitNs: bigint | null = null;
      for (let i = result.passes.length - 1; i >= 0; i--) {
        const p = result.passes[i];
        if (p.role === "finish" && p.ns !== undefined) {
          finishPassTimer = p.timer;
          for (let j = i - 1; j >= 0; j--) {
            if (result.passes[j].ns !== undefined) {
              prevSplitNs = result.passes[j].ns!;
              break;
            }
          }
          break;
        }
      }

      const activeIdx = bucket.active.findIndex(
        (sig) =>
          sig.ns === result.finishNs &&
          (finishPassTimer === undefined ||
            normalizeTimerId(sig.timer) === normalizeTimerId(finishPassTimer)),
      );
      if (activeIdx < 0) continue;

      const finishSig = bucket.active[activeIdx];
      const sourceEv = finishSig.id ? passEventsById.get(finishSig.id) : undefined;
      // Never override operator/camera/manual/attributed-photocell finishes
      if (!sourceEv || sourceEv.src !== "emit") continue;

      const { passStartNs } = resolveStartNs(race, athlete, startSignalByAthleteId.get(athlete.id)?.source);
      const floorStart = passStartNs !== null ? passStartNs + 1n : 0n;
      const floorPrev = prevSplitNs !== null ? prevSplitNs + 1n : 0n;
      const minAllowedNs = floorPrev > floorStart ? floorPrev : floorStart;
      const group = race.groups?.find((g) => g.name === athlete.group);
      const finishIds = buildFinishTimerIdSet(race, group);
      const indices = new Set<number>();
      const candidatesByDevice = new Map<string, FinishChipCandidate>();
      // Parallel receivers and dual chips can describe the same crossing. Pair
      // one chip per receiver, including backups when the first has no photocell.
      for (let i = 0; i < bucket.active.length; i++) {
        const sig = bucket.active[i];
        const deviceNorm = normalizeTimerId(sig.timer);
        if (!finishIds.has(sig.timer) && !finishIds.has(deviceNorm)) continue;
        if (sig.ns < minAllowedNs || sig.ns < finishSig.ns - maxBeforeNs || sig.ns > finishSig.ns + maxAfterNs) continue;
        if (!sig.id || passEventsById.get(sig.id)?.src !== "emit") continue;
        indices.add(i);
        const previous = candidatesByDevice.get(deviceNorm);
        const distance = sig.ns >= finishSig.ns ? sig.ns - finishSig.ns : finishSig.ns - sig.ns;
        const previousDistance = previous
          ? (previous.bmNs >= finishSig.ns ? previous.bmNs - finishSig.ns : finishSig.ns - previous.bmNs)
          : null;
        if (previousDistance !== null && previousDistance <= distance) continue;
        candidatesByDevice.set(deviceNorm, { athlete, activeIdx: i, timerId: sig.timer, deviceNorm, bmNs: sig.ns, minAllowedNs });
      }
      crossingsByAthlete.set(athlete.id, { originalIdx: activeIdx, indices, candidates: candidatesByDevice });
      for (const [deviceNorm, candidate] of candidatesByDevice) {
        if (!photocellsByDevice.has(deviceNorm)) continue;
        const list = chipFinishesByDevice.get(deviceNorm) ?? [];
        list.push(candidate);
        chipFinishesByDevice.set(deviceNorm, list);
      }
    }

    for (const [deviceNorm, finishes] of chipFinishesByDevice) {
      const pcs = photocellsByDevice.get(deviceNorm);
      if (!pcs || pcs.length === 0) continue;

      finishes.sort((a, b) =>
        a.bmNs < b.bmNs
          ? -1
          : a.bmNs > b.bmNs
          ? 1
          : a.athlete.id.localeCompare(b.athlete.id)
      );

      const claimedIds = new Set<string>();
      let lastClaimedPcNs: bigint | null = null;
      let lastClaimedBmNs: bigint | null = null;

      for (const fin of finishes) {
        const minWindow = fin.bmNs - maxBeforeNs;
        const maxWindow = fin.bmNs + maxAfterNs;
        const effectiveMin = minWindow > fin.minAllowedNs
          ? minWindow
          : fin.minAllowedNs;

        const cands: UnattributedPhotocellTrigger[] = [];
        for (const pc of pcs) {
          if (pc.ns < effectiveMin) continue;
          if (pc.ns > maxWindow) break;
          if (claimedIds.has(pc.ev.id)) continue;
          if (
            lastClaimedPcNs !== null &&
            lastClaimedBmNs !== null &&
            pc.ns - lastClaimedPcNs < bounceNs &&
            fin.bmNs - lastClaimedBmNs > bunchNs
          ) {
            continue;
          }
          cands.push(pc);
        }
        if (cands.length === 0) continue;

        const preferredMin = fin.bmNs - preferredBeforeNs;
        const primary = cands.find((pc) => pc.ns >= preferredMin) ?? cands[0];
        claimedIds.add(primary.ev.id);
        lastClaimedPcNs = primary.ns;
        lastClaimedBmNs = fin.bmNs;
        matchedPhotocellByEventId.set(primary.ev.id, fin.athlete.id);
        const pairs = pairedByAthlete.get(fin.athlete.id) ?? [];
        pairs.push({ fin, pc: primary });
        pairedByAthlete.set(fin.athlete.id, pairs);

        const bucket = signalsByAthlete.get(fin.athlete.id)!;

        // Retain all paired receiver evidence in the audit, as well as raw reads.
        bucket.audit.push({
          eventId: primary.ev.id,
          timer: fin.timerId,
          ns: primary.ns.toString(),
          z: zdtIsoFromNs(primary.ns, timeZone),
          ...(primary.ev.seq !== undefined ? { seq: primary.ev.seq } : {}),
          src: "photocell",
          by: signalActor(primary.ev),
          ...(primary.ev.note ? { note: primary.ev.note } : {}),
          ...(primary.ev.raw ? { raw: primary.ev.raw } : {}),
        });
        bucket.audit.sort((a, b) => {
          const ans = BigInt(a.ns);
          const bns = BigInt(b.ns);
          return ans < bns ? -1 : ans > bns ? 1 : a.eventId.localeCompare(b.eventId);
        });

      }
    }

    for (const [athleteId, crossing] of crossingsByAthlete) {
      const bucket = signalsByAthlete.get(athleteId)!;
      const startDevice = startDeviceByAthleteId.get(athleteId);
      const pairs = pairedByAthlete.get(athleteId) ?? [];
      const selected = pairs.find((p) => p.fin.deviceNorm === startDevice)
        ?? pairs.find((p) => p.fin.activeIdx === crossing.originalIdx)
        ?? pairs.sort((a, b) => a.pc.ns < b.pc.ns ? -1 : a.pc.ns > b.pc.ns ? 1 : a.pc.ev.id.localeCompare(b.pc.ev.id))[0];
      // If no pulse was available, keep start and chip finish on the same
      // receiver when possible. Earliest-across-receivers mixes their clocks.
      // A valid paired photocell still takes precedence over a raw chip read.
      const fin = selected?.fin ?? (startDevice ? crossing.candidates.get(startDevice) : undefined);
      if (!fin || (!selected && fin.activeIdx === crossing.originalIdx)) continue;
      const finishNs = selected?.pc.ns ?? fin.bmNs;
      // Exclude only this crossing's automatic alternatives from the derived
      // input. Raw events, earlier lap readings and manual finishes are retained.
      const corrected = bucket.active.flatMap((sig, i) => {
        if (i === fin.activeIdx) return [{ ...sig, ns: finishNs }];
        return crossing.indices.has(i) ? [] : [sig];
      });
      for (const cand of bucket.liveCandidates) {
        if (cand.ev.id === bucket.active[fin.activeIdx].id) {
          cand.nsBig = finishNs;
          break;
        }
      }
      resultsByAthleteId.set(athleteId, computeAthleteResult({
        race, athlete: fin.athlete, signals: corrected, nowIso,
        startSignalSource: startSignalByAthleteId.get(athleteId)?.source,
      }));
    }
  }

  // Assign Ideal-time whole-second bucket ranks AFTER photocell finish pairing
  if (race.competition === "ideal") {
    assignIdealBucketRanks(race, resultsByAthleteId, athletesById);
  }

  // 7c. Derive clean, deduplicated liveEvents from final per-athlete results
  for (const athlete of athletesById.values()) {
    const bucket = signalsByAthlete.get(athlete.id);
    const result = resultsByAthleteId.get(athlete.id)!;

    if (!includeLiveEvents || !bucket || bucket.liveCandidates.length === 0) {
      continue;
    }

    if (race.competition === "ideal" && !includeUnpairedIdeal && !result.ideal) {
      continue;
    }

    const byTimerNs = new Map<string, LivePassCandidate>();
    const byNs = new Map<bigint, LivePassCandidate>();
    for (const cand of bucket.liveCandidates) {
      const k = `${cand.timerId}\0${cand.nsBig}`;
      if (!byTimerNs.has(k)) byTimerNs.set(k, cand);
      if (!byNs.has(cand.nsBig)) byNs.set(cand.nsBig, cand);
    }

    const authoritativePasses = result.passes.length > 0
      ? result.passes
      : race.competition === "ideal" && includeUnpairedIdeal && result.runs
      ? result.runs.flatMap((r) => r.passes)
      : [];

    if (authoritativePasses.length > 0) {
      // Authoritative course splits from computeAthleteResult: excludes post-finish
      // walkovers, debounces parallel loops, and labels multi-lap splits accurately.
      for (const passRec of authoritativePasses) {
        if (passRec.ns === undefined) continue;
        const cand = byTimerNs.get(`${passRec.timer ?? ""}\0${passRec.ns}`) ??
          byNs.get(passRec.ns);
        if (!cand) continue;
        const { ev, nsBig, dev, actor, bearersCount } = cand;
        liveEvents.push({
          eventId: bearersCount === 1 ? ev.id : `${ev.id}:${athlete.id}`,
          ns: nsBig.toString(),
          UnitId: Number(dev ?? 0) || 0,
          IncidentNumber: Number(ev.seq ?? 0) || 0,
          IncidentTimeStamp: clockFromNs(nsBig, timeZone),
          used: passRec.elapsedIso ?? null,
          src: ev.src,
          by: actor,
          ...(ev.note ? { note: ev.note } : {}),
          ...(ev.raw ? { raw: ev.raw } : {}),
          station: {
            id: passRec.id ?? passRec.timer ?? passRec.name,
            name: passRec.name,
            role: passRec.role ?? "pass",
            ...(passRec.km !== undefined ? { km: passRec.km } : {}),
          },
          athlete,
        });
      }
    } else {
      // Fallback when group has no explicit timer specs: emit at most 1 pass per
      // station up to and including finishNs (skipping pre-start & post-finish noise).
      const startNs = result.startNs;
      const { passStartNs } = resolveStartNs(race, athlete, startSignalByAthleteId.get(athlete.id)?.source);
      const group = (race.groups ?? []).find((g) => g.name === athlete.group);
      const minFinishNs = minPlausibleFinishNs(
        race,
        group,
        athlete,
        Math.max(1, race.runs?.length ?? 0),
      );
      const finishOriginNs = passStartNs ?? startNs;
      const seenStations = new Set<string>();
      for (const cand of bucket.liveCandidates) {
        const { ev, nsBig, dev, actor, bearersCount, station } = cand;
        if (ev.src === "emit" && passStartNs !== null && nsBig <= passStartNs) {
          continue;
        }
        if (
          station.role === "finish" &&
          ev.src === "emit" &&
          minFinishNs > 0n &&
          finishOriginNs !== null &&
          nsBig - finishOriginNs < minFinishNs
        ) {
          continue;
        }
        if (result.finishNs !== null && nsBig > result.finishNs) {
          continue;
        }
        const stKey = station.name || station.id;
        if (seenStations.has(stKey)) continue;
        seenStations.add(stKey);
        const used = startNs !== null && nsBig >= startNs
          ? formatIsoDurationNs(nsBig - startNs)
          : null;
        liveEvents.push({
          eventId: bearersCount === 1 ? ev.id : `${ev.id}:${athlete.id}`,
          ns: nsBig.toString(),
          UnitId: Number(dev ?? 0) || 0,
          IncidentNumber: Number(ev.seq ?? 0) || 0,
          IncidentTimeStamp: clockFromNs(nsBig, timeZone),
          used,
          src: ev.src,
          by: actor,
          ...(ev.note ? { note: ev.note } : {}),
          ...(ev.raw ? { raw: ev.raw } : {}),
          station,
          athlete,
        });
      }
    }
  }

  if (includeLiveEvents && liveEvents.length > 1) {
    liveEvents.sort((a, b) => {
      const ans = BigInt(a.ns);
      const bns = BigInt(b.ns);
      if (ans < bns) return -1;
      if (ans > bns) return 1;
      return a.eventId.localeCompare(b.eventId);
    });
  }

  const athletes = [...athletesById.values()].sort(
    (a, b) => (a.bib ?? 0) - (b.bib ?? 0) || a.id.localeCompare(b.id),
  );

  return {
    signalLog,
    voidedTargets,
    athletesById,
    athletes,
    resultsByAthleteId,
    auditSignalsByAthleteId,
    activeSignalCountByAthleteId,
    touchedAthleteIds,
    matchedPhotocellByEventId,
    startSignalByAthleteId,
    liveEvents,
  };
};

export const timeSignalToPassEvent = (sig: TimeSignal): TimeSignalPass => {
  const cleanId = canonicalEmitId(sig.id);
  const id = cleanId
    ? `emit:${sig.timer}:${cleanId}`
    : `emit:${sig.timer}:${sig.tag}:${sig.seq}`;
  return {
    v: SIGNAL_EVENT_VERSION,
    op: "pass",
    id,
    ns: sig.ns,
    src: "emit",
    device: sig.timer,
    tag: String(sig.tag),
    ...(sig.elapsedNs !== undefined ? { elapsedNs: sig.elapsedNs } : {}),
  };
};

export const gateSignalToGateEvent = (
  sig: GateSignal,
): TimeSignalStart | TimeSignalPass | TimeSignalGate => {
  const cleanId = canonicalEmitId(sig.id);
  const id = cleanId
    ? `emit:${sig.timer}:${cleanId}`
    : `emit:${sig.timer}:gate:${sig.seq}`;
  const ch = emitPortToGate([sig.prefix[0], sig.prefix[1]]);
  if (ch.gate === "start" && ch.state === "trigger") {
    return {
      v: SIGNAL_EVENT_VERSION,
      op: "start",
      id,
      ns: sig.ns,
      src: "gate",
      device: sig.timer,
    };
  }
  if (ch.gate === "finish" && ch.state === "trigger") {
    return {
      v: SIGNAL_EVENT_VERSION,
      op: "pass",
      id,
      ns: sig.ns,
      src: "photocell",
      device: sig.timer,
      station: "finish",
    };
  }
  return {
    v: SIGNAL_EVENT_VERSION,
    op: "gate",
    id,
    ns: sig.ns,
    src: "gate",
    device: sig.timer,
    gate: ch.gate,
    state: ch.state,
  };
};

/**
 * Loads hardware tag/gate signals + immutable operator `race_events` from storage
 * and runs the exact same `reduceRaceState()` used by the browser client.
 */
export const reduceRaceStateFromStorage = async (
  race: Race,
  storage: StorageBackend,
  opts: {
    athletes?: Starter[];
    /** Include start gates by default, matching the browser's full signal replay. */
    includeGates?: boolean;
    includeFinishPhotocells?: boolean;
    includeLiveEvents?: boolean;
    includeUnpairedIdeal?: boolean;
    gateOptions?: PureGateMatchOptions;
    photocellOptions?: PurePhotocellMatchOptions;
  } = {},
): Promise<ReducedRaceState> => {
  const includeFinishPhotocells = opts.includeFinishPhotocells ?? true;
  const includeGates = opts.includeGates ?? true;
  const needGates = includeGates || includeFinishPhotocells;
  const [athletes, tagSignals, gateSignals, raceEvents] = await Promise.all([
    opts.athletes ? Promise.resolve(opts.athletes) : storage.listRaceAthletes(race.id),
    storage.listRaceTagSignals(race.id),
    needGates ? storage.listRaceGateSignals(race.id) : Promise.resolve<GateSignal[]>([]),
    storage.listRaceEvents(race.id),
  ]);

  const filteredGateSignals = includeGates
    ? gateSignals
    : gateSignals.filter(
      (g) => g.prefix[0] === 1 && g.prefix[1] === 1,
    );

  const enrichedTagSignals = supportsStartGateTagGuessing(race)
    ? await hydrateEmitElapsedCounters(race, storage, tagSignals)
    : tagSignals;
  const startDevices = dedicatedStartDevices(race);
  const events: TimeSignalEvent[] = [
    ...enrichedTagSignals.map((sig): TimeSignalEvent => {
      const passEv = timeSignalToPassEvent(sig);
      const normTimer = normalizeTimerId(sig.timer);
      if (startDevices.has(sig.timer) || startDevices.has(normTimer)) {
        return {
          v: SIGNAL_EVENT_VERSION,
          op: "start",
          id: passEv.id,
          ns: sig.ns,
          src: "emit",
          device: sig.timer,
          tag: String(sig.tag),
        };
      }
      return passEv;
    }),
    ...filteredGateSignals.map(gateSignalToGateEvent),
    ...raceEvents,
  ];

  return reduceRaceState({
    race,
    initialStarters: athletes,
    events,
    gateOptions: opts.gateOptions,
    photocellOptions: opts.photocellOptions,
    includeLiveEvents: opts.includeLiveEvents ?? false,
    includeUnpairedIdeal: opts.includeUnpairedIdeal ?? false,
  });
};
