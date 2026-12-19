import { sprintFinishOrderSnapshot } from "./sprint_finish_order.ts";
import "../helpers/temporal_polyfill.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Race, Starter } from "../types.ts";
import type { TimeSignalEvent } from "./signal_event.ts";
import type { SprintHeat } from "./sprint_types.ts";
import { reduceRaceState } from "./reduce_race.ts";
import { parseSprintConfig, validateSprintRace, updateSprintHeatStart, updateSprintQualification, updateSprintFinishOrder, updateSprintHeatSchedule } from "./sprint_config.ts";
import { qualifySprintRound, type SprintHeatResult } from "./sprint.ts";
import { RaceStateMachine } from "../../app/timing/race_machine.ts";
import { encodeSignalFrame } from "./signal_binary.ts";

const ns = (clock: string) => Temporal.Instant.from(`2026-12-19T${clock}Z`).epochNanoseconds;
const athletes: Starter[] = Array.from({ length: 30 }, (_, i) => ({ id: `a${i}`, gn: "Skier", fn: String(i), bib: 300 + i, tags: [`00X:${i}`], cat: "Junior", gender: "m", group: "Sprint", startplanned: `12:${String(Math.floor(i / 2)).padStart(2, "0")}:${i % 2 ? "30" : "00"}` }));
const heat: SprintHeat = { id: "q1", round: "quarterfinal", number: 1, plannedStart: "13:50:00", end: "13:54:00", entries: athletes.slice(0, 6).map((a, i) => ({ athleteId: a.id, bib: 701 + i })) };
const race: Race = { id: "sprint-test", name: "Sprint", orgs: [], where: { venue: { name: "Trondheim" } }, competition: "sprint", startType: "individual",
  active: { from: "2026-12-19T09:00:00Z[UTC]", until: "2026-12-19T16:00:00Z[UTC]", timeZone: "UTC" }, timing: { resolution: 10 }, categories: [],
  sprint: { classes: [{ cat: "Junior", prologueEnd: "13:20:00", heats: [heat] }] },
  timers: [{ id: "finish", role: "finish", type: "emit", via: "" }], groups: [{ name: "Sprint", timers: [{ name: "Finish", role: "finish", ids: ["finish"], km: 1.2 }] }] };
const pass = (id: string, clock: string, tag: string): TimeSignalEvent => ({ id, v: 0, op: "pass", src: "emit", device: "finish", tag, ns: ns(clock) });
const prologue = [pass("prologue", "12:02:35.380", athletes[0].tags[0])];
const heatReads = athletes.slice(0, 6).map((a, i) => pass(`heat-${i}`, `13:52:${String(30 + i).padStart(2, "0")}.100`, a.tags[0]));
const withGun = (gun = "13:50:01.123"): Race => ({ ...race, sprint: { classes: [{ ...race.sprint!.classes[0], heats: [{ ...heat, gun }] }] } });
const run = (r = race, events = [...prologue, ...heatReads]) => reduceRaceState({ race: r, initialStarters: athletes, events });

