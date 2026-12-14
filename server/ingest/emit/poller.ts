import type { PollCheckpoint, StorageBackend } from "../../storage/types.ts";
import { incidentsUrl } from "./incidents_api.ts";
import type {
  EmitIncident,
  EmitIncidentApiV1,
  EmitUnitStatus,
} from "./types.ts";

export interface EmitTransport {
  fetchPage(url: string, signal?: AbortSignal): Promise<EmitIncidentApiV1>;
}

export class EmitHttpError extends Error {
  readonly status: number;
  readonly statusText: string;
  readonly url: string;

  constructor(status: number, statusText: string, url: string) {
    super(`Emit HTTP ${status} ${statusText} for ${url}`);
    this.name = "EmitHttpError";
    this.status = status;
    this.statusText = statusText;
    this.url = url;
  }
}

export class FetchEmitTransport implements EmitTransport {
  #fetchFn: typeof fetch;

  constructor(
    fetchFn: typeof fetch = (input, init) => globalThis.fetch(input, init),
  ) {
    this.#fetchFn = fetchFn;
  }

  async fetchPage(
    url: string,
    signal?: AbortSignal,
  ): Promise<EmitIncidentApiV1> {
    const res = await this.#fetchFn(url, { signal });
    if (!res.ok) {
      throw new EmitHttpError(res.status, res.statusText, url);
    }
    return (await res.json()) as EmitIncidentApiV1;
  }
}

export interface PollEmitIncidentEvent {
  incident: EmitIncident;
  inserted: boolean;
  unitStatus?: EmitUnitStatus;
}

export interface PollEmitPageEvent {
  url: string;
  nextUrl: string;
  urlChanged: boolean;
  incidentCount: number;
  insertedCount: number;
  unitStatus?: EmitUnitStatus;
}

export interface PollEmitErrorContext {
  url: string;
  consecutiveErrors: number;
  waitMs: number;
}

export interface PollEmitOptions {
  serial: number;
  storage: StorageBackend;
  transport?: EmitTransport;
  initialUrl?: string;
  from?: string;
  minDate?: string;
  /** Inclusive upper calendar date bound (`YYYY-MM-DD`). Incidents strictly after this date are skipped and not saved. */
  maxDate?: string;
  resumeFromCheckpoint?: boolean;
  /** Whether to persist PollCheckpoint updates to storage. Defaults to `maxDate === undefined`. */
  saveCheckpoint?: boolean;
  initialWaitMs?: number;
  maxWaitMs?: number;
  backoffFactor?: number;
  maxDurationMs?: number;
  maxConsecutiveErrors?: number;
  once?: boolean;
  maxPages?: number;
  /** Emit API PortMessage page size threshold for detecting cross-date TOP-N truncation (default: 100). */
  portMessagePageSize?: number;
  /** Maximum gap-recovery requests per main page when recovering skipped PortMessages (default: 50). */
  maxPortGapPages?: number;
  signal?: AbortSignal;
  sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onIncident?: (event: PollEmitIncidentEvent) => void | Promise<void>;
  onPage?: (event: PollEmitPageEvent) => void | Promise<void>;
  onError?: (
    error: unknown,
    context: PollEmitErrorContext,
  ) => void | Promise<void>;
}

export interface PollEmitStats {
  serial: number;
  startUrl: string;
  currentUrl: string;
  polls: number;
  successfulPages: number;
  incidentsSeen: number;
  incidentsInserted: number;
  errors: number;
  consecutiveErrors: number;
  stoppedReason:
    | "aborted"
    | "once_complete"
    | "max_pages"
    | "max_duration";
}

