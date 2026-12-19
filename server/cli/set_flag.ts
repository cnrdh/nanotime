import "../helpers/temporal_polyfill.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";
import { stringify } from "../helpers/json.ts";
import { createStorage, type StorageKind } from "../storage/factory.ts";
import { InMemoryStorage } from "../storage/memory.ts";
import {
  publishRaceSnapshots,
  type R2BucketLike,
} from "../storage/r2_snapshots.ts";
import type { RaceResultRecord, StorageBackend } from "../storage/types.ts";
import type { Race, Starter, StarterStatusFlag } from "../types.ts";
import { computeAthleteResult, resolveStartNs } from "../timing/engine.ts";
import { reduceRaceStateFromStorage } from "../timing/reduce_race.ts";
import { findTodaysActiveRaces } from "./poll_race.ts";
import {
  applyEnvSelection,
  type CliEnv,
  createWranglerR2Bucket,
  DEFAULT_BUCKET,
  DEFAULT_D1,
  DEFAULT_JURISDICTION,
  execRemoteD1,
  matchEnvArg,
  queryRemoteD1,
  sqlString,
} from "./remote_cf.ts";

export interface FlagCliConfig {
  raceId?: string;
  env: CliEnv;
  eqEventId?: number;
  bibs: number[];
  athleteIds: string[];
  names: string[];
  chips: string[];
  setFlag?: StarterStatusFlag | "CLEAR";
  get: boolean;
  force: boolean;
  yes: boolean;
  fromEq: boolean;
  list: boolean;
  remote: boolean;
  d1: string;
  bucket: string;
  jurisdiction: string;
  storage: StorageKind;
  kvPath?: string;
  sqlitePath?: string;
  help: boolean;
}

const VALID_STORAGES = new Set<StorageKind>([
  "both",
  "deno-kv",
  "sqlite",
  "memory",
]);
const VALID_FLAGS = new Set<StarterStatusFlag | "CLEAR">([
  "DNS",
  "DNF",
  "DSQ",
  "LPD",
  "FIN",
  "CLEAR",
]);

export const formatFlagCliHelp = (): string =>
  `T0 Racer Status Flag CLI

Usage:
  nt flag [--race <id>] --bib <n[,n2]> [--set <DNS|DNF|DSQ|LPD|FIN|CLEAR>] [--env=production]
  nt flag [--race <id>] --name <text> [--set <DNS|DNF|DSQ|LPD|FIN|CLEAR>] [--env=production]
  nt flag [--race <id>] --chip <tag[,tag2]> [--set <DNS|DNF|DSQ|LPD|FIN|CLEAR>] [--env=production]
  nt flag [--race <id>] --from-eq [--eq-event <id>] [--env=production]
  nt flag [--race <id>] --list [--env=production]

Options:
  --env <env>             Target environment: local (default) | production
  --race, --race-id <id>  Race ID in storage (auto-selects today's active race if omitted)
  --bib <n[,n2...]>       Bib number(s) to inspect or flag (comma-separated or repeated)
  --name <query>          Case-insensitive name substring to inspect or flag (repeatable)
  --chip, --tag <id[,..]> Emit chip/tag number(s) to inspect or flag (comma-separated or repeated)
  --athlete-id <id[,..]>  Athlete ID(s) to inspect or flag (comma-separated or repeated)
  --get                   Explicitly get/show current flag & status (default when --set is omitted)
  --set <flag>            Flag to set: DNS | DNF | DSQ | LPD | FIN | CLEAR (or NONE/OK/FULLFORT)
  --force                 Allow --set to update multiple athletes matched by --name
  -y, --yes               Skip interactive confirmation prompt when writing changes
  --from-eq               Ingest DNS/DNF/DSQ/LPD flags from EQ Contestants API (metadata only, no timings)
  --eq-event <id>         EQ Timing event ID (defaults to race.eqEventId)
  --list                  List currently flagged athletes in the race
  --d1 <name>             Cloudflare D1 database name for production (default: nanotime)
  --bucket <name>         Cloudflare R2 bucket name for production (default: nanotime)
  --jurisdiction <j>      Cloudflare R2 jurisdiction for production (default: eu)
  --storage <kind>        Storage backend: sqlite | memory | deno-kv | both (default: sqlite)
  --kv-path <path>        Deno KV database path
  --sqlite, --sqlite-path SQLite database path
  -h, --help              Show this help text
`;

