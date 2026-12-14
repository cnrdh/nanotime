#!/usr/bin/env node
import "../helpers/temporal_polyfill.ts";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const HELP = `Usage: nt race delete <id> [options]

Permanently delete a race and all of its per-race records from production
(remote Cloudflare D1 + remote EU R2 snapshots) and local SQLite in one go.

Options:
  --local             Only delete from local SQLite (skip remote D1 and R2)
  --sqlite <path>     Local SQLite DB path (default: server/t0.db)
  --bucket <name>     R2 bucket name (default: nanotime)
  --jurisdiction <j>  R2 jurisdiction (default: eu)
  --yes               Skip interactive confirmation prompt
  -h, --help          Show this help

Examples:
  nt race delete 01m9ntfpvqad5n15c4fk35ezmk
  nt race delete 01m9ntfpvqad5n15c4fk35ezmk --local
`;

interface CliOpts {
  raceId: string;
  localOnly: boolean;
  sqlite: string;
  bucket: string;
  jurisdiction: string;
  yes: boolean;
}

const parseArgs = (argv: string[]): CliOpts => {
  const opts: CliOpts = {
    raceId: "",
    localOnly: false,
    sqlite: "server/t0.db",
    bucket: "nanotime",
    jurisdiction: "eu",
    yes: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") {
      console.log(HELP);
      process.exit(0);
    } else if (a === "--local") {
      opts.localOnly = true;
    } else if (a === "--sqlite") {
      opts.sqlite = argv[++i];
    } else if (a === "--bucket") {
      opts.bucket = argv[++i];
    } else if (a === "--jurisdiction") {
      opts.jurisdiction = argv[++i] ?? "";
    } else if (a === "--yes") {
      opts.yes = true;
    } else if (!a.startsWith("-") && !opts.raceId) {
      opts.raceId = a.trim();
    } else {
      throw new Error(`Unknown option: ${a}`);
    }
  }
  if (!opts.raceId) {
    throw new Error("Missing <id>. Usage: nt race delete <id>");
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
  const opts = parseArgs(process.argv.slice(2));
  const dbPath = resolve(opts.sqlite);
  const db = existsSync(dbPath) ? new DatabaseSync(dbPath) : null;

  try {
    const raceRow = db
      ? (db
        .prepare("SELECT data FROM races WHERE id = ?")
        .get(opts.raceId) as { data: string } | undefined)
      : undefined;

    if (!raceRow && opts.localOnly) {
      console.error(`Race not found in ${opts.sqlite}: ${opts.raceId}`);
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
      !opts.localOnly ? "D1 (nanotime, remote)" : null,
      !opts.localOnly
        ? `R2 (${opts.bucket}, jurisdiction=${opts.jurisdiction || "default"}, remote)`
        : null,
      raceRow ? `SQLite (${opts.sqlite})` : null,
    ].filter(Boolean);

    console.log("DANGER — Permanent race deletion:");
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

    if (!opts.localOnly) {
      // Collect remote D1 chunk filenames BEFORE deleting rows so we also clean up R2 signal/raw objects
      try {
        const rawOut = execFileSync(
          "npx",
          [
            "wrangler",
            "d1",
            "execute",
            "nanotime",
            "--remote",
            "--json",
            "--command",
            `SELECT name, raw_name FROM race_signal_chunks WHERE race_id = '${opts.raceId}';`,
          ],
          { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" },
        );
        const parsed = JSON.parse(rawOut) as Array<{
          results?: Array<{ name?: string; raw_name?: string | null }>;
        }>;
        for (const block of parsed) {
          for (const row of block.results ?? []) {
            if (row.name) chunkFiles.add(`signal/${row.name}`);
            if (row.raw_name) chunkFiles.add(`raw/emit/${row.raw_name}`);
          }
        }
      } catch {
        // Proceed with local chunk list + standard snapshot files
      }

      const sql = [
        ...RACE_TABLES.map((t) => `DELETE FROM ${t} WHERE race_id = '${opts.raceId}';`),
        `DELETE FROM races WHERE id = '${opts.raceId}';`,
      ].join(" ");
      execFileSync(
        "npx",
        ["wrangler", "d1", "execute", "nanotime", "--remote", "--command", sql],
        { stdio: "inherit" },
      );
      console.log(`[d1]     Deleted race ${opts.raceId} from remote D1.`);

      const r2Targets = [...R2_FILES, ...chunkFiles];
      for (const file of r2Targets) {
        const key = `v0/race/${opts.raceId}/${file}`;
        const args = [
          "wrangler",
          "r2",
          "object",
          "delete",
          `${opts.bucket}/${key}`,
          "--remote",
        ];
        if (opts.jurisdiction) args.push("--jurisdiction", opts.jurisdiction);
        execFileSync("npx", args, { stdio: "pipe" });
        console.log(`[r2]     Deleted ${key}`);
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
  } finally {
    db?.close();
  }
};

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
