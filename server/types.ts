import type { SprintConfig } from "./timing/sprint_types.ts";
export interface Athlete {
  bib: number;
  gn: string;
  fn: string;
  name?: string;
  born: string;
  year?: number;
  start?: Temporal.ZonedDateTime;
  id?: string;
  startplanned: string;
  tag1: string;
  tag2: string;
  tags: Set<string>;
}

export type CompetitionType = "standard" | "ideal" | "sprint";
export type StartType = "mass" | "individual";

export const DEFAULT_RACE_SPORT = "Langrenn";
export const DEFAULT_RACE_DISCIPLINE = "Classical";

export const normalizeRaceSport = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
};

export const normalizeRaceDiscipline = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
};

export const withNormalizedRaceClassification = <T extends Race>(race: T): T => {
  const sport = normalizeRaceSport(race.sport);
  const discipline = normalizeRaceDiscipline(race.discipline);
  const next = { ...race };
  if (sport !== undefined) {
    next.sport = sport;
  } else {
    delete next.sport;
  }
  if (discipline !== undefined) {
    next.discipline = discipline;
  } else {
    delete next.discipline;
  }
  return next;
};

export interface RaceRunConfig {
  /** 1-based sequential run number (1, 2, ...). */
  run: number;
  /** Optional display label (e.g. "Run 1", "Runde 1"). */
  label?: string;
  /** Local wall-clock HH:MM[:SS] or ISO ZonedDateTime in race.active.timeZone. */
  start: string;
  /** Optional explicit window end (HH:MM[:SS] or ISO ZDT). */
  end?: string;
  /** Optional max window length in minutes from `start` (used when `end` is omitted, e.g. 14). */
  durationMinutes?: number;
  /** Optional per-run minimum elapsed seconds after `start` (overrides `timing.minElapsedSeconds`). */
  minElapsedSeconds?: number;
}

export interface StartGatePolicy {
  /** Ordered, exclusive allowlist. The first receiver with an eligible pulse wins. */
  receiverPriority: string[];
  /** Replay legacy gate-match assignments from raw pulses, without modifying them. */
  replayAutomatic: true;
}

export interface TagGuess {
  tag: string;
  reason: "startgate";
  /** Signed chip-read (or corroborated reset) minus physical gate time. BigInt ns internally. */
  diffMs: number;
  offsetMs: number;
  gateEventId: string;
  readEventId: string;
  receiver: string;
  /** Start evidence corroborated by course reads and no competing tag/bearer. */
  supported: boolean;
  applied: boolean;
  /** Absent on the original start-reader inference. */
  evidence?: "elapsed-counter";
  /** Exact reconstructed reset; strings keep audit metadata JSON-safe. */
  resetNs?: string;
  supportEventIds?: string[];
}

export interface RaceTimingConfig {
  /** On by default for individual races with one start per athlete (any number of course laps). Set false to disable provisional links in live processing and replay. */
  guessTagsFromStartGate?: boolean;
  /** Opt-in policy for reviewed receiver selection; no fixed clock correction. */
  startGate?: StartGatePolicy;
  /**
   * Public display & tie-ranking time resolution as subsecond integer fraction (ticks/sec):
   * 1 (1s), 10 (0.1s, default), 100 (0.01s), 1000 (1ms), 1e6 (1µs), 1e9 (1ns).
   */
  resolution?: number;
  /** @deprecated Legacy millisecond resolution; converted automatically if `resolution` is unset. */
  resolutionMs?: number;
  /** Minimum elapsed seconds after run/race start before a passing is valid (default: 2 for ideal, 0 for standard). */
  minElapsedSeconds?: number;
  /** Grouping bucket size in ms for Ideal-time races (default: 1000 = whole-second buckets [0..1>, [1..2>, ...). */
  bucketResolutionMs?: number;
}

export interface RaceFisMetadata {
  /** Unique FIS competition codex number. */
  codex?: string;
  discipline?: string;
  /** Technique: C (Classic), F (Free), P (Pursuit/Skiathlon), etc. */
  technique?: string;
  /** Height Difference (m). */
  hd?: number;
  /** Maximum Climb (m). */
  mc?: number;
  /** Total Climb (m). */
  tc?: number;
  airTemp?: string;
  snowTemp?: string;
  td?: string;
  tdNation?: string;
  chiefOfResults?: string;
  official?: boolean;
}

