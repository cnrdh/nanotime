import type { PollCheckpoint, StorageBackend } from "../../storage/types.ts";
import { incidentsUrl } from "./incidents_api.ts";
import { compactEmitMinDate, emitPlainDateTime, normalizeEmitTimeUrl, overlapEmitTimeUrl } from "./time_cursor.ts";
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

export interface FetchEmitTransportOptions {
  /** Per-attempt timeout in milliseconds (0 disables). */
  timeoutMs?: number;
  /** Number of retries on transient network errors or HTTP 429/502/503/504 (default: 0). */
  maxRetries?: number;
  /** Base retry delay in milliseconds, doubled per attempt (default: 500). */
  retryDelayMs?: number;
  /** Extra headers to send (Node-only; avoid forbidden headers in browsers). */
  headers?: Record<string, string>;
  sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

const formatSingleError = (err: unknown): string => {
  if (!(err instanceof Error)) return String(err);
  const code = (err as Error & { code?: unknown }).code;
  const codeStr = typeof code === "string" && code.trim() ? code.trim() : "";
  const msg = err.message?.trim() ?? "";
  if (err instanceof AggregateError && Array.isArray(err.errors) && err.errors.length > 0) {
    const parts = err.errors.slice(0, 2).map((sub) => formatSingleError(sub)).filter(Boolean);
    const agg = parts.join("; ");
    return msg ? `${msg}: ${agg}` : agg || err.name;
  }
  if (codeStr && msg && !msg.includes(codeStr)) return `${codeStr}: ${msg}`;
  return msg || codeStr || err.name;
};

/**
 * Formats an error including any nested `cause` chain (e.g., Node undici's
 * `TypeError: fetch failed` + `UND_ERR_SOCKET: other side closed`).
 * Returns `error.message` verbatim when no `cause` is present.
 */
export const formatEmitError = (error: unknown): string => {
  if (!(error instanceof Error)) return String(error);
  const base = error.message || error.name;
  const details: string[] = [];
  const seen = new Set<unknown>([error]);
  let cursor = (error as Error & { cause?: unknown }).cause;
  let depth = 0;
  while (cursor !== undefined && cursor !== null && depth < 4 && !seen.has(cursor)) {
    seen.add(cursor);
    const detail = formatSingleError(cursor);
    if (detail && !base.includes(detail) && !details.includes(detail)) {
      details.push(detail);
    }
    cursor = cursor instanceof Error
      ? (cursor as Error & { cause?: unknown }).cause
      : undefined;
    depth++;
  }
  return details.length > 0 ? `${base} (${details.join(" <- ")})` : base;
};

const isRetryableEmitError = (error: unknown): boolean => {
  if (error instanceof EmitHttpError) {
    switch (error.status) {
      case 429:
      case 502:
      case 503:
      case 504:
        return true;
      default:
        return false;
    }
  }
  return true;
};

const combineAttemptSignal = (
  signal: AbortSignal | undefined,
  timeoutMs: number,
): AbortSignal | undefined => {
  if (timeoutMs <= 0 || typeof AbortSignal.timeout !== "function") {
    return signal;
  }
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeoutSignal;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([signal, timeoutSignal]);
  }
  return signal;
};

