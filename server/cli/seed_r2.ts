#!/usr/bin/env node
import "../helpers/temporal_polyfill.ts";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { SqliteStorage } from "../storage/sqlite.ts";
import {
  publishRaceSnapshots,
  type R2BucketLike,
  type R2PutOptions,
  type RaceSnapshotKind,
} from "../storage/r2_snapshots.ts";

const HELP = `Usage: npm run r2:seed -- [options]

Export per-race snapshots (v0/race/{id}/meta.json, startlist.ndjson, times.ndjson, live.ndjson)
from local SQLite to a local directory or directly to a Cloudflare R2 bucket via wrangler.

Options:
  --sqlite <path>     SQLite DB path (default: server/t0.db)
  --race <id>         Only seed a single race ID (default: all races)
  --only <list>       Comma-separated subset: signal,meta,startlist,times,live
  --out <dir>         Write snapshots to a local directory (e.g. ./r2-out)
  --bucket <name>     Upload to Cloudflare R2 bucket via wrangler (e.g. nanotime)
  --jurisdiction <j>  R2 jurisdiction (default: eu; pass "" for default global)
  --remote            Upload to remote R2 (default: local wrangler R2)
  --dry-run           Print keys & sizes without writing/uploading
  -h, --help          Show this help

Examples:
  npm run r2:seed -- --dry-run
  npm run r2:seed -- --out ./r2-export
  npm run r2:seed -- --bucket nanotime --remote
  npm run r2:seed -- --race 01m9kc47jfktztms0x6rgpv8h7 --bucket nanotime --remote
`;

interface CliOpts {
  sqlite: string;
  raceId?: string;
  only?: RaceSnapshotKind[];
  outDir?: string;
  bucket?: string;
  jurisdiction: string;
  remote: boolean;
  dryRun: boolean;
}

const parseArgs = (argv: string[]): CliOpts => {
  const opts: CliOpts = {
    sqlite: "server/t0.db",
    jurisdiction: "eu",
    remote: false,
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") {
      console.log(HELP);
      process.exit(0);
    } else if (a === "--sqlite") {
      opts.sqlite = argv[++i];
    } else if (a === "--race") {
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
    } else if (a === "--jurisdiction") {
      opts.jurisdiction = argv[++i] ?? "";
    } else if (a === "--remote") {
      opts.remote = true;
    } else if (a === "--dry-run") {
      opts.dryRun = true;
    } else {
      throw new Error(`Unknown option: ${a}`);
    }
  }
  if (!opts.dryRun && !opts.outDir && !opts.bucket) {
    throw new Error("Specify --out <dir>, --bucket <name>, or --dry-run");
  }
  return opts;
};

const createAdapterBucket = (opts: CliOpts, tmpDir: string): R2BucketLike => ({
  async put(
    key: string,
    value: string | ArrayBuffer | ArrayBufferView | ReadableStream,
    putOpts?: R2PutOptions,
  ) {
    const text = typeof value === "string" ? value : String(value);
    const bytes = Buffer.byteLength(text, "utf8");
    const ct = putOpts?.httpMetadata?.contentType ?? "application/octet-stream";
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
      writeFileSync(dest, text, "utf8");
      console.log(`[file]    ${key.padEnd(56)} ${String(bytes).padStart(8)} B`);
    }

    if (opts.bucket) {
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
      ];
      if (cc) args.push("--cache-control", cc);
      if (opts.jurisdiction) args.push("--jurisdiction", opts.jurisdiction);
      if (opts.remote) args.push("--remote");
      else args.push("--local");

      execFileSync("npx", args, { stdio: "pipe" });
      console.log(
        `[r2${opts.remote ? ":rem" : ":loc"}] ${key.padEnd(56)} ${String(bytes).padStart(8)} B`,
      );
    }
  },
  async get() {
    return null;
  },
});

const sqlStr = (val: string | undefined | null): string =>
  val === undefined || val === null
    ? "NULL"
    : `'${String(val).replace(/'/g, "''")}'`;

const main = async () => {
  const opts = parseArgs(process.argv.slice(2));
  const storage = new SqliteStorage(resolve(opts.sqlite));
  const tmpDir = mkdtempSync(join(tmpdir(), "nanotime-r2-"));

  try {
    const races = opts.raceId
      ? [await storage.getRace(opts.raceId)].filter((r): r is NonNullable<typeof r> => Boolean(r))
      : await storage.listRaces({ limit: 500, reverse: true });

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
          `DELETE FROM race_signal_chunks WHERE race_id = ${sqlStr(race.id)};`,
        );
        for (const c of res.signalChunks) {
          d1ChunkStmts.push(
            `INSERT INTO race_signal_chunks (race_id, seq, name, line_count, from_ns, until_ns, raw_name, created_at) VALUES (${
              sqlStr(race.id)
            }, ${c.seq}, ${sqlStr(c.name)}, ${c.lines}, ${sqlStr(c.fromNs)}, ${
              sqlStr(c.untilNs)
            }, ${sqlStr(c.raw)}, ${
              sqlStr(c.createdAt ?? new Date().toISOString())
            });`,
          );
        }
      }
    }

    if (d1ChunkStmts.length > 0) {
      const sqlFile = join(tmpDir, "sync_signal_chunks.sql");
      writeFileSync(sqlFile, d1ChunkStmts.join("\n") + "\n", "utf8");
      execFileSync(
        "npx",
        ["wrangler", "d1", "execute", "nanotime", "--remote", "--file", sqlFile],
        { stdio: "pipe" },
      );
      console.log(
        `[d1:rem] Synced race_signal_chunks manifest for ${races.length} race(s).`,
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

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
