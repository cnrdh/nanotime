import "../helpers/temporal_polyfill.ts";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  applyPruneSqlite,
  buildPruneSqlStatements,
  computeRaceDateWindow,
  scanOutOfRange,
} from "./prune.ts";
import type { Race } from "../types.ts";

const makeTestDb = (): DatabaseSync => {
  const db = new DatabaseSync(":memory:");
  const m1 = readFileSync(
    resolve(import.meta.dirname, "../../migrations/2026-12-12_init.sql"),
    "utf8",
  );
  const m2 = readFileSync(
    resolve(
      import.meta.dirname,
      "../../migrations/2026-12-13_signal_chunks.sql",
    ),
    "utf8",
  );
  db.exec(m1);
  db.exec(m2);
  return db;
};

const makeRace = (
  id: string,
  name: string,
  from: string,
  until: string,
  serials: number[],
): Race => ({
  id,
  name,
  active: {
    from: from as unknown as Temporal.ZonedDateTime,
    until: until as unknown as Temporal.ZonedDateTime,
    timeZone: "Europe/Oslo",
  },
  timers: serials.map((serial) => ({
    id: `emit:${serial}`,
    serial,
    role: "finish",
  })) as Race["timers"],
  classes: [],
  courses: [],
  orgs: [],
  starts: [],
  updated: new Date().toISOString(),
} as unknown as Race);

const zdtNs = (iso: string): string =>
  Temporal.ZonedDateTime.from(iso).epochNanoseconds.toString();

