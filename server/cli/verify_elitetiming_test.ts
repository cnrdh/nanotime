import "../helpers/temporal_polyfill.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryStorage } from "../storage/memory.ts";
import type { RaceResultRecord } from "../storage/types.ts";
import { runVerifyEliteTiming } from "./verify_elitetiming.ts";

const raceId = "verify-race";
const athleteId = "8466964";
const ns = (value: string) => Temporal.Instant.from(value).epochNanoseconds;

async function fixture() {
  const storage = new InMemoryStorage();
  await storage.saveRace({
    id: raceId,
    name: "Verification test",
    where: { venue: { name: "Granåsen" } }, orgs: [],
    active: {
      from: Temporal.ZonedDateTime.from("2026-12-18T09:00:00+01:00[Europe/Oslo]"),
      until: Temporal.ZonedDateTime.from("2026-12-19T09:00:00+01:00[Europe/Oslo]"),
      timeZone: "Europe/Oslo",
    },
    timers: [], groups: [], categories: [],
  });
  await storage.saveRaceAthlete(raceId, {
    id: athleteId, bib: 532, gn: "Birk", fn: "Helgeland",
    cat: "Menn junior", group: "5km", gender: "m", tags: ["4348504"],
    startplanned: "15:01:00",
  });
  const startNs = ns("2026-12-18T14:01:00Z");
  const result: RaceResultRecord = {
    raceId, athleteId, bib: 532, startNs, startSource: "planned",
    finishNs: null, usedNs: null, usedDurationIso: null,
    status: "STARTED", passes: [], updatedAt: "2026-12-18T16:00:00Z",
  };
  const start = {
    ID: "level-athlete", AthleteID: "elite-athlete", LevelID: "level",
    Startno: 532, StartTime: "2026-12-18T15:01:00",
    UsedStartTime: null as string | null,
  };
  const finish = {
    ClassID: "class", AthleteID: "elite-athlete", AthleteLevelID: "level-athlete",
    Level: "level", Ipos: 12, Startno: 0,
    RealRuntime: "00:26:01.9740000", RunTimeMS: 1561900,
    PassTime: "2026-12-18T15:27:02",
  };
  const routes: Record<string, unknown> = {
    "/api/livePG/GetRace/3016": {
      Name: "Verification test",
      Class: { class: { ID: "class", Level: { level: { CourseID: "course" } } } },
      Courses: [{ ID: "course", Intermediates: [{ ID: "finish", Ipos: 12, IsFinnish: true }] }],
    },
    "/api/livePG/GetAthletes/3016": [{ ID: "elite-athlete", TaId: athleteId, FirstName: "Birk", LastName: "Helgeland" }],
    "/api/livePG/GetTimes/3016": { level: { "12": [finish] } },
    "/api/livePG/GetAthleteLevels/3016": [start],
  };
  const fetchFn: typeof fetch = async (input) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    assert.ok(url.pathname in routes, url.pathname);
    return new Response(JSON.stringify(routes[url.pathname]));
  };
  const run = async (args = ["--json"]) => {
    await storage.saveRaceResult(result);
    const lines: string[] = [];
    const exitCode = await runVerifyEliteTiming(
      ["--race-id", raceId, "--id", "3016", ...args],
      { storage, fetchFn, apiKey: "test-key", log: (line) => lines.push(line) },
    );
    return { lines, exitCode };
  };
  return { storage, result, start, finish, routes, run };
}

test("Birk: infer ET start from official finish minus raw runtime; missing NT finish stays null", async () => {
  const f = await fixture();
  const before = await f.storage.listRaceEvents(raceId);
  const { lines, exitCode } = await f.run(["--json", "--strict"]);
  assert.equal(exitCode, 1);
  assert.equal(lines.length, 1);
  const row = JSON.parse(lines[0]);
  assert.equal(row.nanotimeStart, "2026-12-18T15:01:00+01:00");
  assert.equal(row.nanotimeStartSource, "planned");
  assert.equal(row.eliteStart, "2026-12-18T15:01:00.026+01:00");
  assert.equal(row.eliteStartSource, "finish-runtime");
  assert.equal(row.eliteStartResolutionMs, 1000);
  assert.equal(row.startDiffMs, -26);
  assert.equal(row.nanotimeFinish, null);
  assert.equal(row.eliteFinish, "2026-12-18T15:27:02+01:00");
  assert.equal(row.eliteFinishSource, "pass_time");
  assert.equal(row.eliteFinishResolutionMs, 1000);
  assert.equal(row.finishDiffMs, null);
  assert.equal(row.nanotimeElapsedMs, null);
  assert.equal(row.eliteElapsedMs, 1561900);
  assert.equal(row.outcome, "mismatched");
  assert.deepEqual(await f.storage.listRaceEvents(raceId), before);
  assert.deepEqual(await f.storage.listRaceResults(raceId), [f.result]);
});

