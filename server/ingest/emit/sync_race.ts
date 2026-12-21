import { compactEmitMinDate, raceEmitPollScope } from "./time_cursor.ts";
import { isRacePublic } from "../../api/auth.ts";
import { invalidateDualChunkCache } from "../../api/signal_chunks_handler.ts";
import {
  type RaceLiveNotifier,
  safeNotify,
} from "../../durable_objects/nanotime_race.ts";
import {
  publishRaceSnapshots,
  type R2BucketLike,
} from "../../storage/r2_snapshots.ts";
import {
  appendLiveSignalChunk,
  buildRaceDualChunks,
  type BuiltDualChunk,
  collectPairedIdealChunkPayload,
  getRaceLifecycleStatus,
} from "../../storage/signal_chunks.ts";
import type { PollCheckpoint, StorageBackend } from "../../storage/types.ts";
import {
  emitTimerSerials,
  processIncidentsIntoSignals,
  recomputeRaceResultsWithState,
} from "../../timing/engine.ts";
import { getPairedIdealAthleteIds } from "../../timing/ideal.ts";
import { reduceRaceStateFromStorage } from "../../timing/reduce_race.ts";
import type { EmitIncident } from "./types.ts";
import { raceEmitWindow } from "./relay_protocol.ts";
import type { Race, SignalChunk } from "../../types.ts";
import {
  type EmitTransport,
  type PollEmitIncidentEvent,
  FetchEmitTransport,
  formatEmitError,
  pollEmitIncidents,
} from "./poller.ts";

export interface PollRaceSummary {
  raceId: string;
  name: string;
  serials: number[];
  pages: number;
  fetched: number;
  inserted: number;
  signalsInserted: number;
  errors: string[];
  complete: boolean;
  pendingSerials: number[];
}

export interface PollRaceOptions {
  r2?: R2BucketLike;
  r2Private?: R2BucketLike;
  forcePublishAll?: boolean;
  transport?: EmitTransport;
  maxPages?: number;
  timeoutMs?: number;
  replay?: boolean;
  notifier?: RaceLiveNotifier;
}

const toSignalChunks = (built: BuiltDualChunk[]): SignalChunk[] =>
  built.map((b) => ({
    seq: b.seq,
    name: b.signalName,
    lines: b.lines,
    ...(b.fromNs ? { fromNs: b.fromNs } : {}),
    ...(b.untilNs ? { untilNs: b.untilNs } : {}),
    ...(b.rawName ? { raw: b.rawName } : {}),
  }));

export const findTodaysActiveRaces = async (
  storage: StorageBackend,
  nowInstant: Temporal.Instant = Temporal.Now.instant(),
): Promise<Race[]> => {
  const races = await storage.listRaces({ limit: 200, reverse: true });
  const active: Race[] = [];
  for (const race of races) {
    const tz = race.active?.timeZone || "Europe/Oslo";
    try {
      const today = nowInstant.toZonedDateTimeISO(tz).toPlainDate();
      const fromDate = Temporal.ZonedDateTime.from(race.active.from)
        .toPlainDate();
      const untilDate = Temporal.ZonedDateTime.from(
        race.active.until as string | Temporal.ZonedDateTime,
      ).toPlainDate();
      if (
        Temporal.PlainDate.compare(today, fromDate) >= 0 &&
        Temporal.PlainDate.compare(today, untilDate) <= 0
      ) {
        active.push(race);
      }
    } catch {
      // Skip races with unparseable active dates
    }
  }
  return active;
};

const defaultEmitTransport = (timeoutMs = 5000): EmitTransport =>
  new FetchEmitTransport(
    (input, init) => fetch(input, init),
    { timeoutMs, maxRetries: 1, retryDelayMs: 250 },
  );

interface CollectionSummary {
  pages: number;
  fetched: number;
  inserted: number;
  errors: string[];
  pendingSerials: number[];
}

/** Receive an already fetched batch. This path never contacts Emit. */
export const ingestRaceTimingBatch = (
  storage: StorageBackend,
  race: Race,
  incidents: EmitIncident[],
  opts: Pick<PollRaceOptions, "r2" | "r2Private" | "notifier"> = {},
): Promise<PollRaceSummary> => processRaceTiming(storage, race, opts, async (store, accept) => {
  const saved = store.saveIncidents
    ? await store.saveIncidents(incidents)
    : await Promise.all(incidents.map(row => store.saveIncident(row)));
  // Reprocess duplicate raw rows too: a previous attempt may have failed between
  // saving raw data and deriving/publishing its signals.
  await accept(incidents.map((incident, i) => ({incident, inserted: saved[i].inserted})));
  return {pages: 0, fetched: incidents.length, inserted: saved.filter(x => x.inserted).length, errors: [], pendingSerials: []};
});

