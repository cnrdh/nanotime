import "../helpers/temporal_polyfill.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { RaceStateMachine } from "../../app/timing/race_machine.ts";
import { parseFlagCliArgs, runFlagCli } from "../cli/set_flag.ts";
import { InMemoryStorage } from "../storage/memory.ts";
import type { Race, Starter } from "../types.ts";
import { computeAthleteResult, processIncidentIntoSignals, resolveStartNs } from "./engine.ts";
import { gateSignalToGateEvent, reduceRaceState, timeSignalToPassEvent } from "./reduce_race.ts";
import { stringifyTimeSignal, type TimeSignalEvent } from "./signal_event.ts";

const ns = (clock: string) => Temporal.Instant.from(`2026-02-08T${clock}+01:00`).epochNanoseconds;
const race: Race = {
  id: "late-start", name: "Tromsø late start", where: { venue: { name: "Tromsø" } }, orgs: [],
  active: { from: "2026-02-08T11:00:00+01:00[Europe/Oslo]", until: "2026-02-08T14:00:00+01:00[Europe/Oslo]", timeZone: "Europe/Oslo" },
  timers: [{ id: "876200564", type: "emit", role: "finish", via: "" }],
  groups: [{ name: "Test", timers: [{ name: "Mål", role: "finish", ids: ["876200564"] }] }], categories: [],
};
const planned = ns("12:03:30");
const actual = ns("12:03:33.668");
const athlete: Starter = { id: "6762432", bib: 414, gn: "Birk Emanuel", fn: "Skar Støre", group: "Test", tags: ["7"], startplanned: "12:03:30", start: actual };
const startGate = { raceId: race.id, id: "6372572", timer: "876200564", ns: actual, prefix: [0, 1] as [number, number], code: 248, seq: 1n };
const photocell = { ...startGate, id: "6372822", ns: ns("12:08:37.883"), prefix: [1, 1] as [number, number], seq: 2n };
const chip = { raceId: race.id, id: "27652427", timer: "876200564", tag: "7", ns: ns("12:08:37.505"), seq: 3n, code: 248 };
const legacy: TimeSignalEvent = { v: 0, id: "gate-match:876200564:6372572", op: "start", src: "gate", ns: actual, device: "876200564", athleteId: athlete.id, bib: 414 };
const events = [gateSignalToGateEvent(startGate), gateSignalToGateEvent(photocell), timeSignalToPassEvent(chip), legacy];
const reduce = (input = events, starters = [athlete], configuredRace = race) => reduceRaceState({ race: configuredRace, initialStarters: starters, events: input, includeLiveEvents: true });
const stable = ({ updatedAt: _, ...result }: ReturnType<typeof computeAthleteResult>) => result;

test("late-start threshold uses exact BigInt nanoseconds and preserves the measured start", () => {
  for (const delta of [-3_000_000_001n, -3_000_000_000n, 0n, 3_000_000_000n, 3_000_000_001n]) {
    const starter = { ...athlete, start: planned + delta };
    const resolved = resolveStartNs(race, starter, "gate");
    const late = delta > 3_000_000_000n;
    assert.equal(resolved.startNs, late ? planned : starter.start);
    assert.equal(resolved.startSource, late ? "planned" : "gate");
    assert.equal(resolved.passStartNs, starter.start);
    assert.equal(starter.start, planned + delta);
  }
});

test("manual starts, mass starts, ideal races and starts without a schedule retain existing timing", () => {
  for (const source of ["operator", "manual"] as const) assert.equal(resolveStartNs(race, athlete, source).startNs, actual);
  assert.equal(resolveStartNs({ ...race, startType: "mass" }, athlete).startNs, actual);
  assert.equal(resolveStartNs({ ...race, competition: "ideal" }, athlete).startNs, actual);
  assert.equal(resolveStartNs(race, { ...athlete, startplanned: undefined }).startNs, actual);
  assert.equal(resolveStartNs(race, { ...athlete, start: undefined }).startNs, planned);
  assert.equal(resolveStartNs(race, athlete).startNs, actual, "unknown legacy start provenance must not imply a late-start correction");
});

test("bib 414 gets scheduled-start elapsed with photocell finish, without losing raw start evidence", () => {
  const baseline = reduce();
  const result = baseline.resultsByAthleteId.get(athlete.id)!;
  assert.equal(result.startNs, planned);
  assert.equal(result.startSource, "planned");
  assert.equal(result.finishNs, photocell.ns);
  assert.equal(result.usedNs, 307_883_000_000n);
  assert.equal(result.usedDurationIso, "PT5M7.883S");
  assert.equal(baseline.athletes[0].start, actual);
  assert.equal(baseline.startSignalByAthleteId.get(athlete.id)?.eventId, legacy.id);
  assert.equal(baseline.liveEvents.at(-1)?.used, "PT5M7.883S");
  assert.deepEqual(stable(reduce([...events, ...events].reverse()).resultsByAthleteId.get(athlete.id)!), stable(result));
  // Raw replay (without cached/legacy attribution) must choose the same rule.
  assert.deepEqual(stable(reduce(events.filter(e => e !== legacy), [{ ...athlete, start: undefined }]).resultsByAthleteId.get(athlete.id)!), stable(result));
  const machine = new RaceStateMachine(race, [athlete]);
  machine.applySignalNdjson(events.map(stringifyTimeSignal).join("\n"));
  assert.equal(machine.getAthleteResult(athlete.id)?.used, "PT5M7.883S");
  assert.equal(machine.getAthlete(athlete.id)?.start, actual);
});

