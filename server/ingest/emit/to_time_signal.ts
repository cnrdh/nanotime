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
    (C !== undefined &&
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
  if (typeof C === "number" && Number.isInteger(C)) {
    signal.code = C;
  }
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
    let date = Temporal.PlainDate.from(trimmedDate);
    const time = Temporal.PlainTime.from(
      { hour, minute, second, millisecond: milli },
      { overflow: "reject" },
    );
    let candidate = date.toPlainDateTime(time);

    // Guard midnight transit rollover when server timestamp `z` includes time
    // (e.g., incident E=23:59:58 arrives at server z=next-day 00:00:01).
    if (/[T ]\d{2}:\d{2}/.test(trimmedDate)) {
      const zDt = Temporal.PlainDateTime.from(trimmedDate.replace(" ", "T"));
      const diffSeconds = zDt.until(candidate, {
        largestUnit: "seconds",
      }).seconds;
      if (diffSeconds > 12 * 3600) {
        date = date.subtract({ days: 1 });
        candidate = date.toPlainDateTime(time);
      } else if (diffSeconds < -12 * 3600) {
        date = date.add({ days: 1 });
        candidate = date.toPlainDateTime(time);
      }
    }

    return candidate;
  } catch {
    return null;
  }
};

export const extractNsFromEmit = (
  _time: string | undefined | null,
  _date: string | undefined | null,
  timeZone: string,
): bigint | null => {
  const dt = extractPlainDateTime(_time, _date);
  if (!dt) return null;
  try {
    return dt.toZonedDateTime(timeZone).epochNanoseconds;
  } catch {
    return null;
  }
};
