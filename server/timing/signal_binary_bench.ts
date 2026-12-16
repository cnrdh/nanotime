#!/usr/bin/env node
import "../helpers/temporal_polyfill.ts";
import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { brotliCompressSync, constants as zlibConst, gzipSync } from "node:zlib";
import { ulid } from "ulid";
import {
  CODE_TO_OP,
  CODE_TO_SRC,
  decodeSignalFrame,
  encodeSignalFrame,
  encodeSpectatorFrame,
  OP_TO_CODE,
  SRC_TO_CODE,
  viewSignalFrame,
  viewSpectatorFrame,
  type SpectatorPassRow,
} from "./signal_binary.ts";
import {
  emitLineToSignalEvent,
  parseTimeSignal,
  stringifyTimeSignal,
  type TimeSignalEvent,
} from "./signal_event.ts";

const DEFAULT_RACE_ID = "01m9vcnt552sxg1jm4hz6r5hbp"; // Flyktningerennet-2026 (4,671 signals)
const DEFAULT_DB = resolve(import.meta.dirname ?? ".", "../t0.db");
const CHUNK_SIZE = 1000;
const ITERATIONS = 30;

// --- Avro-style row-oriented zigzag varint encoder/decoder (for apples-to-apples comparison) ---

const writeVarintBig = (out: number[], v: bigint) => {
  let u = v < 0n ? ((-v) << 1n) - 1n : v << 1n; // zigzag
  while (u >= 0x80n) {
    out.push(Number(u & 0x7fn) | 0x80);
    u >>= 7n;
  }
  out.push(Number(u));
};

const writeVarintU32 = (out: number[], v: number) => {
  let u = v >>> 0;
  while (u >= 0x80) {
    out.push((u & 0x7f) | 0x80);
    u >>>= 7;
  }
  out.push(u);
};

const writeZigZagI32 = (out: number[], v: number) => {
  const u = ((v << 1) ^ (v >> 31)) >>> 0;
  writeVarintU32(out, u);
};

const readVarintBig = (buf: Uint8Array, state: { off: number }): bigint => {
  let shift = 0n;
  let u = 0n;
  while (true) {
    const b = buf[state.off++];
    u |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) break;
    shift += 7n;
  }
  return (u & 1n) !== 0n ? -((u >> 1n) + 1n) : u >> 1n;
};

const readVarintU32 = (buf: Uint8Array, state: { off: number }): number => {
  let shift = 0;
  let u = 0;
  while (true) {
    const b = buf[state.off++];
    u |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) break;
    shift += 7;
  }
  return u >>> 0;
};

const readZigZagI32 = (buf: Uint8Array, state: { off: number }): number => {
  const u = readVarintU32(buf, state);
  return (u >>> 1) ^ -(u & 1);
};

const encodeAvroStyleRows = (
  events: readonly TimeSignalEvent[],
  deviceMap: Map<string, number>,
): Uint8Array => {
  const out: number[] = [];
  writeVarintU32(out, events.length);
  let prevNs = events.length > 0 ? events[0].ns : 0n;
  if (events.length > 0) writeVarintBig(out, prevNs);
  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    const deltaNs = ev.ns - prevNs;
    prevNs = ev.ns;
    writeVarintBig(out, deltaNs);
    const opCode = OP_TO_CODE[ev.op];
    const srcCode = SRC_TO_CODE[ev.src] ?? 8;
    out.push((srcCode << 4) | opCode);
    const dev = ev.device ?? "";
    writeVarintU32(out, deviceMap.get(dev) ?? 255);
    const tagNum = "tag" in ev && ev.tag ? Number(ev.tag) || 0 : 0;
    writeVarintU32(out, tagNum);
    const parts = ev.id.split(":");
    const idNum = Number(parts.at(-1)) || 0;
    writeVarintU32(out, idNum);
  }
  return new Uint8Array(out);
};

const decodeAvroStyleRows = (
  buf: Uint8Array,
  devices: readonly string[],
): TimeSignalEvent[] => {
  const st = { off: 0 };
  const n = readVarintU32(buf, st);
  const out: TimeSignalEvent[] = new Array(n);
  let prevNs = n > 0 ? readVarintBig(buf, st) : 0n;
  for (let i = 0; i < n; i++) {
    const deltaNs = readVarintBig(buf, st);
    const ns = prevNs + deltaNs;
    prevNs = ns;
    const packed = buf[st.off++];
    const op = CODE_TO_OP[packed & 0x07] ?? "pass";
    const src = CODE_TO_SRC[(packed >>> 4) & 0x0f] ?? "emit";
    const devIdx = readVarintU32(buf, st);
    const device = devices[devIdx];
    const tagNum = readVarintU32(buf, st);
    const idNum = readVarintU32(buf, st);
    out[i] = {
      v: 0,
      op,
      id: `emit:${device ?? "0"}:${idNum}`,
      ns,
      src,
      ...(device ? { device } : {}),
      ...(tagNum > 0 ? { tag: String(tagNum) } : {}),
    } as TimeSignalEvent;
  }
  return out;
};

