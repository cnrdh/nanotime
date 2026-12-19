import "../helpers/temporal_polyfill.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Hono } from "hono";
import { RaceStateMachine } from "../../app/timing/race_machine.ts";
import { createTimesHandler } from "../api/race_times_handlers.ts";
import { InMemoryStorage } from "../storage/memory.ts";
import { buildRaceTimesNdjson } from "../storage/r2_snapshots.ts";
import { buildRaceDualChunks } from "../storage/signal_chunks.ts";
import type { Race, Starter } from "../types.ts";
import type { GateSignal, TimeSignal } from "../kv/time_signal.ts";
import { recomputeRaceResults } from "./engine.ts";
import { gateSignalToGateEvent, reduceRaceState, timeSignalToPassEvent } from "./reduce_race.ts";
import { stringifyTimeSignal, type TimeSignalEvent } from "./signal_event.ts";

const ns = (clock: string) => Temporal.Instant.from(`2026-12-18T${clock}+01:00`).epochNanoseconds;
const race: Race = {
  id: "gate-parity", name: "Gate parity", where: { venue: { name: "Granåsen" } }, orgs: [],
  active: { from: "2026-12-18T09:00:00+01:00[Europe/Oslo]", until: "2026-12-18T23:00:00+01:00[Europe/Oslo]", timeZone: "Europe/Oslo" },
  timers: [
    { id: "876100193", type: "emit", role: "start", via: "" },
    { id: "876200543", type: "emit", role: "finish", via: "" },
    { id: "876200541", type: "emit", role: "finish", via: "" },
  ],
  groups: [{ name: "5km", timers: [{ id: "finish", name: "Mål", role: "finish", ids: ["876200543", "876200541"] }] }],
  categories: [],
};
const athlete: Starter = { id: "8466964", bib: 532, gn: "Birk", fn: "Helgeland", gender: "m", cat: "Menn junior", group: "5km", startplanned: "15:01:00", tags: ["4348504"] };
const gate = (id: string, timer: string, clock: string, channel: number): GateSignal => ({ raceId: race.id, id, timer, ns: ns(clock), prefix: [channel, 1], code: channel ? 248 : 0, seq: BigInt(id.replace(/\D/g, "")) });
const gates = [
  gate("emit:6954903", "876200543", "15:01:00.027", 0),
  gate("emit:6954901", "876200541", "15:01:00.061", 0),
  gate("emit:6954904", "876100193", "15:01:00.238", 0),
  gate("emit:6955385", "876200543", "15:27:01.997", 1),
  gate("emit:6955386", "876200541", "15:27:02.035", 1),
];
const reads: TimeSignal[] = [
  { raceId: race.id, id: "emit:29601664", timer: "876200543", tag: "3286", ns: ns("15:27:01.661"), seq: 3535n, code: 248 },
  { raceId: race.id, id: "emit:29601665", timer: "876200541", tag: "3286", ns: ns("15:27:01.697"), seq: 3173n, code: 248 },
];
const link: TimeSignalEvent = { v: 0, id: "operator-link", op: "tag", src: "operator", ns: ns("16:00:00"), athleteId: athlete.id, add: ["3286"] };
const events: TimeSignalEvent[] = [...gates.map(gateSignalToGateEvent), ...reads.map(timeSignalToPassEvent), link];
const reduce = (input: TimeSignalEvent[] = events) => reduceRaceState({ race, initialStarters: [athlete], events: input });
const result = (input: TimeSignalEvent[] = events) => reduce(input).resultsByAthleteId.get(athlete.id)!;
const withoutUpdatedAt = ({ updatedAt: _, ...r }: ReturnType<typeof result>) => r;