test("scheduled heat starts never create gun times or false finishes", () => {
  const state = run();
  assert.equal(state.resultsByAthleteId.get("a0")?.usedNs, 155_380_000_000n);
  assert.equal(state.resultsByAthleteId.get("a1")?.finishNs, null);
  const q = state.sprint!.classes[0].heats[0];
  assert.equal(q.gunNs, null); assert.ok(q.rows.every(r => r.result === null));
  assert.equal(q.complete, false); assert.equal(q.rows[0].athlete.bib, 701);
  assert.equal(state.athletesById.get("a0")?.bib, 300);
});
test("one shared operator start replaces six gate starts; delays and false starts recalculate all six", () => {
  const state = run(withGun());
  const q = state.sprint!.classes[0].heats[0];
  assert.equal(q.complete, true);
  for (const row of q.rows) assert.equal(row.result?.startNs, ns("13:50:01.123"));
  assert.equal(q.rows[0].result?.usedNs, 148_977_000_000n);
  const corrected = run(withGun("13:50:03.123")).sprint!.classes[0].heats[0];
  for (let i = 0; i < 6; i++) assert.equal(corrected.rows[i].result!.usedNs, q.rows[i].result!.usedNs! - 2_000_000_000n);
  assert.equal(run(withGun()).resultsByAthleteId.get("a0")?.usedNs, state.resultsByAthleteId.get("a0")?.usedNs);
  const gates: TimeSignalEvent[] = athletes.slice(0, 6).map((a, i) => ({ v: 0, op: "start", src: "gate", id: `gate-${i}`, ns: ns(`13:50:0${i}.000`), athleteId: a.id }));
  assert.deepEqual(run(withGun(), [...prologue, ...heatReads, ...gates]).sprint!.classes[0].heats[0].rows.map(r => r.result?.usedNs), q.rows.map(r => r.result?.usedNs));
});
test("same string tag works in prologue, quarterfinal and semifinal without summing times", () => {
  const r = withGun();
  r.sprint!.classes[0].heats.push({ ...heat, id: "s1", round: "semifinal", number: 1, plannedStart: "14:26:00", gun: "14:26:02.000", end: "14:30:00" });
  const events = [...prologue, ...heatReads, pass("semi", "14:28:20.000", athletes[0].tags[0])];
  const state = run(r, events);
  assert.equal(state.resultsByAthleteId.get("a0")!.usedNs, 155_380_000_000n);
  assert.equal(state.sprint!.classes[0].heats[1].rows[0].result?.usedNs, 138_000_000_000n);
  assert.equal(state.sprint!.classes[0].heats[1].rows[0].athlete.tags[0], "00X:0");
  const machine = new RaceStateMachine(r, athletes);
  machine.applySignalBinary(encodeSignalFrame([...events].reverse()));
  machine.applySignalBinary(encodeSignalFrame(events));
  assert.deepEqual(machine.getSprintResults()?.classes[0].heats.map(h => h.rows.map(r => r.result?.usedNs)), state.sprint!.classes[0].heats.map(h => h.rows.map(r => r.result?.usedNs)));
});
const round = (): SprintHeatResult[] => Array.from({ length: 5 }, (_, i) => {
  const q = structuredClone(run(withGun()).sprint!.classes[0].heats[0]);
  q.heat.id = `q${i+1}`; q.heat.number = i + 1;
  q.rows.forEach((r, j) => { r.athlete.id = `a${i*6+j}`; r.result!.usedNs = BigInt(150000 + j * 1000 + i * 2500) * 1_000_000n; });
  q.heat.entries = q.rows.map(r => ({ athleteId: r.athlete.id, bib: r.athlete.bib! }));
  return q;
});
test("five quarterfinals give ten place qualifiers and two times from places 3–4", () => {
  const heats = round();
  heats[4].rows[4].result!.usedNs = 1n; // reviewed 5th is ineligible even with a faster recorded time
  const result = qualifySprintRound(heats, "quarterfinal", race);
  assert.equal(result.ready, true); assert.equal(result.automatic.length, 10);
  assert.deepEqual(result.luckyLosers, ["a2", "a3"]); assert.equal(new Set([...result.automatic, ...result.luckyLosers]).size, 12);
});
test("incomplete heat, tied place and tied lucky-loser boundary hold qualification for review", () => {
  const incomplete = round(); incomplete[4].complete = false;
  assert.equal(qualifySprintRound(incomplete, "quarterfinal", race).ready, false);
  const tie = round(); tie[0].rows[2].place = 2;
  assert.equal(qualifySprintRound(tie, "quarterfinal", race).ready, false);
  const lucky = round(); lucky[1].rows[2].result!.usedNs = lucky[0].rows[3].result!.usedNs! + 10n;
  assert.ok(qualifySprintRound(lucky, "quarterfinal", race).issues.includes("lucky-loser-tie"));
});
test("NSF timed semifinals: both time qualifiers may come from one heat; third place is not automatic", () => {
  const heats = round().slice(0, 2).map(h => ({ ...h, heat: { ...h.heat, round: "semifinal" as const } }));
  // SF1 third/fourth beat SF2 third/fourth. A faster fifth is still ineligible.
  heats[1].rows[4].result!.usedNs = 1n;
  const result = qualifySprintRound(heats, "semifinal", race);
  assert.equal(result.ready, true);
  assert.deepEqual(result.automatic, ["a0", "a1", "a6", "a7"]);
  assert.deepEqual(result.luckyLosers, ["a2", "a3"]);
  assert.equal(new Set([...result.automatic, ...result.luckyLosers]).size, 6);
  assert.deepEqual(heats[0].rows.map(r => r.qualification), ["Q", "Q", "q", "q", undefined, undefined]);
  assert.deepEqual(heats[1].rows.map(r => r.qualification), ["Q", "Q", undefined, undefined, undefined, undefined]);
});
test("manual photo order wins over time order and incomplete manual ordering is blocked", () => {
  const r = withGun(); r.sprint!.classes[0].heats[0].entries = heat.entries.map((e, i) => ({ ...e, place: 6 - i }));
  assert.equal(run(r).sprint!.classes[0].heats[0].rows[0].athlete.id, "a5");
  delete r.sprint!.classes[0].heats[0].entries[0].place;
  assert.equal(run(r).sprint!.classes[0].heats[0].complete, false);
});
test("voids and roster edits replay without retaining stale heat finishes", () => {
  const voided: TimeSignalEvent = { v: 0, op: "void", src: "operator", id: "undo", target: "heat-0", ns: ns("15:00:00") };
  assert.equal(run(withGun(), [...prologue, ...heatReads, voided]).sprint!.classes[0].heats[0].rows.find(r => r.athlete.id === "a0")?.result?.finishNs, null);
  const r = withGun(); r.sprint!.classes[0].heats[0].entries = [{ athleteId: "a7", bib: 701 }];
  assert.equal(run(r).sprint!.classes[0].heats[0].rows[0].result?.finishNs, null);
});
test("configuration rejects wrong identities, duplicate racers, overlapping windows and summed-run mode", () => {
  assert.deepEqual(parseSprintConfig(race.sprint, race, athletes), race.sprint);
  for (const edit of [
    (r: Race) => { r.sprint!.classes[0].heats[0].entries[0].athleteId = "missing"; },
    (r: Race) => { r.sprint!.classes[0].heats[0].entries[1].athleteId = "a0"; },
    (r: Race) => { r.sprint!.classes[0].heats[0].end = "13:49:00"; },
    (r: Race) => { r.sprint!.classes[0].heats.push({ ...heat, id: "q2", number: 2 }); },
  ]) { const r = structuredClone(race); edit(r); assert.throws(() => parseSprintConfig(r.sprint, r, athletes)); }
  assert.throws(() => validateSprintRace({ ...race, startType: "mass" }));
  assert.throws(() => validateSprintRace({ ...race, runs: [{ run: 1, start: "13:50:00" }] }));
});

