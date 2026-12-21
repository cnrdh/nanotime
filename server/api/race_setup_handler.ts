import { parseSprintConfig, validateSprintRace, updateSprintHeatStart, updateSprintQualification, updateSprintFinishOrder, updateSprintHeatSchedule } from "../timing/sprint_config.ts";
import { isStartGateTagGuessingEnabled } from "../timing/tag_guess.ts";
import { recomputeRaceResults } from "../timing/engine.ts";
import type { Context } from "hono";
import {
  deleteRaceSnapshots,
  publishRaceSnapshots,
  type RaceSnapshotKind,
  type R2BucketLike,
} from "../storage/r2_snapshots.ts";
import type { StorageBackend } from "../storage/types.ts";
import {
  type CompetitionType,
  type EmitStation,
  type Group,
  type GroupTimerSpec,
  type Race,
  type RaceFisMetadata,
  type RaceLink,
  type RaceRunConfig,
  type RaceTimingConfig,
  type StartType,
  type Timer,
  type Where,
  withNormalizedRaceClassification,
} from "../types.ts";
import {
  assertSameOriginMutation,
  type AuthConfig,
  canOperateRace,
  isRacePublic,
  isValidRaceId,
  readJsonBodyBounded,
  readSessionUser,
} from "./auth.ts";
import { invalidateDualChunkCache } from "./signal_chunks_handler.ts";
import { getRaceLifecycleStatus } from "../storage/signal_chunks.ts";
import {
  type RaceLiveNotifier,
  safeNotify,
} from "../durable_objects/nanotime_race.ts";

const MAX_BODY_BYTES = 65_536;
const MAX_NAME_LEN = 160;
const MAX_CLASSIFICATION_LEN = 64;
const VALID_RESOLUTIONS = [
  1,
  10,
  100,
  1_000,
  10_000,
  100_000,
  1_000_000,
  10_000_000,
  100_000_000,
  1_000_000_000,
] as const;
const VALID_RESOLUTION_SET = new Set<number>(VALID_RESOLUTIONS);

const LOCAL_ISO_DT_RE =
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?$/;
const PLAIN_CLOCK_RE = /^\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?$/;

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValidationError";
  }
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const parseTimerRole = (
  raw: unknown,
  label: string,
): Timer["role"] => {
  if (typeof raw !== "string") {
    throw new ValidationError(`${label} role must be start, pass, or finish`);
  }
  switch (raw) {
    case "start":
    case "pass":
    case "finish":
      return raw;
    default:
      throw new ValidationError(
        `${label} role must be one of "start", "pass", or "finish"`,
      );
  }
};

const assertValidTimeZone = (raw: unknown): string => {
  if (typeof raw !== "string") {
    throw new ValidationError("active.timeZone must be a valid IANA time zone");
  }
  const tz = raw.trim();
  if (!tz || /^[+-]\d/.test(tz)) {
    throw new ValidationError("active.timeZone must be a valid IANA time zone");
  }
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    Temporal.PlainDateTime.from("2026-01-01T00:00:00").toZonedDateTime(tz);
    return tz;
  } catch {
    throw new ValidationError(`Invalid IANA time zone: ${tz}`);
  }
};

const parseZonedInput = (
  raw: unknown,
  timeZone: string,
  field: string,
): Temporal.ZonedDateTime => {
  if (typeof raw !== "string") {
    throw new ValidationError(`active.${field} must be a date-time string`);
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new ValidationError(`active.${field} is required`);
  }
  try {
    if (trimmed.includes("[")) {
      return Temporal.ZonedDateTime.from(trimmed).withTimeZone(timeZone);
    }
    if (/(?:[Zz]|[+-]\d{2}:?\d{2})$/.test(trimmed)) {
      return Temporal.Instant.from(trimmed).toZonedDateTimeISO(timeZone);
    }
    if (!LOCAL_ISO_DT_RE.test(trimmed)) {
      throw new ValidationError(`Invalid active.${field} date-time`);
    }
    const normalized = trimmed.replace(" ", "T");
    return Temporal.PlainDateTime.from(normalized).toZonedDateTime(timeZone);
  } catch (err) {
    if (err instanceof ValidationError) throw err;
    throw new ValidationError(`Invalid active.${field} date-time`);
  }
};

const toZonedString = (
  val:
    | Temporal.ZonedDateTime
    | Temporal.ZonedDateTimeLike
    | string
    | undefined,
  timeZone: string,
): string => {
  if (!val) return "";
  if (typeof val === "string") {
    return val;
  }
  if (val instanceof Temporal.ZonedDateTime) {
    return val.toString();
  }
  return Temporal.ZonedDateTime.from({
    ...val,
    timeZone: val.timeZone ?? timeZone,
  }).toString();
};

export const serializeRaceForApi = (race: Race): Record<string, unknown> => {
  const timeZone = race.active?.timeZone || "Europe/Oslo";
  return {
    ...withNormalizedRaceClassification(race),
    active: {
      from: toZonedString(race.active?.from, timeZone),
      until: toZonedString(race.active?.until, timeZone),
      timeZone,
    },
  };
};