export interface SignalChunk {
  seq: number;
  name: string;
  lines: number;
  fromNs?: string;
  untilNs?: string;
  raw?: string;
  createdAt?: string;
}

export interface RaceLink {
  href: string;
  title?: string;
  hreflang?: string;
  label?: string;
}

export interface Race {
  id: string;
  eqEventId?: number;
  /**
   * Public visibility flag:
   * - omitted or `true`: public race visible to everyone and published to R2
   * - `false`: offline draft visible only to admins and operators of the race's org(s)
   */
  public?: boolean;
  /** Editable external links displayed on the race Info view. */
  links?: RaceLink[];
  /**
   * Optional per-race storage pointer:
   * - omitted or `null`: stored in the global system DB (default)
   * - `"file:./races/<id>.db"`: dedicated local SQLite file
   * - `"libsql://..."`: external Turso/libSQL database
   * - `"d1://<binding>"`: Cloudflare D1 binding
   * - `"r2://<bucket>/v0/race/<id>"`: frozen read-only R2 snapshot
   */
  dbUrl?: string | null;
  /** Immutable Emit raw-text chunk manifest stored on R2 (`v0/race/{id}/emit/{name}`). */
  signalChunks?: SignalChunk[];
  name: string;
  sport?: string;
  discipline?: string;
  where: Where;
  orgs: (Org | OrgMinimal)[];
  active: {
    from: Temporal.ZonedDateTime | string;
    until: Temporal.ZonedDateTime | Temporal.ZonedDateTimeLike | string;
    timeZone: string;
  };
  timing?: RaceTimingConfig;
  competition?: CompetitionType;
  sprint?: SprintConfig;
  startType?: StartType;
  /** Separate starts per athlete; independent of course laps (Group.rounds). */
  runs?: RaceRunConfig[];
  fis?: RaceFisMetadata;
  timers: Timer[];
  events?: RaceGroup[];
  tracks?: Track[];
  groups?: Group[];
  categories: Category[];
}

export interface Category { // aka. class
  id?: string;
  name: string;
  gender?: string;
  minage?: number;
  maxage?: number;
}

export interface RaceGroup { //
  id?: string;
  name: string;
  role: string;
  timers: Pick<Timer, "id">[][];
}

export type RaceMinimal = Omit<Race, "id">;

export interface GroupTimerSpec {
  id?: string;
  name: string;
  rule?: string;
  role: string;
  ids: string[];
  km?: number;
}

export interface Group {
  name: string;
  track?: number;
  /** Laps around the course, not separate starts. */
  rounds?: number;
  timers?: GroupTimerSpec[];
}

export interface Org {
  id: string;
  name: string;
  country: string;
  adm1: string;
  adm2: string;
  venues: Venue[];
  /** Normalized lowercase emails of users with operator rights for this organization. */
  operators?: string[];
}

export type OrgMinimal = Pick<Org, "name" | "country">;

export type StarterStatusFlag = "DNS" | "DNF" | "DSQ" | "LPD" | "FIN";

export interface Starter {
  /** Derived suggestions/provisional links; never part of the registered startlist. */
  tagGuesses?: TagGuess[];
  /** Unidentified racer admitted after CLI course/start review; all chips share one rank. */
  unknownBib?: {
    tags: string[];
    source: "nt tag unknown-bibs" | "nt tag racing-chips";
    startSource: "gate+chip" | "gate-inferred" | "chip" | "estimated" | "operator";
  };
  id: string;
  type?: "athlete";
  bib?: number;
  gn: string;
  fn: string;
  club?: string;
  team?: string;
  born?: string;
  gender: string;
  country?: string;
  startplanned: string; //hh:mm:ss
  start?: bigint;
  finish?: bigint;
  status?: StarterStatusFlag;
  cat: string;
  group?: string;
  tag1?: string;
  tag2?: string;
  year?: number;
  tags: string[];
}

export interface Venue {
  id?: string;
  name: string;
}

export interface Where {
  venue: Venue;
}

export interface Timer {
  id: string;
  type: string;
  name?: string;
  role: "finish" | "start" | "pass";
  via: string;
  required?: true | false | undefined;
}

export interface EmitStation extends Timer {
  type: "emit";
  serial: number;
  code: number;
}

export interface Track {
  id: string;
  name?: string;
  length?: number;
  timers?: number[];
}
