import {
  assertEmitCursor,
  EMIT_BATCH_BYTES,
  EMIT_BATCH_LIMIT,
} from "../../server/ingest/emit/relay_protocol.ts";
import {
  FetchEmitTransport,
  formatEmitError,
  pollEmitIncidents,
  type EmitTransport,
} from "../../server/ingest/emit/poller.ts";
import {
  compareEmitCursorUrls,
  raceEmitPollScope,
} from "../../server/ingest/emit/time_cursor.ts";
import type { EmitIncident } from "../../server/ingest/emit/types.ts";
import type { PollCheckpoint } from "../../server/storage/types.ts";

export interface BrowserEmitCheckpointPlan {
  ok: true;
  raceId: string;
  name?: string;
  from: string;
  until: string;
  serials: number[];
  checkpoints: PollCheckpoint[];
}

export interface BrowserEmitFetchSummary {
  raceId: string;
  serials: number[];
  pages: number;
  fetched: number;
  inserted: number;
  signalsInserted: number;
  errors: string[];
  complete: boolean;
  pendingSerials: number[];
  uploadedBatches: number;
  polledAt: string;
}

interface RaceBrowserPollCache {
  scope: string;
  planFetchedAt: number;
  plan: BrowserEmitCheckpointPlan;
  checkpoints: Map<number, PollCheckpoint>;
  ackedKeys: Set<string>;
}

const PLAN_TTL_MS = 60_000;
const cacheByRace = new Map<string, RaceBrowserPollCache>();

export const clearBrowserEmitFetchCache = (raceId?: string): void => {
  if (raceId) cacheByRace.delete(raceId);
  else cacheByRace.clear();
};

const incidentDedupKey = (row: EmitIncident): string =>
  `${row.UnitId}:${row.ServerTimeStamp.slice(0, 10)}:${row.MessageType || ""}:${row.Id}`;

const isTimingSignalIncident = (row: EmitIncident): boolean => {
  switch (row.MessageType) {
    case "TagPassMessage":
    case "PortMessage":
      return true;
    default:
      return false;
  }
};

const isKnownIncident = (
  row: EmitIncident,
  knownEventIds?: ReadonlySet<string>,
): boolean => {
  if (!knownEventIds || knownEventIds.size === 0) return false;
  if (knownEventIds.has(`emit:${row.UnitId}:${row.Id}`)) return true;
  if (row.MessageType === "PortMessage" && knownEventIds.has(`emit:${row.UnitId}:gate:${row.Id}`)) {
    return true;
  }
  return false;
};

const utf8ByteLength = (text: string): number => new TextEncoder().encode(text).byteLength;

export interface BrowserEmitFetchOptions {
  raceId: string;
  signal?: AbortSignal;
  maxPagesPerStation?: number;
  forceRefreshPlan?: boolean;
  /** Already-loaded canonical Emit event IDs (`emit:<serial>:<id>` / `emit:<serial>:gate:<id>`) to avoid re-uploading. */
  knownEventIds?: ReadonlySet<string>;
  /** Override fetch for unit tests. Defaults to globalThis.fetch. */
  apiFetch?: typeof fetch;
  /** Override Emit transport for unit tests. */
  emitTransport?: EmitTransport;
  now?: () => number;
}

const loadCheckpointPlan = async (
  raceId: string,
  apiFetch: typeof fetch,
  signal?: AbortSignal,
): Promise<BrowserEmitCheckpointPlan> => {
  const res = await apiFetch(
    `/api/race/${encodeURIComponent(raceId)}/emit-checkpoints`,
    {
      method: "GET",
      credentials: "same-origin",
      signal,
    },
  );
  const data = (await res.json().catch(() => ({}))) as Partial<BrowserEmitCheckpointPlan> & {
    error?: string;
    message?: string;
  };
  if (!res.ok || data.ok !== true || !Array.isArray(data.serials)) {
    throw new Error(data.error || data.message || `HTTP ${res.status} loading Emit checkpoints`);
  }
  return data as BrowserEmitCheckpointPlan;
};

/**
 * Fetch Emit timing directly from the operator's browser (`https://api.emit.se/v1`)
 * and POST compact raw lines to `/api/race/:id/emit-batches` ONLY when new lines arrive.
 * Sends ZERO POST requests to Nanotime on idle cycles.
 */
