import type { Race, Starter } from "../../server/types.ts";
import {
  isOperatorSource,
  type RaceSignalEvent,
  resolveGateChannel,
} from "../../server/timing/signal_event.ts";

export type DebugLogLevel = "error" | "warn" | "info" | "debug";

export const DEBUG_LOG_LEVELS: readonly DebugLogLevel[] = [
  "error",
  "warn",
  "info",
  "debug",
];

export const DEBUG_LOG_LEVEL_RANK: Record<DebugLogLevel, number> = {
  error: 40,
  warn: 30,
  info: 20,
  debug: 10,
};

export const meetsLogLevel = (
  level: DebugLogLevel,
  minLevel: DebugLogLevel,
): boolean => DEBUG_LOG_LEVEL_RANK[level] >= DEBUG_LOG_LEVEL_RANK[minLevel];

export type DebugPhase =
  | "before"
  | "after"
  | "start"
  | "pass"
  | "finish"
  | "unknown-chip"
  | "gate"
  | "invalid"
  | "edit";

export interface RaceWindowNs {
  fromNs: bigint | null;
  untilNs: bigint | null;
}

export const resolveRaceWindowNs = (race: Partial<Race>): RaceWindowNs => {
  let fromNs: bigint | null = null;
  let untilNs: bigint | null = null;
  const tz = race.active?.timeZone || "Europe/Oslo";
  try {
    if (race.active?.from) {
      fromNs = Temporal.ZonedDateTime.from(String(race.active.from))
        .withTimeZone(tz)
        .epochNanoseconds;
    }
  } catch {
    fromNs = null;
  }
  try {
    if (race.active?.until) {
      const parsedUntil = Temporal.ZonedDateTime.from(String(race.active.until))
        .withTimeZone(tz)
        .epochNanoseconds;
      if (fromNs === null || parsedUntil > fromNs) {
        untilNs = parsedUntil;
      }
    }
  } catch {
    untilNs = null;
  }
  return { fromNs, untilNs };
};

export interface DebugClassification {
  phase: DebugPhase;
  level: DebugLogLevel;
  deltaMs: number | null;
  used: string | null;
}

export interface ClassifyDebugEventParams {
  event: RaceSignalEvent;
  nsBig: bigint;
  window: RaceWindowNs;
  athlete: Starter | null;
  athleteStartNs: bigint | null;
  athleteFinishNs: bigint | null;
  stationRole: string;
}

/**
 * Classifies any signal event into a Debug `phase` and `level`:
 * - `before` / `after` applies to ALL message types (gates, passes, unknown chips, raw)
 *   relative to the race active window (`race.active.from` .. `race.active.until`) AND
 *   relative to an identified athlete's own start/finish timestamps — all at `debug` level.
 * - `error`: malformed `raw` or `unknown-chip` during the active race window.
 * - `warn`: unmatched gate `closed` trigger during the active race window.
 * - `info`: normal in-race timing events (`finish`, `pass`, matched `gate`, operator `edit`).
 * - `debug`: `before`, `after`, and routine unmatched gate `open` releases.
 */
