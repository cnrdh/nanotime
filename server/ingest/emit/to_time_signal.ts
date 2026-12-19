import { parseEmitElapsedNs } from "./elapsed.ts";
import { localDateTimeToEpochNs } from "../../helpers/fast_time.ts";
import type { GateSignal, TimeSignal } from "../../kv/time_signal.ts";
import type { EmitMessage, EmitPortMessage, EmitTagMessage } from "./types.ts";

export const timeSignalFromEmit = (
  emit: EmitMessage,
  timeZone: string,
): TimeSignal | GateSignal | null => {
  if (!emit || typeof emit !== "object") return null;
  switch (emit.B) {
    case "M":
      return tagSignalFromEmit(emit as EmitTagMessage, timeZone);
    case "P":
      return gateSignalFromEmit(emit as EmitPortMessage, timeZone);
    default:
      console.warn("Skipping unknown Emit message type", emit);
      return null;
  }
};

const gateFRegex = /^(?<g>[01])-(?<s>[01])\s+(?<time>.+)$/;

const parseF = (
  F: string | undefined | null,
): readonly [[number, number], string] | null => {
  if (typeof F !== "string") return null;
  const match = gateFRegex.exec(F.trim());
  if (!match?.groups) return null;
  const g = Number(match.groups.g);
  const s = Number(match.groups.s);
  if (!Number.isInteger(g) || !Number.isInteger(s)) return null;
  return [[g, s], match.groups.time.trim()] as const;
};

export const gateSignalFromEmit = (
  emit: EmitPortMessage,
  timeZone: string,
): GateSignal | null => {
  if (!emit || typeof emit !== "object") return null;
  if (emit.B !== undefined && emit.B !== "P") return null;

  const { Y, F, C, M, z } = emit as Partial<EmitPortMessage>;
  const emitId = (emit as Partial<EmitPortMessage>)["!"];

  if (
    typeof emitId !== "number" ||
    !Number.isSafeInteger(emitId) ||
    emitId <= 0 ||
    typeof Y !== "number" ||
    !Number.isSafeInteger(Y) ||
    Y <= 0 ||
    typeof C !== "number" ||
    !Number.isSafeInteger(C) ||
    C < 0 ||
    typeof M !== "number" ||
    !Number.isSafeInteger(M) ||
    M < 0
  ) {
    return null;
  }

  const parsedF = parseF(F);
  if (!parsedF) return null;

  const [prefix, ftime] = parsedF;
  const ns = extractNsFromEmit(ftime, z, timeZone);
  if (ns === null) return null;

  return {
    id: `emit:${emitId}`,
    prefix,
    timer: String(Y),
    ns,
    code: C,
    seq: BigInt(M),
  } satisfies GateSignal;
};

export const tagSignalFromEmit = (
  emit: EmitMessage | EmitTagMessage,
  timeZone: string,
): TimeSignal | null => {
  if (!emit || typeof emit !== "object") return null;
  if (emit.B !== undefined && emit.B !== "M") return null;

  const { Y, M, N, C, z, E } = emit as Partial<EmitTagMessage>;
  const emitId = (emit as Partial<EmitTagMessage>)["!"];

  // Optional `C` (Emit post code) may be omitted or an empty tab (`\tC\t` -> NaN) on some start/pass stations.
  const hasExplicitCode = C !== undefined && !Number.isNaN(C);

  if (
    typeof emitId !== "number" ||
    !Number.isSafeInteger(emitId) ||
    emitId <= 0 ||
    typeof Y !== "number" ||
    !Number.isSafeInteger(Y) ||
    Y <= 0 ||
    typeof M !== "number" ||
    !Number.isSafeInteger(M) ||
    M < 0 ||
    typeof N !== "number" ||
    !Number.isSafeInteger(N) ||
    N <= 0 ||
    (hasExplicitCode &&
      (typeof C !== "number" || !Number.isSafeInteger(C) || C < 0))
  ) {
    return null;
  }

  const ns = extractNsFromEmit(E, z, timeZone);
  if (ns === null) return null;

  const signal: TimeSignal = {
    id: `emit:${emitId}`,
    timer: String(Y),
    tag: String(N),
    ns,
    seq: BigInt(M),
  };
  if (hasExplicitCode && typeof C === "number" && Number.isInteger(C)) {
    signal.code = C;
  }
  const elapsedNs = parseEmitElapsedNs((emit as Partial<EmitTagMessage>).T);
  if (elapsedNs !== undefined) signal.elapsedNs = elapsedNs;
  return signal;
};

const timeRegex =
  /^(?<hh>[0-9]{2}):(?<mm>[0-9]{2}):(?<ss>[0-9]{2})(?:\.(?<msec>[0-9]{1,3}))?$/;

// F = Change in gate status
// Format: Fg-s HH:MM:SS.mmm
//      g: 0 = start / 1 = finish.
//      s: 1 = gate is short circuited
//      HH:MM:SS.mmm – time of the incident

