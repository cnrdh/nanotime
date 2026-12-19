import "../helpers/temporal_polyfill.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { RaceStateMachine } from "../../app/timing/race_machine.ts";
import { SqliteStorage } from "../storage/sqlite.ts";
import { parseRacingChipsArgs, runRacingChipsCli } from "../cli/racing_chips.ts";
import { recomputeRaceResults } from "./engine.ts";
import { reduceRaceState } from "./reduce_race.ts";
import { findRacingChips, groupRacingChips, placeholderFor, placeholderStart, projectRacingChips } from "./racing_chips.ts";
import type { TimeSignalEvent } from "./signal_event.ts";
import type { Race, Starter } from "../types.ts";

const S = 1_000_000_000n;
const base = Temporal.Instant.from("2026-02-08T12:00:00+01:00").epochNanoseconds;
const race: Race = {
  id: "unknown-test", name: "Unknown racers", where: { venue: { name: "Test" } }, orgs: [], categories: [],
  active: { from: "2026-02-08T11:00:00+01:00[Europe/Oslo]", until: "2026-02-08T14:00:00+01:00[Europe/Oslo]", timeZone: "Europe/Oslo" },
  timers: [{ id: "S", role: "start", type: "emit", via: "" }, { id: "P1", role: "pass", type: "emit", via: "" },
    { id: "P2", role: "pass", type: "emit", via: "" }, { id: "F", role: "finish", type: "emit", via: "" }],
  groups: [{ name: "3km", timers: [{ name: "1km", role: "pass", ids: ["P1"] },
    { name: "2km", role: "pass", ids: ["P2"] }, { name: "Mål", role: "finish", ids: ["F"] }] }],
};
function fixture() {
  const athletes: Starter[] = [], events: TimeSignalEvent[] = [];
  const add = (tag: string, seconds: number, known = false, delta = 0n, elapsed = 300n * S) => {
    const start = base + BigInt(seconds) * S;
    if (known) athletes.push({ id: `a${tag}`, bib: Number(tag), gn: `Known ${tag}`, fn: "Racer", gender: "M", cat: "M16", group: "3km", tags: [tag], startplanned: Temporal.Instant.fromEpochNanoseconds(start).toString() });
    events.push({ v: 0, id: `g${tag}`, op: "start", src: "gate", device: "F", ns: start });
    for (const [device, time] of [["S", start + 100_000_000n], ["P1", start + 100n * S], ["P2", start + 200n * S], ["F", start + elapsed]] as const) {
      events.push({ v: 0, id: `${tag}-${device}`, op: "pass", src: "emit", device, tag, ns: time + delta });
    }
  };
  add("1", 0, true); add("2", 40, true); add("3", 60, true);
  add("900", 20);
  return { athletes, events, add };
}
const reduce = (f: ReturnType<typeof fixture>, r = race) => reduceRaceState({ race: r, initialStarters: f.athletes, events: f.events, includeLiveEvents: false });
const inspect = (f: ReturnType<typeof fixture>, options = {}, r = race) => findRacingChips(r, reduce(f, r), options);

test("complete plausible course and mixed-role start pulse produce one ready candidate", () => {
  const f = fixture(), state = reduce(f), report = findRacingChips(race, state);
  assert.equal(report.candidates.length, 1);
  const row = report.candidates[0];
  assert.equal(row.status, "ready");
  assert.equal(row.selected?.start, "2026-02-08T12:00:20.000+01:00");
  assert.equal(row.selected?.elapsed, "00:05:00.000");
  assert.equal(row.selected?.startSource, "gate+chip");
  assert.equal(row.selected?.startReceiver, "F", "electrical start pulse can arrive at the finish receiver");
  const projected = projectRacingChips(race, state, [row]);
  assert.equal(row.rank, 1, "equal displayed times share competition rank");
  assert.equal(projected.athletes.length, 4);
  assert.equal(projected.resultsByAthleteId.get(row.athleteId)?.usedNs, 300n * S);
  assert.doesNotThrow(() => JSON.stringify(report));
});