const parseIntStrict = (raw: string, flag: string): number => {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid integer for ${flag}: "${raw}"`);
  }
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n)) {
    throw new Error(`Out-of-range integer for ${flag}: "${raw}"`);
  }
  return n;
};

const normalizeFlag = (raw: string): StarterStatusFlag | "CLEAR" => {
  const upper = raw.trim().toUpperCase();
  if (upper === "NONE" || upper === "OK" || upper === "RESET") return "CLEAR";
  if (upper === "LAP") return "LPD";
  if (
    upper === "COM" || upper === "COMPLETED" || upper === "FULLFORT" ||
    upper === "FULLFØRT"
  ) {
    return "FIN";
  }
  if (!VALID_FLAGS.has(upper as StarterStatusFlag | "CLEAR")) {
    throw new Error(
      `Invalid flag "${raw}". Expected one of: DNS, DNF, DSQ, LPD, FIN, CLEAR`,
    );
  }
  return upper as StarterStatusFlag | "CLEAR";
};

const defaultCliStorageKind = (): StorageKind =>
  typeof (globalThis as { Deno?: unknown }).Deno === "undefined"
    ? "sqlite"
    : "both";

export const parseFlagCliArgs = (
  args: string[],
  env: Record<string, string | undefined> =
    typeof process !== "undefined" && process.env ? process.env : {},
): FlagCliConfig => {
  const storageRaw = (env.T0_STORAGE?.trim() || defaultCliStorageKind()) as StorageKind;
  if (!VALID_STORAGES.has(storageRaw)) {
    throw new Error(`Invalid T0_STORAGE: "${storageRaw}"`);
  }

  let envSel: CliEnv | undefined;
  const config: FlagCliConfig = {
    raceId: env.T0_RACE_ID?.trim() || undefined,
    env: "local",
    eqEventId: env.T0_EQ_EVENT_ID?.trim()
      ? parseIntStrict(env.T0_EQ_EVENT_ID, "T0_EQ_EVENT_ID")
      : undefined,
    bibs: [],
    athleteIds: [],
    names: [],
    chips: [],
    get: false,
    force: false,
    yes: false,
    fromEq: false,
    list: false,
    remote: false,
    d1: DEFAULT_D1,
    bucket: DEFAULT_BUCKET,
    jurisdiction: DEFAULT_JURISDICTION,
    storage: storageRaw,
    kvPath: env.T0_KV_PATH?.trim() || undefined,
    sqlitePath: env.T0_SQLITE_PATH?.trim() || undefined,
    help: false,
  };

  const takeValue = (idx: number, inlineVal: string | undefined, flag: string) => {
    if (inlineVal !== undefined) return { val: inlineVal, nextIdx: idx };
    const next = args[idx + 1];
    if (next === undefined) throw new Error(`Missing value for ${flag}`);
    return { val: next, nextIdx: idx + 1 };
  };

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    const envMatch = matchEnvArg(args, i);
    if (envMatch) {
      envSel = applyEnvSelection(envSel, envMatch.env);
      i += envMatch.consumed - 1;
      continue;
    }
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
      case "--bib": {
        const { val, nextIdx } = takeValue(i, inlineVal, flag);
        for (const part of val.split(",")) {
          if (part.trim()) config.bibs.push(parseIntStrict(part, flag));
        }
        i = nextIdx;
        break;
      }
      case "--athlete-id": {
        const { val, nextIdx } = takeValue(i, inlineVal, flag);
        for (const part of val.split(",")) {
          if (part.trim()) config.athleteIds.push(part.trim());
        }
        i = nextIdx;
        break;
      }
      case "--name": {
        const { val, nextIdx } = takeValue(i, inlineVal, flag);
        if (val.trim()) config.names.push(val.trim());
        i = nextIdx;
        break;
      }
      case "--chip":
      case "--tag": {
        const { val, nextIdx } = takeValue(i, inlineVal, flag);
        for (const part of val.split(",")) {
          if (part.trim()) config.chips.push(part.trim());
        }
        i = nextIdx;
        break;
      }
      case "--get": {
        config.get = true;
        break;
      }
      case "--force": {
        config.force = true;
        break;
      }
      case "-y":
      case "--yes": {
        config.yes = true;
        break;
      }
      case "--set": {
        const { val, nextIdx } = takeValue(i, inlineVal, flag);
        config.setFlag = normalizeFlag(val);
        i = nextIdx;
        break;
      }
      case "--from-eq": {
        config.fromEq = true;
        break;
      }
      case "--list": {
        config.list = true;
        break;
      }
      case "--remote": {
        envSel = applyEnvSelection(envSel, "production");
        break;
      }
      case "--local": {
        envSel = applyEnvSelection(envSel, "local");
        break;
      }
      case "--d1": {
        const { val, nextIdx } = takeValue(i, inlineVal, flag);
        config.d1 = val.trim();
        i = nextIdx;
        break;
      }
      case "--bucket": {
        const { val, nextIdx } = takeValue(i, inlineVal, flag);
        config.bucket = val.trim();
        i = nextIdx;
        break;
      }
      case "--jurisdiction": {
        const { val, nextIdx } = takeValue(i, inlineVal, flag);
        config.jurisdiction = val.trim();
        i = nextIdx;
        break;
      }
      case "--storage": {
        const { val, nextIdx } = takeValue(i, inlineVal, flag);
        const s = val.trim() as StorageKind;
        if (!VALID_STORAGES.has(s)) {
          throw new Error(`Invalid --storage "${val}"`);
        }
        config.storage = s;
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
      default:
        throw new Error(`Unknown CLI argument: "${token}"`);
    }
  }

  config.env = envSel ?? "local";
  config.remote = config.env === "production";
  return config;
};

const extractFlagFromEqContestant = (
  raw: Record<string, unknown>,
): StarterStatusFlag | undefined => {
  const etappeMap = raw.EtappeDeltaker &&
      typeof raw.EtappeDeltaker === "object" &&
      !Array.isArray(raw.EtappeDeltaker)
    ? Object.values(raw.EtappeDeltaker as Record<string, unknown>)
    : [];

  for (const etRaw of etappeMap) {
    if (!etRaw || typeof etRaw !== "object") continue;
    const et = etRaw as Record<string, unknown>;
    if (et.DSQ === true) return "DSQ";
    if (et.DNS === true) return "DNS";
    if (et.DNF === true) return "DNF";
    if (et.LAP === true) return "LPD";
  }

  const statusObj = raw.Status && typeof raw.Status === "object"
    ? (raw.Status as Record<string, unknown>)
    : null;
  const statusName = typeof statusObj?.Navn === "string"
    ? statusObj.Navn.trim()
    : "";
  if (/dsq|disk/i.test(statusName)) return "DSQ";
  if (/dns|ikke\s*startet/i.test(statusName)) return "DNS";
  if (/dnf|brutt/i.test(statusName)) return "DNF";
  return undefined;
};

const fetchEqFlags = async (
  eqEventId: number,
  fetchFn: typeof fetch = fetch,
): Promise<Map<string, StarterStatusFlag | undefined>> => {
  const url = `https://live.eqtiming.com/api/Contestants/${eqEventId}`;
  const res = await fetchFn(url);
  if (!res.ok) {
    throw new Error(`EQ Contestants HTTP ${res.status} ${res.statusText} for ${url}`);
  }
  const payload = (await res.json()) as Record<string, unknown>;
  const flagsByKey = new Map<string, StarterStatusFlag | undefined>();

  for (const val of Object.values(payload)) {
    if (!val || typeof val !== "object" || Array.isArray(val)) continue;
    const rec = val as Record<string, unknown>;
    const utover = rec.Utover && typeof rec.Utover === "object"
      ? (rec.Utover as Record<string, unknown>)
      : null;
    const flag = extractFlagFromEqContestant(rec);
    if (utover?.UID !== undefined && utover.UID !== null) {
      flagsByKey.set(`id:${String(utover.UID)}`, flag);
    }
    if (typeof rec.Startnummer === "number" && rec.Startnummer > 0) {
      flagsByKey.set(`bib:${rec.Startnummer}`, flag);
    }
  }
  return flagsByKey;
};

