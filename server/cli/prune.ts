#!/usr/bin/env node
import "../helpers/temporal_polyfill.ts";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { DatabaseSync } from "node:sqlite";
import { ndjson } from "../helpers/json.ts";
import {
  applyPruneSqlite,
  buildPruneSqlStatements,
  type PruneScanReport,
  scanOutOfRange,
} from "../storage/prune.ts";
import {
  publishRaceSnapshots,
  type R2BucketLike,
  type R2PutOptions,
} from "../storage/r2_snapshots.ts";
import { rawEmitChunkKey, signalChunkKey } from "../storage/signal_chunks.ts";
import { SqliteStorage } from "../storage/sqlite.ts";

import {
  applyEnvSelection,
  type CliEnv,
  DEFAULT_BUCKET,
  DEFAULT_D1,
  DEFAULT_JURISDICTION,
  DEFAULT_SQLITE,
  matchEnvArg,
  REPO_ROOT,
  resolveWranglerCmd,
  toR2UploadBuffer,
  wranglerEnv,
} from "./remote_cf.ts";

const HELP = `Usage: nt prune [options]

Find and optionally delete time signals (race_tag_signals, race_gate_signals,
race_events) and raw Emit incidents outside race calendar date ranges.

Preview mode is the default — nothing is modified unless --delete is passed.

Options:
  --race <id>         Only inspect/prune a single race ID (default: all races)
  --pad-days <n>      Expand each race's date range by N days on each side (default: 0)
  --sample <n>        Sample rows to show per group in preview (default: 5)
  --delete            Delete out-of-range rows (prompts for confirmation unless --yes)
  --env <env>         Target environment: local (default) | production
                      (with --delete --env=production, also prunes D1 & re-seeds R2 chunks)
  --sqlite <path>     SQLite DB path (default: server/t0.db)
  --d1 <name>         Cloudflare D1 database name for production (default: nanotime)
  --bucket <name>     R2 bucket name for production (default: nanotime)
  --jurisdiction <j>  R2 jurisdiction for production (default: eu)
  --json              Output NDJSON preview/summary records
  --yes               Skip interactive confirmation prompt when using --delete
  -h, --help          Show this help

Examples:
  nt prune
  nt prune --race 01m9kc47jfktztms0x6rgpv8h7
  nt prune --json
  nt prune --delete
  nt prune --delete --env=production
`;

interface CliOpts {
  raceId?: string;
  padDays: number;
  sampleLimit: number;
  doDelete: boolean;
  env: CliEnv;
  remote: boolean;
  sqlite: string;
  d1: string;
  bucket: string;
  jurisdiction: string;
  asJson: boolean;
  yes: boolean;
}

const parseArgs = (argv: string[]): CliOpts => {
  let envSel: CliEnv | undefined;
  const opts: CliOpts = {
    padDays: 0,
    sampleLimit: 5,
    doDelete: false,
    env: "local",
    remote: false,
    sqlite: DEFAULT_SQLITE,
    d1: DEFAULT_D1,
    bucket: DEFAULT_BUCKET,
    jurisdiction: DEFAULT_JURISDICTION,
    asJson: false,
    yes: false,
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
      console.log(HELP);
      process.exit(0);
    } else if (a === "--race" || a === "--race-id") {
      opts.raceId = argv[++i]?.trim();
    } else if (a === "--pad-days") {
      const n = Number(argv[++i]);
      if (!Number.isFinite(n) || n < 0) {
        throw new Error("--pad-days must be a non-negative integer");
      }
      opts.padDays = Math.floor(n);
    } else if (a === "--sample") {
      const n = Number(argv[++i]);
      if (!Number.isFinite(n) || n < 0) {
        throw new Error("--sample must be a non-negative integer");
      }
      opts.sampleLimit = Math.floor(n);
    } else if (a === "--delete") {
      opts.doDelete = true;
    } else if (a === "--remote") {
      envSel = applyEnvSelection(envSel, "production");
    } else if (a === "--local") {
      envSel = applyEnvSelection(envSel, "local");
    } else if (a === "--sqlite" || a === "--sqlite-path") {
      opts.sqlite = argv[++i];
    } else if (a === "--d1") {
      opts.d1 = argv[++i];
    } else if (a === "--bucket") {
      opts.bucket = argv[++i];
    } else if (a === "--jurisdiction") {
      opts.jurisdiction = argv[++i] ?? "";
    } else if (a === "--json") {
      opts.asJson = true;
    } else if (a === "--yes") {
      opts.yes = true;
    } else {
      throw new Error(`Unknown option: ${a}`);
    }
  }
  opts.env = envSel ?? "local";
  opts.remote = opts.env === "production";
  if (opts.remote && !opts.doDelete) {
    throw new Error("--env=production requires --delete");
  }
  return opts;
};

