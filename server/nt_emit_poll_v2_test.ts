import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileCheckpoints, parseArgs, reliableTransport, runV2, type V2Checkpoints } from "./nt_emit_poll_v2.ts";
import { SqliteStorage } from "./storage/sqlite.ts";
import type { PollCheckpoint } from "./storage/types.ts";
import type { EmitIncident, EmitIncidentApiV1 } from "./ingest/emit/types.ts";
import type { EmitTransport } from "./ingest/emit/poller.ts";
import type { EmitStation, Race } from "./types.ts";

const serial = 876200564;
const station: EmitStation = { id: String(serial), type: "emit", serial, code: 248, role: "finish", name: "Finish", via: "https://api.emit.se/v1" };
const race = (id = "race-a"): Race => ({
  id, name: "Polling test", where: { venue: { name: "Test venue" } }, orgs: [], groups: [], categories: [],
  active: {
    from: Temporal.ZonedDateTime.from("2026-12-18T00:00:00+01:00[Europe/Oslo]"),
    until: Temporal.ZonedDateTime.from("2026-12-18T23:59:59+01:00[Europe/Oslo]"),
    timeZone: "Europe/Oslo",
  },
  timers: [station],
});
const incident = (id: number): EmitIncident => ({
  Id: id, UnitId: serial, MessageType: "TagPassMessage",
  OriginalMessage: `!${id}\tY${serial}\tBM\tE12:05:19.751\tT00:05:19.751\tN112\tC248\tO0\tM${id}\tz2026-12-18 12:05:19\t`,
  IncidentTimeStamp: "12:05:19.751", TransponderNumber: 112, PostCode: 248,
  IncidentNumber: id, ServerTimeStamp: "2026-12-18T12:05:19",
});
const page = (rows: EmitIncident[], next: string) => ({ Incidents: rows, NextRequest: next, NextSet: "" } as EmitIncidentApiV1);
const checkpoints = () => {
  const entries = new Map<string, PollCheckpoint>();
  return { entries, get: (key: string) => entries.get(key), set: (key: string, value: PollCheckpoint) => { entries.set(key, value); } } satisfies V2Checkpoints & { entries: Map<string, PollCheckpoint> };
};
const quiet = () => {};
const noDelay = async () => {};
function paginated(count: number, requested: number[]): EmitTransport {
  return { async fetchPage(url) {
    const u = new URL(url);
    const n = Number(u.searchParams.get("page") ?? 1);
    requested.push(n);
    u.searchParams.set("page", String(n + 1));
    return page(n <= count ? [incident(n)] : [], n <= count ? u.href : url);
  } };
}

test("drains beyond ten pages; full replay and resume are idempotent in SQLite", async () => {
  const storage = new SqliteStorage(":memory:");
  try {
    await storage.saveRace(race());
    const requested: number[] = [];
    const cp = checkpoints();
    const logs: any[] = [];
    const deps = { storage, checkpoints: cp, transport: paginated(13, requested), log: (v: unknown) => logs.push(v), sleepFn: noDelay };
    await runV2({ raceId: "race-a", once: true }, deps);
    assert.equal(requested.length, 14);
    const before = await storage.listRaceTagSignals("race-a");
    assert.equal(before.length, 13);
    await runV2({ raceId: "race-a", once: true, replay: true }, deps);
    assert.deepEqual(await storage.listRaceTagSignals("race-a"), before);
    assert.equal(logs.filter((x) => x.event === "timer_complete").at(-1).newRawRecords, 0);
    assert.equal(logs.filter((x) => x.event === "timer_complete").at(-1).newSignals, 0);
    requested.length = 0;
    await runV2({ raceId: "race-a", once: true, resume: true }, deps);
    assert.deepEqual(requested, [14]);
    assert.equal(logs.at(-1).storedSignals, 13);
    assert.equal(await storage.getPollCheckpoint(serial), null);
  } finally { await storage.close(); }
});

test("same raw incidents are independently derived for another race; legacy cursor ignored", async () => {
  const storage = new SqliteStorage(":memory:");
  try {
    await storage.saveRace(race());
    await storage.saveRace(race("race-b"));
    await storage.savePollCheckpoint({ serial, nextRequest: "https://api.emit.se/v1/incidents/876200564?page=999", updatedAt: new Date().toISOString() });
    const cp = checkpoints();
    const deps = { storage, checkpoints: cp, transport: paginated(12, []), log: quiet, sleepFn: noDelay };
    await runV2({ raceId: "race-a", once: true, resume: true }, deps);
    await runV2({ raceId: "race-b", once: true, resume: true }, deps);
    assert.equal((await storage.listRaceTagSignals("race-a")).length, 12);
    assert.equal((await storage.listRaceTagSignals("race-b")).length, 12);
    assert.equal(cp.entries.size, 2);
    assert.match((await storage.getPollCheckpoint(serial))!.nextRequest, /999$/);
  } finally { await storage.close(); }
});