test("full-course twin chips become one bearer, one placeholder and one rank", () => {
  const f = fixture(); f.add("901", 20, false, 20_000_000n);
  const state = reduce(f), report = findRacingChips(race, state), row = report.candidates[0];
  assert.equal(report.candidates.length, 1);
  assert.deepEqual(row.tags, ["900", "901"]);
  assert.equal(row.status, "ready");
  assert.equal(row.fingerprint[0].maxCheckpointDiffMs, 20);
  assert.deepEqual(placeholderFor(race, row).tags, ["900", "901"]);
  assert.equal(projectRacingChips(race, state, report.candidates).athletes.length, 4);
  assert.equal(row.rank, 1);
  assert.deepEqual(findRacingChips(race, reduce({ ...f, events: [...f.events].reverse() })).candidates, findRacingChips(race, state).candidates);
});

test("fingerprint comparison checks every checkpoint, nanosecond boundaries and non-transitive matches", () => {
  for (const delta of [50_000_000n, 50_000_001n]) {
    const f = fixture(); f.add("901", 20, false, delta);
    assert.equal(inspect(f).candidates.length, delta === 50_000_000n ? 1 : 2);
  }
  const f = fixture(); f.add("901", 20, false, 40_000_000n); f.add("902", 20, false, 80_000_000n);
  const rows = inspect(f).candidates;
  assert.equal(rows.length, 3);
  assert.ok(rows.every(r => r.status === "review" && r.reasons.some(s => s.includes("do not all agree"))));
  const g = fixture(); g.add("901", 20, false, 20_000_000n);
  g.events.find(e => e.id === "901-P2")!.ns += S;
  assert.equal(inspect(g).candidates.length, 2, "same start/finish alone does not prove same bearer");
});

test("known starts include flagged athletes, actual starts and other classes at the inclusive ±3s boundary", () => {
  for (const delta of [-3n * S, 3n * S, 3n * S + 1n]) {
    const f = fixture();
    f.athletes.push({ ...f.athletes[0], id: "collision", bib: 99, cat: "Other class", status: "DNS", tags: ["99"],
      startplanned: "12:30:00", start: base + 20n * S + delta });
    const row = inspect(f, { className: "M16" }).candidates[0];
    assert.equal(row.status, delta <= 3n * S ? "excluded" : "ready");
    if (row.status === "excluded") assert.ok(row.hypotheses.some(h => h.collisions.some(c => c.bib === 99)));
  }
});

test("missing or voided splits, wrong course order and impossible segment speed are excluded", () => {
  for (const kind of ["missing", "void", "order", "speed"] as const) {
    const f = fixture(), p = f.events.find(e => e.id === "900-P2")!;
    if (kind === "missing") f.events.splice(f.events.indexOf(p), 1);
    if (kind === "void") f.events.push({ v: 0, id: "void", op: "void", src: "operator", ns: base + 1000n * S, target: p.id });
    if (kind === "order") p.ns = base + 110n * S;
    if (kind === "speed") p.ns = base + 130n * S;
    assert.equal(inspect(f).candidates[0].status, "excluded", kind);
  }
});

test("assigned chips are excluded even when assigned through operator events or legacy tag fields", () => {
  for (const kind of ["tag1", "event"] as const) {
    const f = fixture();
    if (kind === "tag1") f.athletes[0].tag1 = "900";
    else f.events.push({ v: 0, id: "link", op: "tag", src: "operator", ns: base, athleteId: f.athletes[0].id, add: ["900"] });
    assert.equal(inspect(f).candidates.length, 0);
  }
});

