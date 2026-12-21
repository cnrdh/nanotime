import { Hono } from "hono";
import type { Context } from "hono";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";
import type { R2BucketLike } from "../storage/r2_snapshots.ts";
import type { StorageBackend } from "../storage/types.ts";
import { LiveEventBus } from "../timing/live_bus.ts";
import { type AuthConfig, createAuthRoutes, isValidRaceId } from "./auth.ts";
import {
  createAddAthleteBindingHandler,
  createApproveBindingHandler,
  createBackfillGlobalAthletesHandler,
  createClaimCandidatesHandler,
  createDeleteBindingHandler,
  createDismissNotificationHandler,
  createGetGlobalAthleteHandler,
  createListGlobalAthletesHandler,
  createListMyClaimsHandler,
  createListNotificationsHandler,
  createMarkAllNotificationsReadHandler,
  createMarkNotificationReadHandler,
  createMergeGlobalAthletesHandler,
  createPatchBindingHandler,
  createPatchGlobalAthleteHandler,
  createRejectBindingHandler,
  createSplitAthleteLinkHandler,
  createSubmitClaimHandler,
} from "./athlete_identity_handlers.ts";
import {
  createRaceEmitBatchesHandler,
  createRaceEmitCheckpointsHandler,
} from "./emit_ingest.ts";
import { createOrgGetHandler, createRaceGetHandler } from "./kv_handlers.ts";
import { createLiveSimHandler } from "./live_sim_handler.ts";
import { createRaceAthletesHandler } from "./race_athletes_handler.ts";
import {
  createOrgListHandler,
  createRaceCreateHandler,
} from "./race_create_handler.ts";
import { createRaceEmitsHandler } from "./race_emits_handler.ts";
import { createRaceSetupHandler } from "./race_setup_handler.ts";
import { createRaceSyncHandler } from "./race_sync_handler.ts";
import type { RaceTimingLock } from "./race_timing_lock.ts";
import type { RaceLiveNotifier } from "../durable_objects/nanotime_race.ts";
import {
  createAddRaceAthletesHandler,
  createDeleteRaceAthleteHandler,
  createPatchRaceAthleteHandler,
} from "./race_startlist_handler.ts";
import { createTimesHandler } from "./race_times_handlers.ts";
import { createRacelistHandler } from "./racelist_handlers.ts";
import {
  createAppendSignalEventHandler,
  createRawEmitChunkTextHandler,
  createSignalChunkNdjsonHandler,
  createSignalChunksHandler,
} from "./signal_chunks_handler.ts";
import {
  createLiveSnapshotHandler,
  createLiveWatchHandler,
} from "./watch_timer.ts";

const nanotimeRootHandler = (c: Context) => {
  return c.json({
    nanotime: String(Temporal.Now.instant().epochNanoseconds),
  });
};

const withOptionalRaceLock = (
  lock: RaceTimingLock | undefined,
  handler: (c: Context) => Promise<Response>,
) =>
  lock
    ? (c: Context) => {
      const id = c.req.param("id");
      return id && isValidRaceId(id) ? lock(id, () => handler(c)) : handler(c);
    }
    : handler;

