#!/usr/bin/env node
import "../helpers/temporal_polyfill.ts";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ndjson } from "../helpers/json.ts";
import { SqliteStorage } from "../storage/sqlite.ts";
import type { Race } from "../types.ts";
import {
  applyEnvSelection,
  type CliEnv,
  DEFAULT_D1,
  DEFAULT_SQLITE,
  matchEnvArg,
  queryRemoteD1,
} from "./remote_cf.ts";

export const HELP = `Usage: nt race list [options]

List races in local SQLite (default) or production Cloudflare D1 (--env=production).

Options:
  --env <env>       Target environment: local (default) | production
  --d1 <name>       Cloudflare D1 database name for production (default: nanotime)
  --sqlite <path>   Local SQLite DB path (default: server/t0.db)
  --json            Output NDJSON (complete Race record per line)
  --summary         With --json, output summary fields only
  -h, --help        Show this help
`;

export interface RaceListOpts {
  env: CliEnv;
  sqlite: string;
  remote: boolean;
  d1: string;
  asJson: boolean;
  summary: boolean;
  help: boolean;
}

export const parseRaceListArgs = (argv: string[]): RaceListOpts => {
  let envSel: CliEnv | undefined;
  const opts: RaceListOpts = {
    env: "local",
    sqlite: DEFAULT_SQLITE,
    remote: false,
    d1: DEFAULT_D1,
    asJson: false,
    summary: false,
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
    } else if (a === "--d1") {
      const val = argv[++i];
      if (!val) throw new Error("Missing value for --d1");
      opts.d1 = val;
    } else if (a === "--sqlite" || a === "--sqlite-path") {
      const val = argv[++i];
      if (!val) throw new Error(`Missing value for ${a}`);
      opts.sqlite = val;
    } else if (a === "--json") {
      opts.asJson = true;
    } else if (a === "--summary") {
      opts.summary = true;
    } else {
      throw new Error(`Unknown option: ${a}`);
    }
  }
  opts.env = envSel ?? "local";
  opts.remote = opts.env === "production";
  return opts;
};

interface RaceListRow {
  race: Race & { dbUrl: string | null };
  id: string;
  date: string;
  eqEventId: number | null;
  starters: number;
  dbUrl: string | null;
  name: string;
}

const loadLocalRows = async (sqlitePath: string): Promise<RaceListRow[]> => {
  const storage = new SqliteStorage(resolve(sqlitePath));
  try {
    const races = await storage.listRaces({ limit: 500, reverse: true });
    return await Promise.all(
      races.map(async (r) => {
        const athletes = await storage.listRaceAthletes(r.id);
        const date = String(r.active?.from ?? "").slice(0, 10) || "-";
        return {
          race: { ...r, dbUrl: r.dbUrl ?? null },
          id: r.id,
          date,
          eqEventId: r.eqEventId ?? null,
          starters: athletes.length,
          dbUrl: r.dbUrl ?? null,
          name: r.name,
        };
      }),
    );
  } finally {
    await storage.close();
  }
};

const loadRemoteRows = (d1Name: string): RaceListRow[] => {
  const rawRows = queryRemoteD1<{ id: string; data: string; starters: number }>(
    d1Name,
    `SELECT r.id, r.data, (SELECT count(*) FROM race_athletes a WHERE a.race_id = r.id) AS starters FROM races r;`,
  );
  return rawRows.map((row) => {
    const r = JSON.parse(row.data) as Race;
    const date = String(r.active?.from ?? "").slice(0, 10) || "-";
    return {
      race: { ...r, dbUrl: r.dbUrl ?? null },
      id: r.id || row.id,
      date,
      eqEventId: r.eqEventId ?? null,
      starters: Number(row.starters ?? 0),
      dbUrl: r.dbUrl ?? null,
      name: r.name,
    };
  });
};

const main = async () => {
  const opts = parseRaceListArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(HELP);
    process.exit(0);
  }

  const rows = opts.remote
    ? loadRemoteRows(opts.d1)
    : await loadLocalRows(opts.sqlite);

  rows.sort((a, b) => b.date.localeCompare(a.date) || a.name.localeCompare(b.name));

  if (opts.asJson) {
    for (const r of rows) {
      ndjson(
        opts.summary
          ? {
            id: r.id,
            date: r.date,
            eqEventId: r.eqEventId,
            starters: r.starters,
            dbUrl: r.dbUrl,
            name: r.name,
          }
          : r.race,
      );
    }
  } else if (rows.length === 0) {
    console.log("No races found.");
  } else {
    console.log(
      `${"ID".padEnd(26)} | ${"DATE".padEnd(10)} | ${"EQ".padEnd(6)} | ${"ATH".padStart(4)} | ${"DB".padEnd(6)} | NAME`,
    );
    console.log(
      `${"-".repeat(26)}-+-${"-".repeat(10)}-+-${"-".repeat(6)}-+-${"-".repeat(4)}-+-${"-".repeat(6)}-+-${"-".repeat(32)}`,
    );
    for (const r of rows) {
      console.log(
        `${r.id.padEnd(26)} | ${r.date.padEnd(10)} | ${String(r.eqEventId ?? "-").padEnd(6)} | ${String(r.starters).padStart(4)} | ${String(r.dbUrl ?? "-").padEnd(6)} | ${r.name}`,
      );
    }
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
