import type { Context } from "hono";
import { streamText } from "hono/streaming";
import { stringify } from "../helpers/json.ts";
import type { StorageBackend } from "../storage/types.ts";
import { assertCanViewRace, type AuthConfig } from "./auth.ts";

export const createRaceAthletesHandler = (
  storage: StorageBackend,
  authConfig: AuthConfig = {},
) => {
  return async (c: Context) => {
    const raceId = c.req.param("raceid");
    const race = await storage.getRace(raceId);
    if (race) {
      await assertCanViewRace(c, race, authConfig, storage);
    }
    return streamText(c, async (stream) => {
      const starters = await storage.listRaceAthletes(raceId);
      for (const starter of starters) {
        await stream.writeln(stringify(starter));
      }
    });
  };
};