const parseWhereUpdate = (
  raw: unknown,
  currentWhere: Where | undefined,
): Where => {
  if (!isPlainObject(raw)) {
    throw new ValidationError("where must be an object");
  }
  const baseVenue = currentWhere?.venue ?? { name: "" };
  if (!("venue" in raw) || raw.venue === undefined) {
    return {
      ...currentWhere,
      venue: { ...baseVenue },
    };
  }
  if (!isPlainObject(raw.venue)) {
    throw new ValidationError("where.venue must be an object");
  }
  const v = raw.venue;
  let venueName = baseVenue.name ?? "";
  if (v.name !== undefined) {
    if (typeof v.name !== "string") {
      throw new ValidationError("where.venue.name must be a string");
    }
    venueName = v.name.trim();
    if (venueName.length > MAX_NAME_LEN) {
      throw new ValidationError(
        `where.venue.name must be at most ${MAX_NAME_LEN} characters`,
      );
    }
  }
  let venueId = baseVenue.id;
  if ("id" in v) {
    if (v.id === null || v.id === undefined) {
      venueId = undefined;
    } else if (typeof v.id === "string") {
      const trimmedId = v.id.trim();
      venueId = trimmedId || undefined;
    } else {
      throw new ValidationError("where.venue.id must be a string");
    }
  }
  return {
    ...currentWhere,
    venue: {
      ...(venueId ? { id: venueId } : {}),
      name: venueName,
    },
  };
};

export const parseTimingUpdate = (
  raw: unknown,
  currentTiming: RaceTimingConfig | undefined,
): RaceTimingConfig | undefined => {
  if (raw === null) {
    return undefined;
  }
  if (!isPlainObject(raw)) {
    throw new ValidationError("timing must be an object or null");
  }
  const next: RaceTimingConfig = {};
  // Settings patches must retain the reviewed receiver policy.
  if (currentTiming?.startGate) next.startGate = currentTiming.startGate;
  if (currentTiming?.guessTagsFromStartGate !== undefined) next.guessTagsFromStartGate = currentTiming.guessTagsFromStartGate;
  if ("guessTagsFromStartGate" in raw) {
    if (typeof raw.guessTagsFromStartGate !== "boolean") throw new ValidationError("timing.guessTagsFromStartGate must be a boolean");
    next.guessTagsFromStartGate = raw.guessTagsFromStartGate;
  }
  if (currentTiming?.resolution !== undefined) {
    next.resolution = currentTiming.resolution;
  }
  if (currentTiming?.minElapsedSeconds !== undefined) {
    next.minElapsedSeconds = currentTiming.minElapsedSeconds;
  }
  if (currentTiming?.bucketResolutionMs !== undefined) {
    next.bucketResolutionMs = currentTiming.bucketResolutionMs;
  }

  if ("resolution" in raw) {
    const res = raw.resolution;
    if (res === null || res === undefined) {
      delete next.resolution;
    } else if (
      typeof res !== "number" ||
      !Number.isInteger(res) ||
      !VALID_RESOLUTION_SET.has(res)
    ) {
      throw new ValidationError(
        "timing.resolution must be one of 1, 10, 100, 1000, 10000, 100000, 1000000, 10000000, 100000000, 1000000000",
      );
    } else {
      next.resolution = res;
    }
  }

  if ("minElapsedSeconds" in raw) {
    const val = raw.minElapsedSeconds;
    if (val === null || val === undefined) {
      delete next.minElapsedSeconds;
    } else if (typeof val !== "number" || !Number.isFinite(val) || val < 0) {
      throw new ValidationError(
        "timing.minElapsedSeconds must be a finite number >= 0",
      );
    } else {
      next.minElapsedSeconds = val;
    }
  }

  if ("bucketResolutionMs" in raw) {
    const val = raw.bucketResolutionMs;
    if (val === null || val === undefined) {
      delete next.bucketResolutionMs;
    } else if (
      typeof val !== "number" ||
      !Number.isSafeInteger(val) ||
      val < 1
    ) {
      throw new ValidationError(
        "timing.bucketResolutionMs must be a safe integer >= 1",
      );
    } else {
      next.bucketResolutionMs = val;
    }
  }

  return Object.keys(next).length > 0 ? next : undefined;
};

const parseClassificationUpdate = (
  raw: unknown,
  field: "sport" | "discipline",
): string | undefined => {
  if (raw === null) {
    return undefined;
  }
  if (typeof raw !== "string") {
    throw new ValidationError(`${field} must be a string or null`);
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_CLASSIFICATION_LEN) {
    throw new ValidationError(
      `${field} must be 1-${MAX_CLASSIFICATION_LEN} characters`,
    );
  }
  return trimmed;
};

export const parseSportUpdate = (raw: unknown): string | undefined =>
  parseClassificationUpdate(raw, "sport");

export const parseDisciplineUpdate = (raw: unknown): string | undefined =>
  parseClassificationUpdate(raw, "discipline");

export const parseCompetitionUpdate = (
  raw: unknown,
): CompetitionType | undefined => {
  if (raw === null) {
    return undefined;
  }
  if (typeof raw !== "string") {
    throw new ValidationError('competition must be "standard", "ideal" or "sprint"');
  }
  switch (raw.trim()) {
    case "sprint":
      return "sprint";
    case "standard":
      return "standard";
    case "ideal":
      return "ideal";
    default:
      throw new ValidationError('competition must be "standard", "ideal" or "sprint"');
  }
};

export const parseStartTypeUpdate = (raw: unknown): StartType | undefined => {
  if (raw === null) {
    return undefined;
  }
  if (typeof raw !== "string") {
    throw new ValidationError('startType must be "mass" or "individual"');
  }
  switch (raw.trim()) {
    case "mass":
      return "mass";
    case "individual":
      return "individual";
    default:
      throw new ValidationError('startType must be "mass" or "individual"');
  }
};