export class FetchEmitTransport implements EmitTransport {
  #fetchFn: typeof fetch;
  #timeoutMs: number;
  #maxRetries: number;
  #retryDelayMs: number;
  #headers?: Record<string, string>;
  #sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(
    fetchFn: typeof fetch = (input, init) => globalThis.fetch(input, init),
    options: FetchEmitTransportOptions = {},
  ) {
    this.#fetchFn = fetchFn;
    this.#timeoutMs = Math.max(0, options.timeoutMs ?? 0);
    this.#maxRetries = Math.max(0, Math.floor(options.maxRetries ?? 0));
    this.#retryDelayMs = Math.max(0, options.retryDelayMs ?? 500);
    this.#headers = options.headers;
    this.#sleepFn = options.sleepFn ?? sleep;
  }

  async fetchPage(
    url: string,
    signal?: AbortSignal,
  ): Promise<EmitIncidentApiV1> {
    for (let attempt = 0; ; attempt++) {
      try {
        const init: RequestInit = {
          signal: combineAttemptSignal(signal, this.#timeoutMs),
        };
        if (this.#headers) {
          init.headers = this.#headers;
        }
        const res = await this.#fetchFn(url, init);
        if (!res.ok) {
          await res.body?.cancel?.().catch(() => {});
          throw new EmitHttpError(res.status, res.statusText, url);
        }
        return (await res.json()) as EmitIncidentApiV1;
      } catch (error) {
        if (signal?.aborted) throw error;
        if (attempt >= this.#maxRetries || !isRetryableEmitError(error)) {
          throw error;
        }
        const delayMs = this.#retryDelayMs * (2 ** attempt);
        await this.#sleepFn(delayMs, signal);
        if (signal?.aborted) throw error;
      }
    }
  }
}

/**
 * Node CLI transport with per-attempt timeout, bounded transient retries, and
 * `Connection: close` to prevent Node undici from reusing stale keep-alive
 * sockets dropped by Emit's IIS servers. Never use in browsers.
 */
export const createNodeEmitTransport = (
  options: FetchEmitTransportOptions & { fetchFn?: typeof fetch } = {},
): FetchEmitTransport => {
  const { fetchFn, headers, ...rest } = options;
  return new FetchEmitTransport(fetchFn, {
    timeoutMs: 30_000,
    maxRetries: 3,
    retryDelayMs: 500,
    headers: { connection: "close", ...headers },
    ...rest,
  });
};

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
  storage: Pick<StorageBackend, "saveIncident" | "saveIncidents" | "getPollCheckpoint" | "savePollCheckpoint">;
  transport?: EmitTransport;
  initialUrl?: string;
  from?: string;
  minDate?: string;
  /** Inclusive upper calendar date bound (`YYYY-MM-DD`). Incidents strictly after this date are skipped and not saved. */
  maxDate?: string;
  resumeFromCheckpoint?: boolean;
  /** Isolate the race and its active date range from other users of this station. */
  checkpointScope?: string;
  /** Keep Emit NextRequest across empty polls and restarts; retain bounded gap recovery. */
  continuationOnly?: boolean;
  /** Explicit recovery mode: reread this overlap after catch-up. Not for normal live polling. */
  timeOverlapMs?: number;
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
  /** Emit API TagPassMessage page size threshold for detecting cross-date TOP-N truncation (default: 2500). */
  tagPassMessagePageSize?: number;
  /** Maximum gap-recovery requests per main page when recovering skipped TagPassMessages (default: 50). */
  maxTagPassGapPages?: number;
  signal?: AbortSignal;
  sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onIncidents?: (events: PollEmitIncidentEvent[]) => void | Promise<void>;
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
    | "max_duration"
    | "error";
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

export interface IncidentIdGap {
  minId: number;
  maxId: number;
}

export type PortIdGap = IncidentIdGap;

const DEFAULT_PORT_MESSAGE_PAGE_SIZE = 100;
const DEFAULT_MAX_PORT_GAP_PAGES = 200;
const DEFAULT_TAG_PASS_MESSAGE_PAGE_SIZE = 2500;
const DEFAULT_MAX_TAG_PASS_GAP_PAGES = 200;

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

export const buildEmitTagPassGapUrl = (
  pageUrl: string,
  cursor: { idMmin: number; idMmax: number; idPmin: number; idRmin: number },
): string => {
  const u = new URL(pageUrl);
  const f = btoa(
    `idMmin=${cursor.idMmin}&idMmax=${cursor.idMmax}&idPmin=${cursor.idPmin}&idRmin=${cursor.idRmin}`,
  );
  u.searchParams.set("f", f);
  return u.href;
};

