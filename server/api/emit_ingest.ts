import { type Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import {
  assertSameOriginMutation,
  type AuthConfig,
  canOperateRace,
  isValidRaceId,
  readSessionUser,
  timingSafeEqualStr,
} from "./auth.ts";
import type { D1DatabaseLike } from "../storage/d1.ts";
import type { StorageBackend, PollCheckpoint } from "../storage/types.ts";
import type { R2BucketLike } from "../storage/r2_snapshots.ts";
import { emitTimerSerials } from "../timing/engine.ts";
import { findTodaysActiveRaces, ingestRaceTimingBatch } from "../ingest/emit/sync_race.ts";
import {
  assertEmitCursor,
  EMIT_BATCH_BYTES,
  EMIT_BATCH_LIMIT,
  emitIncidentFromRawLine,
  raceEmitWindow,
  type EmitRelayPlan,
} from "../ingest/emit/relay_protocol.ts";
import type { EmitIncident } from "../ingest/emit/types.ts";
import { compareEmitCursorUrls, emitPlainDateTime, raceEmitPollScope } from "../ingest/emit/time_cursor.ts";
import { createRaceTimingLock, type RaceTimingLock } from "./race_timing_lock.ts";
import type { RaceLiveNotifier } from "../durable_objects/nanotime_race.ts";
import type { Race } from "../types.ts";

interface RawBatchBody {
  raceId?: string;
  incidents?: EmitIncident[];
  lines?: string[];
  checkpoints?: PollCheckpoint[];
}

const MAX_CHECKPOINTS_HEADER_BYTES = 16_384;

async function readBoundedText(request: Request): Promise<string> {
  const reader = request.body?.getReader();
  if (!reader) throw new HTTPException(400, { message: "Missing batch" });
  const decoder = new TextDecoder();
  let bytes = 0, text = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > EMIT_BATCH_BYTES) {
        await reader.cancel();
        throw new HTTPException(413, { message: "Emit batch exceeds 1 MiB" });
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  } finally {
    reader.releaseLock();
  }
  return text;
}

function parseCheckpointsHeader(raw: string | null): PollCheckpoint[] | undefined {
  if (!raw || !raw.trim()) return undefined;
  if (raw.length > MAX_CHECKPOINTS_HEADER_BYTES) {
    throw new HTTPException(400, { message: "X-Emit-Checkpoints header too large" });
  }
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error("not array");
    return parsed as PollCheckpoint[];
  } catch {
    throw new HTTPException(400, { message: "Invalid X-Emit-Checkpoints header" });
  }
}

// Stop reading before buffering an oversized/chunked body; content-length is only a hint.
async function readBatch(
  request: Request,
  opts: { allowPlainText?: boolean } = {},
): Promise<RawBatchBody> {
  const ct = (request.headers.get("content-type") ?? "").toLowerCase();
  if (opts.allowPlainText && ct.startsWith("text/plain")) {
    const text = await readBoundedText(request);
    const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
    const checkpoints = parseCheckpointsHeader(request.headers.get("x-emit-checkpoints"));
    return { lines, ...(checkpoints ? { checkpoints } : {}) };
  }
  if (!ct.startsWith("application/json")) {
    throw new HTTPException(415, {
      message: opts.allowPlainText
        ? "Expected text/plain or application/json"
        : "Expected application/json",
    });
  }
  const text = await readBoundedText(request);
  try {
    return JSON.parse(text) as RawBatchBody;
  } catch {
    throw new HTTPException(400, { message: "Invalid JSON" });
  }
}

async function buildRaceCheckpoints(
  storage: StorageBackend,
  race: Race,
): Promise<{
  raceId: string;
  name: string;
  from: string;
  until: string;
  serials: number[];
  checkpoints: PollCheckpoint[];
}> {
  const { from, until } = raceEmitWindow(race);
  const serials = emitTimerSerials(race);
  const scope = raceEmitPollScope(race.id, from, until);
  const checkpoints: PollCheckpoint[] = [];
  for (const serial of serials) {
    const cp = await storage.getPollCheckpoint(serial, scope);
    // Incomplete server processing needs replay before its cursor is safe to reuse.
    if (cp && !cp.resultsPending && !cp.publicationPending) {
      try {
        assertEmitCursor(cp.nextRequest, serial, from, until);
        checkpoints.push(cp);
      } catch {
        /* Start at the race date if the old checkpoint is incompatible. */
      }
    }
  }
  return { raceId: race.id, name: race.name, from, until, serials, checkpoints };
}

