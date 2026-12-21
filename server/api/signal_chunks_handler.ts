import { isStartGateTagGuessingEnabled } from "../timing/tag_guess.ts";
import { recomputeRaceResults } from "../timing/engine.ts";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { genId } from "../helpers/id.ts";
import {
  publishRaceSnapshots,
  type R2BucketLike,
  raceSnapshotKey,
  serveR2RawEmitChunk,
  serveR2SignalChunk,
} from "../storage/r2_snapshots.ts";
import {
  appendLiveSignalChunk,
  buildRaceDualChunks,
  type BuiltDualChunk,
  collectPairedIdealChunkPayload,
  getRaceLifecycleStatus,
  type SignalChunkFormat,
} from "../storage/signal_chunks.ts";
import type { StorageBackend } from "../storage/types.ts";
import {
  getPairedIdealAthleteIds,
  getSelectedIdealEventIds,
} from "../timing/ideal.ts";
import {
  type ReducedRaceState,
  reduceRaceStateFromStorage,
} from "../timing/reduce_race.ts";
import type { Race, SignalChunk, StarterStatusFlag } from "../types.ts";
import {
  type RaceLiveNotifier,
  safeNotify,
} from "../durable_objects/nanotime_race.ts";
import {
  serializeTimeSignal,
  SIGNAL_EVENT_VERSION,
  type SignalSource,
  type TimeSignalEvent,
} from "../timing/signal_event.ts";
import {
  assertCanViewRace,
  assertSameOriginMutation,
  type AuthConfig,
  canOperateRace,
  isRacePublic,
  isValidRaceId,
  isValidRawEmitChunkName,
  isValidSignalChunkName,
  readJsonBodyBounded,
  readSessionUser,
} from "./auth.ts";

interface CachedDualChunksEntry {
  cursor: number;
  expiresAt: number;
  chunks: BuiltDualChunk[];
}

interface InflightDualChunksEntry {
  cursor: number;
  promise: Promise<BuiltDualChunk[]>;
}

const DUAL_CHUNK_CACHE_TTL_MS = 30_000;
const MAX_RESOLVED_CACHE_ENTRIES_PER_KEY = 8;

/**
 * Resolved pure-data cache keyed by `storage.cacheKey ?? storage` (e.g. `env.DB`
 * in Cloudflare Workers) so `/chunks` followed by N `/signal/:name?operator=1`
 * requests reuse the built chunks without re-reading thousands of D1 rows.
 */
const resolvedDualChunksByCacheKey = new WeakMap<
  object,
  Map<string, CachedDualChunksEntry>
>();

/**
 * Per-instance in-flight coalescing (never shared across Cloudflare Worker
 * request contexts so we never cross-await another request's D1 I/O promise).
 */
const inflightDualChunksByStorage = new WeakMap<
  StorageBackend,
  Map<string, InflightDualChunksEntry>
>();

const cacheIdentity = (storage: StorageBackend): object =>
  storage.cacheKey ?? storage;

export const invalidateDualChunkCache = (
  storage: StorageBackend,
  raceId: string,
): void => {
  const prefix = `${raceId}:`;
  const resolved = resolvedDualChunksByCacheKey.get(cacheIdentity(storage));
  if (resolved) {
    for (const key of [...resolved.keys()]) {
      if (key.startsWith(prefix)) resolved.delete(key);
    }
  }
  const inflight = inflightDualChunksByStorage.get(storage);
  if (inflight) {
    for (const key of [...inflight.keys()]) {
      if (key.startsWith(prefix)) inflight.delete(key);
    }
  }
};

const isOperatorQueryRequested = (c: Context): boolean => {
  const q = c.req.query("operator");
  return q === "1" || q === "true";
};

const requireOperatorAccess = async (
  c: Context,
  race: Race,
  authConfig: AuthConfig,
  storage: StorageBackend,
): Promise<void> => {
  const user = await readSessionUser(c, authConfig, storage);
  if (!user) {
    throw new HTTPException(401, { message: "Authentication required" });
  }
  if (!(await canOperateRace(user, race, storage))) {
    throw new HTTPException(403, {
      message: "You do not have operator access to this race",
    });
  }
};

/**
 * Cached `buildRaceDualChunks`:
 * - Reuses already-resolved chunks across requests sharing `storage.cacheKey`
 *   (e.g. per-request `D1Storage(env.DB)` in Cloudflare Workers) whenever
 *   `race_signal_cursors` has not advanced.
 * - Coalesces concurrent in-flight builds only within the same `StorageBackend`
 *   instance (preventing cross-request I/O promise sharing in Workers).
 */
