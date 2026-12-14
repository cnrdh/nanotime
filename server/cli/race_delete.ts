#!/usr/bin/env node
import "../helpers/temporal_polyfill.ts";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import {
  applyEnvSelection,
  type CliEnv,
  DEFAULT_BUCKET,
  DEFAULT_D1,
  DEFAULT_JURISDICTION,
  DEFAULT_SQLITE,
  deleteRemoteR2Object,
  execRemoteD1,
  matchEnvArg,
  queryRemoteD1,
  sqlString,
} from "./remote_cf.ts";

export const HELP = `Usage: nt race delete <id> [options]

Permanently delete a race and all of its per-race records.
Defaults to --env=local (local SQLite only). Pass --env=production to also
delete from production Cloudflare D1 and EU R2 snapshots.

Options:
  --env <env>         Target environment: local (default) | production
  --sqlite <path>     Local SQLite DB path (default: server/t0.db)
  --d1 <name>         Cloudflare D1 database name for production (default: nanotime)
  --bucket <name>     R2 bucket name for production (default: nanotime)
  --jurisdiction <j>  R2 jurisdiction for production (default: eu)
  --dry-run           Preview targets without deleting anything
  --yes               Skip interactive confirmation prompt
  -h, --help          Show this help

Examples:
  nt race delete 01m9ntfpvqad5n15c4fk35ezmk
  nt race delete 01m9ntfpvqad5n15c4fk35ezmk --env=production
  nt race delete 01m9ntfpvqad5n15c4fk35ezmk --env=production --dry-run
`;

export interface RaceDeleteOpts {
  raceId: string;
  env: CliEnv;
  remote: boolean;
  sqlite: string;
  d1: string;
  bucket: string;
  jurisdiction: string;
  dryRun: boolean;
  yes: boolean;
  help: boolean;
}

export const parseRaceDeleteArgs = (argv: string[]): RaceDeleteOpts => {
  let envSel: CliEnv | undefined;
  const opts: RaceDeleteOpts = {
    raceId: "",
    env: "local",
    remote: false,
    sqlite: DEFAULT_SQLITE,
    d1: DEFAULT_D1,
    bucket: DEFAULT_BUCKET,
    jurisdiction: DEFAULT_JURISDICTION,
    dryRun: false,
    yes: false,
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
    } else if (a === "--remote") {
      envSel = applyEnvSelection(envSel, "production");
    } else if (a === "--local") {
      envSel = applyEnvSelection(envSel, "local");
    } else if (a === "--sqlite" || a === "--sqlite-path") {
      const val = argv[++i];
      if (!val) throw new Error(`Missing value for ${a}`);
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
    } else if (a === "--dry-run") {
      opts.dryRun = true;
    } else if (a === "-y" || a === "--yes") {
      opts.yes = true;
    } else if ((a === "--race" || a === "--race-id") && argv[i + 1]) {
      opts.raceId = argv[++i].trim();
    } else if (!a.startsWith("-") && !opts.raceId) {
      opts.raceId = a.trim();
    } else {
      throw new Error(`Unknown option: ${a}`);
    }
  }
  opts.env = envSel ?? "local";
  opts.remote = opts.env === "production";
  if (!opts.raceId) {
    throw new Error("Missing <id>. Usage: nt race delete <id> [--env=production]");
  }
  if (!/^[a-zA-Z0-9_-]+$/.test(opts.raceId)) {
    throw new Error(`Invalid race ID: ${opts.raceId}`);
  }
  return opts;
};

const RACE_TABLES = [
  "race_athletes",
  "race_tag_signals",
  "race_gate_signals",
  "race_results",
  "race_signal_cursors",
  "race_signal_chunks",
  "race_events",
] as const;

const R2_FILES = [
  "meta.json",
  "startlist.ndjson",
  "times.ndjson",
  "live.ndjson",
] as const;