function validateAndNormalizeBatch(
  race: Race,
  body: RawBatchBody,
): { incidents: EmitIncident[]; checkpoints: PollCheckpoint[]; from: string; until: string } {
  const hasLines = Array.isArray(body.lines);
  const hasIncidents = Array.isArray(body.incidents);
  if (!hasLines && !hasIncidents) {
    throw new HTTPException(400, { message: "Invalid Emit batch (1–500 incidents or lines required)" });
  }
  if (hasLines && hasIncidents) {
    throw new HTTPException(400, { message: "Provide either incidents or lines, not both" });
  }
  if (body.checkpoints !== undefined && !Array.isArray(body.checkpoints)) {
    throw new HTTPException(400, { message: "Invalid checkpoints array" });
  }

  const hasCheckpoints = Array.isArray(body.checkpoints) && body.checkpoints.length > 0;
  let incidents: EmitIncident[];
  if (hasLines) {
    const lines = body.lines!;
    if ((lines.length === 0 && !hasCheckpoints) || lines.length > EMIT_BATCH_LIMIT) {
      throw new HTTPException(400, { message: "Invalid Emit batch (1–500 lines required)" });
    }
    try {
      incidents = lines.map((line) => {
        if (typeof line !== "string") throw new Error("Each line must be a string");
        return emitIncidentFromRawLine(line);
      });
    } catch (error) {
      throw new HTTPException(400, { message: String(error) });
    }
  } else {
    incidents = body.incidents!;
    if ((incidents.length === 0 && !hasCheckpoints) || incidents.length > EMIT_BATCH_LIMIT) {
      throw new HTTPException(400, { message: "Invalid Emit batch (1–500 incidents required)" });
    }
  }

  const serials = emitTimerSerials(race);
  const { from, until } = raceEmitWindow(race);
  try {
    for (const row of incidents) {
      if (
        !row || !serials.includes(row.UnitId) || !Number.isSafeInteger(row.Id) || row.Id < 0 ||
        !Number.isSafeInteger(row.IncidentNumber) ||
        (row.PostCode != null && !Number.isSafeInteger(row.PostCode)) ||
        typeof row.MessageType !== "string" || !row.MessageType ||
        typeof row.OriginalMessage !== "string" || row.OriginalMessage.length > 8192
      ) {
        throw Error("Invalid incident or station not assigned to race");
      }
      const rawSerial = row.OriginalMessage.match(/(?:^|\t)Y(\d+)(?:\t|\r|$)/)?.[1];
      if (rawSerial && Number(rawSerial) !== row.UnitId) {
        throw Error("Raw station does not match incident station");
      }
      const day = emitPlainDateTime(row.ServerTimeStamp).toPlainDate().toString();
      if (day < from || day > until) throw Error("Incident outside race dates");
    }
    const checkpoints = body.checkpoints ?? [];
    if (checkpoints.length > serials.length) throw Error("Too many checkpoints");
    const seenCheckpointSerials = new Set<number>();
    for (const cp of checkpoints) {
      if (!cp || !serials.includes(cp.serial)) throw Error("Invalid checkpoint station");
      if (seenCheckpointSerials.has(cp.serial)) throw Error("Duplicate checkpoint station");
      seenCheckpointSerials.add(cp.serial);
      assertEmitCursor(cp.nextRequest, cp.serial, from, until);
    }
    return { incidents, checkpoints, from, until };
  } catch (error) {
    throw new HTTPException(400, { message: String(error) });
  }
}

