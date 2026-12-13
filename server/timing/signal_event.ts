import { parseEmitText } from "../ingest/emit/parse.ts";
import { timeSignalFromEmit } from "../ingest/emit/to_time_signal.ts";
import type { GateSignal, TimeSignal } from "../kv/time_signal.ts";
import type { StarterStatusFlag } from "../types.ts";

export type SignalSource =
  | "emit"
  | "camera"
  | "manual"
  | "photocell"
  | "rfid"
  | "system";

export interface SignalEventBase {
  /** Schema version. */
  v: 1;
  /** Unique immutable event identifier (hardware ID or ULID). */
  id: string;
  /** Event effective timestamp in Unix epoch nanoseconds (decimal string for BigInt safety). */
  ns: string;
  /** ISO-8601 UTC timestamp when this event was recorded/entered. */
  at: string;
  /** Attribution / blame: e.g. `"emit:876200564"` or operator email `"operator@example.com"`. */
  by: string;
  /** Signal source category. */
  src: SignalSource;
  /** Optional reference to byte-identical raw source line, e.g. `"raw/emit/000001-a1b2c3d4e5f6.txt#L12"`. */
  raw?: string;
  /** Optional operator/audit note explaining manual edit or correction. */
  note?: string;
}

export interface PassSignalEvent extends SignalEventBase {
  op: "pass";
  /** Hardware timer/station serial or logical station ID (`"finish"`, `"876200564"`, etc.). */
  timer?: string;
  /** Logical station role or name when entered directly (`"finish"`, `"pass"`, etc.). */
  station?: string;
  /** Transponder/chip ID (when from chip reader). */
  tag?: string;
  /** Athlete ID (when entered directly from camera/manual without a chip). */
  athleteId?: string;
  /** Athlete bib (informational / fallback when entered manually). */
  bib?: number;
  /** Emit post code (e.g. 248 for finish). */
  code?: number;
  /** Hardware message sequence number. */
  seq?: string;
}

export interface GateSignalEvent extends SignalEventBase {
  op: "gate";
  timer: string;
  port: [number, number];
  code: number;
  seq: string;
}

export interface StartOverrideEvent extends SignalEventBase {
  op: "start";
  athleteId: string;
  bib?: number;
}

export interface TagLinkEvent extends SignalEventBase {
  op: "tag";
  athleteId: string;
  add?: string[];
  remove?: string[];
}

export interface FlagChangeEvent extends SignalEventBase {
  op: "flag";
  athleteId: string;
  /** `null` clears a previously set flag. */
  status: StarterStatusFlag | null;
}

export interface VoidSignalEvent extends SignalEventBase {
  op: "void";
  /** Target event `id` (or canonical signal key) being retracted. */
  target: string;
}

export interface RawSignalEvent extends SignalEventBase {
  op: "raw";
  /** Hardware timer/station serial if extractable from the raw line. */
  timer?: string;
  /** Transponder/chip ID if extractable. */
  tag?: string;
  /** Emit post code if extractable. */
  code?: number;
  /** Hardware message sequence number if extractable. */
  seq?: string;
  /** Diagnostic reason why this line was archived raw instead of parsed as pass/gate. */
  reason?: string;
}

export type RaceSignalEvent =
  | PassSignalEvent
  | GateSignalEvent
  | StartOverrideEvent
  | TagLinkEvent
  | FlagChangeEvent
  | VoidSignalEvent
  | RawSignalEvent;

export const compareSignalEvents = (
  a: Pick<RaceSignalEvent, "ns" | "id" | "at">,
  b: Pick<RaceSignalEvent, "ns" | "id" | "at">,
): number => {
  const ans = BigInt(a.ns);
  const bns = BigInt(b.ns);
  if (ans < bns) return -1;
  if (ans > bns) return 1;
  return a.at.localeCompare(b.at) || a.id.localeCompare(b.id);
};

const pad2 = (n: number) => String(n).padStart(2, "0");
const pad3 = (n: number) => String(n).padStart(3, "0");

