import "../helpers/temporal_polyfill.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStorage } from "../storage/sqlite.ts";
import type { Race, Starter } from "../types.ts";
import type { TimeSignalEvent } from "../timing/signal_event.ts";
import { reduceRaceState, gateSignalToGateEvent } from "../timing/reduce_race.ts";
import { processIncidentIntoSignals, recomputeRaceResults } from "../timing/engine.ts";
import { LiveEventBus, type LivePassEvent } from "../timing/live_bus.ts";
import { matchStartGateSignal } from "../timing/start_gate.ts";
import { RaceStateMachine } from "../../app/timing/race_machine.ts";
import { buildRaceDualChunks } from "../storage/signal_chunks.ts";
import { buildRaceTimesNdjson } from "../storage/r2_snapshots.ts";
import { runRepairCli } from "../cli/repair_race.ts";
import { eliteProfiles, parseEliteRuntimeNs, type EliteSnapshot } from "./elite_evidence.ts";
import { applyRepair, chipCandidates, createRepairPlan, digest, formatRepairTime, parseRepairPlan, planNdjson, readRepairState, reportNdjson, rollbackRepair, simulateRepair } from "./race_repair.ts";

const epoch = Temporal.Instant.from("2026-12-18T08:30:30Z").epochNanoseconds;
const ns = (ms: number) => epoch + BigInt(ms) * 1_000_000n;
const local = (value: bigint) => Temporal.Instant.fromEpochNanoseconds(value).toZonedDateTimeISO("Europe/Oslo").toPlainDateTime().toString();
const race: Race = {
  id: "repair-test", name: "Repair test", orgs: [], where: { venue: { name: "Test" } },
  active: { from: "2026-12-18T00:00:00+01:00[Europe/Oslo]", until: "2026-12-18T23:59:59+01:00[Europe/Oslo]", timeZone: "Europe/Oslo" },
  timers: [
    { id: "876100193", type: "emit", role: "start", via: "" },
    { id: "876200541", type: "emit", role: "finish", via: "" },
    { id: "876200543", type: "emit", role: "finish", via: "" },
    { id: "876300100", type: "emit", role: "pass", via: "" },
  ],
  groups: [{ name: "3km", timers: [
    ...Array.from({ length: 6 }, (_, i) => ({ id: `split-${i + 1}`, name: `Split ${i + 1}`, role: "pass" as const, ids: ["876300100"] })),
    { id: "finish", name: "Finish", role: "finish", ids: ["876200541", "876200543"] },
  ] }], categories: [],
};
const athlete: Starter = { id: "a", bib: 1, gn: "Athlete", fn: "One", gender: "m", cat: "M", group: "3km", startplanned: "09:30:30", tags: ["100"], start: ns(1491) };
const second: Starter = { ...athlete, id: "b", bib: 2, fn: "Two", tags: ["200"], startplanned: "09:31:00", start: undefined };
const policy = { receiverPriority: ["876200541", "876200543"], replayAutomatic: true as const };
const legacy: TimeSignalEvent = { v: 0, id: "gate-match:876100193:old", op: "start", src: "gate", device: "876100193", athleteId: "a", ns: ns(1491) };
const material = (rows: any[]) => rows.map(({ updatedAt: _, ...row }) => row);

function source(): EliteSnapshot {
  const intermediates = [...Array.from({ length: 6 }, (_, i) => ({ ID: `split-${i + 1}`, Ipos: i + 1 })), { ID: "finish", Ipos: 7, IsFinnish: true }];
  const times = Object.fromEntries(intermediates.map((p, i) => [String(i + 1), ["a", "b"].map((id, a) => ({
    AthleteID: id, AthleteLevelID: `level-${id}`, Level: "level", IntermediateID: p.ID, Ipos: i + 1,
    PassTime: local(ns(a * 30_000 + (i + 1) * 60_000 + 402)).slice(0, 19),
    RealRuntime: `00:${String(i + 1).padStart(2, "0")}:00.0000000`,
  }))]));
  return { eliteRaceId: 1, fetchedAt: "2026-12-18T16:00:00Z", data: {
    GetRace: { ID: 1, Class: { c: { ID: "c", Level: { level: { ID: "level", CourseID: "course" } } } }, Courses: [{ ID: "course", Intermediates: intermediates }] },
    GetAthletes: ["a", "b"].map(id => ({ ID: id, TaId: id })),
    GetAthleteLevels: ["a", "b"].map((id, i) => ({ ID: `level-${id}`, AthleteID: id, ClassID: "c", LevelID: "level", Startno: i + 1, RaceStatus: "COM" })),
    GetTimes: { level: times },
  } };
}

