#!/usr/bin/env node
import "../helpers/temporal_polyfill.ts";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isValidRaceId } from "../api/auth.ts";
import { ndjson } from "../helpers/json.ts";
import { runStartDiscover } from "./emit_discover_starts.ts";
import { reduceRaceState } from "../timing/reduce_race.ts";
import { parseTimeSignal } from "../timing/signal_event.ts";
import {
  EMITTIMING_BASE_URL,
  emitTimingRowToIncident,
  type EmitTimingStatusRow,
  type EmitTimingTagRow,
  fetchEmitTimingStatus,
  fetchEmitTimingTags,
} from "../ingest/emit/emittiming_live.ts";
import { emitBaseV1 } from "../ingest/emit/incidents_api.ts";
import { DEFAULT_EMIT_OVERLAP_MS, raceEmitPollScope } from "../ingest/emit/time_cursor.ts";
import {
  createNodeEmitTransport,
  type EmitTransport,
  pollEmitIncidents,
  sleep,
} from "../ingest/emit/poller.ts";
import {
  computePassElapsedSec,
  guessAndApplyStationsToRace,
  inferStationRole,
  medianNumber,
  type StationObservation,
  type StationSplitMapping,
} from "../ingest/emit/station_guess.ts";
import { SqliteStorage } from "../storage/sqlite.ts";
import type { StorageBackend } from "../storage/types.ts";
import {
  buildTagBearerLookup,
  emitTimerSerials,
  processIncidentIntoSignals,
  recomputeRaceResults,
} from "../timing/engine.ts";
import { matchStartGateSignalsBatch } from "../timing/start_gate.ts";
import type { Race, Starter } from "../types.ts";
import {
  applyEnvSelection,
  type CliEnv,
  DEFAULT_D1,
  DEFAULT_SQLITE,
  matchEnvArg,
  queryRemoteD1,
} from "./remote_cf.ts";

export const HELP = `Usage: nt emit discover [race-id] [options]

Watch live Emit passes on emittiming.cloudapp.net and match them against a race
startlist's emiTag numbers (or explicit --tags) to discover active Emit station
serials (Y) and post codes (C), guess split-point assignments, and optionally
ingest passes from BOTH HTML (emittiming.cloudapp.net) and the Emit API
(api.emit.se) in real time. With an incomplete tag list, also use planned starts:
probe advertised stations using known tags at any race station, including
mass-start races with no start reader. Also match at least five distinct starts within +/-3s
(75% agreement), then trace shared tags in the same reset cycle. No athlete tag
assignments are made. Start discovery uses the race date; advertised stations
are scanned every 30s, with --poll updating matched stations at --interval.
Gate-only matches are reported as candidates, not automatically attached.

Options:
  --race, --race-id <id>   Race ID whose startlist to match (or positional)
  --match-starts          Use planned-start discovery even when tags exist
  --tags <t1,t2,...>       Extra or standalone emiTag numbers (repeatable)
  --serials <y1,y2,...>    Limit polling/filtering to specific station serials
  --since <YYYY-MM-DD>     Only match passes on/after this date (default: today;
                           race start date in planned-start mode)
  --all-dates              Disable --since date filter (show historical matches)
  --query-tags             Send POST N=... filter to tags.php (best for <=50 tags;
                           auto-enabled for standalone --tags <=50)
  --interval <ms>          Poll interval in watch mode (default: 3000)
  --max-polls <n>          Stop after N polls (default: unlimited unless --once)
  --once                   Run a single poll and print summary
  --no-status              Skip fetching status.php online station metadata
  --attach                 Immediately attach discovered Emit stations (via Emit
                           API) to local race.timers and map splits in race.groups
  --ingest                 Ingest matched passes into local storage (Emit API
                           records in planned-start mode)
  --poll                   Automatically poll api.emit.se for each discovered station
  --match-start-gate       Match BP start-gate pulses while --poll is active
  --live                   All-in-one: --attach --ingest --poll --match-start-gate
  --base-url <url>         Override emittiming URL (default: ${EMITTIMING_BASE_URL})
  --env <env>              Target environment for race lookup: local | production
  --d1 <name>              Cloudflare D1 database name for prod (default: nanotime)
  --sqlite <path>          Local SQLite DB path (default: server/t0.db)
  --json                   Stream NDJSON events (pass, station, summary)
  -h, --help               Show this help

Examples:
  nt emit discover 01m9zqa0b2t4059d5ynjw670w1 --live
  nt emit discover --race 01m9zqa0b2t4059d5ynjw670w1 --attach
  nt emit discover --tags 4233292 --all-dates --once
`;

export interface EmitDiscoverOpts {
  raceId?: string;
  tags: number[];
  serials: number[];
  since?: string;
  allDates: boolean;
  queryTags?: boolean;
  intervalMs: number;
  maxPolls?: number;
  once: boolean;
  includeStatus: boolean;
  attach: boolean;
  ingest: boolean;
  poll: boolean;
  matchStartGate: boolean;
  matchStarts?: boolean;
  baseUrl: string;
  env: CliEnv;
  sqlite: string;
  d1: string;
  asJson: boolean;
  help: boolean;
}

