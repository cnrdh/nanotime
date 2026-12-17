import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { streamSSE } from "hono/streaming";
import { stringify } from "../helpers/json.ts";
import type { StorageBackend } from "../storage/types.ts";
import { listLivePassEventsFromStorage } from "../timing/engine.ts";
import {
  assertCanViewRace,
  type AuthConfig,
  isValidRaceId,
} from "./auth.ts";

const MIN_SIM_SLEEP_MS = 50;
const MAX_SIM_SLEEP_MS = 2000;
const MAX_SIM_DURATION_MS = 60_000;

export const createLiveSimHandler = (
  storage: StorageBackend,
  authConfig: AuthConfig = {},
) => {
  return async (c: Context) => {
    const lastEventId = c.req.header("last-event-id");
    const id = c.req.param("id");
    if (!isValidRaceId(id)) {
      throw new HTTPException(400, { message: "Invalid race ID" });
    }
    const rawSleep = c.req.query("sleep");
    const parsedSleep = rawSleep !== undefined ? Number(rawSleep) : 250;
    const sleepMs = Number.isFinite(parsedSleep)
      ? Math.min(MAX_SIM_SLEEP_MS, Math.max(MIN_SIM_SLEEP_MS, Math.floor(parsedSleep)))
      : 250;

    const race = await assertCanViewRace(
      c,
      await storage.getRace(id),
      authConfig,
      storage,
    );

    const tLoad = performance.now();
    const events = await listLivePassEventsFromStorage(race, storage);
    console.debug(
      `[api/live/sim] ${race.id}: loaded ${events.length} events in ${(performance.now() - tLoad).toFixed(1)}ms (sleep=${sleepMs}ms)`,
    );

    let startIndex = 0;
    if (lastEventId) {
      const idx = events.findIndex((e) => e.eventId === lastEventId);
      if (idx >= 0) startIndex = idx + 1;
    }

    const startedAt = Date.now();
    return streamSSE(c, async (stream) => {
      for (let i = startIndex; i < events.length; i++) {
        if (stream.aborted || Date.now() - startedAt >= MAX_SIM_DURATION_MS) {
          break;
        }
        const ev = events[i];
        await stream.writeSSE({
          data: stringify(ev.payload),
          id: ev.eventId,
        });
        if (sleepMs > 0 && i + 1 < events.length) {
          await stream.sleep(sleepMs);
        }
      }
      if (!stream.aborted) {
        await stream.writeSSE({
          event: "done",
          data: "complete",
        });
      }
    });
  };
};
