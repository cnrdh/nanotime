import type {
  GateKind,
  GateState,
  SignalSource,
  TimeSignalEvent,
  TimeSignalFlag,
  TimeSignalGate,
  TimeSignalPass,
  TimeSignalRaw,
  TimeSignalStart,
  TimeSignalTag,
  TimeSignalVoid,
} from "./signal_event.ts";
import { SIGNAL_EVENT_VERSION } from "./signal_event.ts";

/**
 * NT0 — Nanotime Chunked Columnar TypedArray Binary Frame (prototype v0).
 *
 * One atomic `ArrayBuffer` per chunk or live burst so all TypedArray columns
 * share index `i` with zero cross-stream synchronization bugs and zero-copy
 * views (`new BigInt64Array(buf, off, N)`, `new Uint32Array(...)`, etc.).
 *
 * Layout (all multi-byte columns little-endian & naturally aligned):
 *   [0..3]   Magic "NT0\0"
 *   [4]      Version (0)
 *   [5]      Flags bitmask:
 *              bit 0 (1): FLAG_HAS_IDS — Uint32Array emitId column present
 *              bit 1 (2): FLAG_HAS_AT  — Int32Array atDeltaMs column present
 *              bit 2 (4): FLAG_HAS_TAIL — UTF-8 JSON sparse tail present
 *   [6..7]   deviceCount (uint16)
 *   [8..11]  count N (uint32)
 *   [12..15] tailByteLength (uint32)
 *   [16..23] baseNs (int64, earliest ns in chunk or 0n if empty)
 *   [24..]   deviceTable: deviceCount × (uint16 byteLen + UTF-8 bytes), padded to 8B
 *   [aligned 8B] ns:        BigInt64Array(N)  (exact Unix epoch nanoseconds)
 *   [aligned 4B] subject:   Uint32Array(N)    (numeric tag/chip #, bib, or 0)
 *   [aligned 4B] emitId?:   Uint32Array(N)    (if FLAG_HAS_IDS; 0 = fallback in tail)
 *   [aligned 4B] atDeltaMs?: Int32Array(N)    (if FLAG_HAS_AT; INT32_MIN = fallback in tail)
 *   [aligned 1B] deviceIdx: Uint8Array(N)     (0..254 = deviceTable[idx], 255 = none)
 *   [aligned 1B] opSrc:     Uint8Array(N)     (bits 0..2 = op, bit 3 = subjectIsBib, bits 4..7 = src)
 *   [tail]       sparse JSON array of `[index, extraObj]` for rare/non-hot fields
 */

export const NT0_MAGIC_0 = 0x4e; // 'N'
export const NT0_MAGIC_1 = 0x54; // 'T'
export const NT0_MAGIC_2 = 0x30; // '0'
export const NT0_MAGIC_3 = 0x00;
export const NT0_VERSION = 0;

export const FLAG_HAS_IDS = 1 << 0;
export const FLAG_HAS_AT = 1 << 1;
export const FLAG_HAS_TAIL = 1 << 2;

const HEADER_BYTES = 24;
const INT32_SENTINEL = -2147483648;
const DEVICE_NONE = 255;

const textEnc = new TextEncoder();
const textDec = new TextDecoder();

export const OP_TO_CODE = {
  pass: 0,
  start: 1,
  gate: 2,
  tag: 3,
  flag: 4,
  void: 5,
  raw: 6,
} as const;

export const CODE_TO_OP: readonly TimeSignalEvent["op"][] = [
  "pass",
  "start",
  "gate",
  "tag",
  "flag",
  "void",
  "raw",
];

export const SRC_TO_CODE: Record<SignalSource, number> = {
  emit: 0,
  gate: 1,
  photocell: 2,
  operator: 3,
  camera: 4,
  ble: 5,
  rfid: 6,
  manual: 7,
  system: 8,
};

export const CODE_TO_SRC: readonly SignalSource[] = [
  "emit",
  "gate",
  "photocell",
  "operator",
  "camera",
  "ble",
  "rfid",
  "manual",
  "system",
];