describe("source pruning", () => {
  it("computes local calendar day window and respects padDays", () => {
    const race = makeRace(
      "r1",
      "Adventsrennet 2026",
      "2026-12-12T11:00:00+01:00[Europe/Oslo]",
      "2026-12-12T23:59:00+01:00[Europe/Oslo]",
      [876200564],
    );

    const w0 = computeRaceDateWindow(race, 0);
    assert.equal(w0.fromDate, "2026-12-12");
    assert.equal(w0.untilDate, "2026-12-12");
    assert.equal(
      w0.fromNs,
      Temporal.ZonedDateTime.from("2026-12-12T00:00:00+01:00[Europe/Oslo]")
        .epochNanoseconds,
    );
    assert.equal(
      w0.untilNs,
      Temporal.ZonedDateTime.from("2026-12-13T00:00:00+01:00[Europe/Oslo]")
        .epochNanoseconds - 1n,
    );
    assert.deepEqual([...w0.allowedDates], ["2026-12-12"]);

    const w1 = computeRaceDateWindow(race, 1);
    assert.equal(w1.fromDate, "2026-12-11");
    assert.equal(w1.untilDate, "2026-12-13");
    assert.deepEqual(
      [...w1.allowedDates].sort(),
      ["2026-12-11", "2026-12-12", "2026-12-13"],
    );
  });

  it("finds and deletes out-of-range signals & raw incidents while preserving in-range and shared-timer races", () => {
    const db = makeTestDb();
    try {
      const r1 = makeRace(
        "race_2026",
        "Adventsrennet 2026",
        "2026-12-12T11:00:00+01:00[Europe/Oslo]",
        "2026-12-12T23:59:00+01:00[Europe/Oslo]",
        [876200564, 876300011],
      );
      const r2 = makeRace(
        "race_2025",
        "Adventsrennet 2025",
        "2025-12-13T11:00:00+01:00[Europe/Oslo]",
        "2025-12-13T23:59:00+01:00[Europe/Oslo]",
        [876200564],
      );

      db.prepare("INSERT INTO races (id, data) VALUES (?, ?)").run(
        r1.id,
        JSON.stringify(r1),
      );
      db.prepare("INSERT INTO races (id, data) VALUES (?, ?)").run(
        r2.id,
        JSON.stringify(r2),
      );

      // In-range race-day signals (including pre-start 09:45 on 2026-12-12)
      const insTag = db.prepare(
        "INSERT INTO race_tag_signals (race_id, tag, timer, seq, ns, id, code) VALUES (?, ?, ?, ?, ?, ?, ?)",
      );
      insTag.run(
        r1.id,
        "4383071",
        "876200564",
        "1",
        zdtNs("2026-12-12T09:45:00+01:00[Europe/Oslo]"),
        "t1",
        248,
      );
      insTag.run(
        r1.id,
        "4383071",
        "876200564",
        "2",
        zdtNs("2026-12-12T11:25:42+01:00[Europe/Oslo]"),
        "t2",
        248,
      );
      // Out-of-range historical tag signals (before & after)
      insTag.run(
        r1.id,
        "4383071",
        "876200564",
        "3",
        zdtNs("2024-01-16T09:04:41+01:00[Europe/Oslo]"),
        "t3",
        248,
      );
      insTag.run(
        r1.id,
        "4383071",
        "876200564",
        "4",
        zdtNs("2026-12-13T00:00:01+01:00[Europe/Oslo]"),
        "t4",
        248,
      );

      // Gate signals: 1 in-range, 1 out-of-range
      const insGate = db.prepare(
        "INSERT INTO race_gate_signals (race_id, timer, id, prefix_0, prefix_1, ns, code, seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      );
      insGate.run(
        r1.id,
        "876300011",
        "g1",
        10,
        1,
        zdtNs("2026-12-12T11:00:00+01:00[Europe/Oslo]"),
        0,
        "10",
      );
      insGate.run(
        r1.id,
        "876300011",
        "g2",
        10,
        2,
        zdtNs("2025-02-01T10:00:00+01:00[Europe/Oslo]"),
        0,
        "11",
      );

      // Operator events: 1 in-range, 1 out-of-range
      const insEv = db.prepare(
        "INSERT INTO race_events (race_id, id, ns, at, op, by, src, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      );
      insEv.run(
        r1.id,
        "e1",
        zdtNs("2026-12-12T11:30:00+01:00[Europe/Oslo]"),
        "2026-12-12T10:30:00Z",
        "pass",
        "op@test",
        "manual",
        "{}",
      );
      insEv.run(
        r1.id,
        "e2",
        zdtNs("2026-12-10T11:30:00+01:00[Europe/Oslo]"),
        "2026-12-10T10:30:00Z",
        "pass",
        "op@test",
        "manual",
        "{}",
      );

      // Existing signal chunk manifest for r1
      db.prepare(
        "INSERT INTO race_signal_chunks (race_id, seq, name, line_count, from_ns, until_ns, raw_name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        r1.id,
        1,
        "000001-aabbccddeeff.ndjson",
        5,
        zdtNs("2024-01-16T09:04:41+01:00[Europe/Oslo]"),
        zdtNs("2026-12-12T11:25:42+01:00[Europe/Oslo]"),
        "000001-112233445566.txt",
        "2026-12-13T00:00:00Z",
      );

      // Raw incidents:
      // - 876200564 on 2026-12-12 (belongs to r1 -> KEEP)
      // - 876200564 on 2025-12-13 (belongs to r2 -> KEEP even when pruning --race race_2026!)
      // - 876200564 on 2025-10-11 (orphan -> PRUNE)
      // - 876100447 on 2024-01-21 (unrelated unit orphan -> PRUNE on global scan, skipped on --race race_2026)
      const insInc = db.prepare(
        `INSERT INTO incidents
         (unit_id, year, month, day, id, incident_number, post_code, message_type, original_message, server_timestamp)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insInc.run(876200564, 2026, 12, 12, 1, 1, 248, "M", "Y876200564 N4383071", "2026-12-12T10:25:42Z");
      insInc.run(876200564, 2025, 12, 13, 2, 1, 248, "M", "Y876200564 N4383071", "2025-12-13T10:25:42Z");
      insInc.run(876200564, 2025, 10, 11, 3, 1, 248, "M", "Y876200564 N9999999", "2025-10-11T10:00:00Z");
      insInc.run(876100447, 2024, 1, 21, 4, 1, 248, "M", "Y876100447 N1111111", "2024-01-21T10:00:00Z");

      // Scoped scan for race_2026 only: must NOT touch 2025-12-13 (r2) or 876100447 (unrelated unit)
      const scoped = scanOutOfRange(db, { raceId: r1.id });
      assert.equal(scoped.totals.racesAffected, 1);
      assert.equal(scoped.totals.tagSignals, 2);
      assert.equal(scoped.totals.gateSignals, 1);
      assert.equal(scoped.totals.events, 1);
      assert.equal(scoped.totals.rawIncidents, 1);
      assert.equal(scoped.rawIncidents[0].unitId, 876200564);
      assert.equal(scoped.rawIncidents[0].date, "2025-10-11");
      assert.equal(scoped.totals.staleSignalChunks, 1);
      assert.equal(scoped.totals.staleRawChunks, 1);

      // Global scan: finds both orphan incident groups, still keeps 2026-12-12 and 2025-12-13
      const full = scanOutOfRange(db);
      assert.equal(full.racesScanned, 2);
      assert.equal(full.totals.rawIncidents, 2);
      assert.deepEqual(
        full.rawIncidents.map((g) => `${g.unitId}:${g.date}`),
        ["876100447:2024-01-21", "876200564:2025-10-11"],
      );

      // SQL builder generates matching DELETE statements
      const sqls = buildPruneSqlStatements(full);
      assert.equal(sqls.length, 6); // tags, gates, events, chunks, 2 incident groups
      assert.ok(sqls.some((s) => s.startsWith("DELETE FROM race_tag_signals")));
      assert.ok(sqls.some((s) => s.startsWith("DELETE FROM race_gate_signals")));
      assert.ok(sqls.some((s) => s.startsWith("DELETE FROM race_events")));
      assert.ok(sqls.some((s) => s.startsWith("DELETE FROM race_signal_chunks")));
      assert.ok(sqls.some((s) => s.includes("unit_id = 876200564 AND year = 2025 AND month = 10 AND day = 11")));

      // Execute prune in SQLite
      const del = applyPruneSqlite(db, full);
      assert.equal(del.tagSignalsDeleted, 2);
      assert.equal(del.gateSignalsDeleted, 1);
      assert.equal(del.eventsDeleted, 1);
      assert.equal(del.rawIncidentsDeleted, 2);
      assert.equal(del.signalChunksCleared, 1);
      assert.deepEqual(del.affectedRaceIds, [r1.id]);

      // Verify in-range rows survived untouched
      const remTags = (db.prepare("SELECT count(*) AS n FROM race_tag_signals").get() as { n: number }).n;
      const remGates = (db.prepare("SELECT count(*) AS n FROM race_gate_signals").get() as { n: number }).n;
      const remEvs = (db.prepare("SELECT count(*) AS n FROM race_events").get() as { n: number }).n;
      const remIncs = db.prepare("SELECT unit_id, year, month, day FROM incidents ORDER BY year").all() as {
        unit_id: number;
        year: number;
        month: number;
        day: number;
      }[];
      assert.equal(remTags, 2);
      assert.equal(remGates, 1);
      assert.equal(remEvs, 1);
      assert.deepEqual(
        remIncs.map((i) => `${i.unit_id}:${i.year}-${i.month}-${i.day}`),
        ["876200564:2025-12-13", "876200564:2026-12-12"],
      );

      // Re-scan is completely clean
      const after = scanOutOfRange(db);
      assert.equal(after.totals.racesAffected, 0);
      assert.equal(after.totals.tagSignals, 0);
      assert.equal(after.totals.gateSignals, 0);
      assert.equal(after.totals.events, 0);
      assert.equal(after.totals.rawIncidents, 0);
    } finally {
      db.close();
    }
  });
});