const parsePositiveIntList = (raw: string, flag: string): number[] => {
  const out: number[] = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (!/^\d+$/.test(trimmed)) {
      throw new Error(`Invalid integer "${trimmed}" for ${flag}`);
    }
    const n = Number(trimmed);
    if (!Number.isSafeInteger(n) || n <= 0) {
      throw new Error(`Invalid positive integer "${trimmed}" for ${flag}`);
    }
    out.push(n);
  }
  if (out.length === 0) {
    throw new Error(`Expected at least one integer for ${flag}`);
  }
  return out;
};

export const parseEmitDiscoverArgs = (argv: string[]): EmitDiscoverOpts => {
  let envSel: CliEnv | undefined;
  const opts: EmitDiscoverOpts = {
    tags: [],
    serials: [],
    allDates: false,
    intervalMs: 3000,
    once: false,
    includeStatus: true,
    attach: false,
    ingest: false,
    poll: false,
    matchStartGate: false,
    baseUrl: EMITTIMING_BASE_URL,
    env: "local",
    sqlite: DEFAULT_SQLITE,
    d1: DEFAULT_D1,
    asJson: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const envMatch = matchEnvArg(argv, i);
    if (envMatch) {
      envSel = applyEnvSelection(envSel, envMatch.env);
      i += envMatch.consumed - 1;
      continue;
    }
    switch (a) {
      case "-h":
      case "--help":
        opts.help = true;
        return opts;
      case "--race":
      case "--race-id": {
        const val = argv[++i];
        if (!val) throw new Error(`Missing value for ${a}`);
        opts.raceId = val;
        break;
      }
      case "--tag":
      case "--tags": {
        const val = argv[++i];
        if (!val) throw new Error(`Missing value for ${a}`);
        opts.tags.push(...parsePositiveIntList(val, a));
        break;
      }
      case "--serial":
      case "--serials": {
        const val = argv[++i];
        if (!val) throw new Error(`Missing value for ${a}`);
        opts.serials.push(...parsePositiveIntList(val, a));
        break;
      }
      case "--since": {
        const val = argv[++i];
        if (!val || !/^\d{4}-\d{2}-\d{2}/.test(val)) {
          throw new Error("--since must start with YYYY-MM-DD");
        }
        opts.since = val.slice(0, 10);
        break;
      }
      case "--match-starts":
        opts.matchStarts = true;
        break;
      case "--all-dates":
        opts.allDates = true;
        break;
      case "--query-tags":
        opts.queryTags = true;
        break;
      case "--no-query-tags":
        opts.queryTags = false;
        break;
      case "--interval": {
        const val = argv[++i];
        const n = Number(val);
        if (!val || !Number.isFinite(n) || n < 0) {
          throw new Error("Invalid --interval milliseconds");
        }
        opts.intervalMs = Math.round(n);
        break;
      }
      case "--max-polls": {
        const val = argv[++i];
        const n = Number(val);
        if (!val || !Number.isInteger(n) || n <= 0) {
          throw new Error("Invalid --max-polls positive integer");
        }
        opts.maxPolls = n;
        break;
      }
      case "--once":
        opts.once = true;
        break;
      case "--status":
        opts.includeStatus = true;
        break;
      case "--no-status":
        opts.includeStatus = false;
        break;
      case "--attach":
        opts.attach = true;
        break;
      case "--ingest":
        opts.ingest = true;
        break;
      case "--poll":
        opts.poll = true;
        break;
      case "--match-start-gate":
        opts.matchStartGate = true;
        break;
      case "--live":
        opts.attach = true;
        opts.ingest = true;
        opts.poll = true;
        opts.matchStartGate = true;
        break;
      case "--base-url": {
        const val = argv[++i];
        if (!val) throw new Error("Missing value for --base-url");
        opts.baseUrl = val;
        break;
      }
      case "--remote":
        envSel = applyEnvSelection(envSel, "production");
        break;
      case "--local":
        envSel = applyEnvSelection(envSel, "local");
        break;
      case "--d1": {
        const val = argv[++i];
        if (!val) throw new Error("Missing value for --d1");
        opts.d1 = val;
        break;
      }
      case "--sqlite":
      case "--sqlite-path": {
        const val = argv[++i];
        if (!val) throw new Error(`Missing value for ${a}`);
        opts.sqlite = val;
        break;
      }
      case "--json":
        opts.asJson = true;
        break;
      default:
        if (!a.startsWith("-") && !opts.raceId) {
          opts.raceId = a;
        } else {
          throw new Error(`Unknown option: ${a}`);
        }
    }
  }

  opts.env = envSel ?? "local";
  opts.tags = [...new Set(opts.tags)];
  opts.serials = [...new Set(opts.serials)];

  if (opts.raceId && !isValidRaceId(opts.raceId)) {
    throw new Error(`Invalid race ID: ${opts.raceId}`);
  }
  if (!opts.raceId && opts.tags.length === 0) {
    throw new Error("Provide a --race <id> and/or --tags <t1,t2,...>");
  }
  if (opts.matchStarts && !opts.raceId) throw new Error("--match-starts requires a race ID");
  const mutatesLocalRace = opts.attach || opts.ingest || opts.poll;
  if (mutatesLocalRace && !opts.raceId) {
    throw new Error("--attach / --ingest / --poll / --live requires --race <id>");
  }
  if (mutatesLocalRace && opts.env === "production") {
    throw new Error(
      "--attach / --ingest / --poll / --live only modifies local SQLite (omit --env=production)",
    );
  }

  return opts;
};