async function fixture(path = ":memory:") {
  const db = new DatabaseSync(path, { readBigInts: true } as any);
  const storage = new SqliteStorage(db);
  await storage.saveRace(race);
  await storage.saveRaceAthletes(race.id, [athlete, second]);
  const gates = [
    { timer: "876100193", ms: 1491, channel: 0 }, { timer: "876200541", ms: 402, channel: 0 }, { timer: "876200543", ms: 393, channel: 0 },
    { timer: "876200541", ms: 30402, channel: 0 }, { timer: "876200543", ms: 30393, channel: 0 },
    { timer: "876200541", ms: 420402, channel: 1 }, { timer: "876200543", ms: 420393, channel: 1 },
    { timer: "876200541", ms: 450402, channel: 1 },
  ].map((g, i) => ({ raceId: race.id, id: `gate${i + 1}`, timer: g.timer, seq: BigInt(i + 1), code: 248, ns: ns(g.ms), prefix: [g.channel, 1] as [number, number] }));
  for (const g of gates) await storage.saveRaceGateSignal(g);
  for (const [a, tag] of ["900", "200"].entries()) {
    for (let i = 1; i <= 6; i++) await storage.saveRaceTagSignal({ raceId: race.id, id: `read${a * 100 + i}`, timer: "876300100", seq: BigInt(a * 100 + i), tag, code: 70, ns: ns(a * 30_000 + i * 60_000 + 402) });
    for (const [i, timer] of ["876200541", "876200543"].entries()) await storage.saveRaceTagSignal({ raceId: race.id, id: `finish${a * 100 + i}`, timer, seq: BigInt(a * 100 + i), tag, code: 248, ns: ns(a * 30_000 + 420000 + 100 - i * 9) });
  }
  await storage.saveRaceEvent(race.id, legacy);
  await recomputeRaceResults(race, storage);
  const state = await readRepairState(storage, race.id);
  const plan = await createRepairPlan(state, source(), { receiverPriority: policy.receiverPriority, allSupported: true });
  return { db, storage, state, plan, gates, close: () => db.close() };
}

test("mixed-role receivers: explicit priority replaces only proven automatic starts, independent of arrival and duplicates", async () => {
  const f = await fixture();
  try {
    const run = (events = f.state.reduced.signalLog, starters = f.state.starters) => reduceRaceState({ race: { ...race, timing: { startGate: policy } }, initialStarters: starters, events });
    assert.equal(f.state.reduced.resultsByAthleteId.get("a")!.startNs, ns(1491));
    const reduced = run(), r = reduced.resultsByAthleteId.get("a")!;
    assert.equal(r.startNs, ns(402));
    assert.equal(reduced.startSignalByAthleteId.get("a")!.receiver, "876200541");
    assert.deepEqual(material([...run([...f.state.reduced.signalLog].reverse().concat(f.state.reduced.signalLog)).resultsByAthleteId.values()]), material([...reduced.resultsByAthleteId.values()]));
    const primaryId = gateSignalToGateEvent(f.gates[1]).id;
    const voidPrimary: TimeSignalEvent = { v: 0, id: "void-primary", op: "void", src: "operator", ns: ns(1_000_000), target: primaryId };
    assert.equal(run([...f.state.reduced.signalLog, voidPrimary]).resultsByAthleteId.get("a")!.startNs, ns(393));
    const override: TimeSignalEvent = { v: 0, id: "manual", op: "start", src: "operator", athleteId: "a", ns: ns(999) };
    assert.equal(run([...f.state.reduced.signalLog, override]).resultsByAthleteId.get("a")!.startNs, ns(999));
    assert.equal(run([...f.state.reduced.signalLog, override, { ...voidPrimary, id: "void-manual", target: "manual" }]).resultsByAthleteId.get("a")!.startNs, ns(402));
    assert.equal(run(f.state.reduced.signalLog.filter(e => e !== legacy && e.id !== legacy.id), [{ ...athlete, start: ns(888) }, second]).resultsByAthleteId.get("a")!.startNs, ns(888), "unproven cached start is preserved");
    assert.equal(run(f.state.reduced.signalLog.filter(e => e.id !== primaryId && e.device !== "876200543")).resultsByAthleteId.get("a")!.startNs, ns(0), "disallowed 193 cannot become fallback");
  } finally { f.close(); }
});

