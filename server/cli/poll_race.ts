import { DEFAULT_EMIT_OVERLAP_MS, raceEmitPollScope } from "../ingest/emit/time_cursor.ts";
import "../helpers/temporal_polyfill.ts";
import { pathToFileURL } from "node:url";
import { emitBaseV1 } from "../ingest/emit/incidents_api.ts";
import {
  type EmitTransport,
  FetchEmitTransport,
  pollEmitIncidents,
  type PollEmitStats,
} from "../ingest/emit/poller.ts";
import {
  type EqMetadataClient,
  FetchEqMetadataClient,
  ingestEqMetadata,
} from "../ingest/eq/metadata_ingest.ts";
import { createStorage, type StorageKind } from "../storage/factory.ts";
import type { StorageBackend } from "../storage/types.ts";
import {
  buildTagBearerLookup,
  emitTimerSerials,
  processIncidentIntoSignals,
  recomputeRaceResults,
} from "../timing/engine.ts";
import { matchStartGateSignalsBatch } from "../timing/start_gate.ts";
import type { EmitStation, Race } from "../types.ts";

export interface PollCliConfig {
  raceId?: string;
  eqEventId?: number;
  emitSerials: number[];
  from?: string;
  timeZone: string;
  storage: StorageKind;
  kvPath?: string;
  sqlitePath?: string;
  initialWaitMs?: number;
  maxWaitMs?: number;
  backoffFactor?: number;
  maxDurationMs?: number;
  matchStartGate: boolean;
  maxGateDeviationMs?: number;
  once: boolean;
  help: boolean;
}

export interface PollCliDeps {
  storage?: StorageBackend;
  transport?: EmitTransport;
  eqClient?: EqMetadataClient;
  signal?: AbortSignal;
  log?: (line: string) => void;
}

export interface PollCliResult {
  exitCode: number;
  help?: boolean;
  raceId?: string;
  serials: number[];
  stats: PollEmitStats[];
}

const VALID_STORAGES = new Set<StorageKind>([
  "both",
  "deno-kv",
  "sqlite",
  "memory",
]);

const parseBooleanEnv = (val: string | undefined): boolean | undefined => {
  if (val === undefined) return undefined;
  const norm = val.trim().toLowerCase();
  if (norm === "" ) return undefined;
  if (norm === "1" || norm === "true" || norm === "yes" || norm === "on") {
    return true;
  }
  if (norm === "0" || norm === "false" || norm === "no" || norm === "off") {
    return false;
  }
  throw new Error(`Invalid boolean value: "${val}"`);
};

const parseIntStrict = (raw: string, flag: string): number => {
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    throw new Error(`Invalid integer for ${flag}: "${raw}"`);
  }
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n)) {
    throw new Error(`Out-of-range integer for ${flag}: "${raw}"`);
  }
  return n;
};

const parseNumberStrict = (raw: string, flag: string): number => {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`Missing number for ${flag}`);
  }
  const n = Number(trimmed);
  if (!Number.isFinite(n)) {
    throw new Error(`Invalid number for ${flag}: "${raw}"`);
  }
  return n;
};

const parseSerialList = (raw: string, flag: string): number[] => {
  const parts = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (parts.length === 0) {
    throw new Error(`Missing serial value for ${flag}`);
  }
  const out: number[] = [];
  for (const part of parts) {
    const n = parseIntStrict(part, flag);
    if (n <= 0) {
      throw new Error(`Emit serial must be positive for ${flag}: "${part}"`);
    }
    out.push(n);
  }
  return out;
};

const parseStorageKind = (raw: string, source: string): StorageKind => {
  const trimmed = raw.trim() as StorageKind;
  if (!VALID_STORAGES.has(trimmed)) {
    throw new Error(
      `Invalid ${source} "${raw}". Expected one of: deno-kv, sqlite, memory`,
    );
  }
  return trimmed;
};

const defaultCliStorageKind = (): StorageKind =>
  typeof (globalThis as { Deno?: unknown }).Deno === "undefined"
    ? "sqlite"
    : "both";

const readEnvDefault = (): Record<string, string | undefined> => {
  if (typeof process !== "undefined" && process.env) {
    return process.env;
  }
  return {};
};