test("chip fallback uses the start receiver even with no photocells or pairing disabled", () => {
  const selectedRace: Race = { ...race, timing: { startGate: { receiverPriority: ["876200541", "876200543"], replayAutomatic: true } } };
  const starter = { ...athlete, tags: ["3286"] };
  const input = events.filter(e => e.op !== "tag" && e.src !== "photocell");
  const run = (input: TimeSignalEvent[], enabled = true) => reduceRaceState({ race: selectedRace, initialStarters: [starter], events: input, photocellOptions: { enabled } });
  const baseline = run(input);
  assert.equal(baseline.resultsByAthleteId.get(athlete.id)?.finishNs, ns("15:27:01.697"));
  assert.equal(baseline.resultsByAthleteId.get(athlete.id)?.passes.at(-1)?.timer, "876200541");
  assert.equal(baseline.matchedPhotocellByEventId.size, 0);
  assert.deepEqual(withoutUpdatedAt(run([...input, ...input].reverse()).resultsByAthleteId.get(athlete.id)!), withoutUpdatedAt(baseline.resultsByAthleteId.get(athlete.id)!));
  assert.equal(run(events, false).resultsByAthleteId.get(athlete.id)?.finishNs, ns("15:27:01.697"));
  assert.equal(run(input.filter(e => !(e.op === "pass" && e.device === "876200541"))).resultsByAthleteId.get(athlete.id)?.finishNs, ns("15:27:01.661"));
  // A valid backup photocell wins over the primary's uncorrected chip read.
  assert.equal(run([...input, gateSignalToGateEvent(gates[3])]).resultsByAthleteId.get(athlete.id)?.finishNs, ns("15:27:01.997"));
  const manual: TimeSignalEvent = { v: 0, id: "manual-finish", op: "pass", src: "operator", athleteId: athlete.id, device: "876200543", ns: ns("15:27:01.500") };
  assert.equal(run([...input, manual]).resultsByAthleteId.get(athlete.id)?.finishNs, manual.ns);
  assert.equal(baseline.auditSignalsByAthleteId.get(athlete.id)?.filter(s => s.src === "emit").length, 2);
  const machine = new RaceStateMachine(selectedRace, [starter]);
  machine.applySignalNdjson(input.map(stringifyTimeSignal).join("\n"));
  assert.equal(machine.getAthleteResult(athlete.id)?.used, "PT26M1.636S");

  const lapRace: Race = { ...selectedRace, groups: [{ name: "5km", timers: [
    { id: "lap", name: "Lap", role: "pass", ids: ["876200543", "876200541"] }, ...race.groups![0].timers!,
  ] }] };
  const laps = [...input, ...reads.map((r, i) => timeSignalToPassEvent({ ...r, id: `emit:${81001 + i}`, ns: ns(i ? "15:13:00.036" : "15:13:00.000") }))];
  const lapped = reduceRaceState({ race: lapRace, initialStarters: [starter], events: laps }).resultsByAthleteId.get(athlete.id)!;
  assert.equal(lapped.passes[0].ns, ns("15:13:00.000"));
  assert.equal(lapped.finishNs, ns("15:27:01.697"));
});

test("recorded chip-only finishes reproduce elapsed time without borrowing a neighboring pulse", () => {
  const selectedRace: Race = { ...race, timing: { startGate: { receiverPriority: ["876200541", "876200543"], replayAutomatic: true } } };
  const fixtures = [
    { bib: 76, start: "10:07:59.635", finish543: "10:34:30.133", finish541: "10:34:30.148", pulse: "10:34:30.054", neighbor: "10:34:30.077", elapsed: 1_590_513_000_000n },
    { bib: 233, start: "11:56:27.666", finish543: "12:20:16.955", finish541: "12:20:16.980", pulse: "12:20:16.413", neighbor: "12:20:16.445", elapsed: 1_429_314_000_000n },
    { bib: 281, start: "12:20:29.703", finish543: "12:42:27.200", finish541: "12:42:27.227", pulse: "12:42:26.638", neighbor: "12:42:26.735", elapsed: 1_317_524_000_000n },
    { bib: 296, start: "12:28:00.192", finish543: "12:50:17.072", finish541: "12:50:17.100", pulse: "12:50:16.662", neighbor: "12:50:16.684", elapsed: 1_336_908_000_000n },
    { bib: 513, start: "14:51:30.189", finish543: "15:16:13.688", finish541: "15:16:13.723", pulse: "15:16:13.274", neighbor: "15:16:13.269", elapsed: 1_483_534_000_000n },
    // ET assigns this beam time to both 479 and 482. Raw automatic evidence
    // cannot justify sharing a pulse: keep 482's measured chip fallback.
    { bib: 482, start: "14:35:59.764", finish543: "15:01:58.754", finish541: "15:01:58.788", pulse: "15:01:58.572", neighbor: "15:01:58.643", elapsed: 1_559_024_000_000n },
  ];
  for (const f of fixtures) {
    const starter = { ...athlete, id: String(f.bib), bib: f.bib, tags: ["chip"], startplanned: f.start };
    const neighbor = { ...athlete, id: "neighbor", tags: ["neighbor-chip"], startplanned: "09:00:00" };
    const pulse = gateSignalToGateEvent(gate("emit:82001", "876200541", f.pulse, 1));
    const input = [
      gateSignalToGateEvent(gate("emit:82002", "876200541", f.start, 0)), pulse,
      timeSignalToPassEvent({ ...reads[0], id: "emit:82003", tag: "chip", ns: ns(f.finish543) }),
      timeSignalToPassEvent({ ...reads[1], id: "emit:82004", tag: "chip", ns: ns(f.finish541) }),
      timeSignalToPassEvent({ ...reads[1], id: "emit:82005", tag: "neighbor-chip", ns: ns(f.neighbor) }),
    ];
    const run = (events: TimeSignalEvent[]) => reduceRaceState({ race: selectedRace, initialStarters: [starter, neighbor], events });
    const reduced = run(input), result = reduced.resultsByAthleteId.get(starter.id)!;
    assert.equal(result.startNs, ns(f.start), `bib ${f.bib} start`);
    assert.equal(result.finishNs, ns(f.finish541), `bib ${f.bib} finish`);
    assert.equal(result.usedNs, f.elapsed, `bib ${f.bib} elapsed`);
    assert.equal(reduced.matchedPhotocellByEventId.get(pulse.id), neighbor.id);
    assert.equal(reduced.auditSignalsByAthleteId.get(starter.id)?.some(s => s.src === "photocell"), false);
    assert.deepEqual(withoutUpdatedAt(run([...input, ...input].reverse()).resultsByAthleteId.get(starter.id)!), withoutUpdatedAt(result));
  }
});