export const pollRaceTimingOnce = (
  storage: StorageBackend, race: Race, opts: PollRaceOptions = {},
): Promise<PollRaceSummary> => processRaceTiming(storage, race, opts, async (store, accept) => {
  const {from, until} = raceEmitWindow(race);
  const summary: CollectionSummary = {pages: 0, fetched: 0, inserted: 0, errors: [], pendingSerials: []};
  const serials = emitTimerSerials(race);
  // On-demand sync can still fetch directly; bound it just like the local relay.
  for (let offset = 0; offset < serials.length; offset += 4) {
    const settled = await Promise.allSettled(serials.slice(offset, offset + 4).map(serial => pollEmitIncidents({
      serial, storage: store, transport: opts.transport ?? defaultEmitTransport(opts.timeoutMs),
      checkpointScope: raceEmitPollScope(race.id, from, until), saveCheckpoint: true,
      resumeFromCheckpoint: !opts.replay, continuationOnly: true, from, maxDate: until,
      once: true, maxPages: opts.maxPages ?? 10, onIncidents: accept,
      onError: err => { summary.errors.push(formatEmitError(err)); },
    })));
    for (const result of settled) {
      if (result.status === "rejected") summary.errors.push(String(result.reason));
      else {
        summary.pages += result.value.successfulPages;
        summary.fetched += result.value.incidentsSeen;
        summary.inserted += result.value.incidentsInserted;
        if (result.value.stoppedReason !== "once_complete") summary.pendingSerials.push(result.value.serial);
      }
    }
  }
  return summary;
});

