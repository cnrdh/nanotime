import "../helpers/temporal_polyfill.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { RaceStateMachine } from "../../app/timing/race_machine.ts";
import { parseEmitElapsedNs, MAX_EMIT_ELAPSED_NS } from "../ingest/emit/elapsed.ts";
import { tagSignalFromEmit } from "../ingest/emit/to_time_signal.ts";
import { parseEmitText } from "../ingest/emit/parse.ts";
import { InMemoryStorage } from "../storage/memory.ts";
import { SqliteStorage } from "../storage/sqlite.ts";
import { buildRaceDualChunks } from "../storage/signal_chunks.ts";
import { hydrateEmitElapsedCounters } from "../storage/emit_elapsed_evidence.ts";
import type { Race, Starter } from "../types.ts";
import { reduceRaceState, reduceRaceStateFromStorage, timeSignalToPassEvent } from "./reduce_race.ts";
import { guessTagsFromStartGate } from "./tag_guess.ts";
import { corroborateTagResets } from "./tag_reset.ts";
import { encodeSignalFrame, decodeSignalFrame } from "./signal_binary.ts";
import { emitLineToSignalEvent, stringifyTimeSignal, parseTimeSignal, type TimeSignalEvent, type TimeSignalPass } from "./signal_event.ts";

const base = Temporal.Instant.from("2026-12-19T12:53:00Z").epochNanoseconds;
const ns = (seconds: number) => base + BigInt(Math.round(seconds * 1e9));
const tag = "00AB:Z9";
const race: Race = {
  id: "reset-test", name: "Counter evidence", where: { venue: { name: "Track" } }, orgs: [],
  startType: "individual", active: { from: "2026-12-19T12:00:00Z[UTC]", until: "2026-12-19T15:00:00Z[UTC]", timeZone: "UTC" },
  timers: [{ id: "193", type: "emit", role: "start", via: "" }, { id: "268", type: "emit", role: "pass", via: "" }, { id: "541", type: "emit", role: "finish", via: "" }],
  groups: [{ name: "Sprint", timers: [
    { name: "Split", role: "pass", ids: ["268", "290"], km: .7 },
    { name: "Finish", role: "finish", ids: ["541", "543"], km: 1.2 },
  ] }], categories: [],
};
const starters: Starter[] = [0, 1].map(i => ({ id: `a${i}`, bib: 387 + i, gn: "Skier", fn: String(i), tags: [], group: "Sprint", cat: "Junior", startplanned: i ? "12:53:10" : "12:53:00" }));
const gate = (i: number): TimeSignalEvent => ({ v: 0, id: `gate-${i}`, op: "start", src: "gate", device: "541", ns: ns(i * 10 + .138) });
const read = (device: string, seconds: number, chip = tag, reset?: number): TimeSignalPass => ({
  v: 0, id: `${chip}:${device}:${seconds}`, op: "pass", src: "emit", tag: chip, device, ns: ns(seconds),
  ...(reset === undefined ? {} : { elapsedNs: ns(seconds) - ns(reset) }),
});
const waiting = read("193", .5);
const courseReads = [read("268", 90, tag, 10.146), read("541", 150, tag, 10.110), read("290", 90.018, tag, 10.164), read("543", 149.986, tag, 10.096)];
const events = [gate(0), gate(1), waiting, ...courseReads];
const run = (input = events, athletes = starters, config = race) => reduceRaceState({ race: config, initialStarters: athletes, events: input });
const tags = (state: ReturnType<typeof run>, id: string) => state.athletesById.get(id)!.tags;

// Mirrors bib 387/388: a waiting-area read initially fits the preceding racer.
test("split and finish counters move a provisional tag to its unique bearer without changing official gate time", () => {
  const provisional = run(events.slice(0, 4));
  assert.deepEqual(tags(provisional, "a0"), [tag]);
  const complete = run();
  assert.deepEqual(tags(complete, "a0"), []);
  assert.deepEqual(tags(complete, "a1"), [tag]);
  const guess = complete.athletesById.get("a1")!.tagGuesses![0];
  assert.equal(guess.evidence, "elapsed-counter");
  assert.equal(guess.diffMs, 8);
  assert.equal(guess.resetNs, String(ns(10.146)));
  assert.equal(guess.supportEventIds?.length, 4);
  assert.equal(complete.resultsByAthleteId.get("a1")?.startNs, ns(10.138));
  assert.equal(complete.resultsByAthleteId.get("a1")?.status, "FIN");
  assert.deepEqual(starters.map(a => a.tags), [[], []]);
  const cachedTags = starters.map(a => ({ ...a, tags: provisional.athletesById.get(a.id)!.tags, tagGuesses: provisional.athletesById.get(a.id)!.tagGuesses }));
  assert.deepEqual(tags(run(events, cachedTags), "a1"), [tag]);
});