test("BigInt clocks preserve nanoseconds and signed differences before elapsed-time truncation", async () => {
  const f = await fixture();
  f.start.UsedStartTime = "2026-12-18T15:01:00.0610001";
  f.finish.RealRuntime = "00:26:01.9740001";
  const eliteStart = ns("2026-12-18T14:01:00.0610001Z");
  const eliteFinish = ns("2026-12-18T14:27:02.0350002Z");
  f.result.startNs = eliteStart + 1n;
  f.result.startSource = "gate";
  f.result.finishNs = eliteFinish - 1n;
  f.result.usedNs = f.result.finishNs - f.result.startNs;
  f.result.status = "FIN";
  f.result.usedDurationIso = "PT26M1.974000098S";
  // The correct athlete level must be selected even if an earlier one exists.
  f.routes["/api/livePG/GetAthleteLevels/3016"] = {
    wrong: { ...f.start, ID: "wrong", LevelID: "wrong", UsedStartTime: "2026-12-18T10:00:00" },
    correct: f.start,
  };
  const { lines, exitCode } = await f.run(["--json", "--all", "--strict"]);
  assert.equal(exitCode, 0);
  const row = JSON.parse(lines[0]);
  assert.equal(row.nanotimeStart, "2026-12-18T15:01:00.061000101+01:00");
  assert.equal(row.eliteStart, "2026-12-18T15:01:00.0610001+01:00");
  assert.equal(row.eliteStartSource, "used");
  assert.equal(row.eliteStartResolutionMs, 0.0001);
  assert.equal(row.startDiffMs, 0.000001);
  assert.equal(row.nanotimeFinish, "2026-12-18T15:27:02.035000199+01:00");
  assert.equal(row.eliteFinish, "2026-12-18T15:27:02.0350002+01:00");
  assert.equal(row.eliteFinishSource, "used_start+runtime");
  assert.equal(row.eliteFinishResolutionMs, 0.0001);
  assert.equal(row.finishDiffMs, -0.000001);
  assert.equal(row.diffMs, 0);
  assert.equal(row.outcome, "exact");
});

test("explicit offsets and midnight rollover are compared as instants", async () => {
  const f = await fixture();
  f.start.UsedStartTime = "2026-12-18T22:59:59.9Z";
  f.finish.RealRuntime = "00:00:00.2500000";
  f.result.startNs = ns("2026-12-18T23:59:59.8+01:00");
  f.result.finishNs = ns("2026-12-19T00:00:00.2+01:00");
  f.result.usedNs = 400_000_000n;
  const { lines } = await f.run();
  const row = JSON.parse(lines[0]);
  assert.equal(row.eliteStart, "2026-12-18T23:59:59.9+01:00");
  assert.equal(row.eliteFinish, "2026-12-19T00:00:00.15+01:00");
  assert.equal(row.startDiffMs, -100);
  assert.equal(row.finishDiffMs, 50);
});

test("unavailable and invalid ET timestamps remain null without inventing a start", async () => {
  const f = await fixture();
  f.start.UsedStartTime = "0001-01-01T00:00:00";
  f.start.StartTime = "bad-date";
  f.finish.PassTime = "0001-01-01T00:00:00";
  const { lines } = await f.run();
  const row = JSON.parse(lines[0]);
  for (const key of ["eliteStart", "eliteStartSource", "eliteStartResolutionMs", "eliteFinish", "eliteFinishSource", "eliteFinishResolutionMs", "startDiffMs", "finishDiffMs"]) {
    assert.equal(row[key], null, key);
  }
  assert.equal(row.eliteElapsedMs, 1561900);
});

test("a finish derived from a planned start is labelled when PassTime is absent", async () => {
  const f = await fixture();
  f.finish.PassTime = "";
  const { lines } = await f.run();
  const row = JSON.parse(lines[0]);
  assert.equal(row.eliteStart, "2026-12-18T15:01:00+01:00");
  assert.equal(row.eliteStartSource, "planned");
  assert.equal(row.eliteFinish, "2026-12-18T15:27:01.974+01:00");
  assert.equal(row.eliteFinishSource, "planned_start+runtime");
});

