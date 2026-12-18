import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { streamText } from "hono/streaming";
import { parseEmitText } from "../ingest/emit/parse.ts";
import { timeSignalFromEmit } from "../ingest/emit/to_time_signal.ts";
import type { StorageBackend } from "../storage/types.ts";
import { raceCalendarDates } from "../timing/engine.ts";
import {
  buildSelectedIdealPassKeys,
  buildTagToAthleteIdsMap,
  getPairedIdealAthleteIds,
  getSelectedIdealEventIds,
  isEventVisibleToPublicIdeal,
  isRawEmitLineVisibleToPublicIdeal,
} from "../timing/ideal.ts";
import { reduceRaceStateFromStorage } from "../timing/reduce_race.ts";
import { emitLineToSignalEvent } from "../timing/signal_event.ts";
import {
  assertCanViewRace,
  type AuthConfig,
  canOperateRace,
  readSessionUser,
} from "./auth.ts";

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

    const user = await readSessionUser(c, authConfig, storage);
    const isOperator = await canOperateRace(user, race, storage);
    if (isOperator) {
      c.header("Cache-Control", "private, no-store");
      c.header("Vary", "Cookie");
    }

    let filterLine: ((rawLine: string, serverTimeStamp?: string) => boolean) | null =
      null;
    if (race.competition === "ideal" && !isOperator) {
      const reduced = await reduceRaceStateFromStorage(race, storage, {
        includeGates: true,
        includeFinishPhotocells: true,
        includeLiveEvents: false,
      });
      const timeZone = race.active.timeZone || "Europe/Oslo";
      const pairedIds = getPairedIdealAthleteIds(race, reduced);
      const tagToAthleteIds = buildTagToAthleteIdsMap(reduced.athletes);
      const selectedPassKeys = buildSelectedIdealPassKeys(race, reduced);
      const selectedEventIds = getSelectedIdealEventIds(race, reduced);

      filterLine = (rawLine: string, serverTimeStamp?: string) => {
        if (
          isRawEmitLineVisibleToPublicIdeal(
            rawLine,
            timeZone,
            pairedIds,
            tagToAthleteIds,
            selectedPassKeys,
          )
        ) {
          return true;
        }
        try {
          const parsed = parseEmitText(rawLine);
          const sig = timeSignalFromEmit(parsed, timeZone);
          if (!sig || !("tag" in sig)) return false;
          const ev = emitLineToSignalEvent(rawLine, timeZone, {
            serverTimeStamp,
            includeRawFallback: false,
          });
          if (!ev || ev.op !== "pass") return false;
          return isEventVisibleToPublicIdeal(
            ev,
            pairedIds,
            tagToAthleteIds,
            selectedEventIds,
          );
        } catch {
          return false;
        }
      };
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
          if (filterLine && !filterLine(inc.originalMessage, inc.serverTimeStamp)) {
            continue;
          }
          await stream.writeln(inc.originalMessage);
        }
      }
    });
  };
};