const formatClockAndServerTs = (ns: bigint, timeZone: string) => {
  const zdt = new Temporal.ZonedDateTime(ns, timeZone);
  const clock =
    `${pad2(zdt.hour)}:${pad2(zdt.minute)}:${pad2(zdt.second)}.${pad3(zdt.millisecond)}`;
  const serverTs =
    `${zdt.year}-${pad2(zdt.month)}-${pad2(zdt.day)} ${pad2(zdt.hour)}:${pad2(zdt.minute)}:${pad2(zdt.second)}`;
  return { clock, serverTs };
};

export const canonicalEmitId = (rawId: string | undefined | null): string => {
  if (!rawId) return "";
  const s = String(rawId).trim();
  if (!s) return "";
  return s.startsWith("emit:") ? s.slice(5) : s;
};

const syntheticEmitBangId = (
  rawId: string | undefined | null,
  seq: bigint,
): string => {
  const clean = canonicalEmitId(rawId);
  if (/^[1-9]\d*$/.test(clean)) return clean;
  // Emit `!` incident ID must be a positive integer (> 0); shift 0-based seq to 1
  return seq > 0n ? seq.toString() : "1";
};

export const synthesizeEmitTagLine = (
  sig: TimeSignal,
  timeZone: string,
): string => {
  const { clock, serverTs } = formatClockAndServerTs(sig.ns, timeZone);
  const id = syntheticEmitBangId(sig.id, sig.seq);
  const code = sig.code ?? 0;
  return `!${id}\tY${sig.timer}\tBM\tE${clock}\tN${sig.tag}\tC${code}\tM${sig.seq}\tz${serverTs}`;
};

export const synthesizeEmitGateLine = (
  sig: GateSignal,
  timeZone: string,
): string => {
  const { clock, serverTs } = formatClockAndServerTs(sig.ns, timeZone);
  const id = syntheticEmitBangId(sig.id, sig.seq);
  return `!${id}\tY${sig.timer}\tBP\tF${sig.prefix[0]}-${sig.prefix[1]} ${clock}\tC${sig.code}\tM${sig.seq}\tz${serverTs}`;
};

const isoUtcFromNs = (ns: bigint): string =>
  Temporal.Instant.fromEpochNanoseconds(ns).toString();

const parseTimestampStringToNs = (
  ts: string | undefined | null,
  timeZone: string,
): bigint | null => {
  if (!ts) return null;
  const trimmed = String(ts).trim();
  if (!trimmed) return null;
  const normalized = trimmed.includes("T") ? trimmed : trimmed.replace(" ", "T");
  try {
    if (/[zZ]|[+-]\d{2}:?\d{2}$/.test(normalized)) {
      return Temporal.Instant.from(normalized).epochNanoseconds;
    }
    return Temporal.PlainDateTime.from(normalized)
      .toZonedDateTime(timeZone)
      .epochNanoseconds;
  } catch {
    return null;
  }
};

/**
 * Best-effort timestamp extraction for raw Emit lines that cannot be parsed as
 * standard `BM`/`BP` timing signals (e.g. missing `E` clock or future formats).
 * Falls back to Emit's `z` server timestamp or the envelope's `serverTimeStamp`.
 */
export const fallbackNsFromRawEmit = (
  rawLine: string,
  timeZone: string,
  serverTimeStamp?: string | null,
): bigint | null => {
  try {
    const parsed = parseEmitText(rawLine) as unknown as Record<string, unknown>;
    if (typeof parsed.z === "string") {
      const fromZ = parseTimestampStringToNs(parsed.z, timeZone);
      if (fromZ !== null) return fromZ;
    }
  } catch {
    // Ignore parse errors on unknown/corrupt lines
  }
  return parseTimestampStringToNs(serverTimeStamp, timeZone);
};