test("missing and repeated start-reader messages do not defeat corroborated reset evidence", () => {
  for (const input of [events.filter(e => e.id !== waiting.id), [...events, read("193", 10.7)]]) {
    assert.deepEqual(tags(run(input), "a1"), [tag]);
    assert.deepEqual(tags(run(input), "a0"), []);
  }
  // The old start-reader rule still works when counters are absent.
  assert.deepEqual(tags(run(events.map(e => { const { elapsedNs, ...rest } = e as TimeSignalPass; return rest; })), "a0"), [tag]);
});

test("duplicate, reordered, NDJSON and binary replay agree; new finish evidence corrects live state", () => {
  const expected = run().athletes;
  assert.deepEqual(run([...events, ...events].reverse()).athletes, expected);
  assert.deepEqual(run(events.map(e => parseTimeSignal(JSON.parse(stringifyTimeSignal(e))))).athletes, expected);
  const frame = encodeSignalFrame(events, { includeRaw: false });
  assert.deepEqual(decodeSignalFrame(frame), events);
  const machine = new RaceStateMachine(race, starters);
  machine.applySignalBinary(encodeSignalFrame(events.slice(0, 4)));
  assert.deepEqual(machine.getAthlete("a0")?.tags, [tag]);
  machine.applySignalBinary(frame);
  assert.deepEqual(machine.getAthlete("a0")?.tags, []);
  assert.deepEqual(machine.getAthlete("a1")?.tags, [tag]);
  machine.applySignalBinary(frame);
  assert.deepEqual(machine.getAthlete("a1"), run().athletesById.get("a1"));
  machine.updateRace({ ...race, timing: { guessTagsFromStartGate: false } });
  assert.deepEqual(machine.getAthlete("a1")?.tags, []);
  assert.equal(machine.getAthlete("a1")?.tagGuesses?.[0].supported, true);
  machine.updateRace(race);
  assert.deepEqual(machine.getAthlete("a1")?.tags, [tag]);
});

test("confirmed ownership, rejection, and void decisions retain authority", () => {
  const decision: TimeSignalEvent = { v: 0, id: "review", op: "tag", src: "operator", athleteId: "a0", ns: ns(200), add: [tag] };
  const confirmed = run([...events, decision]);
  assert.deepEqual(tags(confirmed, "a0"), [tag]);
  assert.deepEqual(tags(confirmed, "a1"), []);
  const reject: TimeSignalEvent = { ...decision, athleteId: "a1", add: undefined, remove: [tag] };
  assert.deepEqual(tags(run([...events, reject]), "a1"), []);
  const undo: TimeSignalEvent = { v: 0, id: "undo", op: "void", src: "operator", ns: ns(201), target: reject.id };
  assert.deepEqual(tags(run([...events, reject, undo]), "a1"), [tag]);
  assert.deepEqual(tags(run(events.filter(e => e.id !== "gate-1")), "a1"), []);
  assert.deepEqual(tags(run(events, starters.map(a => a.id === "a1" ? { ...a, status: "DNS" } : a)), "a1"), []);
});

test("all starters compete, including athletes without gates or with registered tags", () => {
  const neighbor = { ...starters[0], id: "neighbor", bib: 400, tags: ["known"], startplanned: "12:53:12" };
  assert.deepEqual(tags(run(events, [...starters, neighbor]), "a1"), []);
  for (const config of [{ ...race, startType: "mass" as const }, { ...race, runs: [{ run: 1, start: "12:53" }, { run: 2, start: "13:53" }] }]) {
    assert.deepEqual(tags(run(events, starters, config), "a1"), []);
  }
});