test("results have deep-linkable Prologue and Finals subpages", async () => {
  const { findRoute } = await import("../../app/routing/router.ts");
  for (const stage of ["prologue", "finals"]) {
    const route = findRoute(new URL(`https://nanotime.app/race/sprint-test/results/${stage}`));
    assert.equal(route?.params.tab, "results"); assert.equal(route?.params.stage, stage);
  }
  assert.equal(findRoute(new URL("https://nanotime.app/race/sprint-test/results"))?.params.tab, "results");
});

test("live manifest updates a shared start even without any new signal chunks", async () => {
  const machine = new RaceStateMachine(withGun(), athletes);
  machine.applySignalBinary(encodeSignalFrame([...prologue, ...heatReads]));
  const corrected = withGun("13:50:04.000");
  await machine.syncOnce({ fetchChunkManifest: async () => ({ raceId: race.id, status: "live", chunks: [], competitionConfig: { competition: "sprint", startType: "individual", sprint: corrected.sprint } }) });
  assert.equal(machine.getSprintResults()?.classes[0].heats[0].rows[0].result?.startNs, ns("13:50:04.000"));
});

test("later heat counter drift cannot withdraw a prologue tag guess", () => {
  const a = { ...athletes[0], tags: [] };
  const r: Race = { ...race, timers: [{ id: "193", role: "start", type: "emit", via: "" }, { id: "268", role: "pass", type: "emit", via: "" }, { id: "541", role: "finish", type: "emit", via: "" }], groups: [{ name: "Sprint", timers: [{ name: "Split", role: "pass", ids: ["268"], km: 0.7 }, { name: "Finish", role: "finish", ids: ["541"], km: 1.2 }] }] };
  const start = ns("12:00:00.000");
  const events: TimeSignalEvent[] = [
    { v: 0, id: "gate", op: "start", src: "gate", ns: start, device: "541" },
    { v: 0, id: "split", op: "pass", src: "emit", tag: "0xDEAD", device: "268", ns: start + 90_000_000_000n, elapsedNs: 90_000_000_000n },
    { v: 0, id: "finish", op: "pass", src: "emit", tag: "0xDEAD", device: "541", ns: start + 150_000_000_000n, elapsedNs: 149_900_000_000n },
    // An old counter running through another race extends the reset cluster beyond its agreement window.
    { v: 0, id: "later-split", op: "pass", src: "emit", tag: "0xDEAD", device: "268", ns: start + 6700_000_000_000n, elapsedNs: 6699_800_000_000n },
    { v: 0, id: "later-finish", op: "pass", src: "emit", tag: "0xDEAD", device: "541", ns: start + 6760_000_000_000n, elapsedNs: 6759_700_000_000n },
  ];
  const before = reduceRaceState({ race: { ...r, competition: "standard" }, initialStarters: [a], events: events.slice(0, 3) });
  const after = reduceRaceState({ race: r, initialStarters: [a], events });
  assert.deepEqual(after.athletesById.get(a.id)?.tags, ["0xDEAD"]);
  assert.equal(after.resultsByAthleteId.get(a.id)?.usedNs, before.resultsByAthleteId.get(a.id)?.usedNs);
});


