#!/usr/bin/env node
import "../helpers/temporal_polyfill.ts";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { stringify } from "../helpers/json.ts";
import {
  publishRaceSnapshots,
  type R2BucketLike,
  type R2PutOptions,
} from "../storage/r2_snapshots.ts";
import { SqliteStorage } from "../storage/sqlite.ts";
import type { StorageBackend } from "../storage/types.ts";
import type { Race } from "../types.ts";

export const DEFAULT_RESOLUTION_MS = 100;

export const HELP = `Usage: nt race config <raceId> [options]

Inspect or update per-race timing configuration (such as public display & tie-ranking
time resolution). Raw archives, signal chunks, and Debug always retain full precision.

Options:
  --resolution <val>     Public time resolution: 1s, 0.1s, 0.01s, 1ms, 500ms, or "default"
  --resolution-ms <ms>   Alias for --resolution (integer ms or suffixed unit)
  --sqlite <path>        Local SQLite DB path (default: server/t0.db)
  --remote               Also sync updated race metadata to remote D1 + remote R2 meta.json
  --d1 <name>            Cloudflare D1 database name for --remote (default: nanotime)
  --bucket <name>        Cloudflare R2 bucket name for --remote (default: nanotime)
  --jurisdiction <j>     Cloudflare R2 jurisdiction for --remote (default: eu)
  --dry-run              Preview changes without writing to SQLite, D1, or R2
  -h, --help             Show this help

Examples:
  nt race config 01m9kc47jfktztms0x6rgpv8h7
  nt race config 01m9kc47jfktztms0x6rgpv8h7 --resolution 1s
  nt race config 01m9kc47jfktztms0x6rgpv8h7 --resolution 1s --remote
  nt race config 01m9kc47jfktztms0x6rgpv8h7 --resolution 0.1s --remote
  nt race config 01m9kc47jfktztms0x6rgpv8h7 --resolution default --remote
`;

export interface RaceConfigOpts {
  raceId: string;
  /** `undefined` = not specified (inspect only); `null` = reset to default; `number` = explicit ms. */
  resolutionMs?: number | null;
  sqlite: string;
  remote: boolean;
  d1: string;
  bucket: string;
  jurisdiction: string;
  dryRun: boolean;
  help: boolean;
}

export const parseResolutionValue = (raw: string): number | null => {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) {
    throw new Error("Empty resolution value");
  }
  if (trimmed === "default" || trimmed === "reset" || trimmed === "none") {
    return null;
  }

  let ms: number;
  if (trimmed.endsWith("ms")) {
    const n = Number(trimmed.slice(0, -2));
    if (!Number.isFinite(n)) {
      throw new Error(`Invalid resolution value: ${raw}`);
    }
    ms = n;
  } else if (trimmed.endsWith("s")) {
    const n = Number(trimmed.slice(0, -1));
    if (!Number.isFinite(n)) {
      throw new Error(`Invalid resolution value: ${raw}`);
    }
    ms = Math.round(n * 1000);
  } else {
    const n = Number(trimmed);
    if (!Number.isFinite(n)) {
      throw new Error(
        `Invalid resolution value: "${raw}". Use e.g. 1s, 0.1s, 0.01s, 1ms, or 1000.`,
      );
    }
    ms = n;
  }

  if (!Number.isInteger(ms) || ms < 1 || ms > 60_000) {
    throw new Error(
      `Resolution must be an integer between 1ms and 60000ms (got "${raw}" -> ${ms}ms).`,
    );
  }
  return ms;
};

export const formatResolutionLabel = (resolutionMs?: number): string => {
  const eff = typeof resolutionMs === "number" && Number.isFinite(resolutionMs) && resolutionMs >= 1
    ? Math.floor(resolutionMs)
    : DEFAULT_RESOLUTION_MS;
  const secStr = eff >= 1000 && eff % 1000 === 0
    ? `${eff / 1000}s`
    : eff >= 10
    ? `${eff / 1000}s`
    : `${eff}ms`;
  const suffix = resolutionMs === undefined ? " (default)" : "";
  return `${eff}ms (${secStr})${suffix}`;
};