const toActiveZonedDateTime = (
  val:
    | Temporal.ZonedDateTime
    | Temporal.ZonedDateTimeLike
    | string
    | undefined,
  timeZone: string,
): Temporal.ZonedDateTime | null => {
  if (!val) return null;
  try {
    if (val instanceof Temporal.ZonedDateTime) {
      return val.withTimeZone(timeZone);
    }
    if (typeof val === "string") {
      return parseZonedInput(val, timeZone, "from");
    }
    return Temporal.ZonedDateTime.from({
      ...val,
      timeZone: val.timeZone ?? timeZone,
    }).withTimeZone(timeZone);
  } catch {
    return null;
  }
};

const resolveRunTimeNs = (
  raw: unknown,
  active: Race["active"] | undefined,
  field: string,
): { value: string; ns: bigint } => {
  if (typeof raw !== "string") {
    throw new ValidationError(
      `${field} must be a HH:MM[:SS] time or ISO date-time string`,
    );
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new ValidationError(`${field} is required`);
  }
  const timeZone = active?.timeZone || "Europe/Oslo";

  if (PLAIN_CLOCK_RE.test(trimmed)) {
    let plainTime: Temporal.PlainTime;
    try {
      plainTime = Temporal.PlainTime.from(trimmed);
    } catch {
      throw new ValidationError(
        `${field} must be a valid HH:MM[:SS] time or ISO date-time string`,
      );
    }

    const fromZdt = toActiveZonedDateTime(active?.from, timeZone);
    if (!fromZdt) {
      const today = Temporal.Now.plainDateISO(timeZone);
      return {
        value: trimmed,
        ns: today.toZonedDateTime({ timeZone, plainTime }).epochNanoseconds,
      };
    }
    const untilZdt = toActiveZonedDateTime(active?.until, timeZone) ?? fromZdt;
    const fromDate = fromZdt.toPlainDate();
    const untilDate = Temporal.PlainDate.compare(
        untilZdt.toPlainDate(),
        fromDate,
      ) >= 0
      ? untilZdt.toPlainDate()
      : fromDate;

    const candidates: bigint[] = [];
    let cursor = fromDate;
    let guard = 0;
    while (Temporal.PlainDate.compare(cursor, untilDate) <= 0 && guard < 3650) {
      candidates.push(
        cursor.toZonedDateTime({ timeZone, plainTime }).epochNanoseconds,
      );
      cursor = cursor.add({ days: 1 });
      guard += 1;
    }

    const fromNs = fromZdt.epochNanoseconds;
    const untilNs = untilZdt.epochNanoseconds;
    if (untilNs > fromNs) {
      const inWindow = candidates.find((ns) => ns >= fromNs && ns <= untilNs);
      if (inWindow !== undefined) {
        return { value: trimmed, ns: inWindow };
      }
    }
    const atOrAfterFrom = candidates.find((ns) => ns >= fromNs);
    return {
      value: trimmed,
      ns: atOrAfterFrom ?? candidates[0],
    };
  }

  try {
    if (trimmed.includes("[")) {
      return {
        value: trimmed,
        ns: Temporal.ZonedDateTime.from(trimmed).withTimeZone(timeZone)
          .epochNanoseconds,
      };
    }
    if (/(?:[Zz]|[+-]\d{2}:?\d{2})$/.test(trimmed)) {
      return {
        value: trimmed,
        ns: Temporal.Instant.from(trimmed).epochNanoseconds,
      };
    }
    if (!LOCAL_ISO_DT_RE.test(trimmed)) {
      throw new ValidationError(
        `${field} must be a valid HH:MM[:SS] time or ISO date-time string`,
      );
    }
    const normalized = trimmed.replace(" ", "T");
    return {
      value: trimmed,
      ns: Temporal.PlainDateTime.from(normalized).toZonedDateTime(timeZone)
        .epochNanoseconds,
    };
  } catch (err) {
    if (err instanceof ValidationError) throw err;
    throw new ValidationError(
      `${field} must be a valid HH:MM[:SS] time or ISO date-time string`,
    );
  }
};

