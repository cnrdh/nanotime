import { formatEmitElapsedNs } from "../ingest/emit/elapsed.ts";
import { formatEmitClockAndServerTs } from "../helpers/fast_time.ts";
import { parseEmitText } from "../ingest/emit/parse.ts";
import { timeSignalFromEmit } from "../ingest/emit/to_time_signal.ts";
import type { GateSignal, TimeSignal } from "../kv/time_signal.ts";
import type { StarterStatusFlag, TagGuess } from "../types.ts";

export const SIGNAL_EVENT_VERSION = 0 as const;

export type SignalSource =
  | "gate"
  | "operator"
  | "emit"
  | "camera"
  | "photocell"
  | "ble"
  | "rfid"
  | "manual"
  | "system";

export type GateKind = "start" | "finish" | "aux";
export type GateState = "trigger" | "release" | "open" | "closed";

export interface TimeSignalBase {
  /** Schema version (`0` = pre-1.0 generic time signal; `1` = legacy Emit-shaped v1). */
  v: 0 | 1;
  /** Unique immutable event identifier (hardware ID or ULID). */
  id: string;
  /** Event effective timestamp in Unix epoch nanoseconds. */
  ns: bigint;
  /** Signal source category. */
  src: SignalSource;
  /** Hardware timer serial (e.g. `"876200564"`, `"camera-1"`). */
  timer?: string;
  /** Operator / actor attribution (omitted when redundant with `src` + `timer`). */
  by?: string;
  /** Verbatim inline raw source message (or legacy `"raw/emit/<chunk>#L<n>"` ref on v1 chunks). */
  raw?: string;
  /** Optional operator/audit note explaining manual edit or correction. */
  note?: string;
}

export interface TimeSignalStart extends TimeSignalBase {
  op: "start";
  /** Hardware chip counter since reset; never an official start or result. */
  elapsedNs?: bigint;
  /** Athlete ID when explicitly attributed (e.g. `src: "operator"` or matched start). */
  athleteId?: string;
  /** Athlete bib (informational / fallback when entered by an operator). */
  bib?: number;
  /** Transponder/chip/BLE tag ID when a tag station (without a gate) is used as start. */
  tag?: string;
}

export interface TimeSignalPass extends TimeSignalBase {
  op: "pass";
  /** Hardware chip counter since reset; independent of receiver timestamp. */
  elapsedNs?: bigint;
  /** Logical station role or name when entered directly (`"finish"`, `"pass"`, etc.). */
  station?: string;
  /** Transponder/chip/BLE tag ID (when from a tag reader). */
  tag?: string;
  /** Athlete ID (when entered directly from camera/manual without a chip). */
  athleteId?: string;
  /** Athlete bib (informational / fallback when entered manually). */
  bib?: number;
  /** @deprecated Legacy v1 Emit post code (lives inside `raw` in v0). */
  code?: number;
  /** @deprecated Legacy v1 hardware sequence number (lives inside `raw` in v0). */
  seq?: string;
}

export interface TimeSignalGate extends TimeSignalBase {
  op: "gate";
  /** Logical gate channel (`"start"`, `"finish"`, or `"aux"`). */
  gate?: GateKind;
  /** Gate contact/beam state (`"trigger"` or `"release"`; legacy `"closed"` / `"open"`). */
  state?: GateState;
  /** @deprecated Legacy v1 Emit `[gate, status]` tuple (replaced by `gate` + `state` in v0). */
  port?: [number, number];
  /** @deprecated Legacy v1 Emit post code (lives inside `raw` in v0). */
  code?: number;
  /** @deprecated Legacy v1 hardware sequence number (lives inside `raw` in v0). */
  seq?: string;
}

export interface TimeSignalTag extends TimeSignalBase {
  op: "tag";
  athleteId: string;
  add?: string[];
  remove?: string[];
  /** Evidence retained when an operator confirms or rejects a provisional link. */
  guess?: TagGuess;
}

export interface TimeSignalFlag extends TimeSignalBase {
  op: "flag";
  athleteId: string;
  /** `null` clears a previously set flag. */
  status: StarterStatusFlag | null;
}

export interface TimeSignalVoid extends TimeSignalBase {
  op: "void";
  /** Target event `id` (or canonical signal key) being retracted. */
  target: string;
}

export interface TimeSignalRaw extends TimeSignalBase {
  op: "raw";
  /** Transponder/chip ID if extractable. */
  tag?: string;
  /** Diagnostic reason why this line was archived raw instead of parsed as pass/gate. */
  reason?: string;
  /** @deprecated Legacy v1 Emit post code. */
  code?: number;
  /** @deprecated Legacy v1 hardware sequence number. */
  seq?: string;
}