const truncate = (s: string, max = 96): string =>
  s.length <= max ? s : `${s.slice(0, max - 1)}…`;

const emitNdjsonReport = (
  report: PruneScanReport,
  mode: "preview" | "deleted",
  extraSummary: Record<string, unknown> = {},
) => {
  for (const r of report.raceReports) {
    ndjson({
      kind: "race_signals",
      raceId: r.raceId,
      raceName: r.raceName,
      timeZone: r.timeZone,
      fromDate: r.fromDate,
      untilDate: r.untilDate,
      counts: r.counts,
      byDate: r.byDate,
      staleChunks: r.staleChunks.map((c) => ({
        seq: c.seq,
        name: c.name,
        raw: c.raw ?? null,
        lines: c.lines,
      })),
      samples: r.samples,
    });
  }
  for (const g of report.rawIncidents) {
    ndjson({
      kind: "raw_incidents",
      unitId: g.unitId,
      date: g.date,
      count: g.count,
      samples: g.samples,
    });
  }
  ndjson({
    kind: "summary",
    mode,
    racesScanned: report.racesScanned,
    padDays: report.padDays,
    ...report.totals,
    ...extraSummary,
  });
};

const printHumanPreview = (report: PruneScanReport, opts: CliOpts) => {
  const totalRows = report.totals.tagSignals +
    report.totals.gateSignals +
    report.totals.events +
    report.totals.rawIncidents;

  if (totalRows === 0) {
    console.log(
      `Clean: no out-of-range signals or raw incidents found across ${report.racesScanned} race(s) (padDays=${report.padDays}).`,
    );
    return;
  }

  console.log(
    `Out-of-range source preview (${report.racesScanned} race(s) scanned, padDays=${report.padDays}):\n`,
  );

  if (report.raceReports.length > 0) {
    console.log("=== Per-race signals outside race date range ===");
    for (const r of report.raceReports) {
      const range = r.fromDate === r.untilDate
        ? r.fromDate
        : `${r.fromDate} .. ${r.untilDate}`;
      console.log(`\n${r.raceId}  ${r.raceName}`);
      console.log(`  Allowed dates: ${range} (${r.timeZone})`);
      console.log(
        `  Out-of-range:  tag_signals=${r.counts.tagSignals}, gate_signals=${r.counts.gateSignals}, events=${r.counts.events}`,
      );
      if (r.byDate.length > 0) {
        const first = r.byDate[0].date;
        const last = r.byDate[r.byDate.length - 1].date;
        console.log(
          `  Dates (${r.byDate.length}):    ${first} .. ${last}`,
        );
        const dateChips = r.byDate.map((b) => {
          const parts: string[] = [];
          if (b.tagSignals) parts.push(`${b.tagSignals}t`);
          if (b.gateSignals) parts.push(`${b.gateSignals}g`);
          if (b.events) parts.push(`${b.events}e`);
          return `${b.date}(${parts.join("/")})`;
        });
        const shown = dateChips.length <= 12
          ? dateChips.join(", ")
          : `${dateChips.slice(0, 6).join(", ")}, … (+${
            dateChips.length - 9
          } more), ${dateChips.slice(-3).join(", ")}`;
        console.log(`  Breakdown:     ${shown}`);
      }
      if (r.staleChunks.length > 0) {
        const rawCount = r.staleChunks.filter((c) => Boolean(c.raw)).length;
        console.log(
          `  Stale chunks:  ${r.staleChunks.length} signal/*.ndjson + ${rawCount} raw/emit/*.txt`,
        );
      }
      if (r.samples.length > 0) {
        console.log("  Samples:");
        for (const s of r.samples) {
          console.log(`    [${s.table}] ${s.iso}  ${s.detail}`);
        }
      }
    }
    console.log("");
  }

  if (report.rawIncidents.length > 0) {
    console.log(
      "=== Raw Emit incidents outside all race (unit, date) windows ===",
    );
    console.log(
      `${"DATE".padEnd(10)} | ${"UNIT".padEnd(10)} | ${
        "ROWS".padStart(5)
      } | SAMPLE`,
    );
    console.log(
      `${"-".repeat(10)}-+-${"-".repeat(10)}-+-${"-".repeat(5)}-+-${
        "-".repeat(48)
      }`,
    );
    for (const g of report.rawIncidents) {
      const sampleText = g.samples[0]
        ? truncate(g.samples[0].raw.replace(/\s+/g, " "), 72)
        : "-";
      console.log(
        `${g.date.padEnd(10)} | ${String(g.unitId).padEnd(10)} | ${
          String(g.count).padStart(5)
        } | ${sampleText}`,
      );
    }
    console.log("");
  }

  console.log("=== Summary ===");
  console.log(`  Races affected:    ${report.totals.racesAffected}`);
  console.log(`  race_tag_signals:  ${report.totals.tagSignals}`);
  console.log(`  race_gate_signals: ${report.totals.gateSignals}`);
  console.log(`  race_events:       ${report.totals.events}`);
  console.log(`  incidents (raw):   ${report.totals.rawIncidents}`);
  if (report.totals.staleSignalChunks > 0 || report.totals.staleRawChunks > 0) {
    console.log(
      `  Stale R2 chunks:   ${report.totals.staleSignalChunks} signal + ${report.totals.staleRawChunks} raw`,
    );
  }

  if (!opts.doDelete) {
    const raceFlag = opts.raceId ? ` --race ${opts.raceId}` : "";
    const padFlag = opts.padDays > 0 ? ` --pad-days ${opts.padDays}` : "";
    console.log(
      `\nPreview only — nothing deleted. Run:\n  nt prune${raceFlag}${padFlag} --delete           # local SQLite only\n  nt prune${raceFlag}${padFlag} --delete --remote  # local SQLite + remote D1 + EU R2 re-seed`,
    );
  }
};

