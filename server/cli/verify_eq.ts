import "../helpers/temporal_polyfill.ts";
import { ndjson } from "../helpers/json.ts";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import type { TimeSignal } from "../kv/time_signal.ts";
import { createStorage, type StorageKind } from "../storage/factory.ts";
import type { RaceResultRecord, StorageBackend } from "../storage/types.ts";
import { computeAthleteResult } from "../timing/engine.ts";
import { findTodaysActiveRaces } from "./poll_race.ts";
import {
  compareNanotimeVsEq,
  type EqResultsSource,
  type EqVerifyReport,
  FetchEqResultsSource,
  formatVerifyReport,
  parseEqResultsPayload,
} from "../timing/eq_verify.ts";

export interface VerifyCliConfig {
  raceId?: string;
  eqEventId?: number;
  eqFixture?: string;
  storage: StorageKind;
  kvPath?: string;
  sqlitePath?: string;
  toleranceMs: number;
  resolutionMs?: number;
  json: boolean;
  strict: boolean;
  all?: boolean;
  help: boolean;
}

export interface VerifyCliDeps {
  storage?: StorageBackend;
  eqResultsSource?: EqResultsSource;
  readTextFile?: (path: string) => Promise<string>;
  log?: (line: string) => void;
}

export interface VerifyCliResult {
  exitCode: number;
  help?: boolean;
  report?: EqVerifyReport;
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
  if (norm === "") return undefined;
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
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`Invalid non-negative number for ${flag}: "${raw}"`);
  }
  return n;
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

export const formatVerifyCliHelp = (): string =>
  `T0 EQ Timing Verification CLI

Usage:
  node cli/verify_eq.ts --race-id <id> (--eq-event <id> | --eq-fixture <path>) [options]

Options:
  --race-id <id>          Nanotime race ID in storage (env: T0_RACE_ID)
  --eq-event <id>         EQ Timing event ID to fetch results from (env: T0_EQ_EVENT_ID)
  --eq-fixture <path>     Local JSON fixture file of EQ results (env: T0_EQ_FIXTURE)
  --storage <kind>        Storage backend: sqlite | memory | deno-kv | both (default: sqlite, env: T0_STORAGE)
  --kv-path <path>        Deno KV database path (env: T0_KV_PATH)
  --sqlite-path <path>    SQLite database path (env: T0_SQLITE_PATH)
  --tolerance-ms <ms>     Allowed timing difference in ms (default: 1000, env: T0_VERIFY_TOLERANCE_MS)
  --resolution-ms <ms>    Truncate both Nanotime & EQ times to this resolution in ms (default: race.timing.resolutionMs or 1, env: T0_VERIFY_RESOLUTION_MS)
  --all                   Show all rows (default shows only mismatches and missing rows, env: T0_VERIFY_ALL)
  --json                  Output NDJSON (one comparison row per line, env: T0_VERIFY_JSON)
  --strict                Exit non-zero if mismatched or missing rows exist (env: T0_VERIFY_STRICT)
  -h, --help              Show this help text
`;

