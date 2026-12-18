import { parseEmitText } from "../ingest/emit/parse.ts";
import { timeSignalFromEmit } from "../ingest/emit/to_time_signal.ts";
import { emitTimerSerials, raceCalendarDates } from "../timing/engine.ts";
import {
  buildSelectedIdealPassKeys,
  buildTagToAthleteIdsMap,
  filterRawEmitLinesForPublicIdeal,
  getPairedIdealAthleteIds,
  getSelectedIdealEventIds,
  isEventVisibleToPublicIdeal,
} from "../timing/ideal.ts";
import {
  type ReducedRaceState,
  reduceRaceStateFromStorage,
} from "../timing/reduce_race.ts";
import { encodeSignalFrame } from "../timing/signal_binary.ts";
import {
  compareSignalEvents,
  emitLineToSignalEvent,
  fallbackNsFromRawEmit,
  stringifyTimeSignal,
  synthesizeEmitGateLine,
  synthesizeEmitTagLine,
  type TimeSignalEvent,
} from "../timing/signal_event.ts";
import type { Race, SignalChunk } from "../types.ts";
import type { R2BucketLike } from "./r2_snapshots.ts";
import type { RaceResultRecord, StorageBackend } from "./types.ts";

export const DEFAULT_CHUNK_LINES = 1000;

export const rawEmitChunkKey = (raceId: string, name: string): string =>
  `v0/race/${raceId}/raw/emit/${name}`;

export const signalChunkKey = (raceId: string, name: string): string =>
  `v0/race/${raceId}/signal/${name}`;

export type RaceLifecycleStatus = "upcoming" | "live" | "completed";

export const getRaceLifecycleStatus = (
  race: Race,
  nowInstant: Temporal.Instant = Temporal.Now.instant(),
): RaceLifecycleStatus => {
  try {
    const from = Temporal.ZonedDateTime.from(String(race.active.from))
      .toInstant();
    const until = Temporal.ZonedDateTime.from(
      String(race.active.until ?? race.active.from),
    ).toInstant();
    if (Temporal.Instant.compare(nowInstant, from) < 0) return "upcoming";
    if (Temporal.Instant.compare(nowInstant, until) > 0) return "completed";
    return "live";
  } catch {
    return "completed";
  }
};

/**
 * First 12 hex characters of SHA-256 over UTF-8 text or raw bytes via standard Web Crypto
 * (runtime-agnostic across Cloudflare Workers, Node 24+, browsers, and Go).
 */
export const sha256Short = async (
  input: string | Uint8Array,
): Promise<string> => {
  const raw = typeof input === "string"
    ? new TextEncoder().encode(input)
    : input;
  const bytes = new Uint8Array(raw.byteLength);
  bytes.set(raw);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const arr = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < 6; i++) {
    hex += arr[i].toString(16).padStart(2, "0");
  }
  return hex;
};

export type SignalChunkFormat = "nte0" | "ndjson";

export const formatChunkName = async (
  seq: number,
  body: string | Uint8Array,
  ext: "txt" | SignalChunkFormat,
): Promise<string> => {
  const hash = await sha256Short(body);
  return `${String(seq).padStart(6, "0")}-${hash}.${ext}`;
};

export interface RawEmitEntry {
  ns: bigint;
  seq: bigint;
  rawLine: string;
  serverTimeStamp?: string;
}

/**
 * Collect all byte-identical raw Emit lines for a race in chronological order.
 * Prefers stored raw `OriginalMessage` rows from `incidents` — preserving EVERY
 * raw line verbatim (including malformed or future-format lines) — and synthesizes
 * canonical Emit text lines for any signals not present in `incidents`.
 */