export const createNanotimeApi = (
  storage: StorageBackend,
  bus: LiveEventBus = new LiveEventBus(),
  authConfig: AuthConfig = {},
  r2?: R2BucketLike,
  raceTimingLock?: RaceTimingLock,
  notifier?: RaceLiveNotifier,
  r2Private?: R2BucketLike,
) => {
  const emitCheckpoints = createRaceEmitCheckpointsHandler(storage, authConfig);
  const emitBatches = createRaceEmitBatchesHandler(
    storage,
    authConfig,
    r2,
    raceTimingLock,
    notifier,
    r2Private,
  );
  const app = new Hono();
  app.onError((error, c) => {
    if (error instanceof HTTPException) {
      if (error.res) return error.getResponse();
      return c.json({ ok: false, error: error.message }, error.status);
    }
    console.error(JSON.stringify({ event: "api_error", path: c.req.path, error: String(error) }));
    return c.json({ ok: false, error: "Internal server error" }, 500);
  });
  return app
    .use("/*", cors())
    .route("/auth", createAuthRoutes(authConfig, storage, r2))
    .get("/", nanotimeRootHandler)
    .get("/org/list", createOrgListHandler(storage, authConfig))
    .get("/org/:id", createOrgGetHandler(storage))
    .get("/race/list", createRacelistHandler(storage, authConfig))
    .post("/race", createRaceCreateHandler(storage, authConfig, r2, r2Private))
    .get("/race/:id/emit-checkpoints", emitCheckpoints)
    .post("/race/:id/emit-batches", emitBatches)
    .get("/races/:id/emit-checkpoints", emitCheckpoints)
    .post("/races/:id/emit-batches", emitBatches)
    .get("/race/:id/chunks", createSignalChunksHandler(storage, authConfig, r2Private))
    .get("/race/:id/ws", (c) => c.json({ error: "WebSocket live stream unavailable" }, 501))
    .get("/race/:id/signal/:name", createSignalChunkNdjsonHandler(storage, authConfig, r2, r2Private))
    .get("/race/:id/raw/emit/:name", createRawEmitChunkTextHandler(storage, authConfig, r2, r2Private))
    .post("/race/:id/sync", createRaceSyncHandler(storage, authConfig, r2, undefined, raceTimingLock, notifier, r2Private))
    .post("/race/:id/signal", withOptionalRaceLock(raceTimingLock, createAppendSignalEventHandler(storage, authConfig, r2, notifier, r2Private)))
    .post("/race/:id/athletes", withOptionalRaceLock(raceTimingLock, createAddRaceAthletesHandler(storage, authConfig, r2, notifier, r2Private)))
    .patch(
      "/race/:id/athletes/:athleteId",
      withOptionalRaceLock(raceTimingLock, createPatchRaceAthleteHandler(storage, authConfig, r2, notifier, r2Private)),
    )
    .delete(
      "/race/:id/athletes/:athleteId",
      withOptionalRaceLock(raceTimingLock, createDeleteRaceAthleteHandler(storage, authConfig, r2, notifier, r2Private)),
    )
    .get("/race/:id", createRaceGetHandler(storage, authConfig, r2Private))
    .patch("/race/:id", withOptionalRaceLock(raceTimingLock, createRaceSetupHandler(storage, authConfig, r2, notifier, r2Private)))
    .get("/emits/:raceid/:serial", createRaceEmitsHandler(storage, authConfig))
    .get("/athletes/:raceid", createRaceAthletesHandler(storage, authConfig, r2Private))
    .get("/times/:raceid/:athleteid?", createTimesHandler(storage, authConfig, r2Private))
    .get("/live/:id/sim", createLiveSimHandler(storage, authConfig))
    .get("/live/:id/snapshot", createLiveSnapshotHandler(storage, authConfig, r2Private))
    .get("/live/:id", createLiveWatchHandler(storage, bus, authConfig))
    .get("/athlete-claims/candidates", createClaimCandidatesHandler(storage, authConfig))
    .get("/athlete-claims", createListMyClaimsHandler(storage, authConfig))
    .post("/athlete-claims", createSubmitClaimHandler(storage, authConfig))
    .get("/global-athletes", createListGlobalAthletesHandler(storage, authConfig))
    .post("/global-athletes/backfill", createBackfillGlobalAthletesHandler(storage, authConfig))
    .get("/global-athletes/:ulid", createGetGlobalAthleteHandler(storage, authConfig))
    .patch("/global-athletes/:ulid", createPatchGlobalAthleteHandler(storage, authConfig))
    .post("/global-athletes/:ulid/merge", createMergeGlobalAthletesHandler(storage, authConfig))
    .post("/global-athletes/:ulid/split", createSplitAthleteLinkHandler(storage, authConfig))
    .post("/global-athletes/:ulid/bindings", createAddAthleteBindingHandler(storage, authConfig))
    .post("/athlete-bindings/:id/approve", createApproveBindingHandler(storage, authConfig))
    .post("/athlete-bindings/:id/reject", createRejectBindingHandler(storage, authConfig))
    .patch("/athlete-bindings/:id", createPatchBindingHandler(storage, authConfig))
    .delete("/athlete-bindings/:id", createDeleteBindingHandler(storage, authConfig))
    .get("/notifications", createListNotificationsHandler(storage, authConfig))
    .post("/notifications/read-all", createMarkAllNotificationsReadHandler(storage, authConfig))
    .post("/notifications/:id/read", createMarkNotificationReadHandler(storage, authConfig))
    .post("/notifications/:id/dismiss", createDismissNotificationHandler(storage, authConfig));
};
