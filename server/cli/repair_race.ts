#!/usr/bin/env node
import "../helpers/temporal_polyfill.ts";
import { DatabaseSync } from "node:sqlite";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { SqliteStorage } from "../storage/sqlite.ts";
import { fetchEliteSnapshot, type EliteSnapshot } from "../repair/elite_evidence.ts";
import { applyRepair, createRepairPlan, parseRepairPlan, planNdjson, readRepairState, reportNdjson, rollbackRepair, simulateRepair } from "../repair/race_repair.ts";

export const REPAIR_HELP = `nt race repair — reviewed local SQLite timing repairs

plan      --race-id ID --id ELITE_ID --start-receivers PRIMARY,BACKUP --out plan.ndjson
          [--all-supported | --tags TAG,TAG] [--elite-snapshot source.json]
simulate  --plan plan.ndjson --out report.ndjson [--bib 532,586]
apply     --plan plan.ndjson --accept-report REPORT_ID [--receipt receipt.json]
rollback  --batch BATCH_ID [--receipt rollback.json]

All commands accept --sqlite PATH (default: server/t0.db).
Plan/simulate read a consistent snapshot and never write race data.
Plan selects no chip links unless --all-supported or --tags is explicit.
Receivers are an ordered, exclusive F0-1 allowlist, independent of timer role.
Start selection preserves operator edits and replays proven legacy automatic starts.
Every selected chip must match all available official intermediate runtimes at
six or more distinct checkpoints, with a unique athlete match across the race.
DNS/DNF/DSQ/LPD and ambiguous official identities cannot qualify.
--bib only filters displayed simulation changes; it never narrows validation.
Apply requires the exact reviewed report ID, locks/rechecks all inputs, and writes
one atomic batch. Repeating apply is a no-op; a rolled-back batch cannot reapply.
Rollback appends void events, preserves later edits, and restores only this
batch's receiver policy. Roll back later repair batches first.
Files are created exclusively: use a new filename when regenerating a plan.
Raw signals and cached starter records are never rewritten.
`;

export async function runRepairCli(args: string[], log: (text: string) => void = console.log): Promise<void> {
  if (!args.length || args.includes("--help") || args.includes("-h")) { log(REPAIR_HELP); return; }
  const command = args[0];
  if (!["plan", "simulate", "apply", "rollback"].includes(command)) throw Error(`Unknown repair command: ${command}`);
  const options = new Map<string, string>();
  const allowed = new Set({
    plan: ["--race-id", "--id", "--start-receivers", "--all-supported", "--tags", "--elite-snapshot", "--out", "--sqlite"],
    simulate: ["--plan", "--out", "--bib", "--sqlite"],
    apply: ["--plan", "--accept-report", "--receipt", "--sqlite"],
    rollback: ["--batch", "--receipt", "--sqlite"],
  }[command]);
  for (let i = 1; i < args.length; i++) {
    const key = args[i];
    if (!allowed.has(key) || options.has(key)) throw Error(`Unknown or repeated option: ${key}`);
    const value = key === "--all-supported" ? "true" : args[++i];
    if (!value || value.startsWith("--")) throw Error(`Missing value for ${key}`);
    options.set(key, value);
  }
  const required = (key: string) => { const value = options.get(key); if (!value) throw Error(`Missing ${key}`); return value; };
  const csv = (key: string) => (options.get(key) ?? "").split(",").map(s => s.trim()).filter(Boolean);
  const emit = async (text: string, option: string, summary: unknown) => {
    const output = options.get(option);
    if (output) { await writeFile(resolve(output), text, { flag: "wx" }); log(JSON.stringify({ file: resolve(output), ...summary as object })); }
    else log(text.trimEnd());
  };
  let snapshot: EliteSnapshot | undefined;
  if (command === "plan") {
    required("--race-id"); required("--start-receivers");
    if (options.has("--tags") && options.has("--all-supported")) throw Error("Choose --tags or --all-supported");
    snapshot = options.has("--elite-snapshot") ? JSON.parse(await readFile(resolve(required("--elite-snapshot")), "utf8"))
      : await fetchEliteSnapshot(Number(required("--id")), process.env.NSFTIMING_API_KEY ?? "");
    if (!Number.isSafeInteger(snapshot!.eliteRaceId) || snapshot!.eliteRaceId <= 0) throw Error("Snapshot requires eliteRaceId metadata");
    if (options.has("--id") && Number(options.get("--id")) !== snapshot!.eliteRaceId) throw Error("Snapshot Elite race ID differs from --id");
  }
  const plan = options.has("--plan") ? parseRepairPlan(await readFile(resolve(required("--plan")), "utf8")) : undefined;
  if (command === "simulate" || command === "apply") required("--plan");
  const readonly = command === "plan" || command === "simulate";
  const db = new DatabaseSync(resolve(options.get("--sqlite") ?? "server/t0.db"), { readOnly: readonly, readBigInts: true } as any);
  db.exec("PRAGMA busy_timeout=5000");
  const storage = new SqliteStorage(db);
  try {
    if (readonly) {
      db.exec("BEGIN");
      let state;
      try { state = await readRepairState(storage, plan?.raceId ?? required("--race-id")); db.exec("COMMIT"); }
      catch (error) { db.exec("ROLLBACK"); throw error; }
      if (command === "plan") {
        const prepared = await createRepairPlan(state, snapshot!, { receiverPriority: csv("--start-receivers"), allSupported: options.has("--all-supported"), tags: csv("--tags") });
        await emit(planNdjson(prepared), "--out", { planId: prepared.planId, candidates: prepared.candidates.length, selectedLinks: prepared.candidates.filter(c => c.selected).length });
      } else {
        const bibs = csv("--bib").map(Number);
        if (bibs.some(b => !Number.isSafeInteger(b) || b < 0)) throw Error("Invalid --bib");
        const report = await simulateRepair(state, plan!);
        await emit(reportNdjson(report, bibs), "--out", { reportId: report.reportId, ...report.counts });
      }
    } else {
      const outcome = command === "apply" ? await applyRepair(db, storage, plan!, required("--accept-report"))
        : await rollbackRepair(db, storage, required("--batch"));
      // The receipt is durable in SQLite even if writing the optional file fails.
      await emit(JSON.stringify(outcome) + "\n", "--receipt", outcome);
    }
  } finally { await storage.close(); db.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runRepairCli(process.argv.slice(2)).catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
}