export const parseRaceConfigArgs = (argv: string[]): RaceConfigOpts => {
  const opts: RaceConfigOpts = {
    raceId: "",
    sqlite: "server/t0.db",
    remote: false,
    d1: "nanotime",
    bucket: "nanotime",
    jurisdiction: "eu",
    dryRun: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") {
      opts.help = true;
      return opts;
    } else if (a === "--resolution" || a === "--resolution-ms") {
      const val = argv[++i];
      if (val === undefined) {
        throw new Error(`Missing value for ${a}`);
      }
      opts.resolutionMs = parseResolutionValue(val);
    } else if (a === "--race") {
      const val = argv[++i];
      if (!val) throw new Error("Missing value for --race");
      opts.raceId = val.trim();
    } else if (a === "--sqlite") {
      const val = argv[++i];
      if (!val) throw new Error("Missing value for --sqlite");
      opts.sqlite = val;
    } else if (a === "--d1") {
      const val = argv[++i];
      if (!val) throw new Error("Missing value for --d1");
      opts.d1 = val;
    } else if (a === "--bucket") {
      const val = argv[++i];
      if (!val) throw new Error("Missing value for --bucket");
      opts.bucket = val;
    } else if (a === "--jurisdiction") {
      opts.jurisdiction = argv[++i] ?? "";
    } else if (a === "--remote") {
      opts.remote = true;
    } else if (a === "--dry-run") {
      opts.dryRun = true;
    } else if (!a.startsWith("-") && !opts.raceId) {
      opts.raceId = a.trim();
    } else {
      throw new Error(`Unknown option: ${a}`);
    }
  }

  if (!opts.raceId) {
    throw new Error("Missing <raceId>. Usage: nt race config <raceId> [--resolution 1s] [--remote]");
  }
  if (!/^[a-zA-Z0-9_-]+$/.test(opts.raceId)) {
    throw new Error(`Invalid race ID: ${opts.raceId}`);
  }
  return opts;
};

const formatSqlString = (raw: string): string => {
  if (!raw.includes("\n") && !raw.includes("\r")) {
    return `'${raw.replace(/'/g, "''")}'`;
  }
  const parts: string[] = [];
  let buf = "";
  for (const ch of raw) {
    if (ch === "\n") {
      if (buf.length > 0) {
        parts.push(`'${buf.replace(/'/g, "''")}'`);
        buf = "";
      }
      parts.push("char(10)");
    } else if (ch === "\r") {
      if (buf.length > 0) {
        parts.push(`'${buf.replace(/'/g, "''")}'`);
        buf = "";
      }
      parts.push("char(13)");
    } else {
      buf += ch;
    }
  }
  if (buf.length > 0) {
    parts.push(`'${buf.replace(/'/g, "''")}'`);
  }
  return parts.join(" || ");
};

const createWranglerR2Bucket = (
  opts: RaceConfigOpts,
  tmpDir: string,
  log: (line: string) => void,
): R2BucketLike => ({
  async put(
    key: string,
    value: string | ArrayBuffer | ArrayBufferView | ReadableStream,
    putOpts?: R2PutOptions,
  ) {
    const text = typeof value === "string" ? value : String(value);
    const bytes = Buffer.byteLength(text, "utf8");
    const ct = putOpts?.httpMetadata?.contentType ?? "application/octet-stream";
    const cc = putOpts?.httpMetadata?.cacheControl ?? "";

    const tmpFile = join(tmpDir, key.replace(/[^\w.-]/g, "_"));
    writeFileSync(tmpFile, text, "utf8");
    const args = [
      "wrangler",
      "r2",
      "object",
      "put",
      `${opts.bucket}/${key}`,
      "--file",
      tmpFile,
      "--content-type",
      ct,
      "--remote",
    ];
    if (cc) args.push("--cache-control", cc);
    if (opts.jurisdiction) args.push("--jurisdiction", opts.jurisdiction);

    execFileSync("npx", args, { stdio: "pipe" });
    log(`[r2:rem] ${key} (${bytes} B)`);
  },
  async get() {
    return null;
  },
});

const defaultSyncRemoteD1 = (
  race: Race,
  opts: RaceConfigOpts,
  tmpDir: string,
  log: (line: string) => void,
): void => {
  const dataJson = stringify(race);
  const sql = `INSERT INTO races (id, data) VALUES (${formatSqlString(race.id)}, ${formatSqlString(dataJson)}) ON CONFLICT(id) DO UPDATE SET data = excluded.data;\n`;
  const sqlFile = join(tmpDir, `race_config_${race.id}.sql`);
  writeFileSync(sqlFile, sql, "utf8");
  execFileSync(
    "npx",
    ["wrangler", "d1", "execute", opts.d1, "--remote", "--file", sqlFile],
    { stdio: "pipe" },
  );
  log(`[d1:rem] Updated races(${race.id}) in ${opts.d1}`);
};