export type TimeSignalEvent =
  | TimeSignalStart
  | TimeSignalPass
  | TimeSignalGate
  | TimeSignalTag
  | TimeSignalFlag
  | TimeSignalVoid
  | TimeSignalRaw;

/** Wire / JSON representation stored in NDJSON chunks, R2, and DB JSON columns. */
export type TimeSignalJson<T extends TimeSignalEvent = TimeSignalEvent> =
  T extends TimeSignalEvent
    ? Omit<T, "ns" | "elapsedNs"> & { ns: string; elapsedNs?: string }
    : never;

export const serializeTimeSignal = <T extends TimeSignalEvent>(
  ev: T,
): TimeSignalJson<T> =>
  ({
    ...ev,
    ns: ev.ns.toString(),
    ...("elapsedNs" in ev && ev.elapsedNs !== undefined ? { elapsedNs: ev.elapsedNs.toString() } : {}),
  }) as unknown as TimeSignalJson<T>;

export const stringifyTimeSignal = (ev: TimeSignalEvent): string =>
  JSON.stringify(serializeTimeSignal(ev));

export const parseTimeSignal = (
  raw: TimeSignalJson | TimeSignalEvent | Record<string, unknown>,
): TimeSignalEvent => {
  const ns = typeof raw.ns === "bigint" ? raw.ns : BigInt(String(raw.ns));
  // Strip deprecated legacy `at` and `device` fields from older v0/v1 chunks
  const {
    at: _legacyAt,
    device: legacyDevice,
    ...rest
  } = raw as Record<string, unknown>;
  const timer = typeof rest.timer === "string" && rest.timer.trim()
    ? rest.timer
    : typeof legacyDevice === "string" && legacyDevice.trim()
    ? legacyDevice
    : undefined;
  return {
    ...rest,
    ...(timer !== undefined ? { timer } : {}),
    ns,
    ...("elapsedNs" in raw && raw.elapsedNs != null ? { elapsedNs: BigInt(String(raw.elapsedNs)) } : {}),
  } as TimeSignalEvent;
};

/** Backwards-compatible aliases for `TimeSignal*` interfaces. */
export type SignalEventBase = TimeSignalBase;
export type StartSignalEvent = TimeSignalStart;
export type StartOverrideEvent = TimeSignalStart;
export type PassSignalEvent = TimeSignalPass;
export type GateSignalEvent = TimeSignalGate;
export type TagLinkEvent = TimeSignalTag;
export type FlagChangeEvent = TimeSignalFlag;
export type VoidSignalEvent = TimeSignalVoid;
export type RawSignalEvent = TimeSignalRaw;
export type RaceSignalEvent = TimeSignalEvent;

export const emitPortToGate = (
  port: readonly [number, number],
): { gate: GateKind; state: "trigger" | "release" } => ({
  gate: port[0] === 0 ? "start" : port[0] === 1 ? "finish" : "aux",
  state: port[1] === 1 ? "trigger" : "release",
});

export const resolveGateChannel = (
  ev: Pick<TimeSignalGate, "gate" | "state" | "port">,
): { gate: GateKind; state: "trigger" | "release" } => {
  if (ev.gate && ev.state) {
    const state = ev.state === "trigger" || ev.state === "closed"
      ? "trigger"
      : "release";
    return { gate: ev.gate, state };
  }
  if (ev.port) {
    return emitPortToGate(ev.port);
  }
  return { gate: ev.gate ?? "aux", state: "release" };
};

export const isOperatorSource = (src: SignalSource): boolean =>
  src === "operator" || src === "manual";

export const signalTimer = (ev: TimeSignalEvent): string | undefined =>
  ev.timer;

export const signalActor = (ev: TimeSignalEvent): string => {
  if (ev.by) return ev.by;
  const timer = signalTimer(ev);
  return timer ? `${ev.src}:${timer}` : ev.src;
};

export const isLegacyRawChunkRef = (raw: string | undefined): boolean =>
  Boolean(raw && /^raw\/emit\/[\w.-]+#L\d+$/.test(raw));

export const compareSignalEvents = (
  a: Pick<TimeSignalEvent, "ns" | "id">,
  b: Pick<TimeSignalEvent, "ns" | "id">,
): number => {
  if (a.ns < b.ns) return -1;
  if (a.ns > b.ns) return 1;
  return a.id.localeCompare(b.id);
};

const formatClockAndServerTs = (ns: bigint, timeZone: string) =>
  formatEmitClockAndServerTs(ns, timeZone);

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
  const elapsed = sig.elapsedNs === undefined ? "" : `\tT${formatEmitElapsedNs(sig.elapsedNs)}`;
  return `!${id}\tY${sig.timer}\tBM\tE${clock}\tN${sig.tag}\tC${code}\tM${sig.seq}${elapsed}\tz${serverTs}`;
};

