import type { Context } from "hono";
import type { EmitTransport } from "../ingest/emit/poller.ts";
import { pollRaceTimingOnce } from "../ingest/emit/sync_race.ts";
import type { R2BucketLike } from "../storage/r2_snapshots.ts";
import type { StorageBackend } from "../storage/types.ts";
import {
  assertSameOriginMutation,
  type AuthConfig,
  canOperateRace,
  isValidRaceId,
  readSessionUser,
  timingSafeEqualStr,
} from "./auth.ts";
import { invalidateDualChunkCache } from "./signal_chunks_handler.ts";
import type { RaceTimingLock } from "./race_timing_lock.ts";
import type { RaceLiveNotifier } from "../durable_objects/nanotime_race.ts";

const checkPollSecret = (c: Context, pollSecret?: string): "valid" | "invalid" | "absent" => {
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

/**
 * POST /api/race/:id/sync
 * Polls configured Emit stations for a single race, ingests incidents into
 * signals/start-gate matches, invalidates local caches, and updates R2 if
 * public. Authorized for org operators/admins of the race (same-origin cookie)
 * or callers supplying the configured `pollSecret`.
 */
export const createRaceSyncHandler = (
  storage: StorageBackend,
  authConfig: AuthConfig = {},
  r2?: R2BucketLike,
  transport?: EmitTransport,
  withRaceLock: RaceTimingLock = (_raceId, work) => work(),
  notifier?: RaceLiveNotifier,
  r2Private?: R2BucketLike,
) => {
  return async (c: Context) => {
    const raceId = c.req.param("id");
    if (!isValidRaceId(raceId)) {
      return c.json({ ok: false, error: "Invalid race ID" }, 400);
    }

    const secretState = checkPollSecret(c, authConfig.pollSecret);
    if (secretState === "invalid") {
      return c.json({ ok: false, error: "Unauthorized" }, 401);
    }

    let race;
    if (secretState === "absent") {
      assertSameOriginMutation(c, { requireJson: false });
      const user = await readSessionUser(c, authConfig, storage);
      if (!user) {
        return c.json({ ok: false, error: "Authentication required" }, 401);
      }
      race = await storage.getRace(raceId);
      if (!race) {
        return c.json({ ok: false, error: "Race not found" }, 404);
      }
      if (!(await canOperateRace(user, race, storage))) {
        return c.json(
          { ok: false, error: "You do not have operator access to this race" },
          403,
        );
      }
    } else {
      race = await storage.getRace(raceId);
      if (!race) {
        return c.json({ ok: false, error: "Race not found" }, 404);
      }
    }

    const forcePublishAll = c.req.query("full") === "1" ||
      c.req.query("full") === "true";
    const resolvedRace = race;
    const summary = await withRaceLock(resolvedRace.id, () =>
      pollRaceTimingOnce(storage, resolvedRace, {
        r2,
        r2Private,
        forcePublishAll,
        transport,
        maxPages: 1,
        notifier,
      }));
    invalidateDualChunkCache(storage, resolvedRace.id);
    return c.json({
      ok: true,
      polledAt: Temporal.Now.instant().toString(),
      summary,
      races: [summary],
    });
  };
};