test("bib 135: an accepted 73ms-early finish pulse must not be skipped for the next racer's pulse", () => {
  const selectedRace: Race = { ...race, timing: { startGate: { receiverPriority: ["876200541", "876200543"], replayAutomatic: true } } };
  const racers: Starter[] = [
    { ...athlete, id: "135", bib: 135, tags: ["4398947"], startplanned: "11:07:30" },
    { ...athlete, id: "132", bib: 132, tags: ["1034"], startplanned: "11:06:00" },
    { ...athlete, id: "130", bib: 130, tags: ["4649737"], startplanned: "11:05:00" },
  ];
  const pulses = [
    gate("emit:6951050", "876200541", "11:07:29.807", 0),
    gate("emit:6951049", "876200543", "11:07:29.789", 0),
    gate("emit:10001", "876200541", "11:05:59.851", 0),
    gate("emit:10002", "876200541", "11:05:00.425", 0),
    gate("emit:6951438", "876200541", "11:32:11.577", 1),
    gate("emit:6951440", "876200541", "11:32:12.370", 1),
    gate("emit:6951443", "876200541", "11:32:13.914", 1),
    gate("emit:6951437", "876200543", "11:32:11.559", 1),
    gate("emit:6951444", "876200543", "11:32:13.906", 1),
  ];
  const chipReads: TimeSignal[] = [
    ["135", "876200541", "11:32:11.650"], ["135", "876200543", "11:32:11.628"],
    ["132", "876200541", "11:32:12.371"], ["132", "876200543", "11:32:12.350"],
    ["130", "876200541", "11:32:13.967"], ["130", "876200543", "11:32:13.945"],
  ].map(([id, timer, clock], i) => ({ raceId: race.id, id: `emit:${20000 + i}`, timer, tag: racers.find(a => a.id === id)!.tags![0], ns: ns(clock), seq: BigInt(i), code: 248 }));
  const input = [...pulses.map(gateSignalToGateEvent), ...chipReads.map(timeSignalToPassEvent)];
  const run = (events: TimeSignalEvent[]) => reduceRaceState({ race: selectedRace, initialStarters: racers, events });
  const reduced = run(input);
  const expected = [
    { id: "135", finish: "11:32:11.577", elapsed: 1_481_770_000_000n, pulse: "emit:876200541:6951438" },
    { id: "132", finish: "11:32:12.370", elapsed: 1_572_519_000_000n, pulse: "emit:876200541:6951440" },
    { id: "130", finish: "11:32:13.914", elapsed: 1_633_489_000_000n, pulse: "emit:876200541:6951443" },
  ];
  const repeat = run([...input, ...input].reverse());
  for (const e of expected) {
    const result = reduced.resultsByAthleteId.get(e.id)!;
    assert.equal(result.finishNs, ns(e.finish));
    assert.equal(result.usedNs, e.elapsed);
    assert.equal(reduced.matchedPhotocellByEventId.get(e.pulse), e.id);
    assert.deepEqual(withoutUpdatedAt(repeat.resultsByAthleteId.get(e.id)!), withoutUpdatedAt(result));
  }
  const machine = new RaceStateMachine(selectedRace, racers);
  machine.applySignalNdjson(input.map(stringifyTimeSignal).join("\n"));
  assert.equal(machine.getAthleteResult("135")?.used, "PT24M41.77S");
});