test("shared start corrections preserve the finish window through a long delay, clear and retry", () => {
  const config = updateSprintHeatStart(race, { heatId: "q1", gun: "14:00:00.125", expectedGun: null });
  assert.equal(config.classes[0].heats[0].end, "14:04:00.125");
  const changed = { ...race, sprint: config };
  assert.deepEqual(updateSprintHeatStart(changed, { heatId: "q1", gun: "14:00:00.125", expectedGun: null }), config);
  assert.throws(() => updateSprintHeatStart(changed, { heatId: "q1", gun: "14:01:00", expectedGun: null }));
  const cleared = updateSprintHeatStart(changed, { heatId: "q1", gun: null, expectedGun: "14:00:00.125" });
  assert.equal(cleared.classes[0].heats[0].end, "13:54:00");
  assert.equal(cleared.classes[0].heats[0].gun, undefined);
});


for (const fixture of [
  { file: "trondheim-sprint-2026-12-19.json", name: "men", luckyLosers: ["713", "718"] },
  { file: "trondheim-women-sprint-2026-12-19.json", name: "women", luckyLosers: ["613", "614"] },
]) test(`Trondheim official ${fixture.name} quarterfinals reproduce all 12 semifinalists`, async () => {
  const { readFileSync } = await import("node:fs");
  const official = JSON.parse(readFileSync(new URL(`./fixtures/${fixture.file}`, import.meta.url), "utf8")) as {
    quarterfinals: { number: number; scheduledStart: string; rows: [number, string][] }[];
    semifinals: { number: number; bibs: number[] }[];
  };
  const starters: Starter[] = [], signals: TimeSignalEvent[] = [];
  const heats: SprintHeat[] = official.quarterfinals.map(q => {
    const gun = ns(q.scheduledStart);
    const entries = q.rows.map(([bib, time]) => {
      const athlete = { ...athletes[0], id: String(bib), bib, tags: [`test:${bib}`] };
      starters.push(athlete);
      let elapsed = 166_000_000_000n; // A disqualified racer can still have a finish read.
      if (time !== "DSQ") {
        const [minutes, seconds] = time.split(":");
        const [whole, hundredths] = seconds.split(".");
        elapsed = (BigInt(minutes) * 6000n + BigInt(whole) * 100n + BigInt(hundredths)) * 10_000_000n;
      }
      signals.push({ v: 0, id: `finish:${bib}`, op: "pass", src: "emit", device: "finish", tag: athlete.tags[0], ns: gun + elapsed });
      return { athleteId: athlete.id, bib, ...(time === "DSQ" ? { status: "DSQ" as const } : {}) };
    }).sort((a, b) => a.bib - b.bib);
    return { id: `q${q.number}`, round: "quarterfinal", number: q.number, plannedStart: q.scheduledStart,
      gun: q.scheduledStart, end: Temporal.Instant.fromEpochNanoseconds(gun + 240_000_000_000n).toZonedDateTimeISO("UTC").toPlainTime().toString(), entries };
  });
  const r: Race = { ...race, timing: { resolution: 100 }, sprint: { classes: [{ cat: "Junior", prologueEnd: "13:20:00", heats }] } };
  const state = reduceRaceState({ race: r, initialStarters: starters, events: signals }).sprint!.classes[0];
  const qualification = state.qualifications.find(q => q.round === "quarterfinal")!;
  assert.equal(qualification.ready, true);
  assert.deepEqual(qualification.luckyLosers, fixture.luckyLosers);
  const qualified = [...qualification.automatic, ...qualification.luckyLosers].map(Number).sort((a, b) => a - b);
  assert.deepEqual(qualified, official.semifinals.flatMap(s => s.bibs).sort((a, b) => a - b));
  for (const q of official.quarterfinals) {
    const actual = state.heats.find(h => h.heat.number === q.number)!;
    assert.deepEqual(actual.rows.filter(r => r.place !== null).map(r => r.athlete.bib), q.rows.filter(([, time]) => time !== "DSQ").map(([bib]) => bib));
  }
  for (const q of official.quarterfinals) {
    const rows = state.heats.find(h => h.heat.number === q.number)!.rows;
    for (const [bib, time] of q.rows) if (time === "DSQ") {
      const disqualified = rows.find(r => r.athlete.bib === bib)!;
      assert.equal(disqualified.status, "DSQ");
      assert.equal(disqualified.place, null);
      assert.equal(disqualified.qualification, undefined);
    }
    assert.equal(rows.find(r => r.place === 5)!.qualification, undefined);
  }
});


