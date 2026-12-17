#!/usr/bin/env node
import "../helpers/temporal_polyfill.ts";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ndjson } from "../helpers/json.ts";
import {
  EMITTIMING_BASE_URL,
  type EmitTimingStatusRow,
  type EmitTimingTagRow,
  fetchEmitTimingStatus,
  fetchEmitTimingTags,
} from "../ingest/emit/emittiming_live.ts";
import { emitBaseV1 } from "../ingest/emit/incidents_api.ts";
import { sleep } from "../ingest/emit/poller.ts";
import { SqliteStorage } from "../storage/sqlite.ts";
import type { StorageBackend } from "../storage/types.ts";
import type { EmitStation, Race, Starter } from "../types.ts";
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
serials (Y) and post codes (C) in real time.

Options:
  --race, --race-id <id>   Race ID whose startlist tags to match (or positional)
  --tags <t1,t2,...>       Extra or standalone emiTag numbers (repeatable)
  --serials <y1,y2,...>    Limit polling/filtering to specific station serials
  --since <YYYY-MM-DD>     Only match passes on/after this date (default: today)
  --all-dates              Disable --since date filter (show historical matches)
  --query-tags             Send POST N=... filter to tags.php (best for <=50 tags;
                           auto-enabled for standalone --tags <=50)
  --interval <ms>          Poll interval in watch mode (default: 3000)
  --max-polls <n>          Stop after N polls (default: unlimited unless --once)
  --once                   Run a single poll and print summary
  --no-status              Skip fetching status.php online station metadata
  --attach                 Merge discovered Emit stations into local race.timers
  --base-url <url>         Override emittiming URL (default: ${EMITTIMING_BASE_URL})
  --env <env>              Target environment for race lookup: local | production
  --d1 <name>              Cloudflare D1 database name for prod (default: nanotime)
  --sqlite <path>          Local SQLite DB path (default: server/t0.db)
  --json                   Stream NDJSON events (pass, station, summary)
  -h, --help               Show this help

Examples:
  nt emit discover 01m9zqa0b2t4059d5ynjw670w1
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

  if (!opts.raceId && opts.tags.length === 0) {
    throw new Error("Provide a --race <id> and/or --tags <t1,t2,...>");
  }
  if (opts.attach && !opts.raceId) {
    throw new Error("--attach requires --race <id>");
  }
  if (opts.attach && opts.env === "production") {
    throw new Error("--attach only modifies local SQLite (omit --env=production)");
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
  role: "finish" | "pass";
  hits: number;
  uniqueAthletes: number;
  firstPassTime: string;
  lastPassTime: string;
  firstServerTime: string;
  lastServerTime: string;
  online?: boolean;
  tagsToday?: number;
  firmware?: string;
  samples: string[];
}

export interface EmitDiscoverSummary {
  raceId?: string;
  raceName?: string;
  watchedTags: number;
  matchedPasses: number;
  polls: number;
  attachedSerials: number[];
  stations: DiscoveredStation[];
}

export interface EmitDiscoverDeps {
  storage?: StorageBackend;
  fetchFn?: typeof fetch;
  sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
  today?: string;
  log?: (line: string) => void;
}

const inferStationRole = (code: number | null): "finish" | "pass" =>
  code === 248 || code === 250 ? "finish" : "pass";

