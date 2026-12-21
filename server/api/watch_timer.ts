import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { streamSSE } from "hono/streaming";
import { stringify } from "../helpers/json.ts";
import {
  type R2BucketLike,
  serveR2Snapshot,
} from "../storage/r2_snapshots.ts";
import type { StorageBackend } from "../storage/types.ts";
import {
  listDebugEventsFromStorage,
  listLivePassEventsFromStorage,
} from "../timing/engine.ts";
import type { LiveEventBus, LivePassEvent } from "../timing/live_bus.ts";
import {
  assertCanViewRace,
  type AuthConfig,
  canOperateRace,
  isRacePublic,
  isValidRaceId,
  readSessionUser,
} from "./auth.ts";

const MAX_WATCH_DURATION_MS = 55_000;

export const createLiveSnapshotHandler = (
  storage: StorageBackend,
  authConfig: AuthConfig = {},
  r2Private?: R2BucketLike,
) => {
  return async (c: Context) => {
    const id = c.req.param("id");
    if (!isValidRaceId(id)) {
      throw new HTTPException(400, { message: "Invalid race ID" });
    }
    const race = await assertCanViewRace(
      c,
      await storage.getRace(id),
      authConfig,
      storage,
    );
    const debugParam = c.req.query("debug");
    const operatorParam = c.req.query("operator");
    const isDebug = debugParam === "1" || debugParam === "true";
    const isOperatorQuery = operatorParam === "1" || operatorParam === "true";
    const racePublic = isRacePublic(race);
    let isOperator = false;
    if (isDebug || isOperatorQuery || (!racePublic && race.competition === "ideal")) {
      const user = await readSessionUser(c, authConfig, storage);
      isOperator = await canOperateRace(user, race, storage);
      if ((isDebug || isOperatorQuery) && !isOperator) {
        throw new HTTPException(user ? 403 : 401, {
          message: user
            ? "Operator role required"
            : "Authentication required",
        });
      }
    }
    if (
      !racePublic &&
      !isDebug &&
      r2Private &&
      (race.competition !== "ideal" || isOperator)
    ) {
      const hit = await serveR2Snapshot(c, r2Private, id, "live", {
        private: true,
      });
      if (hit) return hit;
    }
    const isPrivateResponse = isDebug || isOperatorQuery || !racePublic;
    const cacheControl = isPrivateResponse
      ? "private, no-store"
      : "public, max-age=1, stale-while-revalidate=5";
    const events = await listLivePassEventsFromStorage(race, storage, {
      includeUnpaired: isDebug || (!racePublic && isOperator),
    });
    const lastId = events.length > 0 ? events[events.length - 1].eventId : "0";
    const etag = `"live-${events.length}-${lastId}"`;
    if (c.req.header("if-none-match") === etag) {
      return new Response(null, {
        status: 304,
        headers: {
          etag,
          "cache-control": cacheControl,
          ...(isPrivateResponse ? { vary: "Cookie" } : {}),
        },
      });
    }
    const body = events.length > 0
      ? events.map((ev) => stringify({ ...ev.payload, eventId: ev.eventId }))
        .join("\n") + "\n"
      : "";
    return new Response(body, {
      status: 200,
      headers: {
        "content-type": "application/x-ndjson; charset=utf-8",
        "cache-control": cacheControl,
        ...(isPrivateResponse ? { vary: "Cookie" } : {}),
        etag,
      },
    });
  };
};

