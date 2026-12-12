import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { streamText } from "hono/streaming";
import type { StorageBackend } from "../storage/types.ts";
import { raceCalendarDates } from "../timing/engine.ts";

export const createRaceEmitsHandler = (storage: StorageBackend) => {
  return async (c: Context) => {
    const race = await storage.getRace(c.req.param("raceid"));
    if (!race) {
      throw new HTTPException(404, { message: "Race not found" });
    }
    const serial = Number(c.req.param("serial"));
    if (!Number.isFinite(serial)) {
      throw new HTTPException(400, { message: "Invalid serial" });
    }

    const dates = raceCalendarDates(race);
    return streamText(c, async (stream) => {
      for (const { year, month, day } of dates) {
        const incidents = await storage.listIncidentsOfDay({
          serial,
          year,
          month,
          day,
        });
        for (const inc of incidents) {
          await stream.writeln(inc.originalMessage);
        }
      }
    });
  };
};
