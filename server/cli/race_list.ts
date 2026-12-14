#!/usr/bin/env node
import "../helpers/temporal_polyfill.ts";
import { resolve } from "node:path";
import { ndjson } from "../helpers/json.ts";
import { SqliteStorage } from "../storage/sqlite.ts";

const HELP = `Usage: nt race list [options]

Options:
  --sqlite <path>   SQLite DB path (default: server/t0.db)
  --json            Output NDJSON (complete Race record per line)
  --summary         With --json, output summary fields only
  -h, --help        Show this help
`;

let sqlitePath = "server/t0.db";
let asJson = false;
let summary = false;

const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "-h" || a === "--help") {
    console.log(HELP);
    process.exit(0);
  } else if (a === "--sqlite") {
    sqlitePath = argv[++i];
  } else if (a === "--json") {
    asJson = true;
  } else if (a === "--summary") {
    summary = true;
  } else {
    console.error(`Unknown option: ${a}`);
    process.exit(1);
  }
}

const storage = new SqliteStorage(resolve(sqlitePath));
try {
  const races = await storage.listRaces({ limit: 500, reverse: true });
  const rows = await Promise.all(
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

  rows.sort((a, b) => b.date.localeCompare(a.date) || a.name.localeCompare(b.name));

  if (asJson) {
    for (const r of rows) {
      ndjson(
        summary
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
} finally {
  await storage.close();
}
