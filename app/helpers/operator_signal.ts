import type { Race, StarterStatusFlag } from "t0/server/types.ts";
import {
  parseTimeSignal,
  type TimeSignalEvent,
} from "t0/server/timing/signal_event.ts";
import type { RaceStateMachine } from "../timing/race_machine.ts";
import { apiUrl } from "./t0api.ts";

export interface PostRaceSignalOptions {
  machine?: RaceStateMachine | null;
  dispatchTarget?: EventTarget | null;
}

export interface PostRaceSignalResult {
  ok: boolean;
  inserted: boolean;
  event: TimeSignalEvent;
  chunk?: unknown;
}

export interface RaceStationOption {
  value: string;
  label: string;
}

const CLOCK_RE = /^(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?$/;

const resolveTimeZone = (
  race: Pick<Partial<Race>, "active"> | null | undefined,
): string => race?.active?.timeZone || "Europe/Oslo";

const toZdt = (
  raw: Temporal.ZonedDateTime | Temporal.ZonedDateTimeLike | string | undefined,
  timeZone: string,
): Temporal.ZonedDateTime | null => {
  if (!raw) return null;
  try {
    if (raw instanceof Temporal.ZonedDateTime) {
      return raw.withTimeZone(timeZone);
    }
    if (typeof raw === "string") {
      try {
        return Temporal.ZonedDateTime.from(raw).withTimeZone(timeZone);
      } catch {
        return Temporal.Instant.from(raw).toZonedDateTimeISO(timeZone);
      }
    }
    return Temporal.ZonedDateTime.from({
      ...raw,
      timeZone: raw.timeZone ?? timeZone,
    }).withTimeZone(timeZone);
  } catch {
    return null;
  }
};

export const nowClockString = (timeZone = "Europe/Oslo"): string => {
  try {
    return Temporal.Now.zonedDateTimeISO(timeZone)
      .toPlainTime()
      .toString({ fractionalSecondDigits: 3 });
  } catch {
    const d = new Date();
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    const ss = String(d.getSeconds()).padStart(2, "0");
    const ms = String(d.getMilliseconds()).padStart(3, "0");
    return `${hh}:${mm}:${ss}.${ms}`;
  }
};

export const formatNsClock = (
  ns: bigint | string,
  timeZone = "Europe/Oslo",
): string => {
  try {
    const big = typeof ns === "bigint" ? ns : BigInt(String(ns));
    const pt = Temporal.Instant.fromEpochNanoseconds(big)
      .toZonedDateTimeISO(timeZone)
      .toPlainTime();
    return pt.nanosecond !== 0 || pt.microsecond !== 0
      ? pt.toString()
      : pt.toString({ fractionalSecondDigits: 3 });
  } catch {
    return String(ns);
  }
};

export const clockStringToEpochNs = (
  clock: string,
  race: Pick<Partial<Race>, "active"> | null | undefined,
): string | null => {
  const trimmed = clock.trim().replace(",", ".");
  if (!trimmed) return null;

  const timeZone = resolveTimeZone(race);

  if (
    trimmed.includes("[") ||
    trimmed.includes("T") ||
    /^\d{4}-\d{2}-\d{2}/.test(trimmed)
  ) {
    try {
      if (trimmed.includes("[")) {
        return Temporal.ZonedDateTime.from(trimmed)
          .withTimeZone(timeZone)
          .epochNanoseconds.toString();
      }
      const normalized = trimmed.replace(" ", "T");
      if (/[zZ]|[+-]\d{2}:?\d{2}$/.test(normalized)) {
        return Temporal.Instant.from(normalized).epochNanoseconds.toString();
      }
      return Temporal.PlainDateTime.from(normalized)
        .toZonedDateTime(timeZone)
        .epochNanoseconds.toString();
    } catch {
      return null;
    }
  }

  const m = trimmed.match(CLOCK_RE);
  if (!m) return null;

  const hh = m[1].padStart(2, "0");
  const mm = m[2];
  const ss = m[3] ?? "00";
  const frac = m[4] ? `.${m[4]}` : "";

  let plainTime: Temporal.PlainTime;
  try {
    plainTime = Temporal.PlainTime.from(`${hh}:${mm}:${ss}${frac}`);
  } catch {
    return null;
  }

  const fromZdt = toZdt(race?.active?.from, timeZone);
  const untilZdt = toZdt(race?.active?.until, timeZone);

  if (!fromZdt) {
    try {
      return Temporal.Now.plainDateISO(timeZone)
        .toZonedDateTime({ timeZone, plainTime })
        .epochNanoseconds.toString();
    } catch {
      return null;
    }
  }

  const fromDate = fromZdt.toPlainDate();
  const untilDate = untilZdt ? untilZdt.toPlainDate() : fromDate;

  if (Temporal.PlainDate.compare(untilDate, fromDate) <= 0) {
    try {
      return fromDate
        .toZonedDateTime({ timeZone, plainTime })
        .epochNanoseconds.toString();
    } catch {
      return null;
    }
  }

  const fromNs = fromZdt.epochNanoseconds;
  const untilNs = untilZdt!.epochNanoseconds;
  let cursor = fromDate;
  let bestNs: bigint | null = null;
  let bestDist: bigint | null = null;

  for (
    let guard = 0;
    guard < 31 && Temporal.PlainDate.compare(cursor, untilDate) <= 0;
    guard++
  ) {
    try {
      const candidateNs = cursor
        .toZonedDateTime({ timeZone, plainTime })
        .epochNanoseconds;
      if (candidateNs >= fromNs && candidateNs <= untilNs) {
        return candidateNs.toString();
      }
      const dist = candidateNs < fromNs
        ? fromNs - candidateNs
        : candidateNs - untilNs;
      if (bestDist === null || dist < bestDist) {
        bestDist = dist;
        bestNs = candidateNs;
      }
    } catch {
      // skip invalid DST transition candidate
    }
    cursor = cursor.add({ days: 1 });
  }

  return bestNs !== null ? bestNs.toString() : null;
};

export const normalizeStatusFlagInput = (
  raw: string,
): StarterStatusFlag | null => {
  const upper = raw.trim().toUpperCase();
  switch (upper) {
    case "COM":
    case "FIN":
      return "FIN";
    case "DNS":
    case "DNF":
    case "DSQ":
    case "LPD":
      return upper;
    default:
      return null;
  }
};

export const collectRaceStations = (
  race: Pick<Partial<Race>, "groups" | "timers"> | null | undefined,
  athleteGroup?: string,
): RaceStationOption[] => {
  const out: RaceStationOption[] = [];
  const seenValues = new Set<string>();

  const addOption = (value: string, label: string) => {
    const v = value.trim();
    if (!v || seenValues.has(v)) return;
    seenValues.add(v);
    out.push({ value: v, label: label.trim() || v });
  };

  const groups = race?.groups ?? [];
  const orderedGroups = athleteGroup
    ? [
      ...groups.filter((g) => g.name === athleteGroup),
      ...groups.filter((g) => g.name !== athleteGroup),
    ]
    : groups;

  for (const g of orderedGroups) {
    for (const gt of g.timers ?? []) {
      if (gt.role === "start") continue;
      if (gt.role === "finish") {
        addOption("finish", gt.name || "Finish");
      } else {
        const val = (gt.id || gt.name || "").trim();
        addOption(val, gt.name || val);
      }
    }
  }

  for (const tm of race?.timers ?? []) {
    if (tm.role === "start") continue;
    if (tm.role === "finish") {
      addOption("finish", tm.name || "Finish");
    } else {
      const val = String(tm.id).trim();
      const label = tm.name ? `${tm.name} (${tm.id})` : val;
      addOption(val, label);
    }
  }

  addOption("finish", "Finish");
  addOption("pass", "Split / Pass");

  return out;
};

export const postRaceSignal = async (
  raceId: string,
  body: Record<string, unknown>,
  machineOrOpts?: RaceStateMachine | PostRaceSignalOptions | null,
): Promise<PostRaceSignalResult> => {
  const isMachine = (
    val: RaceStateMachine | PostRaceSignalOptions | null | undefined,
  ): val is RaceStateMachine =>
    Boolean(val && "ingestLocalEvents" in val);

  const opts: PostRaceSignalOptions = isMachine(machineOrOpts)
    ? { machine: machineOrOpts }
    : (machineOrOpts ?? {});

  const res = await fetch(
    apiUrl(`/race/${encodeURIComponent(raceId)}/signal`),
    {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    },
  );

  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    inserted?: boolean;
    event?: Record<string, unknown>;
    chunk?: unknown;
    error?: string;
    message?: string;
  };

  if (!res.ok || !data.event) {
    throw new Error(
      data?.error || data?.message || `Signal request failed (HTTP ${res.status})`,
    );
  }

  const event = parseTimeSignal(data.event);
  opts.machine?.ingestLocalEvents([event]);

  const target = opts.dispatchTarget ??
    (typeof document !== "undefined" ? document : null);
  if (target && typeof CustomEvent === "function") {
    target.dispatchEvent(
      new CustomEvent("t0-operator-signal-applied", {
        bubbles: true,
        composed: true,
        detail: { raceId, event },
      }),
    );
  }

  return {
    ok: Boolean(data.ok ?? true),
    inserted: Boolean(data.inserted),
    event,
    chunk: data.chunk,
  };
};