test("counter reset matching keeps the inclusive ±3s window with nanosecond boundaries", () => {
  for (const sign of [-1n, 1n]) for (const beyond of [0n, 1n]) {
    const start = { ns: ns(10.138), eventId: "gate-1", receiver: "541" };
    const reset = start.ns + sign * (3_000_000_000n + beyond);
    const trace = courseReads.map(e => ({ ...e, elapsedNs: e.ns - reset }));
    const guesses = guessTagsFromStartGate({ race, athletes: [starters[1]], events: trace,
      gateStarts: new Map([["a1", start]]), allStarts: new Map([["a1", start]]), rejected: new Map() });
    assert.equal(guesses.get("a1")?.[0].applied ?? false, beyond === 0n);
  }
});

test("counter disagreement, reversed course, implausible time and multiple reset cycles never force a link", () => {
  const badTraces = [
    [read("268", 90, tag, 10), read("541", 150, tag, 11)],
    [read("268", 160, tag, 10), read("541", 150, tag, 10)],
    [read("268", 12, tag, 10), read("541", 15, tag, 10)],
    [...courseReads, read("268", 80, tag, .146), read("541", 140, tag, .146)],
  ];
  for (const trace of badTraces) {
    const state = run([gate(0), gate(1), waiting, ...trace]);
    assert.deepEqual(tags(state, "a0"), []);
    assert.deepEqual(tags(state, "a1"), []);
  }
  assert.equal(corroborateTagResets([courseReads[1], courseReads[3]], race.groups[0].timers!).evidence.length, 0);
});

test("250ms agreement cannot chain through inconsistent clocks; wrap and zero counters give no reset", () => {
  const course = race.groups[0].timers!;
  const trace = [read("268", 90, tag, 10), read("541", 150, tag, 10.25)];
  assert.equal(corroborateTagResets(trace, course).evidence.length, 1);
  assert.equal(corroborateTagResets([trace[0], { ...trace[1], elapsedNs: trace[1].elapsedNs! - 1n }], course).evidence.length, 0);
  assert.equal(corroborateTagResets([...trace, read("290", 90.02, tag, 10.5)], course).evidence.length, 0);
  for (const elapsedNs of [0n, -1n, MAX_EMIT_ELAPSED_NS + 1n]) {
    assert.equal(corroborateTagResets(courseReads.map(e => ({ ...e, elapsedNs })), course).evidence.length, 0);
  }
});

test("two tags need matching split AND finish traces; two nearby finish receivers alone do not suffice", () => {
  const twin = courseReads.map(e => ({ ...e, id: `twin:${e.id}`, tag: "hex-0xFF", ns: e.ns + 100_000_000n }));
  assert.deepEqual(tags(run([...events, ...twin]), "a1"), [tag, "hex-0xFF"]);
  const competing = twin.map(e => e.device === "268" || e.device === "290" ? { ...e, ns: e.ns + 5_000_000_000n, elapsedNs: e.elapsedNs! + 5_000_000_000n } : e);
  assert.deepEqual(tags(run([...events, ...competing]), "a1"), []);
});

const raw = "!22\tY268\tBM\tE12:54:30.000\tN123\tC75\tM22\tT00:01:19.854\tz2026-12-19 12:54:30\t";
test("Emit parsing and both wire formats preserve exact counters without shipping raw messages", () => {
  for (const [text, expected] of [["00:00:00", 0n], ["00:00:00.1", 100_000_000n], ["04:39:37.215", MAX_EMIT_ELAPSED_NS]] as const) assert.equal(parseEmitElapsedNs(text), expected);
  for (const value of [null, "00:60:00", "04:39:37.216", "-00:00:01", "00:00:00.0001", "invalid"]) assert.equal(parseEmitElapsedNs(value), undefined);
  const signal = tagSignalFromEmit(parseEmitText(raw), "UTC")!;
  assert.equal(signal.elapsedNs, 79_854_000_000n);
  for (const startDevices of [new Set<string>(), new Set(["268"])]) {
    const event = emitLineToSignalEvent(raw, "UTC", { raw: false, startDevices })!;
    assert.equal((event as TimeSignalPass).elapsedNs, signal.elapsedNs);
    assert.deepEqual(decodeSignalFrame(encodeSignalFrame([event]))[0], event);
    assert.deepEqual(parseTimeSignal(JSON.parse(stringifyTimeSignal(event))), event);
  }
  assert.equal(timeSignalToPassEvent(signal).elapsedNs, signal.elapsedNs);
});

