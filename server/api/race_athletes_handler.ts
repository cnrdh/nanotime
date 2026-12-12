import type { Context } from "hono";
import { streamText } from "hono/streaming";
import { stringify } from "../helpers/json.ts";
import type { StorageBackend } from "../storage/types.ts";

export const createRaceAthletesHandler = (storage: StorageBackend) => {
  return (c: Context) => {
    const raceId = c.req.param("raceid");
    return streamText(c, async (stream) => {
      const starters = await storage.listRaceAthletes(raceId);
      for (const starter of starters) {
        await stream.writeln(stringify(starter));
      }
    });
  };
};
