import "../helpers/temporal_polyfill.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Hono } from "hono";
import { RaceStateMachine } from "../../app/timing/race_machine.ts";
import { orderStartlist } from "../../app/helpers/startlist_order.ts";
import { InMemoryStorage } from "../storage/memory.ts";
import { createNanotimeApi } from "../api/api.ts";
import { signPayload } from "../api/auth.ts";
import { parseTimingUpdate } from "../api/race_setup_handler.ts";
import type { Race, Starter } from "../types.ts";
import { reduceRaceState, reduceRaceStateFromStorage } from "./reduce_race.ts";
import { encodeSignalFrame, decodeSignalFrame } from "./signal_binary.ts";
import { stringifyTimeSignal, type TimeSignalEvent } from "./signal_event.ts";
import { processIncidentIntoSignals, recomputeRaceResults } from "./engine.ts";
import { guessTagsFromStartGate } from "./tag_guess.ts";

const base = Temporal.Instant.from("2026-12-18T10:00:00Z").epochNanoseconds;
const ns = (seconds: number) => base + BigInt(Math.round(seconds * 1e9));
const race: Race = {
  id: "01m9zqa0b2t4059d5ynjw670w1", name: "Tag inference", where: { venue: { name: "Track" } }, orgs: [],
  startType: "individual", active: { from: "2026-12-18T09:00:00Z[UTC]", until: "2026-12-18T15:00:00Z[UTC]", timeZone: "UTC" },
  timing: { resolution: 1000 },
  timers: [{ id: "s", type: "emit", role: "start", via: "" }, { id: "m", type: "emit", role: "pass", via: "" }, { id: "f", type: "emit", role: "finish", via: "" }],
  groups: [{ name: "5km", timers: [{ id: "mid", name: "2km", role: "pass", ids: ["m"], km: 2 }, { id: "finish", name: "Finish", role: "finish", ids: ["f"], km: 5 }] }],
  categories: [],
};
const athlete: Starter = { id: "a", bib: 1, gn: "Test", fn: "Skier", tags: ["registered"], group: "5km", cat: "Senior", startplanned: "10:00:00" };
const tag = "00AB:Z9";
const gate: TimeSignalEvent = { v: 0, id: "gate", op: "start", src: "gate", device: "f", ns: ns(0.027) };
const read = (tag: string, seconds: number, device: string, op: "pass" | "start" = "pass"): TimeSignalEvent => ({ v: 0, id: `${tag}:${device}:${seconds}`, op, src: "rfid", tag, ns: ns(seconds), device });
const events = [gate, read(tag, 0.127, "s"), read(tag, 300, "m"), read(tag, 900, "f")];
const run = (input = events, starters = [athlete], config = race) => reduceRaceState({ race: config, initialStarters: starters, events: input });
const get = (r: ReturnType<typeof run>) => r.athletesById.get("a")!;
const off = { ...race, timing: { ...race.timing, guessTagsFromStartGate: false } };
const decision = (accept: boolean): TimeSignalEvent => ({ v: 0, id: accept ? "confirm" : "reject", op: "tag", src: "operator", athleteId: "a", ns: ns(2000), ...(accept ? { add: [tag] } : { remove: [tag] }) });
const voidEvent = (target: string): TimeSignalEvent => ({ v: 0, id: `void:${target}`, op: "void", src: "operator", target, ns: ns(3000) });

test("exact string IDs, gate provenance, enabled defaults and explicit opt-out, course corroboration and result attribution", () => {
  const pending = get(run(events.slice(0, 2)));
  assert.equal(pending.tagGuesses?.[0].supported, false);
  assert.deepEqual(pending.tags, ["registered"]);
  const disabled = get(run(events, [athlete], off));
  assert.equal(disabled.tagGuesses?.[0].applied, false);
  assert.equal(get(run(events, [athlete], { ...race, timing: undefined })).tagGuesses?.[0].applied, true);
  assert.deepEqual(get(run(events, [athlete], { ...race, timing: { ...race.timing, guessTagsFromStartGate: true } })), get(run()));
  const reduced = run(), a = get(reduced);
  assert.deepEqual(a.tags, ["registered", tag]);
  assert.deepEqual(a.tagGuesses?.[0], { tag, reason: "startgate", diffMs: 100, offsetMs: 0, gateEventId: "gate", readEventId: `${tag}:s:0.127`, receiver: "s", supported: true, applied: true });
  assert.equal(reduced.resultsByAthleteId.get("a")?.usedNs, 899_973_000_000n);
  assert.deepEqual(athlete.tags, ["registered"]);
  assert.equal(athlete.start, undefined);
  assert.equal(athlete.tagGuesses, undefined);
});