// --- Delta-ms Uint32 columnar variant (10 B/event) for comparison against exact 64-bit ns ---
const encodeDeltaMsColumnar = (
  events: readonly TimeSignalEvent[],
  deviceMap: Map<string, number>,
): Uint8Array => {
  const n = events.length;
  let baseNs = n > 0 ? events[0].ns : 0n;
  for (let i = 1; i < n; i++) if (events[i].ns < baseNs) baseNs = events[i].ns;
  const header = 16;
  const msOff = header;
  const subOff = msOff + n * 4;
  const devOff = subOff + n * 4;
  const opOff = devOff + n;
  const buf = new ArrayBuffer(opOff + n);
  const u8 = new Uint8Array(buf);
  const dv = new DataView(buf);
  dv.setUint32(0, n, true);
  dv.setBigInt64(8, baseNs, true);
  const ms = new Uint32Array(buf, msOff, n);
  const sub = new Uint32Array(buf, subOff, n);
  for (let i = 0; i < n; i++) {
    const ev = events[i];
    ms[i] = Number((ev.ns - baseNs) / 1_000_000n) >>> 0;
    sub[i] = "tag" in ev && ev.tag ? (Number(ev.tag) >>> 0) : 0;
    u8[devOff + i] = deviceMap.get(ev.device ?? "") ?? 255;
    u8[opOff + i] = ((SRC_TO_CODE[ev.src] ?? 8) << 4) | OP_TO_CODE[ev.op];
  }
  return u8;
};

// --- Load real race signals from local SQLite ---
const loadRaceSignals = (
  raceId: string,
  dbPath: string,
): { name: string; events: TimeSignalEvent[]; spectatorRows: SpectatorPassRow[] } => {
  if (!existsSync(dbPath)) {
    throw new Error(`SQLite DB not found at ${dbPath}`);
  }
  const db = new DatabaseSync(`file:${dbPath}?immutable=1`, { readOnly: true });
  const raceRow = db.prepare("SELECT data FROM races WHERE id = ?").get(raceId) as
    | { data: string }
    | undefined;
  if (!raceRow) {
    throw new Error(`Race ${raceId} not found in ${dbPath}`);
  }
  const race = JSON.parse(raceRow.data) as {
    name: string;
    active?: { timeZone?: string };
    timers?: { id?: string; serial?: number }[];
  };
  const tz = race.active?.timeZone ?? "Europe/Oslo";

  // Build tag -> bib lookup from starters
  const athleteRows = db
    .prepare("SELECT data FROM race_athletes WHERE race_id = ?")
    .all(raceId) as { data: string }[];
  const tagToBib = new Map<string, number>();
  for (const r of athleteRows) {
    const a = JSON.parse(r.data) as { bib?: number; tags?: string[] };
    if (!a.bib) continue;
    for (const t of a.tags ?? []) tagToBib.set(String(t), a.bib);
  }

  // Prefer incidents on the race date, else reconstruct from race_tag_signals
  const raceDate = String((race as { active?: { from?: string } }).active?.from ?? "").slice(0, 10);
  const [yy, mm, dd] = raceDate.split("-").map(Number);
  const rawIncRows = yy && mm && dd
    ? (db
      .prepare(
        "SELECT unit_id, original_message, server_timestamp FROM incidents WHERE year = ? AND month = ? AND day = ? AND unit_id IN (SELECT DISTINCT CAST(timer AS INTEGER) FROM race_tag_signals WHERE race_id = ?) ORDER BY server_timestamp, id",
      )
      .all(yy, mm, dd, raceId) as {
      unit_id: number;
      original_message: string;
      server_timestamp: string;
    }[])
    : [];

  const tagSigRows = db
    .prepare(
      "SELECT tag, timer, CAST(seq AS TEXT) AS seq, CAST(ns AS TEXT) AS ns, id, code FROM race_tag_signals WHERE race_id = ? ORDER BY ns, id",
    )
    .all(raceId) as {
    tag: string;
    timer: string;
    seq: string;
    ns: string;
    id: string | null;
    code: number | null;
  }[];

  const events: TimeSignalEvent[] = [];
  if (rawIncRows.length > 0 && rawIncRows.length >= tagSigRows.length) {
    const raceDate = String((race as { active?: { from?: string } }).active?.from ?? "").slice(0, 10);
    for (const row of rawIncRows) {
      if (raceDate && row.server_timestamp && !row.server_timestamp.startsWith(raceDate)) continue;
      const ev = emitLineToSignalEvent(row.original_message, tz, {
        serverTimeStamp: row.server_timestamp,
        includeRawFallback: true,
      });
      if (ev) events.push(ev);
    }
  }
  if (events.length === 0) {
    for (const row of tagSigRows) {
      const ns = BigInt(row.ns);
      const idNum = row.id ? row.id.replace(/^emit:/, "") : row.seq;
      events.push({
        v: 0,
        op: "pass",
        id: `emit:${row.timer}:${idNum}`,
        ns,
        src: "emit",
        device: String(row.timer),
        tag: String(row.tag),
        raw: `!${idNum}\tY${row.timer}\tBM\tN${row.tag}\tC${row.code ?? 0}\tM${row.seq}`,
      });
    }
  }
  events.sort((a, b) => (a.ns < b.ns ? -1 : a.ns > b.ns ? 1 : a.id.localeCompare(b.id)));

  const devIndex = new Map<string, number>();
  const spectatorRows: SpectatorPassRow[] = [];
  for (const ev of events) {
    if (ev.device && !devIndex.has(ev.device)) devIndex.set(ev.device, devIndex.size);
    const tag = "tag" in ev ? ev.tag : undefined;
    const bib = tag ? (tagToBib.get(tag) ?? 0) : 0;
    spectatorRows.push({
      ns: ev.ns,
      bib,
      station: ev.device ? (devIndex.get(ev.device) ?? 0) : 0,
      kind: ev.op === "start" ? 1 : 0,
    });
  }

  db.close();
  return { name: race.name, events, spectatorRows };
};