const recomputeAndSave = async (
  storage: StorageBackend,
  race: NonNullable<Awaited<ReturnType<StorageBackend["getRace"]>>>,
  athlete: Starter,
): Promise<RaceResultRecord> => {
  const signals = [];
  for (const tag of new Set(athlete.tags ?? [])) {
    signals.push(...(await storage.listRaceTagSignals(race.id, String(tag))));
  }
  // Clearing a flag must preserve the official late-start basis, including
  // explicit jury overrides. The cached Starter.start alone has no provenance.
  const lateStartState = athlete.start != null && resolveStartNs(race, athlete, "gate").startSource === "planned"
    ? await reduceRaceStateFromStorage(race, storage, { includeLiveEvents: false })
    : null;
  const result = computeAthleteResult({
    race, athlete, signals,
    startSignalSource: lateStartState?.startSignalByAthleteId.get(athlete.id)?.source,
  });
  await storage.saveRaceResult(result);
  return result;
};

const readRemoteRaceAndAthletes = (
  d1Name: string,
  raceId: string,
): { race: Race | null; athletes: Starter[] } => {
  const raceRows = queryRemoteD1<{ data: string }>(
    d1Name,
    `SELECT data FROM races WHERE id = ${sqlString(raceId)};`,
  );
  if (raceRows.length === 0) return { race: null, athletes: [] };
  const race = JSON.parse(raceRows[0].data) as Race;
  const athRows = queryRemoteD1<{ data: string }>(
    d1Name,
    `SELECT data FROM race_athletes WHERE race_id = ${sqlString(raceId)};`,
  );
  const athletes = athRows.map((r) => JSON.parse(r.data) as Starter);
  return { race, athletes };
};

