import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { streamSSE } from "hono/streaming";
import { stringify } from "../helpers/json.ts";
import type { StorageBackend } from "../storage/types.ts";
import { listLivePassEventsFromStorage } from "../timing/engine.ts";

export const createLiveSimHandler = (storage: StorageBackend) => {
  return async (c: Context) => {
    const lastEventId = c.req.header("last-event-id");
    const id = c.req.param("id");
    const _sleep = c.req.query("sleep");
    const sleepMs = _sleep !== undefined ? Math.max(0, Number(_sleep)) : 250;

    const race = await storage.getRace(id);
    if (!race) {
      throw new HTTPException(404, { message: "Race not found" });
    }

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

    return streamSSE(c, async (stream) => {
      for (let i = startIndex; i < events.length; i++) {
        if (stream.aborted) break;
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
