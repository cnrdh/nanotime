import "../helpers/temporal_polyfill.ts";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { DatabaseSync } from "node:sqlite";
import type { StorageBackend, RaceResultRecord } from "../storage/types.ts";
import type { Race, Starter, StartGatePolicy } from "../types.ts";
import { reduceRaceState, reduceRaceStateFromStorage, type ReducedRaceState } from "../timing/reduce_race.ts";
import { recomputeRaceResults } from "../timing/engine.ts";
import type { TimeSignalEvent } from "../timing/signal_event.ts";
import { eliteProfiles, type EliteProfile, type EliteSnapshot } from "./elite_evidence.ts";

function canonical(value: any): any {
  if (typeof value === "bigint") return { __bigint: value.toString() };
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    if (typeof value.toJSON === "function") return canonical(value.toJSON());
    return Object.fromEntries(Object.keys(value).sort().filter(k => value[k] !== undefined).map(k => [k, canonical(value[k])]));
  }
  return value;
}
export const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");
const abs = (value: bigint) => value < 0n ? -value : value;
const tagsOf = (a: Starter) => [...new Set([...(a.tags ?? []), a.tag1, a.tag2].filter((t): t is string => Boolean(t)).map(String))];
const normalizeDevice = (s: string) => s.replace(/^emit:/, "").split(":")[0];
const material = ({ updatedAt: _, ...result }: RaceResultRecord) => result;

export async function repairEngineFingerprint(): Promise<string> {
  const names = ["race_repair.ts", "elite_evidence.ts", "../timing/reduce_race.ts", "../timing/engine.ts", "../timing/start_gate.ts", "../timing/signal_event.ts", "../timing/ideal.ts", "../helpers/fast_time.ts", "../types.ts"];
  return digest(await Promise.all(names.map(name => readFile(new URL(name, import.meta.url), "utf8"))));
}

export interface RepairState {
  race: Race;
  starters: Starter[];
  reduced: ReducedRaceState;
  fingerprint: string;
}
export async function readRepairState(storage: StorageBackend, raceId: string): Promise<RepairState> {
  const race = await storage.getRace(raceId);
  if (!race) throw Error(`Race not found: ${raceId}`);
  const starters = (await storage.listRaceAthletes(raceId)).sort((a, b) => a.id.localeCompare(b.id));
  const reduced = await reduceRaceStateFromStorage(race, storage, { athletes: starters, includeLiveEvents: false });
  return { race, starters, reduced, fingerprint: digest({ race, starters, signals: reduced.signalLog }) };
}

export interface SplitEvidence {
  checkpointId: string;
  signalId: string;
  receiver: string;
  rawNs: string;
  eliteClockNs: string;
  impliedStartNs: string;
}
export interface ChipMatch {
  athleteId: string;
  bib: number | null;
  name: string;
  matches: number;
  expected: number;
  existingReads: number;
  inferredStartNs: string | null;
  evidence: SplitEvidence[];
}
export interface RepairCandidate {
  tag: string;
  supported: boolean;
  selected: boolean;
  reasons: string[];
  best: ChipMatch | null;
  rivals: ChipMatch[];
}