export const formatPollCliHelp = (): string =>
  `nt emit poll — Incremental Emit timing polling

Usage:
  nt emit poll [race-id] [options]
  nt poll [race-id] [options]

Options:
  --race-id <id>               Race ID (env: T0_RACE_ID)
  --eq-event <id>              EQ Timing event ID to ingest metadata first (env: T0_EQ_EVENT_ID)
  --emit-serial <serial,...>   Emit station serial(s), repeatable or comma-separated (env: T0_EMIT_SERIAL)
  --from <YYYYMMDDHHMMSS|URL> Replay from this Emit server time (ISO also accepted; env: T0_EMIT_FROM)
  --timezone <iana>            IANA time zone (default: Europe/Oslo, env: T0_TIMEZONE)
  --storage <kind>             Storage backend: sqlite | memory | deno-kv | both (default: sqlite, env: T0_STORAGE)
  --kv-path <path>             Deno KV database path (env: T0_KV_PATH)
  --sqlite-path <path>         SQLite database path (env: T0_SQLITE_PATH)
  --initial-wait-ms <ms>       Initial poll wait ms (env: T0_POLL_INITIAL_WAIT_MS)
  --max-wait-ms <ms>           Maximum backoff wait ms (env: T0_POLL_MAX_WAIT_MS)
  --backoff-factor <num>       Backoff multiplier > 1 (env: T0_POLL_BACKOFF_FACTOR)
  --max-duration-ms <ms>       Stop polling after duration ms (env: T0_POLL_MAX_DURATION_MS)
  --match-start-gate           Enable BP start-gate TIME-only matching (env: T0_MATCH_START_GATE)
  --max-gate-deviation-ms <ms> Max start-gate deviation ms (env: T0_MAX_GATE_DEVIATION_MS)
  --once                       Drain available pages and stop (env: T0_ONCE)
  -h, --help                   Show this help text
`;