const main = async () => {
  const opts = parseRaceDeleteArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(HELP);
    process.exit(0);
  }
  const dbPath = resolve(opts.sqlite);
  const db = existsSync(dbPath) ? new DatabaseSync(dbPath) : null;

  try {
    const raceRow = db
      ? (db
        .prepare("SELECT data FROM races WHERE id = ?")
        .get(opts.raceId) as { data: string } | undefined)
      : undefined;

    if (!raceRow && !opts.remote) {
      console.error(
        `Race not found in ${opts.sqlite}: ${opts.raceId} (pass --env=production to delete from production D1/R2)`,
      );
      process.exit(1);
    }

    const race = raceRow
      ? (JSON.parse(raceRow.data) as { name?: string; active?: { from?: string } })
      : null;

    const counts: Record<string, number> = {};
    const chunkFiles = new Set<string>();
    if (db && raceRow) {
      for (const table of RACE_TABLES) {
        const r = db
          .prepare(`SELECT count(*) AS n FROM ${table} WHERE race_id = ?`)
          .get(opts.raceId) as { n: number };
        counts[table] = Number(r?.n ?? 0);
      }
      try {
        const localChunks = db
          .prepare(
            "SELECT name, raw_name FROM race_signal_chunks WHERE race_id = ?",
          )
          .all(opts.raceId) as { name: string; raw_name: string | null }[];
        for (const ch of localChunks) {
          if (ch.name) chunkFiles.add(`signal/${ch.name}`);
          if (ch.raw_name) chunkFiles.add(`raw/emit/${ch.raw_name}`);
        }
      } catch {
        // table may not exist in very old DBs
      }
    }

    const targets = [
      raceRow ? `SQLite (${opts.sqlite})` : null,
      opts.remote ? `D1 (${opts.d1}, remote)` : null,
      opts.remote
        ? `R2 (${opts.bucket}, jurisdiction=${opts.jurisdiction || "default"}, remote)`
        : null,
    ].filter(Boolean);

    console.log(
      opts.dryRun
        ? "DRY-RUN — Permanent race deletion preview:"
        : "DANGER — Permanent race deletion:",
    );
    console.log(`  ID:       ${opts.raceId}`);
    if (race) {
      console.log(`  Name:     ${race.name ?? "(unnamed)"}`);
      console.log(`  Date:     ${(race.active?.from ?? "").slice(0, 10) || "-"}`);
    }
    if (raceRow) {
      console.log(
        `  Local:    athletes=${counts.race_athletes}, tag_signals=${counts.race_tag_signals}, gate_signals=${counts.race_gate_signals}, results=${counts.race_results}, cursors=${counts.race_signal_cursors}`,
      );
    }
    console.log(`  Targets:  ${targets.join(" + ")}`);

    if (opts.dryRun) {
      console.log("\n[dry-run] No changes made.");
      return;
    }

    if (!opts.yes) {
      if (!process.stdin.isTTY) {
        console.error(
          "\nRefusing to delete without interactive TTY confirmation (pass --yes to override).",
        );
        process.exit(1);
      }
      const rl = createInterface({
        input: process.stdin,
        output: process.stdout,
      });
      try {
        const answer = (
          await rl.question(`\nType "${opts.raceId}" to confirm deletion: `)
        ).trim();
        if (answer !== opts.raceId) {
          console.log("Aborted.");
          process.exit(1);
        }
      } finally {
        rl.close();
      }
    }

    if (opts.remote) {
      try {
        const remoteChunks = queryRemoteD1<{ name?: string; raw_name?: string | null }>(
          opts.d1,
          `SELECT name, raw_name FROM race_signal_chunks WHERE race_id = ${sqlString(opts.raceId)};`,
        );
        for (const row of remoteChunks) {
          if (row.name) chunkFiles.add(`signal/${row.name}`);
          if (row.raw_name) chunkFiles.add(`raw/emit/${row.raw_name}`);
        }
      } catch {
        // Proceed with local chunk list + standard snapshot files
      }

      const sql = [
        ...RACE_TABLES.map((t) => `DELETE FROM ${t} WHERE race_id = ${sqlString(opts.raceId)};`),
        `DELETE FROM races WHERE id = ${sqlString(opts.raceId)};`,
      ].join("\n");
      execRemoteD1(opts.d1, sql);
      console.log(`[d1:rem]  Deleted race ${opts.raceId} from ${opts.d1}.`);

      const r2Targets = [...R2_FILES, ...chunkFiles];
      for (const file of r2Targets) {
        const key = `v0/race/${opts.raceId}/${file}`;
        deleteRemoteR2Object({
          bucket: opts.bucket,
          jurisdiction: opts.jurisdiction,
          key,
        });
        console.log(`[r2:rem]  Deleted ${key}`);
      }
    }

    if (db && raceRow) {
      db.exec("BEGIN");
      try {
        for (const table of RACE_TABLES) {
          db.prepare(`DELETE FROM ${table} WHERE race_id = ?`).run(opts.raceId);
        }
        db.prepare("DELETE FROM races WHERE id = ?").run(opts.raceId);
        db.exec("COMMIT");
        console.log(`[sqlite] Deleted race ${opts.raceId} from ${opts.sqlite}.`);
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    }

    if (!opts.remote) {
      console.log(
        `Note: deleted from local SQLite only. Pass --env=production to also delete from production D1 + R2.`,
      );
    }
  } finally {
    db?.close();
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