export interface EncodeSignalFrameOptions {
  /** Include reconstructible event IDs (`emit:<device>:<num>` + sparse fallback). Default `true`. */
  includeIds?: boolean;
  /** Include `at` recording timestamp delta (`Int32Array` ms + sparse fallback). Default `true`. */
  includeAt?: boolean;
  /** Preserve inline `raw` string on non-`op:"raw"` events. Default `false` (omitted on hot path). */
  includeRaw?: boolean;
}

export interface SignalFrameView {
  readonly version: number;
  readonly flags: number;
  readonly count: number;
  readonly baseNs: bigint;
  readonly devices: readonly string[];
  /** Zero-copy view of Unix epoch nanoseconds. */
  readonly ns: BigInt64Array;
  /** Zero-copy view of numeric chip/tag ID or bib (`0` when absent/non-numeric). */
  readonly subject: Uint32Array;
  /** Zero-copy view of device index (`255` = none). */
  readonly deviceIdx: Uint8Array;
  /** Zero-copy view of packed `(src << 4) | (subjectIsBib << 3) | op`. */
  readonly opSrc: Uint8Array;
  /** Zero-copy view of numeric Emit incident ID (`0` = see sparse tail), if `FLAG_HAS_IDS`. */
  readonly emitId: Uint32Array | null;
  /** Zero-copy view of `(at - ns)` in ms (`-2147483648` = see sparse tail), if `FLAG_HAS_AT`. */
  readonly atDeltaMs: Int32Array | null;
  /** Raw UTF-8 slice of sparse tail JSON, if `FLAG_HAS_TAIL`. */
  readonly tailBytes: Uint8Array | null;
}

const alignUp = (offset: number, alignment: number): number =>
  (offset + alignment - 1) & ~(alignment - 1);

const parseUint32Strict = (val: string | undefined): number | null => {
  if (!val || val.length > 10) return null;
  for (let i = 0; i < val.length; i++) {
    const c = val.charCodeAt(i);
    if (c < 48 || c > 57) return null;
  }
  const n = Number(val);
  if (!Number.isSafeInteger(n) || n <= 0 || n > 0xffff_ffff) return null;
  // Reject leading-zero strings like "0123" so roundtrip is exact
  if (val.charCodeAt(0) === 48) return null;
  return n;
};

const extractEmitNumericId = (
  id: string,
  src: SignalSource,
  device: string | undefined,
): number | null => {
  if (!device) return null;
  if (src !== "emit" && src !== "gate" && src !== "photocell") return null;
  const prefix = `emit:${device}:`;
  if (!id.startsWith(prefix)) return null;
  return parseUint32Strict(id.slice(prefix.length));
};

type SparseExtra = Record<string, unknown>;