export const parseRunsUpdate = (
  raw: unknown,
  active?: Race["active"],
): RaceRunConfig[] | undefined => {
  if (raw === null) {
    return undefined;
  }
  if (!Array.isArray(raw)) {
    throw new ValidationError("runs must be an array or null");
  }

  const resolvedWindows: { startNs: bigint; endNs: bigint | null }[] = [];
  const runs = raw.map((item, idx): RaceRunConfig => {
    if (!isPlainObject(item)) {
      throw new ValidationError(`runs[${idx}] must be an object`);
    }

    let runNum = idx + 1;
    if (item.run !== undefined && item.run !== null) {
      if (
        typeof item.run !== "number" ||
        !Number.isSafeInteger(item.run) ||
        item.run < 1
      ) {
        throw new ValidationError(
          `runs[${idx}].run must be a positive integer`,
        );
      }
      if (item.run !== idx + 1) {
        throw new ValidationError(
          `runs[${idx}].run must be sequential (expected ${idx + 1}, got ${item.run})`,
        );
      }
      runNum = item.run;
    }

    const startParsed = resolveRunTimeNs(
      item.start,
      active,
      `runs[${idx}].start`,
    );

    const runCfg: RaceRunConfig = {
      run: runNum,
      start: startParsed.value,
    };

    if (item.label !== undefined && item.label !== null) {
      if (typeof item.label !== "string") {
        throw new ValidationError(`runs[${idx}].label must be a string`);
      }
      const label = item.label.trim();
      if (label.length > MAX_NAME_LEN) {
        throw new ValidationError(
          `runs[${idx}].label must be at most ${MAX_NAME_LEN} characters`,
        );
      }
      if (label) {
        runCfg.label = label;
      }
    }

    let explicitEndNs: bigint | null = null;
    if (item.end !== undefined && item.end !== null) {
      const endParsed = resolveRunTimeNs(
        item.end,
        active,
        `runs[${idx}].end`,
      );
      if (endParsed.ns < startParsed.ns) {
        throw new ValidationError(
          `runs[${idx}].end must be >= runs[${idx}].start`,
        );
      }
      runCfg.end = endParsed.value;
      explicitEndNs = endParsed.ns;
    }

    if (item.durationMinutes !== undefined && item.durationMinutes !== null) {
      if (
        typeof item.durationMinutes !== "number" ||
        !Number.isFinite(item.durationMinutes) ||
        item.durationMinutes <= 0
      ) {
        throw new ValidationError(
          `runs[${idx}].durationMinutes must be a finite number > 0`,
        );
      }
      runCfg.durationMinutes = item.durationMinutes;
    }

    if (item.minElapsedSeconds !== undefined && item.minElapsedSeconds !== null) {
      if (
        typeof item.minElapsedSeconds !== "number" ||
        !Number.isFinite(item.minElapsedSeconds) ||
        item.minElapsedSeconds < 0
      ) {
        throw new ValidationError(
          `runs[${idx}].minElapsedSeconds must be a finite number >= 0`,
        );
      }
      runCfg.minElapsedSeconds = item.minElapsedSeconds;
    }

    const windowEndNs = explicitEndNs !== null
      ? explicitEndNs
      : runCfg.durationMinutes !== undefined
      ? startParsed.ns +
        BigInt(Math.round(runCfg.durationMinutes * 60_000)) * 1_000_000n
      : null;

    if (idx > 0) {
      const prev = resolvedWindows[idx - 1];
      if (startParsed.ns <= prev.startNs) {
        throw new ValidationError(
          `runs[${idx}].start must be strictly after runs[${idx - 1}].start`,
        );
      }
      if (prev.endNs !== null && prev.endNs > startParsed.ns) {
        throw new ValidationError(
          `runs[${idx - 1}] window must end at or before runs[${idx}].start`,
        );
      }
    }

    resolvedWindows.push({ startNs: startParsed.ns, endNs: windowEndNs });
    return runCfg;
  });

  return runs;
};

const parseGroupsUpdate = (raw: unknown): Group[] => {
  if (!Array.isArray(raw)) {
    throw new ValidationError("groups must be an array");
  }
  return raw.map((item, idx): Group => {
    if (!isPlainObject(item)) {
      throw new ValidationError(`groups[${idx}] must be an object`);
    }
    if (typeof item.name !== "string" || !item.name.trim()) {
      throw new ValidationError(`groups[${idx}].name is required`);
    }
    const name = item.name.trim();
    if (name.length > MAX_NAME_LEN) {
      throw new ValidationError(
        `groups[${idx}].name must be at most ${MAX_NAME_LEN} characters`,
      );
    }

    const group: Group = { name };

    if (item.track !== undefined && item.track !== null) {
      if (
        typeof item.track !== "number" ||
        !Number.isInteger(item.track) ||
        item.track < 0
      ) {
        throw new ValidationError(
          `groups[${idx}].track must be a non-negative integer`,
        );
      }
      group.track = item.track;
    }

    if (item.rounds !== undefined && item.rounds !== null) {
      if (
        typeof item.rounds !== "number" ||
        !Number.isInteger(item.rounds) ||
        item.rounds < 1
      ) {
        throw new ValidationError(
          `groups[${idx}].rounds must be an integer >= 1`,
        );
      }
      group.rounds = item.rounds;
    }

    if (item.timers !== undefined) {
      if (!Array.isArray(item.timers)) {
        throw new ValidationError(`groups[${idx}].timers must be an array`);
      }
      group.timers = item.timers.map((specRaw, sIdx): GroupTimerSpec => {
        if (!isPlainObject(specRaw)) {
          throw new ValidationError(
            `groups[${idx}].timers[${sIdx}] must be an object`,
          );
        }
        if (typeof specRaw.name !== "string" || !specRaw.name.trim()) {
          throw new ValidationError(
            `groups[${idx}].timers[${sIdx}].name is required`,
          );
        }
        const specName = specRaw.name.trim();
        if (specName.length > MAX_NAME_LEN) {
          throw new ValidationError(
            `groups[${idx}].timers[${sIdx}].name must be at most ${MAX_NAME_LEN} characters`,
          );
        }
        const role = parseTimerRole(
          specRaw.role,
          `groups[${idx}].timers[${sIdx}]`,
        );
        if (!Array.isArray(specRaw.ids)) {
          throw new ValidationError(
            `groups[${idx}].timers[${sIdx}].ids must be an array of strings`,
          );
        }
        const ids: string[] = [];
        for (let k = 0; k < specRaw.ids.length; k++) {
          const idVal = specRaw.ids[k];
          if (typeof idVal !== "string") {
            throw new ValidationError(
              `groups[${idx}].timers[${sIdx}].ids[${k}] must be a string`,
            );
          }
          const trimmedId = idVal.trim();
          if (trimmedId) ids.push(trimmedId);
        }

        const spec: GroupTimerSpec = {
          name: specName,
          role,
          ids,
        };

        if (specRaw.id !== undefined && specRaw.id !== null) {
          if (typeof specRaw.id !== "string" || !specRaw.id.trim()) {
            throw new ValidationError(
              `groups[${idx}].timers[${sIdx}].id must be a non-empty string`,
            );
          }
          spec.id = specRaw.id.trim();
        }

        if (specRaw.km !== undefined && specRaw.km !== null) {
          if (
            typeof specRaw.km !== "number" ||
            !Number.isFinite(specRaw.km) ||
            specRaw.km < 0
          ) {
            throw new ValidationError(
              `groups[${idx}].timers[${sIdx}].km must be a finite number >= 0`,
            );
          }
          spec.km = specRaw.km;
        }

        if (specRaw.rule !== undefined && specRaw.rule !== null) {
          if (typeof specRaw.rule !== "string") {
            throw new ValidationError(
              `groups[${idx}].timers[${sIdx}].rule must be a string`,
            );
          }
          const trimmedRule = specRaw.rule.trim();
          if (trimmedRule) spec.rule = trimmedRule;
        }

        return spec;
      });
    }

    return group;
  });
};