test("full split evidence, existing-chip rivals, status sentinels and BigInt plan roundtrip", async () => {
  const f = await fixture();
  try {
    const candidate = f.plan.candidates.find(c => c.tag === "900")!;
    assert.equal(candidate.supported, true);
    assert.equal(candidate.best!.matches, 6);
    assert.equal(candidate.best!.athleteId, "a");
    assert.deepEqual(parseRepairPlan(planNdjson(f.plan)), f.plan);
    assert.throws(() => parseRepairPlan(planNdjson(f.plan).replace('"selected":true', '"selected":false')), /fingerprint/);
    const profiles = eliteProfiles(source(), "Europe/Oslo");
    const twin = { ...profiles[0], athleteId: "b", bib: 2 };
    const ambiguous = chipCandidates(f.state, [profiles[0], twin]).find(c => c.tag === "900")!;
    assert.equal(ambiguous.supported, false);
    assert.ok([ambiguous.best!, ...ambiguous.rivals].some(m => m.athleteId === "b" && m.existingReads > 0), "already-linked athlete still competes");
    assert.equal(chipCandidates(f.state, [{ ...profiles[0], checkpoints: profiles[0].checkpoints.slice(0, 5) }])[0].supported, false);
    assert.equal(chipCandidates(f.state, [{ ...profiles[0], ambiguous: true }])[0].supported, false);
    assert.equal(chipCandidates(f.state, [{ ...profiles[0], status: "DNS" }])[0].supported, false);
    assert.equal(parseEliteRuntimeNs({ RealRuntime: "00:00:00", RunTime: "1500.00:00:00", RunTimeMS: 129600000000 }), null);
    assert.equal(parseEliteRuntimeNs({ RealRuntime: "00:26:01.9740001" }), 1_561_974_000_100n);
    assert.equal(parseEliteRuntimeNs({ RealRuntime: "00:99:99" }), null);
    const duplicate = source();
    duplicate.data.GetAthleteLevels.push({ ...duplicate.data.GetAthleteLevels[0], ID: "another-level" });
    assert.ok(eliteProfiles(duplicate, "Europe/Oslo").filter(p => p.athleteId === "a").every(p => p.ambiguous));
  } finally { f.close(); }
});

