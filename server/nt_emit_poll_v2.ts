#!/usr/bin/env node
import { DEFAULT_EMIT_OVERLAP_MS, emitPlainDateTime, raceEmitPollScope } from "./ingest/emit/time_cursor.ts";
/** Local SQLite poller. Run from the repository root:
 * node server/nt_emit_poll_v2.ts --race-id <id> [--once] [--resume]
 * Resumes its race/date cursor by default; use --replay to reread history.
 * V2 checkpoints are separate from the legacy serial-only checkpoints.
 */
import "./helpers/temporal_polyfill.ts";
import { ndjson, stringify } from "./helpers/json.ts";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SqliteStorage } from "./storage/sqlite.ts";
import type { PollCheckpoint, StorageBackend } from "./storage/types.ts";
import { FetchEmitTransport, pollEmitIncidents, sleep, type EmitTransport } from "./ingest/emit/poller.ts";
import { buildTagBearerLookup, emitTimerSerials, processIncidentIntoSignals, recomputeRaceResults } from "./timing/engine.ts";
import { toRaceZonedDateTime } from "./timing/ideal.ts";

export interface V2Options {
  raceId: string;
  serials?: number[];
  from?: string;
  once?: boolean;
  resume?: boolean;
  replay?: boolean;
  intervalMs?: number;
}

export interface V2Checkpoints {
  get(key: string): PollCheckpoint | undefined;
  set(key: string, checkpoint: PollCheckpoint): void;
}

/** Atomic replacement: a crash can replay a page, but cannot commit half a cursor. */
export class FileCheckpoints implements V2Checkpoints {
  private entries: Record<string, PollCheckpoint>;
  private path: string;
  constructor(path: string) {
    this.path = path;
    this.entries = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
    if (!this.entries || Array.isArray(this.entries) || typeof this.entries !== "object") {
      throw new Error(`Invalid checkpoint file: ${path}`);
    }
  }
  get(key: string) { return this.entries[key]; }
  set(key: string, checkpoint: PollCheckpoint) {
    const next = { ...this.entries, [key]: checkpoint };
    const temp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(temp, stringify(next), { mode: 0o600 });
    renameSync(temp, this.path);
    this.entries = next;
  }
}

/** Timeout/retry each request, including requests made by gap recovery. */
export function reliableTransport(
  transport: EmitTransport,
  log: (value: unknown) => void,
  delay: typeof sleep = sleep,
): EmitTransport {
  return {
    async fetchPage(url, signal) {
      for (let attempt = 1; ; attempt++) {
        signal?.throwIfAborted();
        try {
          const timeout = AbortSignal.timeout(20_000);
          const data = await transport.fetchPage(url, signal ? AbortSignal.any([signal, timeout]) : timeout);
          if (!data || !Array.isArray(data.Incidents) || typeof data.NextRequest !== "string" || !data.NextRequest.trim()) {
            throw new Error("Invalid Emit page: expected Incidents and a nonempty NextRequest");
          }
          for (const incident of data.Incidents) {
            if (!Number.isSafeInteger(incident.Id) || !Number.isSafeInteger(incident.UnitId) || typeof incident.OriginalMessage !== "string") {
              throw new Error("Invalid Emit incident; refusing to advance the cursor");
            }
          }
          return data;
        } catch (error) {
          if (signal?.aborted || attempt >= 3) throw error;
          log({ event: "retry", attempt, url, error: String(error) });
          await delay(500 * 2 ** (attempt - 1), signal);
        }
      }
    },
  };
}