test("text output reports both clocks and their sources, including missing finishes", async () => {
  const f = await fixture();
  const { lines } = await f.run([]);
  const text = lines.join("\n");
  assert.match(text, /Clocks: Europe\/Oslo/);
  assert.match(text, /START  NT 2026-12-18T15:01:00\+01:00 \(planned\) \| ET 2026-12-18T15:01:00.026\+01:00 \(finish-runtime; source resolution 1000 ms\) \| Δ -26 ms/);
  assert.match(text, /FINISH NT - \| ET 2026-12-18T15:27:02\+01:00 \(pass_time; source resolution 1000 ms\) \| Δ -/);
});

test("inferred starts preserve sub-millisecond raw runtimes across midnight", async () => {
  const f = await fixture();
  f.finish.PassTime = "2026-12-19T00:00:00.0000001";
  f.finish.RealRuntime = "00:00:00.2500002";
  const { lines } = await f.run();
  const row = JSON.parse(lines[0]);
  assert.equal(row.eliteStart, "2026-12-18T23:59:59.7499999+01:00");
  assert.equal(row.eliteStartSource, "finish-runtime");
  assert.equal(row.eliteStartResolutionMs, 0.0001);
  assert.equal(row.eliteFinish, "2026-12-19T00:00:00.0000001+01:00");
});

test("verification derives current gate and photocell results instead of trusting a stale cached result", async () => {
  const f = await fixture();
  const race = (await f.storage.getRace(raceId))!;
  await f.storage.saveRace({ ...race, timers: [{ id: "876200541", type: "emit", role: "finish", via: "" }] });
  await f.storage.saveRaceGateSignal({ raceId, id: "emit:1", timer: "876200541", prefix: [0, 1], seq: 1n, code: 248, ns: ns("2026-12-18T14:01:00.061Z") });
  await f.storage.saveRaceTagSignal({ raceId, id: "emit:2", timer: "876200541", tag: "4348504", seq: 2n, code: 248, ns: ns("2026-12-18T14:27:01.697Z") });
  await f.storage.saveRaceGateSignal({ raceId, id: "emit:3", timer: "876200541", prefix: [1, 1], seq: 3n, code: 248, ns: ns("2026-12-18T14:27:02.035Z") });
  f.start.UsedStartTime = "2026-12-18T15:01:00.061";
  const cursor = await f.storage.getRaceSignalCursor(raceId);
  const { lines, exitCode } = await f.run(["--json", "--all", "--strict"]);
  const row = JSON.parse(lines[0]);
  assert.equal(exitCode, 0);
  assert.equal(row.nanotimeStart, "2026-12-18T15:01:00.061+01:00");
  assert.equal(row.nanotimeStartSource, "gate");
  assert.equal(row.nanotimeFinish, "2026-12-18T15:27:02.035+01:00");
  assert.equal(row.nanotimeElapsedMs, 1561900);
  assert.equal(row.startDiffMs, 0);
  assert.equal(row.finishDiffMs, 0);
  assert.equal(row.outcome, "exact");
  assert.equal(await f.storage.getRaceSignalCursor(raceId), cursor);
  assert.deepEqual(await f.storage.listRaceResults(raceId), [f.result]);
});


test("DNS sentinel runtime is not a finish and explicit status is compared", async () => {
  const f = await fixture();
  Object.assign(f.start, { Status: 102, RaceStatus: "DNS" });
  Object.assign(f.finish, { RunTime: "1500.00:00:00", RealRuntime: "00:00:00", RunTimeMS: 129600000000 });
  f.result.status = "DNS";
  f.result.startNs = null;
  const { lines } = await f.run(["--json", "--all"]);
  const row = JSON.parse(lines[0]);
  assert.equal(row.eliteElapsedMs, null);
  assert.equal(row.eliteRawElapsedNs, null);
  assert.equal(row.eliteFinish, null);
  assert.equal(row.eliteStatus, "DNS");
  assert.equal(row.outcome, "exact");
  f.result.status = "STARTED";
  assert.equal(JSON.parse((await f.run(["--json", "--all"])).lines[0]).outcome, "mismatched");
});
