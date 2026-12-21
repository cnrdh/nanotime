import type { Context } from "hono";
import { streamText } from "hono/streaming";
import { stringify } from "../helpers/json.ts";
import {
  type R2BucketLike,
  serveR2Snapshot,
} from "../storage/r2_snapshots.ts";
import type { StorageBackend } from "../storage/types.ts";
import {
  assertCanViewRace,
  type AuthConfig,
  isRacePublic,
} from "./auth.ts";

export const createRaceAthletesHandler = (
  storage: StorageBackend,
  authConfig: AuthConfig = {},
  r2Private?: R2BucketLike,
) => {
  return async (c: Context) => {
    const raceId = c.req.param("raceid");
    const race = await assertCanViewRace(
      c,
      await storage.getRace(raceId),
      authConfig,
      storage,
    );
    if (!isRacePublic(race) && r2Private) {
      const hit = await serveR2Snapshot(c, r2Private, raceId, "startlist", {
        private: true,
      });
      if (hit) return hit;
    }
    return streamText(c, async (stream) => {
      const starters = await storage.listRaceAthletes(raceId);
      for (const starter of starters) {
        await stream.writeln(stringify(starter));
      }
    });
  };
};