export const emitLineToSignalEvent = (
  rawLine: string,
  timeZone: string,
  opts: {
    rawRef?: string;
    recordedAt?: string;
    serverTimeStamp?: string;
    fallbackNs?: bigint;
    includeRawFallback?: boolean;
  } = {},
): PassSignalEvent | GateSignalEvent | RawSignalEvent | null => {
  const trimmed = rawLine.trim();
  if (!trimmed) return null;
  let parsedObj: Record<string, unknown> | null = null;
  let sig: TimeSignal | GateSignal | null = null;
  try {
    const parsed = parseEmitText(trimmed);
    parsedObj = parsed as unknown as Record<string, unknown>;
    sig = timeSignalFromEmit(parsed, timeZone);
  } catch {
    sig = null;
  }

  if (!sig) {
    if (!opts.includeRawFallback) return null;
    const ns =
      fallbackNsFromRawEmit(trimmed, timeZone, opts.serverTimeStamp) ??
      opts.fallbackNs ??
      0n;
    const at = opts.recordedAt ?? isoUtcFromNs(ns);
    const numField = (k: string): number | undefined => {
      const v = parsedObj?.[k];
      return typeof v === "number" && Number.isSafeInteger(v) ? v : undefined;
    };
    const emitId = numField("!");
    const unitId = numField("Y");
    const seqNum = numField("M");
    const tagNum = numField("N");
    const codeNum = numField("C");
    const msgType = typeof parsedObj?.B === "string" ? parsedObj.B.trim() : "";

    let reason = "unparsed-emit";
    if (msgType === "M" && !parsedObj?.E) {
      reason = "missing-timestamp";
    } else if (msgType === "P" && !parsedObj?.F) {
      reason = "missing-gate-field";
    } else if (msgType && msgType !== "M" && msgType !== "P") {
      reason = `unknown-type:${msgType}`;
    }

    const timer = unitId !== undefined && unitId > 0 ? String(unitId) : undefined;
    const by = timer ? `emit:${timer}` : "emit:raw";
    const id = emitId !== undefined && emitId > 0
      ? `emit:${timer ?? "raw"}:${emitId}`
      : `emit:${timer ?? "raw"}:raw:${seqNum ?? 0}:${ns}`;

    return {
      v: 1,
      op: "raw",
      id,
      ns: ns.toString(),
      at,
      by,
      src: "emit",
      ...(timer ? { timer } : {}),
      ...(tagNum !== undefined && tagNum > 0 ? { tag: String(tagNum) } : {}),
      ...(codeNum !== undefined && codeNum >= 0 ? { code: codeNum } : {}),
      ...(seqNum !== undefined && seqNum >= 0 ? { seq: String(seqNum) } : {}),
      reason,
      ...(opts.rawRef ? { raw: opts.rawRef } : {}),
    };
  }

  const at = opts.recordedAt ?? isoUtcFromNs(sig.ns);
  const by = `emit:${sig.timer}`;
  const cleanId = canonicalEmitId(sig.id);
  if ("tag" in sig) {
    const id = cleanId
      ? `emit:${sig.timer}:${cleanId}`
      : `emit:${sig.timer}:${sig.tag}:${sig.seq}`;
    return {
      v: 1,
      op: "pass",
      id,
      ns: sig.ns.toString(),
      at,
      by,
      src: "emit",
      timer: sig.timer,
      tag: String(sig.tag),
      ...(sig.code !== undefined ? { code: sig.code } : {}),
      seq: sig.seq.toString(),
      ...(opts.rawRef ? { raw: opts.rawRef } : {}),
    };
  }

  const id = cleanId
    ? `emit:${sig.timer}:${cleanId}`
    : `emit:${sig.timer}:gate:${sig.seq}`;
  return {
    v: 1,
    op: "gate",
    id,
    ns: sig.ns.toString(),
    at,
    by,
    src: "emit",
    timer: sig.timer,
    port: [sig.prefix[0], sig.prefix[1]],
    code: sig.code,
    seq: sig.seq.toString(),
    ...(opts.rawRef ? { raw: opts.rawRef } : {}),
  };
};
