import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { streamText } from "hono/streaming";
import type { StorageBackend } from "../storage/types.ts";
import { raceCalendarDates } from "../timing/engine.ts";
import { assertCanViewRace, type AuthConfig } from "./auth.ts";

export const createRaceEmitsHandler = (
  storage: StorageBackend,
  authConfig: AuthConfig = {},
) => {
  return async (c: Context) => {
    const race = await assertCanViewRace(
      c,
      await storage.getRace(c.req.param("raceid")),
      authConfig,
      storage,
    );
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