export interface TagOwner {
  tag: number;
  bib?: number;
  name: string;
  club?: string;
  cat?: string;
  startplanned?: string;
}

export interface DiscoveredStation {
  serial: number;
  code: number | null;
  role: "start" | "pass" | "finish";
  hits: number;
  uniqueAthletes: number;
  firstPassTime: string;
  lastPassTime: string;
  firstServerTime: string;
  lastServerTime: string;
  medianElapsedSec?: number | null;
  guessedSplit?: string;
  estimatedKm?: number | null;
  online?: boolean;
  tagsToday?: number;
  firmware?: string;
  samples: string[];
  evidence?: { basis: string; matches: number; considered?: number };
}

export interface EmitDiscoverSummary {
  raceId?: string;
  raceName?: string;
  watchedTags: number;
  matchedPasses: number;
  polls: number;
  attachedSerials: number[];
  htmlSignalsInserted: number;
  apiIncidentsInserted: number;
  apiSignalsInserted: number;
  apiGateSignalsInserted: number;
  apiPolledSerials: number[];
  stations: DiscoveredStation[];
  startDiscovery?: {
    knownTags: number;
    scheduledStarts: number; ambiguousStarts: number; scannedStations: number;
    incompleteStations: number[]; errors: string[];
    candidates: { serial: number; matches: number; considered: number; reason: string }[];
  };
}

export interface EmitDiscoverDeps {
  storage?: StorageBackend;
  fetchFn?: typeof fetch;
  emitTransport?: EmitTransport;
  sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
  today?: string;
  log?: (line: string) => void;
}

const formatOwnerLabel = (owner: TagOwner): string =>
  owner.bib !== undefined ? `#${owner.bib} ${owner.name}` : owner.name;

export const formatErrorDetail = (err: unknown): string => {
  if (!(err instanceof Error)) return String(err);
  const cause = (err as Error & { cause?: unknown }).cause;
  if (!cause) return err.message;
  if (cause instanceof Error) {
    const code = (cause as Error & { code?: string }).code;
    const detail = [code, cause.message].filter(Boolean).join(": ");
    return detail ? `${err.message} (${detail})` : err.message;
  }
  return `${err.message} (${String(cause)})`;
};