test("simulation covers all athletes and reports raw ns and provenance; bib only filters output", async () => {
  const f = await fixture();
  try {
    const report = await simulateRepair(f.state, f.plan);
    assert.equal(report.counts.athletes, 2);
    assert.equal(report.counts.selectedLinks, 1);
    assert.equal(report.counts.changedWithoutLink, 1);
    const a = report.changes.find(r => r.athleteId === "a")!;
    assert.equal(a.after.startNs, ns(402).toString());
    assert.equal(a.after.usedNs, "420000000000");
    assert.equal(a.after.elapsed, "00:07:00.000");
    assert.equal(a.after.eliteElapsed, "00:07:00.000");
    assert.equal(a.after.differenceFromElite, "+00:00:00.000");
    assert.equal(a.after.startClock, "09:30:30.402");
    assert.equal(a.after.finishClock, "09:37:30.402");
    assert.equal(a.before.elapsed, null);
    assert.equal(a.elapsedChange, null);
    const b = report.changes.find(r => r.athleteId === "b")!;
    assert.equal(b.elapsedChange, "-00:00:00.009");
    assert.equal(a.after.rawDiffNs, "0");
    assert.equal(a.after.startSignal?.receiver, "876200541");
    assert.equal(a.after.finishReceiver, "876200541");
    const filtered = reportNdjson(report, [1]).trim().split("\n").map(l => JSON.parse(l));
    assert.equal(filtered.length, 2);
    assert.equal(filtered[0].reportId, report.reportId);
    assert.equal(filtered[0].counts.changed, 2);
    await assert.rejects(simulateRepair({ ...f.state, fingerprint: "changed" }, f.plan), /Stale/);
    const { planId: _, ...body } = { ...f.plan, engineFingerprint: "old" };
    await assert.rejects(simulateRepair(f.state, { ...body, planId: digest(body) }), /engine changed/);
  } finally { f.close(); }
});

test("atomic application rejects stale input or unreviewed report, rolls back failure, and repeats without events/cursor changes", async () => {
  const f = await fixture();
  try {
    const report = await simulateRepair(f.state, f.plan);
    const before = await readRepairState(f.storage, race.id);
    const cursor = await f.storage.getRaceSignalCursor(race.id);
    const results = await f.storage.listRaceResults(race.id);
    await assert.rejects(applyRepair(f.db, f.storage, f.plan, "wrong"), /Report fingerprint/);
    await assert.rejects(applyRepair(f.db, f.storage, f.plan, report.reportId, { beforeCommit: () => { throw Error("injected failure"); } }), /injected/);
    assert.equal((await readRepairState(f.storage, race.id)).fingerprint, before.fingerprint);
    assert.equal(await f.storage.getRaceSignalCursor(race.id), cursor);
    assert.deepEqual(await f.storage.listRaceResults(race.id), results);
    assert.equal(Number(f.db.prepare("SELECT COUNT(*) AS n FROM race_repair_batches").get()!.n), 0);
    assert.equal((await applyRepair(f.db, f.storage, f.plan, report.reportId)).changed, true);
    const appliedState = await readRepairState(f.storage, race.id), appliedCursor = await f.storage.getRaceSignalCursor(race.id);
    assert.deepEqual(appliedState.race.timing?.startGate, policy);
    assert.ok(appliedState.reduced.athletesById.get("a")!.tags?.includes("900"));
    assert.deepEqual(await f.storage.listRaceAthletes(race.id), f.state.starters);
    const machine = new RaceStateMachine(appliedState.race, appliedState.starters);
    for (const chunk of await buildRaceDualChunks(appliedState.race, f.storage)) machine.applySignalChunk(chunk.signalBody);
    assert.equal(machine.getAthleteResult("a")!.used, "PT7M");
    assert.equal(JSON.parse((await buildRaceTimesNdjson(appliedState.race, f.storage)).split("\n")[0]).used, "PT7M");
    assert.equal((await applyRepair(f.db, f.storage, f.plan, report.reportId)).changed, false);
    assert.equal(await f.storage.getRaceSignalCursor(race.id), appliedCursor);
    assert.equal((await readRepairState(f.storage, race.id)).fingerprint, appliedState.fingerprint);
  } finally { f.close(); }

  for (const change of ["raw", "owner", "config"] as const) {
    const f = await fixture();
    try {
      const report = await simulateRepair(f.state, f.plan);
      if (change === "raw") await f.storage.saveRaceGateSignal({ ...f.gates[0], id: "new-raw", seq: 1000n, ns: ns(1_000_000) });
      if (change === "owner") await f.storage.saveRaceEvent(race.id, { v: 0, id: "new-owner", op: "tag", src: "operator", athleteId: "b", add: ["900"], ns: ns(1_000_000) });
      if (change === "config") await f.storage.saveRace({ ...race, name: "New name" });
      await assert.rejects(applyRepair(f.db, f.storage, f.plan, report.reportId), /Stale/);
      assert.equal(Number(f.db.prepare("SELECT COUNT(*) AS n FROM race_repair_batches").get()!.n), 0);
    } finally { f.close(); }
  }
});