export const createLiveWatchHandler = (
  storage: StorageBackend,
  bus?: LiveEventBus,
  authConfig: AuthConfig = {},
) => {
  return async (c: Context) => {
    const id = c.req.param("id");
    if (!isValidRaceId(id)) {
      throw new HTTPException(400, { message: "Invalid race ID" });
    }
    const lastEventId = c.req.header("last-event-id");
    const debugParam = c.req.query("debug");
    const isDebug = debugParam === "1" || debugParam === "true";

    const race = await assertCanViewRace(
      c,
      await storage.getRace(id),
      authConfig,
      storage,
    );

    if (isDebug) {
      const user = await readSessionUser(c, authConfig, storage);
      if (!user || !(await canOperateRace(user, race, storage))) {
        throw new HTTPException(user ? 403 : 401, {
          message: user ? "Operator role required for debug stream" : "Authentication required",
        });
      }
    }

    const loadEvents = () =>
      isDebug
        ? listDebugEventsFromStorage(race, storage)
        : listLivePassEventsFromStorage(race, storage);

    return streamSSE(c, async (stream) => {
      const abortController = new AbortController();
      let closed = false;
      let replayDone = false;
      let watchDirty = false;
      const sentEventIds = new Set<string>();
      const bufferedBusEvents: LivePassEvent[] = [];
      let pumpChain = Promise.resolve();

      let resolveDone!: () => void;
      const donePromise = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
      const maxDurationTimer = setTimeout(() => shutdown(), MAX_WATCH_DURATION_MS);

      const writeEventIfUnseen = async (ev: LivePassEvent) => {
        if (closed || stream.aborted || abortController.signal.aborted) return;
        if (sentEventIds.has(ev.eventId)) return;
        sentEventIds.add(ev.eventId);
        await stream.writeSSE({
          data: stringify(ev.payload),
          id: ev.eventId,
        });
      };

      const scanStorageForUnseen = async () => {
        if (closed || stream.aborted || abortController.signal.aborted) return;
        const events = await loadEvents();
        for (const ev of events) {
          if (closed || stream.aborted || abortController.signal.aborted) {
            break;
          }
          await writeEventIfUnseen(ev);
        }
      };

      const enqueueTask = (fn: () => Promise<void>) => {
        pumpChain = pumpChain.then(fn).catch((err) => {
          if (!closed && !stream.aborted && !abortController.signal.aborted) {
            console.warn("Live SSE pump error:", err);
          }
        });
      };

      const unsubscribe = bus?.subscribe(race.id, (ev) => {
        if (closed || stream.aborted || abortController.signal.aborted) return;
        if (!isDebug && race.competition === "ideal") {
          if (!replayDone) {
            watchDirty = true;
          } else {
            enqueueTask(scanStorageForUnseen);
          }
          return;
        }
        if (!replayDone) {
          bufferedBusEvents.push(ev);
          return;
        }
        enqueueTask(() => writeEventIfUnseen(ev));
      });

      const watchPromise = storage.watchRace(
        race.id,
        () => {
          if (closed || stream.aborted || abortController.signal.aborted) {
            return;
          }
          if (!replayDone) {
            watchDirty = true;
            return;
          }
          enqueueTask(scanStorageForUnseen);
        },
        abortController.signal,
      );

      const shutdown = () => {
        if (closed) return;
        closed = true;
        clearTimeout(maxDurationTimer);
        unsubscribe?.();
        abortController.abort();
        resolveDone();
      };

      stream.onAbort(shutdown);
      c.req.raw.signal?.addEventListener("abort", shutdown, { once: true });

      try {
        const tLoad = performance.now();
        const initialEvents = await loadEvents();
        console.debug(
          `[api/live] ${race.id}${isDebug ? " (debug)" : ""}: loaded ${initialEvents.length} events in ${(performance.now() - tLoad).toFixed(1)}ms`,
        );

        if (!closed && !stream.aborted && !abortController.signal.aborted) {
          let startIndex = 0;
          if (lastEventId) {
            const idx = initialEvents.findIndex((e) =>
              e.eventId === lastEventId
            );
            if (idx >= 0) {
              for (let i = 0; i <= idx; i++) {
                sentEventIds.add(initialEvents[i].eventId);
              }
              startIndex = idx + 1;
            }
          }

          for (let i = startIndex; i < initialEvents.length; i++) {
            if (closed || stream.aborted || abortController.signal.aborted) {
              break;
            }
            await writeEventIfUnseen(initialEvents[i]);
          }
        }

        replayDone = true;

        if (bufferedBusEvents.length > 0) {
          bufferedBusEvents.sort((a, b) =>
            a.ns < b.ns
              ? -1
              : a.ns > b.ns
              ? 1
              : a.eventId.localeCompare(b.eventId)
          );
          enqueueTask(async () => {
            for (const ev of bufferedBusEvents) {
              await writeEventIfUnseen(ev);
            }
            bufferedBusEvents.length = 0;
          });
        }

        if (watchDirty) {
          watchDirty = false;
          enqueueTask(scanStorageForUnseen);
        }

        if (!closed && !stream.aborted && !c.req.raw.signal?.aborted) {
          await donePromise;
        }
      } finally {
        shutdown();
        c.req.raw.signal?.removeEventListener("abort", shutdown);
        await pumpChain.catch(() => {});
        await watchPromise.catch(() => {});
      }
    });
  };
};