/**
 * Emit's /v1/incidents/{serial}?MinDate=... API orders its TOP-N query by
 * IncidentNumber (M) across all dates >= MinDate (TOP 100 for PortMessage,
 * TOP 2500 for TagPassMessage), then sets NextSet's idPmin/idMmin = MAX(Id) + 1.
 * When a timer has incidents on multiple race days, this silently skips all
 * higher-M incidents on earlier days.
 *
 * When a page hits the per-type page cap (`pageSize`) and spans >= 2 calendar
 * dates, every adjacent date boundary `[lastDayMaxId + 1, nextDayMinId - 1]`
 * is an ID gap that can be drained via `idPmin..idPmax` or `idMmin..idMmax`.
 */
const extractDayKey = (ts: string | undefined | null): string | null => {
  if (typeof ts !== "string") return null;
  const trimmed = ts.trim();
  const iso = trimmed.match(/^(\d{4}-\d{2}-\d{2})/);
  if (iso) return iso[1];
  const compact = trimmed.match(/^(\d{4})(\d{2})(\d{2})/);
  if (compact) return `${compact[1]}-${compact[2]}-${compact[3]}`;
  return null;
};

const extractMinDayFromOptions = (options: PollEmitOptions): string | null => {
  const raw = options.from ?? options.minDate;
  if (!raw) return null;
  const trimmed = raw.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const minDate = new URL(trimmed).searchParams.get("MinDate");
      return extractDayKey(minDate);
    } catch {
      return null;
    }
  }
  return extractDayKey(trimmed);
};

const isIncidentBeforeMinDate = (
  incident: EmitIncident,
  minDate: string | null,
): boolean => {
  if (!minDate) return false;
  const day = extractDayKey(incident.ServerTimeStamp);
  return day !== null && day < minDate;
};

const isIncidentAfterMaxDate = (
  incident: EmitIncident,
  maxDate: string | null,
): boolean => {
  if (!maxDate) return false;
  const day = extractDayKey(incident.ServerTimeStamp);
  return day !== null && day > maxDate;
};

interface GapQueueItem extends IncidentIdGap {
  /** Monotonic run context from the immediately preceding tail page. */
  prevRun?: { day: string; lastM: number };
}

const findMessageTypeIdGaps = (
  incidents: readonly EmitIncident[],
  messageType: "PortMessage" | "TagPassMessage",
  pageSize: number,
  maxDate?: string,
  floorId?: number,
  prevRun?: { day: string; lastM: number },
): IncidentIdGap[] => {
  const maxDay = extractDayKey(maxDate);
  const rows = incidents.filter(
    (x) =>
      x.MessageType === messageType &&
      typeof x.Id === "number" &&
      Number.isSafeInteger(x.Id) &&
      typeof x.ServerTimeStamp === "string" &&
      x.ServerTimeStamp.length >= 10,
  );
  if (rows.length < pageSize) return [];

  const sorted = [...rows].sort((a, b) => a.Id - b.Id);
  const runs: { day: string; minId: number; maxId: number; firstM: number; lastM: number }[] = [];
  for (const x of sorted) {
    const day = x.ServerTimeStamp.slice(0, 10);
    const m = typeof x.IncidentNumber === "number" && Number.isSafeInteger(x.IncidentNumber)
      ? x.IncidentNumber
      : 0;
    const prev = runs[runs.length - 1];
    const sameDayReset = prev !== undefined &&
      prev.day === day &&
      prev.lastM > 0 &&
      m > 0 &&
      m <= prev.lastM &&
      x.Id > prev.maxId;
    if (!prev || prev.day !== day || sameDayReset) {
      runs.push({ day, minId: x.Id, maxId: x.Id, firstM: m, lastM: m });
    } else {
      if (x.Id > prev.maxId) prev.maxId = x.Id;
      if (m > prev.lastM) prev.lastM = m;
    }
  }
  if (runs.length === 0) return [];

  // On a sequential tail continuation within the same calendar day where M
  // continues strictly monotonically (firstM > prevRun.lastM) with no reset,
  // Emit's ORDER BY IncidentNumber ASC guarantees [floorId, runs[0].minId - 1]
  // contains only global IDs belonging to other Emit units — skip probing it.
  const monotonicTailContinuation =
    prevRun !== undefined &&
    runs.length === 1 &&
    runs[0].day === prevRun.day &&
    prevRun.lastM > 0 &&
    runs[0].firstM > prevRun.lastM;

  const gaps: IncidentIdGap[] = [];
  if (!monotonicTailContinuation && floorId !== undefined && floorId < runs[0].minId) {
    gaps.push({ minId: floorId, maxId: runs[0].minId - 1 });
  }
  for (let i = 0; i < runs.length - 1; i++) {
    if (maxDay && runs[i].day > maxDay) continue;
    const minId = runs[i].maxId + 1;
    const maxId = runs[i + 1].minId - 1;
    if (minId <= maxId) {
      gaps.push({ minId, maxId });
    }
  }
  return gaps;
};