const parseTimersUpdate = (raw: unknown): Timer[] => {
  if (!Array.isArray(raw)) {
    throw new ValidationError("timers must be an array");
  }

  type ParsedTimerDraft =
    | {
      kind: "emit";
      explicitId?: string;
      serial: number;
      code: number;
      role: Timer["role"];
      name?: string;
      via: string;
      required?: boolean;
    }
    | {
      kind: "other";
      id: string;
      type: string;
      role: Timer["role"];
      name?: string;
      via: string;
      required?: boolean;
    };

  const serialCounts = new Map<number, number>();
  const drafts: ParsedTimerDraft[] = raw.map((item, idx) => {
    if (!isPlainObject(item)) {
      throw new ValidationError(`timers[${idx}] must be an object`);
    }

    const role = parseTimerRole(item.role, `timers[${idx}]`);

    let name: string | undefined;
    if (item.name !== undefined && item.name !== null) {
      if (typeof item.name !== "string") {
        throw new ValidationError(`timers[${idx}].name must be a string`);
      }
      const trimmedName = item.name.trim();
      if (trimmedName.length > MAX_NAME_LEN) {
        throw new ValidationError(
          `timers[${idx}].name must be at most ${MAX_NAME_LEN} characters`,
        );
      }
      if (trimmedName) name = trimmedName;
    }

    let required: boolean | undefined;
    if (item.required !== undefined) {
      if (typeof item.required !== "boolean") {
        throw new ValidationError(`timers[${idx}].required must be a boolean`);
      }
      required = item.required;
    }

    if (item.type !== undefined && item.type !== "emit") {
      if (typeof item.type !== "string" || !item.type.trim()) {
        throw new ValidationError(`timers[${idx}].type must be a non-empty string`);
      }
      const timerType = item.type.trim();
      if (typeof item.id !== "string" || !item.id.trim()) {
        throw new ValidationError(`timers[${idx}].id must be a non-empty string`);
      }
      const id = item.id.trim();

      let via = timerType;
      if (item.via !== undefined && item.via !== null) {
        if (typeof item.via !== "string" || !item.via.trim()) {
          throw new ValidationError(
            `timers[${idx}].via must be a non-empty string`,
          );
        }
        via = item.via.trim();
      }

      return {
        kind: "other",
        id,
        type: timerType,
        role,
        name,
        via,
        required,
      };
    }

    if (
      typeof item.serial !== "number" ||
      !Number.isSafeInteger(item.serial) ||
      item.serial <= 0
    ) {
      throw new ValidationError(
        `timers[${idx}].serial must be a positive safe integer`,
      );
    }
    if (
      typeof item.code !== "number" ||
      !Number.isInteger(item.code) ||
      item.code < 0 ||
      item.code > 65_535
    ) {
      throw new ValidationError(
        `timers[${idx}].code must be an integer between 0 and 65535`,
      );
    }

    let via = "emittiming";
    if (item.via !== undefined && item.via !== null) {
      if (typeof item.via !== "string" || !item.via.trim()) {
        throw new ValidationError(
          `timers[${idx}].via must be a non-empty string`,
        );
      }
      via = item.via.trim();
    }

    let explicitId: string | undefined;
    if (item.id !== undefined && item.id !== null) {
      if (typeof item.id !== "string" || !item.id.trim()) {
        throw new ValidationError(
          `timers[${idx}].id must be a non-empty string`,
        );
      }
      explicitId = item.id.trim();
    }

    serialCounts.set(item.serial, (serialCounts.get(item.serial) ?? 0) + 1);
    return {
      kind: "emit",
      explicitId,
      serial: item.serial,
      code: item.code,
      role,
      name,
      via,
      required,
    };
  });

  const seenIds = new Set<string>();
  const seenSerialCodes = new Set<string>();
  return drafts.map((d, idx): Timer => {
    if (d.kind === "other") {
      if (seenIds.has(d.id)) {
        throw new ValidationError(
          `Duplicate station id "${d.id}" at timers[${idx}]`,
        );
      }
      seenIds.add(d.id);

      const timer: Timer = {
        id: d.id,
        type: d.type,
        role: d.role,
        via: d.via,
      };
      if (d.name !== undefined) timer.name = d.name;
      if (d.required !== undefined) timer.required = d.required;
      return timer;
    }

    const serialCodeKey = `${d.serial}:${d.code}`;
    if (seenSerialCodes.has(serialCodeKey)) {
      throw new ValidationError(
        `Duplicate station (serial, code) "${serialCodeKey}" at timers[${idx}]`,
      );
    }
    seenSerialCodes.add(serialCodeKey);

    const id = d.explicitId ??
      ((serialCounts.get(d.serial) ?? 0) > 1
        ? `${d.serial}:${d.code}`
        : String(d.serial));
    if (seenIds.has(id)) {
      throw new ValidationError(
        `Duplicate station id "${id}" at timers[${idx}]`,
      );
    }
    seenIds.add(id);

    const station: EmitStation = {
      id,
      type: "emit",
      serial: d.serial,
      code: d.code,
      role: d.role,
      via: d.via,
    };
    if (d.name !== undefined) station.name = d.name;
    if (d.required !== undefined) station.required = d.required;
    return station;
  });
};