async function persistValidatedBatch(
  storage: StorageBackend,
  race: Race,
  incidents: EmitIncident[],
  checkpoints: PollCheckpoint[],
  from: string,
  until: string,
  r2?: R2BucketLike,
  notifier?: RaceLiveNotifier,
  r2Private?: R2BucketLike,
) {
  const result = incidents.length > 0
    ? await ingestRaceTimingBatch(storage, race, incidents, {
      r2,
      r2Private,
      notifier,
    })
    : { inserted: 0, signalsInserted: 0 };
  const scope = raceEmitPollScope(race.id, from, until);
  const nowIso = new Date().toISOString();
  for (const cp of checkpoints) {
    const existing = await storage.getPollCheckpoint(cp.serial, scope);
    if (existing && compareEmitCursorUrls(existing.nextRequest, cp.nextRequest) > 0) {
      // Never regress a newer server checkpoint from an out-of-order client.
      continue;
    }
    const nextCp: PollCheckpoint = {
      serial: cp.serial,
      nextRequest: cp.nextRequest,
      updatedAt: nowIso,
      ...(typeof cp.nextSet === "string" ? { nextSet: cp.nextSet } : {}),
      ...(typeof cp.lastIncidentId === "number" && Number.isSafeInteger(cp.lastIncidentId)
        ? { lastIncidentId: cp.lastIncidentId }
        : {}),
      ...(typeof cp.lastIncidentNumber === "number" && Number.isSafeInteger(cp.lastIncidentNumber)
        ? { lastIncidentNumber: cp.lastIncidentNumber }
        : {}),
      ...(typeof cp.latestServerTimeStamp === "string"
        ? { latestServerTimeStamp: cp.latestServerTimeStamp }
        : {}),
    };
    await storage.savePollCheckpoint(nextCp, scope);
  }
  return {
    ok: true as const,
    raceId: race.id,
    received: incidents.length,
    inserted: result.inserted,
    signalsInserted: result.signalsInserted,
  };
}

const checkPollSecretHeader = (
  c: Context,
  pollSecret?: string,
): "valid" | "invalid" | "absent" => {
  const authHeader = c.req.header("authorization") ?? "";
  const bearer = authHeader.toLowerCase().startsWith("bearer ")
    ? authHeader.slice(7).trim()
    : "";
  const headerSecret = c.req.header("x-poll-secret")?.trim() ?? "";
  const provided = bearer || headerSecret;
  if (!provided) return "absent";
  const configured = pollSecret?.trim();
  if (!configured) return "invalid";
  return timingSafeEqualStr(provided, configured) ? "valid" : "invalid";
};

async function authorizeRaceEmitAccess(
  c: Context,
  storage: StorageBackend,
  authConfig: AuthConfig,
  raceId: string,
  isMutation: boolean,
): Promise<{ ok: true; race: Race } | { ok: false; response: Response }> {
  const secretState = checkPollSecretHeader(c, authConfig.pollSecret);
  if (secretState === "invalid") {
    return { ok: false, response: c.json({ ok: false, error: "Unauthorized" }, 401) };
  }
  if (secretState === "valid") {
    const race = await storage.getRace(raceId);
    if (!race) return { ok: false, response: c.json({ ok: false, error: "Race not found" }, 404) };
    return { ok: true, race };
  }
  if (isMutation) {
    assertSameOriginMutation(c, { requireJson: false });
  }
  const user = await readSessionUser(c, authConfig, storage);
  if (!user) {
    return { ok: false, response: c.json({ ok: false, error: "Authentication required" }, 401) };
  }
  const race = await storage.getRace(raceId);
  if (!race) {
    return { ok: false, response: c.json({ ok: false, error: "Race not found" }, 404) };
  }
  if (!(await canOperateRace(user, race, storage))) {
    return {
      ok: false,
      response: c.json({ ok: false, error: "You do not have operator access to this race" }, 403),
    };
  }
  return { ok: true, race };
}

/**
 * GET /api/race/:id/emit-checkpoints (also mounted at /api/races/:id/emit-checkpoints)
 * Returns configured Emit serials, race date window, and safe continuation cursors
 * so a browser operator or relay can fetch Emit directly without Worker fan-out.
 */
export const createRaceEmitCheckpointsHandler = (
  storage: StorageBackend,
  authConfig: AuthConfig = {},
) => {
  return async (c: Context) => {
    c.header("Cache-Control", "no-store");
    const raceId = c.req.param("id");
    if (!isValidRaceId(raceId)) {
      return c.json({ ok: false, error: "Invalid race ID" }, 400);
    }
    const auth = await authorizeRaceEmitAccess(c, storage, authConfig, raceId, false);
    if (!auth.ok) return auth.response;
    const plan = await buildRaceCheckpoints(storage, auth.race);
    return c.json({ ok: true, ...plan });
  };
};