export const findPortMessageIdGaps = (
  incidents: readonly EmitIncident[],
  pageSize = DEFAULT_PORT_MESSAGE_PAGE_SIZE,
  maxDate?: string,
  floorId?: number,
): PortIdGap[] =>
  findMessageTypeIdGaps(incidents, "PortMessage", pageSize, maxDate, floorId);

export const findTagPassMessageIdGaps = (
  incidents: readonly EmitIncident[],
  pageSize = DEFAULT_TAG_PASS_MESSAGE_PAGE_SIZE,
  maxDate?: string,
  floorId?: number,
): IncidentIdGap[] =>
  findMessageTypeIdGaps(
    incidents,
    "TagPassMessage",
    pageSize,
    maxDate,
    floorId,
  );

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
    tagPassMessagePageSize = DEFAULT_TAG_PASS_MESSAGE_PAGE_SIZE,
    maxTagPassGapPages = DEFAULT_MAX_TAG_PASS_GAP_PAGES,
    signal,
    sleepFn = sleep,
    onIncident,
    onIncidents,
    onPage,
    onError,
  } = options;

  const initialWaitMs = Math.max(0, options.initialWaitMs ?? 500);
  const maxWaitMs = Math.max(initialWaitMs, options.maxWaitMs ?? 500);
  const backoffFactor =
    options.backoffFactor !== undefined && options.backoffFactor > 1
      ? options.backoffFactor
      : 1.5;

  const minDay = extractMinDayFromOptions(options);
  const maxDay = extractDayKey(maxDate);
  const shouldSaveCheckpoint = saveCheckpoint ?? (maxDay === null);
  const shouldResume = resumeFromCheckpoint ??
    (options.initialUrl === undefined && options.from === undefined);

  let currentUrl = resolveFallbackUrl(options);
  let lastSavedCheckpointUrl: string | undefined;
  let lastIncidentId: number | undefined;
  let lastIncidentNumber: number | undefined;
  let latestServerTimeStamp: string | undefined;
  const timePolling = options.timeOverlapMs !== undefined;
  if (timePolling && options.continuationOnly) throw new Error("Choose NextRequest polling or explicit overlap recovery, not both");
  const strictCursor = timePolling || Boolean(options.continuationOnly);
  // Format only the initial request. A persisted continuation belongs to Emit.
  if (options.continuationOnly) currentUrl = normalizeEmitTimeUrl(currentUrl);
  if (timePolling && (!Number.isSafeInteger(options.timeOverlapMs) || options.timeOverlapMs! < 1000)) {
    throw new Error("timeOverlapMs must be an integer of at least 1000 ms");
  }
  const observeTime = (incident: EmitIncident) => {
    if (!strictCursor) return;
    const stamp = compactEmitMinDate(incident.ServerTimeStamp);
    if (!latestServerTimeStamp || stamp > latestServerTimeStamp) latestServerTimeStamp = stamp;
  };

  if (shouldResume) {
    const checkpoint = await storage.getPollCheckpoint(serial, options.checkpointScope);
    if (checkpoint?.nextRequest) {
      currentUrl = checkpoint.nextRequest;
      lastSavedCheckpointUrl = checkpoint.nextRequest;
      lastIncidentId = checkpoint.lastIncidentId;
      lastIncidentNumber = checkpoint.lastIncidentNumber;
      latestServerTimeStamp = checkpoint.latestServerTimeStamp;
    }
  }

  if (timePolling) currentUrl = normalizeEmitTimeUrl(currentUrl);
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

  const visited = new Set<string>();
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
    let activeUrl = pageUrl;
    let urlChanged = false;
    let hadError = false;
    let pastMaxDate = false;

    try {
      const data = await transport.fetchPage(pageUrl, signal);
      if (signal?.aborted) {
        stoppedReason = "aborted";
        break;
      }

      if (!data || !Array.isArray(data.Incidents)) throw new Error("Invalid Emit page: missing Incidents array");
      if (strictCursor && (typeof data.NextRequest !== "string" || !data.NextRequest.trim())) {
        throw new Error("Invalid Emit page: missing NextRequest; cursor not advanced");
      }
      const incidents = data.Incidents;
      const validate = (rows: EmitIncident[]) => {
        for (const incident of rows) {
          if (!Number.isSafeInteger(incident.Id) || (strictCursor && incident.UnitId !== serial) || typeof incident.OriginalMessage !== "string") {
            throw new Error("Invalid Emit incident; cursor not advanced");
          }
          if (strictCursor) emitPlainDateTime(incident.ServerTimeStamp);
        }
      };
      validate(incidents);
      let insertedOnPage = 0;
      let inWindowOnPage = 0;
      let afterMaxDateOnPage = 0;
      const persistRows = async (rows: EmitIncident[], unitStatus: EmitUnitStatus | undefined, trackLast: boolean) => {
        const saved = storage.saveIncidents ? await storage.saveIncidents(rows) : [];
        const events: PollEmitIncidentEvent[] = [];
        for (let i = 0; i < rows.length; i++) {
          const incident = rows[i];
          const { inserted } = saved[i] ?? await storage.saveIncident(incident);
          incidentsSeen += 1;
          if (inserted) { incidentsInserted += 1; insertedOnPage += 1; }
          if (trackLast) { lastIncidentId = incident.Id; lastIncidentNumber = incident.IncidentNumber; }
          const event = { incident, inserted, unitStatus };
          if (onIncidents) events.push(event);
          else await onIncident?.(event);
          observeTime(incident);
        }
        if (events.length) await onIncidents?.(events);
      };
      const inWindow = incidents.filter(
        (incident) =>
          !isIncidentBeforeMinDate(incident, minDay) &&
          !isIncidentAfterMaxDate(incident, maxDay),
      );
      inWindowOnPage = inWindow.length;
      afterMaxDateOnPage = incidents.filter((incident) => isIncidentAfterMaxDate(incident, maxDay)).length;
      await persistRows(inWindow, data?.UnitStatus, true);

      const rawNext = normalizeNextRequest(data?.NextRequest, pageUrl);
      const normalizedNext = rawNext && timePolling ? normalizeEmitTimeUrl(rawNext) : rawNext;
      urlChanged = Boolean(normalizedNext && normalizedNext !== pageUrl);

      if (strictCursor && !urlChanged && (
        incidents.filter(x => x.MessageType === "TagPassMessage").length >= tagPassMessagePageSize ||
        incidents.filter(x => x.MessageType === "PortMessage").length >= portMessagePageSize
      )) throw new Error("Emit returned a full page without advancing its cursor; refusing to skip history");

      if (urlChanged && visited.has(normalizedNext)) throw new Error("Emit pagination cycle; cursor not advanced");

      // Check saturated pages for skipped ID ranges before acknowledging the
      // continuation. This protects gate/photocell history as well as tag reads.
      const nextCursor = parseEmitCursorF(data?.NextSet) ??
        parseEmitCursorF(new URL(normalizedNext || pageUrl).searchParams.get("f"));
      if (nextCursor) {
        const pageCursor = parseEmitCursorF(
          new URL(pageUrl).searchParams.get("f"),
        );

        const drainGaps = async (
          messageType: "PortMessage" | "TagPassMessage",
          pageSize: number,
          maxGapPages: number,
          initialFloorId: number,
          buildGapUrl: (range: IncidentIdGap) => string,
        ): Promise<void> => {
          if (maxGapPages <= 0) return;
          const initialGaps = findMessageTypeIdGaps(
            incidents,
            messageType,
            pageSize,
            maxDay ?? undefined,
            initialFloorId,
          );
          if (initialGaps.length === 0) return;

          const gapQueue: GapQueueItem[] = [];
          const seenRanges = new Set<string>();
          const enqueueGap = (
            next: GapQueueItem,
            parent?: IncidentIdGap,
            front = false,
          ): void => {
            if (next.minId > next.maxId) return;
            if (
              parent !== undefined &&
              next.maxId - next.minId >= parent.maxId - parent.minId
            ) {
              return;
            }
            const key = `${next.minId}:${next.maxId}`;
            if (seenRanges.has(key)) return;
            seenRanges.add(key);
            if (front) gapQueue.unshift(next);
            else gapQueue.push(next);
          };

          for (const g of initialGaps) {
            enqueueGap(g);
          }

          let gapPagesUsed = 0;
          while (
            gapQueue.length > 0 &&
            gapPagesUsed < maxGapPages &&
            !signal?.aborted
          ) {
            const range = gapQueue.shift()!;
            if (range.minId > range.maxId) continue;
            gapPagesUsed += 1;
            const gapUrl = buildGapUrl(range);
            activeUrl = gapUrl;
            const gapData = await transport.fetchPage(gapUrl, signal);
            activeUrl = pageUrl;
            if (signal?.aborted) break;

            if (!Array.isArray(gapData?.Incidents)) throw new Error("Invalid Emit gap page: missing Incidents array");
            const gapIncidents = gapData.Incidents;
            validate(gapIncidents);
            const gapRows = gapIncidents.filter(
              (x) => x.MessageType === messageType,
            );
            if (gapRows.length === 0) continue;

            const inWindow = gapRows.filter(
              (incident) =>
                !isIncidentBeforeMinDate(incident, minDay) &&
                !isIncidentAfterMaxDate(incident, maxDay),
            );
            const gapInWindow = inWindow.length;
            await persistRows(inWindow, gapData?.UnitStatus ?? data?.UnitStatus, false);

            if (gapRows.length >= pageSize) {
              const subGaps = findMessageTypeIdGaps(
                gapRows,
                messageType,
                pageSize,
                maxDay ?? undefined,
                range.minId,
                range.prevRun,
              );
              if (gapInWindow > 0) {
                for (let i = subGaps.length - 1; i >= 0; i--) {
                  enqueueGap(subGaps[i], range, true);
                }
                let maxRow = gapRows[0];
                for (let i = 1; i < gapRows.length; i++) {
                  if (gapRows[i].Id > maxRow.Id) maxRow = gapRows[i];
                }
                if (
                  !isIncidentAfterMaxDate(maxRow, maxDay) &&
                  maxRow.Id >= range.minId &&
                  maxRow.Id < range.maxId
                ) {
                  const maxRowDay = extractDayKey(maxRow.ServerTimeStamp);
                  const maxRowM = typeof maxRow.IncidentNumber === "number" &&
                      Number.isSafeInteger(maxRow.IncidentNumber)
                    ? maxRow.IncidentNumber
                    : 0;
                  enqueueGap(
                    {
                      minId: maxRow.Id + 1,
                      maxId: range.maxId,
                      ...(maxRowDay && maxRowM > 0
                        ? { prevRun: { day: maxRowDay, lastM: maxRowM } }
                        : {}),
                    },
                    range,
                    false,
                  );
                }
              } else if (maxDay) {
                if (subGaps.length > 0) {
                  for (let i = subGaps.length - 1; i >= 0; i--) {
                    enqueueGap(subGaps[i], range, true);
                  }
                } else {
                  let minGapId = gapRows[0].Id;
                  for (let i = 1; i < gapRows.length; i++) {
                    if (gapRows[i].Id < minGapId) minGapId = gapRows[i].Id;
                  }
                  if (minGapId > range.minId) {
                    enqueueGap(
                      { minId: range.minId, maxId: minGapId - 1 },
                      range,
                      true,
                    );
                  }
                }
              }
            }
          }
          if (signal?.aborted) throw new Error("Emit gap recovery aborted; cursor not advanced");
          if (gapQueue.length) throw new Error("Emit gap recovery limit reached; cursor not advanced");
        };

        await drainGaps(
          "PortMessage",
          portMessagePageSize,
          maxPortGapPages,
          pageCursor?.idPmin ?? 0,
          (range) =>
            buildEmitPortGapUrl(pageUrl, {
              idMmin: nextCursor.idMmin,
              idPmin: range.minId,
              idPmax: range.maxId,
              idRmin: nextCursor.idRmin,
            }),
        );

        await drainGaps(
          "TagPassMessage",
          tagPassMessagePageSize,
          maxTagPassGapPages,
          pageCursor?.idMmin ?? 0,
          (range) =>
            buildEmitTagPassGapUrl(pageUrl, {
              idMmin: range.minId,
              idMmax: range.maxId,
              idPmin: nextCursor.idPmin,
              idRmin: nextCursor.idRmin,
            }),
        );
      }

      if (maxDay && inWindowOnPage === 0 && afterMaxDateOnPage > 0) {
        pastMaxDate = true;
      }

      const nextRequest = !urlChanged && timePolling
        ? overlapEmitTimeUrl(pageUrl, latestServerTimeStamp, options.timeOverlapMs!)
        : normalizedNext || pageUrl;
      // Finish derived processing before acknowledging the page in durable storage.
      await onPage?.({ url: pageUrl, nextUrl: nextRequest, urlChanged,
        incidentCount: incidents.length, insertedCount: insertedOnPage, unitStatus: data?.UnitStatus });
      if (signal?.aborted) throw new Error("Emit polling aborted before checkpoint");
      const checkpointIdleUnchanged = !urlChanged && incidents.length === 0 && lastSavedCheckpointUrl === nextRequest;
      if ((urlChanged || strictCursor) && shouldSaveCheckpoint && !checkpointIdleUnchanged) {
        const checkpoint: PollCheckpoint = {
          serial, nextRequest, updatedAt: Temporal.Now.instant().toString(),
          ...(data?.NextSet !== undefined ? { nextSet: data.NextSet } : {}),
          ...(lastIncidentId !== undefined ? { lastIncidentId } : {}),
          ...(lastIncidentNumber !== undefined ? { lastIncidentNumber } : {}),
          ...(latestServerTimeStamp ? { latestServerTimeStamp } : {}),
        };
        await storage.savePollCheckpoint(checkpoint, options.checkpointScope);
        lastSavedCheckpointUrl = nextRequest;
      }
      currentUrl = nextRequest;
      if (urlChanged) visited.add(pageUrl);
      else visited.clear();
      currentInterval = urlChanged ? initialWaitMs : computeBackoffMs(currentInterval, backoffFactor, maxWaitMs);
      consecutiveErrors = 0;
      successfulPages += 1;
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

      // Keep synchronous CLI line breaks adjacent to the error, even with concurrent stations.
      const notification = onError?.(error, {
        url: activeUrl,
        consecutiveErrors,
        waitMs: currentInterval,
      });
      if (notification) await notification;

      console.warn(
        JSON.stringify({
          event: "emit_poll_error",
          serial,
          url: activeUrl,
          consecutiveErrors,
          waitMs: currentInterval,
          error: formatEmitError(error),
        }),
      );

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

    if (once && (hadError || !urlChanged || (pastMaxDate && !strictCursor))) {
      stoppedReason = hadError ? "error" : "once_complete";
      break;
    }
    if (maxPages !== undefined && maxPages > 0 && polls >= maxPages) {
      stoppedReason = hadError ? "error" : "max_pages";
      break;
    }
    if (once) continue;

    if (strictCursor && urlChanged && !hadError) continue;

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