export const classifyDebugEvent = ({
  event: ev,
  nsBig,
  window,
  athlete,
  athleteStartNs,
  athleteFinishNs,
  stationRole,
}: ClassifyDebugEventParams): DebugClassification => {
  const isBeforeRace = window.fromNs !== null && nsBig < window.fromNs;
  const isAfterRace = window.untilNs !== null && nsBig > window.untilNs;
  const raceWindowDeltaMs = isBeforeRace && window.fromNs !== null
    ? Number(nsBig - window.fromNs) / 1_000_000
    : isAfterRace && window.untilNs !== null
    ? Number(nsBig - window.untilNs) / 1_000_000
    : null;

  if (ev.op === "start") {
    const startDeltaMs = athleteStartNs !== null
      ? Number(nsBig - athleteStartNs) / 1_000_000
      : null;
    if (isOperatorSource(ev.src)) {
      return {
        phase: "start",
        level: "info",
        deltaMs: startDeltaMs,
        used: null,
      };
    }
    if (athlete) {
      return {
        phase: "start",
        level: "info",
        deltaMs: startDeltaMs,
        used: null,
      };
    }
    if (isBeforeRace) {
      return {
        phase: "before",
        level: "debug",
        deltaMs: raceWindowDeltaMs,
        used: null,
      };
    }
    if (isAfterRace) {
      return {
        phase: "after",
        level: "debug",
        deltaMs: raceWindowDeltaMs,
        used: null,
      };
    }
    if (ev.tag) {
      return {
        phase: "unknown-chip",
        level: "error",
        deltaMs: null,
        used: null,
      };
    }
    return {
      phase: "start",
      level: "warn",
      deltaMs: null,
      used: null,
    };
  }

  if (ev.op === "gate") {
    if (athlete) {
      return {
        phase: "start",
        level: "info",
        deltaMs: athleteStartNs !== null
          ? Number(nsBig - athleteStartNs) / 1_000_000
          : null,
        used: null,
      };
    }
    if (isBeforeRace) {
      return {
        phase: "before",
        level: "debug",
        deltaMs: raceWindowDeltaMs,
        used: null,
      };
    }
    if (isAfterRace) {
      return {
        phase: "after",
        level: "debug",
        deltaMs: raceWindowDeltaMs,
        used: null,
      };
    }
    const ch = resolveGateChannel(ev);
    if (ch.gate === "start" && ch.state === "trigger") {
      return {
        phase: "start",
        level: "warn",
        deltaMs: null,
        used: null,
      };
    }
    return {
      phase: "gate",
      level: "debug",
      deltaMs: null,
      used: null,
    };
  }

  if (ev.op === "pass") {
    if (!athlete) {
      if (isBeforeRace) {
        return {
          phase: "before",
          level: "debug",
          deltaMs: raceWindowDeltaMs,
          used: null,
        };
      }
      if (isAfterRace) {
        return {
          phase: "after",
          level: "debug",
          deltaMs: raceWindowDeltaMs,
          used: null,
        };
      }
      return {
        phase: "unknown-chip",
        level: "error",
        deltaMs: null,
        used: null,
      };
    }

    if (ev.src === "emit" && athleteStartNs !== null && nsBig <= athleteStartNs) {
      return {
        phase: "before",
        level: "debug",
        deltaMs: Number(nsBig - athleteStartNs) / 1_000_000,
        used: null,
      };
    }
    if (ev.src === "emit" && athleteFinishNs !== null && nsBig > athleteFinishNs) {
      return {
        phase: "after",
        level: "debug",
        deltaMs: Number(nsBig - athleteFinishNs) / 1_000_000,
        used: null,
      };
    }
    if (ev.src === "emit" && isBeforeRace && athleteStartNs === null) {
      return {
        phase: "before",
        level: "debug",
        deltaMs: raceWindowDeltaMs,
        used: null,
      };
    }
    if (ev.src === "emit" && isAfterRace && athleteFinishNs === null) {
      return {
        phase: "after",
        level: "debug",
        deltaMs: raceWindowDeltaMs,
        used: null,
      };
    }

    const deltaMs = athleteStartNs !== null
      ? Number(nsBig - athleteStartNs) / 1_000_000
      : null;
    const used = athleteStartNs !== null && nsBig >= athleteStartNs
      ? Temporal.Instant.fromEpochNanoseconds(athleteStartNs)
        .until(Temporal.Instant.fromEpochNanoseconds(nsBig), {
          largestUnit: "hours",
        })
        .toString()
      : null;

    return {
      phase: stationRole === "finish" ? "finish" : "pass",
      level: "info",
      deltaMs,
      used,
    };
  }

  if (ev.op === "raw") {
    if (isBeforeRace) {
      return {
        phase: "before",
        level: "debug",
        deltaMs: raceWindowDeltaMs,
        used: null,
      };
    }
    if (isAfterRace) {
      return {
        phase: "after",
        level: "debug",
        deltaMs: raceWindowDeltaMs,
        used: null,
      };
    }
    return {
      phase: "invalid",
      level: "error",
      deltaMs: null,
      used: null,
    };
  }

  return {
    phase: "edit",
    level: "info",
    deltaMs: null,
    used: null,
  };
};
