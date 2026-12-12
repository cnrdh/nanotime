import { Hono } from "hono";
import type { Context } from "hono";
import { cors } from "hono/cors";
import type { StorageBackend } from "../storage/types.ts";
import { LiveEventBus } from "../timing/live_bus.ts";
import { type AuthConfig, createAuthRoutes } from "./auth.ts";
import { createOrgGetHandler, createRaceGetHandler } from "./kv_handlers.ts";
import { createLiveSimHandler } from "./live_sim_handler.ts";
import { createRaceAthletesHandler } from "./race_athletes_handler.ts";
import { createRaceEmitsHandler } from "./race_emits_handler.ts";
import { createTimesHandler } from "./race_times_handlers.ts";
import { createRacelistHandler } from "./racelist_handlers.ts";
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
) => {
  return new Hono()
    .use("/*", cors())
    .route("/auth", createAuthRoutes(authConfig))
    .get("/", nanotimeRootHandler)
    .get("/race/list", createRacelistHandler(storage))
    .get("/race/:id", createRaceGetHandler(storage))
    .get("/org/:id", createOrgGetHandler(storage))
    .get("/emits/:raceid/:serial", createRaceEmitsHandler(storage))
    .get("/athletes/:raceid", createRaceAthletesHandler(storage))
    .get("/times/:raceid/:athleteid?", createTimesHandler(storage))
    .get("/live/:id/sim", createLiveSimHandler(storage))
    .get("/live/:id/snapshot", createLiveSnapshotHandler(storage))
    .get("/live/:id", createLiveWatchHandler(storage, bus));
};