export const getCachedRaceDualChunks = async (
  race: Race,
  storage: StorageBackend,
  format: SignalChunkFormat = "nte0",
  visibility: "public" | "operator" = "public",
): Promise<BuiltDualChunk[]> => {
  const cursor = await storage.getRaceSignalCursor(race.id);
  const key = `${race.id}:${format}:${visibility}`;
  const now = Date.now();
  const id = cacheIdentity(storage);

  let resolvedMap = resolvedDualChunksByCacheKey.get(id);
  const hit = resolvedMap?.get(key);
  if (hit && hit.cursor === cursor && hit.expiresAt > now) {
    return hit.chunks;
  }

  let inflightMap = inflightDualChunksByStorage.get(storage);
  const pending = inflightMap?.get(key);
  if (pending && pending.cursor === cursor) {
    return await pending.promise;
  }

  if (!inflightMap) {
    inflightMap = new Map();
    inflightDualChunksByStorage.set(storage, inflightMap);
  }
  const promise = buildRaceDualChunks(
    race,
    storage,
    undefined,
    format,
    visibility,
  );
  inflightMap.set(key, { cursor, promise });

  try {
    const chunks = await promise;
    if (!resolvedMap) {
      resolvedMap = new Map();
      resolvedDualChunksByCacheKey.set(id, resolvedMap);
    }
    if (resolvedMap.has(key)) resolvedMap.delete(key);
    resolvedMap.set(key, {
      cursor,
      expiresAt: Date.now() + DUAL_CHUNK_CACHE_TTL_MS,
      chunks,
    });
    while (resolvedMap.size > MAX_RESOLVED_CACHE_ENTRIES_PER_KEY) {
      const oldestKey = resolvedMap.keys().next().value;
      if (oldestKey === undefined) break;
      resolvedMap.delete(oldestKey);
    }
    return chunks;
  } finally {
    if (inflightMap.get(key)?.promise === promise) {
      inflightMap.delete(key);
    }
  }
};

/**
 * GET /api/race/:id/chunks?after=<seq>
 * Returns the race's lifecycle status ("upcoming" | "live" | "completed") and
 * any persisted immutable signal chunk descriptors with `seq > after`.
 * Unseeded local races return their rebuilt manifest in full: existing chunk
 * sequences can change content, and clients deduplicate by content-hashed name.
 */
export const createSignalChunksHandler = (
  storage: StorageBackend,
  authConfig: AuthConfig = {},
  r2Private?: R2BucketLike,
) => {
  return async (c: Context) => {
    const raceId = c.req.param("id");
    if (!isValidRaceId(raceId)) {
      throw new HTTPException(400, { message: "Invalid race ID" });
    }
    const race = await assertCanViewRace(
      c,
      await storage.getRace(raceId),
      authConfig,
      storage,
    );

    const isOperatorQuery = isOperatorQueryRequested(c);
    if (isOperatorQuery) {
      await requireOperatorAccess(c, race, authConfig, storage);
    }

    const afterParam = Number(c.req.query("after") ?? "0");
    const afterSeq = Number.isFinite(afterParam) && afterParam >= 0
      ? Math.floor(afterParam)
      : 0;

    const status = getRaceLifecycleStatus(race);
    const racePublic = isRacePublic(race);
    const isOperator = isOperatorQuery ||
      (!racePublic && race.competition === "ideal"
        ? await canOperateRace(
          await readSessionUser(c, authConfig, storage),
          race,
          storage,
        )
        : false);
    const visibility: "public" | "operator" =
      (isOperatorQuery || (!racePublic && isOperator)) &&
        race.competition === "ideal"
        ? "operator"
        : "public";
    const canUsePrivateR2 = !racePublic && Boolean(r2Private) &&
      (race.competition !== "ideal" || isOperator);

    let chunks;
    if (racePublic && visibility === "operator") {
      const built = await getCachedRaceDualChunks(
        race,
        storage,
        "nte0",
        "operator",
      );
      chunks = built
        .filter((b) => b.seq > afterSeq)
        .map((b) => ({
          seq: b.seq,
          name: b.signalName,
          lines: b.lines,
          ...(b.fromNs ? { fromNs: b.fromNs } : {}),
          ...(b.untilNs ? { untilNs: b.untilNs } : {}),
          ...(b.rawName ? { raw: b.rawName } : {}),
        }));
    } else if (!racePublic && race.competition === "ideal" && !isOperator) {
      const built = await getCachedRaceDualChunks(
        race,
        storage,
        "nte0",
        "public",
      );
      chunks = built
        .filter((b) => b.seq > afterSeq)
        .map((b) => ({
          seq: b.seq,
          name: b.signalName,
          lines: b.lines,
          ...(b.fromNs ? { fromNs: b.fromNs } : {}),
          ...(b.untilNs ? { untilNs: b.untilNs } : {}),
          ...(b.rawName ? { raw: b.rawName } : {}),
        }));
    } else {
      chunks = await storage.listRaceSignalChunks(raceId, afterSeq);

      // Local CLI polling writes signals without persisted immutable chunks.
      // Serve rebuilt manifests on incremental polls too. Filtering by sequence
      // would miss a growing tail chunk and late records inserted earlier in
      // the snapshot; clients already skip unchanged content-hashed names.
      if (chunks.length === 0) {
        const allStored = afterSeq === 0
          ? chunks
          : await storage.listRaceSignalChunks(raceId, 0);
        if (allStored.length === 0) {
          let resolvedFromR2Meta = false;
          if (canUsePrivateR2 && r2Private) {
            try {
              const metaObj = await r2Private.get(
                raceSnapshotKey(raceId, "meta"),
              );
              if (metaObj) {
                const parsed = JSON.parse(await metaObj.text()) as {
                  race?: { signalChunks?: SignalChunk[] };
                };
                const metaChunks = Array.isArray(parsed?.race?.signalChunks)
                  ? parsed.race.signalChunks
                  : [];
                chunks = metaChunks.filter((ch) => ch.seq > afterSeq);
                resolvedFromR2Meta = true;
              }
            } catch {
              // Fall back to D1 if R2 meta.json cannot be read
            }
          }
          if (!resolvedFromR2Meta) {
            const built = await getCachedRaceDualChunks(
              race,
              storage,
              "nte0",
              visibility,
            );
            chunks = built.map((b) => ({
              seq: b.seq,
              name: b.signalName,
              lines: b.lines,
              ...(b.fromNs ? { fromNs: b.fromNs } : {}),
              ...(b.untilNs ? { untilNs: b.untilNs } : {}),
              ...(b.rawName ? { raw: b.rawName } : {}),
            }));
          }
        }
      }
    }

    if (isOperatorQuery || !racePublic) {
      c.header("Vary", "Cookie");
    }
    c.header(
      "Cache-Control",
      isOperatorQuery || !racePublic
        ? "private, no-store"
        : status !== "completed"
        ? "no-store"
        : "public, max-age=60, stale-while-revalidate=300",
    );

    return c.json({
      raceId,
      status,
      chunks,
      competitionConfig: {
        competition: race.competition ?? "standard",
        startType: race.startType,
        runs: race.runs,
        sprint: race.sprint,
        timing: race.timing,
      },
    });
  };
};