export const collectRaceRawEmitEntries = async (
  race: Race,
  storage: StorageBackend,
): Promise<RawEmitEntry[]> => {
  const timeZone = race.active.timeZone || "Europe/Oslo";
  const dates = raceCalendarDates(race);
  const serials = emitTimerSerials(race);

  let raceStartFallbackNs = 0n;
  try {
    if (race.active?.from) {
      raceStartFallbackNs = Temporal.ZonedDateTime.from(
        String(race.active.from),
      ).epochNanoseconds;
    }
  } catch {
    raceStartFallbackNs = 0n;
  }

  const entries: RawEmitEntry[] = [];
  const seenTagKeys = new Set<string>();
  const seenGateKeys = new Set<string>();
  const seenRawFallbackKeys = new Set<string>();

  if (dates.length > 0 && serials.length > 0) {
    const incidentLists = await Promise.all(
      dates.flatMap((dateParts) =>
        serials.map((serial) =>
          storage.listIncidentsOfDay({
            serial,
            year: dateParts.year,
            month: dateParts.month,
            day: dateParts.day,
          })
        )
      ),
    );

    for (const list of incidentLists) {
      for (const rec of list) {
        const raw = rec.originalMessage?.trim();
        if (!raw) continue;
        let sig = null;
        try {
          const parsed = parseEmitText(raw);
          sig = timeSignalFromEmit(parsed, timeZone);
        } catch {
          sig = null;
        }
        if (!sig) {
          const rawKey = `${rec.unitId}\0${rec.id}\0${raw}`;
          if (seenRawFallbackKeys.has(rawKey)) continue;
          seenRawFallbackKeys.add(rawKey);
          const fallbackNs =
            fallbackNsFromRawEmit(raw, timeZone, rec.serverTimeStamp) ??
            raceStartFallbackNs;
          const seq = BigInt(
            Number.isSafeInteger(rec.incidentNumber) && rec.incidentNumber >= 0
              ? rec.incidentNumber
              : Number.isSafeInteger(rec.id) && rec.id >= 0
              ? rec.id
              : 0,
          );
          entries.push({
            ns: fallbackNs,
            seq,
            rawLine: raw,
            serverTimeStamp: rec.serverTimeStamp,
          });
          continue;
        }
        if ("tag" in sig) {
          const key = `${sig.timer}\0${sig.tag}\0${sig.seq}\0${sig.ns}`;
          if (seenTagKeys.has(key)) continue;
          seenTagKeys.add(key);
          entries.push({ ns: sig.ns, seq: sig.seq, rawLine: raw });
        } else {
          const key = `${sig.timer}\0${sig.prefix[0]}-${sig.prefix[1]}\0${sig.ns}`;
          if (seenGateKeys.has(key)) continue;
          seenGateKeys.add(key);
          entries.push({ ns: sig.ns, seq: sig.seq, rawLine: raw });
        }
      }
    }
  }

  const [tagSignals, gateSignals] = await Promise.all([
    storage.listRaceTagSignals(race.id),
    storage.listRaceGateSignals(race.id),
  ]);

  for (const sig of tagSignals) {
    const key = `${sig.timer}\0${sig.tag}\0${sig.seq}\0${sig.ns}`;
    if (seenTagKeys.has(key)) continue;
    seenTagKeys.add(key);
    entries.push({
      ns: sig.ns,
      seq: sig.seq,
      rawLine: synthesizeEmitTagLine(sig, timeZone),
    });
  }

  for (const sig of gateSignals) {
    const key = `${sig.timer}\0${sig.prefix[0]}-${sig.prefix[1]}\0${sig.ns}`;
    if (seenGateKeys.has(key)) continue;
    seenGateKeys.add(key);
    entries.push({
      ns: sig.ns,
      seq: sig.seq,
      rawLine: synthesizeEmitGateLine(sig, timeZone),
    });
  }

  entries.sort((a, b) =>
    a.ns < b.ns ? -1 : a.ns > b.ns ? 1 : a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : 0
  );

  return entries;
};

export interface BuiltDualChunk {
  seq: number;
  rawName?: string;
  rawBody?: string;
  signalName: string;
  signalBody: Uint8Array | string;
  signalContentType: string;
  lines: number;
  fromNs?: string;
  untilNs?: string;
}

/**
 * Returns device serials whose ONLY configured role in this race is `"start"`
 * (i.e. a dedicated chip start mat without a shared finish/split loop), so
 * chip passes from those devices emit `op: "start"` directly.
 */
const dedicatedStartDevices = (race: Race): Set<string> => {
  const startIds = new Set<string>();
  const nonStartIds = new Set<string>();
  const record = (id: unknown, role: string | undefined) => {
    const s = String(id ?? "").trim();
    if (!s) return;
    const norm = s.startsWith("emit:") ? s.slice(5) : s;
    if (role === "start") {
      startIds.add(s);
      startIds.add(norm);
    } else {
      nonStartIds.add(s);
      nonStartIds.add(norm);
    }
  };
  for (const t of race.timers ?? []) {
    record(t.id, t.role);
    if ("serial" in t && t.serial !== undefined) record(t.serial, t.role);
  }
  for (const g of race.groups ?? []) {
    for (const gt of g.timers ?? []) {
      for (const id of gt.ids ?? []) record(id, gt.role);
    }
  }
  const onlyStart = new Set<string>();
  for (const id of startIds) {
    if (!nonStartIds.has(id)) onlyStart.add(id);
  }
  return onlyStart;
};

