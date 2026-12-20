#!/usr/bin/env node
import { DatabaseSync } from "node:sqlite";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { SqliteStorage } from "../storage/sqlite.ts";
import { recomputeRaceResults } from "../timing/engine.ts";
import { reduceRaceStateFromStorage } from "../timing/reduce_race.ts";
import { findRacingChips, placeholderFor, placeholderStart, projectRacingChips, type RacingChipOptions } from "../timing/racing_chips.ts";
import { DEFAULT_SQLITE } from "./remote_cf.ts";

export const RACING_CHIPS_HELP = `nt tag racing-chips — Discover racing chips, then identify their bearers

Usage: nt tag racing-chips <race-id> [options]

Read-only by default. Every chip with a complete ordered course trace is reported
when its segment pace is plausible or reference times are unavailable. Identity,
class and start uncertainty do NOT hide racing chips. Matching chips are grouped.
Uses only local race data. Discovery does not require a bearer match.
An unknown bearer remains listed, including when no start-gate read is available.

Options:
  --race, --race-id <id>        Race to inspect
  --tag <n[,n...]>             Display/apply selected chips; checks remain global
  --class <name>               Select a plausible class; never hides start collisions
  --start <HH:MM:SS[.nnn]|ISO> Confirm start for one --tag (race-local time)
  --fingerprint-ms <integer>   Max difference at EVERY course checkpoint (default 50; 0–250)
  --all                       Also show chips with insufficient/implausible course evidence
  --json                      Compact NDJSON (one row per chip/bearer group)
  --verbose                   Include detailed course, start and bearer evidence
  --apply                     Admit ready candidates as EmiTag starters and recompute results
  --sqlite, --sqlite-path <p>  Local SQLite database (default: ${DEFAULT_SQLITE})
  --env local                 Local SQLite only in this first version
  -h, --help                  Show help

The table leads with raw read count, intermediate count, finish and bearer match.
Use --verbose for checkpoint traces and admission reasons. Compact JSON includes
tags, reads, racing, splits, course, finish, bearer and admission. A known bearer
adds bib/name; successful admission adds applied:true.

Admission is stricter than discovery: "ready" means eligible for explicit --apply.
No known starter may be within ±3 seconds of its proposed start or uncertainty
interval. An inferred start requires --start confirmation. Class ranges
are heuristics: 75–150% of observed elapsed extremes, 65–175% for each leg,
at least 3 complete reference finishers, and the class's scheduled start block.
Ambiguous class/start/course or conflicting fingerprints remain review-only.
Grouping requires all chips to agree pairwise; it never follows a similarity chain.

--apply is transactional and idempotent. Every grouped chip belongs to ONE
placeholder/rank. The shared timing engine must preserve all existing racers'
start/finish/elapsed/status; otherwise admission is blocked for review.
Individual-start, single-run standard races only. No race data changes on preview.
`;

export interface RacingChipsConfig extends RacingChipOptions {
  raceId?: string; sqlitePath: string; tags: string[];
  apply: boolean; all: boolean; json: boolean; verbose: boolean; help: boolean;
}
export function parseRacingChipsArgs(argv: string[]): RacingChipsConfig {
  const c: RacingChipsConfig = { sqlitePath: DEFAULT_SQLITE, tags: [], apply: false, all: false, json: false, verbose: false, help: false };
  let start: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const [flag, ...inline] = argv[i].split("=");
    const value = () => {
      const v = inline.length ? inline.join("=") : argv[++i];
      if (!v || v.startsWith("--")) throw Error(`Missing value for ${flag}`);
      return v;
    };
    switch (flag) {
      case "--help": case "-h": c.help = true; break;
      case "--apply": c.apply = true; break;
      case "--all": c.all = true; break;
      case "--json": c.json = true; break;
      case "--verbose": c.verbose = true; break;
      case "--race": case "--race-id": c.raceId = value(); break;
      case "--sqlite": case "--sqlite-path": c.sqlitePath = value(); break;
      case "--class": c.className = value(); break;
      case "--start": start = value(); break;
      case "--tag":
        for (const t of value().split(",")) {
          if (!/^[1-9]\d*$/.test(t)) throw Error(`Invalid chip: ${t}`);
          c.tags.push(t);
        }
        break;
      case "--fingerprint-ms": c.fingerprintMs = Number(value()); break;
      case "--env": if (value() !== "local") throw Error("racing-chips currently supports --env local only"); break;
      default:
        if (flag.startsWith("-") || c.raceId) throw Error(`Unexpected argument: ${argv[i]}`);
        c.raceId = argv[i];
    }
  }
  c.tags = [...new Set(c.tags)];
  if (start) {
    if (c.tags.length !== 1) throw Error("--start requires exactly one --tag");
    c.start = { tag: c.tags[0], value: start };
  }
  return c;
}