test("without start-chip evidence, even a plausible anonymous gate needs confirmed start", () => {
  const f = fixture(); f.events = f.events.filter(e => e.id !== "900-S");
  assert.equal(inspect(f).candidates[0].status, "review");
  const row = inspect(f, { start: { tag: "900", value: "12:00:20" } }).candidates[0];
  assert.equal(row.status, "ready");
  assert.equal(row.selected?.startSource, "operator");
  const bad = inspect(f, { start: { tag: "900", value: "12:30:00" } }).candidates[0];
  assert.equal(bad.status, "excluded");
});

test("class ambiguity requires selection; sparse reference classes remain review-only", () => {
  const f = fixture();
  for (let i = 0; i < 3; i++) {
    f.add(String(i + 11), [0, 40, 60][i], true);
    f.athletes.at(-1)!.cat = "M17";
  }
  assert.equal(inspect(f).candidates[0].status, "review");
  assert.equal(inspect(f, { className: "M16" }).candidates[0].status, "ready");
  const sparse = fixture(); sparse.athletes.pop();
  assert.equal(inspect(sparse).candidates.find(r => r.tag === "900")?.status, "review");
});

test("grouped chips cannot hide a known-start exclusion and similarity chains stay review-only", () => {
  const f = fixture(); f.add("901", 20, false, 20_000_000n);
  const rows = findRacingChips(race, reduce(f), { fingerprintMs: 0 }).candidates;
  rows[1].status = "excluded";
  assert.equal(groupRacingChips(rows)[0].status, "excluded");
});

test("race replay blocks admission if an unknown chip would steal a known racer's photocell", () => {
  const f = fixture();
  // Different starts, same finish: unassigned chip is earlier and would take the only pulse.
  f.events.find(e => e.id === "900-F")!.ns = base + 299n * S;
  f.events.push({ v: 0, id: "cell", op: "pass", src: "photocell", station: "finish", device: "F", ns: base + 300n * S + 100_000_000n });
  const state = reduce(f), rows = findRacingChips(race, state).candidates;
  assert.equal(rows[0].status, "ready");
  projectRacingChips(race, state, rows);
  assert.equal(rows[0].status, "review");
  assert.match(rows[0].reasons.join(), /existing timing/);
});

test("mass, ideal and multi-run races are rejected", () => {
  const f = fixture();
  for (const patch of [{ startType: "mass" as const }, { competition: "ideal" as const }, { runs: [{ run: 1, start: "12:00:00" }, { run: 2, start: "13:00:00" }] }]) {
    assert.throws(() => findRacingChips({ ...race, ...patch }, reduce(f)), /individual-start/);
  }
});

test("CLI preview is read-only, grouped admission is idempotent and selective filtering preserves grouping", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nt-unknown-")), path = join(dir, "test.db");
  const storage = new SqliteStorage(path);
  try {
    const f = fixture(); f.add("901", 20, false, 20_000_000n);
    await storage.saveRace(race); await storage.saveRaceAthletes(race.id, f.athletes);
    for (const e of f.events) await storage.saveRaceEvent(race.id, e);
    await recomputeRaceResults(race, storage);
    const before = await storage.listRaceResults(race.id);
    const config = parseRacingChipsArgs([race.id, "--sqlite", path, "--tag", "901", "--json"]);
    const lines: string[] = [], io = { log: (s: string) => lines.push(s), error: () => {} };
    assert.equal(await runRacingChipsCli(config, io), 0);
    assert.deepEqual(JSON.parse(lines[0]).tags, ["900", "901"]);
    assert.equal((await storage.listRaceAthletes(race.id)).length, 3);
    assert.deepEqual(await storage.listRaceResults(race.id), before);
    lines.length = 0;
    assert.equal(await runRacingChipsCli({ ...config, apply: true }, io), 0);
    assert.equal(JSON.parse(lines[0]).applied, true);
    const admitted = (await storage.listRaceAthletes(race.id)).find(a => a.unknownBib)!;
    assert.deepEqual(admitted.tags, ["900", "901"]);
    assert.equal(admitted.unknownBib?.source, "nt tag racing-chips");
    // Records admitted by the old name must remain idempotent too.
    await storage.saveRaceAthlete(race.id, { ...admitted, unknownBib: { ...admitted.unknownBib!, source: "nt tag unknown-bibs" } });
    const results = await storage.listRaceResults(race.id), events = await storage.listRaceEvents(race.id);
    lines.length = 0;
    assert.equal(await runRacingChipsCli({ ...config, apply: true }, io), 0);
    assert.equal(JSON.parse(lines[0]).admission, "existing");
    assert.equal(JSON.parse(lines[0]).applied, undefined);
    assert.deepEqual(await storage.listRaceEvents(race.id), events);
    assert.deepEqual(await storage.listRaceResults(race.id), results);
    assert.equal((await storage.listRaceAthletes(race.id)).length, 4);
  } finally { await storage.close(); await rm(dir, { recursive: true, force: true }); }
});

