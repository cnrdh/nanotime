#!/usr/bin/env node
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
  matchEnvArg,
  sqlString,
} from "./remote_cf.ts";
import { connectRaceDeleteRemote, type RaceDeleteRemote } from "./race_delete_remote.ts";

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

export const RACE_TABLES = [
  "race_athletes",
  "race_tag_signals",
  "race_gate_signals",
  "race_results",
  "race_signal_cursors",
  "race_signal_chunks",
  "race_events",
] as const;

interface InventoryRow {
  name: string;
  n: number;
  data: string | null;
}

// D1 limits compound SELECT terms. Scalar counts keep this one small query,
// including child rows that can survive a missing parent record.
const inventorySql = (raceId: string) => "SELECT " + [
  `(SELECT count(*) FROM races WHERE id = ${sqlString(raceId)}) AS races`,
  `(SELECT data FROM races WHERE id = ${sqlString(raceId)}) AS data`,
  ...RACE_TABLES.map((table) =>
    `(SELECT count(*) FROM ${table} WHERE race_id = ${sqlString(raceId)}) AS ${table}`),
].join(", ") + ";";

const inventoryRows = (rows: Record<string, unknown>[]): InventoryRow[] => {
  if (rows.length !== 1) throw new Error("Incomplete race inventory; refusing deletion");
  return validateInventory(["races", ...RACE_TABLES].map((name) => ({
    name,
    n: rows[0][name] as number,
    data: name === "races" ? rows[0].data as string | null : null,
  })));
};

const validateInventory = (rows: InventoryRow[]): InventoryRow[] => {
  const expected = new Set<string>(["races", ...RACE_TABLES]);
  if (rows.length !== expected.size || rows.some((r) =>
    !expected.delete(r.name) || !Number.isSafeInteger(r.n) || r.n < 0)) {
    throw new Error("Incomplete race inventory; refusing deletion");
  }
  return rows;
};

const totalRows = (rows: InventoryRow[]) => rows.reduce((sum, row) => sum + row.n, 0);

const deleteSql = (raceId: string) => [
  ...RACE_TABLES.map((table) => `DELETE FROM ${table} WHERE race_id = ${sqlString(raceId)};`),
  `DELETE FROM races WHERE id = ${sqlString(raceId)};`,
].join("\n");

const confirmDeletion = async (raceId: string): Promise<boolean> => {
  if (!process.stdin.isTTY) {
    throw new Error("Refusing to delete without interactive TTY confirmation (pass --yes to override).");
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(`\nType "${raceId}" to confirm deletion: `)).trim() === raceId;
  } finally {
    rl.close();
  }
};

export const runRaceDelete = async (opts: RaceDeleteOpts, deps: {
  connectRemote?: typeof connectRaceDeleteRemote;
  confirm?: (raceId: string) => Promise<boolean>;
  log?: (line: string) => void;
} = {}): Promise<void> => {
  const log = deps.log ?? console.log;
  if (opts.help) {
    log(HELP);
    return;
  }
  if (!/^[a-zA-Z0-9_-]+$/.test(opts.raceId)) throw new Error("Invalid race ID");
  const dbPath = resolve(opts.sqlite);
  const db = existsSync(dbPath) ? new DatabaseSync(dbPath) : null;
  const prefix = `v0/race/${opts.raceId}/`;
  let remote: RaceDeleteRemote | undefined;
  try {
    const localRows = db ? inventoryRows(db.prepare(inventorySql(opts.raceId)).all() as Record<string, unknown>[]) : [];
    let remoteRows: InventoryRow[] = [];
    let keys: string[] = [];
    if (opts.remote) {
      remote = await (deps.connectRemote ?? connectRaceDeleteRemote)(opts);
      // Both inventories must succeed before prompting or mutating anything.
      // R2 may contain orphaned snapshots/chunks even without a D1 race row.
      const [results, listed] = await Promise.all([
        remote.query(inventorySql(opts.raceId)),
        remote.listKeys(prefix),
      ]);
      remoteRows = inventoryRows(results.flatMap((r) => r.results));
      keys = listed;
      if (keys.some((key) => !key.startsWith(prefix))) throw new Error("R2 inventory contains a key outside the selected race");
    }
    if (totalRows(localRows) === 0 && totalRows(remoteRows) === 0 && keys.length === 0) {
      log(`Nothing to delete: ${opts.raceId} (${opts.remote ? "SQLite, D1 and R2 checked" : "local SQLite"}).`);
      return;
    }
    const raceJson = [...remoteRows, ...localRows].find((r) => r.name === "races" && r.data)?.data;
    const race = raceJson ? JSON.parse(raceJson) as { name?: string; active?: { from?: string } } : null;
    log(opts.dryRun ? "DRY-RUN — Permanent race deletion preview:" : "DANGER — Permanent race deletion:");
    log(`  ID:       ${opts.raceId}`);
    if (race) {
      log(`  Name:     ${race.name ?? "(unnamed)"}`);
      log(`  Date:     ${(race.active?.from ?? "").slice(0, 10) || "-"}`);
    }
    const targets: string[] = [];
    if (totalRows(localRows)) targets.push(`SQLite (${opts.sqlite}, ${totalRows(localRows)} rows)`);
    if (totalRows(remoteRows)) targets.push(`D1 (${opts.d1}, remote, ${totalRows(remoteRows)} rows)`);
    if (keys.length) targets.push(`R2 (${opts.bucket}, jurisdiction=${opts.jurisdiction || "default"}, remote, ${keys.length} objects)`);
    log(`  Targets:  ${targets.join(" + ")}`);
    if (opts.dryRun) {
      log("\n[dry-run] No changes made.");
      return;
    }
    if (!opts.yes && !await (deps.confirm ?? confirmDeletion)(opts.raceId)) {
      throw new Error("Aborted.");
    }
    if (remote && totalRows(remoteRows)) {
      const results = await remote.query(deleteSql(opts.raceId));
      if (results.length !== RACE_TABLES.length + 1 || results.some((r) =>
        r.success !== true || !Number.isSafeInteger(r.meta?.changes) || r.meta!.changes! < 0)) {
        throw new Error("D1 did not confirm affected-row counts; retry to inspect remaining data");
      }
      const deleted = results.reduce((sum, r) => sum + r.meta!.changes!, 0);
      log(`[d1:rem]  ${deleted ? `Deleted ${deleted} row(s)` : "No rows remaining"} for ${opts.raceId} in ${opts.d1}.`);
    }
    if (remote && keys.length) {
      const deleted = await remote.deleteKeys(prefix, keys);
      log(`[r2:rem]  Deleted ${deleted} object(s) under ${prefix}`);
    }
    if (db && totalRows(localRows)) {
      db.exec("BEGIN");
      try {
        let deleted = 0;
        for (const table of RACE_TABLES) {
          deleted += Number(db.prepare(`DELETE FROM ${table} WHERE race_id = ?`).run(opts.raceId).changes);
        }
        deleted += Number(db.prepare("DELETE FROM races WHERE id = ?").run(opts.raceId).changes);
        db.exec("COMMIT");
        log(`[sqlite] Deleted ${deleted} row(s) for ${opts.raceId} from ${opts.sqlite}.`);
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    }
    if (!opts.remote) log("Note: deleted from local SQLite only. Pass --env=production to also delete from production D1 + R2.");
  } finally {
    db?.close();
  }
};

const isDirectRun = () =>
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectRun()) {
  const main = async () => runRaceDelete(parseRaceDeleteArgs(process.argv.slice(2)));
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