export const encodeSignalFrame = (
  events: readonly TimeSignalEvent[],
  opts: EncodeSignalFrameOptions = {},
): Uint8Array => {
  const includeIds = opts.includeIds ?? true;
  const includeAt = opts.includeAt ?? true;
  const includeRaw = opts.includeRaw ?? false;
  const n = events.length;

  // 1. Build device string table (up to 254 distinct devices; overflow falls back to sparse tail)
  const devices: string[] = [];
  const deviceMap = new Map<string, number>();
  const deviceBytesList: Uint8Array[] = [];
  let deviceTableBytes = 0;
  let baseNs = n > 0 ? events[0].ns : 0n;

  for (let i = 0; i < n; i++) {
    const ev = events[i];
    if (ev.ns < baseNs) baseNs = ev.ns;
    const dev = ev.device ?? ("timer" in ev ? ev.timer : undefined);
    if (dev && !deviceMap.has(dev) && devices.length < 255) {
      deviceMap.set(dev, devices.length);
      devices.push(dev);
      const b = textEnc.encode(dev);
      deviceBytesList.push(b);
      deviceTableBytes += 2 + b.byteLength;
    }
  }

  // 2. Pre-scan sparse extras so we know exact final buffer size upfront (single allocation!)
  const sparseEntries: [number, SparseExtra][] = [];
  const emitIdsTemp = includeIds ? new Uint32Array(n) : null;
  const atDeltaTemp = includeAt ? new Int32Array(n) : null;
  const subjectTemp = new Uint32Array(n);
  const devIdxTemp = new Uint8Array(n);
  const opSrcTemp = new Uint8Array(n);

  for (let i = 0; i < n; i++) {
    const ev = events[i];
    const opCode = OP_TO_CODE[ev.op];
    const srcCode = SRC_TO_CODE[ev.src] ?? 8;
    const dev = ev.device ?? ("timer" in ev ? ev.timer : undefined);
    const devIdx = dev !== undefined ? (deviceMap.get(dev) ?? DEVICE_NONE) : DEVICE_NONE;
    devIdxTemp[i] = devIdx;

    let extra: SparseExtra | null = null;
    const setExtra = (k: string, v: unknown) => {
      if (!extra) extra = {};
      extra[k] = v;
    };

    if (dev !== undefined && devIdx === DEVICE_NONE) {
      setExtra("device", dev);
    }
    if (ev.v !== SIGNAL_EVENT_VERSION) setExtra("v", ev.v);
    if (ev.by !== undefined) setExtra("by", ev.by);
    if (ev.note !== undefined) setExtra("note", ev.note);
    if (ev.raw !== undefined && (includeRaw || ev.op === "raw")) {
      setExtra("raw", ev.raw);
    }

    if (emitIdsTemp) {
      const numericId = extractEmitNumericId(ev.id, ev.src, dev);
      if (numericId !== null && devIdx !== DEVICE_NONE) {
        emitIdsTemp[i] = numericId;
      } else {
        emitIdsTemp[i] = 0;
        setExtra("id", ev.id);
      }
    }

    if (atDeltaTemp) {
      const diffNs = ev.at.epochNanoseconds - ev.ns;
      const remNs = diffNs % 1_000_000n;
      const diffMsBig = diffNs / 1_000_000n;
      if (
        remNs === 0n &&
        diffMsBig > BigInt(INT32_SENTINEL) &&
        diffMsBig <= 2147483647n
      ) {
        atDeltaTemp[i] = Number(diffMsBig);
      } else {
        atDeltaTemp[i] = INT32_SENTINEL;
        setExtra("at", ev.at.epochNanoseconds.toString());
      }
    }

    let subjectVal = 0;
    let subjectIsBib = 0;

    switch (ev.op) {
      case "pass": {
        if (ev.tag !== undefined) {
          const parsed = parseUint32Strict(ev.tag);
          if (parsed !== null) {
            subjectVal = parsed;
          } else {
            setExtra("tag", ev.tag);
          }
          if (ev.bib !== undefined) setExtra("bib", ev.bib);
        } else if (ev.bib !== undefined && ev.bib > 0 && ev.bib <= 0xffff_ffff) {
          subjectVal = ev.bib;
          subjectIsBib = 1;
        } else if (ev.bib !== undefined) {
          setExtra("bib", ev.bib);
        }
        if (ev.athleteId !== undefined) setExtra("athleteId", ev.athleteId);
        if (ev.station !== undefined) setExtra("station", ev.station);
        if (ev.code !== undefined) setExtra("code", ev.code);
        if (ev.seq !== undefined) setExtra("seq", ev.seq);
        break;
      }
      case "start": {
        if (ev.tag !== undefined) {
          const parsed = parseUint32Strict(ev.tag);
          if (parsed !== null) {
            subjectVal = parsed;
          } else {
            setExtra("tag", ev.tag);
          }
          if (ev.bib !== undefined) setExtra("bib", ev.bib);
        } else if (ev.bib !== undefined && ev.bib > 0 && ev.bib <= 0xffff_ffff) {
          subjectVal = ev.bib;
          subjectIsBib = 1;
        } else if (ev.bib !== undefined) {
          setExtra("bib", ev.bib);
        }
        if (ev.athleteId !== undefined) setExtra("athleteId", ev.athleteId);
        break;
      }
      case "gate": {
        if (ev.gate !== undefined) setExtra("gate", ev.gate);
        if (ev.state !== undefined) setExtra("state", ev.state);
        if (ev.port !== undefined) setExtra("port", ev.port);
        if (ev.code !== undefined) setExtra("code", ev.code);
        if (ev.seq !== undefined) setExtra("seq", ev.seq);
        break;
      }
      case "tag": {
        setExtra("athleteId", ev.athleteId);
        if (ev.add !== undefined) setExtra("add", ev.add);
        if (ev.remove !== undefined) setExtra("remove", ev.remove);
        break;
      }
      case "flag": {
        setExtra("athleteId", ev.athleteId);
        setExtra("status", ev.status);
        break;
      }
      case "void": {
        setExtra("target", ev.target);
        break;
      }
      case "raw": {
        if (ev.tag !== undefined) {
          const parsed = parseUint32Strict(ev.tag);
          if (parsed !== null) {
            subjectVal = parsed;
          } else {
            setExtra("tag", ev.tag);
          }
        }
        if (ev.reason !== undefined) setExtra("reason", ev.reason);
        if (ev.code !== undefined) setExtra("code", ev.code);
        if (ev.seq !== undefined) setExtra("seq", ev.seq);
        break;
      }
    }

    subjectTemp[i] = subjectVal;
    opSrcTemp[i] = (srcCode << 4) | (subjectIsBib << 3) | opCode;
    if (extra) sparseEntries.push([i, extra]);
  }

  const tailBytes = sparseEntries.length > 0
    ? textEnc.encode(JSON.stringify(sparseEntries))
    : null;

  let flags = 0;
  if (includeIds) flags |= FLAG_HAS_IDS;
  if (includeAt) flags |= FLAG_HAS_AT;
  if (tailBytes && tailBytes.byteLength > 0) flags |= FLAG_HAS_TAIL;

  // 3. Compute exact aligned offsets
  const nsOffset = alignUp(HEADER_BYTES + deviceTableBytes, 8);
  const subjectOffset = nsOffset + n * 8;
  let cursor = subjectOffset + n * 4;
  const emitIdOffset = includeIds ? cursor : 0;
  if (includeIds) cursor += n * 4;
  const atDeltaOffset = includeAt ? cursor : 0;
  if (includeAt) cursor += n * 4;
  const deviceIdxOffset = cursor;
  cursor += n;
  const opSrcOffset = cursor;
  cursor += n;
  const tailOffset = cursor;
  const totalBytes = tailOffset + (tailBytes?.byteLength ?? 0);

  // 4. Write single ArrayBuffer
  const buf = new ArrayBuffer(totalBytes);
  const u8 = new Uint8Array(buf);
  const dv = new DataView(buf);

  u8[0] = NT0_MAGIC_0;
  u8[1] = NT0_MAGIC_1;
  u8[2] = NT0_MAGIC_2;
  u8[3] = NT0_MAGIC_3;
  u8[4] = NT0_VERSION;
  u8[5] = flags;
  dv.setUint16(6, devices.length, true);
  dv.setUint32(8, n, true);
  dv.setUint32(12, tailBytes?.byteLength ?? 0, true);
  dv.setBigInt64(16, baseNs, true);

  let devCursor = HEADER_BYTES;
  for (const db of deviceBytesList) {
    dv.setUint16(devCursor, db.byteLength, true);
    devCursor += 2;
    u8.set(db, devCursor);
    devCursor += db.byteLength;
  }

  const nsView = new BigInt64Array(buf, nsOffset, n);
  for (let i = 0; i < n; i++) {
    nsView[i] = events[i].ns;
  }
  new Uint32Array(buf, subjectOffset, n).set(subjectTemp);
  if (emitIdsTemp) {
    new Uint32Array(buf, emitIdOffset, n).set(emitIdsTemp);
  }
  if (atDeltaTemp) {
    new Int32Array(buf, atDeltaOffset, n).set(atDeltaTemp);
  }
  u8.set(devIdxTemp, deviceIdxOffset);
  u8.set(opSrcTemp, opSrcOffset);
  if (tailBytes) {
    u8.set(tailBytes, tailOffset);
  }

  return u8;
};