const formatOwnerLabel = (owner: TagOwner): string =>
  owner.bib !== undefined ? `#${owner.bib} ${owner.name}` : owner.name;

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
    const starters = athleteRows.map((r) => JSON.parse(r.data) as Starter);
    return { race, starters, ownsStorage: false };
  }

  const storage = externalStorage ?? new SqliteStorage(resolve(opts.sqlite));
  const ownsStorage = !externalStorage;
  try {
    const race = await storage.getRace(opts.raceId);
    if (!race) {
      throw new Error(`Race not found: ${opts.raceId}`);
    }
    const starters = await storage.listRaceAthletes(opts.raceId);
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
  const existingSerials = new Set<number>();
  const existingIds = new Set<string>();
  for (const t of race.timers ?? []) {
    existingIds.add(t.id);
    if ("serial" in t && typeof (t as EmitStation).serial === "number") {
      existingSerials.add((t as EmitStation).serial);
    }
  }

  const added: number[] = [];
  const nextTimers = [...(race.timers ?? [])];

  for (const st of stations) {
    if (existingSerials.has(st.serial) || existingIds.has(String(st.serial))) {
      continue;
    }
    const code = st.code ?? 0;
    const role = inferStationRole(st.code);
    const timer: EmitStation = {
      id: String(st.serial),
      type: "emit",
      name: role === "finish" ? "Mål" : `Emit ${st.serial} (C${code})`,
      serial: st.serial,
      code,
      role,
      via: emitBaseV1,
      ...(role === "finish" ? { required: true } : {}),
    };
    nextTimers.push(timer);
    existingSerials.add(st.serial);
    added.push(st.serial);
  }

  if (added.length > 0) {
    await storage.saveRace({ ...race, timers: nextTimers });
  }
  return added;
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
  const lines: string[] = [
    "",
    `Discovered ${summary.stations.length} Emit station(s) from ${summary.matchedPasses} matching pass(es):`,
    `${"SERIAL".padEnd(10)} | ${"CODE".padStart(4)} | ${"ROLE".padEnd(6)} | ${"HITS".padStart(4)} | ${"ATH".padStart(3)} | ${"FIRST".padEnd(timeColWidth)} | ${"LAST".padEnd(timeColWidth)} | ${"STATUS".padEnd(7)} | SAMPLE`,
    `${"-".repeat(10)}-+-${"-".repeat(4)}-+-${"-".repeat(6)}-+-${"-".repeat(4)}-+-${"-".repeat(3)}-+-${"-".repeat(timeColWidth)}-+-${"-".repeat(timeColWidth)}-+-${"-".repeat(7)}-+-${"-".repeat(28)}`,
  ];

  for (const s of summary.stations) {
    const status = s.online === true
      ? `on(${s.tagsToday ?? 0})`
      : s.online === false
      ? `off(${s.tagsToday ?? 0})`
      : "-";
    const first = formatDateAndPassTime(s.firstServerTime, s.firstPassTime);
    const last = formatDateAndPassTime(s.lastServerTime, s.lastPassTime);
    lines.push(
      `${String(s.serial).padEnd(10)} | ${String(s.code ?? "-").padStart(4)} | ${s.role.padEnd(6)} | ${String(s.hits).padStart(4)} | ${String(s.uniqueAthletes).padStart(3)} | ${first.padEnd(timeColWidth)} | ${last.padEnd(timeColWidth)} | ${status.padEnd(7)} | ${s.samples.join(", ")}`,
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
      `Attached ${summary.attachedSerials.length} new station(s) to race ${summary.raceId}: ${summary.attachedSerials.join(", ")}`,
    );
  }
  return lines.join("\n");
};