test("live qualifiers appear before a heat is complete and change as faster times arrive", () => {
  const heats = round();
  for (const h of heats.slice(1)) {
    h.complete = false;
    for (const row of h.rows) { row.place = null; row.status = "STARTED"; row.result = null; }
  }
  const early = qualifySprintRound(heats, "quarterfinal", race);
  assert.equal(early.ready, false);
  assert.deepEqual(early.automatic, ["a0", "a1"]);
  assert.deepEqual(early.luckyLosers, ["a2", "a3"]);
  const fresh = round()[1];
  for (const row of fresh.rows) row.result!.usedNs! -= 10_000_000_000n;
  // The fifth/sixth racers are still on the course; the first four already count.
  fresh.rows[4].place = fresh.rows[5].place = null;
  fresh.rows[4].result = fresh.rows[5].result = null;
  fresh.complete = false;
  heats[1] = fresh;
  const later = qualifySprintRound(heats, "quarterfinal", race);
  assert.deepEqual(later.automatic, ["a0", "a1", "a6", "a7"]);
  assert.deepEqual(later.luckyLosers, ["a8", "a9"]);
  assert.equal(heats[0].rows[2].qualification, undefined);
  assert.equal(heats[0].rows[3].qualification, undefined);
});

test("an isolated tied cutoff holds only the tied slots, not other live qualifiers", () => {
  const heats = round();
  heats[0].rows[2].place = 2;
  const q = qualifySprintRound(heats, "quarterfinal", race);
  assert.equal(heats[0].rows[0].qualification, "Q");
  assert.equal(heats[0].rows[1].qualification, undefined);
  assert.equal(heats[0].rows[2].qualification, undefined);
  assert.equal(heats[1].rows[0].qualification, "Q");
  assert.equal(q.ready, false);
  const lucky = round();
  lucky[1].rows[2].result!.usedNs = lucky[0].rows[3].result!.usedNs!;
  const tied = qualifySprintRound(lucky, "quarterfinal", race);
  assert.deepEqual(tied.luckyLosers, ["a2"]);
  assert.equal(tied.automatic.length, 10);
});

test("operator decisions pin qualifying slots and Auto restores live defaults", () => {
  const heats = round();
  heats[0].heat.entries[0].qualification = false;
  heats[0].heat.entries[2].qualification = false;
  heats[4].heat.entries[3].qualification = "q";
  let q = qualifySprintRound(heats, "quarterfinal", race);
  assert.equal(heats[0].rows[0].qualification, undefined);
  assert.equal(heats[0].rows[0].qualificationSource, "operator");
  assert.deepEqual(q.luckyLosers, ["a3", "a27"]);
  assert.equal(heats[4].rows[3].qualificationSource, "operator");
  // A replay is idempotent and does not revert a pinned slower time qualifier.
  assert.deepEqual(qualifySprintRound(heats, "quarterfinal", race), q);
  for (const h of heats) for (const entry of h.heat.entries) delete entry.qualification;
  q = qualifySprintRound(heats, "quarterfinal", race);
  assert.equal(q.ready, true);
  assert.deepEqual(q.luckyLosers, ["a2", "a3"]);
  assert.equal(heats[0].rows[0].qualificationSource, "automatic");
  assert.equal(heats[4].rows[3].qualification, undefined);
});