const chunkArray = <T>(arr: readonly T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
};

const gzipSize = (bufs: readonly Uint8Array[]): number =>
  bufs.reduce((s, b) => s + gzipSync(b, { level: 6 }).byteLength, 0);

const brotliSize = (bufs: readonly Uint8Array[], quality: number): number =>
  bufs.reduce(
    (s, b) =>
      s +
      brotliCompressSync(b, {
        params: { [zlibConst.BROTLI_PARAM_QUALITY]: quality },
      }).byteLength,
    0,
  );

const rawSize = (bufs: readonly Uint8Array[]): number =>
  bufs.reduce((s, b) => s + b.byteLength, 0);

const timeMs = (fn: () => void, iters = ITERATIONS): number => {
  fn(); // warm-up
  const t0 = performance.now();
  for (let i = 0; i < iters; i++) fn();
  return (performance.now() - t0) / iters;
};

const raceId = process.argv[2] ?? DEFAULT_RACE_ID;
const { name, events, spectatorRows } = loadRaceSignals(raceId, DEFAULT_DB);
const chunks = chunkArray(events, CHUNK_SIZE);
const specChunks = chunkArray(spectatorRows, CHUNK_SIZE);

const devices: string[] = [];
const deviceMap = new Map<string, number>();
for (const ev of events) {
  if (ev.device && !deviceMap.has(ev.device)) {
    deviceMap.set(ev.device, devices.length);
    devices.push(ev.device);
  }
}

const enc = new TextEncoder();
const dec = new TextDecoder();

// 1. NDJSON with inline raw
const ndjsonRawBufs = chunks.map((ch) =>
  enc.encode(ch.map((e) => stringifyTimeSignal(e)).join("\n") + "\n")
);

// 2. NDJSON without inline raw
const eventsNoRaw: TimeSignalEvent[] = events.map((e) => {
  if (e.op === "raw" || e.raw === undefined) return e;
  const copy = { ...e };
  delete copy.raw;
  return copy;
});
const chunksNoRaw = chunkArray(eventsNoRaw, CHUNK_SIZE);
const ndjsonNoRawBufs = chunksNoRaw.map((ch) =>
  enc.encode(ch.map((e) => stringifyTimeSignal(e)).join("\n") + "\n")
);

// 3. Avro-style row-oriented zigzag varint
const avroBufs = chunksNoRaw.map((ch) => encodeAvroStyleRows(ch, deviceMap));

