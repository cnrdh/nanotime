import { DEFAULT_EMIT_OVERLAP_MS, raceEmitPollScope } from "./time_cursor.ts";
import { isRacePublic } from "../../api/auth.ts";
import { invalidateDualChunkCache } from "../../api/signal_chunks_handler.ts";
import {
  publishRaceSnapshots,
  type R2BucketLike,
} from "../../storage/r2_snapshots.ts";
import {
  appendLiveSignalChunk,
  collectPairedIdealChunkPayload,
} from "../../storage/signal_chunks.ts";
import type { StorageBackend } from "../../storage/types.ts";
import {
  buildTagBearerLookup,
  emitTimerSerials,
  processIncidentIntoSignals,
  recomputeRaceResults,
} from "../../timing/engine.ts";
import { getPairedIdealAthleteIds } from "../../timing/ideal.ts";
import { reduceRaceStateFromStorage } from "../../timing/reduce_race.ts";
import type { RaceSignalEvent } from "../../timing/signal_event.ts";
import { matchStartGateSignalsBatch } from "../../timing/start_gate.ts";
import type { Race } from "../../types.ts";
import {
  type EmitTransport,
  FetchEmitTransport,
  pollEmitIncidents,
} from "./poller.ts";

export interface PollRaceSummary {
  raceId: string;
  name: string;
  serials: number[];
  pages: number;
  fetched: number;
  inserted: number;
  errors: string[];
  complete: boolean;
  pendingSerials: number[];
}

export interface PollRaceOptions {
  r2?: R2BucketLike;
  forcePublishAll?: boolean;
  transport?: EmitTransport;
  maxPages?: number;
  timeoutMs?: number;
  replay?: boolean;
}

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
  new FetchEmitTransport((input, init) => {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = init?.signal
      ? AbortSignal.any([init.signal, timeoutSignal])
      : timeoutSignal;
    return fetch(input, { ...init, signal });
  });