const MAX_LINKS = 50;
const MAX_HREF_LEN = 2048;
const MAX_TITLE_LEN = 240;
const HREFLANG_RE = /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/;

const parseLinksUpdate = (raw: unknown): RaceLink[] => {
  if (!Array.isArray(raw)) {
    throw new ValidationError("links must be an array");
  }
  if (raw.length > MAX_LINKS) {
    throw new ValidationError(`links may contain at most ${MAX_LINKS} items`);
  }
  return raw.map((item, idx): RaceLink => {
    if (!isPlainObject(item)) {
      throw new ValidationError(`links[${idx}] must be an object`);
    }
    if (typeof item.href !== "string" || !item.href.trim()) {
      throw new ValidationError(`links[${idx}].href is required`);
    }
    const href = item.href.trim();
    if (href.length > MAX_HREF_LEN) {
      throw new ValidationError(
        `links[${idx}].href must be at most ${MAX_HREF_LEN} characters`,
      );
    }
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(href);
    } catch {
      throw new ValidationError(`links[${idx}].href must be a valid URL`);
    }
    if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
      throw new ValidationError(
        `links[${idx}].href must use http:// or https://`,
      );
    }

    const link: RaceLink = { href: parsedUrl.href };

    if (item.label !== undefined && item.label !== null) {
      if (typeof item.label !== "string") {
        throw new ValidationError(`links[${idx}].label must be a string`);
      }
      const label = item.label.trim();
      if (label.length > MAX_NAME_LEN) {
        throw new ValidationError(
          `links[${idx}].label must be at most ${MAX_NAME_LEN} characters`,
        );
      }
      if (label) link.label = label;
    }

    if (item.title !== undefined && item.title !== null) {
      if (typeof item.title !== "string") {
        throw new ValidationError(`links[${idx}].title must be a string`);
      }
      const title = item.title.trim();
      if (title.length > MAX_TITLE_LEN) {
        throw new ValidationError(
          `links[${idx}].title must be at most ${MAX_TITLE_LEN} characters`,
        );
      }
      if (title) link.title = title;
    }

    if (item.hreflang !== undefined && item.hreflang !== null) {
      if (typeof item.hreflang !== "string") {
        throw new ValidationError(`links[${idx}].hreflang must be a string`);
      }
      const hreflang = item.hreflang.trim();
      if (hreflang) {
        if (hreflang.length > 32 || !HREFLANG_RE.test(hreflang)) {
          throw new ValidationError(
            `links[${idx}].hreflang must be a valid language tag (e.g. nb, en)`,
          );
        }
        link.hreflang = hreflang;
      }
    }

    return link;
  });
};

const parseFisUpdate = (raw: unknown): RaceFisMetadata | undefined => {
  if (raw === null) return undefined;
  if (!isPlainObject(raw)) {
    throw new ValidationError("fis must be an object or null");
  }
  const out: RaceFisMetadata = {};
  for (const [key, val] of Object.entries(raw)) {
    if (val === undefined || val === null) continue;
    switch (key) {
      case "codex":
      case "discipline":
      case "technique":
      case "airTemp":
      case "snowTemp":
      case "td":
      case "tdNation":
      case "chiefOfResults": {
        if (typeof val !== "string") {
          throw new ValidationError(`fis.${key} must be a string`);
        }
        const trimmed = val.trim();
        if (trimmed.length > MAX_NAME_LEN) {
          throw new ValidationError(
            `fis.${key} must be at most ${MAX_NAME_LEN} characters`,
          );
        }
        if (trimmed) out[key] = trimmed;
        break;
      }
      case "hd":
      case "mc":
      case "tc": {
        if (typeof val !== "number" || !Number.isFinite(val)) {
          throw new ValidationError(`fis.${key} must be a finite number`);
        }
        out[key] = val;
        break;
      }
      case "official": {
        if (typeof val !== "boolean") {
          throw new ValidationError("fis.official must be a boolean");
        }
        out.official = val;
        break;
      }
      default:
        throw new ValidationError(`Unknown fis field: ${key}`);
    }
  }
  return out;
};

/**
 * PATCH /api/race/:id
 * Updates editable race setup fields (`name`, `where`, `active`, `timing`,
 * `groups`, `timers`, `fis`) while preserving immutable race fields.
 */