const createRemoteR2Bucket = (
  bucket: string,
  jurisdiction: string,
  tmpDir: string,
  log: (msg: string) => void,
): R2BucketLike => ({
  async put(
    key: string,
    value: string | ArrayBuffer | ArrayBufferView | ReadableStream,
    putOpts?: R2PutOptions,
  ) {
    const buf = toR2UploadBuffer(value);
    const bytes = buf.byteLength;
    const ct = putOpts?.httpMetadata?.contentType ?? "application/octet-stream";
    const cc = putOpts?.httpMetadata?.cacheControl ?? "";
    const tmpFile = join(tmpDir, key.replace(/[^\w.-]/g, "_"));
    writeFileSync(tmpFile, buf);
    const args = [
      "r2",
      "object",
      "put",
      `${bucket}/${key}`,
      "--file",
      tmpFile,
      "--content-type",
      ct,
      "--remote",
    ];
    if (cc) args.push("--cache-control", cc);
    if (jurisdiction) args.push("--jurisdiction", jurisdiction);
    const w = resolveWranglerCmd(args);
    execFileSync(w.cmd, w.args, {
      cwd: REPO_ROOT,
      env: wranglerEnv(),
      stdio: "pipe",
    });
    log(`[r2:put] ${key.padEnd(58)} ${String(bytes).padStart(8)} B`);
  },
  async get() {
    return null;
  },
});