test("old rows recover counters only from the exact raw incident, without modifying stored data", async () => {
  const storage = new InMemoryStorage();
  const signal = tagSignalFromEmit(parseEmitText(raw), "UTC")!;
  const { elapsedNs, ...legacy } = signal;
  await storage.saveIncident({ OriginalMessage: raw, UnitId: 268, Id: 22, IncidentNumber: 22, MessageType: "TagPassMessage", PostCode: 75, TransponderNumber: 123, ServerTimeStamp: "2026-12-19T12:54:30" });
  const impostors = [{ ...legacy, seq: legacy.seq + 1n }, { ...legacy, ns: legacy.ns + 1n }, { ...legacy, tag: "0123" }];
  const recovered = await hydrateEmitElapsedCounters(race, storage, [legacy, ...impostors]);
  assert.equal(recovered[0].elapsedNs, elapsedNs);
  assert.ok(recovered.slice(1).every(s => s.elapsedNs === undefined));
  assert.equal((legacy as typeof signal).elapsedNs, undefined);
});

test("SQLite/server and binary/browser replay agree for counters stored without raw archives", async () => {
  const storage = new SqliteStorage(":memory:");
  try {
    await storage.saveRace(race);
    for (const a of starters) await storage.saveRaceAthlete(race.id, a);
    for (const e of [gate(0), gate(1)]) await storage.saveRaceEvent(race.id, e);
    for (const [i, e] of courseReads.entries()) await storage.saveRaceTagSignal({ raceId: race.id, timer: e.device!, tag: "123", ns: e.ns, seq: BigInt(i + 1), id: `emit:${i + 1}`, elapsedNs: e.elapsedNs });
    const server = await reduceRaceStateFromStorage(race, storage);
    assert.deepEqual(tags(server, "a1"), ["123"]);
    const chunks = await buildRaceDualChunks(race, storage);
    const machine = new RaceStateMachine(race, starters);
    for (const chunk of chunks) machine.applySignalBinary(chunk.signalBody as Uint8Array);
    assert.deepEqual(machine.getAthlete("a1"), server.athletesById.get("a1"));
  } finally { storage.close(); }
});

test("SQLite upgrades legacy rows without changing them and persists zero counters exactly", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:", { readBigInts: true });
  db.exec(`CREATE TABLE race_tag_signals (race_id TEXT, tag TEXT, timer TEXT, seq INTEGER, ns INTEGER, id TEXT, code INTEGER, PRIMARY KEY(race_id, tag, timer, seq));`);
  db.prepare("INSERT INTO race_tag_signals VALUES (?, ?, ?, ?, ?, ?, ?)").run(race.id, "legacy", "193", 1n, base, "emit:1", 0);
  const storage = new SqliteStorage(db);
  try {
    const before = await storage.listRaceTagSignals(race.id);
    assert.equal(before[0].ns, base);
    assert.equal(before[0].elapsedNs, undefined);
    const fresh = { raceId: race.id, timer: "193", tag: "0xAB", seq: 2n, ns: base + 1n, elapsedNs: 0n };
    assert.deepEqual(await storage.saveRaceTagSignal(fresh), { inserted: true });
    assert.deepEqual(await storage.saveRaceTagSignal(fresh), { inserted: false });
    assert.deepEqual(await storage.listRaceTagSignals(race.id, "0xAB"), [fresh]);
    assert.deepEqual(await storage.listRaceTagSignals(race.id, "legacy"), before);
  } finally { await storage.close(); db.close(); }
});

test("conflicting archived counters remain unavailable and populated rows need no archive queries", async () => {
  const { elapsedNs, ...legacy } = tagSignalFromEmit(parseEmitText(raw), "UTC")!;
  const archive = { listIncidentsOfDay: async () => [raw, raw.replace("T00:01:19.854", "T00:01:18.854")].map(originalMessage => ({ originalMessage })) };
  const recovered = await hydrateEmitElapsedCounters(race, archive as any, [legacy]);
  assert.equal(recovered[0].elapsedNs, undefined);
  const noReads = { listIncidentsOfDay: async () => { throw new Error("unnecessary archive read"); } };
  assert.deepEqual(await hydrateEmitElapsedCounters(race, noReads as any, [{ ...legacy, elapsedNs }]), [{ ...legacy, elapsedNs }]);
});