export const gateTypeStatusRegex = /(?<start_finish>[01])-(?<status>[01])\s/;

export const extractPlainDateTime = (
  _time: string | undefined | null,
  _date: string | undefined | null,
  timeZone?: string,
): Temporal.PlainDateTime | null => {
  if (typeof _time !== "string" || typeof _date !== "string") {
    return null;
  }
  const trimmedTime = _time.trim();
  const trimmedDate = _date.trim();
  if (!trimmedTime || !trimmedDate) {
    return null;
  }

  const m = timeRegex.exec(trimmedTime);
  if (!m?.groups) {
    return null;
  }

  const { hh, mm, ss, msec } = m.groups;
  const hour = Number(hh);
  const minute = Number(mm);
  const second = Number(ss);
  const milli = msec ? Number(msec.padEnd(3, "0")) : 0;

  try {
    const normalizedDate = trimmedDate.replace(" ", "T");
    const hasTimeInZ = /[T ]\d{2}:\d{2}/.test(trimmedDate);
    const hasOffsetOrZ = /[zZ]$|[+-]\d{2}:?\d{2}$/.test(normalizedDate);

    let zDt: Temporal.PlainDateTime | null = null;
    let date: Temporal.PlainDate;

    if (hasTimeInZ && hasOffsetOrZ) {
      const zdt = Temporal.Instant.from(normalizedDate).toZonedDateTimeISO(
        timeZone || "UTC",
      );
      zDt = zdt.toPlainDateTime();
      date = zDt.toPlainDate();
    } else if (hasTimeInZ) {
      zDt = Temporal.PlainDateTime.from(normalizedDate);
      date = zDt.toPlainDate();
    } else {
      date = Temporal.PlainDate.from(normalizedDate);
    }

    const time = Temporal.PlainTime.from(
      { hour, minute, second, millisecond: milli },
      { overflow: "reject" },
    );
    let candidate = date.toPlainDateTime(time);

    // Guard midnight transit rollover when server timestamp `z` includes time:
    // - Incident E=23:59:58 arriving at server z=next-day 00:00:01 (candidate >12h in future -> -1 day)
    // - Clock skew E=00:00:01 arriving at server z=prev-day 23:59:59 (candidate >23h behind -> +1 day)
    //   Note: threshold is -23h (not -12h) so same-day offline uploads delayed 12-23h stay on race day!
    if (zDt) {
      const diffSeconds = zDt.until(candidate, {
        largestUnit: "seconds",
      }).seconds;
      if (diffSeconds > 12 * 3600) {
        date = date.subtract({ days: 1 });
        candidate = date.toPlainDateTime(time);
      } else if (diffSeconds < -23 * 3600) {
        date = date.add({ days: 1 });
        candidate = date.toPlainDateTime(time);
      }
    }

    return candidate;
  } catch {
    return null;
  }
};

const plainZRegex =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?)?$/;

export const extractNsFromEmit = (
  _time: string | undefined | null,
  _date: string | undefined | null,
  timeZone: string,
): bigint | null => {
  if (typeof _time === "string" && typeof _date === "string") {
    const trimmedTime = _time.trim();
    const trimmedDate = _date.trim();
    const tm = timeRegex.exec(trimmedTime);
    const zm = plainZRegex.exec(trimmedDate);
    if (tm?.groups && zm) {
      const hour = Number(tm.groups.hh);
      const minute = Number(tm.groups.mm);
      const second = Number(tm.groups.ss);
      const milli = tm.groups.msec ? Number(tm.groups.msec.padEnd(3, "0")) : 0;
      let year = Number(zm[1]);
      let month = Number(zm[2]);
      let day = Number(zm[3]);

      // Apply exact same midnight transit rollover guard when server timestamp `z` includes time
      if (zm[4] !== undefined && zm[5] !== undefined) {
        const zHour = Number(zm[4]);
        const zMinute = Number(zm[5]);
        const zSecond = zm[6] ? Number(zm[6]) : 0;
        const diffSeconds =
          (hour * 3600 + minute * 60 + second) -
          (zHour * 3600 + zMinute * 60 + zSecond);
        if (diffSeconds > 12 * 3600) {
          const prev = new Date(Date.UTC(year, month - 1, day - 1));
          year = prev.getUTCFullYear();
          month = prev.getUTCMonth() + 1;
          day = prev.getUTCDate();
        } else if (diffSeconds < -23 * 3600) {
          const next = new Date(Date.UTC(year, month - 1, day + 1));
          year = next.getUTCFullYear();
          month = next.getUTCMonth() + 1;
          day = next.getUTCDate();
        }
      }

      return localDateTimeToEpochNs(
        year,
        month,
        day,
        hour,
        minute,
        second,
        milli,
        timeZone,
      );
    }
  }

  const dt = extractPlainDateTime(_time, _date, timeZone);
  if (!dt) return null;
  try {
    return dt.toZonedDateTime(timeZone).epochNanoseconds;
  } catch {
    return null;
  }
};
