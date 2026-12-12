import { EmitHttpError, normalizeNextRequest, sleep } from "./poller.ts";
import type { EmitIncident, EmitIncidentApiV1 } from "./types.ts";

export interface PollParams {
  initialUrl: string;
  serial: number;
  code: number;
  maxDurationMs?: number;
  maxWaitMs?: number;
  initialWaitMs?: number;
  backoffFactor?: number;
  signal?: AbortSignal;
}

function getNextInterval(
  currentInterval: number,
  urlChanged: boolean,
  maxWaitMs: number,
  initialWaitMs: number,
  backoffFactor: number,
): number {
  if (urlChanged) {
    return initialWaitMs;
  }
  return Math.min(Math.round(currentInterval * backoffFactor), maxWaitMs);
}

/**
 * Polls the Emit incidents API, advancing NextRequest when normalized nextRequest !== currentUrl
 * and backing off on empty/unchanged cursors or transient errors.
 */
export async function* pollIncidentsFromEmitApi({
  initialUrl,
  serial: _serial = 0,
  code: _code = 248,
  maxDurationMs = 120 * 60 * 1000,
  initialWaitMs = 500,
  maxWaitMs = 30_000,
  backoffFactor = 1.15,
  signal,
}: PollParams): AsyncGenerator<EmitIncident> {
  const startTimeMs = Temporal.Now.instant().epochMilliseconds;
  let currentUrl = new URL(initialUrl).href;
  let currentInterval = Math.max(0, initialWaitMs);

  while (!signal?.aborted) {
    const elapsedTimeMs = Temporal.Now.instant().epochMilliseconds -
      startTimeMs;

    if (elapsedTimeMs >= maxDurationMs) {
      return;
    }

    let urlChanged = false;

    try {
      const response = await fetch(currentUrl, { signal });

      if (!response.ok) {
        throw new EmitHttpError(
          response.status,
          response.statusText,
          currentUrl,
        );
      }

      const data: EmitIncidentApiV1 = await response.json();

      const incidents = Array.isArray(data?.Incidents) ? data.Incidents : [];
      if (incidents.length > 0) {
        yield* incidents;
      }

      const nextRequest = normalizeNextRequest(data?.NextRequest, currentUrl);

      if (nextRequest && nextRequest !== currentUrl) {
        urlChanged = true;
        currentUrl = nextRequest;
      } else {
        urlChanged = false;
      }
    } catch (error) {
      if (signal?.aborted) {
        return;
      }
      if (error instanceof Error) {
        console.error(`Fetch failed for ${currentUrl}: ${error.message}`);
      } else {
        console.error(`Fetch failed for ${currentUrl}:`, error);
      }
      urlChanged = false;
    }

    if (signal?.aborted) {
      return;
    }

    currentInterval = getNextInterval(
      currentInterval,
      urlChanged,
      maxWaitMs,
      initialWaitMs,
      backoffFactor,
    );

    const remainingMs = maxDurationMs -
      (Temporal.Now.instant().epochMilliseconds - startTimeMs);
    if (remainingMs <= 0) {
      return;
    }

    await sleep(Math.min(currentInterval, remainingMs), signal);
  }
}