/** The whole race is considered. Bib filters must never enter this matcher. */
export function chipCandidates(state: RepairState, profiles: EliteProfile[]): RepairCandidate[] {
  const owned = new Set(state.reduced.athletes.flatMap(tagsOf));
  const reads = new Map<string, { id: string; ns: bigint; receiver: string }[]>();
  for (const ev of state.reduced.signalLog) {
    if (ev.op !== "pass" || ev.src !== "emit" || !ev.tag || state.reduced.voidedTargets.has(ev.id)) continue;
    const receiver = normalizeDevice(ev.device ?? ev.timer ?? "");
    const list = reads.get(ev.tag) ?? [];
    list.push({ id: ev.id, ns: ev.ns, receiver }); reads.set(ev.tag, list);
  }
  const subjects = profiles.flatMap(profile => {
    const athlete = state.reduced.athletesById.get(profile.athleteId);
    if (!athlete || profile.ambiguous || (profile.status !== null && profile.status !== "FIN")) return [];
    const group = state.race.groups?.find(g => g.name === athlete.group);
    return [{ profile, athlete, checkpoints: profile.checkpoints.map(c => ({ ...c,
      receivers: new Set((group?.timers?.find(t => t.id === c.id)?.ids ?? []).map(normalizeDevice)),
    })) }];
  });
  const output: RepairCandidate[] = [];
  for (const [tag, tagReads] of reads) {
    if (owned.has(tag)) continue;
    const matches: ChipMatch[] = [];
    for (const { profile, athlete, checkpoints } of subjects) {
      const possible: (SplitEvidence & { ns: bigint; implied: bigint; order: number })[] = [];
      for (const c of checkpoints) for (const read of tagReads) {
        // ET clocks are often whole seconds; retain that uncertainty. The
        // independent runtime consistency check below is much tighter.
        if (!c.receivers.has(read.receiver) || abs(read.ns - BigInt(c.clockNs)) > BigInt(c.resolutionNs)) continue;
        const implied = read.ns - BigInt(c.runtimeNs);
        possible.push({ checkpointId: c.id, signalId: read.id, receiver: read.receiver, rawNs: read.ns.toString(),
          eliteClockNs: c.clockNs, impliedStartNs: implied.toString(), ns: read.ns, implied, order: c.order });
      }
      let best: typeof possible = [];
      for (const center of possible) {
        const cluster = possible.filter(p => abs(p.implied - center.implied) <= 5_000_000n)
          .sort((a, b) => a.order - b.order || (a.ns < b.ns ? -1 : a.ns > b.ns ? 1 : a.signalId.localeCompare(b.signalId)));
        const chosen: typeof possible = [], ids = new Set<string>(), checkpointsUsed = new Set<string>();
        for (const p of cluster) {
          if (ids.has(p.signalId) || checkpointsUsed.has(p.checkpointId) || (chosen.length && p.ns <= chosen.at(-1)!.ns)) continue;
          ids.add(p.signalId); checkpointsUsed.add(p.checkpointId); chosen.push(p);
        }
        if (chosen.length > best.length) best = chosen;
      }
      if (!best.length) continue;
      const ordered = best.map(p => p.implied).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
      matches.push({ athleteId: athlete.id, bib: athlete.bib ?? null, name: `${athlete.gn} ${athlete.fn}`.trim(),
        matches: best.length, expected: checkpoints.length, existingReads: tagsOf(athlete).reduce((n, t) => n + (reads.get(t)?.length ?? 0), 0),
        inferredStartNs: ordered[Math.floor(ordered.length / 2)].toString(),
        evidence: best.map(({ ns: _, implied: __, order: ___, ...evidence }) => evidence) });
    }
    matches.sort((a, b) => b.matches - a.matches || a.athleteId.localeCompare(b.athleteId));
    const best = matches[0] ?? null;
    const complete = matches.filter(m => m.expected >= 6 && m.matches === m.expected);
    const reasons: string[] = [];
    if (!best || best.expected < 6 || best.matches !== best.expected) reasons.push("requires every available intermediate and at least six distinct checkpoints");
    if (complete.length !== 1 || (best && matches.slice(1).some(m => m.matches >= best.matches - 1))) reasons.push("no sufficiently separated unique athlete match");
    if (best && profiles.find(p => p.athleteId === best.athleteId)?.elapsedNs === null) reasons.push("official finish is unavailable");
    output.push({ tag, supported: reasons.length === 0, selected: false, reasons, best, rivals: matches.slice(1, 6) });
  }
  return output.sort((a, b) => a.tag.localeCompare(b.tag));
}

