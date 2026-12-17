import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { genId } from "../helpers/id.ts";
import {
  publishRaceSnapshots,
  type R2BucketLike,
} from "../storage/r2_snapshots.ts";
import {
  appendLiveSignalChunk,
  buildRaceDualChunks,
  type BuiltDualChunk,
  getRaceLifecycleStatus,
  type SignalChunkFormat,
} from "../storage/signal_chunks.ts";
import type { StorageBackend } from "../storage/types.ts";
import type { Race, StarterStatusFlag } from "../types.ts";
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
  promise: Promise<BuiltDualChunk[]>;
}

const DUAL_CHUNK_CACHE_TTL_MS = 30_000;
const dualChunkCacheByStorage = new WeakMap<
  StorageBackend,
  Map<string, CachedDualChunksEntry>
>();

export const invalidateDualChunkCache = (
  storage: StorageBackend,
  raceId: string,
): void => {
  const cache = dualChunkCacheByStorage.get(storage);
  if (!cache) return;
  for (const key of [...cache.keys()]) {
    if (key.startsWith(`${raceId}:`)) {
      cache.delete(key);
    }
  }
};

/**
 * Coalesced per-storage local-dev cache for `buildRaceDualChunks`.
 * Prevents N parallel `/signal/:name` requests (and `/chunks` -> `/signal/:name`
 * waterfalls) from re-reading and re-parsing all raw Emit incidents N+1 times.
 * Automatically invalidates whenever `race_signal_cursors` advances.
 */
const getCachedRaceDualChunks = async (
  race: Race,
  storage: StorageBackend,
  format: SignalChunkFormat = "nte0",
): Promise<BuiltDualChunk[]> => {
  let cache = dualChunkCacheByStorage.get(storage);
  if (!cache) {
    cache = new Map();
    dualChunkCacheByStorage.set(storage, cache);
  }
  const cursor = await storage.getRaceSignalCursor(race.id);
  const key = `${race.id}:${format}`;
  const now = Date.now();
  const existing = cache.get(key);
  if (existing && existing.cursor === cursor && existing.expiresAt > now) {
    return await existing.promise;
  }
  const promise = buildRaceDualChunks(race, storage, undefined, format);
  cache.set(key, {
    cursor,
    expiresAt: now + DUAL_CHUNK_CACHE_TTL_MS,
    promise,
  });
  try {
    return await promise;
  } catch (err) {
    if (cache.get(key)?.promise === promise) {
      cache.delete(key);
    }
    throw err;
  }
};

/**
 * GET /api/race/:id/chunks?after=<seq>
 * Returns the race's lifecycle status ("upcoming" | "live" | "completed") and
 * any immutable signal chunk descriptors with `seq > after`.
 */
export const createSignalChunksHandler = (
  storage: StorageBackend,
  authConfig: AuthConfig = {},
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

    const afterParam = Number(c.req.query("after") ?? "0");
    const afterSeq = Number.isFinite(afterParam) && afterParam >= 0
      ? Math.floor(afterParam)
      : 0;

    const status = getRaceLifecycleStatus(race);
    let chunks = await storage.listRaceSignalChunks(raceId, afterSeq);

    // Local dev fallback when race_signal_chunks hasn't been seeded yet
    if (chunks.length === 0 && afterSeq === 0) {
      const allStored = await storage.listRaceSignalChunks(raceId, 0);
      if (allStored.length === 0) {
        const built = await getCachedRaceDualChunks(race, storage, "nte0");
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

    c.header(
      "Cache-Control",
      !isRacePublic(race)
        ? "private, no-store"
        : status === "live"
        ? "no-store"
        : "public, max-age=60, stale-while-revalidate=300",
    );

    return c.json({
      raceId,
      status,
      chunks,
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

    const storedChunks = await storage.listRaceSignalChunks(raceId, 0);
    const storedMatch = storedChunks.find((ch) => ch.name === name);
    // Reject unknown chunk names immediately on seeded races (prevents full rebuild DoS on 404s)
    if (storedChunks.length > 0 && !storedMatch) {
      throw new HTTPException(404, { message: "Signal chunk not found" });
    }

    const requestedFormat: SignalChunkFormat = name.endsWith(".ndjson")
      ? "ndjson"
      : "nte0";
    const built = await getCachedRaceDualChunks(race, storage, requestedFormat);
    const match = built.find((chunk) => chunk.signalName === name) ??
      (storedMatch ? built.find((chunk) => chunk.seq === storedMatch.seq) : undefined);
    if (!match) {
      throw new HTTPException(404, { message: "Signal chunk not found" });
    }

    const bodyInit = typeof match.signalBody === "string"
      ? match.signalBody
      : new Uint8Array(match.signalBody);
    return new Response(bodyInit, {
      status: 200,
      headers: {
        "content-type": match.signalContentType,
        "cache-control": !isRacePublic(race)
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

    const storedChunks = await storage.listRaceSignalChunks(raceId, 0);
    const storedMatch = storedChunks.find((ch) => ch.raw === name);
    if (storedChunks.length > 0 && !storedMatch) {
      throw new HTTPException(404, { message: "Raw Emit chunk not found" });
    }

    const built = await getCachedRaceDualChunks(race, storage, "nte0");
    const match = built.find((chunk) => chunk.rawName === name) ??
      (storedMatch ? built.find((chunk) => chunk.seq === storedMatch.seq) : undefined);
    if (!match?.rawBody) {
      throw new HTTPException(404, { message: "Raw Emit chunk not found" });
    }

    c.header("Content-Type", "text/plain; charset=utf-8");
    c.header(
      "Cache-Control",
      !isRacePublic(race)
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
        const device = typeof body.device === "string" && body.device.trim()
          ? body.device.trim()
          : typeof body.timer === "string" && body.timer.trim()
          ? body.timer.trim()
          : undefined;
        event = {
          ...base,
          op: "pass",
          ...(target.athleteId ? { athleteId: target.athleteId } : {}),
          ...(tag ? { tag } : {}),
          ...(target.bib !== undefined ? { bib: target.bib } : {}),
          ...(device ? { device } : {}),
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
        event = {
          ...base,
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

    const { inserted } = await storage.saveRaceEvent(raceId, event);
    let chunk = null;
    if (inserted && r2 && isRacePublic(race)) {
      chunk = await appendLiveSignalChunk(
        race,
        { events: [event] },
        storage,
        r2,
      );
      // Keep R2 meta, times, and live snapshots in sync so completed/cached races see operator edits
      await publishRaceSnapshots(race, storage, r2, {
        only: ["meta", "times", "live"],
        persistManifest: false,
      });
    }

    return c.json(
      { ok: true, inserted, event: serializeTimeSignal(event), chunk },
      inserted ? 201 : 200,
    );
  };
};