/**
 * Zero-copy view over an NT0 binary frame.
 * Throws if magic/version/bounds are invalid.
 * Note: if `bytes.byteOffset` is not 8-byte aligned, copies once into an aligned ArrayBuffer.
 */
export const viewSignalFrame = (bytes: Uint8Array): SignalFrameView => {
  if (bytes.byteLength < HEADER_BYTES) {
    throw new Error(`NT0 frame too short: ${bytes.byteLength} bytes`);
  }
  if (
    bytes[0] !== NT0_MAGIC_0 ||
    bytes[1] !== NT0_MAGIC_1 ||
    bytes[2] !== NT0_MAGIC_2 ||
    bytes[3] !== NT0_MAGIC_3
  ) {
    throw new Error("Invalid NT0 magic header");
  }
  const version = bytes[4];
  if (version !== NT0_VERSION) {
    throw new Error(`Unsupported NT0 version: ${version}`);
  }

  // Ensure 8-byte alignment for zero-copy BigInt64Array / Uint32Array views
  const aligned = (bytes.byteOffset & 7) === 0
    ? bytes
    : bytes.slice();
  const buf = aligned.buffer;
  const baseOff = aligned.byteOffset;
  const dv = new DataView(buf, baseOff, aligned.byteLength);

  const flags = aligned[5];
  const deviceCount = dv.getUint16(6, true);
  const count = dv.getUint32(8, true);
  const tailByteLength = dv.getUint32(12, true);
  const baseNs = dv.getBigInt64(16, true);

  let devCursor = HEADER_BYTES;
  const devices: string[] = new Array(deviceCount);
  for (let d = 0; d < deviceCount; d++) {
    if (devCursor + 2 > aligned.byteLength) {
      throw new Error("Truncated NT0 device table");
    }
    const len = dv.getUint16(devCursor, true);
    devCursor += 2;
    if (devCursor + len > aligned.byteLength) {
      throw new Error("Truncated NT0 device entry");
    }
    devices[d] = textDec.decode(aligned.subarray(devCursor, devCursor + len));
    devCursor += len;
  }

  const includeIds = (flags & FLAG_HAS_IDS) !== 0;
  const includeAt = (flags & FLAG_HAS_AT) !== 0;
  const hasTail = (flags & FLAG_HAS_TAIL) !== 0;

  const nsOffset = alignUp(devCursor, 8);
  const subjectOffset = nsOffset + count * 8;
  let cursor = subjectOffset + count * 4;
  const emitIdOffset = includeIds ? cursor : 0;
  if (includeIds) cursor += count * 4;
  const atDeltaOffset = includeAt ? cursor : 0;
  if (includeAt) cursor += count * 4;
  const deviceIdxOffset = cursor;
  cursor += count;
  const opSrcOffset = cursor;
  cursor += count;
  const tailOffset = cursor;

  if (tailOffset + tailByteLength > aligned.byteLength) {
    throw new Error("Truncated NT0 frame payload");
  }

  return {
    version,
    flags,
    count,
    baseNs,
    devices,
    ns: new BigInt64Array(buf, baseOff + nsOffset, count),
    subject: new Uint32Array(buf, baseOff + subjectOffset, count),
    emitId: includeIds ? new Uint32Array(buf, baseOff + emitIdOffset, count) : null,
    atDeltaMs: includeAt ? new Int32Array(buf, baseOff + atDeltaOffset, count) : null,
    deviceIdx: aligned.subarray(deviceIdxOffset, deviceIdxOffset + count),
    opSrc: aligned.subarray(opSrcOffset, opSrcOffset + count),
    tailBytes: hasTail && tailByteLength > 0
      ? aligned.subarray(tailOffset, tailOffset + tailByteLength)
      : null,
  };
};