test("partial page failure keeps cursor behind unprocessed data; restart deduplicates", async () => {
  const storage = new SqliteStorage(":memory:");
  try {
    await storage.saveRace(race());
    const cp = checkpoints();
    const save = storage.saveRaceTagSignal.bind(storage);
    let calls = 0;
    storage.saveRaceTagSignal = async (value) => {
      if (++calls === 2) throw new Error("simulated write failure");
      return save(value);
    };
    const transport: EmitTransport = { fetchPage: async (url) => page([incident(1), incident(2)], url) };
    const deps = { storage, checkpoints: cp, transport, log: quiet, sleepFn: noDelay };
    await assert.rejects(runV2({ raceId: "race-a", once: true }, deps), /simulated write failure/);
    assert.equal(cp.entries.size, 0);
    assert.equal((await storage.listRaceTagSignals("race-a")).length, 1);
    await runV2({ raceId: "race-a", once: true, resume: true }, deps);
    assert.equal((await storage.listRaceTagSignals("race-a")).length, 2);
    await runV2({ raceId: "race-a", once: true }, deps);
    assert.equal((await storage.listRaceTagSignals("race-a")).length, 2);
  } finally { await storage.close(); }
});

test("configuration edits reuse ingestion progress and recompute from local signals", async () => {
  const storage = new SqliteStorage(":memory:");
  try {
    const r = race();
    await storage.saveRace(r);
    const requested: number[] = [];
    const deps = { storage, checkpoints: checkpoints(), transport: paginated(1, requested), log: quiet, sleepFn: noDelay };
    await runV2({ raceId: r.id, once: true }, deps);
    await storage.saveRace({ ...r, name: "Changed race configuration" });
    requested.length = 0;
    await runV2({ raceId: r.id, once: true, resume: true }, deps);
    assert.deepEqual(requested, [2]);
  } finally { await storage.close(); }
});

test("SQLite BigInt entrant times survive polling, replay, and nanosecond configuration changes", async () => {
  const storage = new SqliteStorage(":memory:");
  try {
    await storage.saveRace(race());
    const start = Temporal.ZonedDateTime.from("2026-12-18T12:00:00.000000001+01:00[Europe/Oslo]").epochNanoseconds;
    const finish = start + 319_751_000_001n;
    const starter = {
      id: "athlete", type: "athlete" as const, bib: 1, gn: "Test", fn: "Athlete", gender: "m",
      startplanned: "12:00:00", tags: ["112"], cat: "Open", group: "Open", start, finish,
    };
    await storage.saveRaceAthlete("race-a", starter);
    const stored = (await storage.listRaceAthletes("race-a"))[0];
    assert.equal(typeof stored.start, "bigint");
    assert.equal(stored.start, start);
    assert.equal(stored.finish, finish);
    const requested: number[] = [];
    const cp = checkpoints();
    // Exercise the default NDJSON logger too, not only an injected no-op logger.
    const deps = { storage, checkpoints: cp, transport: paginated(2, requested), sleepFn: noDelay };
    await runV2({ raceId: "race-a", once: true }, deps);
    const signals = await storage.listRaceTagSignals("race-a");
    assert.equal(signals.length, 2);
    assert.equal(typeof signals[0].ns, "bigint");
    const originalKey = [...cp.entries.keys()][0];
    requested.length = 0;
    await runV2({ raceId: "race-a", once: true, resume: true }, deps);
    assert.deepEqual(requested, [3]);
    assert.equal(cp.entries.size, 1);
    await runV2({ raceId: "race-a", once: true, replay: true }, deps);
    assert.deepEqual(await storage.listRaceTagSignals("race-a"), signals);
    // A 1ns edit must retain full precision without refetching raw history.
    await storage.saveRaceAthlete("race-a", { ...starter, start: start + 1n });
    requested.length = 0;
    await runV2({ raceId: "race-a", once: true, resume: true }, deps);
    assert.deepEqual(requested, [3]);
    assert.equal(cp.entries.size, 1);
    assert.equal([...cp.entries.keys()][0], originalKey);
    const after = (await storage.listRaceAthletes("race-a"))[0];
    assert.equal(after.start, start + 1n);
    assert.equal(after.finish, finish);
    assert.deepEqual(await storage.listRaceTagSignals("race-a"), signals);
  } finally { await storage.close(); }
});