test("duplicate and reordered replay, setting toggle and review decisions are idempotent", () => {
  const expected = get(run());
  assert.deepEqual(get(run([...events, ...events].reverse())), expected);
  const machine = new RaceStateMachine(race, [athlete]);
  for (const event of events) machine.applySignalNdjson(stringifyTimeSignal(event));
  assert.deepEqual(machine.getAthlete("a"), expected);
  machine.applySignalBinary(encodeSignalFrame(events));
  assert.deepEqual(machine.getAthlete("a"), expected);
  machine.updateRace(off);
  assert.deepEqual(machine.getAthlete("a")?.tags, ["registered"]);
  machine.updateRace(race);
  assert.deepEqual(machine.getAthlete("a"), expected);
  assert.deepEqual(get(run([...events, decision(false)])).tags, ["registered"]);
  assert.equal(get(run([...events, decision(false)])).tagGuesses, undefined);
  assert.deepEqual(get(run([...events, decision(false), voidEvent("reject")])), expected);
  const confirmed = get(run([...events, decision(true)], [athlete], off));
  assert.deepEqual(confirmed.tags, ["registered", tag]);
  assert.equal(confirmed.tagGuesses, undefined);
  assert.deepEqual(get(run([...events, voidEvent("gate")])).tags, ["registered"]);
  assert.deepEqual(get(run([...events, voidEvent(`${tag}:s:0.127`)])).tags, ["registered"]);
});

test("all competitors participate, including registered-tag readers, and broad timing gaps stay unlinked", () => {
  const neighbor = { ...athlete, id: "b", bib: 2, startplanned: "10:00:01", tags: ["known"] };
  assert.equal(get(run([...events, read("known", 1, "s")], [athlete, neighbor])).tagGuesses, undefined);
  assert.equal(get(run(events, [athlete, { ...neighbor, tags: [tag], startplanned: "10:01:00" }])).tagGuesses, undefined);
  assert.equal(get(run([gate, read(tag, -39, "s"), ...events.slice(2)])).tagGuesses, undefined);
  assert.equal(get(run(events, [athlete], { ...race, startType: "mass" })).tagGuesses, undefined);
  assert.equal(get(run(events, [athlete], { ...race, runs: [{ run: 1, start: "10:00" }, { run: 2, start: "11:00" }] })).tagGuesses, undefined);
  assert.equal(get(run(events, [{ ...athlete, status: "DNS" }])).tagGuesses, undefined);
  const impossible = [gate, events[1], read(tag, 5, "m")];
  assert.equal(get(run(impossible)).tagGuesses?.[0].applied, false);
});

test("matching second tags need a shared fingerprint; conflicting tags remain review-only", () => {
  const together = [...events, read("hex-0xFF", .2, "s"), read("hex-0xFF", 300.1, "m"), read("hex-0xFF", 900.1, "f")];
  assert.deepEqual(get(run(together)).tags, ["registered", tag, "hex-0xFF"]);
  const conflict = [...events, read("other", .3, "s"), read("other", 400, "m")];
  assert.equal(get(run(conflict)).tagGuesses?.length, 2);
  assert.equal(get(run(conflict)).tagGuesses?.some(g => g.applied), false);
  const knownConflict = [...events, read("registered", .9, "s"), read("registered", 400, "m")];
  assert.equal(get(run(knownConflict)).tagGuesses?.[0].applied, false);
});