/** Materialize a full `TimeSignalEvent[]` array from an NT0 binary frame. */
export const decodeSignalFrame = (bytes: Uint8Array): TimeSignalEvent[] => {
  const view = viewSignalFrame(bytes);
  const { count, devices, ns, subject, emitId, atDeltaMs, deviceIdx, opSrc, tailBytes } = view;

  let sparseMap: Map<number, SparseExtra> | null = null;
  if (tailBytes) {
    const parsed = JSON.parse(textDec.decode(tailBytes)) as [number, SparseExtra][];
    sparseMap = new Map(parsed);
  }

  const out: TimeSignalEvent[] = new Array(count);

  for (let i = 0; i < count; i++) {
    const packed = opSrc[i];
    const op = CODE_TO_OP[packed & 0x07] ?? "raw";
    const subjectIsBib = (packed & 0x08) !== 0;
    const src = CODE_TO_SRC[(packed >>> 4) & 0x0f] ?? "system";
    const devIdx = deviceIdx[i];
    const extra = sparseMap?.get(i);
    const device = devIdx !== DEVICE_NONE
      ? devices[devIdx]
      : (typeof extra?.device === "string" ? extra.device : undefined);

    const evNs = ns[i];
    let atNs = evNs;
    if (extra && typeof extra.at === "string") {
      atNs = BigInt(extra.at);
    } else if (atDeltaMs) {
      const deltaMs = atDeltaMs[i];
      if (deltaMs !== INT32_SENTINEL) {
        atNs = evNs + BigInt(deltaMs) * 1_000_000n;
      }
    }

    let id: string;
    if (extra && typeof extra.id === "string") {
      id = extra.id;
    } else if (emitId && emitId[i] !== 0 && device) {
      id = `emit:${device}:${emitId[i]}`;
    } else {
      id = `${src}:${device ?? "0"}:${i}:${evNs}`;
    }

    const base = {
      v: (extra?.v === 1 ? 1 : SIGNAL_EVENT_VERSION) as 0 | 1,
      id,
      ns: evNs,
      at: Temporal.Instant.fromEpochNanoseconds(atNs),
      src,
      ...(device !== undefined ? { device } : {}),
      ...(typeof extra?.by === "string" ? { by: extra.by } : {}),
      ...(typeof extra?.raw === "string" ? { raw: extra.raw } : {}),
      ...(typeof extra?.note === "string" ? { note: extra.note } : {}),
    };

    const subj = subject[i];

    switch (op) {
      case "pass": {
        const ev: TimeSignalPass = { ...base, op: "pass" };
        if (subj !== 0) {
          if (subjectIsBib) ev.bib = subj;
          else ev.tag = String(subj);
        }
        if (typeof extra?.tag === "string") ev.tag = extra.tag;
        if (typeof extra?.bib === "number") ev.bib = extra.bib;
        if (typeof extra?.athleteId === "string") ev.athleteId = extra.athleteId;
        if (typeof extra?.station === "string") ev.station = extra.station;
        if (typeof extra?.code === "number") ev.code = extra.code;
        if (typeof extra?.seq === "string") ev.seq = extra.seq;
        out[i] = ev;
        break;
      }
      case "start": {
        const ev: TimeSignalStart = { ...base, op: "start" };
        if (subj !== 0) {
          if (subjectIsBib) ev.bib = subj;
          else ev.tag = String(subj);
        }
        if (typeof extra?.tag === "string") ev.tag = extra.tag;
        if (typeof extra?.bib === "number") ev.bib = extra.bib;
        if (typeof extra?.athleteId === "string") ev.athleteId = extra.athleteId;
        out[i] = ev;
        break;
      }
      case "gate": {
        const ev: TimeSignalGate = { ...base, op: "gate" };
        if (typeof extra?.gate === "string") ev.gate = extra.gate as GateKind;
        if (typeof extra?.state === "string") ev.state = extra.state as GateState;
        if (Array.isArray(extra?.port) && extra.port.length === 2) {
          ev.port = [Number(extra.port[0]), Number(extra.port[1])];
        }
        if (typeof extra?.code === "number") ev.code = extra.code;
        if (typeof extra?.seq === "string") ev.seq = extra.seq;
        out[i] = ev;
        break;
      }
      case "tag": {
        const ev: TimeSignalTag = {
          ...base,
          op: "tag",
          athleteId: String(extra?.athleteId ?? ""),
        };
        if (Array.isArray(extra?.add)) ev.add = extra.add.map(String);
        if (Array.isArray(extra?.remove)) ev.remove = extra.remove.map(String);
        out[i] = ev;
        break;
      }
      case "flag": {
        const ev: TimeSignalFlag = {
          ...base,
          op: "flag",
          athleteId: String(extra?.athleteId ?? ""),
          status: (extra?.status ?? null) as TimeSignalFlag["status"],
        };
        out[i] = ev;
        break;
      }
      case "void": {
        const ev: TimeSignalVoid = {
          ...base,
          op: "void",
          target: String(extra?.target ?? ""),
        };
        out[i] = ev;
        break;
      }
      case "raw": {
        const ev: TimeSignalRaw = { ...base, op: "raw" };
        if (subj !== 0) ev.tag = String(subj);
        if (typeof extra?.tag === "string") ev.tag = extra.tag;
        if (typeof extra?.reason === "string") ev.reason = extra.reason;
        if (typeof extra?.code === "number") ev.code = extra.code;
        if (typeof extra?.seq === "string") ev.seq = extra.seq;
        out[i] = ev;
        break;
      }
    }
  }

  return out;
};