// 4. NT0 Columnar (full: ns + subject + seq + device + opSrc — 18 B/ev, zero delta)
const nt0FullBufs = chunksNoRaw.map((ch) =>
  encodeSignalFrame(ch, { idMode: "seq", includeRaw: false })
);

// 4b. NT0 Columnar with 16-byte ULID per event (30 B/ev raw — shows 10B/ev random entropy cost)
const ulidEvents: TimeSignalEvent[] = eventsNoRaw.map((ev) => ({
  ...ev,
  id: ulid(Number(ev.ns / 1_000_000n)).toLowerCase(),
}));
const ulidChunks = chunkArray(ulidEvents, CHUNK_SIZE);
const nt0UlidBufs = ulidChunks.map((ch) =>
  encodeSignalFrame(ch, { idMode: "ulid", includeRaw: false })
);

// 5. NT0 Columnar (hot: ns + subject + device + opSrc — 14 B/ev, zero delta)
const nt0HotBufs = chunksNoRaw.map((ch) =>
  encodeSignalFrame(ch, { idMode: "none", includeRaw: false })
);

// 6. Delta-ms Uint32 columnar (10 B/event, ms precision)
const deltaMsBufs = chunksNoRaw.map((ch) => encodeDeltaMsColumnar(ch, deviceMap));

// 7. NTS0 Spectator (BigInt64Array ns + Uint16Array bib + station + kind — 12 B/pass)
const specBufs = specChunks.map((ch) => encodeSpectatorFrame(ch));

// Verify lossless roundtrip on NT0 full
for (let c = 0; c < chunksNoRaw.length; c++) {
  const decoded = decodeSignalFrame(nt0FullBufs[c]);
  if (decoded.length !== chunksNoRaw[c].length) {
    throw new Error(`Length mismatch on chunk ${c}`);
  }
  for (let i = 0; i < decoded.length; i++) {
    if (decoded[i].ns !== chunksNoRaw[c][i].ns || decoded[i].id !== chunksNoRaw[c][i].id) {
      throw new Error(`Roundtrip mismatch at chunk ${c} idx ${i}`);
    }
  }
}

interface Row {
  label: string;
  bufs: Uint8Array[];
  encodeMs: number;
  scanMs: number | null;
  decodeMs: number | null;
}