test("calibration uses confirmed chips and physical gates; chip-start encoding must not change evidence", () => {
  const starters = [athlete], input: TimeSignalEvent[] = [...events];
  for (let i = 1; i <= 3; i++) {
    const sec = i * 30, id = `cal-${i}`, chip = `known-${i}`;
    starters.push({ ...athlete, id, bib: i + 1, tags: [chip], startplanned: `10:0${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}` });
    input.push({ ...gate, id, ns: ns(sec) }, read(chip, sec - 1.1, "s"));
  }
  const target = input.map(e => e.id === events[1].id ? { ...e, ns: ns(-1.073) } : e);
  const stored = get(run(target, starters));
  assert.equal(stored.tagGuesses?.[0].offsetMs, -1100);
  assert.equal(stored.tagGuesses?.[0].diffMs, -1100);
  const binaryStarts = target.map(e => e.op === "pass" && e.device === "s" ? { ...e, op: "start" as const } : e);
  assert.deepEqual(get(run(binaryStarts, starters)), stored);
  assert.equal(get(run([...binaryStarts, decision(true)], starters)).start, ns(.027));
});

async function harness(configuredRace: Race = off) {
  const storage = new InMemoryStorage();
  await storage.saveRace(configuredRace);
  await storage.saveRaceAthlete(race.id, athlete);
  // Use persisted operator-format hardware events to exercise the API without any network source.
  for (const e of events) await storage.saveRaceEvent(race.id, e);
  const config = { authSecret: "tag-guess-test-only", adminEmails: "test@example.com" };
  const cookie = `nanotime_session=${await signPayload({ typ: "session", sub: "test", email: "test@example.com", name: "Test", exp: Date.now() + 60000 }, config.authSecret)}`;
  const app = new Hono().route("/api", createNanotimeApi(storage, undefined, config));
  const request = (suffix: string, body: unknown, method = "POST") => app.request(`http://localhost/api/race/${race.id}${suffix}`, { method, headers: { origin: "http://localhost", cookie, "content-type": "application/json" }, body: JSON.stringify(body) });
  return { storage, request };
}

test("settings/API reviews persist evidence, reject stale decisions, retain receiver policy and survive retries", async () => {
  const { storage, request } = await harness();
  assert.throws(() => parseTimingUpdate({ guessTagsFromStartGate: "true" }, undefined));
  const policy = { receiverPriority: ["f"], replayAutomatic: true as const };
  assert.deepEqual(parseTimingUpdate({ guessTagsFromStartGate: true }, { startGate: policy })?.startGate, policy);
  assert.equal((await request("", { timing: { guessTagsFromStartGate: true } }, "PATCH")).status, 200);
  assert.equal((await storage.listRaceResults(race.id))[0]?.usedNs, 899_973_000_000n);
  assert.equal((await request("", { timing: { guessTagsFromStartGate: false } }, "PATCH")).status, 200);
  assert.equal((await storage.listRaceResults(race.id))[0]?.finishNs, null);
  const body = { id: "review", op: "tag", athleteId: "a", guessTag: tag, add: [tag] };
  const first = await request("/signal", body);
  assert.equal(first.status, 201, await first.clone().text());
  const firstBody = await first.json();
  assert.equal(firstBody.event.guess.tag, tag);
  assert.equal(firstBody.event.guess.diffMs, 100);
  assert.equal((await storage.listRaceResults(race.id))[0]?.usedNs, 899_973_000_000n);
  const again = await request("/signal", body);
  assert.equal(again.status, 200);
  assert.deepEqual((await again.json()).event, firstBody.event);
  assert.equal((await storage.listRaceEvents(race.id)).filter(e => e.id === "review").length, 1);
  assert.equal((await request("/signal", { ...body, id: "stale" })).status, 409);
  const reduced = await reduceRaceStateFromStorage(off, storage);
  assert.deepEqual(get(reduced).tags, ["registered", tag]);
  assert.equal(get(reduced).tagGuesses, undefined);
  const decision = (await storage.listRaceEvents(race.id)).find(e => e.id === "review")!;
  assert.deepEqual(decodeSignalFrame(encodeSignalFrame([decision]))[0], decision);
  const originalConfig = { ...race, timing: undefined };
  const chipStarts = events.map(e => e.op === "pass" && e.device === "s" ? { ...e, op: "start" as const } : e);
  assert.equal(get(run([...chipStarts, decision], [athlete], originalConfig)).start, ns(.027));
  assert.deepEqual((await storage.listRaceAthletes(race.id))[0].tags, ["registered"]);
  await recomputeRaceResults(off, storage);
});

test("missing start times are last without mutating or disrupting the timed ordering", () => {
  const a = { ...athlete, id: "missing", bib: 0, startplanned: "" };
  const b = { ...a, id: "actual", start: ns(1) };
  const rows = [a, athlete, b];
  assert.deepEqual(orderStartlist(rows).map(a => a.id), ["a", "actual", "missing"]);
  assert.equal(rows[0], a);
});