test("default finish priority follows the configured early window, including its inclusive boundary", () => {
  const starter = { ...athlete, tags: ["3286"] };
  const input = [
    gateSignalToGateEvent(gate("emit:70001", "876200541", "15:01:00.000", 0)),
    timeSignalToPassEvent({ ...reads[1], id: "emit:70002", ns: ns("15:27:02.000") }),
    gateSignalToGateEvent(gate("emit:70003", "876200541", "15:27:01.800", 1)),
    gateSignalToGateEvent(gate("emit:70004", "876200541", "15:27:02.100", 1)),
  ];
  const run = (maxBeforeMs: number) => reduceRaceState({ race, initialStarters: [starter], events: input, photocellOptions: { maxBeforeMs } }).resultsByAthleteId.get(starter.id)!;
  assert.equal(run(200).finishNs, ns("15:27:01.800"));
  assert.equal(run(199).finishNs, ns("15:27:02.100"));
});

test("a paired finish photocell cannot be displaced by the backup receiver's earlier chip read", () => {
  const reduced = reduce();
  const r = reduced.resultsByAthleteId.get(athlete.id)!;
  assert.equal(r.startNs, ns("15:01:00.027"));
  assert.equal(r.finishNs, ns("15:27:01.997"));
  assert.equal(r.usedNs, 1_561_970_000_000n);
  assert.equal(r.passes.at(-1)?.timer, "876200543");
  assert.equal(reduced.liveEvents.at(-1)?.ns, r.finishNs!.toString());
  assert.equal(reduced.signalLog.length, events.length);
  assert.equal(reads[0].ns, ns("15:27:01.661"));
  assert.deepEqual(withoutUpdatedAt(result([...events].reverse().concat(events))), withoutUpdatedAt(r));
});

test("prefer the paired finish receiver that supplied the selected start gate", () => {
  const r = result(events.filter(e => e.id !== gateSignalToGateEvent(gates[0]).id));
  assert.equal(r.startNs, ns("15:01:00.061"));
  assert.equal(r.finishNs, ns("15:27:02.035"));
  assert.equal(r.usedNs, 1_561_974_000_000n); // ET raw elapsed, same receiver at both ends
});

test("use a backup photocell when the first chip receiver has none; voiding all photocells restores chip fallback", () => {
  const pc543 = gateSignalToGateEvent(gates[3]);
  const pc541 = gateSignalToGateEvent(gates[4]);
  const voidEvent = (target: string): TimeSignalEvent => ({ v: 0, id: `void:${target}`, op: "void", src: "operator", ns: ns("16:00:01"), target });
  assert.equal(result([...events, voidEvent(pc543.id)]).finishNs, ns("15:27:02.035"));
  assert.equal(result([...events, voidEvent(pc543.id), voidEvent(pc541.id)]).finishNs, ns("15:27:01.661"));
  assert.equal(result(events.filter(e => e !== link)).finishNs, null);
});

test("late receiver data and replay keep the browser result on a photocell", () => {
  const machine = new RaceStateMachine(race, [athlete]);
  const first = events.filter(e => e.device !== "876200541");
  machine.applySignalNdjson(first.map(stringifyTimeSignal).join("\n"));
  assert.equal(machine.getAthleteResult(athlete.id)?.used, "PT26M1.97S");
  machine.applySignalNdjson(events.map(stringifyTimeSignal).join("\n"));
  assert.equal(machine.getAthleteResult(athlete.id)?.used, "PT26M1.97S");
  const count = machine.signalLog.length;
  machine.applySignalNdjson(events.map(stringifyTimeSignal).join("\n"));
  assert.equal(machine.signalLog.length, count);
  assert.equal(machine.getAthleteResult(athlete.id)?.used, "PT26M1.97S");
});

test("operator start overrides remain authoritative and void restores the gate", () => {
  const override: TimeSignalEvent = { v: 0, id: "start-override", op: "start", src: "operator", athleteId: athlete.id, ns: ns("15:01:01") };
  assert.equal(result([...events, override]).startNs, override.ns);
  assert.equal(result([...events, override, { v: 0, id: "void-override", op: "void", src: "operator", target: override.id, ns: ns("16:00:02") }]).startNs, ns("15:01:00.027"));
});