export const filterRawEmitEntriesForPublicIdeal = (
  entries: readonly RawEmitEntry[],
  race: Race,
  pairedIds: ReadonlySet<string>,
  tagToAthleteIds: ReadonlyMap<string, readonly string[]>,
  selectedPassKeys: ReadonlySet<string>,
  selectedEventIds: ReadonlySet<string>,
  startDevices: ReadonlySet<string>,
): RawEmitEntry[] => {
  const timeZone = race.active.timeZone || "Europe/Oslo";
  const allowedRaw = new Set(
    filterRawEmitLinesForPublicIdeal(
      entries.map((e) => e.rawLine),
      timeZone,
      pairedIds,
      tagToAthleteIds,
      selectedPassKeys,
    ),
  );
  return entries.filter((entry) => {
    if (allowedRaw.has(entry.rawLine)) return true;
    try {
      const parsed = parseEmitText(entry.rawLine);
      const sig = timeSignalFromEmit(parsed, timeZone);
      if (!sig || !("tag" in sig)) return false;
      const ev = emitLineToSignalEvent(entry.rawLine, timeZone, {
        serverTimeStamp: entry.serverTimeStamp,
        fallbackNs: entry.ns,
        includeRawFallback: false,
        startDevices,
      });
      if (!ev || ev.op !== "pass") return false;
      return isEventVisibleToPublicIdeal(
        ev,
        pairedIds,
        tagToAthleteIds,
        selectedEventIds,
      );
    } catch {
      return false;
    }
  });
};

export const collectPairedIdealChunkPayload = async (
  race: Race,
  storage: StorageBackend,
  reducedAfter: ReducedRaceState,
  newlyPairedIds: readonly string[],
): Promise<{ rawEmitLines: string[]; events: TimeSignalEvent[] }> => {
  if (newlyPairedIds.length === 0) {
    return { rawEmitLines: [], events: [] };
  }

  const timeZone = race.active.timeZone || "Europe/Oslo";
  const startDevices = dedicatedStartDevices(race);
  const pairedAfter = getPairedIdealAthleteIds(race, reducedAfter);
  const newlyPairedResults = new Map<string, RaceResultRecord>();
  for (const id of newlyPairedIds) {
    const res = reducedAfter.resultsByAthleteId.get(id);
    if (res && res.ideal && res.status === "FIN") {
      newlyPairedResults.set(id, res);
    }
  }
  if (newlyPairedResults.size === 0) {
    return { rawEmitLines: [], events: [] };
  }

  const selectedEventIds = getSelectedIdealEventIds(race, {
    resultsByAthleteId: newlyPairedResults,
    matchedPhotocellByEventId: reducedAfter.matchedPhotocellByEventId,
  });
  const selectedPassKeys = buildSelectedIdealPassKeys(race, newlyPairedResults);
  const tagToAthleteIds = buildTagToAthleteIdsMap(reducedAfter.athletes);

  const allRawEntries = await collectRaceRawEmitEntries(race, storage);
  const matchingRawEntries = filterRawEmitEntriesForPublicIdeal(
    allRawEntries,
    race,
    pairedAfter,
    tagToAthleteIds,
    selectedPassKeys,
    selectedEventIds,
    startDevices,
  );

  const rawEmitLines: string[] = [];
  const coveredEventIds = new Set<string>();
  for (const entry of matchingRawEntries) {
    rawEmitLines.push(entry.rawLine);
    const ev = emitLineToSignalEvent(entry.rawLine, timeZone, {
      serverTimeStamp: entry.serverTimeStamp,
      fallbackNs: entry.ns,
      includeRawFallback: false,
      startDevices,
    });
    if (ev) coveredEventIds.add(ev.id);
  }

  const events: TimeSignalEvent[] = [];
  for (const ev of reducedAfter.signalLog) {
    if (ev.op !== "pass") continue;
    if (!selectedEventIds.has(ev.id) || coveredEventIds.has(ev.id)) continue;
    if (
      isEventVisibleToPublicIdeal(
        ev,
        pairedAfter,
        tagToAthleteIds,
        selectedEventIds,
      )
    ) {
      events.push(ev);
    }
  }

  return { rawEmitLines, events };
};

/**
 * Build paired immutable `raw/emit/*.txt` and nanotime-sorted `signal/*.nt0`
 * (or legacy `.ndjson`) chunks from raw Emit entries + any non-Emit operator/manual events.
 */