test("an operator can qualify a missing-chip racer without inventing a finish or place", () => {
  const r = withGun();
  r.sprint = updateSprintQualification(r, { heatId: "q1", athleteId: "a5", qualification: "Q", expectedQualification: null });
  const state = run(r, [...prologue, ...heatReads.slice(0, 5)]);
  const missing = state.sprint!.classes[0].heats[0].rows.find(row => row.athlete.id === "a5")!;
  assert.equal(missing.qualification, "Q");
  assert.equal(missing.qualificationSource, "operator");
  assert.equal(missing.place, null);
  assert.equal(missing.result?.finishNs, null);
  assert.ok(state.sprint!.classes[0].qualifications[1].issues.includes("direct-count:q1"));
});

test("qualification patches validate, preserve clocks, reject stale edits and allow retry/reset", () => {
  const r = withGun();
  const request = { heatId: "q1", athleteId: "a0", qualification: false, expectedQualification: null };
  const config = updateSprintQualification(r, request);
  const updated = { ...r, sprint: config };
  assert.equal(config.classes[0].heats[0].entries[0].qualification, false);
  assert.equal(config.classes[0].heats[0].gun, r.sprint!.classes[0].heats[0].gun);
  assert.equal(r.sprint!.classes[0].heats[0].entries[0].qualification, undefined);
  assert.deepEqual(updateSprintQualification(updated, request), config);
  assert.throws(() => updateSprintQualification(updated, { ...request, qualification: "Q" }), /changed/);
  assert.throws(() => updateSprintQualification(updated, { ...request, athleteId: "missing" }), /not in this heat/);
  assert.throws(() => updateSprintQualification(updated, { ...request, qualification: true }), /invalid qualification/);
  assert.throws(() => updateSprintQualification(updated, { ...request, expectedQualification: undefined }), /invalid expected/);
  const restored = updateSprintQualification(updated, { ...request, qualification: null, expectedQualification: false });
  assert.deepEqual(restored, r.sprint);
  const invalid = structuredClone(updated);
  invalid.sprint!.classes[0].heats[0].entries[0].status = "DSQ";
  assert.throws(() => updateSprintQualification(invalid, { ...request, qualification: "Q", expectedQualification: false }), /non-finisher/);
  invalid.sprint!.classes[0].heats[0].round = "final";
  assert.throws(() => updateSprintQualification(invalid, request), /quarterfinal or semifinal/);
});

test("live and replay clients adopt a qualification override without new timing signals", async () => {
  const r = withGun();
  const machine = new RaceStateMachine(r, athletes);
  const events = [...prologue, ...heatReads];
  machine.applySignalBinary(encodeSignalFrame(events));
  assert.equal(machine.getSprintResults()!.classes[0].heats[0].rows[0].qualification, "Q");
  const sprint = updateSprintQualification(r, { heatId: "q1", athleteId: "a0", qualification: false, expectedQualification: null });
  await machine.syncOnce({ fetchChunkManifest: async () => ({ raceId: race.id, status: "live", chunks: [], competitionConfig: { competition: "sprint", startType: "individual", sprint } }) });
  assert.equal(machine.getSprintResults()!.classes[0].heats[0].rows[0].qualification, undefined);
  const replay = new RaceStateMachine({ ...r, sprint }, athletes);
  replay.applySignalBinary(encodeSignalFrame(events));
  const decisions = (m: RaceStateMachine) => m.getSprintResults()!.classes[0].heats[0].rows.map(r => ({
    id: r.athlete.id, place: r.place, time: r.result?.usedNs, qualification: r.qualification, source: r.qualificationSource,
  }));
  assert.deepEqual(decisions(replay), decisions(machine));
  const restored = updateSprintQualification({ ...r, sprint }, { heatId: "q1", athleteId: "a0", qualification: null, expectedQualification: false });
  machine.updateRace({ ...r, sprint: restored });
  assert.equal(machine.getSprintResults()!.classes[0].heats[0].rows[0].qualification, "Q");
});