test("SQLite admission rolls back all inserts when writing results fails", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nt-unknown-rollback-")), path = join(dir, "test.db");
  const db = new DatabaseSync(path, { readBigInts: true }), storage = new SqliteStorage(db);
  try {
    const f = fixture(); await storage.saveRace(race); await storage.saveRaceAthletes(race.id, f.athletes);
    for (const e of f.events) await storage.saveRaceEvent(race.id, e);
    db.exec("CREATE TRIGGER fail_result BEFORE INSERT ON race_results BEGIN SELECT RAISE(ABORT, 'test failure'); END");
    const config = parseRacingChipsArgs([race.id, "--sqlite", path, "--apply", "--tag", "900"]);
    await assert.rejects(runRacingChipsCli(config, { log: () => {}, error: () => {} }), /test failure/);
    assert.equal((await storage.listRaceAthletes(race.id)).length, 3);
    assert.equal((await storage.listRaceEvents(race.id)).some(e => e.id.startsWith("unknown-bib-start:")), false);
  } finally { await storage.close(); db.close(); await rm(dir, { recursive: true, force: true }); }
});

test("CLI validates local mode and requires a single chip for explicit start", () => {
  assert.throws(() => parseRacingChipsArgs([race.id, "--env", "production"]), /local/);
  assert.throws(() => parseRacingChipsArgs([race.id, "--start", "12:00:20"]), /exactly one/);
  assert.throws(() => parseRacingChipsArgs([race.id, "--tag", "0"]), /Invalid chip/);
  assert.equal(parseRacingChipsArgs([race.id, "--tag=900", "--start=12:00:20"]).start?.tag, "900");
});


test("a second chip matching a known racer's complete trace cannot create a duplicate rank", () => {
  const f = fixture();
  for (const e of f.events) if (e.id.startsWith("900-") && e.id !== "900-S") e.ns -= 20n * S;
  const row = inspect(f).candidates[0];
  assert.equal(row.status, "excluded");
  assert.ok(row.knownBearerMatches.some(m => m.bib === 1 && m.maxCheckpointDiffMs === 0));
});

test("a missing second lap cannot borrow a finish to complete the course", () => {
  const f = fixture();
  const lapRace: Race = { ...race, groups: [{ name: "3km", timers: [
    { name: "Lap 1", role: "pass", ids: ["P1"] },
    { name: "Lap 2", role: "pass", ids: ["P1"] },
    { name: "Mål", role: "finish", ids: ["F"] },
  ] }] };
  for (const e of f.events) if (e.op === "pass" && e.device === "P2") e.device = "P1";
  f.events = f.events.filter(e => e.id !== "900-P2");
  assert.equal(inspect(f, {}, lapRace).candidates[0].status, "excluded");
});