export async function runRacingChipsCli(config: RacingChipsConfig, io: {
  log?: (s: string) => void; error?: (s: string) => void;
} = {}): Promise<number> {
  const log = io.log ?? console.log, error = io.error ?? console.error;
  if (config.help) { log(RACING_CHIPS_HELP); return 0; }
  if (!config.raceId) throw Error("Race id required; try nt tag racing-chips --help");
  const db = new DatabaseSync(resolve(config.sqlitePath), { readOnly: !config.apply, readBigInts: true });
  let storage: SqliteStorage | undefined;
  let transaction = false;
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    storage = new SqliteStorage(db);
    // Apply takes the lock BEFORE reading candidates, ownership or signals.
    db.exec(config.apply ? "BEGIN IMMEDIATE" : "BEGIN"); transaction = true;
    const race = await storage.getRace(config.raceId);
    if (!race) throw Error(`Race not found: ${config.raceId}`);
    const initialStarters = await storage.listRaceAthletes(race.id);
    const state = await reduceRaceStateFromStorage(race, storage, { athletes: initialStarters });
    const report = findRacingChips(race, state, config);
    const selected = report.candidates.filter(r => !config.tags.length || r.tags.some(t => config.tags.includes(t)));
    for (const tag of config.tags) if (!selected.some(r => r.tags.includes(tag))) throw Error(`Tag ${tag} is not an unassigned chip or an existing EmiTag placeholder`);
    const projected = projectRacingChips(race, state, selected, initialStarters);
    const admitted: string[] = [];
    if (config.apply) {
      if (config.tags.length && selected.some(r => r.status !== "ready" && r.status !== "existing")) {
        throw Error(`Selected candidate needs review: ${selected.filter(r => r.status !== "ready" && r.status !== "existing").map(r => `${r.name}: ${r.reasons.join("; ")}`).join(" | ")}`);
      }
      for (const row of selected.filter(r => r.status === "ready")) {
        if (await storage.getRaceAthlete(race.id, row.athleteId)) throw Error(`Placeholder id already exists: ${row.athleteId}`);
        await storage.saveRaceAthlete(race.id, placeholderFor(race, row));
        const saved = await storage.saveRaceEvent(race.id, placeholderStart(row));
        if (!saved.inserted) throw Error(`Start event already exists for ${row.name}; review before re-admission`);
        admitted.push(row.athleteId);
      }
      if (admitted.length) {
        const results = await recomputeRaceResults(race, storage);
        for (const actual of results) {
          const expected = projected.resultsByAthleteId.get(actual.athleteId);
          if (!expected || actual.startNs !== expected.startNs || actual.finishNs !== expected.finishNs ||
            actual.usedNs !== expected.usedNs || actual.status !== expected.status) throw Error("Persisted replay differs from preview; rolling back admission");
        }
      }
    }
    db.exec("COMMIT"); transaction = false;
    const visible = selected.filter(r => config.all || config.tags.length || r.racing.detected || r.status === "existing");
    const racing = selected.filter(r => r.racing.detected && r.status !== "existing");
    const summary = `${race.name}: ${report.unassignedTags} unassigned chips; ${racing.reduce((n, r) => n + r.tags.length, 0)} with racing traces in ${racing.length} bearer group(s). Bearers: ${racing.filter(r => r.bearer.status === "matched").length} matched, ${racing.filter(r => r.bearer.status === "possible").length} possible, ${racing.filter(r => r.bearer.status === "unmatched").length} unknown. New-result admission: ${selected.filter(r => r.status === "ready").length} ready. ${config.apply ? `Admitted ${admitted.length}.` : "Read-only preview."}`;
    if (config.json) error(summary); else {
      log(summary);
      log("TAGS | READS | INTERMEDIATES + FINISH | COURSE | CHIP FINISH | BEARER | NEW RESULT");
    }
    for (const row of visible) {
      if (config.json) {
        const { status, reasons, ...evidence } = row;
        if (config.verbose) {
          log(JSON.stringify({ raceId: race.id, ...evidence, admission: { status, reasons }, applied: admitted.includes(row.athleteId) }));
        } else {
          const course = row.racing.courses[0];
          const bearer = row.bearer.status === "matched" ? row.bearer.matches.find(m => m.supported) : undefined;
          log(JSON.stringify({
            tags: row.tags, reads: row.racing.readCount, racing: row.racing.detected,
            splits: course?.intermediateCount ?? null, course: course?.group ?? null, finish: course?.finish ?? null,
            bearer: row.bearer.status, ...(bearer ? { bib: bearer.bib, name: bearer.name } : {}),
            admission: status, ...(admitted.includes(row.athleteId) ? { applied: true } : {}),
          }));
        }
      }
      else {
        const h = row.selected;
        const course = row.racing.courses[0];
        const supported = row.bearer.matches.filter(m => m.supported);
        const bearer = row.bearer.status === "matched" ? [...new Set(supported.map(m => `${m.bib ?? m.athleteId} ${m.name}`))].join(" / ")
          : row.bearer.status === "possible" ? `Unresolved (${new Set(row.bearer.matches.map(m => m.athleteId)).size} possible)`
          : row.bearer.status === "existing" ? "Already admitted" : "Unknown";
        log([row.tags.join(", "), row.racing.readCount, course ? `${course.intermediateCount} + finish` : "Incomplete", course?.group ?? "—", course?.finish ?? "—", bearer, row.status].join(" | "));
        if (!config.verbose) continue;
        if (course) log(`  Observed: ${course.firstPass} → ${course.finish} (${course.observedDuration} from first split); pace ${course.pace}${course.plausibleClasses.length ? `; plausible classes: ${course.plausibleClasses.join(", ")}` : ""}`);
        if (row.fingerprint.length) log(`  Likely same bearer: ${row.fingerprint.map(f => `#${f.tag}, max checkpoint Δ ${f.maxCheckpointDiffMs} ms`).join("; ")}`);
        for (const m of row.bearer.matches.filter(m => m.source !== "start-proximity")) {
          log(`  Bearer evidence: ${m.bib ?? m.athleteId} ${m.name}; ${m.source}${m.supported ? "" : " (partial)"}`);
        }
        if (h && row.bearer.status !== "matched") log(`  Provisional timing: start ${h.start} (${h.startSource}), elapsed ${h.elapsed}${row.rank !== null ? `, projected rank ${row.rank}` : ""}`);
        if (row.reasons.length) log(`  New-result admission: ${row.reasons.join("; ")}`);
      }
    }
    return 0;
  } finally {
    if (transaction) db.exec("ROLLBACK");
    await storage?.close(); db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { process.exitCode = await runRacingChipsCli(parseRacingChipsArgs(process.argv.slice(2))); }
  catch (e) { console.error(e instanceof Error ? e.message : String(e)); process.exitCode = 1; }
}