/**
 * GET /api/race/:id/signal/:name
 * Local-dev / fallback handler serving nanotime-sorted interpreted signal NDJSON.
 */
export const createSignalChunkNdjsonHandler = (
  storage: StorageBackend,
  authConfig: AuthConfig = {},
  r2?: R2BucketLike,
  r2Private?: R2BucketLike,
) => {
  return async (c: Context) => {
    const raceId = c.req.param("id");
    const name = c.req.param("name");
    if (!isValidRaceId(raceId) || !isValidSignalChunkName(name)) {
      throw new HTTPException(404, { message: "Signal chunk not found" });
    }
    const race = await assertCanViewRace(
      c,
      await storage.getRace(raceId),
      authConfig,
      storage,
    );

    const racePublic = isRacePublic(race);
    const isOperatorQuery = isOperatorQueryRequested(c);
    if (isOperatorQuery) {
      await requireOperatorAccess(c, race, authConfig, storage);
    }

    const isOperator = isOperatorQuery ||
      (!racePublic && race.competition === "ideal"
        ? await canOperateRace(
          await readSessionUser(c, authConfig, storage),
          race,
          storage,
        )
        : false);
    const visibility: "public" | "operator" =
      (isOperatorQuery || (!racePublic && isOperator)) &&
        race.competition === "ideal"
        ? "operator"
        : "public";
    if (!racePublic && r2Private && (race.competition !== "ideal" || isOperator)) {
      const r2Hit = await serveR2SignalChunk(r2Private, raceId, name, {
        private: true,
      });
      if (r2Hit) return r2Hit;
    } else if (visibility === "public" && racePublic && r2) {
      const r2Hit = await serveR2SignalChunk(r2, raceId, name);
      if (r2Hit) {
        if (!isOperatorQuery) return r2Hit;
        const headers = new Headers(r2Hit.headers);
        headers.set("vary", "Cookie");
        headers.set("cache-control", "private, no-store");
        return new Response(r2Hit.body, { status: r2Hit.status, headers });
      }
    }
    const shouldCheckStored =
      racePublic
        ? visibility === "public"
        : race.competition !== "ideal" || isOperator;
    const storedChunks = shouldCheckStored
      ? await storage.listRaceSignalChunks(raceId, 0)
      : [];
    const storedMatch = storedChunks.find((ch) => ch.name === name);
    // Reject unknown chunk names immediately on seeded races (prevents full rebuild DoS on 404s)
    if (shouldCheckStored && storedChunks.length > 0 && !storedMatch) {
      throw new HTTPException(404, { message: "Signal chunk not found" });
    }

    const requestedFormat: SignalChunkFormat = name.endsWith(".ndjson")
      ? "ndjson"
      : "nte0";
    const built = await getCachedRaceDualChunks(
      race,
      storage,
      requestedFormat,
      visibility,
    );
    const match = built.find((chunk) => chunk.signalName === name) ??
      (shouldCheckStored && storedMatch
        ? built.find((chunk) => chunk.seq === storedMatch.seq)
        : undefined);
    if (!match) {
      if (isOperatorQuery && visibility === "operator" && racePublic && r2) {
        const r2Hit = await serveR2SignalChunk(r2, raceId, name);
        if (r2Hit) {
          const headers = new Headers(r2Hit.headers);
          headers.set("vary", "Cookie");
          headers.set("cache-control", "private, no-store");
          return new Response(r2Hit.body, { status: r2Hit.status, headers });
        }
      }
      throw new HTTPException(404, { message: "Signal chunk not found" });
    }

    const bodyInit = typeof match.signalBody === "string"
      ? match.signalBody
      : new Uint8Array(match.signalBody);
    return new Response(bodyInit, {
      status: 200,
      headers: {
        "content-type": match.signalContentType,
        ...(isOperatorQuery || !racePublic ? { vary: "Cookie" } : {}),
        "cache-control": isOperatorQuery || !racePublic
          ? "private, no-store"
          : match.signalName === name
          ? "public, max-age=31536000, immutable"
          : "no-store",
      },
    });
  };
};

