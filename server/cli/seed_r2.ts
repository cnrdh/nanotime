#!/usr/bin/env node
import "../helpers/temporal_polyfill.ts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isRacePublic } from "../api/auth.ts";
import { SqliteStorage } from "../storage/sqlite.ts";
import {
  publishRaceSnapshots,
  type R2BucketLike,
  type R2PutOptions,
  type RaceSnapshotKind,
} from "../storage/r2_snapshots.ts";
import {
  applyEnvSelection,
  type CliEnv,
  createWranglerR2Bucket,
  DEFAULT_BUCKET,
  DEFAULT_D1,
  DEFAULT_JURISDICTION,
  DEFAULT_SQLITE,
  execRemoteD1,
  matchEnvArg,
  sqlNullableString,
  sqlString,
  toR2UploadBuffer,
} from "./remote_cf.ts";

export const HELP = `Usage: nt r2 seed [options]

Export per-race snapshots (v0/race/{id}/meta.json, startlist.ndjson, times.ndjson,
live.ndjson, signal/*.ndjson, raw/emit/*.txt) from local SQLite to a local directory,
local Wrangler R2, or production Cloudflare R2 (--env=production).

Options:
  --env <env>         Target environment: local (default) | production
  --sqlite <path>     SQLite DB path (default: server/t0.db)
  --race <id>         Only seed a single race ID (default: all races)
  --only <list>       Comma-separated subset: signal,meta,startlist,times,live
  --out <dir>         Write snapshots to a local directory (e.g. ./r2-out)
  --bucket <name>     R2 bucket name (default: nanotime when --env=production)
  --d1 <name>         Cloudflare D1 database for production chunk manifest sync (default: nanotime)
  --jurisdiction <j>  R2 jurisdiction (default: eu; pass "" for global)
  --include-private   Include unpublished/private races (default: public only)
  --dry-run           Print keys & sizes without writing/uploading
  -h, --help          Show this help

Examples:
  nt r2 seed --dry-run
  nt r2 seed --out ./r2-export
  nt r2 seed --env=production
  nt r2 seed --race 01m9kc47jfktztms0x6rgpv8h7 --env=production
`;

export interface SeedR2Opts {
  env: CliEnv;
  sqlite: string;
  raceId?: string;
  only?: RaceSnapshotKind[];
  outDir?: string;
  bucket?: string;
  d1: string;
  jurisdiction: string;
  remote: boolean;
  includePrivate: boolean;
  dryRun: boolean;
  help: boolean;
}

export const parseSeedR2Args = (argv: string[]): SeedR2Opts => {
  let envSel: CliEnv | undefined;
  const opts: SeedR2Opts = {
    env: "local",
    sqlite: DEFAULT_SQLITE,
    d1: DEFAULT_D1,
    jurisdiction: DEFAULT_JURISDICTION,
    remote: false,
    includePrivate: false,
    dryRun: false,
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
    if (a === "-h" || a === "--help") {
      opts.help = true;
      return opts;
    } else if (a === "--sqlite" || a === "--sqlite-path") {
      opts.sqlite = argv[++i];
    } else if (a === "--race" || a === "--race-id") {
      opts.raceId = argv[++i];
    } else if (a === "--only") {
      opts.only = argv[++i]
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean) as RaceSnapshotKind[];
    } else if (a === "--out") {
      opts.outDir = argv[++i];
    } else if (a === "--bucket") {
      opts.bucket = argv[++i];
    } else if (a === "--d1") {
      opts.d1 = argv[++i];
    } else if (a === "--jurisdiction") {
      opts.jurisdiction = argv[++i] ?? "";
    } else if (a === "--remote") {
      envSel = applyEnvSelection(envSel, "production");
    } else if (a === "--local") {
      envSel = applyEnvSelection(envSel, "local");
    } else if (a === "--include-private") {
      opts.includePrivate = true;
    } else if (a === "--dry-run") {
      opts.dryRun = true;
    } else {
      throw new Error(`Unknown option: ${a}`);
    }
  }
  opts.env = envSel ?? "local";
  opts.remote = opts.env === "production";
  if (opts.remote && !opts.bucket) {
    opts.bucket = DEFAULT_BUCKET;
  }
  if (!opts.dryRun && !opts.outDir && !opts.bucket) {
    throw new Error("Specify --out <dir>, --bucket <name>, --env=production, or --dry-run");
  }
  return opts;
};