test("estimated receiver gun admits all six finishes, remains provisional and can be confirmed", () => {
  const r = withGun();
  r.sprint!.classes[0].heats[0].gunEstimated = true;
  assert.deepEqual(parseSprintConfig(r.sprint, r, athletes), r.sprint);
  const state = run(r).sprint!.classes[0];
  assert.equal(state.heats[0].rows.filter(row => row.status === "FIN").length, 6);
  assert.ok(state.heats[0].issues.includes("estimated-gun"));
  assert.equal(state.heats[0].complete, false);
  assert.equal(state.qualifications.find(q => q.round === "quarterfinal")!.automatic.length, 2);
  const confirmed = updateSprintHeatStart(r, { heatId: "q1", gun: "13:50:01.123", expectedGun: "13:50:01.123" });
  assert.equal(confirmed.classes[0].heats[0].gunEstimated, undefined);
  assert.equal(confirmed.classes[0].heats[0].end, r.sprint!.classes[0].heats[0].end);
  assert.equal(run({ ...r, sprint: confirmed }).sprint!.classes[0].heats[0].complete, true);
  const cleared = updateSprintHeatStart(r, { heatId: "q1", gun: null, expectedGun: "13:50:01.123" });
  assert.equal(cleared.classes[0].heats[0].gunEstimated, undefined);
  delete r.sprint!.classes[0].heats[0].gun;
  assert.throws(() => parseSprintConfig(r.sprint, r), /estimated start requires gun time/);
});


const orderRequest = (r: Race) => {
  const h = r.sprint!.classes[0].heats[0];
  return { heatId: h.id, expectedEntries: sprintFinishOrderSnapshot(h),
    places: h.entries.map((e, i) => ({ athleteId: e.athleteId, place: 6 - i })) };
};

test("reviewed heat places preserve measured times, prologue, other heats and raw events through live/replay", async (t) => {
  t.mock.method(Temporal.Now, "instant", () => Temporal.Instant.from("2026-12-19T15:00:00Z"));
  const r = withGun();
  r.sprint!.classes[0].heats.push({ ...structuredClone(heat), id: "s1", round: "semifinal", number: 1, plannedStart: "14:26:00", gun: "14:26:00", end: "14:30:00" });
  const events = [...prologue, ...heatReads, pass("semi-order-test", "14:28:20", athletes[0].tags[0])];
  const originalEvents = structuredClone(events), originalRace = structuredClone(r);
  const before = run(r, events);
  const sprint = updateSprintFinishOrder(r, orderRequest(r));
  const updated = { ...r, sprint }, after = run(updated, events);
  const q = after.sprint!.classes[0].heats[0];
  assert.deepEqual(q.rows.map(row => row.athlete.id), ["a5", "a4", "a3", "a2", "a1", "a0"]);
  assert.deepEqual(q.rows.filter(row => row.qualification === "Q").map(row => row.athlete.id), ["a5", "a4"]);
  assert.equal(q.complete, true);
  for (const row of q.rows) assert.deepEqual(row.result, before.sprint!.classes[0].heats[0].rows.find(old => old.athlete.id === row.athlete.id)!.result);
  assert.deepEqual(after.resultsByAthleteId, before.resultsByAthleteId);
  assert.deepEqual(after.sprint!.classes[0].heats[1], before.sprint!.classes[0].heats[1]);
  assert.deepEqual(r, originalRace); assert.deepEqual(events, originalEvents);
  const machine = new RaceStateMachine(r, athletes);
  machine.applySignalBinary(encodeSignalFrame(events));
  await machine.syncOnce({ fetchChunkManifest: async () => ({ raceId: r.id, status: "live", chunks: [], competitionConfig: { competition: "sprint", startType: "individual", sprint } }) });
  const replay = new RaceStateMachine(updated, athletes);
  replay.applySignalBinary(encodeSignalFrame([...events].reverse()));
  replay.applySignalBinary(encodeSignalFrame(events));
  assert.deepEqual(machine.getSprintResults(), replay.getSprintResults());
  const restored = updateSprintFinishOrder(updated, { heatId: "q1", places: null, expectedEntries: sprintFinishOrderSnapshot(sprint.classes[0].heats[0]) });
  assert.deepEqual(restored, r.sprint);
  assert.deepEqual(run({ ...r, sprint: restored }, events).sprint, before.sprint);
});