test("rollback voids only its own links, preserves later operator/config edits, and is idempotent", async () => {
  const f = await fixture();
  try {
    const report = await simulateRepair(f.state, f.plan);
    await applyRepair(f.db, f.storage, f.plan, report.reportId);
    const later = BigInt(f.plan.eventNs) + 10n;
    await f.storage.saveRaceEvent(race.id, { v: 0, id: "later-chip", op: "tag", src: "operator", athleteId: "a", add: ["900", "901"], ns: later });
    await f.storage.saveRaceEvent(race.id, { v: 0, id: "later-start", op: "start", src: "operator", athleteId: "a", ns: ns(555) });
    await f.storage.saveRace({ ...(await f.storage.getRace(race.id))!, name: "Operator renamed this race" });
    assert.equal((await rollbackRepair(f.db, f.storage, f.plan.planId)).changed, true);
    const state = await readRepairState(f.storage, race.id);
    assert.equal(state.race.name, "Operator renamed this race");
    assert.equal(state.race.timing?.startGate, undefined);
    assert.ok(state.reduced.athletesById.get("a")!.tags!.includes("900"));
    assert.ok(state.reduced.athletesById.get("a")!.tags!.includes("901"));
    assert.equal(state.reduced.resultsByAthleteId.get("a")!.startNs, ns(555));
    const cursor = await f.storage.getRaceSignalCursor(race.id);
    assert.equal((await rollbackRepair(f.db, f.storage, f.plan.planId)).changed, false);
    assert.equal(await f.storage.getRaceSignalCursor(race.id), cursor);
    await assert.rejects(applyRepair(f.db, f.storage, f.plan, report.reportId), /rolled back/);
  } finally { f.close(); }
});

test("rollback refuses changed receiver policy and requires later batches first", async () => {
  const f = await fixture();
  try {
    const report = await simulateRepair(f.state, f.plan);
    await applyRepair(f.db, f.storage, f.plan, report.reportId);
    const changedRace = { ...(await f.storage.getRace(race.id))!, timing: { startGate: { ...policy, receiverPriority: ["876200543"] } } };
    await f.storage.saveRace(changedRace);
    await assert.rejects(rollbackRepair(f.db, f.storage, f.plan.planId), /policy changed/);
    await f.storage.saveRace({ ...changedRace, timing: { startGate: policy } });
    const state2 = await readRepairState(f.storage, race.id);
    const plan2 = await createRepairPlan(state2, source(), { receiverPriority: ["876200543"] });
    const report2 = await simulateRepair(state2, plan2);
    await applyRepair(f.db, f.storage, plan2, report2.reportId);
    await assert.rejects(rollbackRepair(f.db, f.storage, f.plan.planId), /later repair batches/);
    await rollbackRepair(f.db, f.storage, plan2.planId);
    await rollbackRepair(f.db, f.storage, f.plan.planId);
  } finally { f.close(); }
});