const createAdapterBucket = (opts: SeedR2Opts, tmpDir: string): R2BucketLike => {
  const wranglerBucket = opts.bucket
    ? createWranglerR2Bucket({
      bucket: opts.bucket,
      jurisdiction: opts.jurisdiction,
      remote: opts.remote,
      tmpDir,
      log: (line) => console.log(line),
    })
    : null;

  return {
    async put(
      key: string,
      value: string | ArrayBuffer | ArrayBufferView | ReadableStream,
      putOpts?: R2PutOptions,
    ) {
      const buf = toR2UploadBuffer(value);
      const bytes = buf.byteLength;
      const cc = putOpts?.httpMetadata?.cacheControl ?? "";

      if (opts.dryRun) {
        console.log(
          `[dry-run] ${key.padEnd(56)} ${String(bytes).padStart(8)} B  ${cc}`,
        );
        return;
      }

      if (opts.outDir) {
        const dest = resolve(opts.outDir, key);
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, buf);
        console.log(`[file]    ${key.padEnd(56)} ${String(bytes).padStart(8)} B`);
      }

      if (wranglerBucket) {
        await wranglerBucket.put(key, buf, putOpts);
      }
    },
    async get() {
      return null;
    },
  };
};

const main = async () => {
  const opts = parseSeedR2Args(process.argv.slice(2));
  if (opts.help) {
    console.log(HELP);
    process.exit(0);
  }
  const storage = new SqliteStorage(resolve(opts.sqlite));
  const tmpDir = mkdtempSync(resolve(tmpdir(), "nanotime-r2-"));

  try {
    const loadedRaces = opts.raceId
      ? [await storage.getRace(opts.raceId)].filter((r): r is NonNullable<typeof r> => Boolean(r))
      : await storage.listRaces({ limit: 500, reverse: true });
    const races = opts.includePrivate
      ? loadedRaces
      : loadedRaces.filter((r) => isRacePublic(r));

    if (races.length === 0) {
      console.error("No matching races found in", opts.sqlite);
      process.exit(1);
    }

    const bucket = createAdapterBucket(opts, tmpDir);
    const shouldPersistManifest = !opts.dryRun && Boolean(opts.bucket);
    const d1ChunkStmts: string[] = [];
    let totalObjects = 0;

    for (const race of races) {
      const res = await publishRaceSnapshots(race, storage, bucket, {
        only: opts.only,
        persistManifest: shouldPersistManifest,
      });
      totalObjects += res.written.length;

      if (opts.remote && opts.bucket && !opts.dryRun && res.signalChunks) {
        d1ChunkStmts.push(
          `DELETE FROM race_signal_chunks WHERE race_id = ${sqlString(race.id)};`,
        );
        for (const c of res.signalChunks) {
          d1ChunkStmts.push(
            `INSERT INTO race_signal_chunks (race_id, seq, name, line_count, from_ns, until_ns, raw_name, created_at) VALUES (${
              sqlString(race.id)
            }, ${c.seq}, ${sqlString(c.name)}, ${c.lines}, ${sqlNullableString(c.fromNs)}, ${
              sqlNullableString(c.untilNs)
            }, ${sqlNullableString(c.raw)}, ${
              sqlString(c.createdAt ?? new Date().toISOString())
            });`,
          );
        }
      }
    }

    if (d1ChunkStmts.length > 0) {
      execRemoteD1(opts.d1, d1ChunkStmts.join("\n"));
      console.log(
        `[d1:rem] Synced race_signal_chunks manifest for ${races.length} race(s) in ${opts.d1}.`,
      );
    }

    console.log(
      `\nDone: ${totalObjects} snapshot object(s) across ${races.length} race(s).`,
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
    await storage.close();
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