export const parsePollCliConfig = (
  args: string[],
  env: Record<string, string | undefined> = readEnvDefault(),
): PollCliConfig => {
  const config: PollCliConfig = {
    raceId: env.T0_RACE_ID?.trim() || undefined,
    eqEventId: env.T0_EQ_EVENT_ID?.trim()
      ? parseIntStrict(env.T0_EQ_EVENT_ID, "T0_EQ_EVENT_ID")
      : undefined,
    emitSerials: env.T0_EMIT_SERIAL?.trim()
      ? parseSerialList(env.T0_EMIT_SERIAL, "T0_EMIT_SERIAL")
      : [],
    from: env.T0_EMIT_FROM?.trim() || undefined,
    timeZone: env.T0_TIMEZONE?.trim() || "Europe/Oslo",
    storage: env.T0_STORAGE?.trim()
      ? parseStorageKind(env.T0_STORAGE, "T0_STORAGE")
      : defaultCliStorageKind(),
    kvPath: env.T0_KV_PATH?.trim() || undefined,
    sqlitePath: env.T0_SQLITE_PATH?.trim() || undefined,
    initialWaitMs: env.T0_POLL_INITIAL_WAIT_MS?.trim()
      ? parseIntStrict(env.T0_POLL_INITIAL_WAIT_MS, "T0_POLL_INITIAL_WAIT_MS")
      : undefined,
    maxWaitMs: env.T0_POLL_MAX_WAIT_MS?.trim()
      ? parseIntStrict(env.T0_POLL_MAX_WAIT_MS, "T0_POLL_MAX_WAIT_MS")
      : undefined,
    backoffFactor: env.T0_POLL_BACKOFF_FACTOR?.trim()
      ? parseNumberStrict(env.T0_POLL_BACKOFF_FACTOR, "T0_POLL_BACKOFF_FACTOR")
      : undefined,
    maxDurationMs: env.T0_POLL_MAX_DURATION_MS?.trim()
      ? parseIntStrict(env.T0_POLL_MAX_DURATION_MS, "T0_POLL_MAX_DURATION_MS")
      : undefined,
    matchStartGate: parseBooleanEnv(env.T0_MATCH_START_GATE) ?? false,
    maxGateDeviationMs: env.T0_MAX_GATE_DEVIATION_MS?.trim()
      ? parseIntStrict(env.T0_MAX_GATE_DEVIATION_MS, "T0_MAX_GATE_DEVIATION_MS")
      : undefined,
    once: parseBooleanEnv(env.T0_ONCE) ?? false,
    help: false,
  };

  let cliSawEmitSerial = false;

  const takeValue = (idx: number, inlineVal: string | undefined, flag: string): {
    val: string;
    nextIdx: number;
  } => {
    if (inlineVal !== undefined) {
      return { val: inlineVal, nextIdx: idx };
    }
    const next = args[idx + 1];
    if (next === undefined) {
      throw new Error(`Missing value for ${flag}`);
    }
    return { val: next, nextIdx: idx + 1 };
  };

  let cliRaceId: string | undefined;
  const setRaceId = (value: string) => {
    const id = value.trim();
    if (!id || id.startsWith("-")) throw new Error("Missing race ID");
    if (cliRaceId !== undefined && cliRaceId !== id) throw new Error("Provide only one race ID");
    cliRaceId = id;
    config.raceId = id;
  };
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === "-h" || token === "--help") {
      config.help = true;
      continue;
    }

    const eqIdx = token.indexOf("=");
    const flag = eqIdx >= 0 ? token.slice(0, eqIdx) : token;
    const inlineVal = eqIdx >= 0 ? token.slice(eqIdx + 1) : undefined;

    switch (flag) {
      case "--race":
      case "--race-id": {
        const { val, nextIdx } = takeValue(i, inlineVal, flag);
        setRaceId(val);
        i = nextIdx;
        break;
      }
      case "--eq-event": {
        const { val, nextIdx } = takeValue(i, inlineVal, flag);
        config.eqEventId = parseIntStrict(val, flag);
        i = nextIdx;
        break;
      }
      case "--emit-serial": {
        const { val, nextIdx } = takeValue(i, inlineVal, flag);
        const parsed = parseSerialList(val, flag);
        if (!cliSawEmitSerial) {
          config.emitSerials = [];
          cliSawEmitSerial = true;
        }
        for (const s of parsed) {
          if (!config.emitSerials.includes(s)) {
            config.emitSerials.push(s);
          }
        }
        i = nextIdx;
        break;
      }
      case "--from": {
        const { val, nextIdx } = takeValue(i, inlineVal, flag);
        config.from = val.trim();
        i = nextIdx;
        break;
      }
      case "--timezone": {
        const { val, nextIdx } = takeValue(i, inlineVal, flag);
        config.timeZone = val.trim() || "Europe/Oslo";
        i = nextIdx;
        break;
      }
      case "--storage": {
        const { val, nextIdx } = takeValue(i, inlineVal, flag);
        config.storage = parseStorageKind(val, flag);
        i = nextIdx;
        break;
      }
      case "--kv-path": {
        const { val, nextIdx } = takeValue(i, inlineVal, flag);
        config.kvPath = val.trim();
        i = nextIdx;
        break;
      }
      case "--sqlite":
      case "--sqlite-path": {
        const { val, nextIdx } = takeValue(i, inlineVal, flag);
        config.sqlitePath = val.trim();
        i = nextIdx;
        break;
      }
      case "--initial-wait-ms": {
        const { val, nextIdx } = takeValue(i, inlineVal, flag);
        config.initialWaitMs = parseIntStrict(val, flag);
        i = nextIdx;
        break;
      }
      case "--max-wait-ms": {
        const { val, nextIdx } = takeValue(i, inlineVal, flag);
        config.maxWaitMs = parseIntStrict(val, flag);
        i = nextIdx;
        break;
      }
      case "--backoff-factor": {
        const { val, nextIdx } = takeValue(i, inlineVal, flag);
        config.backoffFactor = parseNumberStrict(val, flag);
        i = nextIdx;
        break;
      }
      case "--max-duration-ms": {
        const { val, nextIdx } = takeValue(i, inlineVal, flag);
        config.maxDurationMs = parseIntStrict(val, flag);
        i = nextIdx;
        break;
      }
      case "--match-start-gate": {
        config.matchStartGate = inlineVal !== undefined
          ? (parseBooleanEnv(inlineVal) ?? true)
          : true;
        break;
      }
      case "--no-match-start-gate": {
        config.matchStartGate = false;
        break;
      }
      case "--max-gate-deviation-ms": {
        const { val, nextIdx } = takeValue(i, inlineVal, flag);
        config.maxGateDeviationMs = parseIntStrict(val, flag);
        i = nextIdx;
        break;
      }
      case "--once": {
        config.once = inlineVal !== undefined
          ? (parseBooleanEnv(inlineVal) ?? true)
          : true;
        break;
      }
      case "--no-once": {
        config.once = false;
        break;
      }
      default:
        if (!token.startsWith("-")) { setRaceId(token); break; }
        throw new Error(`Unknown CLI argument: "${token}"`);
    }
  }

  return config;
};