test("reads between scheduled and actual start cannot become a finish, including run windows", () => {
  const noise = { ...chip, id: "noise", ns: actual - 1n };
  for (const runs of [undefined, [{ run: 1, start: "12:03:30", end: "12:15:00" }], [
    { run: 1, start: "12:03:30", end: "12:15:00" }, { run: 2, start: "12:20:00", end: "12:30:00" },
  ]]) {
    const r = computeAthleteResult({ race: { ...race, runs }, athlete, signals: [noise, chip], startSignalSource: "gate" });
    assert.equal(r.runs?.[0].finishNs ?? r.finishNs, chip.ns);
    assert.equal(r.passes.some(p => p.ns === noise.ns), false);
    assert.equal(r.runs?.[0].usedNs ?? r.usedNs, chip.ns - planned);
  }
  const r = reduce([...events, timeSignalToPassEvent(noise)]);
  assert.equal(r.liveEvents.some(e => e.ns === noise.ns.toString()), false);
  assert.equal(r.resultsByAthleteId.get(athlete.id)?.finishNs, photocell.ns);
});

test("explicit operator/manual starts survive photocell recomputation; void restores the late-start rule", () => {
  for (const src of ["operator", "manual"] as const) {
    const override: TimeSignalEvent = { v: 0, op: "start", id: "jury-start", src, athleteId: athlete.id, ns: actual };
    const overridden = reduce([...events, override]).resultsByAthleteId.get(athlete.id)!;
    assert.equal(overridden.startNs, actual);
    assert.equal(overridden.finishNs, photocell.ns);
    assert.equal(overridden.usedNs, 304_215_000_000n);
    const retracted: TimeSignalEvent = { v: 0, op: "void", id: "void-start", src: "operator", target: override.id, ns: ns("13:00:00") };
    assert.equal(reduce([...events, override, retracted]).resultsByAthleteId.get(athlete.id)?.usedNs, 307_883_000_000n);
  }
});

test("incremental Emit ingest honors late-start provenance and stays idempotent", async () => {
  for (const override of [false, true]) {
    const storage = new InMemoryStorage();
    try {
      await storage.saveRace(race);
      await storage.saveRaceAthlete(race.id, athlete);
      await storage.saveRaceGateSignal(startGate);
      await storage.saveRaceGateSignal(photocell);
      await storage.saveRaceEvent(race.id, legacy);
      if (override) await storage.saveRaceEvent(race.id, { v: 0, op: "start", id: "jury-start", src: "operator", athleteId: athlete.id, ns: actual });
      const incident = { OriginalMessage: "!27652427\tY876200564\tBM\tE12:08:37.505\tT00:05:00.000\tD 02-14\tN7\tC248\tO0\tM3\tz2026-02-08 12:08:37\t" };
      const first = await processIncidentIntoSignals({ race, storage, incident });
      assert.equal(first.kind, "tag");
      assert.equal(first.inserted, true);
      const [result] = await storage.listRaceResults(race.id);
      assert.equal(result.startNs, override ? actual : planned);
      assert.equal(result.usedNs, override ? 304_215_000_000n : 307_883_000_000n);
      assert.equal((await storage.getRaceAthlete(race.id, athlete.id))?.start, actual);
      const repeated = await processIncidentIntoSignals({ race, storage, incident });
      assert.equal(repeated.inserted, false);
      assert.deepEqual((await storage.listRaceResults(race.id)).map(stable), [stable(result)]);
    } finally { await storage.close(); }
  }
});

test("clearing a CLI flag retains recorded gate or operator start provenance", async () => {
  for (const src of ["gate", "operator"] as const) {
    const storage = new InMemoryStorage();
    try {
      await storage.saveRace(race);
      await storage.saveRaceAthlete(race.id, { ...athlete, status: "DNF" });
      await storage.saveRaceTagSignal(chip);
      await storage.saveRaceEvent(race.id, { ...legacy, src });
      const config = parseFlagCliArgs(["--race", race.id, "--bib", "414", "--set", "CLEAR", "--yes"], {});
      assert.equal(await runFlagCli(config, { storage, log: () => {} }), 0);
      const [result] = await storage.listRaceResults(race.id);
      assert.equal(result.startNs, src === "gate" ? planned : actual);
      assert.equal(result.usedNs, chip.ns - (src === "gate" ? planned : actual));
      assert.equal((await storage.getRaceAthlete(race.id, athlete.id))?.start, actual);
    } finally { await storage.close(); }
  }
});