test("operator hydration ignores a stale completed-race manifest and reloads saved rejection", async () => {
  const config = { ...race, signalChunks: [{ seq: 1, name: "stale.nte0", lines: 4 }] };
  const machine = new RaceStateMachine(config, [athlete]);
  const payload = encodeSignalFrame([...events, decision(false)]);
  let fetched = 0;
  const ready = new Promise<void>((resolve) => machine.subscribe(() => { if (machine.hydrated) resolve(); }));
  machine.start({
    preferFreshManifest: true,
    fetchChunkManifest: async () => { fetched++; return { raceId: race.id, status: "completed", chunks: [{ seq: 1, name: "fresh.nte0", lines: 5 }] }; },
    fetchSignalChunk: async (_id, name) => { assert.equal(name, "fresh.nte0"); return payload; },
  });
  try {
    await ready;
    assert.equal(fetched, 1);
    assert.deepEqual(machine.getAthlete("a")?.tags, ["registered"]);
    assert.equal(machine.getAthlete("a")?.tagGuesses, undefined);
  } finally { machine.stop(); }
});

test("operator rejection survives server replay; voiding it restores the original evidence", async () => {
  const { storage, request } = await harness();
  const body = { id: "reject-api", op: "tag", athleteId: "a", guessTag: tag, remove: [tag] };
  assert.equal((await request("/signal", body)).status, 201);
  assert.equal((await request("/signal", body)).status, 200);
  const reduced = await reduceRaceStateFromStorage(race, storage);
  assert.deepEqual(get(reduced).tags, ["registered"]);
  assert.equal(get(reduced).tagGuesses, undefined);
  assert.equal((await request("/signal", { op: "void", target: "reject-api" })).status, 201);
  assert.equal(get(await reduceRaceStateFromStorage(race, storage)).tagGuesses?.[0].tag, tag);
  assert.equal((await storage.listRaceResults(race.id))[0]?.finishNs, null); // automatic linking is still off

});


test("an absent setting applies guesses and explicit opt-out persists through unrelated saves", async () => {
  const { storage, request } = await harness({ ...race, timing: undefined });
  assert.equal((await request("", { timing: { resolution: 1000 } }, "PATCH")).status, 200);
  assert.equal((await storage.getRace(race.id))?.timing?.guessTagsFromStartGate, undefined);
  assert.equal((await storage.listRaceResults(race.id))[0]?.usedNs, 899_973_000_000n);
  assert.equal((await request("", { timing: { guessTagsFromStartGate: false } }, "PATCH")).status, 200);
  assert.equal((await storage.listRaceResults(race.id))[0]?.finishNs, null);
  assert.equal((await request("", { timing: { resolution: 100 } }, "PATCH")).status, 200);
  assert.equal((await storage.getRace(race.id))?.timing?.guessTagsFromStartGate, false);
  assert.equal((await storage.listRaceResults(race.id))[0]?.finishNs, null);
  assert.equal((await request("", { timing: { guessTagsFromStartGate: true } }, "PATCH")).status, 200);
  assert.equal((await storage.listRaceResults(race.id))[0]?.usedNs, 899_973_000_000n);
});