export interface RepairPlan {
  kind: "repair-plan";
  version: 1;
  planId: string;
  raceId: string;
  createdAt: string;
  eventNs: string;
  engineFingerprint: string;
  inputFingerprint: string;
  source: { eliteRaceId: number; fetchedAt: string; fingerprint: string };
  policy: StartGatePolicy;
  profiles: EliteProfile[];
  candidates: RepairCandidate[];
}
export async function createRepairPlan(state: RepairState, snapshot: EliteSnapshot, options: {
  receiverPriority: string[]; allSupported?: boolean; tags?: string[];
}): Promise<RepairPlan> {
  const priority = options.receiverPriority.map(normalizeDevice);
  const configured = new Set(state.race.timers.flatMap(t => [t.id, String((t as { serial?: number }).serial ?? "")]).map(normalizeDevice));
  if (!priority.length || new Set(priority).size !== priority.length || priority.some(p => !p || !configured.has(p))) throw Error("Supply unique configured start receiver IDs in priority order");
  for (const receiver of priority) {
    if (!state.reduced.signalLog.some(e => e.op === "start" && e.src === "gate" && normalizeDevice(e.device ?? "") === receiver && !e.id.startsWith("gate-match:"))) {
      throw Error(`Receiver ${receiver} has no raw start trigger in this race`);
    }
  }
  const profiles = eliteProfiles(snapshot, state.race.active.timeZone || "Europe/Oslo");
  const candidates = chipCandidates(state, profiles);
  const requested = new Set(options.tags ?? []);
  for (const tag of requested) if (!candidates.some(c => c.tag === tag && c.supported)) throw Error(`Tag ${tag} has no supported unique match`);
  for (const c of candidates) c.selected = c.supported && (Boolean(options.allSupported) || requested.has(c.tag));
  let eventNs = Temporal.Now.instant().epochNanoseconds;
  for (const e of state.reduced.signalLog) if (e.ns >= eventNs) eventNs = e.ns + 1n;
  const body: Omit<RepairPlan, "planId"> = { kind: "repair-plan", version: 1, raceId: state.race.id,
    createdAt: new Date().toISOString(), eventNs: eventNs.toString(), engineFingerprint: await repairEngineFingerprint(),
    inputFingerprint: state.fingerprint, source: { eliteRaceId: snapshot.eliteRaceId, fetchedAt: snapshot.fetchedAt, fingerprint: digest(snapshot) },
    policy: { receiverPriority: priority, replayAutomatic: true }, profiles, candidates };
  return { ...body, planId: digest(body) };
}

export function planNdjson(plan: RepairPlan): string {
  const { profiles, candidates, ...header } = plan;
  return [header, ...profiles.map(profile => ({ kind: "elite-profile", profile })), ...candidates.map(candidate => ({ kind: "candidate", candidate }))]
    .map(row => JSON.stringify(row)).join("\n") + "\n";
}
export function parseRepairPlan(text: string): RepairPlan {
  const [header, ...rows] = text.trim().split(/\r?\n/).map(line => JSON.parse(line));
  if (header?.kind !== "repair-plan" || header.version !== 1 || rows.some(r => !["elite-profile", "candidate"].includes(r.kind))) throw Error("Invalid repair plan NDJSON");
  const plan: RepairPlan = { ...header, profiles: rows.filter(r => r.kind === "elite-profile").map(r => r.profile), candidates: rows.filter(r => r.kind === "candidate").map(r => r.candidate) };
  const { planId, ...body } = plan;
  if (digest(body) !== planId) throw Error("Plan fingerprint mismatch; regenerate instead of editing the file");
  return plan;
}

function policyRace(race: Race, policy: StartGatePolicy): Race {
  return { ...race, timing: { ...race.timing, startGate: policy } };
}
function planEvents(plan: RepairPlan): TimeSignalEvent[] {
  return plan.candidates.filter(c => c.selected).map(c => ({ v: 0, id: `repair:${plan.planId}:tag:${c.tag}`, op: "tag", src: "operator",
    ns: BigInt(plan.eventNs), athleteId: c.best!.athleteId, add: [c.tag], by: "nt race repair", note: `Reviewed repair ${plan.planId}; ${c.best!.matches}/${c.best!.expected} intermediate matches` }));
}
/** Millisecond display only; calculation and comparison retain the original ns. */
export function formatRepairTime(ns: bigint | null, signed = false): string | null {
  if (ns === null) return null;
  const ms = abs(ns) / 1_000_000n;
  const hours = (ms / 3_600_000n).toString().padStart(2, "0");
  const minutes = (ms / 60_000n % 60n).toString().padStart(2, "0");
  const seconds = (ms / 1000n % 60n).toString().padStart(2, "0");
  const millis = (ms % 1000n).toString().padStart(3, "0");
  return `${ns < 0n ? "-" : signed ? "+" : ""}${hours}:${minutes}:${seconds}.${millis}`;
}