/**
 * Ultra-lean derived spectator frame (`NTS0`): 12 bytes/pass raw, 100% zero-copy.
 *   [0..3]   Magic "NTS0"
 *   [4..7]   count N (uint32)
 *   [8..]    ns:      BigInt64Array(N)  (8B aligned)
 *            bib:     Uint16Array(N)    (2B aligned)
 *            station: Uint8Array(N)
 *            kind:    Uint8Array(N)     (0=pass, 1=start, 2=finish)
 */
export interface SpectatorPassRow {
  ns: bigint;
  bib: number;
  station: number;
  kind: number;
}

export interface SpectatorFrameView {
  readonly count: number;
  readonly ns: BigInt64Array;
  readonly bib: Uint16Array;
  readonly station: Uint8Array;
  readonly kind: Uint8Array;
}

export const encodeSpectatorFrame = (
  rows: readonly SpectatorPassRow[],
): Uint8Array => {
  const n = rows.length;
  const nsOff = 8;
  const bibOff = nsOff + n * 8;
  const stOff = bibOff + n * 2;
  const kindOff = stOff + n;
  const buf = new ArrayBuffer(kindOff + n);
  const u8 = new Uint8Array(buf);
  const dv = new DataView(buf);
  u8[0] = 0x4e; // N
  u8[1] = 0x54; // T
  u8[2] = 0x53; // S
  u8[3] = 0x30; // 0
  dv.setUint32(4, n, true);

  const nsView = new BigInt64Array(buf, nsOff, n);
  const bibView = new Uint16Array(buf, bibOff, n);
  const stView = u8.subarray(stOff, stOff + n);
  const kindView = u8.subarray(kindOff, kindOff + n);
  for (let i = 0; i < n; i++) {
    const r = rows[i];
    nsView[i] = r.ns;
    bibView[i] = r.bib & 0xffff;
    stView[i] = r.station & 0xff;
    kindView[i] = r.kind & 0xff;
  }
  return u8;
};

export const viewSpectatorFrame = (bytes: Uint8Array): SpectatorFrameView => {
  if (
    bytes.byteLength < 8 ||
    bytes[0] !== 0x4e ||
    bytes[1] !== 0x54 ||
    bytes[2] !== 0x53 ||
    bytes[3] !== 0x30
  ) {
    throw new Error("Invalid NTS0 spectator frame");
  }
  const aligned = (bytes.byteOffset & 7) === 0 ? bytes : bytes.slice();
  const buf = aligned.buffer;
  const baseOff = aligned.byteOffset;
  const dv = new DataView(buf, baseOff, aligned.byteLength);
  const count = dv.getUint32(4, true);
  const nsOff = 8;
  const bibOff = nsOff + count * 8;
  const stOff = bibOff + count * 2;
  const kindOff = stOff + count;
  if (kindOff + count > aligned.byteLength) {
    throw new Error("Truncated NTS0 frame");
  }
  return {
    count,
    ns: new BigInt64Array(buf, baseOff + nsOff, count),
    bib: new Uint16Array(buf, baseOff + bibOff, count),
    station: aligned.subarray(stOff, stOff + count),
    kind: aligned.subarray(kindOff, kindOff + count),
  };
};