export const sleep = (ms: number, signal?: AbortSignal): Promise<void> => {
  if (signal?.aborted || ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
};

export const normalizeNextRequest = (
  rawNext: string | undefined | null,
  currentUrl: string,
): string => {
  const trimmed = typeof rawNext === "string" ? rawNext.trim() : "";
  if (!trimmed) return "";
  return new URL(trimmed, currentUrl).href;
};

export interface EmitCursorF {
  idMmin: number;
  idPmin: number;
  idRmin: number;
}

export interface PortIdGap {
  minId: number;
  maxId: number;
}

const DEFAULT_PORT_MESSAGE_PAGE_SIZE = 100;
const DEFAULT_MAX_PORT_GAP_PAGES = 50;

export const parseEmitCursorF = (
  rawNextSet: string | undefined | null,
): EmitCursorF | null => {
  const trimmed = typeof rawNextSet === "string" ? rawNextSet.trim() : "";
  if (!trimmed) return null;
  let decoded: string;
  try {
    decoded = atob(trimmed);
  } catch {
    return null;
  }
  const params = new URLSearchParams(decoded);
  const mRaw = params.get("idMmin");
  const pRaw = params.get("idPmin");
  const rRaw = params.get("idRmin") ?? "0";
  if (mRaw === null || pRaw === null) return null;
  if (!/^\d+$/.test(mRaw) || !/^\d+$/.test(pRaw) || !/^\d+$/.test(rRaw)) {
    return null;
  }
  const idMmin = Number(mRaw);
  const idPmin = Number(pRaw);
  const idRmin = Number(rRaw);
  if (
    !Number.isSafeInteger(idMmin) ||
    !Number.isSafeInteger(idPmin) ||
    !Number.isSafeInteger(idRmin)
  ) {
    return null;
  }
  return { idMmin, idPmin, idRmin };
};

export const buildEmitPortGapUrl = (
  pageUrl: string,
  cursor: { idMmin: number; idPmin: number; idPmax: number; idRmin: number },
): string => {
  const u = new URL(pageUrl);
  const f = btoa(
    `idMmin=${cursor.idMmin}&idPmin=${cursor.idPmin}&idPmax=${cursor.idPmax}&idRmin=${cursor.idRmin}`,
  );
  u.searchParams.set("f", f);
  return u.href;
};

/**
 * Emit's /v1/incidents/{serial}?MinDate=... API orders its TOP-100 PortMessage
 * query by IncidentNumber (M) across all dates >= MinDate, then sets NextSet's
 * idPmin = MAX(Id) + 1. When a timer has PortMessages on multiple race days,
 * this silently skips all higher-M PortMessages on earlier days.
 *
 * When a page hits the PortMessage page cap (`pageSize`, default 100) and
 * spans >= 2 calendar dates, every adjacent date boundary `[lastDayMaxId + 1,
 * nextDayMinId - 1]` is an ID gap that can be drained via `idPmin..idPmax`.
 */
const extractDayKey = (ts: string | undefined | null): string | null => {
  if (typeof ts !== "string") return null;
  const m = ts.trim().match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : null;
};

const isIncidentAfterMaxDate = (
  incident: EmitIncident,
  maxDate: string | null,
): boolean => {
  if (!maxDate) return false;
  const day = extractDayKey(incident.ServerTimeStamp);
  return day !== null && day > maxDate;
};

export const findPortMessageIdGaps = (
  incidents: readonly EmitIncident[],
  pageSize = DEFAULT_PORT_MESSAGE_PAGE_SIZE,
  maxDate?: string,
): PortIdGap[] => {
  const maxDay = extractDayKey(maxDate);
  const bps = incidents.filter(
    (x) =>
      x.MessageType === "PortMessage" &&
      typeof x.Id === "number" &&
      Number.isSafeInteger(x.Id) &&
      typeof x.ServerTimeStamp === "string" &&
      x.ServerTimeStamp.length >= 10,
  );
  if (bps.length < pageSize) return [];

  const byDay = new Map<string, { day: string; minId: number; maxId: number }>();
  for (const x of bps) {
    const day = x.ServerTimeStamp.slice(0, 10);
    const cur = byDay.get(day);
    if (!cur) {
      byDay.set(day, { day, minId: x.Id, maxId: x.Id });
    } else {
      if (x.Id < cur.minId) cur.minId = x.Id;
      if (x.Id > cur.maxId) cur.maxId = x.Id;
    }
  }
  if (byDay.size < 2) return [];

  const days = [...byDay.values()].sort((a, b) => a.minId - b.minId);
  const gaps: PortIdGap[] = [];
  for (let i = 0; i < days.length - 1; i++) {
    if (maxDay && days[i].day > maxDay) continue;
    const minId = days[i].maxId + 1;
    const maxId = days[i + 1].minId - 1;
    if (minId <= maxId) {
      gaps.push({ minId, maxId });
    }
  }
  return gaps;
};

const computeBackoffMs = (
  currentInterval: number,
  backoffFactor: number,
  maxWaitMs: number,
): number => Math.min(Math.round(currentInterval * backoffFactor), maxWaitMs);

const resolveFallbackUrl = (options: PollEmitOptions): string => {
  if (options.initialUrl !== undefined) {
    return new URL(options.initialUrl).href;
  }
  if (options.from !== undefined) {
    const trimmed = options.from.trim();
    if (/^https?:\/\//i.test(trimmed)) {
      return new URL(trimmed).href;
    }
    return incidentsUrl(
      options.serial,
      trimmed ? new URLSearchParams({ MinDate: trimmed }) : undefined,
    ).href;
  }
  return incidentsUrl(
    options.serial,
    options.minDate
      ? new URLSearchParams({ MinDate: options.minDate })
      : undefined,
  ).href;
};

export const pollEmitIncidents = async (
  options: PollEmitOptions,
): Promise<PollEmitStats> => {
  const {
    serial,
    storage,
    transport = new FetchEmitTransport(),
    resumeFromCheckpoint,
    maxDate,
    saveCheckpoint,
    maxDurationMs,
    maxConsecutiveErrors,
    once = false,
    maxPages,
    portMessagePageSize = DEFAULT_PORT_MESSAGE_PAGE_SIZE,
    maxPortGapPages = DEFAULT_MAX_PORT_GAP_PAGES,
    signal,
    sleepFn = sleep,
    onIncident,
    onPage,
    onError,
  } = options;

  const initialWaitMs = Math.max(0, options.initialWaitMs ?? 500);
  const maxWaitMs = Math.max(initialWaitMs, options.maxWaitMs ?? 500);
  const backoffFactor =
    options.backoffFactor !== undefined && options.backoffFactor > 1
      ? options.backoffFactor
      : 1.5;

  const maxDay = extractDayKey(maxDate);
  const shouldSaveCheckpoint = saveCheckpoint ?? (maxDay === null);
  const shouldResume = resumeFromCheckpoint ??
    (options.initialUrl === undefined && options.from === undefined);

  let currentUrl = resolveFallbackUrl(options);
  let lastIncidentId: number | undefined;
  let lastIncidentNumber: number | undefined;

  if (shouldResume) {
    const checkpoint = await storage.getPollCheckpoint(serial);
    if (checkpoint?.nextRequest) {
      currentUrl = checkpoint.nextRequest;
      lastIncidentId = checkpoint.lastIncidentId;
      lastIncidentNumber = checkpoint.lastIncidentNumber;
    }
  }

  const startUrl = currentUrl;
  const startMs = Temporal.Now.instant().epochMilliseconds;

  let currentInterval = initialWaitMs;
  let polls = 0;
  let successfulPages = 0;
  let incidentsSeen = 0;
  let incidentsInserted = 0;
  let errors = 0;
  let consecutiveErrors = 0;
  let stoppedReason: PollEmitStats["stoppedReason"] = "aborted";

  while (true) {
    if (signal?.aborted) {
      stoppedReason = "aborted";
      break;
    }

    if (maxDurationMs !== undefined && maxDurationMs > 0) {
      const elapsedMs = Temporal.Now.instant().epochMilliseconds - startMs;
      if (elapsedMs >= maxDurationMs) {
        stoppedReason = "max_duration";
        break;
      }
    }

    if (maxPages !== undefined && maxPages > 0 && polls >= maxPages) {
      stoppedReason = "max_pages";
      break;
    }

    polls += 1;
    const pageUrl = currentUrl;
    let urlChanged = false;
    let hadError = false;
    let pastMaxDate = false;

    try {
      const data = await transport.fetchPage(pageUrl, signal);
      if (signal?.aborted) {
        stoppedReason = "aborted";
        break;
      }

      consecutiveErrors = 0;
      successfulPages += 1;

      const incidents = Array.isArray(data?.Incidents) ? data.Incidents : [];
      let insertedOnPage = 0;
      let inWindowOnPage = 0;
      let afterMaxDateOnPage = 0;
      for (const incident of incidents) {
        if (isIncidentAfterMaxDate(incident, maxDay)) {
          afterMaxDateOnPage += 1;
          continue;
        }
        inWindowOnPage += 1;
        const { inserted } = await storage.saveIncident(incident);
        incidentsSeen += 1;
        if (inserted) {
          incidentsInserted += 1;
          insertedOnPage += 1;
        }
        lastIncidentId = incident.Id;
        lastIncidentNumber = incident.IncidentNumber;
        await onIncident?.({
          incident,
          inserted,
          unitStatus: data?.UnitStatus,
        });
      }

      const normalizedNext = normalizeNextRequest(data?.NextRequest, pageUrl);
      urlChanged = Boolean(normalizedNext && normalizedNext !== pageUrl);

      // Recover PortMessages silently skipped by Emit's M-ordered TOP-100 multi-date bug
      const nextCursor = parseEmitCursorF(data?.NextSet);
      const initialGaps = nextCursor
        ? findPortMessageIdGaps(incidents, portMessagePageSize, maxDay ?? undefined)
        : [];
      if (nextCursor && initialGaps.length > 0 && maxPortGapPages > 0) {
        const gapQueue: PortIdGap[] = [...initialGaps];
        let gapPagesUsed = 0;
        while (
          gapQueue.length > 0 &&
          gapPagesUsed < maxPortGapPages &&
          !signal?.aborted
        ) {
          const range = gapQueue.shift()!;
          if (range.minId > range.maxId) continue;
          gapPagesUsed += 1;
          const gapUrl = buildEmitPortGapUrl(pageUrl, {
            idMmin: nextCursor.idMmin,
            idPmin: range.minId,
            idPmax: range.maxId,
            idRmin: nextCursor.idRmin,
          });
          const gapData = await transport.fetchPage(gapUrl, signal);
          if (signal?.aborted) break;

          const gapIncidents = Array.isArray(gapData?.Incidents)
            ? gapData.Incidents
            : [];
          const gapBps = gapIncidents.filter(
            (x) => x.MessageType === "PortMessage",
          );
          if (gapBps.length === 0) continue;

          let gapInWindow = 0;
          for (const incident of gapBps) {
            if (isIncidentAfterMaxDate(incident, maxDay)) continue;
            gapInWindow += 1;
            const { inserted } = await storage.saveIncident(incident);
            incidentsSeen += 1;
            if (inserted) {
              incidentsInserted += 1;
              insertedOnPage += 1;
            }
            await onIncident?.({
              incident,
              inserted,
              unitStatus: gapData?.UnitStatus ?? data?.UnitStatus,
            });
          }

          if (gapBps.length >= portMessagePageSize && gapInWindow > 0) {
            const subGaps = findPortMessageIdGaps(
              gapBps,
              portMessagePageSize,
              maxDay ?? undefined,
            );
            if (subGaps.length > 0) {
              gapQueue.unshift(...subGaps);
            }
            const maxGapId = Math.max(...gapBps.map((x) => x.Id));
            if (maxGapId >= range.minId && maxGapId < range.maxId) {
              gapQueue.push({ minId: maxGapId + 1, maxId: range.maxId });
            }
          }
        }
      }

      if (maxDay && inWindowOnPage === 0 && afterMaxDateOnPage > 0) {
        pastMaxDate = true;
      }

      if (urlChanged) {
        currentUrl = normalizedNext;
        if (shouldSaveCheckpoint) {
          const checkpoint: PollCheckpoint = {
            serial,
            nextRequest: currentUrl,
            updatedAt: Temporal.Now.instant().toString(),
          };
          if (data?.NextSet !== undefined) {
            checkpoint.nextSet = data.NextSet;
          }
          if (lastIncidentId !== undefined) {
            checkpoint.lastIncidentId = lastIncidentId;
          }
          if (lastIncidentNumber !== undefined) {
            checkpoint.lastIncidentNumber = lastIncidentNumber;
          }
          await storage.savePollCheckpoint(checkpoint);
        }
        currentInterval = initialWaitMs;
      } else {
        currentInterval = computeBackoffMs(
          currentInterval,
          backoffFactor,
          maxWaitMs,
        );
      }

      await onPage?.({
        url: pageUrl,
        nextUrl: normalizedNext,
        urlChanged,
        incidentCount: incidents.length,
        insertedCount: insertedOnPage,
        unitStatus: data?.UnitStatus,
      });
    } catch (error) {
      if (signal?.aborted) {
        stoppedReason = "aborted";
        break;
      }

      hadError = true;
      errors += 1;
      consecutiveErrors += 1;
      currentInterval = computeBackoffMs(
        currentInterval,
        backoffFactor,
        maxWaitMs,
      );

      console.warn(
        JSON.stringify({
          event: "emit_poll_error",
          serial,
          url: pageUrl,
          consecutiveErrors,
          waitMs: currentInterval,
          error: error instanceof Error ? error.message : String(error),
        }),
      );

      await onError?.(error, {
        url: pageUrl,
        consecutiveErrors,
        waitMs: currentInterval,
      });

      if (
        maxConsecutiveErrors !== undefined &&
        maxConsecutiveErrors > 0 &&
        consecutiveErrors >= maxConsecutiveErrors
      ) {
        throw error;
      }
    }

    if (signal?.aborted) {
      stoppedReason = "aborted";
      break;
    }

    if (maxPages !== undefined && maxPages > 0 && polls >= maxPages) {
      stoppedReason = "max_pages";
      break;
    }

    if (once) {
      if (hadError || !urlChanged || pastMaxDate) {
        stoppedReason = "once_complete";
        break;
      }
      continue;
    }

    if (maxDurationMs !== undefined && maxDurationMs > 0) {
      const remainingMs = maxDurationMs -
        (Temporal.Now.instant().epochMilliseconds - startMs);
      if (remainingMs <= 0) {
        stoppedReason = "max_duration";
        break;
      }
      await sleepFn(Math.min(currentInterval, remainingMs), signal);
    } else {
      await sleepFn(currentInterval, signal);
    }

    if (signal?.aborted) {
      stoppedReason = "aborted";
      break;
    }
  }

  return {
    serial,
    startUrl,
    currentUrl,
    polls,
    successfulPages,
    incidentsSeen,
    incidentsInserted,
    errors,
    consecutiveErrors,
    stoppedReason,
  };
};
