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
 * NTE0 — Nanotime Chunked Columnar TypedArray Event Frame (variant `E`, v0).
 *
 * Magic naming convention: 4 printable ASCII bytes `NT<X><V>`:
 *   - `NTE0` (`.nte0`) = authoritative TimeSignalEvent frame (v0)
 *   - `NTS0` (`.nts0`) = derived Spectator pass frame (v0)
 *
 * One atomic `ArrayBuffer` per chunk or live burst so all TypedArray columns
 * share index `i` with zero cross-stream synchronization bugs and zero-copy
 * views (`new BigInt64Array(buf, off, N)`, `new Uint32Array(...)`, etc.).
 *
 * Layout (all multi-byte columns little-endian & naturally aligned):
 *   [0..3]   Magic "NTE0"
 *   [4]      Version (0)
 *   [5]      Flags bitmask:
 *              bits 0..1 (0x03): ID mode:
 *                0 = ID_MODE_NONE (no ID column — 14 B/ev hot path)
 *                1 = ID_MODE_SEQ  (Uint32Array(N) hardware seq — 18 B/ev)
 *                2 = ID_MODE_ULID (Uint8Array(16*N) 128-bit binary ULID — 30 B/ev)
 *                3 = ID_MODE_UUID (Uint8Array(16*N) 128-bit binary UUIDv7 — 30 B/ev)
 *              bit 2 (0x04): FLAG_HAS_TAIL — UTF-8 JSON sparse tail present
 *   [6..7]   deviceCount (uint16)
 *   [8..11]  count N (uint32)
 *   [12..15] tailByteLength (uint32)
 *   [16..23] baseNs (int64, earliest ns in chunk or 0n if empty)
 *   [24..]   deviceTable: deviceCount × (uint16 byteLen + UTF-8 bytes), padded to 8B
 *   [aligned 8B] ns:        BigInt64Array(N)  (exact Unix epoch nanoseconds, no delta)
 *   [aligned 4B] subject:   Uint32Array(N)    (numeric tag/chip #, bib, or 0)
 *   [aligned 4B] seq?:      Uint32Array(N)    (if ID_MODE_SEQ; 0 = fallback in tail)
 *   [aligned 1B] id128?:    Uint8Array(16*N)  (if ID_MODE_ULID or ID_MODE_UUID; all-0 = fallback in tail)
 *   [aligned 1B] deviceIdx: Uint8Array(N)     (0..254 = deviceTable[idx], 255 = none)
 *   [aligned 1B] opSrc:     Uint8Array(N)     (bits 0..2 = op, bit 3 = subjectIsBib, bits 4..7 = src)
 *   [tail]       sparse JSON array of `[index, extraObj]` for rare/non-hot fields
 */

export const NTE0_MAGIC_0 = 0x4e; // 'N'
export const NTE0_MAGIC_1 = 0x54; // 'T'
export const NTE0_MAGIC_2 = 0x45; // 'E'
export const NTE0_MAGIC_3 = 0x30; // '0'
export const NTE0_VERSION = 0;

export const ID_MODE_MASK = 0x03;
export const ID_MODE_NONE = 0;
export const ID_MODE_SEQ = 1;
export const ID_MODE_ULID = 2;
export const ID_MODE_UUID = 3;
export const FLAG_HAS_TAIL = 1 << 2;

export type SignalIdMode = "none" | "seq" | "ulid" | "uuid";

const HEADER_BYTES = 24;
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

// --- 128-bit binary ULID (lowercase Crockford Base32) & UUIDv7 codecs ---

const CROCKFORD_LOWER = "0123456789abcdefghjkmnpqrstvwxyz";
const CROCKFORD_DECODE = new Int8Array(128).fill(-1);
for (let i = 0; i < CROCKFORD_LOWER.length; i++) {
  CROCKFORD_DECODE[CROCKFORD_LOWER.charCodeAt(i)] = i;
}

const encodeUlid16 = (id: string, dst: Uint8Array, offset: number): boolean => {
  if (id.length !== 26) return false;
  // First char must be 0..7 (top 2 bits of 130-bit Base32 must be 0 to fit 128 bits)
  const c0 = id.charCodeAt(0);
  if (c0 >= 128) return false;
  const v0 = CROCKFORD_DECODE[c0];
  if (v0 < 0 || v0 > 7) return false;

  let hi = BigInt(v0);
  for (let i = 1; i < 13; i++) {
    const code = id.charCodeAt(i);
    if (code >= 128) return false;
    const v = CROCKFORD_DECODE[code];
    if (v < 0) return false;
    hi = (hi << 5n) | BigInt(v);
  }
  // hi has 63 bits so far; take top 1 bit of char 13 for bit 0 of hi, bottom 4 bits start lo
  const c13 = id.charCodeAt(13);
  if (c13 >= 128) return false;
  const v13 = CROCKFORD_DECODE[c13];
  if (v13 < 0) return false;
  hi = (hi << 1n) | BigInt(v13 >>> 4);
  let lo = BigInt(v13 & 0x0f);
  for (let i = 14; i < 26; i++) {
    const code = id.charCodeAt(i);
    if (code >= 128) return false;
    const v = CROCKFORD_DECODE[code];
    if (v < 0) return false;
    lo = (lo << 5n) | BigInt(v);
  }
  if (hi === 0n && lo === 0n) return false; // reserve all-zero as sparse sentinel
  for (let b = 7; b >= 0; b--) {
    dst[offset + b] = Number(hi & 0xffn);
    hi >>= 8n;
  }
  for (let b = 15; b >= 8; b--) {
    dst[offset + b] = Number(lo & 0xffn);
    lo >>= 8n;
  }
  return true;
};

const decodeUlid16 = (src: Uint8Array, offset: number): string | null => {
  let hi = 0n;
  let lo = 0n;
  for (let b = 0; b < 8; b++) hi = (hi << 8n) | BigInt(src[offset + b]);
  for (let b = 8; b < 16; b++) lo = (lo << 8n) | BigInt(src[offset + b]);
  if (hi === 0n && lo === 0n) return null;

  const chars = new Array<string>(26);
  for (let i = 25; i >= 14; i--) {
    chars[i] = CROCKFORD_LOWER[Number(lo & 31n)];
    lo >>= 5n;
  }
  // lo now holds bottom 4 bits of char 13; top 1 bit is bit 0 of hi
  const v13 = (Number(hi & 1n) << 4) | Number(lo & 0x0fn);
  chars[13] = CROCKFORD_LOWER[v13];
  hi >>= 1n;
  for (let i = 12; i >= 0; i--) {
    chars[i] = CROCKFORD_LOWER[Number(hi & 31n)];
    hi >>= 5n;
  }
  return chars.join("");
};

const HEX_LOWER = "0123456789abcdef";
const HEX_DECODE = new Int8Array(128).fill(-1);
for (let i = 0; i < 16; i++) HEX_DECODE[HEX_LOWER.charCodeAt(i)] = i;

const encodeUuid16 = (id: string, dst: Uint8Array, offset: number): boolean => {
  if (
    id.length !== 36 ||
    id.charCodeAt(8) !== 45 ||
    id.charCodeAt(13) !== 45 ||
    id.charCodeAt(18) !== 45 ||
    id.charCodeAt(23) !== 45
  ) {
    return false;
  }
  let bi = 0;
  let nonZero = 0;
  for (let i = 0; i < 36; ) {
    if (i === 8 || i === 13 || i === 18 || i === 23) {
      i++;
      continue;
    }
    const c1 = id.charCodeAt(i);
    const c2 = id.charCodeAt(i + 1);
    if (c1 >= 128 || c2 >= 128) return false;
    const h1 = HEX_DECODE[c1];
    const h2 = HEX_DECODE[c2];
    if (h1 < 0 || h2 < 0) return false;
    const byte = (h1 << 4) | h2;
    dst[offset + bi++] = byte;
    nonZero |= byte;
    i += 2;
  }
  if (nonZero === 0) return false; // reserve all-zero as sparse sentinel
  return true;
};

const decodeUuid16 = (src: Uint8Array, offset: number): string | null => {
  let nonZero = 0;
  for (let b = 0; b < 16; b++) nonZero |= src[offset + b];
  if (nonZero === 0) return null;
  let out = "";
  for (let b = 0; b < 16; b++) {
    if (b === 4 || b === 6 || b === 8 || b === 10) out += "-";
    const v = src[offset + b];
    out += HEX_LOWER[v >>> 4] + HEX_LOWER[v & 0x0f];
  }
  return out;
};

export interface EncodeSignalFrameOptions {
  /** Include event IDs (default `true`). Equivalent to `idMode: "none"` when `false`. */
  includeIds?: boolean;
  /** Override ID column encoding (`"none" | "seq" | "ulid" | "uuid"`). Auto-detects when omitted. */
  idMode?: SignalIdMode;
  /** Preserve inline `raw` string on non-`op:"raw"` events. Default `false` (omitted on hot path). */
  includeRaw?: boolean;
}

export interface SignalFrameView {
  readonly version: number;
  readonly flags: number;
  readonly idMode: SignalIdMode;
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
  /** Zero-copy view of numeric station sequence/incident ID (`0` = see sparse tail), if `idMode === "seq"`. */
  readonly seq: Uint32Array | null;
  /** Zero-copy view of packed 16-byte ULIDs or UUIDs (`16 * count` bytes), if `idMode === "ulid" | "uuid"`. */
  readonly id128: Uint8Array | null;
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
  if (val.charCodeAt(0) === 48) return null;
  return n;
};

const seqPrefixForSrc = (src: SignalSource): string =>
  src === "gate" || src === "photocell" ? "emit" : src;

const extractSeqNumericId = (
  id: string,
  src: SignalSource,
  device: string | undefined,
): number | null => {
  if (!device) return null;
  const prefix = `${seqPrefixForSrc(src)}:${device}:`;
  if (!id.startsWith(prefix)) return null;
  return parseUint32Strict(id.slice(prefix.length));
};

const detectIdMode = (events: readonly TimeSignalEvent[]): number => {
  if (events.length === 0) return ID_MODE_SEQ;
  const probe = new Uint8Array(16);
  let seqHits = 0;
  let ulidHits = 0;
  let uuidHits = 0;
  const sample = Math.min(events.length, 32);
  for (let i = 0; i < sample; i++) {
    const ev = events[i];
    const dev = ev.device ?? ("timer" in ev ? ev.timer : undefined);
    if (extractSeqNumericId(ev.id, ev.src, dev) !== null) seqHits++;
    else if (encodeUlid16(ev.id, probe, 0)) ulidHits++;
    else if (encodeUuid16(ev.id, probe, 0)) uuidHits++;
  }
  if (ulidHits > seqHits && ulidHits >= uuidHits) return ID_MODE_ULID;
  if (uuidHits > seqHits && uuidHits > ulidHits) return ID_MODE_UUID;
  return ID_MODE_SEQ;
};

const idModeCodeFromName = (mode: SignalIdMode): number => {
  switch (mode) {
    case "none":
      return ID_MODE_NONE;
    case "seq":
      return ID_MODE_SEQ;
    case "ulid":
      return ID_MODE_ULID;
    case "uuid":
      return ID_MODE_UUID;
  }
};

const idModeNameFromCode = (code: number): SignalIdMode => {
  switch (code) {
    case ID_MODE_SEQ:
      return "seq";
    case ID_MODE_ULID:
      return "ulid";
    case ID_MODE_UUID:
      return "uuid";
    default:
      return "none";
  }
};

type SparseExtra = Record<string, unknown>;

export const encodeSignalFrame = (
  events: readonly TimeSignalEvent[],
  opts: EncodeSignalFrameOptions = {},
): Uint8Array => {
  const idModeCode = opts.idMode !== undefined
    ? idModeCodeFromName(opts.idMode)
    : opts.includeIds === false
    ? ID_MODE_NONE
    : detectIdMode(events);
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

  // 2. Pre-scan columns & sparse extras so we allocate one exact-sized ArrayBuffer
  const sparseEntries: [number, SparseExtra][] = [];
  const seqTemp = idModeCode === ID_MODE_SEQ ? new Uint32Array(n) : null;
  const id128Temp = idModeCode === ID_MODE_ULID || idModeCode === ID_MODE_UUID
    ? new Uint8Array(n * 16)
    : null;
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
    if ((ev.op === "pass" || ev.op === "start") && ev.elapsedNs !== undefined) {
      setExtra("elapsedNs", ev.elapsedNs.toString());
    }
    if (ev.raw !== undefined && (includeRaw || ev.op === "raw")) {
      setExtra("raw", ev.raw);
    }

    switch (idModeCode) {
      case ID_MODE_SEQ: {
        const num = extractSeqNumericId(ev.id, ev.src, dev);
        if (num !== null && devIdx !== DEVICE_NONE) {
          seqTemp![i] = num;
        } else {
          seqTemp![i] = 0;
          setExtra("id", ev.id);
        }
        break;
      }
      case ID_MODE_ULID: {
        if (!encodeUlid16(ev.id, id128Temp!, i * 16)) {
          id128Temp!.fill(0, i * 16, i * 16 + 16);
          setExtra("id", ev.id);
        }
        break;
      }
      case ID_MODE_UUID: {
        if (!encodeUuid16(ev.id, id128Temp!, i * 16)) {
          id128Temp!.fill(0, i * 16, i * 16 + 16);
          setExtra("id", ev.id);
        }
        break;
      }
      default:
        break;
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
        if (ev.guess !== undefined) setExtra("guess", ev.guess);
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

  let flags = idModeCode & ID_MODE_MASK;
  if (tailBytes && tailBytes.byteLength > 0) flags |= FLAG_HAS_TAIL;

  // 3. Compute exact aligned offsets
  const nsOffset = alignUp(HEADER_BYTES + deviceTableBytes, 8);
  const subjectOffset = nsOffset + n * 8;
  let cursor = subjectOffset + n * 4;
  const seqOffset = seqTemp ? cursor : 0;
  if (seqTemp) cursor += n * 4;
  const id128Offset = id128Temp ? cursor : 0;
  if (id128Temp) cursor += n * 16;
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

  u8[0] = NTE0_MAGIC_0;
  u8[1] = NTE0_MAGIC_1;
  u8[2] = NTE0_MAGIC_2;
  u8[3] = NTE0_MAGIC_3;
  u8[4] = NTE0_VERSION;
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
  if (seqTemp) {
    new Uint32Array(buf, seqOffset, n).set(seqTemp);
  }
  if (id128Temp) {
    u8.set(id128Temp, id128Offset);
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
 */
export const viewSignalFrame = (bytes: Uint8Array): SignalFrameView => {
  if (bytes.byteLength < HEADER_BYTES) {
    throw new Error(`NTE0 frame too short: ${bytes.byteLength} bytes`);
  }
  if (
    bytes[0] !== NTE0_MAGIC_0 ||
    bytes[1] !== NTE0_MAGIC_1 ||
    bytes[2] !== NTE0_MAGIC_2 ||
    bytes[3] !== NTE0_MAGIC_3
  ) {
    throw new Error("Invalid NTE0 magic header");
  }
  const version = bytes[4];
  if (version !== NTE0_VERSION) {
    throw new Error(`Unsupported NTE0 version: ${version}`);
  }

  const aligned = (bytes.byteOffset & 7) === 0 ? bytes : bytes.slice();
  const buf = aligned.buffer;
  const baseOff = aligned.byteOffset;
  const dv = new DataView(buf, baseOff, aligned.byteLength);

  const flags = aligned[5];
  const idModeCode = flags & ID_MODE_MASK;
  const hasTail = (flags & FLAG_HAS_TAIL) !== 0;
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

  const nsOffset = alignUp(devCursor, 8);
  const subjectOffset = nsOffset + count * 8;
  let cursor = subjectOffset + count * 4;
  const hasSeq = idModeCode === ID_MODE_SEQ;
  const hasId128 = idModeCode === ID_MODE_ULID || idModeCode === ID_MODE_UUID;
  const seqOffset = hasSeq ? cursor : 0;
  if (hasSeq) cursor += count * 4;
  const id128Offset = hasId128 ? cursor : 0;
  if (hasId128) cursor += count * 16;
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
    idMode: idModeNameFromCode(idModeCode),
    count,
    baseNs,
    devices,
    ns: new BigInt64Array(buf, baseOff + nsOffset, count),
    subject: new Uint32Array(buf, baseOff + subjectOffset, count),
    seq: hasSeq ? new Uint32Array(buf, baseOff + seqOffset, count) : null,
    id128: hasId128 ? aligned.subarray(id128Offset, id128Offset + count * 16) : null,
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
  const { count, idMode, devices, ns, subject, seq, id128, deviceIdx, opSrc, tailBytes } = view;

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

    let id: string;
    if (extra && typeof extra.id === "string") {
      id = extra.id;
    } else {
      switch (idMode) {
        case "seq":
          id = seq && seq[i] !== 0 && device
            ? `${seqPrefixForSrc(src)}:${device}:${seq[i]}`
            : `${src}:${device ?? "0"}:${i}:${evNs}`;
          break;
        case "ulid":
          id = (id128 && decodeUlid16(id128, i * 16)) ?? `${src}:${device ?? "0"}:${i}:${evNs}`;
          break;
        case "uuid":
          id = (id128 && decodeUuid16(id128, i * 16)) ?? `${src}:${device ?? "0"}:${i}:${evNs}`;
          break;
        default:
          id = `${src}:${device ?? "0"}:${i}:${evNs}`;
          break;
      }
    }

    const base = {
      v: (extra?.v === 1 ? 1 : SIGNAL_EVENT_VERSION) as 0 | 1,
      id,
      ns: evNs,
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
        if (typeof extra?.elapsedNs === "string") ev.elapsedNs = BigInt(extra.elapsedNs);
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
        if (typeof extra?.elapsedNs === "string") ev.elapsedNs = BigInt(extra.elapsedNs);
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
        if (extra?.guess && typeof extra.guess === "object") ev.guess = extra.guess as TimeSignalTag["guess"];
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