test("raw gate storage, recompute, snapshots, times API and browser agree without persisting inferred starts", async () => {
  const storage = new InMemoryStorage();
  await storage.saveRace(race);
  await storage.saveRaceAthlete(race.id, athlete);
  for (const g of gates) await storage.saveRaceGateSignal({ ...g, raceId: race.id });
  for (const r of reads) await storage.saveRaceTagSignal({ ...r, raceId: race.id });
  await storage.saveRaceEvent(race.id, link);
  const cursor = await storage.getRaceSignalCursor(race.id);
  const [stored] = await recomputeRaceResults(race, storage);
  assert.equal(stored.startNs, ns("15:01:00.027"));
  assert.equal(stored.startSource, "gate");
  assert.equal(stored.finishNs, ns("15:27:01.997"));
  assert.equal(stored.usedDurationIso, "PT26M1.97S");
  const [again] = await recomputeRaceResults(race, storage);
  assert.deepEqual(withoutUpdatedAt(again), withoutUpdatedAt(stored));
  assert.equal(await storage.getRaceSignalCursor(race.id), cursor);
  assert.deepEqual(await storage.listRaceAthletes(race.id), [athlete]);
  assert.equal((await storage.listRaceEvents(race.id)).length, 1);

  const snapshot = JSON.parse((await buildRaceTimesNdjson(race, storage)).trim());
  const app = new Hono();
  app.get('/times/:raceid', createTimesHandler(storage));
  const response = await app.request(`/times/${race.id}?athlete=${athlete.id}`);
  assert.equal(response.status, 200);
  const api = JSON.parse((await response.text()).trim());
  const machine = new RaceStateMachine(race, [athlete]);
  for (const chunk of await buildRaceDualChunks(race, storage)) machine.applySignalChunk(chunk.signalBody);
  const browser = machine.getAthleteResult(athlete.id)!;
  for (const row of [snapshot, api, browser]) {
    assert.equal(row.start, "2026-12-18T15:01:00.027+01:00[Europe/Oslo]");
    assert.equal(row.finish, "2026-12-18T15:27:01.997+01:00[Europe/Oslo]");
    assert.equal(row.used, "PT26M1.97S");
  }
});

test("parallel receivers retain earlier lap reads and never assign one beam to two athletes", () => {
  const lapRace: Race = { ...race, groups: [{ name: "5km", timers: [
    { id: "lap", name: "Lap", role: "pass", ids: ["876200543", "876200541"] },
    ...race.groups![0].timers!,
  ] }] };
  const lapEvents = [
    ...events,
    timeSignalToPassEvent({ ...reads[0], id: "emit:111", ns: ns("15:13:00"), seq: 111n }),
    timeSignalToPassEvent({ ...reads[1], id: "emit:112", ns: ns("15:13:00.036"), seq: 112n }),
  ];
  const lap = reduceRaceState({ race: lapRace, initialStarters: [athlete], events: lapEvents }).resultsByAthleteId.get(athlete.id)!;
  assert.equal(lap.passes[0].ns, ns("15:13:00"));
  assert.equal(lap.finishNs, ns("15:27:01.997"));

  const second: Starter = { ...athlete, id: "second", bib: 533, tags: ["other-chip"], startplanned: "14:59:00" };
  const bunch = reduceRaceState({ race, initialStarters: [athlete, second], events: [
    ...events,
    timeSignalToPassEvent({ ...reads[0], id: "emit:113", tag: "other-chip", ns: ns("15:27:01.741"), seq: 113n }),
    timeSignalToPassEvent({ ...reads[1], id: "emit:114", tag: "other-chip", ns: ns("15:27:01.777"), seq: 114n }),
    gateSignalToGateEvent(gate("emit:115", "876200543", "15:27:02.087", 1)),
    gateSignalToGateEvent(gate("emit:116", "876200541", "15:27:02.125", 1)),
  ] });
  assert.equal(bunch.resultsByAthleteId.get(athlete.id)?.finishNs, ns("15:27:01.997"));
  assert.equal(bunch.resultsByAthleteId.get(second.id)?.finishNs, ns("15:27:02.087"));
  assert.equal([...bunch.matchedPhotocellByEventId.values()].filter(id => id === athlete.id).length, 2);
  assert.equal([...bunch.matchedPhotocellByEventId.values()].filter(id => id === second.id).length, 2);
});