/**
 * GET /api/race/:id/raw/emit/:name
 * Local-dev / fallback handler serving byte-identical raw Emit source text.
 */
export const createRawEmitChunkTextHandler = (
  storage: StorageBackend,
  authConfig: AuthConfig = {},
  r2?: R2BucketLike,
  r2Private?: R2BucketLike,
) => {
  return async (c: Context) => {
    const raceId = c.req.param("id");
    const name = c.req.param("name");
    if (!isValidRaceId(raceId) || !isValidRawEmitChunkName(name)) {
      throw new HTTPException(404, { message: "Raw Emit chunk not found" });
    }
    const race = await assertCanViewRace(
      c,
      await storage.getRace(raceId),
      authConfig,
      storage,
    );

    const racePublic = isRacePublic(race);
    const isOperatorQuery = isOperatorQueryRequested(c);
    if (isOperatorQuery) {
      await requireOperatorAccess(c, race, authConfig, storage);
    }

    const isOperator = isOperatorQuery ||
      (!racePublic && race.competition === "ideal"
        ? await canOperateRace(
          await readSessionUser(c, authConfig, storage),
          race,
          storage,
        )
        : false);
    const visibility: "public" | "operator" =
      (isOperatorQuery || (!racePublic && isOperator)) &&
        race.competition === "ideal"
        ? "operator"
        : "public";
    if (!racePublic && r2Private && (race.competition !== "ideal" || isOperator)) {
      const r2Hit = await serveR2RawEmitChunk(r2Private, raceId, name, {
        private: true,
      });
      if (r2Hit) return r2Hit;
    } else if (visibility === "public" && racePublic && r2) {
      const r2Hit = await serveR2RawEmitChunk(r2, raceId, name);
      if (r2Hit) {
        if (!isOperatorQuery) return r2Hit;
        const headers = new Headers(r2Hit.headers);
        headers.set("vary", "Cookie");
        headers.set("cache-control", "private, no-store");
        return new Response(r2Hit.body, { status: r2Hit.status, headers });
      }
    }
    const shouldCheckStored =
      racePublic
        ? visibility === "public"
        : race.competition !== "ideal" || isOperator;
    const storedChunks = shouldCheckStored
      ? await storage.listRaceSignalChunks(raceId, 0)
      : [];
    const storedMatch = storedChunks.find((ch) => ch.raw === name);
    if (shouldCheckStored && storedChunks.length > 0 && !storedMatch) {
      throw new HTTPException(404, { message: "Raw Emit chunk not found" });
    }

    const built = await getCachedRaceDualChunks(
      race,
      storage,
      "nte0",
      visibility,
    );
    const match = built.find((chunk) => chunk.rawName === name) ??
      (shouldCheckStored && storedMatch
        ? built.find((chunk) => chunk.seq === storedMatch.seq)
        : undefined);
    if (!match?.rawBody) {
      throw new HTTPException(404, { message: "Raw Emit chunk not found" });
    }

    c.header("Content-Type", "text/plain; charset=utf-8");
    if (isOperatorQuery || !racePublic) {
      c.header("Vary", "Cookie");
    }
    c.header(
      "Cache-Control",
      isOperatorQuery || !racePublic
        ? "private, no-store"
        : match.rawName === name
        ? "public, max-age=31536000, immutable"
        : "no-store",
    );
    return c.body(match.rawBody);
  };
};