export const synthesizeEmitGateLine = (
  sig: GateSignal,
  timeZone: string,
): string => {
  const { clock, serverTs } = formatClockAndServerTs(sig.ns, timeZone);
  const id = syntheticEmitBangId(sig.id, sig.seq);
  return `!${id}\tY${sig.timer}\tBP\tF${sig.prefix[0]}-${sig.prefix[1]} ${clock}\tC${sig.code}\tM${sig.seq}\tz${serverTs}`;
};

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
    /** Inline verbatim raw string override; defaults to `rawLine.trim()`. Pass `false` to omit. */
    raw?: string | false;
    serverTimeStamp?: string;
    fallbackNs?: bigint;
    includeRawFallback?: boolean;
    /** Dedicated start-only chip timer serials (emit `op: "start"` instead of `op: "pass"`). */
    startTimers?: ReadonlySet<string>;
  } = {},
): TimeSignalPass | TimeSignalStart | TimeSignalGate | TimeSignalRaw | null => {
  const trimmed = rawLine.trim();
  if (!trimmed) return null;
  const rawField = opts.raw === false ? undefined : (opts.raw ?? trimmed);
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
    const numField = (k: string): number | undefined => {
      const v = parsedObj?.[k];
      return typeof v === "number" && Number.isSafeInteger(v) ? v : undefined;
    };
    const emitId = numField("!");
    const unitId = numField("Y");
    const seqNum = numField("M");
    const tagNum = numField("N");
    const msgType = typeof parsedObj?.B === "string" ? parsedObj.B.trim() : "";

    let reason = "unparsed-emit";
    if (msgType === "M" && !parsedObj?.E) {
      reason = "missing-timestamp";
    } else if (msgType === "P" && !parsedObj?.F) {
      reason = "missing-gate-field";
    } else if (msgType && msgType !== "M" && msgType !== "P") {
      reason = `unknown-type:${msgType}`;
    }

    const timer = unitId !== undefined && unitId > 0
      ? String(unitId)
      : undefined;
    const id = emitId !== undefined && emitId > 0
      ? `emit:${timer ?? "raw"}:${emitId}`
      : `emit:${timer ?? "raw"}:raw:${seqNum ?? 0}:${ns}`;

    return {
      v: SIGNAL_EVENT_VERSION,
      op: "raw",
      id,
      ns,
      src: "emit",
      ...(timer ? { timer } : {}),
      ...(tagNum !== undefined && tagNum > 0 ? { tag: String(tagNum) } : {}),
      reason,
      ...(rawField ? { raw: rawField } : {}),
    };
  }

  const cleanId = canonicalEmitId(sig.id);
  if ("tag" in sig) {
    const id = cleanId
      ? `emit:${sig.timer}:${cleanId}`
      : `emit:${sig.timer}:${sig.tag}:${sig.seq}`;
    if (opts.startTimers?.has(sig.timer)) {
      return {
        v: SIGNAL_EVENT_VERSION,
        op: "start",
        id,
        ns: sig.ns,
        src: "emit",
        timer: sig.timer,
        tag: String(sig.tag),
        ...(sig.elapsedNs !== undefined ? { elapsedNs: sig.elapsedNs } : {}),
        ...(rawField ? { raw: rawField } : {}),
      };
    }
    return {
      v: SIGNAL_EVENT_VERSION,
      op: "pass",
      id,
      ns: sig.ns,
      src: "emit",
      timer: sig.timer,
      tag: String(sig.tag),
      ...(sig.elapsedNs !== undefined ? { elapsedNs: sig.elapsedNs } : {}),
      ...(rawField ? { raw: rawField } : {}),
    };
  }

  const id = cleanId
    ? `emit:${sig.timer}:${cleanId}`
    : `emit:${sig.timer}:gate:${sig.seq}`;
  const ch = emitPortToGate([sig.prefix[0], sig.prefix[1]]);

  if (ch.gate === "start" && ch.state === "trigger") {
    return {
      v: SIGNAL_EVENT_VERSION,
      op: "start",
      id,
      ns: sig.ns,
      src: "gate",
      timer: sig.timer,
      ...(rawField ? { raw: rawField } : {}),
    };
  }

  if (ch.gate === "finish" && ch.state === "trigger") {
    return {
      v: SIGNAL_EVENT_VERSION,
      op: "pass",
      id,
      ns: sig.ns,
      src: "photocell",
      timer: sig.timer,
      station: "finish",
      ...(rawField ? { raw: rawField } : {}),
    };
  }

  return {
    v: SIGNAL_EVENT_VERSION,
    op: "gate",
    id,
    ns: sig.ns,
    src: "gate",
    timer: sig.timer,
    gate: ch.gate,
    state: ch.state,
    ...(rawField ? { raw: rawField } : {}),
  };
};