function resultView(result: RaceResultRecord, profile: EliteProfile | undefined, zone: string, reduced: ReducedRaceState) {
  const clock = (ns: bigint | null) => ns === null ? null : Temporal.Instant.fromEpochNanoseconds(ns).toZonedDateTimeISO(zone).toString({ timeZoneName: "never" });
  const localClock = (ns: bigint | null) => ns === null ? null : Temporal.Instant.fromEpochNanoseconds(ns)
    .toZonedDateTimeISO(zone).toPlainTime().toString({ fractionalSecondDigits: 3, roundingMode: "trunc" });
  const elapsed = profile?.elapsedNs ? BigInt(profile.elapsedNs) : null;
  const diff = result.usedNs !== null && elapsed !== null ? result.usedNs - elapsed : null;
  return { start: clock(result.startNs), finish: clock(result.finishNs),
    startClock: localClock(result.startNs), finishClock: localClock(result.finishNs),
    elapsed: formatRepairTime(result.usedNs), eliteElapsed: formatRepairTime(elapsed), differenceFromElite: formatRepairTime(diff, true),
    startNs: result.startNs?.toString() ?? null,
    startSignal: reduced.startSignalByAthleteId.get(result.athleteId) ?? null,
    finishSignals: (reduced.auditSignalsByAthleteId.get(result.athleteId) ?? []).filter(s => !s.voided && s.ns === result.finishNs?.toString()).map(s => ({ eventId: s.eventId, receiver: s.timer, source: s.src })),
    finishNs: result.finishNs?.toString() ?? null, usedNs: result.usedNs?.toString() ?? null, startSource: result.startSource, status: result.status,
    finishReceiver: result.passes.findLast(p => p.role === "finish" && p.ns !== undefined)?.timer ?? null,
    eliteElapsedNs: profile?.elapsedNs ?? null, eliteStatus: profile?.status ?? null,
    rawDiffNs: diff?.toString() ?? null,
    exactAt100ms: result.usedNs !== null && elapsed !== null ? result.usedNs / 100_000_000n === elapsed / 100_000_000n : null };
}
export interface RepairReport {
  kind: "repair-simulation";
  reportId: string;
  planId: string;
  inputFingerprint: string;
  engineFingerprint: string;
  counts: { athletes: number; selectedLinks: number; changed: number; changedWithoutLink: number; exactBefore: number; exactAfter: number; lostExact: number; replayStable: boolean };
  changes: { kind: "result-change"; athleteId: string; bib: number | null; name: string; linkedTag: boolean; elapsedChange: string | null; before: ReturnType<typeof resultView>; after: ReturnType<typeof resultView> }[];
}
export async function simulateRepair(state: RepairState, plan: RepairPlan): Promise<RepairReport> {
  const { planId, ...body } = plan;
  if (digest(body) !== planId) throw Error("Plan fingerprint mismatch");
  if (state.race.id !== plan.raceId || state.fingerprint !== plan.inputFingerprint) throw Error("Stale repair plan: race inputs changed; regenerate and review");
  if (await repairEngineFingerprint() !== plan.engineFingerprint) throw Error("Repair engine changed; regenerate the plan");
  const derived = chipCandidates(state, plan.profiles);
  if (digest(derived.map(({ selected: _, ...c }) => c)) !== digest(plan.candidates.map(({ selected: _, ...c }) => c))) throw Error("Candidate evidence does not reproduce");
  if (plan.candidates.some(c => c.selected && !c.supported)) throw Error("An unsupported link was selected");
  const events = planEvents(plan), race = policyRace(state.race, plan.policy);
  const reduce = (input: TimeSignalEvent[]) => reduceRaceState({ race, initialStarters: state.starters, events: input, includeLiveEvents: false });
  const after = reduce([...state.reduced.signalLog, ...events]);
  const repeat = reduce([...state.reduced.signalLog, ...events, ...events].reverse());
  const linked = new Set(events.flatMap(e => e.op === "tag" ? [e.athleteId] : []));
  const changes: RepairReport["changes"] = [];
  const counts = { athletes: state.starters.length, selectedLinks: events.length, changed: 0, changedWithoutLink: 0, exactBefore: 0, exactAfter: 0, lostExact: 0, replayStable: true };
  for (const athlete of state.reduced.athletes) {
    const beforeResult = state.reduced.resultsByAthleteId.get(athlete.id)!, afterResult = after.resultsByAthleteId.get(athlete.id)!;
    if (digest(material(afterResult)) !== digest(material(repeat.resultsByAthleteId.get(athlete.id)!))) throw Error(`Unstable replay for ${athlete.id}`);
    const profile = plan.profiles.find(p => p.athleteId === athlete.id && !p.ambiguous);
    const before = resultView(beforeResult, profile, race.active.timeZone, state.reduced), result = resultView(afterResult, profile, race.active.timeZone, after);
    if (before.exactAt100ms) counts.exactBefore++;
    if (result.exactAt100ms) counts.exactAfter++;
    if (before.exactAt100ms && !result.exactAt100ms) counts.lostExact++;
    if (digest(material(beforeResult)) === digest(material(afterResult))) continue;
    if (!linked.has(athlete.id)) counts.changedWithoutLink++;
    changes.push({ kind: "result-change", athleteId: athlete.id, bib: athlete.bib ?? null, name: `${athlete.gn} ${athlete.fn}`.trim(), linkedTag: linked.has(athlete.id),
      elapsedChange: formatRepairTime(afterResult.usedNs !== null && beforeResult.usedNs !== null ? afterResult.usedNs - beforeResult.usedNs : null, true),
      before, after: result });
  }
  counts.changed = changes.length;
  const report = { kind: "repair-simulation" as const, planId, inputFingerprint: state.fingerprint, engineFingerprint: plan.engineFingerprint, counts, changes };
  return { ...report, reportId: digest(report) };
}
export function reportNdjson(report: RepairReport, bibs: number[] = []): string {
  const { changes, ...header } = report;
  return [header, ...changes.filter(row => !bibs.length || (row.bib !== null && bibs.includes(row.bib)))].map(row => JSON.stringify(row)).join("\n") + "\n";
}