const VALID_SOURCES = new Set<SignalSource>([
  "gate",
  "operator",
  "emit",
  "camera",
  "manual",
  "photocell",
  "ble",
  "rfid",
  "system",
]);

const parseBibField = (raw: unknown): number | undefined => {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw < 0) {
      throw new HTTPException(400, {
        message: "bib must be a non-negative integer",
      });
    }
    return raw;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "") return undefined;
    if (!/^\d+$/.test(trimmed)) {
      throw new HTTPException(400, {
        message: "bib must be a non-negative integer",
      });
    }
    const n = Number(trimmed);
    if (!Number.isSafeInteger(n) || n < 0) {
      throw new HTTPException(400, {
        message: "bib must be a non-negative integer",
      });
    }
    return n;
  }
  throw new HTTPException(400, {
    message: "bib must be a non-negative integer",
  });
};

const parseTagList = (raw: unknown, field: "add" | "remove"): string[] => {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new HTTPException(400, {
      message: `${field} must be an array of strings`,
    });
  }
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") {
      throw new HTTPException(400, {
        message: `${field} entries must be strings`,
      });
    }
    const trimmed = item.trim();
    if (trimmed) seen.add(trimmed);
  }
  return [...seen];
};

/**
 * POST /api/race/:id/signal
 * Append an immutable operator/camera/manual/external signal event with
 * authenticated blame (`by = session.email`) and optional immediate R2 chunk publish.
 */
