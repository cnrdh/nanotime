import { HTTPException } from "hono/http-exception";
import type { D1DatabaseLike } from "../storage/d1.ts";

export type RaceTimingLock = <T>(raceId: string, work: () => Promise<T>) => Promise<T>;

/** Shared by uploaded batches and operator-triggered sync on the Worker. */
export const createRaceTimingLock = (db: D1DatabaseLike): RaceTimingLock => async (raceId, work) => {
  const token = crypto.randomUUID(), now = Date.now();
  const lock = await db.prepare(`INSERT INTO emit_ingest_leases (race_id, token, expires_at) VALUES (?, ?, ?)
    ON CONFLICT(race_id) DO UPDATE SET token=excluded.token, expires_at=excluded.expires_at
    WHERE emit_ingest_leases.expires_at < ? RETURNING token`).bind(raceId, token, now + 300_000, now).first<{token: string}>();
  if (!lock) throw new HTTPException(409, {res: Response.json(
    {ok: false, error: "Timing for this race is still processing"},
    {status: 409, headers: {"Retry-After": "5"}},
  )});
  try { return await work(); }
  finally { await db.prepare("DELETE FROM emit_ingest_leases WHERE race_id = ? AND token = ?").bind(raceId, token).run(); }
};