export interface RunRaceConfigDeps {
  storage?: StorageBackend;
  log?: (line: string) => void;
  syncRemoteD1?: (race: Race, opts: RaceConfigOpts) => Promise<void> | void;
  remoteR2Bucket?: R2BucketLike;
}

export interface RunRaceConfigResult {
  race: Race;
  changed: boolean;
  previousResolutionMs?: number;
  nextResolutionMs?: number;
  syncedD1: boolean;
  syncedR2Keys: string[];
}

export const runRaceConfig = async (
  opts: RaceConfigOpts,
  deps: RunRaceConfigDeps = {},
): Promise<RunRaceConfigResult> => {
  const log = deps.log ?? console.log;
  const ownsStorage = !deps.storage;
  const storage = deps.storage ?? new SqliteStorage(resolve(opts.sqlite));
  const tmpDir = mkdtempSync(join(tmpdir(), "nanotime-race-config-"));

  try {
    const race = await storage.getRace(opts.raceId);
    if (!race) {
      throw new Error(`Race not found in ${opts.sqlite}: ${opts.raceId}`);
    }

    const prevRes = race.timing?.resolutionMs;
    const dateStr = String(race.active?.from ?? "").slice(0, 10) || "-";

    // Inspect-only mode
    if (opts.resolutionMs === undefined) {
      log(`Race:        ${race.id}`);
      log(`Name:        ${race.name}`);
      log(`Date:        ${dateStr}`);
      log(`Resolution:  ${formatResolutionLabel(prevRes)}`);
      if (race.fis && Object.keys(race.fis).length > 0) {
        log(`FIS:         ${stringify(race.fis)}`);
      }
      return {
        race,
        changed: false,
        previousResolutionMs: prevRes,
        nextResolutionMs: prevRes,
        syncedD1: false,
        syncedR2Keys: [],
      };
    }

    const nextTiming = { ...(race.timing ?? {}) };
    if (opts.resolutionMs === null) {
      delete nextTiming.resolutionMs;
    } else {
      nextTiming.resolutionMs = opts.resolutionMs;
    }

    const updatedRace: Race = {
      ...race,
      ...(Object.keys(nextTiming).length > 0 ? { timing: nextTiming } : {}),
    };
    if (Object.keys(nextTiming).length === 0) {
      delete updatedRace.timing;
    }

    const nextRes = updatedRace.timing?.resolutionMs;
    const changed = prevRes !== nextRes;

    log(`Race:        ${race.id} (${race.name})`);
    log(`Resolution:  ${formatResolutionLabel(prevRes)} -> ${formatResolutionLabel(nextRes)}`);

    if (opts.dryRun) {
      const targets = [
        `SQLite (${opts.sqlite})`,
        ...(opts.remote
          ? [
            `D1 (${opts.d1}, remote)`,
            `R2 (${opts.bucket}/v0/race/${race.id}/meta.json, jurisdiction=${opts.jurisdiction || "default"}, remote)`,
          ]
          : []),
      ];
      log(`[dry-run] Would update: ${targets.join(" + ")}`);
      return {
        race: updatedRace,
        changed,
        previousResolutionMs: prevRes,
        nextResolutionMs: nextRes,
        syncedD1: false,
        syncedR2Keys: [],
      };
    }

    await storage.saveRace(updatedRace);
    log(`[sqlite] Saved race ${race.id} in ${opts.sqlite}`);

    let syncedD1 = false;
    let syncedR2Keys: string[] = [];

    if (opts.remote) {
      if (deps.syncRemoteD1) {
        await deps.syncRemoteD1(updatedRace, opts);
      } else {
        defaultSyncRemoteD1(updatedRace, opts, tmpDir, log);
      }
      syncedD1 = true;

      const bucket = deps.remoteR2Bucket ??
        createWranglerR2Bucket(opts, tmpDir, log);
      const pubRes = await publishRaceSnapshots(updatedRace, storage, bucket, {
        only: ["meta"],
        persistManifest: false,
      });
      syncedR2Keys = pubRes.written;
    } else {
      log(
        `Note: local SQLite updated only. Pass --remote to publish to production D1 + R2 meta.json.`,
      );
    }

    return {
      race: updatedRace,
      changed,
      previousResolutionMs: prevRes,
      nextResolutionMs: nextRes,
      syncedD1,
      syncedR2Keys,
    };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
    if (ownsStorage) {
      await storage.close();
    }
  }
};

const isDirectRun = () =>
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectRun()) {
  try {
    const opts = parseRaceConfigArgs(process.argv.slice(2));
    if (opts.help) {
      console.log(HELP);
      process.exit(0);
    }
    await runRaceConfig(opts);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