test("running ingestion reloads policy and does not persist arrival-dependent starts", async () => {
  const f = await fixture();
  try {
    await f.storage.saveRace({ ...race, timing: { startGate: policy } });
    assert.deepEqual(await matchStartGateSignal({ race, storage: f.storage, signal: f.gates[0] }), { status: "ignored_signal", reason: "receiver_policy" });
    const eventsBefore = await f.storage.listRaceEvents(race.id);
    const message = "!900001\tY876200541\tBP\tF0-1 09:30:30.400\tC248\tM900001\tz2026-12-18 09:30:30\t";
    const outcome = await processIncidentIntoSignals({ race, storage: f.storage, incident: { OriginalMessage: message } });
    assert.equal(outcome.kind, "gate");
    assert.equal((await f.storage.listRaceResults(race.id)).find(r => r.athleteId === "a")!.startNs, ns(400));
    assert.deepEqual(await f.storage.listRaceEvents(race.id), eventsBefore);
    await processIncidentIntoSignals({ race, storage: f.storage, deferRecompute: true, incident: { OriginalMessage: message.replaceAll("900001", "900002").replace("30.400", "30.399") } });
    assert.equal((await f.storage.listRaceResults(race.id)).find(r => r.athleteId === "a")!.startNs, ns(400));
    await recomputeRaceResults(race, f.storage);
    assert.equal((await f.storage.listRaceResults(race.id)).find(r => r.athleteId === "a")!.startNs, ns(399));
    const bus = new LiveEventBus(), seen: LivePassEvent[] = [];
    const unsub = bus.subscribe(race.id, e => seen.push(e));
    const pass = "!900003\tY876300100\tBM\tE09:31:20.751\tT00:00:50.751\tN100\tC70\tO0\tM900003\tz2026-12-18 09:31:20\t";
    await processIncidentIntoSignals({ race, storage: f.storage, bus, incident: { OriginalMessage: pass } });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].payload.athlete!.id, "a");
    assert.equal(seen[0].payload.used, "PT50.352S");
    await processIncidentIntoSignals({ race, storage: f.storage, bus, incident: { OriginalMessage: pass } });
    assert.equal(seen.length, 1, "duplicate ingestion must not publish again");
    unsub();
  } finally { f.close(); }
});

test("CLI read-only plan/simulation and explicit apply/rollback work against real SQLite files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nt-repair-"));
  const file = join(dir, "test.db"), snapshotPath = join(dir, "source.json"), planPath = join(dir, "plan.ndjson"), reportPath = join(dir, "report.ndjson");
  const f = await fixture(file);
  try {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(snapshotPath, JSON.stringify(source()));
    const before = (await readRepairState(f.storage, race.id)).fingerprint;
    const output: string[] = [], run = (args: string[]) => runRepairCli([...args, "--sqlite", file], line => output.push(line));
    await run(["plan", "--race-id", race.id, "--start-receivers", policy.receiverPriority.join(","), "--elite-snapshot", snapshotPath, "--all-supported", "--out", planPath]);
    await run(["simulate", "--plan", planPath, "--out", reportPath, "--bib", "1"]);
    assert.equal((await readRepairState(f.storage, race.id)).fingerprint, before);
    const plan = parseRepairPlan(await readFile(planPath, "utf8")), report = JSON.parse((await readFile(reportPath, "utf8")).split("\n")[0]);
    assert.equal(report.counts.athletes, 2);
    await run(["apply", "--plan", planPath, "--accept-report", report.reportId]);
    await run(["apply", "--plan", planPath, "--accept-report", report.reportId]);
    assert.equal(JSON.parse(output.at(-1)!).changed, false);
    await run(["rollback", "--batch", plan.planId]);
    assert.equal(JSON.parse(output.at(-1)!).receipt.status, "rolled_back");
  } finally { f.close(); await rm(dir, { recursive: true, force: true }); }
});


test("review times preserve duration hours, signs, nulls and milliseconds using BigInt", () => {
  assert.equal(formatRepairTime(null), null);
  assert.equal(formatRepairTime(0n), "00:00:00.000");
  assert.equal(formatRepairTime(0n, true), "+00:00:00.000");
  assert.equal(formatRepairTime(1_561_974_999_999n), "00:26:01.974");
  assert.equal(formatRepairTime(90_061_007_000_000n), "25:01:01.007");
  assert.equal(formatRepairTime(793_000_000n, true), "+00:00:00.793");
  assert.equal(formatRepairTime(-15_000_000n, true), "-00:00:00.015");
  assert.equal(formatRepairTime(-999_999n, true), "-00:00:00.000");
});
