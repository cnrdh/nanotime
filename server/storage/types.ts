import type { EmitIncident } from "../ingest/emit/types.ts";
import type { GateSignal, TimeSignal } from "../kv/time_signal.ts";
import type { RaceSignalEvent } from "../timing/signal_event.ts";
import type { Org, Race, SignalChunk, Starter } from "../types.ts";

export interface EmitIncidentRecord {
  unitId: number;
  year: number;
  month: number;
  day: number;
  id: number;
  incidentNumber: number;
  postCode: number;
  messageType: string;
  originalMessage: string;
  serverTimeStamp: string;
  incidentTimeStamp?: string | null;
  transponderNumber?: number;
}

export interface PollCheckpoint {
  serial: number;
  nextRequest: string;
  nextSet?: string;
  lastIncidentId?: number;
  lastIncidentNumber?: number;
  updatedAt: string;
  /** Latest completely processed Emit server timestamp, independent of station clocks. */
  latestServerTimeStamp?: string;
  /** Public snapshots must be repaired before acknowledging this ingest cursor. */
  publicationPending?: boolean;
  /** Raw signals are durable, but derived results may need rebuilding after interruption. */
  resultsPending?: boolean;
}

export interface RacePassRecord {
  id?: string;
  name: string;
  role: string;
  rule?: string;
  km?: number;
  timer?: string;
  tag?: string;
  ns?: bigint;
  elapsedIso: string | null;
}

export interface RaceRunResultRecord {
  run: number;
  label?: string;
  startNs: bigint;
  finishNs: bigint | null;
  usedNs: bigint | null;
  usedDurationIso: string | null;
  timer?: string;
  tag?: string;
  passes: RacePassRecord[];
}

export interface IdealRunDetail {
  run: number;
  ms: number;
  used: string;
  when: string;
  finishClock: string;
  ns: string;
  eventId?: string;
}

export interface IdealResultSummary {
  diffMs: number;
  diffFormatted: string;
  bucketSeconds: number;
  rank: number | null;
  run1: IdealRunDetail;
  run2: IdealRunDetail;
}

export interface RaceResultRecord {
  raceId: string;
  athleteId: string;
  bib?: number;
  startNs: bigint | null;
  startSource: "gate" | "planned" | "none";
  finishNs: bigint | null;
  usedNs: bigint | null;
  usedDurationIso: string | null;
  status: "FIN" | "STARTED" | "DNS" | "DNF" | "DSQ" | "LPD" | "UNKNOWN";
  passes: RacePassRecord[];
  runs?: RaceRunResultRecord[];
  ideal?: IdealResultSummary;
  updatedAt: string;
}

export interface StorageBackend {
  /**
   * Optional isolate-scoped cache identity (e.g. underlying `D1Database` binding)
   * so per-request `StorageBackend` wrappers share resolved read-only chunk caches
   * without sharing cross-request in-flight I/O promises.
   */
  readonly cacheKey?: object;

  // Orgs
  getOrg(id: string): Promise<Org | null>;
  saveOrg(org: Org): Promise<void>;
  listOrgs(): Promise<Org[]>;

  // Races
  saveRace(race: Race): Promise<void>;
  getRace(raceId: string): Promise<Race | null>;
  listRaces(opts?: { limit?: number; reverse?: boolean }): Promise<Race[]>;
  deleteRace(raceId: string): Promise<Race | null>;

  // Starters
  saveRaceAthlete(raceId: string, starter: Starter): Promise<void>;
  saveRaceAthletes(raceId: string, starters: Starter[]): Promise<number>;
  getRaceAthlete(raceId: string, athleteId: string): Promise<Starter | null>;
  listRaceAthletes(raceId: string, athleteId?: string): Promise<Starter[]>;
  deleteRaceAthlete(raceId: string, athleteId: string): Promise<boolean>;

  // Incidents (Idempotent)
  saveIncident(incident: EmitIncident): Promise<{ inserted: boolean }>;
  saveIncidents?(incidents: EmitIncident[]): Promise<{ inserted: boolean }[]>;
  hasIncident(
    unitId: number,
    serverTimeStamp: string,
    incidentId: number,
  ): Promise<boolean>;
  listIncidentsOfDay(params: {
    serial: number;
    year: number;
    month: number;
    day: number;
  }): Promise<EmitIncidentRecord[]>;

  // Checkpoints
  getPollCheckpoint(serial: number, scope?: string): Promise<PollCheckpoint | null>;
  savePollCheckpoint(checkpoint: PollCheckpoint, scope?: string): Promise<void>;

  // Signals (Idempotent)
  saveRaceTagSignal(
    signal: TimeSignal & { raceId: string },
  ): Promise<{ inserted: boolean }>;
  saveRaceTagSignals?(signals: (TimeSignal & { raceId: string })[]): Promise<{ inserted: boolean }[]>;
  listRaceTagSignals(raceId: string, tag?: string): Promise<TimeSignal[]>;
  saveRaceGateSignal(
    signal: GateSignal & { raceId: string },
  ): Promise<{ inserted: boolean }>;
  saveRaceGateSignals?(signals: (GateSignal & { raceId: string })[]): Promise<{ inserted: boolean }[]>;
  listRaceGateSignals(raceId: string): Promise<GateSignal[]>;
  updateRaceGateSignalMatch(
    raceId: string,
    timer: string,
    signalId: string,
    match: { athleteId: string; deviationNs: bigint } | null,
  ): Promise<void>;
  updateRaceGateSignalMatches?(
    raceId: string,
    updates: Array<{
      timer: string;
      signalId: string;
      match: { athleteId: string; deviationNs: bigint } | null;
    }>,
  ): Promise<void>;

  // Results & Watch
  saveRaceResult(result: RaceResultRecord): Promise<void>;
  saveRaceResults?(results: RaceResultRecord[]): Promise<void>;
  listRaceResults(raceId: string): Promise<RaceResultRecord[]>;
  getRaceSignalCursor(raceId: string): Promise<number>;
  watchRace(
    raceId: string,
    onChange: () => void,
    signal?: AbortSignal,
  ): Promise<void>;

  // Signal chunks (immutable R2 raw + interpreted signal manifest)
  appendRaceSignalChunk(
    raceId: string,
    chunk: Omit<SignalChunk, "seq">,
  ): Promise<SignalChunk>;
  replaceRaceSignalChunks(raceId: string, chunks: SignalChunk[]): Promise<void>;
  listRaceSignalChunks(raceId: string, afterSeq?: number): Promise<SignalChunk[]>;

  // Immutable operator/camera/manual/external events (blame + replay)
  saveRaceEvent(raceId: string, event: RaceSignalEvent): Promise<{ inserted: boolean }>;
  saveRaceEvents?(raceId: string, events: RaceSignalEvent[]): Promise<{ inserted: boolean }[]>;
  listRaceEvents(raceId: string): Promise<RaceSignalEvent[]>;

  // Lifecycle
  close(): Promise<void>;
}