export const createAppendSignalEventHandler = (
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
      throw new HTTPException(401, { message: "Authentication required" });
    }

    const raceId = c.req.param("id");
    if (!isValidRaceId(raceId)) {
      throw new HTTPException(400, { message: "Invalid race ID" });
    }
    const race = await storage.getRace(raceId);
    if (!race) {
      throw new HTTPException(404, { message: "Race not found" });
    }
    if (!(await canOperateRace(user, race, storage))) {
      throw new HTTPException(403, {
        message: "You do not have operator access to this race",
      });
    }

    const body = await readJsonBodyBounded<Record<string, unknown>>(c, 16_384);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new HTTPException(400, { message: "Invalid JSON body" });
    }

    const op = String(body.op ?? "");
    const nowInstant = Temporal.Now.instant();
    const nsRaw = body.ns !== undefined && body.ns !== null
      ? String(body.ns).trim()
      : nowInstant.epochNanoseconds.toString();
    if (!/^\d{15,22}$/.test(nsRaw)) {
      throw new HTTPException(400, {
        message: "ns must be Unix epoch nanoseconds",
      });
    }
    const ns = BigInt(nsRaw);

    const srcCandidate = String(body.src ?? "operator") as SignalSource;
    const src: SignalSource = VALID_SOURCES.has(srcCandidate)
      ? srcCandidate
      : "operator";
    const note = typeof body.note === "string" && body.note.trim()
      ? body.note.trim()
      : undefined;
    const id = typeof body.id === "string" && body.id.trim()
      ? body.id.trim()
      : genId();

    const base = {
      v: SIGNAL_EVENT_VERSION,
      id,
      ns,
      by: user.email,
      src,
      ...(note ? { note } : {}),
    };

    const resolveTargetAthlete = async (): Promise<{
      athleteId?: string;
      bib?: number;
    }> => {
      const athleteId =
        typeof body.athleteId === "string" && body.athleteId.trim()
          ? body.athleteId.trim()
          : undefined;
      const bib = parseBibField(body.bib);

      if (athleteId) {
        const ath = await storage.getRaceAthlete(raceId, athleteId);
        if (!ath) {
          throw new HTTPException(404, { message: "Athlete not found" });
        }
        return {
          athleteId: ath.id,
          ...(bib !== undefined ? { bib } : {}),
        };
      }

      if (bib !== undefined) {
        const athletes = await storage.listRaceAthletes(raceId);
        const match = athletes.find((a) => a.bib === bib);
        if (!match) {
          throw new HTTPException(404, { message: "Athlete not found" });
        }
        return { athleteId: match.id, bib };
      }

      return {};
    };

    let event: TimeSignalEvent;
    switch (op) {
      case "pass": {
        const target = await resolveTargetAthlete();
        const tag = typeof body.tag === "string" && body.tag.trim()
          ? body.tag.trim()
          : undefined;
        if (!target.athleteId && !tag) {
          throw new HTTPException(400, {
            message: "pass event requires athleteId or tag",
          });
        }
        const timer = typeof body.timer === "string" && body.timer.trim()
          ? body.timer.trim()
          : typeof body.device === "string" && body.device.trim()
          ? body.device.trim()
          : undefined;
        event = {
          ...base,
          op: "pass",
          ...(target.athleteId ? { athleteId: target.athleteId } : {}),
          ...(tag ? { tag } : {}),
          ...(target.bib !== undefined ? { bib: target.bib } : {}),
          ...(timer ? { timer } : {}),
          ...(typeof body.station === "string"
            ? { station: body.station.trim() }
            : {}),
        };
        break;
      }
      case "start": {
        const target = await resolveTargetAthlete();
        if (!target.athleteId) {
          throw new HTTPException(400, {
            message: "start event requires athleteId",
          });
        }
        event = {
          ...base,
          op: "start",
          athleteId: target.athleteId,
          ...(target.bib !== undefined ? { bib: target.bib } : {}),
        };
        break;
      }
      case "flag": {
        const athleteId = typeof body.athleteId === "string"
          ? body.athleteId.trim()
          : "";
        if (!athleteId) {
          throw new HTTPException(400, {
            message: "flag event requires athleteId",
          });
        }
        const ath = await storage.getRaceAthlete(raceId, athleteId);
        if (!ath) {
          throw new HTTPException(404, { message: "Athlete not found" });
        }
        let statusVal: StarterStatusFlag | null;
        if (body.status === null) {
          statusVal = null;
        } else if (typeof body.status === "string") {
          const rawStatus = body.status.trim().toUpperCase();
          switch (rawStatus) {
            case "COM":
            case "FIN":
              statusVal = "FIN";
              break;
            case "DNS":
            case "DNF":
            case "DSQ":
            case "LPD":
              statusVal = rawStatus;
              break;
            default:
              throw new HTTPException(400, {
                message:
                  "flag status must be DNS, DNF, DSQ, LPD, FIN, or null",
              });
          }
        } else {
          throw new HTTPException(400, {
            message: "flag status must be DNS, DNF, DSQ, LPD, FIN, or null",
          });
        }
        event = { ...base, op: "flag", athleteId, status: statusVal };
        break;
      }
      case "tag": {
        const athleteId = typeof body.athleteId === "string"
          ? body.athleteId.trim()
          : "";
        if (!athleteId) {
          throw new HTTPException(400, {
            message: "tag event requires athleteId",
          });
        }
        const ath = await storage.getRaceAthlete(raceId, athleteId);
        if (!ath) {
          throw new HTTPException(404, { message: "Athlete not found" });
        }
        const add = parseTagList(body.add, "add");
        const remove = parseTagList(body.remove, "remove");
        if (add.length === 0 && remove.length === 0) {
          throw new HTTPException(400, {
            message: "tag event requires non-empty add or remove tags",
          });
        }
        let guess: import("../types.ts").TagGuess | undefined;
        if (body.guessTag !== undefined) {
          if (typeof body.guessTag !== "string" || add.length + remove.length !== 1 || (add[0] ?? remove[0]) !== body.guessTag) {
            throw new HTTPException(400, { message: "guessTag must be the single string tag being reviewed" });
          }
          const existing = (await storage.listRaceEvents(raceId)).find(e => e.id === id);
          if (existing) {
            if (existing.op !== "tag" || existing.athleteId !== athleteId || existing.guess?.tag !== body.guessTag ||
                JSON.stringify(existing.add ?? []) !== JSON.stringify(add) || JSON.stringify(existing.remove ?? []) !== JSON.stringify(remove)) {
              throw new HTTPException(409, { message: "Event ID already used for another decision" });
            }
            event = existing; // A retry returns the original decision and timestamp.
            break;
          }
          const current = await reduceRaceStateFromStorage(race, storage, { includeLiveEvents: false });
          guess = current.athletesById.get(athleteId)?.tagGuesses?.find(g => g.tag === body.guessTag);
          if (!guess) throw new HTTPException(409, { message: "Tag suggestion changed; reload before reviewing it" });
        }
        event = {
          ...base,
          ...(guess ? { guess } : {}),
          op: "tag",
          athleteId,
          ...(add.length ? { add } : {}),
          ...(remove.length ? { remove } : {}),
        };
        break;
      }
      case "void": {
        const target = typeof body.target === "string"
          ? body.target.trim()
          : String(body.target ?? "").trim();
        if (!target) {
          throw new HTTPException(400, {
            message: "void event requires target",
          });
        }
        event = { ...base, op: "void", target };
        break;
      }
      default:
        throw new HTTPException(400, {
          message:
            "Unsupported op (expected pass, start, flag, tag, or void)",
        });
    }

    const racePublic = isRacePublic(race);
    const targetBucket = racePublic ? r2 : r2Private;
    let reducedBefore: ReducedRaceState | null = null;
    let pairedBefore: Set<string> | null = null;
    if ((targetBucket || notifier) && racePublic && race.competition === "ideal") {
      reducedBefore = await reduceRaceStateFromStorage(race, storage, {
        includeGates: true,
        includeFinishPhotocells: true,
        includeLiveEvents: false,
      });
      pairedBefore = getPairedIdealAthleteIds(race, reducedBefore);
    }

    const { inserted } = await storage.saveRaceEvent(raceId, event);
    // Always keep persisted race_results aligned with operator signal events (void/flag/pass/start/tag).
    await recomputeRaceResults(race, storage);
    if (inserted) invalidateDualChunkCache(storage, raceId);
    let chunk: SignalChunk | null = null;
    let publicChunksToNotify: SignalChunk[] = [];
    let idealPublicAffected = false;

    if (inserted && (targetBucket || notifier)) {
      if (!racePublic) {
        if (r2Private) {
          chunk = await appendLiveSignalChunk(
            race,
            { events: [event] },
            storage,
            r2Private,
            { private: true },
          );
          if (chunk) publicChunksToNotify = [chunk];
          await publishRaceSnapshots(race, storage, r2Private, {
            only: ["meta", "times", "live"],
            persistManifest: false,
            visibility: "operator",
            private: true,
          });
        }
      } else if (race.competition !== "ideal") {
        if (r2) {
          chunk = await appendLiveSignalChunk(
            race,
            { events: [event] },
            storage,
            r2,
          );
          if (chunk) publicChunksToNotify = [chunk];
          // Keep R2 meta, times, and live snapshots in sync so completed/cached races see operator edits
          await publishRaceSnapshots(race, storage, r2, {
            only: ["meta", "times", "live"],
            persistManifest: false,
          });
        } else if (notifier) {
          const built = await buildRaceDualChunks(
            race,
            storage,
            undefined,
            "nte0",
            "public",
          );
          publicChunksToNotify = built.map((b) => ({
            seq: b.seq,
            name: b.signalName,
            lines: b.lines,
            ...(b.fromNs ? { fromNs: b.fromNs } : {}),
            ...(b.untilNs ? { untilNs: b.untilNs } : {}),
            ...(b.rawName ? { raw: b.rawName } : {}),
          }));
        }
      } else {
        const reducedAfter = await reduceRaceStateFromStorage(race, storage, {
          includeGates: true,
          includeFinishPhotocells: true,
          includeLiveEvents: false,
        });
        const pairedAfter = getPairedIdealAthleteIds(race, reducedAfter);
        const beforeSet = pairedBefore ?? new Set<string>();

        switch (event.op) {
          case "pass": {
            const newlyPairedIds = [...pairedAfter].filter(
              (id) => !beforeSet.has(id),
            );
            if (newlyPairedIds.length > 0) {
              idealPublicAffected = true;
              if (r2) {
                const payload = await collectPairedIdealChunkPayload(
                  race,
                  storage,
                  reducedAfter,
                  newlyPairedIds,
                );
                chunk =
                  payload.rawEmitLines.length > 0 || payload.events.length > 0
                    ? await appendLiveSignalChunk(race, payload, storage, r2)
                    : null;
                if (chunk) publicChunksToNotify = [chunk];
              } else if (notifier) {
                const built = await buildRaceDualChunks(
                  race,
                  storage,
                  undefined,
                  "nte0",
                  "public",
                );
                publicChunksToNotify = built.map((b) => ({
                  seq: b.seq,
                  name: b.signalName,
                  lines: b.lines,
                  ...(b.fromNs ? { fromNs: b.fromNs } : {}),
                  ...(b.untilNs ? { untilNs: b.untilNs } : {}),
                  ...(b.rawName ? { raw: b.rawName } : {}),
                }));
              }
            }
            if (r2) {
              await publishRaceSnapshots(race, storage, r2, {
                only: ["meta", "times", "live"],
                persistManifest: false,
              });
            }
            break;
          }
          case "void":
          case "flag":
          case "tag": {
            const pairedChanged =
              beforeSet.size !== pairedAfter.size ||
              [...beforeSet].some((id) => !pairedAfter.has(id));
            const touchedPairedOrPublic = event.op === "void"
              ? (reducedBefore
                ? getSelectedIdealEventIds(race, reducedBefore).has(event.target)
                : false)
              : (beforeSet.has(event.athleteId) ||
                pairedAfter.has(event.athleteId));

            if (pairedChanged || touchedPairedOrPublic) {
              idealPublicAffected = true;
              if (r2) {
                const snap = await publishRaceSnapshots(race, storage, r2, {
                  only: ["signal", "meta", "times", "live"],
                });
                publicChunksToNotify = snap.signalChunks ?? [];
                chunk = publicChunksToNotify[publicChunksToNotify.length - 1] ?? null;
              } else if (notifier) {
                const built = await buildRaceDualChunks(
                  race,
                  storage,
                  undefined,
                  "nte0",
                  "public",
                );
                publicChunksToNotify = built.map((b) => ({
                  seq: b.seq,
                  name: b.signalName,
                  lines: b.lines,
                  ...(b.fromNs ? { fromNs: b.fromNs } : {}),
                  ...(b.untilNs ? { untilNs: b.untilNs } : {}),
                  ...(b.rawName ? { raw: b.rawName } : {}),
                }));
              }
            } else if (r2) {
              await publishRaceSnapshots(race, storage, r2, {
                only: ["meta", "times", "live"],
                persistManifest: false,
              });
            }
            break;
          }
          default: {
            if (beforeSet.has(event.athleteId) || pairedAfter.has(event.athleteId)) {
              idealPublicAffected = true;
            }
            if (r2) {
              await publishRaceSnapshots(race, storage, r2, {
                only: ["meta", "times", "live"],
                persistManifest: false,
              });
            }
            break;
          }
        }
      }
    }

    if (inserted && notifier) {
      const status = getRaceLifecycleStatus(race);
      if (racePublic) {
        if (race.competition === "ideal") {
          if (idealPublicAffected) {
            if (publicChunksToNotify.length > 0) {
              await safeNotify(notifier, {
                type: "chunks",
                raceId,
                audience: "public",
                chunks: publicChunksToNotify,
                latestSeq: publicChunksToNotify[publicChunksToNotify.length - 1].seq,
                status,
                public: true,
              });
            } else {
              await safeNotify(notifier, {
                type: "meta",
                raceId,
                audience: "public",
                status,
                public: true,
                reason: "signal",
              });
            }
          }
          const builtOp = await buildRaceDualChunks(
            race,
            storage,
            undefined,
            "nte0",
            "operator",
          );
          const opChunks: SignalChunk[] = builtOp.map((b) => ({
            seq: b.seq,
            name: b.signalName,
            lines: b.lines,
            ...(b.fromNs ? { fromNs: b.fromNs } : {}),
            ...(b.untilNs ? { untilNs: b.untilNs } : {}),
            ...(b.rawName ? { raw: b.rawName } : {}),
          }));
          if (opChunks.length > 0) {
            await safeNotify(notifier, {
              type: "chunks",
              raceId,
              audience: "operator",
              chunks: opChunks,
              latestSeq: opChunks[opChunks.length - 1].seq,
              status,
              public: true,
            });
          } else {
            await safeNotify(notifier, {
              type: "meta",
              raceId,
              audience: "operator",
              status,
              public: true,
              reason: "signal",
            });
          }
        } else {
          if (publicChunksToNotify.length > 0) {
            await safeNotify(notifier, {
              type: "chunks",
              raceId,
              audience: "public",
              chunks: publicChunksToNotify,
              latestSeq: publicChunksToNotify[publicChunksToNotify.length - 1].seq,
              status,
              public: true,
            });
          } else {
            await safeNotify(notifier, {
              type: "meta",
              raceId,
              audience: "public",
              status,
              public: true,
              reason: "signal",
            });
          }
        }
      } else {
        const visibility = race.competition === "ideal" ? "operator" : "public";
        const opChunks: SignalChunk[] = publicChunksToNotify.length > 0
          ? publicChunksToNotify
          : !r2Private
          ? (await buildRaceDualChunks(
            race,
            storage,
            undefined,
            "nte0",
            visibility,
          )).map((b) => ({
            seq: b.seq,
            name: b.signalName,
            lines: b.lines,
            ...(b.fromNs ? { fromNs: b.fromNs } : {}),
            ...(b.untilNs ? { untilNs: b.untilNs } : {}),
            ...(b.rawName ? { raw: b.rawName } : {}),
          }))
          : [];
        if (opChunks.length > 0) {
          await safeNotify(notifier, {
            type: "chunks",
            raceId,
            audience: "operator",
            chunks: opChunks,
            latestSeq: opChunks[opChunks.length - 1].seq,
            status,
            public: false,
          });
        } else {
          await safeNotify(notifier, {
            type: "meta",
            raceId,
            audience: "operator",
            status,
            public: false,
            reason: "signal",
          });
        }
      }
    }

    return c.json(
      { ok: true, inserted, event: serializeTimeSignal(event), chunk },
      inserted ? 201 : 200,
    );
  };
};