test("duplicate gate and tag records preserve signal identities and athlete results", async () => {
  const storage = new SqliteStorage(":memory:");
  try {
    await storage.saveRace(race());
    await storage.saveRaceAthlete("race-a", {
      id: "athlete", type: "athlete", bib: 1, gn: "Test", fn: "Athlete", gender: "m",
      startplanned: "12:00:00", tags: ["112"], cat: "Open", group: "Open",
    });
    const gate: EmitIncident = {
      ...incident(99), MessageType: "PortMessage",
      OriginalMessage: `!99\tY${serial}\tBP\tF1-1 12:05:20.000\tC248\tM99\tW12:05:20.000\tz2026-12-18 12:05:20\t`,
    };
    const deps = { storage, checkpoints: checkpoints(), transport: {
      fetchPage: async (url: string) => page([incident(1), incident(1), gate, gate], url),
    }, log: quiet, sleepFn: noDelay };
    await runV2({ raceId: "race-a", once: true }, deps);
    const tags = await storage.listRaceTagSignals("race-a");
    const gates = await storage.listRaceGateSignals("race-a");
    const results = await storage.listRaceResults("race-a");
    assert.equal(tags.length, 1);
    assert.equal(gates.length, 1);
    assert.equal(results.length, 1);
    await runV2({ raceId: "race-a", once: true, replay: true }, deps);
    assert.deepEqual(await storage.listRaceTagSignals("race-a"), tags);
    assert.deepEqual(await storage.listRaceGateSignals("race-a"), gates);
    const withoutTimestamp = (rows: typeof results) => rows.map(({ updatedAt, ...result }) => result);
    assert.deepEqual(withoutTimestamp(await storage.listRaceResults("race-a")), withoutTimestamp(results));
  } finally { await storage.close(); }
});

test("checkpoint write failure is fatal and the next run safely replays inserted signals", async () => {
  const storage = new SqliteStorage(":memory:");
  try {
    await storage.saveRace(race());
    const cp = checkpoints();
    const deps = { storage, checkpoints: cp, transport: paginated(2, []), log: quiet, sleepFn: noDelay };
    await assert.rejects(runV2({ raceId: "race-a", once: true }, {
      ...deps, checkpoints: { get: cp.get, set: () => { throw new Error("disk full"); } },
    }), /disk full/);
    assert.equal(cp.entries.size, 0);
    await runV2({ raceId: "race-a", once: true, resume: true }, deps);
    assert.equal((await storage.listRaceTagSignals("race-a")).length, 2);
  } finally { await storage.close(); }
});

test("live polling uses current cursor and refreshes race configuration between sweeps", async () => {
  const storage = new SqliteStorage(":memory:");
  try {
    await storage.saveRace(race());
    const controller = new AbortController();
    const requested: number[] = [];
    let sweeps = 0;
    await runV2({ raceId: "race-a" }, {
      storage, checkpoints: checkpoints(), signal: controller.signal,
      transport: paginated(1, requested), log: quiet,
      sleepFn: async () => {
        if (++sweeps === 1) await storage.saveRace({ ...race(), name: "Updated live" });
        if (sweeps === 3) controller.abort();
      },
    });
    assert.deepEqual(requested, [1, 2, 2, 2]);
    assert.equal((await storage.listRaceTagSignals("race-a")).length, 1);
  } finally { await storage.close(); }
});

test("retries transient requests, rejects malformed pages and persistent failures", async () => {
  let calls = 0;
  const transport = reliableTransport({ fetchPage: async (url) => {
    if (++calls < 3) throw new Error("network unavailable");
    return page([], url);
  } }, quiet, noDelay);
  await transport.fetchPage("https://api.emit.se/v1/incidents/1");
  assert.equal(calls, 3);
  calls = 0;
  const malformed = reliableTransport({ fetchPage: async () => { calls++; return {} as EmitIncidentApiV1; } }, quiet, noDelay);
  await assert.rejects(malformed.fetchPage("https://api.emit.se/v1/incidents/1"), /Invalid Emit page/);
  assert.equal(calls, 3);
});

test("file checkpoints survive restart without overwriting other race keys", () => {
  const dir = mkdtempSync(join(tmpdir(), "emit-v2-"));
  try {
    const path = join(dir, "checkpoints.json");
    new FileCheckpoints(path).set("race-a", { serial, nextRequest: "https://api.emit.se/a", updatedAt: "now" });
    new FileCheckpoints(path).set("race-b", { serial, nextRequest: "https://api.emit.se/b", updatedAt: "now" });
    const read = new FileCheckpoints(path);
    assert.equal(read.get("race-a")?.nextRequest, "https://api.emit.se/a");
    assert.equal(read.get("race-b")?.nextRequest, "https://api.emit.se/b");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("CLI requires a race and validates options", () => {
  assert.throws(() => parseArgs([]), /race-id/);
  assert.throws(() => parseArgs(["--race-id", "x", "--serials=oops"]), /Invalid/);
  assert.throws(() => parseArgs(["--race-id", "x", "--from=2026-02-30"]));
  assert.equal(parseArgs(["--race-id=x", "--once"]).options.once, true);
});