test("finish-order edits reject stale rosters/orders, duplicate or incomplete places and allow idempotent retries", () => {
  const r = withGun(), request = orderRequest(r), config = updateSprintFinishOrder(r, request);
  const updated = { ...r, sprint: config };
  assert.deepEqual(updateSprintFinishOrder(updated, request), config);
  assert.throws(() => updateSprintFinishOrder(updated, { ...request, places: null }), /changed/);
  for (const places of [request.places.slice(1), request.places.map(e => ({ ...e, place: 1 })),
    request.places.map((e, i) => i === 0 ? { ...e, place: null } : e),
    request.places.map((e, i) => i === 0 ? { ...e, athleteId: "missing" } : e),
    request.places.map((e, i) => i === 0 ? { ...e, place: 1.5 } : e)]) {
    assert.throws(() => updateSprintFinishOrder(r, { ...request, places }));
  }
  assert.throws(() => updateSprintFinishOrder(r, { ...request, expectedEntries: undefined }));
  assert.throws(() => updateSprintFinishOrder(r, { ...request, heatId: "missing" }), /not found/);
  const changed = structuredClone(r);
  changed.sprint!.classes[0].heats[0].entries[0].bib = 799;
  assert.throws(() => updateSprintFinishOrder(changed, request), /roster/);
  changed.sprint!.classes[0].heats[0].entries[0].bib = 701;
  changed.sprint!.classes[0].heats[0].entries[0].status = "DSQ";
  assert.throws(() => updateSprintFinishOrder(changed, request), /status/);
  const dsq = { ...request, expectedEntries: sprintFinishOrderSnapshot(changed.sprint!.classes[0].heats[0]) };
  assert.throws(() => updateSprintFinishOrder(changed, dsq), /non-finisher/);
  const places = dsq.places.map((e, i) => ({ ...e, place: i === 0 ? null : 6 - i }));
  const accepted = updateSprintFinishOrder(changed, { ...dsq, places });
  assert.equal(accepted.classes[0].heats[0].entries[0].place, undefined);
  assert.equal(accepted.classes[0].heats[0].entries[0].status, "DSQ");
  const concurrent = structuredClone(r);
  concurrent.sprint!.classes[0].heats[0].entries[0].qualification = false;
  concurrent.sprint!.classes[0].heats[0].gun = "13:50:02";
  const merged = updateSprintFinishOrder(concurrent, request);
  assert.equal(merged.classes[0].heats[0].entries[0].qualification, false);
  assert.equal(merged.classes[0].heats[0].gun, "13:50:02");
});

test("planned-start edits shift unstarted windows, preserve actual timing, and reject stale or invalid schedules", (t) => {
  t.mock.method(Temporal.Now, "instant", () => Temporal.Instant.from("2026-12-19T15:00:00Z"));
  const request = { heatId: "q1", plannedStart: "14:00:00", expectedPlannedStart: "13:50:00" };
  const moved = updateSprintHeatSchedule(race, request);
  assert.equal(moved.classes[0].heats[0].plannedStart, "14:00:00");
  assert.equal(moved.classes[0].heats[0].end, "14:04:00");
  assert.equal(moved.classes[0].heats[0].gun, undefined);
  assert.deepEqual(updateSprintHeatSchedule({ ...race, sprint: moved }, request), moved);
  assert.throws(() => updateSprintHeatSchedule({ ...race, sprint: moved }, { ...request, plannedStart: "14:05:00" }), /changed/);
  for (const plannedStart of ["", "not a time", "12:00:00", "17:00:00"]) assert.throws(() => updateSprintHeatSchedule(race, { ...request, plannedStart }));
  const started = withGun();
  const corrected = updateSprintHeatSchedule(started, { ...request, plannedStart: "13:49:00" });
  assert.equal(corrected.classes[0].heats[0].end, started.sprint!.classes[0].heats[0].end);
  assert.equal(corrected.classes[0].heats[0].gun, started.sprint!.classes[0].heats[0].gun);
  assert.deepEqual(run({ ...started, sprint: corrected }).sprint!.classes[0].heats[0].rows, run(started).sprint!.classes[0].heats[0].rows);
});