export const createRaceSetupHandler = (
  storage: StorageBackend,
  authConfig: AuthConfig = {},
  r2?: R2BucketLike,
  notifier?: RaceLiveNotifier,
  r2Private?: R2BucketLike,
) => {
  return async (c: Context) => {
    assertSameOriginMutation(c, { requireJson: true });

    const user = await readSessionUser(c, authConfig, storage);
    if (!user) {
      return c.json({ error: "Authentication required" }, 401);
    }

    const raceId = c.req.param("id");
    if (!isValidRaceId(raceId)) {
      return c.json({ error: "Invalid race ID" }, 400);
    }

    const race = await storage.getRace(raceId);
    if (!race) {
      return c.json({ error: "Race not found" }, 404);
    }

    if (!(await canOperateRace(user, race, storage))) {
      return c.json(
        { error: "You do not have operator access to this race" },
        403,
      );
    }

    const body = await readJsonBodyBounded<unknown>(c, MAX_BODY_BYTES);
    if (!isPlainObject(body)) {
      return c.json({ error: "Request body must be a JSON object" }, 400);
    }

    const updated: Race = {
      ...race,
      // Explicitly preserve immutable fields
      id: race.id,
      orgs: race.orgs,
      ...(race.signalChunks !== undefined
        ? { signalChunks: race.signalChunks }
        : {}),
      ...(race.eqEventId !== undefined ? { eqEventId: race.eqEventId } : {}),
      ...(race.dbUrl !== undefined ? { dbUrl: race.dbUrl } : {}),
      categories: race.categories,
    };

    try {
      if ("name" in body && body.name !== undefined) {
        if (typeof body.name !== "string") {
          throw new ValidationError("name must be a string");
        }
        const trimmedName = body.name.trim();
        if (!trimmedName || trimmedName.length > MAX_NAME_LEN) {
          throw new ValidationError(
            `name is required (1-${MAX_NAME_LEN} characters)`,
          );
        }
        updated.name = trimmedName;
      }

      if ("sport" in body && body.sport !== undefined) {
        const nextSport = parseSportUpdate(body.sport);
        if (nextSport === undefined) {
          delete updated.sport;
        } else {
          updated.sport = nextSport;
        }
      }

      if ("discipline" in body && body.discipline !== undefined) {
        const nextDiscipline = parseDisciplineUpdate(body.discipline);
        if (nextDiscipline === undefined) {
          delete updated.discipline;
        } else {
          updated.discipline = nextDiscipline;
        }
      }

      if ("where" in body && body.where !== undefined) {
        updated.where = parseWhereUpdate(body.where, race.where);
      }

      if ("active" in body && body.active !== undefined) {
        if (!isPlainObject(body.active)) {
          throw new ValidationError("active must be an object");
        }
        const timeZone = assertValidTimeZone(body.active.timeZone);
        const fromZdt = parseZonedInput(body.active.from, timeZone, "from");
        const untilZdt = parseZonedInput(body.active.until, timeZone, "until");
        if (
          Temporal.Instant.compare(fromZdt.toInstant(), untilZdt.toInstant()) >
          0
        ) {
          throw new ValidationError("active.from must be <= active.until");
        }
        updated.active = {
          from: fromZdt,
          until: untilZdt,
          timeZone,
        };
      }

      if ("timing" in body && body.timing !== undefined) {
        const nextTiming = parseTimingUpdate(body.timing, race.timing);
        if (nextTiming === undefined) {
          delete updated.timing;
        } else {
          updated.timing = nextTiming;
        }
      }

      if ("competition" in body && body.competition !== undefined) {
        const nextComp = parseCompetitionUpdate(body.competition);
        if (nextComp === undefined) {
          delete updated.competition;
        } else {
          updated.competition = nextComp;
        }
      }

      if ("startType" in body && body.startType !== undefined) {
        const nextStartType = parseStartTypeUpdate(body.startType);
        if (nextStartType === undefined) {
          delete updated.startType;
        } else {
          updated.startType = nextStartType;
        }
      }

      if ("runs" in body && body.runs !== undefined) {
        const nextRuns = parseRunsUpdate(body.runs, updated.active);
        if (nextRuns === undefined) {
          delete updated.runs;
        } else {
          updated.runs = nextRuns;
        }
      }

      try {
        if ("sprint" in body && body.sprint !== undefined) {
          if (body.sprint === null) delete updated.sprint;
          else updated.sprint = parseSprintConfig(body.sprint, updated, await storage.listRaceAthletes(updated.id));
        }
        if ("sprintHeatStart" in body) {
          if ("sprint" in body || "competition" in body || "runs" in body || "startType" in body) throw new Error("Change heat start separately from the race format");
          updated.sprint = updateSprintHeatStart(updated, body.sprintHeatStart);
        }
        if ("sprintQualification" in body) {
          if ("sprint" in body || "sprintHeatStart" in body || "competition" in body || "runs" in body || "startType" in body) throw new Error("Change qualification separately from the race format and start time");
          updated.sprint = updateSprintQualification(updated, body.sprintQualification);
        }
        if ("sprintFinishOrder" in body) {
          if (["sprint", "sprintHeatStart", "sprintHeatSchedule", "sprintQualification", "competition", "runs", "startType"].some(key => key in body)) throw new Error("Change finish order separately from the race format, start time and qualification");
          updated.sprint = updateSprintFinishOrder(updated, body.sprintFinishOrder);
        }
        if ("sprintHeatSchedule" in body) {
          if (["sprint", "sprintHeatStart", "sprintFinishOrder", "sprintQualification", "competition", "runs", "startType"].some(key => key in body)) throw new Error("Change the planned start separately from other sprint settings");
          updated.sprint = updateSprintHeatSchedule(updated, body.sprintHeatSchedule);
        }
        validateSprintRace(updated);
      } catch (err) { throw new ValidationError(err instanceof Error ? err.message : String(err)); }

      if (
        updated.competition === "ideal" &&
        (!updated.runs || updated.runs.length < 2)
      ) {
        throw new ValidationError(
          "Ideal-time races require at least 2 configured runs",
        );
      }

      if ("groups" in body && body.groups !== undefined) {
        updated.groups = parseGroupsUpdate(body.groups);
      }

      if ("timers" in body && body.timers !== undefined) {
        updated.timers = parseTimersUpdate(body.timers);
      }

      if ("fis" in body && body.fis !== undefined) {
        const nextFis = parseFisUpdate(body.fis);
        if (nextFis === undefined) {
          delete updated.fis;
        } else {
          updated.fis = nextFis;
        }
      }

      if ("links" in body && body.links !== undefined) {
        updated.links = parseLinksUpdate(body.links);
      }

      if ("public" in body && body.public !== undefined) {
        if (typeof body.public !== "boolean") {
          throw new ValidationError("public must be a boolean");
        }
        if (body.public) {
          const hasName = Boolean(updated.name?.trim());
          const hasDate = Boolean(
            toZonedString(
              updated.active?.from,
              updated.active?.timeZone || "Europe/Oslo",
            ).trim(),
          );
          if (!hasName || !hasDate) {
            throw new ValidationError(
              "Race must have a name and date before publishing",
            );
          }
        }
        updated.public = body.public;
      }
    } catch (err) {
      if (err instanceof ValidationError) {
        return c.json({ error: err.message }, 400);
      }
      throw err;
    }

    await storage.saveRace(updated);

    const signalAffectingChanged =
      ("sprintHeatStart" in body) ||
      ("sprintQualification" in body) ||
      ("sprintFinishOrder" in body) ||
      ("sprintHeatSchedule" in body) ||
      ("sprint" in body && body.sprint !== undefined) ||
      ("competition" in body && body.competition !== undefined) ||
      ("startType" in body && body.startType !== undefined) ||
      ("runs" in body && body.runs !== undefined) ||
      ("timing" in body && body.timing !== undefined) ||
      ("timers" in body && body.timers !== undefined) ||
      ("groups" in body && body.groups !== undefined) ||
      ("public" in body && body.public !== undefined);

    if (signalAffectingChanged) {
      if (race.competition === "sprint" || updated.competition === "sprint" || isStartGateTagGuessingEnabled(race) || isStartGateTagGuessingEnabled(updated)) {
        await recomputeRaceResults(updated, storage);
      }
      invalidateDualChunkCache(storage, updated.id);
    }

    if (r2 || r2Private) {
      const wasPublic = isRacePublic(race);
      const nowPublic = isRacePublic(updated);
      if (nowPublic) {
        if (!wasPublic && r2Private) {
          await deleteRaceSnapshots(updated.id, r2Private);
        }
        if (r2) {
          const newlyPublished = !wasPublic;
          const isOrWasIdeal = race.competition === "ideal" ||
            updated.competition === "ideal";
          const idealSignalRebuild = isOrWasIdeal && (
            ("competition" in body && body.competition !== undefined) ||
            ("startType" in body && body.startType !== undefined) ||
            ("runs" in body && body.runs !== undefined) ||
            ("timing" in body && body.timing !== undefined) ||
            ("public" in body && body.public === true)
          );
          const timersChanged = "timers" in body && body.timers !== undefined;
          const existingChunks = !newlyPublished && !idealSignalRebuild &&
              !timersChanged
            ? await storage.listRaceSignalChunks(updated.id, 0)
            : null;
          const needsSignalPublish = newlyPublished || idealSignalRebuild ||
            timersChanged ||
            (existingChunks !== null && existingChunks.length === 0);
          const only: RaceSnapshotKind[] = needsSignalPublish
            ? ["signal", "meta", "startlist", "times", "live"]
            : ["meta", "times", "live"];
          const pubRes = await publishRaceSnapshots(updated, storage, r2, {
            only,
            persistManifest: needsSignalPublish,
            visibility: "public",
            private: false,
          });
          if (pubRes.signalChunks) {
            if (pubRes.signalChunks.length > 0) {
              updated.signalChunks = pubRes.signalChunks;
            } else {
              delete updated.signalChunks;
            }
          }
        }
      } else {
        if (wasPublic && r2) {
          await deleteRaceSnapshots(
            updated.id,
            r2,
            r2Private ? undefined : storage,
          );
          if (!r2Private) {
            delete updated.signalChunks;
          }
        }
        if (r2Private) {
          const timersChanged = "timers" in body && body.timers !== undefined;
          const existingChunks = !wasPublic && !timersChanged
            ? await storage.listRaceSignalChunks(updated.id, 0)
            : null;
          const needsSignalPublish = wasPublic || timersChanged ||
            (existingChunks !== null && existingChunks.length === 0);
          const only: RaceSnapshotKind[] = needsSignalPublish
            ? ["signal", "meta", "startlist", "times", "live"]
            : ["meta", "times", "live"];
          const pubRes = await publishRaceSnapshots(
            updated,
            storage,
            r2Private,
            {
              only,
              persistManifest: needsSignalPublish,
              visibility: "operator",
              private: true,
            },
          );
          if (pubRes.signalChunks) {
            if (pubRes.signalChunks.length > 0) {
              updated.signalChunks = pubRes.signalChunks;
            } else {
              delete updated.signalChunks;
            }
          }
        }
      }
    }

    const nowPublic = isRacePublic(updated);
    await safeNotify(notifier, {
      type: "meta",
      raceId: updated.id,
      audience: nowPublic ? "public" : "operator",
      status: getRaceLifecycleStatus(updated),
      public: nowPublic,
      reason: "setup",
    });

    return c.json({ ok: true, race: serializeRaceForApi(updated) }, 200);
  };
};