export const pollRaceTimingOnce = async (
  storage: StorageBackend,
  race: Race,
  opts: PollRaceOptions = {},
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
      errors: [], complete: true, pendingSerials: [],
    };
  }

  const r2 = opts.r2;
  let forcePublishAll = Boolean(opts.forcePublishAll);
  let pairedBefore: Set<string> | null = null;
  if (
    r2 &&
    isRacePublic(race) &&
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

  const tagBearers = await buildTagBearerLookup(storage, race.id);
  let signalChain: Promise<void> = Promise.resolve();
  const enqueueSignalWork = (fn: () => Promise<void>): Promise<void> => {
    const next = signalChain.then(fn, fn);
    signalChain = next.catch(() => {});
    return next;
  };

  let pages = 0;
  let fetched = 0;
  let inserted = 0;
  const errors: string[] = [];
  const newRawLines: string[] = [];
  const newSignalEvents: RaceSignalEvent[] = [];

  let raceMinDate: string | undefined;
  let raceMaxDate: string | undefined;
  try {
    const tz = race.active?.timeZone || "Europe/Oslo";
    if (race.active?.from) {
      raceMinDate = Temporal.ZonedDateTime.from(String(race.active.from))
        .withTimeZone(tz)
        .toPlainDate()
        .toString();
    }
    if (race.active?.until) {
      raceMaxDate = Temporal.ZonedDateTime.from(String(race.active.until))
        .withTimeZone(tz)
        .toPlainDate()
        .toString();
    }
  } catch {
    // ignore unparseable active window
  }

  const emitTransport = opts.transport ?? defaultEmitTransport(opts.timeoutMs);
  const maxPages = opts.maxPages ?? 10;
  if (!raceMinDate) throw new Error("Cannot poll without a valid race start date");
  const checkpointScope = raceEmitPollScope(race.id, raceMinDate, raceMaxDate);
  const pendingSerials: number[] = [];
  // A publication failure must not strand signals behind an acknowledged cursor.
  const publishing = Boolean(r2 && isRacePublic(race));
  if (publishing) for (const serial of serials) {
    const cp = await storage.getPollCheckpoint(serial, checkpointScope);
    if (cp?.publicationPending) forcePublishAll = true;
    await storage.savePollCheckpoint({ ...(cp ?? {
      serial, nextRequest: `https://api.emit.se/v1/incidents/${serial}?MinDate=${raceMinDate}`,
      updatedAt: Temporal.Now.instant().toString(),
    }), publicationPending: true }, checkpointScope);
  }
  const pollStorage = new Proxy(storage, { get(target, prop) {
    if (prop === "savePollCheckpoint") return (cp, scope) => storage.savePollCheckpoint(
      publishing ? { ...cp, publicationPending: true } : cp, scope);
    const value = Reflect.get(target, prop, target);
    return typeof value === "function" ? value.bind(target) : value;
  } });
  await recomputeRaceResults(race, storage);
  let needsRecompute = false;

  const settled = await Promise.allSettled(
    serials.map((serial) =>
      pollEmitIncidents({
        serial,
        storage: pollStorage,
        transport: emitTransport,
        checkpointScope, saveCheckpoint: true, resumeFromCheckpoint: !opts.replay,
        timeOverlapMs: DEFAULT_EMIT_OVERLAP_MS,
        from: raceMinDate,
        ...(raceMaxDate ? { maxDate: raceMaxDate } : {}),
        once: true,
        maxPages,
        onPage: () => enqueueSignalWork(async () => {
          if (needsRecompute) {
            await recomputeRaceResults(race, storage);
            needsRecompute = false;
          }
        }),
        onError: (err) => {
          errors.push(err instanceof Error ? err.message : String(err));
        },
        onIncident: ({ incident, inserted: incidentInserted }) =>
          enqueueSignalWork(async () => {
            const outcome = await processIncidentIntoSignals({
              race,
              incident,
              storage,
              tagBearers, deferRecompute: true,
            });
            needsRecompute ||= outcome.inserted;
            if (
              (incidentInserted || outcome.inserted) &&
              outcome.kind !== "ignored" &&
              incident.OriginalMessage?.trim()
            ) {
              newRawLines.push(incident.OriginalMessage.trim());
            }
            if (outcome.kind === "gate" && outcome.inserted) {
              const batch = await matchStartGateSignalsBatch({
                race,
                storage,
                signals: [outcome.signal],
              });
              for (const item of batch.results) {
                if (
                  item.outcome.status === "matched" &&
                  item.outcome.starter
                ) {
                  const updatedStarter = item.outcome.starter;
                  if (item.outcome.startEvent) {
                    newSignalEvents.push(item.outcome.startEvent);
                  }
                  for (const tag of new Set(updatedStarter.tags ?? [])) {
                    const list = tagBearers.get(String(tag));
                    if (list) {
                      const idx = list.findIndex(
                        (a) => a.id === updatedStarter.id,
                      );
                      if (idx >= 0) list[idx] = updatedStarter;
                    }
                  }
                }
              }
            }
          }),
      })
    ),
  );

  await signalChain;

  for (const outcome of settled) {
    if (outcome.status === "fulfilled") {
      if (outcome.value.stoppedReason !== "once_complete") pendingSerials.push(outcome.value.serial);
      pages += outcome.value.successfulPages;
      fetched += outcome.value.incidentsSeen;
      inserted += outcome.value.incidentsInserted;
    } else {
      errors.push(
        outcome.reason instanceof Error
          ? outcome.reason.message
          : String(outcome.reason),
      );
    }
  }

  if (inserted > 0 || newRawLines.length > 0 || newSignalEvents.length > 0) {
    invalidateDualChunkCache(storage, race.id);
  }

  if (r2 && isRacePublic(race)) {
    if (forcePublishAll) {
      await publishRaceSnapshots(race, storage, r2, {
        only: ["signal", "meta", "startlist", "times", "live"],
      });
    } else if (
      newRawLines.length > 0 ||
      newSignalEvents.length > 0 ||
      inserted > 0
    ) {
      if (race.competition === "ideal") {
        const reducedAfter = await reduceRaceStateFromStorage(race, storage, {
          includeGates: true,
          includeFinishPhotocells: true,
          includeLiveEvents: false,
        });
        const pairedAfter = getPairedIdealAthleteIds(race, reducedAfter);
        const newlyPairedIds = [...pairedAfter].filter(
          (id) => !(pairedBefore?.has(id) ?? false),
        );
        if (newlyPairedIds.length > 0) {
          const payload = await collectPairedIdealChunkPayload(
            race,
            storage,
            reducedAfter,
            newlyPairedIds,
          );
          const appended =
            payload.rawEmitLines.length > 0 || payload.events.length > 0
              ? await appendLiveSignalChunk(race, payload, storage, r2)
              : null;
          await publishRaceSnapshots(race, storage, r2, {
            only: appended ? ["meta", "times", "live"] : ["times"],
            persistManifest: false,
          });
        } else {
          await publishRaceSnapshots(race, storage, r2, {
            only: ["times"],
            persistManifest: false,
          });
        }
      } else if (newRawLines.length > 0 || newSignalEvents.length > 0) {
        const appended = await appendLiveSignalChunk(
          race,
          { rawEmitLines: newRawLines, events: newSignalEvents },
          storage,
          r2,
        );
        await publishRaceSnapshots(race, storage, r2, {
          only: appended ? ["meta", "times"] : ["times"],
          persistManifest: false,
        });
      } else {
        await publishRaceSnapshots(race, storage, r2, {
          only: ["times"],
          persistManifest: false,
        });
      }
    }
  }

  if (publishing && errors.length === 0) for (const serial of serials) {
    const cp = await storage.getPollCheckpoint(serial, checkpointScope);
    if (cp) {
      delete cp.publicationPending;
      await storage.savePollCheckpoint(cp, checkpointScope);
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
    errors,
  };
};

export const pollRacesOnce = async (
  storage: StorageBackend,
  raceId?: string,
  opts: PollRaceOptions = {},
): Promise<PollRaceSummary[]> => {
  let targetRaces: Race[];
  if (raceId) {
    const race = await storage.getRace(raceId);
    targetRaces = race ? [race] : [];
  } else {
    targetRaces = await findTodaysActiveRaces(storage);
  }

  const summaries: PollRaceSummary[] = [];
  for (const race of targetRaces) {
    summaries.push(await pollRaceTimingOnce(storage, race, opts));
  }
  return summaries;
};