const rows: Row[] = [
  {
    label: "NDJSON v0 (with inline raw)",
    bufs: ndjsonRawBufs,
    encodeMs: timeMs(() => {
      for (const ch of chunks) enc.encode(ch.map((e) => stringifyTimeSignal(e)).join("\n") + "\n");
    }),
    scanMs: null,
    decodeMs: timeMs(() => {
      for (const b of ndjsonRawBufs) {
        const lines = dec.decode(b).split("\n");
        for (const l of lines) if (l) parseTimeSignal(JSON.parse(l));
      }
    }),
  },
  {
    label: "NDJSON v0 (no inline raw)",
    bufs: ndjsonNoRawBufs,
    encodeMs: timeMs(() => {
      for (const ch of chunksNoRaw) enc.encode(ch.map((e) => stringifyTimeSignal(e)).join("\n") + "\n");
    }),
    scanMs: null,
    decodeMs: timeMs(() => {
      for (const b of ndjsonNoRawBufs) {
        const lines = dec.decode(b).split("\n");
        for (const l of lines) if (l) parseTimeSignal(JSON.parse(l));
      }
    }),
  },
  {
    label: "Avro-style zigzag varint rows",
    bufs: avroBufs,
    encodeMs: timeMs(() => {
      for (const ch of chunksNoRaw) encodeAvroStyleRows(ch, deviceMap);
    }),
    scanMs: null,
    decodeMs: timeMs(() => {
      for (const b of avroBufs) decodeAvroStyleRows(b, devices);
    }),
  },
  {
    label: "NTE0 Columnar (seq: ns+sub+seq, 18B)",
    bufs: nt0FullBufs,
    encodeMs: timeMs(() => {
      for (const ch of chunksNoRaw) {
        encodeSignalFrame(ch, { idMode: "seq", includeRaw: false });
      }
    }),
    scanMs: timeMs(() => {
      let sum = 0n;
      for (const b of nt0FullBufs) {
        const v = viewSignalFrame(b);
        for (let i = 0; i < v.count; i++) sum += v.ns[i] + BigInt(v.subject[i]);
      }
      if (sum === 0n) throw new Error("unreachable");
    }),
    decodeMs: timeMs(() => {
      for (const b of nt0FullBufs) decodeSignalFrame(b);
    }),
  },
  {
    label: "NTE0 Columnar (ulid128, 30B)",
    bufs: nt0UlidBufs,
    encodeMs: timeMs(() => {
      for (const ch of ulidChunks) {
        encodeSignalFrame(ch, { idMode: "ulid", includeRaw: false });
      }
    }),
    scanMs: timeMs(() => {
      let sum = 0n;
      for (const b of nt0UlidBufs) {
        const v = viewSignalFrame(b);
        for (let i = 0; i < v.count; i++) sum += v.ns[i] + BigInt(v.subject[i]);
      }
      if (sum === 0n) throw new Error("unreachable");
    }),
    decodeMs: timeMs(() => {
      for (const b of nt0UlidBufs) decodeSignalFrame(b);
    }),
  },
  {
    label: "NTE0 Columnar (hot: ns+sub, 14B)",
    bufs: nt0HotBufs,
    encodeMs: timeMs(() => {
      for (const ch of chunksNoRaw) {
        encodeSignalFrame(ch, { idMode: "none", includeRaw: false });
      }
    }),
    scanMs: timeMs(() => {
      let sum = 0n;
      for (const b of nt0HotBufs) {
        const v = viewSignalFrame(b);
        for (let i = 0; i < v.count; i++) sum += v.ns[i] + BigInt(v.subject[i]);
      }
      if (sum === 0n) throw new Error("unreachable");
    }),
    decodeMs: timeMs(() => {
      for (const b of nt0HotBufs) decodeSignalFrame(b);
    }),
  },
  {
    label: "Columnar delta-ms u32 (10B/ev)",
    bufs: deltaMsBufs,
    encodeMs: timeMs(() => {
      for (const ch of chunksNoRaw) encodeDeltaMsColumnar(ch, deviceMap);
    }),
    scanMs: timeMs(() => {
      let sum = 0;
      for (const b of deltaMsBufs) {
        const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
        const n = dv.getUint32(0, true);
        const ms = new Uint32Array(b.buffer, b.byteOffset + 16, n);
        const sub = new Uint32Array(b.buffer, b.byteOffset + 16 + n * 4, n);
        for (let i = 0; i < n; i++) sum += ms[i] + sub[i];
      }
      if (sum === -1) throw new Error("unreachable");
    }),
    decodeMs: null,
  },
  {
    label: "NTS0 Spectator (ns+bib, 12B/ev)",
    bufs: specBufs,
    encodeMs: timeMs(() => {
      for (const ch of specChunks) encodeSpectatorFrame(ch);
    }),
    scanMs: timeMs(() => {
      let sum = 0n;
      for (const b of specBufs) {
        const v = viewSpectatorFrame(b);
        for (let i = 0; i < v.count; i++) sum += v.ns[i] + BigInt(v.bib[i]);
      }
      if (sum === 0n) throw new Error("unreachable");
    }),
    decodeMs: null,
  },
];

console.log(
  `\nBinary Signal Encoding Benchmark — ${name} (${raceId})\n` +
    `Events: ${events.length} across ${chunks.length} chunks (${CHUNK_SIZE}/chunk), ${devices.length} stations, ${ITERATIONS} iters\n` +
    `Runtime: Node ${process.version}\n`,
);

const fmtKb = (b: number) => `${(b / 1024).toFixed(1).padStart(7)} KB`;
const fmtBpe = (b: number) => `${(b / events.length).toFixed(1).padStart(5)}B`;
const fmtMs = (ms: number | null) =>
  ms === null ? "    —  " : `${ms.toFixed(2).padStart(6)}ms`;

console.log(
  "Format                              |     Raw (B/ev)  |   Gzip-6 (B/ev) |  Brotli-6 (B/ev) | Brotli-11 |  Encode | 0-copy  | Materialize",
);
console.log("-".repeat(138));
for (const r of rows) {
  const raw = rawSize(r.bufs);
  const gz = gzipSize(r.bufs);
  const br6 = brotliSize(r.bufs, 6);
  const br11 = brotliSize(r.bufs, 11);
  console.log(
    `${r.label.padEnd(35)} | ${fmtKb(raw)} (${fmtBpe(raw)}) | ${fmtKb(gz)} (${fmtBpe(gz)}) | ${fmtKb(br6)} (${fmtBpe(br6)}) | ${fmtKb(br11)} | ${fmtMs(r.encodeMs)} | ${fmtMs(r.scanMs)} | ${fmtMs(r.decodeMs)}`,
  );
}
console.log("");