test("course fingerprints group chips independently of provisional class but block conflicting admission", () => {
  const f = fixture(); f.add("901", 20, false, 20_000_000n);
  const rows = findRacingChips(race, reduce(f), { fingerprintMs: 0 }).candidates;
  rows[1].selected = { ...rows[1].selected!, group: "another course" };
  const grouped = groupRacingChips(rows);
  assert.equal(grouped.length, 1);
  assert.equal(grouped[0].status, "review");
  assert.deepEqual(grouped[0].tags, ["900", "901"]);
});


test("a grouped EmiTag starter appears once in the browser result model and class/gender filters", () => {
  const f = fixture(); f.add("901", 20, false, 20_000_000n);
  const row = inspect(f).candidates[0];
  const unknown = placeholderFor(race, row);
  assert.equal(unknown.gender, "M", "inherit the admitted competition class, without hiding under gender filters");
  assert.equal(unknown.bib, undefined, "do not invent a real bib number");
  const machine = new RaceStateMachine(race, [...f.athletes, unknown]);
  machine.applySignalEvents([...f.events, placeholderStart(row)]);
  assert.equal(machine.getResults().size, 4);
  assert.equal(machine.getAthleteResult(unknown.id)?.used, "PT5M");
  assert.deepEqual(machine.getAthlete(unknown.id)?.tags, ["900", "901"]);
  assert.equal(machine.getAthletes().filter(a => a.gender === "M" && a.cat === "M16").length, 4);
});


test("course detection does not require any registered bearer, start pulse, class or scheduled start", () => {
  const f = fixture(); f.athletes = [];
  f.events = f.events.filter(e => e.op === "pass" && e.tag === "900" && e.device !== "S");
  const row = inspect(f).candidates[0];
  assert.equal(row.racing.detected, true);
  assert.equal(row.racing.readCount, 3);
  assert.equal(row.racing.courses[0].intermediateCount, 2);
  assert.equal(row.racing.courses[0].pace, "unverified");
  assert.equal(row.racing.courses[0].observedDuration, "00:03:20.000");
  assert.equal(row.selected, null);
  assert.equal(row.bearer.status, "unmatched");
  assert.equal(row.status, "excluded", "new-result admission remains blocked");
});

test("a plausible full-course trace outside all registered start blocks is still discovered", () => {
  const f = fixture();
  for (const e of f.events) if (e.id === "g900" || e.id.startsWith("900-")) e.ns += 3600n * S;
  const row = inspect(f).candidates[0];
  assert.equal(row.racing.detected, true);
  assert.equal(row.racing.courses[0].pace, "supported");
  assert.deepEqual(row.racing.courses[0].plausibleClasses, ["M16"]);
  assert.equal(row.bearer.status, "unmatched");
  assert.equal(row.selected, null);
});

test("start collisions affect bearer evidence and admission, never racing-chip discovery", () => {
  const f = fixture();
  f.athletes.push({ ...f.athletes[0], id: "a422", bib: 422, tags: [], startplanned: "12:00:20" });
  const state = reduce(f);
  assert.equal(state.athletesById.get("a422")?.tagGuesses?.[0].applied, true);
  const row = findRacingChips(race, state).candidates[0];
  assert.equal(row.status, "excluded");
  assert.equal(row.racing.detected, true);
  assert.equal(row.bearer.status, "possible");
  assert.ok(row.bearer.matches.some(m => m.bib === 422 && !m.supported));
});

test("chips with identical course traces group without inventing a common start or bearer", () => {
  const f = fixture(); f.add("901", 20, false, 20_000_000n); f.athletes = [];
  f.events = f.events.filter(e => e.op === "pass" && ["900", "901"].includes(e.tag!) && e.device !== "S");
  const report = inspect(f), row = report.candidates[0];
  assert.equal(report.candidates.length, 1);
  assert.deepEqual(row.tags, ["900", "901"]);
  assert.equal(row.racing.detected, true);
  assert.equal(row.racing.readCount, 6);
  assert.equal(row.bearer.status, "unmatched");
  assert.equal(row.fingerprint[0].startDiffMs, null);
  assert.equal(row.selected, null);
});