const formatElapsedMmSs = (sec: number | null | undefined): string => {
  if (sec === null || sec === undefined || !Number.isFinite(sec)) return "-";
  const neg = sec < 0 ? "-" : "";
  const total = Math.round(Math.abs(sec));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${neg}${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }
  return `${neg}${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
};

const extractStarterTags = (starter: Starter): number[] => {
  const raw = new Set<string>();
  for (const t of starter.tags ?? []) raw.add(String(t));
  if (starter.tag1) raw.add(String(starter.tag1));
  if (starter.tag2) raw.add(String(starter.tag2));
  const out: number[] = [];
  for (const s of raw) {
    const trimmed = s.trim();
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isSafeInteger(n) && n > 0) out.push(n);
    }
  }
  return out;
};

const loadRaceAndStarters = async (
  opts: EmitDiscoverOpts,
  externalStorage?: StorageBackend,
): Promise<{
  race?: Race;
  starters: Starter[];
  storage?: StorageBackend;
  ownsStorage: boolean;
}> => {
  if (!opts.raceId) {
    return { starters: [], ownsStorage: false };
  }

  if (opts.env === "production" && !externalStorage) {
    const safeId = opts.raceId.replace(/'/g, "''");
    const raceRows = queryRemoteD1<{ data: string }>(
      opts.d1,
      `SELECT data FROM races WHERE id = '${safeId}' LIMIT 1;`,
    );
    if (raceRows.length === 0) {
      throw new Error(`Race not found in D1 (${opts.d1}): ${opts.raceId}`);
    }
    const race = JSON.parse(raceRows[0].data) as Race;
    const athleteRows = queryRemoteD1<{ data: string }>(
      opts.d1,
      `SELECT data FROM race_athletes WHERE race_id = '${safeId}';`,
    );
    const initialStarters = athleteRows.map((r) => JSON.parse(r.data) as Starter);
    const eventRows = queryRemoteD1<{ data: string }>(opts.d1, `SELECT data FROM race_events WHERE race_id = '${safeId}';`);
    const events = eventRows.map(row => parseTimeSignal(JSON.parse(row.data)));
    const { athletes: starters } = reduceRaceState({ race, initialStarters, events, includeLiveEvents: false });
    return { race, starters, ownsStorage: false };
  }

  const storage = externalStorage ?? new SqliteStorage(resolve(opts.sqlite));
  const ownsStorage = !externalStorage;
  try {
    const race = await storage.getRace(opts.raceId);
    if (!race) {
      throw new Error(`Race not found: ${opts.raceId}`);
    }
    const [initialStarters, events] = await Promise.all([
      storage.listRaceAthletes(opts.raceId), storage.listRaceEvents(opts.raceId),
    ]);
    // Operator tag edits are immutable events, not edits to the imported startlist.
    const { athletes: starters } = reduceRaceState({ race, initialStarters, events, includeLiveEvents: false });
    return { race, starters, storage, ownsStorage };
  } catch (err) {
    if (ownsStorage) await storage.close();
    throw err;
  }
};

export const attachDiscoveredStationsToRace = async (
  storage: StorageBackend,
  race: Race,
  stations: readonly DiscoveredStation[],
): Promise<number[]> => {
  const observations: StationObservation[] = stations.map((st) => ({
    serial: st.serial,
    code: st.code,
    role: st.role,
    medianElapsedSec: st.medianElapsedSec ?? null,
    hits: st.hits,
    uniqueAthletes: st.uniqueAthletes,
  }));
  const applied = guessAndApplyStationsToRace(race, observations);
  if (applied.changed) {
    await storage.saveRace(applied.race);
  }
  return applied.attachedSerials;
};

const formatDateAndPassTime = (serverTime: string, passTime: string): string => {
  const day = /^\d{4}-\d{2}-\d{2}/.test(serverTime)
    ? serverTime.slice(0, 10)
    : "";
  if (day && passTime) return `${day} ${passTime}`;
  return serverTime || passTime || "-";
};

const formatSummaryTable = (summary: EmitDiscoverSummary): string => {
  if (summary.stations.length === 0) {
    return "No matching Emit stations discovered yet.";
  }
  const timeColWidth = 23;
  const splitColWidth = 18;
  const lines: string[] = [
    "",
    `Discovered ${summary.stations.length} Emit station(s) from ${summary.matchedPasses} matching pass(es):`,
    `${"SERIAL".padEnd(10)} | ${"CODE".padStart(4)} | ${"ROLE".padEnd(6)} | ${"SPLIT".padEnd(splitColWidth)} | ${"HITS".padStart(4)} | ${"ATH".padStart(3)} | ${"FIRST".padEnd(timeColWidth)} | ${"LAST".padEnd(timeColWidth)} | ${"STATUS".padEnd(7)} | SAMPLE`,
    `${"-".repeat(10)}-+-${"-".repeat(4)}-+-${"-".repeat(6)}-+-${"-".repeat(splitColWidth)}-+-${"-".repeat(4)}-+-${"-".repeat(3)}-+-${"-".repeat(timeColWidth)}-+-${"-".repeat(timeColWidth)}-+-${"-".repeat(7)}-+-${"-".repeat(28)}`,
  ];

  for (const s of summary.stations) {
    const status = s.online === true
      ? `on(${s.tagsToday ?? 0})`
      : s.online === false
      ? `off(${s.tagsToday ?? 0})`
      : "-";
    const first = formatDateAndPassTime(s.firstServerTime, s.firstPassTime);
    const last = formatDateAndPassTime(s.lastServerTime, s.lastPassTime);
    const med = formatElapsedMmSs(s.medianElapsedSec);
    const splitLabel = s.guessedSplit
      ? (med !== "-" ? `${s.guessedSplit} (${med})` : s.guessedSplit)
      : med;
    lines.push(
      `${String(s.serial).padEnd(10)} | ${String(s.code ?? "-").padStart(4)} | ${s.role.padEnd(6)} | ${splitLabel.slice(0, splitColWidth).padEnd(splitColWidth)} | ${String(s.hits).padStart(4)} | ${String(s.uniqueAthletes).padStart(3)} | ${first.padEnd(timeColWidth)} | ${last.padEnd(timeColWidth)} | ${status.padEnd(7)} | ${s.samples.join(", ")}`,
    );
  }

  if (summary.raceId) {
    const serialFlags = summary.stations
      .map((s) => `--emit-serial ${s.serial}`)
      .join(" ");
    lines.push(
      "",
      `Poll command:`,
      `  nt emit poll --race-id ${summary.raceId} ${serialFlags}`,
    );
  }
  if (summary.attachedSerials.length > 0) {
    lines.push(
      `Attached ${summary.attachedSerials.length} new station(s) to race ${summary.raceId} (via ${emitBaseV1}): ${summary.attachedSerials.join(", ")}`,
    );
  }
  if (
    summary.htmlSignalsInserted > 0 ||
    summary.apiIncidentsInserted > 0 ||
    summary.apiSignalsInserted > 0 ||
    summary.apiGateSignalsInserted > 0
  ) {
    lines.push(
      `Ingested: HTML +${summary.htmlSignalsInserted} tag signal(s) | Emit API +${summary.apiIncidentsInserted} incident(s), +${summary.apiSignalsInserted} tag, +${summary.apiGateSignalsInserted} gate`,
    );
  }
  return lines.join("\n");
};

export const runEmitDiscover = async (
  opts: EmitDiscoverOpts,
  deps: EmitDiscoverDeps = {},
): Promise<EmitDiscoverSummary> => {
  const fetchFn = deps.fetchFn ?? globalThis.fetch;
  const emitTransport = deps.emitTransport ?? createNodeEmitTransport({ fetchFn, sleepFn: deps.sleepFn });
  const sleepFn = deps.sleepFn ?? sleep;
  const log = deps.log ?? ((line: string) => console.log(line));
  const today = deps.today ?? Temporal.Now.plainDateISO().toString();
  const sinceDate = opts.allDates ? undefined : (opts.since ?? today);

  const loaded = await loadRaceAndStarters(opts, deps.storage);
  const { starters, storage, ownsStorage } = loaded;
  let currentRace: Race | undefined = loaded.race;
  const timeZone = currentRace?.active?.timeZone || "Europe/Oslo";

  try {
    const tagMap = new Map<number, TagOwner>();
    let startersWithTags = 0;

    for (const starter of starters) {
      const sTags = extractStarterTags(starter);
      if (sTags.length > 0) startersWithTags++;
      const name = `${starter.gn ?? ""} ${starter.fn ?? ""}`.trim() || starter.id;
      for (const tag of sTags) {
        if (!tagMap.has(tag)) {
          tagMap.set(tag, {
            tag,
            bib: starter.bib,
            name,
            club: starter.club,
            cat: starter.cat,
            startplanned: starter.startplanned,
          });
        }
      }
    }

    for (const tag of opts.tags) {
      if (!tagMap.has(tag)) {
        tagMap.set(tag, { tag, name: `tag ${tag}` });
      }
    }

    if (currentRace && (tagMap.size === 0 || startersWithTags < starters.length || opts.matchStarts)) {
      return await runStartDiscover(opts, deps, currentRace, starters, storage);
    }

    if (tagMap.size === 0) {
      throw new Error(
        `No numeric tags found${currentRace ? ` for race ${currentRace.id} (${starters.length} starters)` : ""}. Pass --tags <t1,t2,...> or enrich startlist tags first.`,
      );
    }

    const tagBearers = currentRace && storage && (opts.ingest || opts.poll)
      ? await buildTagBearerLookup(storage, currentRace.id)
      : undefined;

    const allWatchedTags = [...tagMap.keys()];
    const useQueryTags = opts.queryTags ??
      (!opts.raceId && allWatchedTags.length <= 50);

    if (!opts.asJson) {
      log(`Discovering Emit stations via ${opts.baseUrl}`);
      if (currentRace) {
        log(`  Race:   ${currentRace.id} (${currentRace.name})`);
        log(
          `  Tags:   ${tagMap.size} tag(s) across ${startersWithTags}/${starters.length} starters` +
            (opts.tags.length > 0 ? ` (+${opts.tags.length} manual)` : ""),
        );
      } else {
        log(`  Tags:   ${allWatchedTags.join(", ")}`);
      }
      const modeFlags = [
        useQueryTags
          ? `POST tags.php (N=${allWatchedTags.length} tag(s))`
          : "live global stream (GET tags.php)",
        opts.once ? "once" : `every ${opts.intervalMs} ms`,
        sinceDate ? `since ${sinceDate}` : "all dates",
        ...(opts.attach ? ["auto-attach"] : []),
        ...(opts.ingest ? ["html-ingest"] : []),
        ...(opts.poll ? [`api-poll(${emitBaseV1})`] : []),
      ];
      log(`  Mode:   ${modeFlags.join(", ")}`);
      if (useQueryTags && allWatchedTags.length > 50) {
        log(
          `  Note:   --query-tags with ${allWatchedTags.length} tags can be slow on emittiming's server; omit --query-tags for fast live stream matching.`,
        );
      }
    }

    const seenPasses = new Set<string>();
    const serialFilter = opts.serials.length > 0 ? new Set(opts.serials) : null;
    const statusBySerial = new Map<number, EmitTimingStatusRow>();

    interface StationAccum {
      serial: number;
      code: number | null;
      hits: number;
      athletes: Set<string>;
      samples: string[];
      elapsedSamples: number[];
      /** Per-athlete elapsed seconds at this station (debounced >=30s) for multi-lap split detection. */
      elapsedByOwner: Map<string, number[]>;
      firstPassTime: string;
      lastPassTime: string;
      firstServerTime: string;
      lastServerTime: string;
    }
    const stations = new Map<number, StationAccum>();
    const mappingBySerial = new Map<number, StationSplitMapping>();
    const attachedSerialSet = new Set<number>();

    let matchedPasses = 0;
    let polls = 0;
    let htmlSignalsInserted = 0;
    let apiIncidentsInserted = 0;
    let apiSignalsInserted = 0;
    let apiGateSignalsInserted = 0;
    const maxPolls = opts.once ? 1 : opts.maxPolls;

    // Serialized write queue so concurrent HTML ingest, live attach, and Emit API
    // pollers never contend on SQLite writes or race metadata updates.
    let workChain: Promise<void> = Promise.resolve();
    const enqueueWork = <T>(fn: () => Promise<T>): Promise<T> => {
      const next = workChain.then(fn, fn);
      workChain = next.then(() => undefined, () => undefined);
      return next;
    };

    const buildObservations = (): StationObservation[] => {
      const out: StationObservation[] = [];
      for (const acc of stations.values()) {
        const stInfo = statusBySerial.get(acc.serial);
        const code = acc.code ?? stInfo?.code ?? null;
        const baseRole = inferStationRole(code, medianNumber(acc.elapsedSamples));

        // For pass stations passed on multiple laps (e.g. 2x5km), emit one
        // observation per lap index so the same serial maps to each lap's split.
        const lapBuckets: number[][] = [];
        if (baseRole === "pass") {
          for (const times of acc.elapsedByOwner.values()) {
            const sorted = [...times].sort((a, b) => a - b);
            sorted.forEach((sec, lapIdx) => {
              if (!lapBuckets[lapIdx]) lapBuckets[lapIdx] = [];
              lapBuckets[lapIdx].push(sec);
            });
          }
        }

        if (lapBuckets.length > 1) {
          lapBuckets.forEach((bucket, lapIdx) => {
            out.push({
              serial: acc.serial,
              code,
              role: baseRole,
              lap: lapIdx,
              medianElapsedSec: medianNumber(bucket),
              hits: bucket.length,
              uniqueAthletes: bucket.length,
            });
          });
        } else {
          const med = lapBuckets.length === 1
            ? medianNumber(lapBuckets[0])
            : medianNumber(acc.elapsedSamples);
          out.push({
            serial: acc.serial,
            code,
            role: inferStationRole(code, med),
            lap: 0,
            medianElapsedSec: med,
            hits: acc.hits,
            uniqueAthletes: acc.athletes.size,
          });
        }
      }
      return out;
    };

    // Background Emit API pollers (one per discovered/existing Emit serial)
    const pollerAbort = new AbortController();
    const onExternalAbort = () => pollerAbort.abort();
    if (deps.signal) {
      if (deps.signal.aborted) pollerAbort.abort();
      else deps.signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    const polledSerials = new Set<number>();
    const activePollTasks: Promise<void>[] = [];

    let raceMinDate = sinceDate;
    if (!raceMinDate && currentRace?.active?.from) {
      try {
        raceMinDate = Temporal.ZonedDateTime.from(String(currentRace.active.from))
          .withTimeZone(timeZone)
          .toPlainDate()
          .toString();
      } catch {
        // ignore unparseable active.from
      }
    }

    const startApiPollerForSerial = (serial: number) => {
      if (!opts.poll || !currentRace || !storage) return;
      if (polledSerials.has(serial)) return;
      polledSerials.add(serial);
      const from = raceMinDate ?? Temporal.ZonedDateTime.from(String(currentRace.active.from))
        .withTimeZone(timeZone).toPlainDate().toString();
      const until = Temporal.ZonedDateTime.from(String(currentRace.active.until))
        .withTimeZone(timeZone).toPlainDate().toString();

      const pollOnceOnly = opts.once || maxPolls !== undefined;
      if (!opts.asJson) {
        log(`  [api] starting ${emitBaseV1}/incidents/${serial}${pollOnceOnly ? " (once)" : ""}`);
      }

      const task = pollEmitIncidents({
        serial,
        storage,
        transport: emitTransport,
        from, maxDate: until,
        checkpointScope: JSON.stringify(["emit-discover-v1", currentRace.id, from, until]),
        saveCheckpoint: true, resumeFromCheckpoint: true,
        timeOverlapMs: DEFAULT_EMIT_OVERLAP_MS,
        once: pollOnceOnly,
        initialWaitMs: Math.max(500, opts.intervalMs),
        maxWaitMs: Math.max(5000, opts.intervalMs * 4),
        signal: pollerAbort.signal,
        sleepFn,
        onError: (err) => {
          if (pollerAbort.signal.aborted) return;
          if (!opts.asJson) {
            log(`  [api warn Y=${serial}] ${formatErrorDetail(err)}`);
          }
        },
        onIncident: ({ incident, inserted: incInserted }) =>
          enqueueWork(async () => {
            if (incInserted) apiIncidentsInserted++;
            if (!currentRace || !storage) return;
            const outcome = await processIncidentIntoSignals({
              race: currentRace,
              incident,
              storage,
              tagBearers,
            });
            if (outcome.kind === "tag" && outcome.inserted) {
              apiSignalsInserted++;
            } else if (outcome.kind === "gate" && outcome.inserted) {
              apiGateSignalsInserted++;
              if (opts.matchStartGate) {
                const batch = await matchStartGateSignalsBatch({
                  race: currentRace,
                  storage,
                  signals: [outcome.signal],
                });
                for (const item of batch.results) {
                  if (
                    item.outcome.status === "matched" &&
                    item.outcome.starter &&
                    tagBearers
                  ) {
                    const updatedStarter = item.outcome.starter;
                    for (const tag of new Set(updatedStarter.tags ?? [])) {
                      const list = tagBearers.get(String(tag));
                      if (list) {
                        const idx = list.findIndex((a) => a.id === updatedStarter.id);
                        if (idx >= 0) list[idx] = updatedStarter;
                      }
                    }
                  }
                }
              }
            }
          }),
      })
        .then(() => undefined)
        .catch((err) => {
          if (pollerAbort.signal.aborted) return;
          if (!opts.asJson) {
            log(
              `  [api err Y=${serial}] ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        });

      activePollTasks.push(task);
    };

    const syncRaceAndPollers = async () => {
      const observations = buildObservations();
      if (observations.length === 0) return;

      if (currentRace) {
        const applied = guessAndApplyStationsToRace(currentRace, observations);
        for (const m of applied.mappings) {
          mappingBySerial.set(m.serial, m);
        }

        if (opts.attach && storage && applied.changed) {
          await enqueueWork(async () => {
            if (!currentRace) return;
            const latest = guessAndApplyStationsToRace(
              currentRace,
              buildObservations(),
            );
            for (const m of latest.mappings) {
              mappingBySerial.set(m.serial, m);
            }
            if (!latest.changed) return;
            currentRace = latest.race;
            await storage.saveRace(currentRace);
            for (const s of latest.attachedSerials) {
              attachedSerialSet.add(s);
            }
            if (!opts.asJson) {
              for (const m of latest.mappings) {
                const med = formatElapsedMmSs(m.medianElapsedSec);
                log(
                  `  [attach] Y=${m.serial} (C${m.code}) -> ${m.name} [${m.role}${med !== "-" ? `, med ${med}` : ""}] via ${m.via}`,
                );
              }
            }
            if (opts.ingest || opts.poll) {
              await recomputeRaceResults(currentRace, storage);
            }
          });
        }

        if (opts.poll) {
          for (const obs of observations) {
            startApiPollerForSerial(obs.serial);
          }
        }
      }
    };

    const refreshStatus = async () => {
      if (!opts.includeStatus) return;
      try {
        const rows = await fetchEmitTimingStatus({
          serials: opts.serials.length > 0 ? opts.serials : undefined,
          baseUrl: opts.baseUrl,
          fetchFn,
          signal: deps.signal,
        });
        for (const row of rows) {
          statusBySerial.set(row.serial, row);
        }
      } catch (err) {
        if (deps.signal?.aborted) return;
        if (!opts.asJson) {
          log(`  [warn] status.php failed: ${formatErrorDetail(err)}`);
        }
      }
    };

    const recordPass = async (row: EmitTimingTagRow): Promise<boolean> => {
      if (serialFilter && !serialFilter.has(row.serial)) return false;
      const owner = tagMap.get(row.tag);
      if (!owner) return false;

      const day = row.serverTime.slice(0, 10);
      if (sinceDate && day && day < sinceDate) return false;

      const passKey = `${row.serial}:${row.tag}:${row.passTime}:${row.seq ?? ""}:${row.serverTime}`;
      if (seenPasses.has(passKey)) return false;
      seenPasses.add(passKey);
      matchedPasses++;

      const ownerLabel = formatOwnerLabel(owner);
      const isNewStation = !stations.has(row.serial);
      let acc = stations.get(row.serial);
      if (!acc) {
        acc = {
          serial: row.serial,
          code: row.code,
          hits: 0,
          athletes: new Set(),
          samples: [],
          elapsedSamples: [],
          elapsedByOwner: new Map(),
          firstPassTime: row.passTime,
          lastPassTime: row.passTime,
          firstServerTime: row.serverTime,
          lastServerTime: row.serverTime,
        };
        stations.set(row.serial, acc);
      }

      acc.hits++;
      if (acc.code === null && row.code !== null) acc.code = row.code;
      if (!acc.athletes.has(ownerLabel)) {
        acc.athletes.add(ownerLabel);
        if (acc.samples.length < 3) acc.samples.push(ownerLabel);
      }
      const elapsedSec = computePassElapsedSec(
        row.passTime,
        row.serverTime,
        owner.startplanned,
        timeZone,
      );
      if (elapsedSec !== null) {
        acc.elapsedSamples.push(elapsedSec);
        const ownerTimes = acc.elapsedByOwner.get(ownerLabel) ?? [];
        if (!ownerTimes.some((prev) => Math.abs(prev - elapsedSec) < 30)) {
          ownerTimes.push(elapsedSec);
          acc.elapsedByOwner.set(ownerLabel, ownerTimes);
        }
      }
      if (
        row.serverTime &&
        (!acc.firstServerTime || row.serverTime < acc.firstServerTime)
      ) {
        acc.firstServerTime = row.serverTime;
        acc.firstPassTime = row.passTime;
      }
      if (
        row.serverTime &&
        (!acc.lastServerTime || row.serverTime > acc.lastServerTime)
      ) {
        acc.lastServerTime = row.serverTime;
        acc.lastPassTime = row.passTime;
      }

      const stInfo = statusBySerial.get(row.serial);
      const code = row.code ?? stInfo?.code ?? acc.code;
      if (acc.code === null && code !== null) acc.code = code;

      if (opts.ingest && currentRace && storage) {
        const incident = emitTimingRowToIncident(row);
        if (incident) {
          await enqueueWork(async () => {
            if (!currentRace) return;
            const outcome = await processIncidentIntoSignals({
              race: currentRace,
              incident,
              storage,
              tagBearers,
            });
            if (outcome.kind === "tag" && outcome.inserted) {
              htmlSignalsInserted++;
            }
          });
        }
      }

      if (opts.asJson) {
        if (isNewStation) {
          ndjson({
            kind: "station",
            serial: row.serial,
            code,
            role: inferStationRole(code, medianNumber(acc.elapsedSamples)),
            online: stInfo?.online,
            tagsToday: stInfo?.tagsToday,
            firstPassTime: row.passTime,
            serverTime: row.serverTime,
          });
        }
        ndjson({
          kind: "pass",
          serial: row.serial,
          code,
          tag: row.tag,
          bib: owner.bib ?? null,
          name: owner.name,
          passTime: row.passTime,
          serverTime: row.serverTime,
          seq: row.seq,
        });
      } else {
        const prefix = isNewStation
          ? `[NEW Y=${row.serial} C=${code ?? "?"}]`
          : ` pass Y=${row.serial} C=${code ?? "?"} `;
        const tagSuffix = ownerLabel === `tag ${row.tag}` ? "" : ` (tag ${row.tag})`;
        const elapsedSuffix = elapsedSec !== null
          ? ` (+${formatElapsedMmSs(elapsedSec)})`
          : "";
        log(
          `${prefix}  ${row.passTime.padEnd(12)}  ${ownerLabel}${tagSuffix}${elapsedSuffix}  [${row.serverTime}]`,
        );
      }

      return true;
    };

    // Start Emit API pollers immediately for any Emit stations already attached to race
    if (opts.poll && currentRace) {
      for (const existingSerial of emitTimerSerials(currentRace)) {
        startApiPollerForSerial(existingSerial);
      }
    }

    await refreshStatus();

    let consecutiveErrors = 0;
    const maxBackoffMs = Math.max(30_000, opts.intervalMs * 8);

    try {
      while (!deps.signal?.aborted) {
        polls++;
        let hadNewMatches = false;
        let waitMs = opts.intervalMs;
        try {
          const rows = await fetchEmitTimingTags({
            tags: useQueryTags ? allWatchedTags : undefined,
            serials: opts.serials.length > 0 ? opts.serials : undefined,
            baseUrl: opts.baseUrl,
            fetchFn,
            signal: deps.signal,
          });
          if (consecutiveErrors > 0) {
            if (!opts.asJson) {
              log(
                `  [ok] poll #${polls} recovered after ${consecutiveErrors} failed poll(s)`,
              );
            }
            consecutiveErrors = 0;
          }
          // Process oldest -> newest within the page so live stream reads chronologically
          for (let i = rows.length - 1; i >= 0; i--) {
            if (await recordPass(rows[i])) {
              hadNewMatches = true;
            }
          }
          if (hadNewMatches) {
            await syncRaceAndPollers();
          }
          if (polls > 1 && polls % 10 === 0) {
            await refreshStatus();
          }
        } catch (err) {
          if (deps.signal?.aborted) break;
          consecutiveErrors++;
          const base = Math.max(opts.intervalMs, 1000);
          waitMs = opts.intervalMs === 0
            ? 0
            : Math.min(maxBackoffMs, base * 2 ** Math.min(consecutiveErrors - 1, 5));
          if (!opts.asJson) {
            const backoffNote = waitMs > opts.intervalMs
              ? ` — backing off ${Math.round(waitMs / 1000)}s`
              : "";
            log(
              `  [warn] poll #${polls} failed: ${formatErrorDetail(err)}${backoffNote}`,
            );
          }
        }

        if (maxPolls !== undefined && polls >= maxPolls) break;
        await sleepFn(waitMs, deps.signal);
      }
    } finally {
      const pollOnceOnly = opts.once || maxPolls !== undefined;
      if (!pollOnceOnly) {
        pollerAbort.abort();
      }
      if (activePollTasks.length > 0) {
        await Promise.allSettled(activePollTasks);
      }
      await workChain;
      if (deps.signal) {
        deps.signal.removeEventListener("abort", onExternalAbort);
      }
    }

    // Finalize guessed mappings (even when --attach wasn't passed, so summary displays guessed splits)
    const finalObservations = buildObservations();
    if (currentRace && finalObservations.length > 0) {
      const finalGuess = guessAndApplyStationsToRace(
        currentRace,
        finalObservations,
      );
      for (const m of finalGuess.mappings) {
        mappingBySerial.set(m.serial, m);
      }
    }

    const discoveredList: DiscoveredStation[] = [...stations.values()]
      .map((acc) => {
        const stInfo = statusBySerial.get(acc.serial);
        const code = acc.code ?? stInfo?.code ?? null;
        const med = medianNumber(acc.elapsedSamples);
        const mapped = mappingBySerial.get(acc.serial);
        return {
          serial: acc.serial,
          code,
          role: mapped?.role ?? inferStationRole(code, med),
          hits: acc.hits,
          uniqueAthletes: acc.athletes.size,
          firstPassTime: acc.firstPassTime,
          lastPassTime: acc.lastPassTime,
          firstServerTime: acc.firstServerTime,
          lastServerTime: acc.lastServerTime,
          medianElapsedSec: med,
          ...(mapped ? { guessedSplit: mapped.name, estimatedKm: mapped.estimatedKm } : {}),
          ...(stInfo
            ? {
              online: stInfo.online,
              tagsToday: stInfo.tagsToday,
              firmware: stInfo.firmware,
            }
            : {}),
          samples: acc.samples,
        };
      })
      .sort(
        (a, b) =>
          a.firstServerTime.localeCompare(b.firstServerTime) ||
          a.serial - b.serial,
      );

    const summary: EmitDiscoverSummary = {
      raceId: currentRace?.id,
      raceName: currentRace?.name,
      watchedTags: tagMap.size,
      matchedPasses,
      polls,
      attachedSerials: [...attachedSerialSet],
      htmlSignalsInserted,
      apiIncidentsInserted,
      apiSignalsInserted,
      apiGateSignalsInserted,
      apiPolledSerials: [...polledSerials],
      stations: discoveredList,
    };

    if (opts.asJson) {
      ndjson({ kind: "summary", ...summary });
    } else {
      log(formatSummaryTable(summary));
    }

    return summary;
  } finally {
    if (ownsStorage && storage) {
      await storage.close();
    }
  }
};

const main = async () => {
  const opts = parseEmitDiscoverArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(HELP);
    process.exit(0);
  }

  const ac = new AbortController();
  const onStop = () => ac.abort();
  process.once("SIGINT", onStop);
  process.once("SIGTERM", onStop);

  try {
    await runEmitDiscover(opts, { signal: ac.signal });
  } finally {
    process.off("SIGINT", onStop);
    process.off("SIGTERM", onStop);
  }
};

const isDirectRun = () =>
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectRun()) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