const syncRemoteFlagUpdates = async (
  config: FlagCliConfig,
  race: Race,
  allAthletes: Starter[],
  updatedAthletes: Starter[],
  updatedResults: RaceResultRecord[],
  localStorage: StorageBackend | null,
  localHasRace: boolean,
  log: (s: string) => void,
  deps?: {
    execRemoteD1?: (d1Name: string, sql: string) => void;
    remoteR2Bucket?: R2BucketLike;
  },
) => {
  const stmts: string[] = [];
  for (const ath of updatedAthletes) {
    stmts.push(
      `INSERT INTO race_athletes (race_id, athlete_id, data) VALUES (${sqlString(race.id)}, ${sqlString(ath.id)}, ${sqlString(stringify(ath))}) ON CONFLICT(race_id, athlete_id) DO UPDATE SET data = excluded.data;`,
    );
  }
  for (const res of updatedResults) {
    stmts.push(
      `INSERT INTO race_results (race_id, athlete_id, data) VALUES (${sqlString(race.id)}, ${sqlString(res.athleteId)}, ${sqlString(stringify(res))}) ON CONFLICT(race_id, athlete_id) DO UPDATE SET data = excluded.data;`,
    );
  }
  if (stmts.length > 0) {
    const runD1 = deps?.execRemoteD1 ?? execRemoteD1;
    runD1(config.d1, stmts.join("\n"));
    log(`[d1:rem] Updated ${updatedAthletes.length} athlete flag(s) in ${config.d1}`);
  }

  const tmpDir = mkdtempSync(join(tmpdir(), "nanotime-flag-r2-"));
  try {
    const bucket = deps?.remoteR2Bucket ??
      createWranglerR2Bucket({
        bucket: config.bucket,
        jurisdiction: config.jurisdiction,
        remote: true,
        tmpDir,
        log,
      });

    if (localStorage && localHasRace) {
      await publishRaceSnapshots(race, localStorage, bucket, {
        only: ["startlist", "times", "live"],
        persistManifest: false,
      });
    } else {
      const mem = new InMemoryStorage();
      await mem.saveRace(race);
      for (const a of allAthletes) {
        await mem.saveRaceAthlete(race.id, a);
      }
      await publishRaceSnapshots(race, mem, bucket, {
        only: ["startlist"],
        persistManifest: false,
      });
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
};

const confirmAction = async (
  promptText: string,
  skipPrompt: boolean,
  confirmFn?: (prompt: string) => Promise<boolean>,
): Promise<boolean> => {
  if (skipPrompt) return true;
  if (confirmFn) return await confirmFn(promptText);
  if (!process.stdin.isTTY) {
    throw new Error(
      "Refusing to modify flags without interactive confirmation (pass --yes to confirm non-interactively).",
    );
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question(`${promptText} [y/N] `)).trim().toLowerCase();
    return answer === "y" || answer === "yes";
  } finally {
    rl.close();
  }
};

export const runFlagCli = async (
  config: FlagCliConfig,
  deps?: {
    storage?: StorageBackend;
    fetchFn?: typeof fetch;
    log?: (s: string) => void;
    confirm?: (prompt: string) => Promise<boolean>;
    readRemote?: (
      d1Name: string,
      raceId: string,
    ) => { race: Race | null; athletes: Starter[] };
    execRemoteD1?: (d1Name: string, sql: string) => void;
    remoteR2Bucket?: R2BucketLike;
  },
): Promise<number> => {
  const log = deps?.log ?? ((s: string) => console.log(s));
  if (config.help) {
    log(formatFlagCliHelp());
    return 0;
  }

  const ownsStorage = !deps?.storage;
  const storage = deps?.storage ??
    (await createStorage({
      kind: config.storage,
      kvPath: config.kvPath,
      sqlitePath: config.sqlitePath,
    }));

  try {
    const isReadOnly = config.list || (!config.fromEq && (!config.setFlag || config.get));
    let race: Race | null = null;
    let athletes: Starter[] = [];
    let localHasRace = false;

    if (config.remote && isReadOnly) {
      if (!config.raceId) {
        throw new Error("Provide --race <id> when using --env=production");
      }
      const rem = (deps?.readRemote ?? readRemoteRaceAndAthletes)(
        config.d1,
        config.raceId,
      );
      race = rem.race;
      athletes = rem.athletes;
      if (!race) {
        throw new Error(`Race "${config.raceId}" not found in remote D1 (${config.d1})`);
      }
    } else {
      race = config.raceId ? await storage.getRace(config.raceId) : null;
      if (!config.raceId) {
        const todays = await findTodaysActiveRaces(storage);
        if (todays.length === 0) {
          throw new Error(
            "No active races found for today in storage. Provide --race <id>.",
          );
        }
        race = todays[0];
      }
      if (race) {
        localHasRace = true;
        athletes = await storage.listRaceAthletes(race.id);
      } else if (config.remote && config.raceId) {
        const rem = (deps?.readRemote ?? readRemoteRaceAndAthletes)(
          config.d1,
          config.raceId,
        );
        race = rem.race;
        athletes = rem.athletes;
      }
      if (!race) {
        throw new Error(
          config.remote
            ? `Race "${config.raceId}" not found in local SQLite or remote D1 (${config.d1})`
            : `Race "${config.raceId}" not found in storage`,
        );
      }
    }

    if (config.list) {
      const flagged = athletes
        .filter((a) => a.status)
        .sort((a, b) => (a.bib ?? 0) - (b.bib ?? 0));
      log(`Flagged athletes in ${race.name} (${race.id}): ${flagged.length}`);
      for (const a of flagged) {
        log(`  bib=${a.bib ?? "-"} id=${a.id} ${a.gn} ${a.fn} -> ${a.status}`);
      }
      return 0;
    }

    if (config.fromEq) {
      const eqEventId = config.eqEventId ?? race.eqEventId;
      if (!eqEventId) {
        throw new Error(
          `No --eq-event provided and race "${race.id}" has no eqEventId in metadata`,
        );
      }
      const eqFlags = await fetchEqFlags(eqEventId, deps?.fetchFn);
      const pendingChanges: { athlete: Starter; nextFlag: StarterStatusFlag | undefined }[] = [];
      let flaggedCount = 0;

      for (const athlete of athletes) {
        const nextFlag = eqFlags.get(`id:${athlete.id}`) ??
          (athlete.bib !== undefined
            ? eqFlags.get(`bib:${athlete.bib}`)
            : undefined);
        if (nextFlag) flaggedCount++;
        if (athlete.status !== nextFlag) {
          pendingChanges.push({ athlete, nextFlag });
        }
      }

      if (pendingChanges.length === 0) {
        log(`No flag changes from EQ event ${eqEventId} (${flaggedCount} flagged total).`);
        return 0;
      }

      log(`Planned EQ flag updates (${pendingChanges.length}):`);
      for (const { athlete, nextFlag } of pendingChanges) {
        log(
          `  bib=${athlete.bib ?? "-"} ${athlete.gn} ${athlete.fn} (${athlete.cat}): ${
            athlete.status ?? "NONE"
          } -> ${nextFlag ?? "CLEARED"}`,
        );
      }

      const ok = await confirmAction(
        `Apply ${pendingChanges.length} flag change(s) from EQ?`,
        config.yes,
        deps?.confirm,
      );
      if (!ok) {
        log("Aborted. No changes written.");
        return 0;
      }

      const updatedAthletes: Starter[] = [];
      const updatedResults: RaceResultRecord[] = [];
      const athById = new Map(athletes.map((a) => [a.id, a]));
      for (const { athlete, nextFlag } of pendingChanges) {
        const next: Starter = { ...athlete };
        if (nextFlag) {
          next.status = nextFlag;
        } else {
          delete next.status;
        }
        athById.set(next.id, next);
        updatedAthletes.push(next);
        if (localHasRace) {
          await storage.saveRaceAthlete(race.id, next);
          updatedResults.push(await recomputeAndSave(storage, race, next));
        }
      }

      if (config.remote) {
        await syncRemoteFlagUpdates(
          config,
          race,
          [...athById.values()],
          updatedAthletes,
          updatedResults,
          storage,
          localHasRace,
          log,
          deps,
        );
      }

      log(
        JSON.stringify({
          event: "flags_synced_from_eq",
          raceId: race.id,
          eqEventId,
          storage: config.storage,
          flagged: flaggedCount,
          updated: pendingChanges.length,
        }),
      );
      return 0;
    }

    const hasSelector = config.bibs.length > 0 ||
      config.athleteIds.length > 0 ||
      config.names.length > 0 ||
      config.chips.length > 0;

    if (!config.setFlag && !hasSelector) {
      throw new Error(
        "Provide a selector (--bib, --name, --chip, --athlete-id) to get/set flags, or --from-eq / --list",
      );
    }
    if (config.setFlag && !hasSelector) {
      throw new Error("Provide at least one --bib, --name, --chip, or --athlete-id");
    }

    const bibSet = new Set(config.bibs);
    const idSet = new Set(config.athleteIds);
    const chipSet = new Set(config.chips);
    const nameQueries = config.names.map((n) => n.toLowerCase());

    const matched = athletes
      .filter((a) => {
        if (a.bib !== undefined && bibSet.has(a.bib)) return true;
        if (idSet.has(a.id)) return true;
        if (chipSet.size > 0) {
          const allTags = [
            ...(a.tags ?? []).map(String),
            ...(a.tag1 ? [String(a.tag1)] : []),
            ...(a.tag2 ? [String(a.tag2)] : []),
          ];
          if (allTags.some((t) => chipSet.has(t))) return true;
        }
        if (nameQueries.length > 0) {
          const fullName = `${a.gn ?? ""} ${a.fn ?? ""}`.trim().toLowerCase();
          if (nameQueries.some((q) => fullName.includes(q))) return true;
        }
        return false;
      })
      .sort((a, b) => (a.bib ?? 999999) - (b.bib ?? 999999));

    if (matched.length === 0) {
      throw new Error(
        "No matching athletes found for given --bib / --name / --chip / --athlete-id",
      );
    }

    // GET mode (no --set provided)
    if (!config.setFlag || config.get) {
      for (const athlete of matched) {
        const signals = [];
        for (const tag of new Set(athlete.tags ?? [])) {
          signals.push(...(await storage.listRaceTagSignals(race.id, String(tag))));
        }
        const computed = computeAthleteResult({ race, athlete, signals });
        log(
          `bib=${athlete.bib ?? "-"} id=${athlete.id} ${athlete.gn} ${athlete.fn} (${athlete.cat}) | flag=${
            athlete.status ?? "NONE"
          } | status=${computed.status} | tags=[${(athlete.tags ?? []).join(",")}]`,
        );
      }
      return 0;
    }

    if (config.names.length > 0 && matched.length > 1 && !config.force) {
      const preview = matched
        .map((a) => `  bib=${a.bib ?? "-"} ${a.gn} ${a.fn} (${a.cat})`)
        .join("\n");
      throw new Error(
        `--name matched ${matched.length} athletes; refine query, use --bib, or pass --force:\n${preview}`,
      );
    }

    const targetLabel = config.setFlag === "CLEAR" ? "CLEARED" : config.setFlag;
    log(`Planned flag update (${matched.length}):`);
    for (const athlete of matched) {
      log(
        `  bib=${athlete.bib ?? "-"} id=${athlete.id} ${athlete.gn} ${athlete.fn} (${athlete.cat}): ${
          athlete.status ?? "NONE"
        } -> ${targetLabel}`,
      );
    }

    const ok = await confirmAction(
      `Apply flag change to ${matched.length} athlete(s)?`,
      config.yes,
      deps?.confirm,
    );
    if (!ok) {
      log("Aborted. No changes written.");
      return 0;
    }

    const updatedAthletes: Starter[] = [];
    const updatedResults: RaceResultRecord[] = [];
    const athById = new Map(athletes.map((a) => [a.id, a]));
    for (const athlete of matched) {
      const next: Starter = { ...athlete };
      if (config.setFlag === "CLEAR") {
        delete next.status;
      } else {
        next.status = config.setFlag;
      }
      athById.set(next.id, next);
      updatedAthletes.push(next);
      if (localHasRace) {
        await storage.saveRaceAthlete(race.id, next);
        updatedResults.push(await recomputeAndSave(storage, race, next));
      }
      log(
        `bib=${next.bib ?? "-"} id=${next.id} ${next.gn} ${next.fn} -> ${
          next.status ?? "CLEARED"
        }`,
      );
    }

    if (config.remote) {
      await syncRemoteFlagUpdates(
        config,
        race,
        [...athById.values()],
        updatedAthletes,
        updatedResults,
        storage,
        localHasRace,
        log,
        deps,
      );
    } else {
      log(
        `Note: updated local SQLite only. Pass --env=production to publish to production D1 + R2.`,
      );
    }

    return 0;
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
  try {
    const config = parseFlagCliArgs(process.argv.slice(2));
    const code = await runFlagCli(config);
    if (code !== 0) process.exit(code);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