export const runEmitDiscover = async (
  opts: EmitDiscoverOpts,
  deps: EmitDiscoverDeps = {},
): Promise<EmitDiscoverSummary> => {
  const fetchFn = deps.fetchFn ?? globalThis.fetch;
  const sleepFn = deps.sleepFn ?? sleep;
  const log = deps.log ?? ((line: string) => console.log(line));
  const today = deps.today ?? Temporal.Now.plainDateISO().toString();
  const sinceDate = opts.allDates ? undefined : (opts.since ?? today);

  const loaded = await loadRaceAndStarters(opts, deps.storage);
  const { race, starters, storage, ownsStorage } = loaded;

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

    if (tagMap.size === 0) {
      throw new Error(
        `No numeric tags found${race ? ` for race ${race.id} (${starters.length} starters)` : ""}. Pass --tags <t1,t2,...> or enrich startlist tags first.`,
      );
    }

    const allWatchedTags = [...tagMap.keys()];
    const useQueryTags = opts.queryTags ??
      (!opts.raceId && allWatchedTags.length <= 50);

    if (!opts.asJson) {
      log(`Discovering Emit stations via ${opts.baseUrl}`);
      if (race) {
        log(`  Race:   ${race.id} (${race.name})`);
        log(
          `  Tags:   ${tagMap.size} tag(s) across ${startersWithTags}/${starters.length} starters` +
            (opts.tags.length > 0 ? ` (+${opts.tags.length} manual)` : ""),
        );
      } else {
        log(`  Tags:   ${allWatchedTags.join(", ")}`);
      }
      log(
        `  Mode:   ${
          useQueryTags
            ? `POST tags.php (N=${allWatchedTags.length} tag(s))`
            : "live global stream (GET tags.php)"
        }${opts.once ? ", once" : `, every ${opts.intervalMs} ms`}${
          sinceDate ? `, since ${sinceDate}` : ", all dates"
        }`,
      );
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
      firstPassTime: string;
      lastPassTime: string;
      firstServerTime: string;
      lastServerTime: string;
    }
    const stations = new Map<number, StationAccum>();

    let matchedPasses = 0;
    let polls = 0;
    const maxPolls = opts.once ? 1 : opts.maxPolls;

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
          log(
            `  [warn] status.php failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    };

    const recordPass = (row: EmitTimingTagRow) => {
      if (serialFilter && !serialFilter.has(row.serial)) return;
      const owner = tagMap.get(row.tag);
      if (!owner) return;

      const day = row.serverTime.slice(0, 10);
      if (sinceDate && day && day < sinceDate) return;

      const passKey = `${row.serial}:${row.tag}:${row.passTime}:${row.seq ?? ""}:${row.serverTime}`;
      if (seenPasses.has(passKey)) return;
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

      if (opts.asJson) {
        if (isNewStation) {
          ndjson({
            kind: "station",
            serial: row.serial,
            code,
            role: inferStationRole(code),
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
        log(
          `${prefix}  ${row.passTime.padEnd(12)}  ${ownerLabel}${tagSuffix}  [${row.serverTime}]`,
        );
      }
    };

    await refreshStatus();

    while (!deps.signal?.aborted) {
      polls++;
      try {
        const rows = await fetchEmitTimingTags({
          tags: useQueryTags ? allWatchedTags : undefined,
          serials: opts.serials.length > 0 ? opts.serials : undefined,
          baseUrl: opts.baseUrl,
          fetchFn,
          signal: deps.signal,
        });
        // Process oldest -> newest within the page so live stream reads chronologically
        for (let i = rows.length - 1; i >= 0; i--) {
          recordPass(rows[i]);
        }
        if (polls > 1 && polls % 10 === 0) {
          await refreshStatus();
        }
      } catch (err) {
        if (deps.signal?.aborted) break;
        if (!opts.asJson) {
          log(
            `  [warn] poll #${polls} failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      if (maxPolls !== undefined && polls >= maxPolls) break;
      await sleepFn(opts.intervalMs, deps.signal);
    }

    const discoveredList: DiscoveredStation[] = [...stations.values()]
      .map((acc) => {
        const stInfo = statusBySerial.get(acc.serial);
        const code = acc.code ?? stInfo?.code ?? null;
        return {
          serial: acc.serial,
          code,
          role: inferStationRole(code),
          hits: acc.hits,
          uniqueAthletes: acc.athletes.size,
          firstPassTime: acc.firstPassTime,
          lastPassTime: acc.lastPassTime,
          firstServerTime: acc.firstServerTime,
          lastServerTime: acc.lastServerTime,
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

    let attachedSerials: number[] = [];
    if (opts.attach && race && storage && discoveredList.length > 0) {
      attachedSerials = await attachDiscoveredStationsToRace(
        storage,
        race,
        discoveredList,
      );
    }

    const summary: EmitDiscoverSummary = {
      raceId: race?.id,
      raceName: race?.name,
      watchedTags: tagMap.size,
      matchedPasses,
      polls,
      attachedSerials,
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