export interface RepairReceipt {
  batchId: string;
  raceId: string;
  status: "applied" | "rolled_back";
  acceptedReportId: string;
  appliedAt: string;
  rolledBackAt?: string;
  eventIds: string[];
  previousPolicy: StartGatePolicy | null;
  appliedPolicy: StartGatePolicy;
  counts: RepairReport["counts"];
}
function ensureReceipts(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS race_repair_batches (
    batch_id TEXT PRIMARY KEY, race_id TEXT NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL
  )`);
}
function receipt(db: DatabaseSync, id: string): RepairReceipt | null {
  const row = db.prepare("SELECT data FROM race_repair_batches WHERE batch_id = ?").get(id) as { data: string } | undefined;
  return row ? JSON.parse(row.data) : null;
}
function saveReceipt(db: DatabaseSync, r: RepairReceipt) {
  db.prepare("INSERT INTO race_repair_batches (batch_id,race_id,status,data) VALUES (?,?,?,?) ON CONFLICT(batch_id) DO UPDATE SET status=excluded.status,data=excluded.data")
    .run(r.batchId, r.raceId, r.status, JSON.stringify(r));
}

/** Caller supplies a dedicated local connection. No network work occurs under the lock. */
export async function applyRepair(db: DatabaseSync, storage: StorageBackend, plan: RepairPlan, acceptedReportId: string, testHooks: { beforeCommit?: () => void } = {}): Promise<{ changed: boolean; receipt: RepairReceipt }> {
  if (!acceptedReportId) throw Error("--accept-report is required; simulate and review first");
  ensureReceipts(db);
  db.exec("BEGIN IMMEDIATE");
  try {
    const existing = receipt(db, plan.planId);
    if (existing) {
      if (existing.status !== "applied") throw Error("This batch was rolled back; generate a new plan to apply again");
      if (existing.acceptedReportId !== acceptedReportId) throw Error("Report ID differs from applied receipt");
      db.exec("COMMIT"); return { changed: false, receipt: existing };
    }
    const state = await readRepairState(storage, plan.raceId);
    const report = await simulateRepair(state, plan);
    if (report.reportId !== acceptedReportId) throw Error("Report fingerprint differs; review the current simulation");
    const owned = new Set(state.reduced.athletes.flatMap(tagsOf));
    const events = planEvents(plan);
    for (const c of plan.candidates.filter(c => c.selected)) if (owned.has(c.tag)) throw Error(`Tag ${c.tag} already has an owner`);
    const nextRace = policyRace(state.race, plan.policy);
    await storage.saveRace(nextRace);
    for (const event of events) {
      const result = await storage.saveRaceEvent(plan.raceId, event);
      if (!result.inserted) throw Error(`Unexpected pre-existing repair event: ${event.id}`);
    }
    // A policy-only batch must also invalidate live caches/cursors.
    await storage.saveRaceEvent(plan.raceId, { v: 0, id: `repair:${plan.planId}:receipt`, op: "raw", src: "system", ns: BigInt(plan.eventNs), by: "nt race repair", reason: `Applied reviewed receiver policy; batch ${plan.planId}` });
    await recomputeRaceResults(nextRace, storage);
    const result: RepairReceipt = { batchId: plan.planId, raceId: plan.raceId, status: "applied", acceptedReportId,
      appliedAt: new Date().toISOString(), eventIds: events.map(e => e.id), previousPolicy: state.race.timing?.startGate ?? null, appliedPolicy: plan.policy, counts: report.counts };
    saveReceipt(db, result);
    testHooks.beforeCommit?.();
    db.exec("COMMIT"); return { changed: true, receipt: result };
  } catch (error) { db.exec("ROLLBACK"); throw error; }
}

export async function rollbackRepair(db: DatabaseSync, storage: StorageBackend, batchId: string): Promise<{ changed: boolean; receipt: RepairReceipt }> {
  ensureReceipts(db);
  db.exec("BEGIN IMMEDIATE");
  try {
    const saved = receipt(db, batchId);
    if (!saved) throw Error(`Unknown repair batch: ${batchId}`);
    if (saved.status === "rolled_back") { db.exec("COMMIT"); return { changed: false, receipt: saved }; }
    const later = db.prepare("SELECT batch_id FROM race_repair_batches WHERE race_id=? AND status='applied' AND rowid > (SELECT rowid FROM race_repair_batches WHERE batch_id=?)").get(saved.raceId, batchId);
    if (later) throw Error("Roll back later repair batches first");
    const state = await readRepairState(storage, saved.raceId);
    if (digest(state.race.timing?.startGate ?? null) !== digest(saved.appliedPolicy)) throw Error("Receiver policy changed after this batch; refusing to overwrite the later edit");
    let ns = Temporal.Now.instant().epochNanoseconds;
    for (const event of state.reduced.signalLog) if (event.ns >= ns) ns = event.ns + 1n;
    for (const [i, target] of saved.eventIds.entries()) await storage.saveRaceEvent(saved.raceId, {
      v: 0, id: `repair:${batchId}:rollback:${i}`, op: "void", src: "operator", ns: ns + BigInt(i), target, by: "nt race repair", note: `Rollback batch ${batchId}`,
    });
    const timing = { ...state.race.timing };
    if (saved.previousPolicy) timing.startGate = saved.previousPolicy; else delete timing.startGate;
    const race = { ...state.race, timing };
    await storage.saveRace(race);
    await storage.saveRaceEvent(saved.raceId, { v: 0, id: `repair:${batchId}:rollback-receipt`, op: "raw", src: "system", ns: ns + BigInt(saved.eventIds.length), reason: `Rolled back repair ${batchId}`, by: "nt race repair" });
    await recomputeRaceResults(race, storage);
    const result: RepairReceipt = { ...saved, status: "rolled_back", rolledBackAt: new Date().toISOString() };
    saveReceipt(db, result);
    db.exec("COMMIT"); return { changed: true, receipt: result };
  } catch (error) { db.exec("ROLLBACK"); throw error; }
}
