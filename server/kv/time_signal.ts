import type { SignalSource } from "../timing/signal_event.ts";

/**
 * Legacy Emit-shaped hardware storage records used by `race_tag_signals` /
 * `race_gate_signals` tables and `computeAthleteResult()`.
 *
 * For the generic v:0 event-log signal interfaces (`TimeSignalEvent`,
 * `TimeSignalStart`, `TimeSignalPass`, `TimeSignalGate`, `TimeSignalTag`, etc.),
 * see `server/timing/signal_event.ts`.
 */
export interface LegacyTagSignal {
  id?: string;
  raceId?: string;
  timer: string;
  tag: string;
  ns: bigint;
  seq: bigint;
  /** Chip elapsed counter, independent of the receiver clock. */
  elapsedNs?: bigint;
  code?: number;
  /** Event provenance when reduced from the signal log (e.g. "emit", "operator", "camera"). */
  src?: SignalSource;
}

export interface LegacyGateSignal {
  id: string;
  raceId?: string;
  timer: string;
  prefix: [number, number]; // [g, s]: g=0 start, g=1 finish; s=1 short-circuited
  ns: bigint;
  code: number;
  seq: bigint;
  matchedAthleteId?: string;
  deviationNs?: bigint;
}

export type TimeSignal = LegacyTagSignal;
export type GateSignal = LegacyGateSignal;