export const fetchRaceTimingInBrowser = async (
  opts: BrowserEmitFetchOptions,
): Promise<BrowserEmitFetchSummary> => {
  const apiFetch = opts.apiFetch ?? ((input, init) => globalThis.fetch(input, init));
  const now = opts.now ?? Date.now;
  const maxPagesPerStation = Math.max(1, opts.maxPagesPerStation ?? 2);

  let entry = cacheByRace.get(opts.raceId);
  if (
    !entry ||
    opts.forceRefreshPlan ||
    now() - entry.planFetchedAt >= PLAN_TTL_MS
  ) {
    const plan = await loadCheckpointPlan(opts.raceId, apiFetch, opts.signal);
    const scope = raceEmitPollScope(plan.raceId, plan.from, plan.until);
    if (!entry || entry.scope !== scope) {
      entry = {
        scope,
        planFetchedAt: now(),
        plan,
        checkpoints: new Map(),
        ackedKeys: new Set(),
      };
      cacheByRace.set(opts.raceId, entry);
    } else {
      entry.plan = plan;
      entry.planFetchedAt = now();
    }
    for (const cp of plan.checkpoints) {
      const local = entry.checkpoints.get(cp.serial);
      if (!local || compareEmitCursorUrls(cp.nextRequest, local.nextRequest) > 0) {
        entry.checkpoints.set(cp.serial, cp);
      }
    }
  }

  const { plan } = entry;
  if (plan.serials.length === 0) {
    return {
      raceId: opts.raceId,
      serials: [],
      pages: 0,
      fetched: 0,
      inserted: 0,
      signalsInserted: 0,
      errors: [],
      complete: true,
      pendingSerials: [],
      uploadedBatches: 0,
      polledAt: new Date(now()).toISOString(),
    };
  }

  const baseTransport =
    opts.emitTransport ??
    new FetchEmitTransport(
      (url, init) =>
        globalThis.fetch(url, {
          ...init,
          credentials: "omit",
        }),
      { timeoutMs: 15_000, maxRetries: 1, retryDelayMs: 400 },
    );

  const stagedLines: Array<{ key: string; line: string }> = [];
  const stagedKeySet = new Set<string>();
  const nextCheckpoints = new Map<number, PollCheckpoint>();
  const errors: string[] = [];
  const pendingSerials: number[] = [];
  let pages = 0;
  let fetched = 0;

  for (let offset = 0; offset < plan.serials.length && !opts.signal?.aborted; offset += 4) {
    const slice = plan.serials.slice(offset, offset + 4);
    await Promise.all(
      slice.map(async (serial) => {
        let localCp = entry!.checkpoints.get(serial) ?? null;
        const stationStorage = {
          getPollCheckpoint: async () => localCp,
          savePollCheckpoint: async (cp: PollCheckpoint) => {
            localCp = cp;
            nextCheckpoints.set(serial, cp);
          },
          saveIncident: async (row: EmitIncident) => {
            if (!isTimingSignalIncident(row)) return { inserted: false };
            const key = incidentDedupKey(row);
            if (
              entry!.ackedKeys.has(key) ||
              stagedKeySet.has(key) ||
              isKnownIncident(row, opts.knownEventIds)
            ) {
              return { inserted: false };
            }
            stagedKeySet.add(key);
            if (row.OriginalMessage?.trim()) {
              stagedLines.push({ key, line: row.OriginalMessage });
            }
            return { inserted: true };
          },
          saveIncidents: async (rows: EmitIncident[]) =>
            rows.map((row) => {
              if (!isTimingSignalIncident(row)) return { inserted: false };
              const key = incidentDedupKey(row);
              if (
                entry!.ackedKeys.has(key) ||
                stagedKeySet.has(key) ||
                isKnownIncident(row, opts.knownEventIds)
              ) {
                return { inserted: false };
              }
              stagedKeySet.add(key);
              if (row.OriginalMessage?.trim()) {
                stagedLines.push({ key, line: row.OriginalMessage });
              }
              return { inserted: true };
            }),
        };

        const stats = await pollEmitIncidents({
          serial,
          storage: stationStorage,
          transport: {
            fetchPage: (url, signal) => {
              assertEmitCursor(url, serial, plan.from, plan.until);
              return baseTransport.fetchPage(url, signal);
            },
          },
          from: plan.from,
          maxDate: plan.until,
          checkpointScope: entry!.scope,
          continuationOnly: true,
          resumeFromCheckpoint: true,
          saveCheckpoint: true,
          once: true,
          maxPages: maxPagesPerStation,
          maxPortGapPages: 100,
          maxTagPassGapPages: 50,
          signal: opts.signal,
          onError: (err) => {
            errors.push(`Y${serial}: ${formatEmitError(err)}`);
          },
        });
        pages += stats.successfulPages;
        fetched += stats.incidentsSeen;
        if (stats.stoppedReason !== "once_complete") {
          pendingSerials.push(serial);
        }
      }),
    );
  }

  const advancedCheckpoints: PollCheckpoint[] = [];
  for (const [serial, cp] of nextCheckpoints) {
    const prev = entry.checkpoints.get(serial);
    if (!prev || prev.nextRequest !== cp.nextRequest) {
      advancedCheckpoints.push(cp);
    }
  }

  // True idle path (no new lines and no checkpoint cursor advanced): ZERO POST requests!
  if (stagedLines.length === 0 && advancedCheckpoints.length === 0) {
    return {
      raceId: opts.raceId,
      serials: plan.serials,
      pages,
      fetched,
      inserted: 0,
      signalsInserted: 0,
      errors,
      complete: pendingSerials.length === 0 && errors.length === 0,
      pendingSerials,
      uploadedBatches: 0,
      polledAt: new Date(now()).toISOString(),
    };
  }

  // Checkpoint-only advance (e.g., all fetched lines were already loaded in the race):
  // send 1 tiny header-only POST so future reloads resume directly from `&f=...`.
  if (stagedLines.length === 0 && advancedCheckpoints.length > 0) {
    const res = await apiFetch(
      `/api/race/${encodeURIComponent(opts.raceId)}/emit-batches`,
      {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "X-Emit-Checkpoints": JSON.stringify(advancedCheckpoints),
        },
        body: "",
        signal: opts.signal,
      },
    );
    const ack = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      error?: string;
      message?: string;
    };
    let uploadedBatches = 0;
    if (!res.ok || ack.ok !== true) {
      errors.push(ack.error || ack.message || `HTTP ${res.status}`);
    } else {
      uploadedBatches = 1;
      for (const cp of advancedCheckpoints) {
        entry.checkpoints.set(cp.serial, cp);
      }
    }
    return {
      raceId: opts.raceId,
      serials: plan.serials,
      pages,
      fetched,
      inserted: 0,
      signalsInserted: 0,
      errors,
      complete: pendingSerials.length === 0 && errors.length === 0,
      pendingSerials,
      uploadedBatches,
      polledAt: new Date(now()).toISOString(),
    };
  }

  // Partition into bounded NDTXT batches (<= 500 lines, <= 1 MiB - 64 KiB headroom).
  const batches: Array<Array<{ key: string; line: string }>> = [];
  let current: Array<{ key: string; line: string }> = [];
  let currentBytes = 0;
  for (const item of stagedLines) {
    const cleanLine = item.line.replace(/\r?\n$/, "");
    const itemBytes = utf8ByteLength(cleanLine) + 1;
    if (
      current.length >= EMIT_BATCH_LIMIT ||
      (current.length > 0 && currentBytes + itemBytes > EMIT_BATCH_BYTES - 65_536)
    ) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push({ key: item.key, line: cleanLine });
    currentBytes += itemBytes;
  }
  if (current.length > 0) batches.push(current);

  const cpsToUpload = [...nextCheckpoints.values()];
  let totalInserted = 0;
  let totalSignalsInserted = 0;
  let uploadedBatches = 0;

  for (let i = 0; i < batches.length; i++) {
    if (opts.signal?.aborted) break;
    const isFinal = i === batches.length - 1;
    const batchItems = batches[i];
    const ndtxtBody = `${batchItems.map((x) => x.line).join("\n")}\n`;
    const headers: Record<string, string> = {
      "Content-Type": "text/plain; charset=utf-8",
    };
    if (isFinal && cpsToUpload.length > 0) {
      headers["X-Emit-Checkpoints"] = JSON.stringify(cpsToUpload);
    }
    const res = await apiFetch(
      `/api/race/${encodeURIComponent(opts.raceId)}/emit-batches`,
      {
        method: "POST",
        credentials: "same-origin",
        headers,
        body: ndtxtBody,
        signal: opts.signal,
      },
    );
    const ack = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      inserted?: number;
      signalsInserted?: number;
      error?: string;
      message?: string;
    };
    if (!res.ok || ack.ok !== true) {
      const detail = ack.error || ack.message || `HTTP ${res.status}`;
      errors.push(detail);
      break;
    }
    uploadedBatches += 1;
    totalInserted += Number(ack.inserted ?? 0);
    totalSignalsInserted += Number(ack.signalsInserted ?? 0);
    for (const item of batchItems) {
      entry.ackedKeys.add(item.key);
    }
    if (isFinal) {
      for (const [serial, cp] of nextCheckpoints) {
        entry.checkpoints.set(serial, cp);
      }
    }
  }

  return {
    raceId: opts.raceId,
    serials: plan.serials,
    pages,
    fetched,
    inserted: totalInserted,
    signalsInserted: totalSignalsInserted,
    errors,
    complete: pendingSerials.length === 0 && errors.length === 0,
    pendingSerials,
    uploadedBatches,
    polledAt: new Date(now()).toISOString(),
  };
};