export const buildRaceDualChunks = async (
  race: Race,
  storage: StorageBackend,
  maxLinesPerChunk = DEFAULT_CHUNK_LINES,
  format: SignalChunkFormat = "nte0",
  visibility: "public" | "operator" = "public",
): Promise<BuiltDualChunk[]> => {
  const timeZone = race.active.timeZone || "Europe/Oslo";
  const startDevices = dedicatedStartDevices(race);
  const [rawEntriesRaw, operatorEventsRaw] = await Promise.all([
    collectRaceRawEmitEntries(race, storage),
    storage.listRaceEvents(race.id),
  ]);

  let rawEntries = rawEntriesRaw;
  let operatorEvents = operatorEventsRaw;

  if (visibility === "public" && race.competition === "ideal") {
    const reduced = await reduceRaceStateFromStorage(race, storage, {
      includeGates: true,
      includeFinishPhotocells: true,
      includeLiveEvents: false,
    });
    const pairedIds = getPairedIdealAthleteIds(race, reduced);
    const selectedEventIds = getSelectedIdealEventIds(race, reduced);
    const selectedPassKeys = buildSelectedIdealPassKeys(race, reduced);
    const tagToAthleteIds = buildTagToAthleteIdsMap(reduced.athletes);

    rawEntries = filterRawEmitEntriesForPublicIdeal(
      rawEntriesRaw,
      race,
      pairedIds,
      tagToAthleteIds,
      selectedPassKeys,
      selectedEventIds,
      startDevices,
    );
    operatorEvents = operatorEventsRaw.filter((ev) =>
      isEventVisibleToPublicIdeal(
        ev,
        pairedIds,
        tagToAthleteIds,
        selectedEventIds,
      )
    );
  }

  if (rawEntries.length === 0 && operatorEvents.length === 0) return [];

  const size = Math.max(1, maxLinesPerChunk);

  // 1. Build byte-identical cold raw/emit archive chunks & interpret each line as a self-contained v0 signal event
  const rawChunks: { seq: number; name: string; body: string }[] = [];
  const allEvents: TimeSignalEvent[] = [];

  for (let i = 0; i < rawEntries.length; i += size) {
    const seq = rawChunks.length + 1;
    const slice = rawEntries.slice(i, i + size);
    const body = slice.map((e) => e.rawLine).join("\n") + "\n";
    const rawName = await formatChunkName(seq, body, "txt");
    rawChunks.push({ seq, name: rawName, body });

    for (const entry of slice) {
      const ev = emitLineToSignalEvent(entry.rawLine, timeZone, {
        serverTimeStamp: entry.serverTimeStamp,
        fallbackNs: entry.ns,
        includeRawFallback: true,
        startDevices,
      });
      if (ev) allEvents.push(ev);
    }
  }

  // 2. Merge operator/manual/camera/external events and sort strictly by nanotime `ns`
  for (const opEv of operatorEvents) {
    allEvents.push(opEv);
  }
  allEvents.sort(compareSignalEvents);

  // 3. Slice nanotime-sorted interpreted signal events into immutable signal/*.nt0 (or .ndjson) chunks
  const out: BuiltDualChunk[] = [];
  for (let i = 0; i < allEvents.length; i += size) {
    const seq = out.length + 1;
    const slice = allEvents.slice(i, i + size);
    const signalBody: Uint8Array | string = format === "nte0"
      ? encodeSignalFrame(slice, { includeRaw: false })
      : slice.map(stringifyTimeSignal).join("\n") + "\n";
    const signalContentType = format === "nte0"
      ? "application/octet-stream"
      : "text/plain; charset=utf-8";
    const signalName = await formatChunkName(seq, signalBody, format);
    const pairedRaw = rawChunks[seq - 1];
    out.push({
      seq,
      ...(pairedRaw
        ? { rawName: pairedRaw.name, rawBody: pairedRaw.body }
        : {}),
      signalName,
      signalBody,
      signalContentType,
      lines: slice.length,
      fromNs: slice[0]?.ns.toString(),
      untilNs: slice[slice.length - 1]?.ns.toString(),
    });
  }

  return out;
};

/**
 * Publish BOTH immutable `raw/emit/*.txt` and `signal/*.nt0` chunks to R2
 * and persist the `signal` chunk manifest in `race_signal_chunks`.
 */