export const parseVerifyCliArgs = (
  args: string[],
  env: Record<string, string | undefined> = readEnvDefault(),
): VerifyCliConfig => {
  const hasExplicitTolerance = Boolean(env.T0_VERIFY_TOLERANCE_MS?.trim());
  let explicitToleranceFlag = hasExplicitTolerance;
  const config: VerifyCliConfig = {
    raceId: env.T0_RACE_ID?.trim() || undefined,
    eqEventId: env.T0_EQ_EVENT_ID?.trim()
      ? parseIntStrict(env.T0_EQ_EVENT_ID, "T0_EQ_EVENT_ID")
      : undefined,
    eqFixture: env.T0_EQ_FIXTURE?.trim() || undefined,
    storage: env.T0_STORAGE?.trim()
      ? parseStorageKind(env.T0_STORAGE, "T0_STORAGE")
      : defaultCliStorageKind(),
    kvPath: env.T0_KV_PATH?.trim() || undefined,
    sqlitePath: env.T0_SQLITE_PATH?.trim() || undefined,
    toleranceMs: hasExplicitTolerance
      ? parseNumberStrict(env.T0_VERIFY_TOLERANCE_MS!, "T0_VERIFY_TOLERANCE_MS")
      : 1000,
    resolutionMs: env.T0_VERIFY_RESOLUTION_MS?.trim()
      ? parseNumberStrict(
        env.T0_VERIFY_RESOLUTION_MS,
        "T0_VERIFY_RESOLUTION_MS",
      )
      : undefined,
    json: parseBooleanEnv(env.T0_VERIFY_JSON) ?? false,
    strict: parseBooleanEnv(env.T0_VERIFY_STRICT) ?? false,
    all: parseBooleanEnv(env.T0_VERIFY_ALL) ?? false,
    help: false,
  };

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
      case "--race-id": {
        const { val, nextIdx } = takeValue(i, inlineVal, flag);
        config.raceId = val.trim();
        i = nextIdx;
        break;
      }
      case "--eq-event": {
        const { val, nextIdx } = takeValue(i, inlineVal, flag);
        config.eqEventId = parseIntStrict(val, flag);
        i = nextIdx;
        break;
      }
      case "--eq-fixture": {
        const { val, nextIdx } = takeValue(i, inlineVal, flag);
        config.eqFixture = val.trim();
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
      case "--sqlite-path": {
        const { val, nextIdx } = takeValue(i, inlineVal, flag);
        config.sqlitePath = val.trim();
        i = nextIdx;
        break;
      }
      case "--tolerance-ms": {
        const { val, nextIdx } = takeValue(i, inlineVal, flag);
        config.toleranceMs = parseNumberStrict(val, flag);
        explicitToleranceFlag = true;
        i = nextIdx;
        break;
      }
      case "--resolution-ms": {
        const { val, nextIdx } = takeValue(i, inlineVal, flag);
        const parsed = parseNumberStrict(val, flag);
        if (parsed <= 0) {
          throw new Error(`Invalid positive number for ${flag}: "${val}"`);
        }
        config.resolutionMs = parsed;
        i = nextIdx;
        break;
      }
      case "--all": {
        config.all = inlineVal !== undefined
          ? (parseBooleanEnv(inlineVal) ?? true)
          : true;
        break;
      }
      case "--no-all": {
        config.all = false;
        break;
      }
      case "--json": {
        config.json = inlineVal !== undefined
          ? (parseBooleanEnv(inlineVal) ?? true)
          : true;
        break;
      }
      case "--no-json": {
        config.json = false;
        break;
      }
      case "--strict": {
        config.strict = inlineVal !== undefined
          ? (parseBooleanEnv(inlineVal) ?? true)
          : true;
        break;
      }
      case "--no-strict": {
        config.strict = false;
        break;
      }
      default:
        throw new Error(`Unknown CLI argument: "${token}"`);
    }
  }

  if (config.resolutionMs !== undefined && !explicitToleranceFlag) {
    config.toleranceMs = 0;
  }

  return config;
};