export async function runV2(options: V2Options, deps: {
  storage: StorageBackend;
  checkpoints: V2Checkpoints;
  transport?: EmitTransport;
  signal?: AbortSignal;
  log?: (value: unknown) => void;
  sleepFn?: typeof sleep;
}) {
  const { storage, checkpoints, signal } = deps;
  const log = deps.log ?? ndjson;
  const delay = deps.sleepFn ?? sleep;
  const transport = reliableTransport(deps.transport ?? new FetchEmitTransport(), log, delay);
  const startedScopes = new Set<string>();
  while (!signal?.aborted) {
    // Reload race and entrants on every sweep so live configuration edits take effect.
    const race = await storage.getRace(options.raceId);
    if (!race) throw new Error(`Race not found in local SQLite: ${options.raceId}`);
    const from = options.from ?? toRaceZonedDateTime(race.active.from, race.active.timeZone || "Europe/Oslo").toPlainDate().toString();
    emitPlainDateTime(from);
    const until = toRaceZonedDateTime(race.active.until, race.active.timeZone || "Europe/Oslo").toPlainDate().toString();
    const configured = emitTimerSerials(race);
    const serials = options.serials?.length ? [...new Set(options.serials)] : configured;
    if (!serials.length) throw new Error("Race has no Emit timers");
    if (serials.some((serial) => !configured.includes(serial))) throw new Error("--serials must select timers configured on this race");
    const tagBearers = await buildTagBearerLookup(storage, race.id);
    const scope = raceEmitPollScope(race.id, from, until);
    // Also repairs results after an interrupted page whose signals were already inserted.
    await recomputeRaceResults(race, storage);
    for (const serial of serials) {
      if (signal?.aborted) break;
      const key = `${race.id}:${serial}:${scope}`;
      const prior = checkpoints.get(key);
      const resume = startedScopes.has(key) || (!options.replay && !options.from);
      const start = resume ? prior?.nextRequest : undefined;
      let pages = 0;
      let newSignals = 0;
      let pageChanged = false;
      // Bind backend methods: SqliteStorage uses private fields. Override ONLY checkpoints.
      const scopedStorage = new Proxy(storage, {
        get(target, prop) {
          if (prop === "getPollCheckpoint") return async () => start ? prior : undefined;
          if (prop === "savePollCheckpoint") return async (checkpoint: PollCheckpoint) => {
            signal?.throwIfAborted(); // shared poller can be aborted midway through a gap
            checkpoints.set(key, checkpoint);
          };
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      log({ event: "timer_start", raceId: race.id, serial, from, resumed: Boolean(start) });
      const stats = await pollEmitIncidents({
        serial, storage: scopedStorage, transport, signal,
        from, maxDate: until, resumeFromCheckpoint: Boolean(start), saveCheckpoint: true,
        timeOverlapMs: DEFAULT_EMIT_OVERLAP_MS,
        once: true,
        // No main-page cap or silent gap-recovery cap. Do not stop on a later-date
        // page: Emit orders by incident number, not chronologically. The engine
        // filters derived signals to the race's calendar dates.
        maxPortGapPages: Infinity, maxTagPassGapPages: Infinity,
        onIncident: async ({ incident }) => {
          signal?.throwIfAborted();
          // Run even if the raw incident already exists (e.g. another race).
          const outcome = await processIncidentIntoSignals({ race, incident, storage, tagBearers, deferRecompute: true });
          if (outcome.inserted) { newSignals++; pageChanged = true; }
        },
        onPage: async ({ urlChanged, incidentCount }) => {
          signal?.throwIfAborted();
          if (pageChanged) { await recomputeRaceResults(race, storage); pageChanged = false; }
          pages++;
          log({ event: "page", serial, pages, recordsOnMainPage: incidentCount, newSignals, caughtUp: !urlChanged });
        },
        // A failed drain is a failure, never a successful --once completion.
        onError: (error) => { throw error; },
      });
      if (stats.stoppedReason === "aborted") break;
      startedScopes.add(key);
      log({ event: "timer_complete", serial, pages, recordsSeen: stats.incidentsSeen, newRawRecords: stats.incidentsInserted, newSignals, stoppedReason: stats.stoppedReason });
    }
    if (signal?.aborted) break;
    await recomputeRaceResults(race, storage);
    const tagSignals = (await storage.listRaceTagSignals(race.id)).length;
    const gateSignals = (await storage.listRaceGateSignals(race.id)).length;
    log({ event: "caught_up", raceId: race.id, storedTagSignals: tagSignals, storedGateSignals: gateSignals, storedSignals: tagSignals + gateSignals });
    if (options.once) return;
    await delay(options.intervalMs ?? 1000, signal);
  }
}

export function parseArgs(args: string[]) {
  const options: V2Options = { raceId: "" };
  let sqlite = fileURLToPath(new URL("./t0.db", import.meta.url));
  let help = false;
  for (let i = 0; i < args.length; i++) {
    const [flag, inline] = args[i].split(/=(.*)/s);
    if (["--once", "--resume", "--replay", "--help", "-h"].includes(flag)) {
      if (inline !== undefined) throw new Error(`${flag} does not take a value`);
      if (flag === "--once") options.once = true;
      else if (flag === "--resume") options.resume = true;
      else if (flag === "--replay") options.replay = true;
      else help = true;
      continue;
    }
    if (!["--race-id", "--sqlite", "--serials", "--from", "--interval-ms"].includes(flag)) throw new Error(`Unknown option: ${flag}`);
    const value = inline ?? args[++i];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for ${flag}`);
    if (flag === "--race-id") options.raceId = value;
    if (flag === "--sqlite") sqlite = resolve(value);
    if (flag === "--from") {
      emitPlainDateTime(value);
      options.from = value;
    }
    if (flag === "--serials" || flag === "--interval-ms") {
      const values = value.split(",").map((part) => /^\d+$/.test(part) ? Number(part) : NaN);
      if (values.some((n) => !Number.isSafeInteger(n) || n <= 0)) throw new Error(`Invalid value for ${flag}`);
      if (flag === "--serials") options.serials = values;
      else {
        if (values.length !== 1) throw new Error("--interval-ms expects one integer");
        options.intervalMs = values[0];
      }
    }
  }
  if (!help && !options.raceId) throw new Error("--race-id is required");
  return { options, sqlite, help };
}

async function main() {
  const { options, sqlite, help } = parseArgs(process.argv.slice(2));
  if (help) {
    console.log(`Usage: node server/nt_emit_poll_v2.ts --race-id ID [options]
  --once                 Drain all available pages, then exit (default: keep polling)
  --resume               Resume checkpoints (now the default)
  --replay               Replay race history from the beginning
  --from YYYYMMDDHHMMSS  Replay from this server time (ISO dates/times also accepted)
  --serials N,N          Poll only these configured race timers
  --sqlite PATH          Local database (default: server/t0.db, independent of cwd)
  --interval-ms N        Pause between complete sweeps (default: 1000)

Default startup resumes saved progress. Live polls reread a 2-minute overlap.
Existing signals are deduplicated; --replay explicitly rereads race history.
Progress is NDJSON. Checkpoints: <sqlite>.emit-poll-v2.json.
Use one V2 process per database. This writes local SQLite only; it does not
discover timers, publish to R2, or change the website's Fetch timing data action.`);
    return;
  }
  if (!existsSync(sqlite)) throw new Error(`SQLite database does not exist: ${sqlite}`);
  const checkpoints = new FileCheckpoints(`${sqlite}.emit-poll-v2.json`);
  const storage = new SqliteStorage(sqlite);
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    await runV2(options, { storage, checkpoints, signal: controller.signal });
    if (controller.signal.aborted) process.exitCode = 130;
  } catch (error) {
    if (!controller.signal.aborted) throw error;
    process.exitCode = 130;
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    await storage.close();
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => {
    ndjson({ event: "fatal", error: String(error) }, console.error);
    process.exitCode = 1;
  });
}