const buildMinimalRace = (config: PollCliConfig): Race => {
  if (!config.raceId) {
    throw new Error("raceId is required to construct minimal race metadata");
  }
  const nowZdt = Temporal.Now.zonedDateTimeISO(config.timeZone);
  const timers: EmitStation[] = config.emitSerials.map((serial, idx) => ({
    id: String(serial),
    type: "emit",
    name: `Station ${serial}`,
    role: idx === 0 ? "finish" : "pass",
    via: emitBaseV1,
    serial,
    code: idx === 0 ? 248 : 70,
  }));

  return {
    id: config.raceId,
    name: `Race ${config.raceId}`,
    where: { venue: { name: "" } },
    orgs: [],
    active: {
      from: nowZdt,
      until: nowZdt,
      timeZone: config.timeZone,
    },
    timers,
    events: [],
    groups: [],
    categories: [],
  };
};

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

export const runPollCli = async (
  config: PollCliConfig,
  deps?: PollCliDeps,
): Promise<PollCliResult> => {
  const log = deps?.log ?? ((line: string) => console.log(line));

  if (config.help) {
    log(formatPollCliHelp());
    return { exitCode: 0, help: true, serials: [], stats: [] };
  }

  const ownsStorage = !deps?.storage;
  const storage = deps?.storage ??
    (await createStorage({
      kind: config.storage,
      kvPath: config.kvPath,
      sqlitePath: config.sqlitePath,
    }));

  const transport = deps?.transport ?? new FetchEmitTransport();
  const controller = new AbortController();

  const externalSignal = deps?.signal;
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  try {
    let race: Race | null = null;

    if (config.eqEventId === undefined && !config.raceId) {
      const todays = await findTodaysActiveRaces(storage);
      if (todays.length === 0) {
        throw new Error(
          "No active races found for today in storage. Provide --race-id <id> or --eq-event <id>.",
        );
      }
      race = todays[0];
      log(
        JSON.stringify({
          event: "auto_selected_active_race",
          raceId: race.id,
          name: race.name,
          eqEventId: race.eqEventId ?? null,
          activeCount: todays.length,
          at: Temporal.Now.instant().toString(),
        }),
      );
    } else if (config.eqEventId !== undefined) {
      const eqClient = deps?.eqClient ?? new FetchEqMetadataClient();
      const ingested = await ingestEqMetadata({
        eventId: config.eqEventId,
        raceId: config.raceId,
        storage,
        client: eqClient,
      });
      race = ingested.race;
      log(
        JSON.stringify({
          event: "eq_metadata_ingested",
          eqEventId: config.eqEventId,
          raceId: race.id,
          starters: ingested.starters.length,
          stations: ingested.emitStations.map((s) => s.serial),
          warnings: ingested.warnings,
          at: Temporal.Now.instant().toString(),
        }),
      );
    } else if (config.raceId) {
      race = await storage.getRace(config.raceId);
      if (!race) {
        if (config.emitSerials.length === 0) {
          throw new Error(
            `Race "${config.raceId}" not found in storage and no --emit-serial provided`,
          );
        }
        race = buildMinimalRace(config);
        await storage.saveRace(race);
      }
    }

    if (!race) {
      throw new Error("Unable to resolve race metadata");
    }

    const serials = [...emitTimerSerials(race)];
    for (const s of config.emitSerials) {
      if (!serials.includes(s)) {
        serials.push(s);
      }
    }

    if (serials.length === 0) {
      throw new Error(
        `No Emit station serials resolved for race "${race.id}". Provide --emit-serial or an EQ event with Emit stations.`,
      );
    }

    const tagBearers = await buildTagBearerLookup(storage, race.id);

    // Serialize signal processing + start-gate matching across concurrent
    // station pollers so tagBearers, alreadyStartedIds, and RaceResultRecords
    // stay strictly consistent while HTTP polling remains concurrent.
    let signalChain: Promise<void> = Promise.resolve();
    const enqueueSignalWork = (fn: () => Promise<void>): Promise<void> => {
      const next = signalChain.then(fn, fn);
      signalChain = next.catch(() => {});
      return next;
    };

    const resolvedRace = race;
    const zone = race.active.timeZone || "Europe/Oslo";
    const from = config.from ?? Temporal.ZonedDateTime.from(String(race.active.from)).withTimeZone(zone).toPlainDate().toString();
    const until = Temporal.ZonedDateTime.from(String(race.active.until)).withTimeZone(zone).toPlainDate().toString();
    const checkpointScope = raceEmitPollScope(race.id, from, until);
    await recomputeRaceResults(race, storage); // repair derived results after an interrupted page
    let needsRecompute = false;
    const stats = await Promise.all(
      serials.map((serial) =>
        pollEmitIncidents({
          serial,
          storage,
          transport,
          from, maxDate: until, checkpointScope, saveCheckpoint: true,
          resumeFromCheckpoint: config.from === undefined,
          timeOverlapMs: DEFAULT_EMIT_OVERLAP_MS,
          initialWaitMs: config.initialWaitMs,
          maxWaitMs: config.maxWaitMs,
          backoffFactor: config.backoffFactor,
          maxDurationMs: config.maxDurationMs,
          once: config.once,
          signal: controller.signal,
          onPage: () => enqueueSignalWork(async () => {
            if (needsRecompute) {
              await recomputeRaceResults(resolvedRace, storage);
              needsRecompute = false;
            }
          }),
          onIncident: ({ incident }) =>
            enqueueSignalWork(async () => {
              const outcome = await processIncidentIntoSignals({
                race: resolvedRace,
                incident,
                storage,
                tagBearers, deferRecompute: true,
              });
              needsRecompute ||= outcome.inserted;
              if (
                config.matchStartGate &&
                outcome.kind === "gate" &&
                outcome.inserted
              ) {
                const batch = await matchStartGateSignalsBatch({
                  race: resolvedRace,
                  storage,
                  signals: [outcome.signal],
                  options: config.maxGateDeviationMs !== undefined
                    ? { maxDeviationMs: config.maxGateDeviationMs }
                    : undefined,
                });
                for (const item of batch.results) {
                  if (
                    item.outcome.status === "matched" &&
                    item.outcome.starter
                  ) {
                    const updatedStarter = item.outcome.starter;
                    for (const tag of new Set(updatedStarter.tags ?? [])) {
                      const list = tagBearers.get(String(tag));
                      if (list) {
                        const idx = list.findIndex(
                          (a) => a.id === updatedStarter.id,
                        );
                        if (idx >= 0) {
                          list[idx] = updatedStarter;
                        }
                      }
                    }
                  }
                }
              }
            }),
        })
      ),
    );

    log(
      JSON.stringify({
        event: "poll_complete",
        raceId: resolvedRace.id,
        serials,
        stats,
        at: Temporal.Now.instant().toString(),
      }),
    );

    return {
      exitCode: stats.some(s => s.errors > 0) ? 1 : 0,
      raceId: resolvedRace.id,
      serials,
      stats,
    };
  } finally {
    if (externalSignal) {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
    if (ownsStorage) {
      await storage.close();
    }
  }
};

const isMain = typeof process !== "undefined" && process.argv[1]
  ? pathToFileURL(process.argv[1]).href === import.meta.url
  : false;

if (isMain) {
  const controller = new AbortController();
  const onSig = () => controller.abort();

  process.on("SIGINT", onSig);
  process.on("SIGTERM", onSig);

  let exitCode = 0;
  try {
    const config = parsePollCliConfig(process.argv.slice(2));
    const res = await runPollCli(config, { signal: controller.signal });
    exitCode = res.exitCode;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    exitCode = 1;
  } finally {
    process.off("SIGINT", onSig);
    process.off("SIGTERM", onSig);
  }

  if (exitCode !== 0) {
    process.exit(exitCode);
  }
}