test("compact and verbose CLI output discover unidentified racing chips without network access", async (t) => {
  const network = t.mock.method(globalThis, "fetch", async () => { throw Error("Network access is forbidden"); });
  const dir = await mkdtemp(join(tmpdir(), "nt-discovery-")), path = join(dir, "test.db");
  const storage = new SqliteStorage(path);
  try {
    const f = fixture(); f.athletes = [];
    await storage.saveRace(race);
    for (const e of f.events.filter(e => e.op === "pass" && e.tag === "900" && e.device !== "S")) await storage.saveRaceEvent(race.id, e);
    const config = parseRacingChipsArgs([race.id, "--sqlite", path, "--json"]);
    const lines: string[] = [], summary: string[] = [];
    await runRacingChipsCli(config, { log: s => lines.push(s), error: s => summary.push(s) });
    assert.equal(lines.length, 1, "not hidden behind --all");
    const row = JSON.parse(lines[0]);
    assert.deepEqual(row, {
      tags: ["900"], reads: 3, racing: true, splits: 2, course: "3km",
      finish: "2026-02-08T12:05:20.000+01:00", bearer: "unmatched", admission: "excluded",
    });
    assert.match(summary[0], /1 unknown/);
    assert.match(summary[0], /0 ready/);
    assert.equal((await storage.listRaceAthletes(race.id)).length, 0);
    lines.length = 0;
    await runRacingChipsCli({ ...config, json: false }, { log: s => lines.push(s), error: () => {} });
    assert.match(lines.join("\n"), /900.*3.*2 \+ finish.*Unknown/);
    assert.doesNotMatch(lines.join("\n"), /Observed:|Provisional timing:/);
    lines.length = 0;
    await runRacingChipsCli({ ...config, verbose: true }, { log: s => lines.push(s), error: () => {} });
    const detailed = JSON.parse(lines[0]);
    assert.equal(detailed.racing.detected, true);
    assert.equal(detailed.racing.courses[0].observedDuration, "00:03:20.000");
    assert.equal(detailed.racing.courses[0].passes.length, 3);
    assert.equal(detailed.bearer.status, "unmatched");
    assert.equal(detailed.selected, null);
    assert.equal(detailed.admission.status, "excluded");
    lines.length = 0;
    await runRacingChipsCli({ ...config, json: false, verbose: true }, { log: s => lines.push(s), error: () => {} });
    assert.match(lines.join("\n"), /00:03:20.000 from first split/);
    assert.equal(network.mock.callCount(), 0);
  } finally { await storage.close(); await rm(dir, { recursive: true, force: true }); }
});

test("CLI rejects removed ET options", () => {
  for (const args of [["--id", "3016"], ["--elite-snapshot", "et.json"]]) {
    assert.throws(() => parseRacingChipsArgs([race.id, ...args]), /Unexpected argument/);
  }
});

test("compact --all output distinguishes incomplete traces from racing chips", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nt-racing-incomplete-")), path = join(dir, "test.db");
  const storage = new SqliteStorage(path);
  try {
    await storage.saveRace(race);
    await storage.saveRaceEvent(race.id, { v: 0, op: "pass", id: "single-pass", ns: base + S, src: "emit", device: "P1", tag: "900" });
    const config = parseRacingChipsArgs([race.id, "--sqlite", path, "--json"]);
    const lines: string[] = [], io = { log: (s: string) => lines.push(s), error: () => {} };
    await runRacingChipsCli(config, io);
    assert.equal(lines.length, 0);
    await runRacingChipsCli({ ...config, all: true }, io);
    assert.deepEqual(JSON.parse(lines[0]), {
      tags: ["900"], reads: 1, racing: false, splits: null, course: null,
      finish: null, bearer: "unmatched", admission: "excluded",
    });
  } finally { await storage.close(); await rm(dir, { recursive: true, force: true }); }
});
