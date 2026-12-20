import { Hono } from "hono";
import type { Context } from "hono";
import { cors } from "hono/cors";
import type { R2BucketLike } from "../storage/r2_snapshots.ts";
import type { StorageBackend } from "../storage/types.ts";
import { LiveEventBus } from "../timing/live_bus.ts";
import { type AuthConfig, createAuthRoutes } from "./auth.ts";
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

export const createNanotimeApi = (
  storage: StorageBackend,
  bus: LiveEventBus = new LiveEventBus(),
  authConfig: AuthConfig = {},
  r2?: R2BucketLike,
  raceTimingLock?: RaceTimingLock,
) => {
  return new Hono()
    .use("/*", cors())
    .route("/auth", createAuthRoutes(authConfig, storage))
    .get("/", nanotimeRootHandler)
    .get("/org/list", createOrgListHandler(storage, authConfig))
    .get("/org/:id", createOrgGetHandler(storage))
    .get("/race/list", createRacelistHandler(storage, authConfig))
    .post("/race", createRaceCreateHandler(storage, authConfig, r2))
    .get("/race/:id/chunks", createSignalChunksHandler(storage, authConfig))
    .get("/race/:id/signal/:name", createSignalChunkNdjsonHandler(storage, authConfig))
    .get("/race/:id/raw/emit/:name", createRawEmitChunkTextHandler(storage, authConfig))
    .post("/race/:id/sync", createRaceSyncHandler(storage, authConfig, r2, undefined, raceTimingLock))
    .post("/race/:id/signal", createAppendSignalEventHandler(storage, authConfig, r2))
    .post("/race/:id/athletes", createAddRaceAthletesHandler(storage, authConfig, r2))
    .patch(
      "/race/:id/athletes/:athleteId",
      createPatchRaceAthleteHandler(storage, authConfig, r2),
    )
    .delete(
      "/race/:id/athletes/:athleteId",
      createDeleteRaceAthleteHandler(storage, authConfig, r2),
    )
    .get("/race/:id", createRaceGetHandler(storage, authConfig))
    .patch("/race/:id", createRaceSetupHandler(storage, authConfig, r2))
    .get("/emits/:raceid/:serial", createRaceEmitsHandler(storage, authConfig))
    .get("/athletes/:raceid", createRaceAthletesHandler(storage, authConfig))
    .get("/times/:raceid/:athleteid?", createTimesHandler(storage, authConfig))
    .get("/live/:id/sim", createLiveSimHandler(storage, authConfig))
    .get("/live/:id/snapshot", createLiveSnapshotHandler(storage, authConfig))
    .get("/live/:id", createLiveWatchHandler(storage, bus, authConfig));
};
