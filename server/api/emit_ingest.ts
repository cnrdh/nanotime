import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { isValidRaceId } from "./auth.ts";
import type { D1DatabaseLike } from "../storage/d1.ts";
import type { StorageBackend, PollCheckpoint } from "../storage/types.ts";
import type { R2BucketLike } from "../storage/r2_snapshots.ts";
import { emitTimerSerials } from "../timing/engine.ts";
import { findTodaysActiveRaces, ingestRaceTimingBatch } from "../ingest/emit/sync_race.ts";
import { assertEmitCursor, EMIT_BATCH_BYTES, EMIT_BATCH_LIMIT, raceEmitWindow, type EmitRelayBatch, type EmitRelayPlan } from "../ingest/emit/relay_protocol.ts";
import { emitPlainDateTime, raceEmitPollScope } from "../ingest/emit/time_cursor.ts";
import { createRaceTimingLock } from "./race_timing_lock.ts";

// Stop reading before buffering an oversized/chunked body; content-length is only a hint.
async function readBatch(request: Request): Promise<EmitRelayBatch> {
  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) throw new HTTPException(415, {message: "Expected application/json"});
  const reader = request.body?.getReader();
  if (!reader) throw new HTTPException(400, {message: "Missing batch"});
  const decoder = new TextDecoder();
  let bytes = 0, text = "";
  try {
    while (true) {
      const {value, done} = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > EMIT_BATCH_BYTES) { await reader.cancel(); throw new HTTPException(413, {message: "Emit batch exceeds 1 MiB"}); }
      text += decoder.decode(value, {stream: true});
    }
    text += decoder.decode();
  } finally { reader.releaseLock(); }
  try { return JSON.parse(text); }
  catch { throw new HTTPException(400, {message: "Invalid JSON"}); }
}

export function createEmitIngestApi(storage: StorageBackend, db: D1DatabaseLike, r2?: R2BucketLike): Hono {
  const app = new Hono();
  const withRaceLock = createRaceTimingLock(db);
  app.onError((error, c) => {
    if (error instanceof HTTPException && error.status === 409) return error.getResponse();
    if (error instanceof HTTPException) return c.json({ok: false, error: error.message}, error.status);
    console.error(JSON.stringify({event: "emit_ingest_failed", error: String(error)}));
    return c.json({ok: false, error: `Emit ingestion failed: ${error.message.slice(0, 400)}; retry the same batch`}, 500);
  });
  app.get("/", async c => {
    c.header("Cache-Control", "no-store");
    const id = c.req.query("raceId");
    if (id && !isValidRaceId(id)) throw new HTTPException(400, {message: "Invalid race ID"});
    const one = id ? await storage.getRace(id) : null;
    if (id && !one) throw new HTTPException(404, {message: `Race ${id} not found`});
    const races = one ? [one] : await findTodaysActiveRaces(storage);
    const plan: EmitRelayPlan = {ok: true, races: []};
    for (const race of races) {
      const {from, until} = raceEmitWindow(race), serials = emitTimerSerials(race);
      const scope = raceEmitPollScope(race.id, from, until);
      const checkpoints: PollCheckpoint[] = [];
      for (const serial of serials) {
        const cp = await storage.getPollCheckpoint(serial, scope);
        // Incomplete server processing needs replay before its cursor is safe to reuse.
        if (cp && !cp.resultsPending && !cp.publicationPending) {
          try { assertEmitCursor(cp.nextRequest, serial, from); checkpoints.push(cp); }
          catch { /* Start at the race date if the old checkpoint is incompatible. */ }
        }
      }
      plan.races.push({raceId: race.id, name: race.name, from, until, serials, checkpoints});
    }
    return c.json(plan);
  });
  app.post("/", async c => {
    const batch = await readBatch(c.req.raw);
    if (!batch || !isValidRaceId(batch.raceId) || !Array.isArray(batch.incidents) ||
        batch.incidents.length === 0 || batch.incidents.length > EMIT_BATCH_LIMIT ||
        (batch.checkpoints !== undefined && !Array.isArray(batch.checkpoints))) throw new HTTPException(400, {message: "Invalid Emit batch (1–500 incidents required)"});
    const race = await storage.getRace(batch.raceId);
    if (!race) throw new HTTPException(404, {message: "Race not found"});
    const serials = emitTimerSerials(race), {from, until} = raceEmitWindow(race);
    try {
      for (const row of batch.incidents) {
        if (!row || !serials.includes(row.UnitId) || !Number.isSafeInteger(row.Id) || row.Id < 0 ||
            !Number.isSafeInteger(row.IncidentNumber) || (row.PostCode != null && !Number.isSafeInteger(row.PostCode)) ||
            typeof row.MessageType !== "string" || !row.MessageType ||
            typeof row.OriginalMessage !== "string" || row.OriginalMessage.length > 8192) throw Error("Invalid incident or station not assigned to race");
        const rawSerial = row.OriginalMessage.match(/(?:^|\t)Y(\d+)(?:\t|$)/)?.[1];
        if (rawSerial && Number(rawSerial) !== row.UnitId) throw Error("Raw station does not match incident station");
        const day = emitPlainDateTime(row.ServerTimeStamp).toPlainDate().toString();
        if (day < from || day > until) throw Error("Incident outside race dates");
      }
      if ((batch.checkpoints?.length ?? 0) > serials.length) throw Error("Too many checkpoints");
      for (const cp of batch.checkpoints ?? []) {
        if (!cp || !serials.includes(cp.serial)) throw Error("Invalid checkpoint station");
        assertEmitCursor(cp.nextRequest, cp.serial, from);
      }
    } catch (error) { throw new HTTPException(400, {message: String(error)}); }

    return withRaceLock(race.id, async () => {
      const result = await ingestRaceTimingBatch(storage, race, batch.incidents, {r2});
      const scope = raceEmitPollScope(race.id, from, until);
      for (const cp of batch.checkpoints ?? []) {
        await storage.savePollCheckpoint({serial: cp.serial, nextRequest: cp.nextRequest, updatedAt: new Date().toISOString()}, scope);
      }
      return c.json({ok: true, raceId: race.id, received: batch.incidents.length, inserted: result.inserted, signalsInserted: result.signalsInserted});
    });
  });
  return app;
}