const processRaceTiming = async (
  storage: StorageBackend,
  race: Race,
  opts: PollRaceOptions,
  collect: (storage: StorageBackend, accept: (events: PollEmitIncidentEvent[]) => Promise<void>) => Promise<CollectionSummary>,
): Promise<PollRaceSummary> => {
  const serials = emitTimerSerials(race);
  if (serials.length === 0) {
    return {
      raceId: race.id,
      name: race.name,
      serials: [],
      pages: 0,
      fetched: 0,
      inserted: 0,
      signalsInserted: 0,
      errors: [], complete: true, pendingSerials: [],
    };
  }

  const r2 = opts.r2;
  const r2Private = opts.r2Private;
  const racePublic = isRacePublic(race);
  const targetBucket = racePublic ? r2 : r2Private;
  let forcePublishAll = Boolean(opts.forcePublishAll);
  let pairedBefore: Set<string> | null = null;
  if (
    (targetBucket || opts.notifier) &&
    racePublic &&
    race.competition === "ideal" &&
    !opts.forcePublishAll
  ) {
    const reducedBefore = await reduceRaceStateFromStorage(race, storage, {
      includeGates: true,
      includeFinishPhotocells: true,
      includeLiveEvents: false,
    });
    pairedBefore = getPairedIdealAthleteIds(race, reducedBefore);
  }

  let signalChain: Promise<void> = Promise.resolve();
  const enqueueSignalWork = (fn: () => Promise<void>): Promise<void> => {
    const next = signalChain.then(fn, fn);
    signalChain = next.catch(() => {});
    return next;
  };

  let pages = 0;
  let fetched = 0;
  let inserted = 0;
  let signalsInserted = 0;
  const errors: string[] = [];
  const newRawLines: string[] = [];

  const { from: raceMinDate, until: raceMaxDate } = raceEmitWindow(race);
  const checkpointScope = raceEmitPollScope(race.id, raceMinDate, raceMaxDate);
  const pendingSerials: number[] = [];
  // A publication failure must not strand signals behind an acknowledged cursor.
  const publishing = Boolean(targetBucket);
  let needsRecompute = false;
  const checkpoints = new Map<number, PollCheckpoint>();
  const dirtySerials = new Set<number>();
  const failedProcessingSerials = new Set<number>();
  for (const serial of serials) {
    const cp = await storage.getPollCheckpoint(serial, checkpointScope);
    if (cp) checkpoints.set(serial, cp);
    if (cp?.publicationPending) forcePublishAll = true;
    needsRecompute ||= Boolean(cp?.resultsPending || cp?.publicationPending);
    if (cp?.resultsPending || cp?.publicationPending) dirtySerials.add(serial);
  }
  const checkpointValue = (cp: PollCheckpoint) => JSON.stringify({...cp, updatedAt: undefined});
  const persistCheckpoint = async (cp: PollCheckpoint) => {
    const previous = checkpoints.get(cp.serial);
    if (previous && checkpointValue(previous) === checkpointValue(cp)) return;
    await storage.savePollCheckpoint(cp, checkpointScope);
    checkpoints.set(cp.serial, cp);
  };
  const markPending = async (serial: number) => {
    if (dirtySerials.has(serial)) return;
    await persistCheckpoint({...(checkpoints.get(serial) ?? {
      serial, nextRequest: `https://api.emit.se/v1/incidents/${serial}?MinDate=${compactEmitMinDate(raceMinDate)}`,
      updatedAt: Temporal.Now.instant().toString(),
    }), resultsPending: true, ...(publishing ? {publicationPending: true} : {})});
    dirtySerials.add(serial);
  };
  const pollStorage = new Proxy(storage, { get(target, prop) {
    if (prop === "savePollCheckpoint") return (cp: PollCheckpoint) => persistCheckpoint({
      ...cp, ...(dirtySerials.has(cp.serial) ? {resultsPending: true, ...(publishing ? {publicationPending: true} : {})} : {}),
    });
    const value = Reflect.get(target, prop, target);
    return typeof value === "function" ? value.bind(target) : value;
  } });

  const collected = await collect(pollStorage, (events) => enqueueSignalWork(async () => {
    const affected = new Set(events.map(event => event.incident.UnitId));
    try {
      // Raw rows are durable already. Mark only affected stations before deriving
      // signals, so interrupted processing can be repaired without dirtying idle ones.
      for (const serial of affected) await markPending(serial);
      const outcomes = await processIncidentsIntoSignals(race, events.map(e => e.incident), storage);
      for (let i = 0; i < outcomes.length; i++) {
        const outcome = outcomes[i];
        needsRecompute ||= outcome.inserted;
        if (outcome.inserted) signalsInserted++;
        if ((events[i].inserted || outcome.inserted) && outcome.kind !== "ignored" && events[i].incident.OriginalMessage?.trim()) {
          newRawLines.push(events[i].incident.OriginalMessage.trim());
        }
      }
    } catch (error) {
      for (const serial of affected) failedProcessingSerials.add(serial);
      throw error;
    }
  }));
  pages = collected.pages;
  fetched = collected.fetched;
  inserted = collected.inserted;
  errors.push(...collected.errors);
  pendingSerials.push(...collected.pendingSerials);

  await signalChain;
  let precomputedReduced = null;
  if (needsRecompute) {
    const recomputed = await recomputeRaceResultsWithState(race, storage);
    precomputedReduced = recomputed.reduced;
  }

  if (inserted > 0 || newRawLines.length > 0) {
    invalidateDualChunkCache(storage, race.id);
  }

  let publicChunksPublished: SignalChunk[] = [];
  let publicUpdated = false;
  let idealNewlyPaired = false;

  if (targetBucket) {
    const isPrivate = !racePublic;
    const privatePublishOpts = isPrivate
      ? { visibility: "operator" as const, private: true }
      : {};

    if (forcePublishAll) {
      const snap = await publishRaceSnapshots(race, storage, targetBucket, {
        only: ["signal", "meta", "startlist", "times", "live"],
        reduced: precomputedReduced,
        ...privatePublishOpts,
      });
      publicChunksPublished = snap.signalChunks ?? [];
      publicUpdated = true;
    } else if (
      newRawLines.length > 0 ||
      inserted > 0
    ) {
      if (racePublic && race.competition === "ideal") {
        const reducedAfter = precomputedReduced ?? await reduceRaceStateFromStorage(race, storage, {
          includeGates: true,
          includeFinishPhotocells: true,
          includeLiveEvents: false,
        });
        const pairedAfter = getPairedIdealAthleteIds(race, reducedAfter);
        const newlyPairedIds = [...pairedAfter].filter(
          (id) => !(pairedBefore?.has(id) ?? false),
        );
        if (newlyPairedIds.length > 0) {
          idealNewlyPaired = true;
          const payload = await collectPairedIdealChunkPayload(
            race,
            storage,
            reducedAfter,
            newlyPairedIds,
          );
          const appended =
            payload.rawEmitLines.length > 0 || payload.events.length > 0
              ? await appendLiveSignalChunk(race, payload, storage, targetBucket)
              : null;
          if (appended) {
            publicChunksPublished = [appended];
          }
          publicUpdated = true;
          await publishRaceSnapshots(race, storage, targetBucket, {
            only: appended ? ["meta", "times", "live"] : ["times"],
            persistManifest: false,
            reduced: reducedAfter,
          });
        } else {
          await publishRaceSnapshots(race, storage, targetBucket, {
            only: ["times"],
            persistManifest: false,
            reduced: reducedAfter,
          });
        }
      } else if (newRawLines.length > 0) {
        const appended = await appendLiveSignalChunk(
          race,
          { rawEmitLines: newRawLines },
          storage,
          targetBucket,
          isPrivate ? { private: true } : undefined,
        );
        if (appended) {
          publicChunksPublished = [appended];
        }
        publicUpdated = true;
        await publishRaceSnapshots(race, storage, targetBucket, {
          only: appended ? ["meta", "times", "live"] : ["times"],
          persistManifest: false,
          reduced: precomputedReduced,
          ...privatePublishOpts,
        });
      } else {
        publicUpdated = true;
        await publishRaceSnapshots(race, storage, targetBucket, {
          only: ["times"],
          persistManifest: false,
          reduced: precomputedReduced,
          ...privatePublishOpts,
        });
      }
    }
  }

  // A fetch error on another station does not undo successfully published work.
  // maxPages only means there is more to fetch; it does not leave this batch dirty.
  for (const serial of dirtySerials) {
    if (failedProcessingSerials.has(serial)) continue;
    const cp = checkpoints.get(serial);
    if (cp) {
      const clean = {...cp};
      delete clean.publicationPending;
      delete clean.resultsPending;
      await persistCheckpoint(clean);
    }
  }

  if (opts.notifier) {
    const status = getRaceLifecycleStatus(race);
    const hasDataChanges =
      forcePublishAll ||
      newRawLines.length > 0 ||
      inserted > 0 ||
      signalsInserted > 0 ||
      needsRecompute;

    if (hasDataChanges) {
      if (racePublic) {
        if (race.competition === "ideal") {
          if (!targetBucket && !forcePublishAll && pairedBefore !== null) {
            const reducedAfter = precomputedReduced ?? await reduceRaceStateFromStorage(race, storage, {
              includeGates: true,
              includeFinishPhotocells: true,
              includeLiveEvents: false,
            });
            const pairedAfter = getPairedIdealAthleteIds(race, reducedAfter);
            idealNewlyPaired = [...pairedAfter].some((id) => !pairedBefore!.has(id));
          }

          if (forcePublishAll || idealNewlyPaired) {
            const pubChunksToPush = publicChunksPublished.length > 0
              ? publicChunksPublished
              : !targetBucket
              ? toSignalChunks(
                await buildRaceDualChunks(race, storage, undefined, "nte0", "public"),
              )
              : [];
            if (pubChunksToPush.length > 0) {
              await safeNotify(opts.notifier, {
                type: "chunks",
                raceId: race.id,
                audience: "public",
                chunks: pubChunksToPush,
                latestSeq: pubChunksToPush[pubChunksToPush.length - 1].seq,
                status,
                public: true,
              });
            } else {
              await safeNotify(opts.notifier, {
                type: "meta",
                raceId: race.id,
                audience: "public",
                status,
                public: true,
                reason: "sync",
              });
            }
          }

          const opChunks = toSignalChunks(
            await buildRaceDualChunks(race, storage, undefined, "nte0", "operator"),
          );
          if (opChunks.length > 0) {
            await safeNotify(opts.notifier, {
              type: "chunks",
              raceId: race.id,
              audience: "operator",
              chunks: opChunks,
              latestSeq: opChunks[opChunks.length - 1].seq,
              status,
              public: true,
            });
          } else {
            await safeNotify(opts.notifier, {
              type: "meta",
              raceId: race.id,
              audience: "operator",
              status,
              public: true,
              reason: "sync",
            });
          }
        } else {
          const chunksToPush = publicChunksPublished.length > 0
            ? publicChunksPublished
            : !targetBucket
            ? toSignalChunks(await buildRaceDualChunks(race, storage, undefined, "nte0", "public"))
            : [];
          if (chunksToPush.length > 0) {
            await safeNotify(opts.notifier, {
              type: "chunks",
              raceId: race.id,
              audience: "public",
              chunks: chunksToPush,
              latestSeq: chunksToPush[chunksToPush.length - 1].seq,
              status,
              public: true,
            });
          } else if (publicUpdated || needsRecompute) {
            await safeNotify(opts.notifier, {
              type: "meta",
              raceId: race.id,
              audience: "public",
              status,
              public: true,
              reason: "sync",
            });
          }
        }
      } else {
        const visibility = race.competition === "ideal" ? "operator" : "public";
        const opChunks = publicChunksPublished.length > 0
          ? publicChunksPublished
          : !targetBucket
          ? toSignalChunks(
            await buildRaceDualChunks(race, storage, undefined, "nte0", visibility),
          )
          : [];
        if (opChunks.length > 0) {
          await safeNotify(opts.notifier, {
            type: "chunks",
            raceId: race.id,
            audience: "operator",
            chunks: opChunks,
            latestSeq: opChunks[opChunks.length - 1].seq,
            status,
            public: false,
          });
        } else {
          await safeNotify(opts.notifier, {
            type: "meta",
            raceId: race.id,
            audience: "operator",
            status,
            public: false,
            reason: "sync",
          });
        }
      }
    }
  }
  return {
    raceId: race.id,
    name: race.name,
    serials,
    complete: pendingSerials.length === 0 && errors.length === 0,
    pendingSerials,
    pages,
    fetched,
    inserted,
    signalsInserted,
    errors,
  };
};
