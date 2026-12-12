export interface TimeSignal {
  id?: string;
  raceId?: string;
  timer: string;
  tag: string;
  ns: bigint;
  seq: bigint;
  code?: number;
}

export interface GateSignal {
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