const deleteR2Object = (
  bucket: string,
  jurisdiction: string,
  key: string,
  log: (msg: string) => void,
) => {
  const args = [
    "r2",
    "object",
    "delete",
    `${bucket}/${key}`,
    "--remote",
  ];
  if (jurisdiction) args.push("--jurisdiction", jurisdiction);
  const w = resolveWranglerCmd(args);
  execFileSync(w.cmd, w.args, {
    cwd: REPO_ROOT,
    env: wranglerEnv(),
    stdio: "pipe",
  });
  log(`[r2:del] ${key}`);
};

const sqlStr = (value: string): string => `'${value.replace(/'/g, "''")}'`;

const main = async () => {
  const opts = parseArgs(process.argv.slice(2));
  const dbPath = resolve(opts.sqlite);
  if (!existsSync(dbPath)) {
    throw new Error(`SQLite database not found: ${dbPath}`);
  }

  const db = new DatabaseSync(dbPath);
  let report: PruneScanReport;
  try {
    report = scanOutOfRange(db, {
      raceId: opts.raceId,
      padDays: opts.padDays,
      sampleLimit: opts.sampleLimit,
    });

    const totalRows = report.totals.tagSignals +
      report.totals.gateSignals +
      report.totals.events +
      report.totals.rawIncidents;

    if (!opts.doDelete) {
      if (opts.asJson) {
        emitNdjsonReport(report, "preview");
      } else {
        printHumanPreview(report, opts);
      }
      return;
    }

    if (totalRows === 0) {
      if (opts.asJson) {
        emitNdjsonReport(report, "deleted", { deleted: 0 });
      } else {
        printHumanPreview(report, opts);
      }
      return;
    }

    if (!opts.asJson) {
      printHumanPreview(report, opts);
      const targets = [
        `SQLite (${opts.sqlite})`,
        ...(opts.remote
          ? [
            `D1 (${opts.d1}, remote)`,
            `R2 (${opts.bucket}, jurisdiction=${
              opts.jurisdiction || "default"
            }, remote)`,
          ]
          : []),
      ];
      console.log(`\nTargets: ${targets.join(" + ")}`);
    }

    if (!opts.yes) {
      if (!process.stdin.isTTY) {
        console.error(
          "Refusing to delete without interactive TTY confirmation (pass --yes to override).",
        );
        process.exit(1);
      }
      const rl = createInterface({
        input: process.stdin,
        output: process.stdout,
      });
      try {
        const answer = (
          await rl.question('\nType "prune" to confirm deletion: ')
        ).trim();
        if (answer !== "prune") {
          console.log("Aborted.");
          process.exit(1);
        }
      } finally {
        rl.close();
      }
    }

    const log = (msg: string) => {
      if (!opts.asJson) console.log(msg);
    };

    // 1. Delete from local SQLite
    const localRes = applyPruneSqlite(db, report);
    log(
      `[sqlite] Deleted tags=${localRes.tagSignalsDeleted}, gates=${localRes.gateSignalsDeleted}, events=${localRes.eventsDeleted}, incidents=${localRes.rawIncidentsDeleted}, cleared_chunks=${localRes.signalChunksCleared}`,
    );

    // Close raw DatabaseSync before remote/SqliteStorage re-seed
    db.close();

    let remoteD1Executed = false;
    let remoteR2Deleted = 0;
    let remoteR2Uploaded = 0;

    if (opts.remote) {
      const remoteTmpDir = mkdtempSync(join(tmpdir(), "nanotime-prune-d1-"));
      try {
        // 2. Delete from remote D1 via --file (avoids OS command-line length limits)
        const stmts = buildPruneSqlStatements(report);
        if (stmts.length > 0) {
          const deleteSqlFile = join(remoteTmpDir, "prune_delete.sql");
          writeFileSync(deleteSqlFile, stmts.join("\n") + "\n", "utf8");
          const w = resolveWranglerCmd([
            "d1",
            "execute",
            opts.d1,
            "--remote",
            "--file",
            deleteSqlFile,
          ]);
          execFileSync(w.cmd, w.args, {
            cwd: REPO_ROOT,
            env: wranglerEnv(),
            stdio: opts.asJson ? "pipe" : "inherit",
          });
          remoteD1Executed = true;
          log(`[d1]     Executed ${stmts.length} DELETE statement(s) on remote D1.`);
        }

        // 3. Delete stale R2 chunk objects for affected races
        for (const r of report.raceReports) {
          for (const c of r.staleChunks) {
            deleteR2Object(
              opts.bucket,
              opts.jurisdiction,
              signalChunkKey(r.raceId, c.name),
              log,
            );
            remoteR2Deleted++;
            if (c.raw) {
              deleteR2Object(
                opts.bucket,
                opts.jurisdiction,
                rawEmitChunkKey(r.raceId, c.raw),
                log,
              );
              remoteR2Deleted++;
            }
          }
        }

        // 4. Re-seed clean signal + meta snapshots for affected races & sync D1 manifest
        if (localRes.affectedRaceIds.length > 0) {
          const storage = new SqliteStorage(dbPath);
          try {
            const r2 = createRemoteR2Bucket(
              opts.bucket,
              opts.jurisdiction,
              remoteTmpDir,
              log,
            );
            const d1ChunkInserts: string[] = [];

            for (const raceId of localRes.affectedRaceIds) {
              const race = await storage.getRace(raceId);
              if (!race) continue;
              const res = await publishRaceSnapshots(race, storage, r2, {
                only: ["signal", "meta"],
                persistManifest: true,
              });
              remoteR2Uploaded += res.written.length;

              const newChunks = await storage.listRaceSignalChunks(raceId);
              d1ChunkInserts.push(
                `DELETE FROM race_signal_chunks WHERE race_id = ${sqlStr(raceId)};`,
              );
              for (const c of newChunks) {
                d1ChunkInserts.push(
                  `INSERT INTO race_signal_chunks (race_id, seq, name, line_count, from_ns, until_ns, raw_name, created_at) VALUES (${
                    sqlStr(raceId)
                  }, ${c.seq}, ${sqlStr(c.name)}, ${c.lines}, ${
                    c.fromNs ? sqlStr(c.fromNs) : "NULL"
                  }, ${c.untilNs ? sqlStr(c.untilNs) : "NULL"}, ${
                    c.raw ? sqlStr(c.raw) : "NULL"
                  }, ${sqlStr(c.createdAt)});`,
                );
              }
            }

            if (d1ChunkInserts.length > 0) {
              const syncSqlFile = join(remoteTmpDir, "prune_sync_chunks.sql");
              writeFileSync(syncSqlFile, d1ChunkInserts.join("\n") + "\n", "utf8");
              const w = resolveWranglerCmd([
                "d1",
                "execute",
                opts.d1,
                "--remote",
                "--file",
                syncSqlFile,
              ]);
              execFileSync(w.cmd, w.args, {
                cwd: REPO_ROOT,
                env: wranglerEnv(),
                stdio: opts.asJson ? "pipe" : "inherit",
              });
              log(
                `[d1]     Synced updated race_signal_chunks manifest for ${localRes.affectedRaceIds.length} race(s).`,
              );
            }
          } finally {
            await storage.close();
          }
        }
      } finally {
        rmSync(remoteTmpDir, { recursive: true, force: true });
      }
    } else if (localRes.affectedRaceIds.length > 0) {
      log(
        `\nNote: local race_signal_chunks cleared for ${localRes.affectedRaceIds.length} race(s). Run \`nt r2 seed --only signal,meta --env=production\` (or re-run with --env=production) to update R2.`,
      );
    }

    if (opts.asJson) {
      emitNdjsonReport(report, "deleted", {
        localDeleted: localRes,
        remoteD1Executed,
        remoteR2Deleted,
        remoteR2Uploaded,
      });
    }
  } finally {
    try {
      db.close();
    } catch {
      // already closed above before remote re-seed
    }
  }
};

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