/**
 * POST /api/race/:id/emit-batches (also mounted at /api/races/:id/emit-batches)
 * Accepts a compact batch of verbatim Emit `lines: string[]` or `incidents: EmitIncident[]`
 * plus optional `checkpoints: PollCheckpoint[]`, persists signals, recomputes results,
 * and publishes public R2 snapshots under a per-race lease.
 */
export const createRaceEmitBatchesHandler = (
  storage: StorageBackend,
  authConfig: AuthConfig = {},
  r2?: R2BucketLike,
  withRaceLock: RaceTimingLock = (_raceId, work) => work(),
  notifier?: RaceLiveNotifier,
  r2Private?: R2BucketLike,
) => {
  return async (c: Context) => {
    const raceId = c.req.param("id");
    if (!isValidRaceId(raceId)) {
      return c.json({ ok: false, error: "Invalid race ID" }, 400);
    }
    const auth = await authorizeRaceEmitAccess(c, storage, authConfig, raceId, true);
    if (!auth.ok) return auth.response;
    const body = await readBatch(c.req.raw, { allowPlainText: true });
    if (!body || typeof body !== "object") {
      throw new HTTPException(400, { message: "Invalid Emit batch" });
    }
    if (body.raceId !== undefined && body.raceId !== raceId) {
      throw new HTTPException(400, { message: "Batch raceId does not match URL" });
    }
    const { incidents, checkpoints, from, until } = validateAndNormalizeBatch(auth.race, body);
    return withRaceLock(auth.race.id, async () => {
      const ack = await persistValidatedBatch(
        storage,
        auth.race,
        incidents,
        checkpoints,
        from,
        until,
        r2,
        notifier,
        r2Private,
      );
      return c.json(ack);
    });
  };
};

export type EmitAdminAuthCheck = (
  request: Request,
) => { ok: true } | { ok: false; status: 401 | 503; message: string };

export function createEmitIngestApi(
  storage: StorageBackend,
  db: D1DatabaseLike,
  r2?: R2BucketLike,
  authCheck?: EmitAdminAuthCheck,
  notifier?: RaceLiveNotifier,
  r2Private?: R2BucketLike,
): Hono {
  const app = new Hono();
  const withRaceLock = createRaceTimingLock(db);
  if (authCheck) {
    app.use("*", async (c, next) => {
      const auth = authCheck(c.req.raw);
      if (!auth.ok) return c.json({ ok: false, error: auth.message }, auth.status);
      return next();
    });
  }
  app.onError((error, c) => {
    if (error instanceof HTTPException && error.status === 409) return error.getResponse();
    if (error instanceof HTTPException) return c.json({ ok: false, error: error.message }, error.status);
    console.error(JSON.stringify({ event: "emit_ingest_failed", error: String(error) }));
    return c.json({ ok: false, error: "Emit ingestion failed; retry the same batch" }, 500);
  });
  app.get("/", async (c) => {
    c.header("Cache-Control", "no-store");
    const id = c.req.query("raceId");
    if (id && !isValidRaceId(id)) throw new HTTPException(400, { message: "Invalid race ID" });
    const one = id ? await storage.getRace(id) : null;
    if (id && !one) throw new HTTPException(404, { message: `Race ${id} not found` });
    const races = one ? [one] : await findTodaysActiveRaces(storage);
    const plan: EmitRelayPlan = { ok: true, races: [] };
    for (const race of races) {
      plan.races.push(await buildRaceCheckpoints(storage, race));
    }
    return c.json(plan);
  });
  app.post("/", async (c) => {
    const body = await readBatch(c.req.raw);
    if (!body || typeof body !== "object" || !isValidRaceId(body.raceId ?? "")) {
      throw new HTTPException(400, { message: "Invalid Emit batch (1–500 incidents required)" });
    }
    const race = await storage.getRace(body.raceId!);
    if (!race) throw new HTTPException(404, { message: "Race not found" });
    const { incidents, checkpoints, from, until } = validateAndNormalizeBatch(race, body);
    return withRaceLock(race.id, async () => {
      const ack = await persistValidatedBatch(
        storage,
        race,
        incidents,
        checkpoints,
        from,
        until,
        r2,
        notifier,
        r2Private,
      );
      return c.json(ack);
    });
  });
  return app;
}