export const runVerifyCli = async (
  config: VerifyCliConfig,
  deps?: VerifyCliDeps,
): Promise<VerifyCliResult> => {
  const log = deps?.log ?? ((line: string) => console.log(line));

  if (config.help) {
    log(formatVerifyCliHelp());
    return { exitCode: 0, help: true };
  }

  if (!deps?.storage && config.storage === "both") {
    const kvRes = await runVerifyCli(
      { ...config, storage: "deno-kv" },
      { ...deps, log: (s) => !config.json && log(`[deno-kv]\n${s}`) },
    );
    const sqliteRes = await runVerifyCli(
      { ...config, storage: "sqlite" },
      { ...deps, log: (s) => !config.json && log(`\n[sqlite]\n${s}`) },
    );
    if (config.json) {
      log(
        JSON.stringify(
          { "deno-kv": kvRes.report, sqlite: sqliteRes.report },
          null,
          2,
        ),
      );
    }
    return {
      exitCode: Math.max(kvRes.exitCode, sqliteRes.exitCode),
      report: kvRes.report,
    };
  }

  const ownsStorage = !deps?.storage;
  const storage = deps?.storage ??
    (await createStorage({
      kind: config.storage,
      kvPath: config.kvPath,
      sqlitePath: config.sqlitePath,
    }));

  try {
    let race = config.raceId ? await storage.getRace(config.raceId) : null;
    if (!config.raceId) {
      const todays = await findTodaysActiveRaces(storage);
      if (todays.length === 0) {
        throw new Error(
          "No active races found for today in storage. Provide --race-id <id>.",
        );
      }
      race = todays[0];
    }
    if (!race) {
      throw new Error(`Race "${config.raceId}" not found in storage`);
    }

    const athletes = await storage.listRaceAthletes(race.id);
    const storedResults = await storage.listRaceResults(race.id);
    const storedByAthleteId = new Map<string, RaceResultRecord>(
      storedResults.map((r) => [r.athleteId, r]),
    );

    const signalsByTag = new Map<string, TimeSignal[]>();
    const allSignals = await storage.listRaceTagSignals(race.id);
    for (const sig of allSignals) {
      const list = signalsByTag.get(sig.tag) ?? [];
      list.push(sig);
      signalsByTag.set(sig.tag, list);
    }

    const nanotimeResults: RaceResultRecord[] = [];
    const seenAthleteIds = new Set<string>();

    for (const athlete of athletes) {
      seenAthleteIds.add(athlete.id);
      const athleteSignals: TimeSignal[] = [];
      for (const tag of new Set(athlete.tags ?? [])) {
        athleteSignals.push(...(signalsByTag.get(String(tag)) ?? []));
      }
      const stored = storedByAthleteId.get(athlete.id);
      if (athleteSignals.length === 0 && stored && !athlete.status) {
        nanotimeResults.push(stored);
        continue;
      }
      nanotimeResults.push(
        computeAthleteResult({
          race,
          athlete,
          signals: athleteSignals,
        }),
      );
    }

    for (const stored of storedResults) {
      if (!seenAthleteIds.has(stored.athleteId)) {
        nanotimeResults.push(stored);
      }
    }

    const eqEventId = config.eqEventId ?? race.eqEventId;
    if (!config.eqFixture && eqEventId === undefined) {
      throw new Error(
        `No --eq-event provided and race "${race.id}" has no eqEventId in metadata`,
      );
    }

    let eqResults;
    if (config.eqFixture) {
      const readTextFile = deps?.readTextFile ??
        ((path: string) => readFile(path, "utf8"));
      const text = await readTextFile(config.eqFixture);
      const raw = JSON.parse(text) as unknown;
      eqResults = parseEqResultsPayload(raw);
    } else {
      const source = deps?.eqResultsSource ?? new FetchEqResultsSource();
      eqResults = await source.fetchEqResults(eqEventId!);
    }

    const report = compareNanotimeVsEq({
      race,
      athletes,
      nanotimeResults,
      eqResults,
      toleranceMs: config.toleranceMs,
      resolutionMs: config.resolutionMs,
    });

    if (config.json) {
      const rows = config.all
        ? report.rows
        : report.rows.filter(
          (r) => r.outcome !== "exact" && r.outcome !== "within_tolerance",
        );
      for (const row of rows) {
        ndjson(row, log);
      }
    } else {
      log(formatVerifyReport(report, { showAll: config.all }));
    }

    const hasFailures = report.summary.mismatched > 0 ||
      report.summary.missingInNanotime > 0 ||
      report.summary.missingInEq > 0;
    const exitCode = config.strict && hasFailures ? 1 : 0;

    return { exitCode, report };
  } finally {
    if (ownsStorage) {
      await storage.close();
    }
  }
};

const isMain = typeof process !== "undefined" && process.argv[1]
  ? pathToFileURL(process.argv[1]).href === import.meta.url
  : false;

if (isMain) {
  let exitCode = 0;
  try {
    const config = parseVerifyCliArgs(process.argv.slice(2));
    const res = await runVerifyCli(config);
    exitCode = res.exitCode;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    exitCode = 1;
  }

  if (exitCode !== 0) {
    process.exit(exitCode);
  }
}