test("default live Emit processing recomputes inferred ownership when chip or gate arrives last", async () => {
  const devices = { s: "100", m: "200", f: "300" };
  const config: Race = { ...race,
    timers: race.timers.map(t => ({ ...t, id: devices[t.id] })),
    groups: race.groups.map(g => ({ ...g, timers: g.timers?.map(t => ({ ...t, ids: t.ids?.map(id => devices[id]) })) })),
  };
  const messages = [
    "!1\tY300\tBP\tF0-1 10:00:00.027\tC248\tM1\tz2026-12-18 10:00:00\t",
    "!2\tY100\tBM\tE10:00:00.127\tN123\tC0\tM2\tz2026-12-18 10:00:00\t",
    "!3\tY200\tBM\tE10:05:00.000\tN123\tC1\tM3\tz2026-12-18 10:05:00\t",
    "!4\tY300\tBM\tE10:15:00.000\tN123\tC248\tM4\tz2026-12-18 10:15:00\t",
  ];
  for (const order of [messages, [...messages.slice(1), messages[0]]]) {
    const storage = new InMemoryStorage();
    await storage.saveRace(config);
    await storage.saveRaceAthlete(config.id, athlete);
    for (const OriginalMessage of order) {
      const outcome = await processIncidentIntoSignals({ race: config, storage, incident: { OriginalMessage } });
      assert.equal(outcome.inserted, true);
    }
    const expected = (await storage.listRaceResults(config.id))[0];
    assert.equal(expected?.usedNs, 899_973_000_000n);
    const replay = await reduceRaceStateFromStorage(config, storage);
    assert.deepEqual(get(replay).tags, ["registered", "123"]);
    assert.equal(replay.resultsByAthleteId.get("a")?.usedNs, expected.usedNs);
    const duplicate = await processIncidentIntoSignals({ race: config, storage, incident: { OriginalMessage: order.at(-1)! } });
    assert.equal(duplicate.inserted, false);
    assert.deepEqual((await storage.listRaceResults(config.id))[0], expected);
    assert.deepEqual((await storage.listRaceAthletes(config.id))[0].tags, ["registered"]);
  }
});


test("tag-to-gate matching includes both 3-second boundaries, but not one nanosecond beyond", () => {
  const start = { ns: gate.ns, eventId: gate.id, receiver: "f" };
  for (const sign of [-1n, 1n]) for (const beyond of [0n, 1n]) {
    const delta = sign * (3_000_000_000n + beyond);
    const guesses = guessTagsFromStartGate({ race, athletes: [athlete],
      events: [gate, { ...events[1], ns: gate.ns + delta }, ...events.slice(2)],
      gateStarts: new Map([[athlete.id, start]]), allStarts: new Map([[athlete.id, start]]), rejected: new Map(),
    });
    assert.equal(guesses.get(athlete.id)?.[0].applied ?? false, beyond === 0n, `delta=${delta}`);
  }
  const wider = [gate, read(tag, 2.027, "s"), ...events.slice(2)];
  assert.equal(get(run(wider)).tagGuesses?.[0].applied, true);
  assert.deepEqual(get(run([...wider, ...wider].reverse())), get(run(wider)));
});

test("a competitor inside the wider 3-second window prevents an otherwise unique guess", () => {
  const neighbor = { ...athlete, id: "b", bib: 2, startplanned: "10:00:05", tags: ["known"] };
  const wider = [gate, read(tag, 2.027, "s"), ...events.slice(2), read("known", 5, "s")];
  assert.equal(get(run(wider)).tagGuesses?.[0].applied, true);
  assert.equal(get(run(wider, [athlete, neighbor])).tagGuesses, undefined);
});

test("the 3-second window is applied after calibration, not to the raw tag delta", () => {
  const starters = [athlete], input: TimeSignalEvent[] = [gate, { ...events[1], ns: gate.ns - 4_100_000_000n }, ...events.slice(2)];
  for (let i = 1; i <= 3; i++) {
    const sec = i * 30, id = `cal-${i}`, chip = `known-${i}`;
    starters.push({ ...athlete, id, bib: i + 1, tags: [chip], startplanned: `10:0${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}` });
    input.push({ ...gate, id, ns: ns(sec) }, read(chip, sec - 1.1, "s"));
  }
  const guess = get(run(input, starters)).tagGuesses?.[0];
  assert.equal(guess?.offsetMs, -1100);
  assert.equal(guess?.diffMs, -4100);
  assert.equal(guess?.applied, true);
  assert.equal(get(run(input.map(e => e.id === events[1].id ? { ...e, ns: e.ns - 1n } : e), starters)).tagGuesses, undefined);
});

test("multiple course laps still have one start; separate repeated starts disable inference", () => {
  const laps = { ...race, groups: race.groups.map(g => ({ ...g, rounds: 3 })) };
  assert.equal(get(run(events, [athlete], laps)).tagGuesses?.[0].applied, true);
  assert.equal(get(run(events, [athlete], { ...laps, runs: [{ run: 1, start: "10:00" }] })).tagGuesses?.[0].applied, true);
  assert.equal(get(run(events, [athlete], { ...laps, runs: [{ run: 1, start: "10:00" }, { run: 2, start: "11:00" }] })).tagGuesses, undefined);
});
