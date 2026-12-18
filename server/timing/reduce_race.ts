import {
  formatClockMsNs,
  formatIsoDurationNs,
  formatZdtIsoNs,
} from "../helpers/fast_time.ts";
import type { GateSignal, TimeSignal } from "../kv/time_signal.ts";
import type { RaceResultRecord, StorageBackend } from "../storage/types.ts";
import type { EmitStation, Race, Starter } from "../types.ts";
import {
  computeAthleteResult,
  computePlannedStartNs,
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
  /** Preferred lower bound (ms before chip pass) prioritized ahead of earlier [-maxBeforeMs, -preferredBeforeMs) triggers. Default: 50. */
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
  signalLog: TimeSignalEvent[];
  voidedTargets: Set<string>;
  athletesById: Map<string, Starter>;
  athletes: Starter[];
  resultsByAthleteId: Map<string, RaceResultRecord>;
  auditSignalsByAthleteId: Map<string, ReducedAthleteSignal[]>;
  activeSignalCountByAthleteId: Map<string, number>;
  touchedAthleteIds: Set<string>;
  matchedPhotocellByEventId: Map<string, string>;
  liveEvents: ReducedLiveEvent[];
}

const DEFAULT_MAX_DEVIATION_MS = 5000;
const DEFAULT_PORT_STATUS = 1;
const DEFAULT_PHOTOCELL_MAX_BEFORE_MS = 200;
const DEFAULT_PHOTOCELL_MAX_AFTER_MS = 2000;
const DEFAULT_PHOTOCELL_PREFERRED_BEFORE_MS = 50;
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
export const reduceRaceState = ({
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

  // 3. Deep-copy initial starters into fresh working maps
  const athletesById = new Map<string, Starter>();
  const athletesByBib = new Map<number, Starter>();
  const tagToAthletes = new Map<string, Starter[]>();
  const touchedAthleteIds = new Set<string>();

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
    const copy: Starter = { ...a, tags: [...(a.tags ?? [])] };
    athletesById.set(copy.id, copy);
    if (copy.bib !== undefined) athletesByBib.set(copy.bib, copy);
    for (const tag of copy.tags ?? []) {
      linkTag(copy, String(tag));
    }
  }

  // 4. Pass 1a: Replay non-voided tag & flag mutations first (so retroactive chip links apply to start events too)
  const operatorStarts: TimeSignalStart[] = [];
  const attributedHardwareStarts: TimeSignalStart[] = [];
  const unattributedStartTriggers: (TimeSignalStart | TimeSignalGate)[] = [];

  for (const ev of signalLog) {
    if (voidedTargets.has(ev.id)) continue;

    if (ev.op === "tag") {
      const ath = athletesById.get(ev.athleteId);
      if (ath) {
        for (const t of ev.add ?? []) linkTag(ath, t);
        for (const t of ev.remove ?? []) unlinkTag(ath, t);
        const tagSet = new Set(ath.tags ?? []);
        for (const t of ev.add ?? []) tagSet.add(t);
        for (const t of ev.remove ?? []) tagSet.delete(t);
        ath.tags = [...tagSet];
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
      touchedAthleteIds.add(ath.id);
    }
  }
  for (const ev of attributedHardwareStarts) {
    for (const ath of resolveStartBearers(ev)) {
      if (operatorStartedIds.has(ath.id)) continue;
      ath.start = ev.ns;
      touchedAthleteIds.add(ath.id);
    }
  }

  // 5. Pass 1b: Pure start-gate matching for unattributed start triggers (`op: "start", src: "gate"` & legacy `op: "gate"`)
  if (unattributedStartTriggers.length > 0) {
    const portStatus = gateOptions?.portStatus ?? DEFAULT_PORT_STATUS;
    const allowedStations = resolveAllowedGateStations(
      race,
      gateOptions?.stationSerials,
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
        startedSet.add(best.athlete.id);
        touchedAthleteIds.add(best.athlete.id);
      }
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

      if (!isVoided) {
        touchedAthleteIds.add(athlete.id);
        b.active.push({
          tag: ev.tag ?? `manual:${athlete.id}`,
          timer: timerId,
          seq: seqBig,
          ns: nsBig,
          id: ev.id,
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
    });
    resultsByAthleteId.set(athlete.id, result);
  }

  // 7b. Pair unattributed finish photocell triggers (F1-1) with automatic Emit chip finish passes
  if (photocellOptions?.enabled !== false && finishPhotocells.length > 0) {
    const maxBeforeNs = msToNs(
      photocellOptions?.maxBeforeMs ?? DEFAULT_PHOTOCELL_MAX_BEFORE_MS,
    );
    const maxAfterNs = msToNs(
      photocellOptions?.maxAfterMs ?? DEFAULT_PHOTOCELL_MAX_AFTER_MS,
    );
    const preferredBeforeNs = msToNs(
      photocellOptions?.preferredBeforeMs ??
        DEFAULT_PHOTOCELL_PREFERRED_BEFORE_MS,
    );
    const bounceNs = msToNs(
      photocellOptions?.bounceWindowMs ?? DEFAULT_PHOTOCELL_BOUNCE_MS,
    );
    const bunchNs = msToNs(
      photocellOptions?.bunchSeparationMs ?? DEFAULT_PHOTOCELL_BUNCH_MS,
    );

    const photocellsByDevice = new Map<string, UnattributedPhotocellTrigger[]>();
    for (const pc of finishPhotocells) {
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

      const deviceNorm = normalizeTimerId(finishSig.timer);
      if (!photocellsByDevice.has(deviceNorm)) continue;

      const floorStart = result.startNs !== null ? result.startNs + 1n : 0n;
      const floorPrev = prevSplitNs !== null ? prevSplitNs + 1n : 0n;
      const minAllowedNs = floorPrev > floorStart ? floorPrev : floorStart;

      const list = chipFinishesByDevice.get(deviceNorm) ?? [];
      list.push({
        athlete,
        activeIdx,
        timerId: finishSig.timer,
        deviceNorm,
        bmNs: finishSig.ns,
        minAllowedNs,
      });
      chipFinishesByDevice.set(deviceNorm, list);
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

        const bucket = signalsByAthlete.get(fin.athlete.id)!;
        const origSig = bucket.active[fin.activeIdx];
        bucket.active[fin.activeIdx] = {
          ...origSig,
          ns: primary.ns,
        };

        // Keep audit log & live candidate in sync with the paired photocell timestamp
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

        for (const cand of bucket.liveCandidates) {
          if (cand.timerId === fin.timerId && cand.nsBig === fin.bmNs) {
            cand.nsBig = primary.ns;
            break;
          }
        }

        const updated = computeAthleteResult({
          race,
          athlete: fin.athlete,
          signals: bucket.active,
          nowIso,
        });
        resultsByAthleteId.set(fin.athlete.id, updated);
      }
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
      const seenStations = new Set<string>();
      for (const cand of bucket.liveCandidates) {
        const { ev, nsBig, dev, actor, bearersCount, station } = cand;
        if (ev.src === "emit" && startNs !== null && nsBig <= startNs) {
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
    includeGates?: boolean;
    includeFinishPhotocells?: boolean;
    includeLiveEvents?: boolean;
    includeUnpairedIdeal?: boolean;
    gateOptions?: PureGateMatchOptions;
    photocellOptions?: PurePhotocellMatchOptions;
  } = {},
): Promise<ReducedRaceState> => {
  const includeFinishPhotocells = opts.includeFinishPhotocells ?? true;
  const needGates = Boolean(opts.includeGates || includeFinishPhotocells);
  const [athletes, tagSignals, gateSignals, raceEvents] = await Promise.all([
    opts.athletes ? Promise.resolve(opts.athletes) : storage.listRaceAthletes(race.id),
    storage.listRaceTagSignals(race.id),
    needGates ? storage.listRaceGateSignals(race.id) : Promise.resolve<GateSignal[]>([]),
    storage.listRaceEvents(race.id),
  ]);

  const filteredGateSignals = opts.includeGates
    ? gateSignals
    : gateSignals.filter(
      (g) => g.prefix[0] === 1 && g.prefix[1] === 1,
    );

  const events: TimeSignalEvent[] = [
    ...tagSignals.map(timeSignalToPassEvent),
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