export const publishRaceSignalChunks = async (
  race: Race,
  storage: StorageBackend,
  bucket: R2BucketLike,
  opts: {
    maxLinesPerChunk?: number;
    persistManifest?: boolean;
    format?: SignalChunkFormat;
  } = {},
): Promise<{ chunks: SignalChunk[]; written: string[] }> => {
  const built = await buildRaceDualChunks(
    race,
    storage,
    opts.maxLinesPerChunk,
    opts.format ?? "nte0",
    "public",
  );
  const createdAt = new Date().toISOString();
  const written: string[] = [];

  for (const chunk of built) {
    if (chunk.rawName && chunk.rawBody) {
      const rKey = rawEmitChunkKey(race.id, chunk.rawName);
      await bucket.put(rKey, chunk.rawBody, {
        httpMetadata: {
          contentType: "text/plain; charset=utf-8",
          cacheControl: "public, max-age=31536000, immutable",
        },
      });
      written.push(rKey);
    }

    const sKey = signalChunkKey(race.id, chunk.signalName);
    await bucket.put(sKey, chunk.signalBody, {
      httpMetadata: {
        contentType: chunk.signalContentType,
        cacheControl: "public, max-age=31536000, immutable",
      },
    });
    written.push(sKey);
  }

  const manifest: SignalChunk[] = built.map((c) => ({
    seq: c.seq,
    name: c.signalName,
    lines: c.lines,
    ...(c.fromNs ? { fromNs: c.fromNs } : {}),
    ...(c.untilNs ? { untilNs: c.untilNs } : {}),
    ...(c.rawName ? { raw: c.rawName } : {}),
    createdAt,
  }));

  if (opts.persistManifest !== false) {
    await storage.replaceRaceSignalChunks(race.id, manifest);
  }

  return { chunks: manifest, written };
};

/**
 * Append a live delta chunk:
 * - If `rawEmitLines` is non-empty, writes byte-identical `raw/emit/{seq}-{sha256}.txt`
 * - Interprets any raw Emit lines, merges with any `events` (e.g. operator camera/flag/tag edits),
 *   sorts strictly by nanotime `ns`, writes `signal/{seq}-{sha256}.ndjson`,
 *   and appends 1 row to `race_signal_chunks`.
 */
export const appendLiveSignalChunk = async (
  race: Race,
  input: { rawEmitLines?: string[]; events?: TimeSignalEvent[] },
  storage: StorageBackend,
  bucket: R2BucketLike,
): Promise<SignalChunk | null> => {
  const timeZone = race.active.timeZone || "Europe/Oslo";
  const cleanedRaw = (input.rawEmitLines ?? [])
    .map((l) => l.trim())
    .filter(Boolean);
  const extraEvents = input.events ?? [];
  if (cleanedRaw.length === 0 && extraEvents.length === 0) return null;

  const existing = await storage.listRaceSignalChunks(race.id);
  const nextSeq = existing.length > 0
    ? existing[existing.length - 1].seq + 1
    : 1;

  let rawName: string | undefined;
  let rawBody: string | undefined;
  const interpreted: TimeSignalEvent[] = [...extraEvents];

  if (cleanedRaw.length > 0) {
    const startDevices = dedicatedStartDevices(race);
    rawBody = cleanedRaw.join("\n") + "\n";
    rawName = await formatChunkName(nextSeq, rawBody, "txt");
    const fallbackNowNs = Temporal.Now.instant().epochNanoseconds;
    for (const rawLine of cleanedRaw) {
      const ev = emitLineToSignalEvent(rawLine, timeZone, {
        fallbackNs: fallbackNowNs,
        includeRawFallback: true,
        startDevices,
      });
      if (ev) interpreted.push(ev);
    }
  }

  // Interpret before uploading raw/emit/*.txt so empty/heartbeat-only batches never orphan R2 objects
  if (interpreted.length === 0) return null;
  interpreted.sort(compareSignalEvents);

  if (rawName && rawBody) {
    await bucket.put(rawEmitChunkKey(race.id, rawName), rawBody, {
      httpMetadata: {
        contentType: "text/plain; charset=utf-8",
        cacheControl: "public, max-age=31536000, immutable",
      },
    });
  }

  const signalBody = encodeSignalFrame(interpreted, { includeRaw: false });
  const signalName = await formatChunkName(nextSeq, signalBody, "nte0");

  await bucket.put(signalChunkKey(race.id, signalName), signalBody, {
    httpMetadata: {
      contentType: "application/octet-stream",
      cacheControl: "public, max-age=31536000, immutable",
    },
  });

  return await storage.appendRaceSignalChunk(race.id, {
    name: signalName,
    lines: interpreted.length,
    fromNs: interpreted[0]?.ns.toString(),
    untilNs: interpreted[interpreted.length - 1]?.ns.toString(),
    ...(rawName ? { raw: rawName } : {}),
  });
};
