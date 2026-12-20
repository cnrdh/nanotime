import "../../server/helpers/temporal_polyfill.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Race, Starter } from "../../server/types.ts";
import { buildRaceSchedule } from "./race_schedule.ts";

const makeRace = (overrides: Partial<Race> = {}): Partial<Race> => ({
  id: "sched-race",
  name: "Atomicrennet",
  active: {
    from: "2026-12-20T09:00:00+01:00[Europe/Oslo]" as unknown as Temporal.ZonedDateTime,
    until: "2026-12-20T18:00:00+01:00[Europe/Oslo]" as unknown as Temporal.ZonedDateTime,
    timeZone: "Europe/Oslo",
  },
  ...overrides,
});

const ath = (
  id: string,
  group: string,
  cat: string,
  startplanned?: string,
): Starter => ({
  id,
  gn: "Test",
  fn: id,
  gender: "m",
  group,
  cat,
  tags: [],
  startplanned: startplanned ?? "",
});

describe("buildRaceSchedule", () => {
  it("orders standard øvelser/distances chronologically by earliest start and truncates down to HH:MM", () => {
    const race = makeRace();
    const athletes: Starter[] = [
      ath("1", "10 km F", "Menn senior", "11:59:30"),
      ath("2", "10 km F", "Menn senior", "12:00:00"),
      ath("3", "10 km F", "Kvinner senior", "10:30:00"),
      ath("4", "5 km F", "G 15 år", "09:45:00"),
      ath("5", "5 km F", "J 15 år", "09:30:00"),
      ath("6", "5 km F", "J 15 år", "09:31:00"),
      ath("7", "2 km F", "G 11 år"),
    ];

    const schedule = buildRaceSchedule(race, athletes, "nb");
    assert.deepEqual(
      schedule.map((e) => ({
        name: e.name,
        first: e.firstStartClock,
        subtitle: e.subtitle,
        detailLine: e.detailLine,
      })),
      [
        { name: "5 km F", first: "09:30", subtitle: "3 deltagere", detailLine: "J 15 år, G 15 år" },
        { name: "10 km F", first: "10:30", subtitle: "3 deltagere", detailLine: "Kvinner senior, Menn senior" },
        { name: "2 km F", first: "", subtitle: "1 deltager", detailLine: "G 11 år" },
      ],
    );

    assert.deepEqual(
      schedule[0].rows.map((r) => ({ clock: r.clock, label: r.label, count: r.count })),
      [
        { clock: "09:30", label: "J 15 år", count: 2 },
        { clock: "09:45", label: "G 15 år", count: 1 },
      ],
    );

    assert.deepEqual(
      schedule[1].rows.map((r) => ({ clock: r.clock, label: r.label, count: r.count })),
      [
        { clock: "10:30", label: "Kvinner senior", count: 1 },
        { clock: "11:59", label: "Menn senior", count: 2 },
      ],
    );
  });

  it("falls back to race name when athletes have no group", () => {
    const schedule = buildRaceSchedule(makeRace({ name: "Klubbrenn" }), [
      ath("1", "", "Senior", "18:00:00"),
      ath("2", "", "Junior", "17:30:00"),
    ]);
    assert.equal(schedule.length, 1);
    assert.equal(schedule[0].name, "Klubbrenn");
    assert.equal(schedule[0].firstStartClock, "17:30");
    assert.deepEqual(
      schedule[0].rows.map((r) => r.label),
      ["Junior", "Senior"],
    );
  });

  it("builds Ideal-time schedule from runs (Omgang 1/2) with flat rows for single class and accordions for multi-class", () => {
    const singleClassRace = makeRace({
      name: "Klubbmesterskap 2026 idealtid",
      competition: "ideal",
      startType: "mass",
      runs: [
        { run: 1, start: "18:15:30", label: "Run 1", durationMinutes: 15 },
        { run: 2, start: "18:35:00", label: "Run 2", durationMinutes: 25 },
      ],
    });
    const singleSchedule = buildRaceSchedule(singleClassRace, [
      ath("1", "1 km idealtid", "Idealtid", "18:15:00"),
      ath("2", "1 km idealtid", "Idealtid", "18:15:00"),
    ], "nb");
    assert.deepEqual(
      singleSchedule.map((e) => ({
        name: e.name,
        clock: e.firstStartClock,
        subtitle: e.subtitle,
        detailLine: e.detailLine,
        trailing: e.trailingLabel,
        rowCount: e.rows.length,
      })),
      [
        { name: "Omgang 1", clock: "18:15", subtitle: "2 deltagere", detailLine: "1 km idealtid", trailing: "15 min", rowCount: 0 },
        { name: "Omgang 2", clock: "18:35", subtitle: "2 deltagere", detailLine: "1 km idealtid", trailing: "25 min", rowCount: 0 },
      ],
    );

    const multiClassSchedule = buildRaceSchedule(singleClassRace, [
      ath("1", "1 km idealtid", "G 12 år", "18:15:00"),
      ath("2", "1 km idealtid", "J 12 år", "18:15:00"),
    ], "nb");
    assert.equal(multiClassSchedule[0].rows.length, 2);
    assert.equal(multiClassSchedule[0].detailLine, "G 12 år, J 12 år");
  });

  it("merges Sprint prologues and heat rounds (QF, SF, Final) in chronological order", () => {
    const sprintRace = makeRace({
      name: "Trondheim Sprint",
      competition: "sprint",
      startType: "individual",
      sprint: {
        classes: [
          {
            cat: "Menn junior",
            prologueEnd: "13:20:00",
            heats: [
              { id: "mj-qf1", round: "quarterfinal", number: 1, plannedStart: "13:50:00", end: "13:56:00", entries: [{ athleteId: "4", bib: 701 }] },
              { id: "mj-sf1", round: "semifinal", number: 1, plannedStart: "14:26:00", end: "14:32:00", entries: [] },
              { id: "mj-f", round: "final", number: 1, plannedStart: "14:43:30", end: "14:49:00", entries: [] },
            ],
          },
          {
            cat: "Kvinner junior",
            prologueEnd: "13:20:00",
            heats: [
              { id: "kj-qf1", round: "quarterfinal", number: 1, plannedStart: "13:30:00", end: "13:36:00", entries: [{ athleteId: "3", bib: 601 }] },
              { id: "kj-sf1", round: "semifinal", number: 1, plannedStart: "14:11:00", end: "14:17:00", entries: [] },
              { id: "kj-f", round: "final", number: 1, plannedStart: "14:36:00", end: "14:42:00", entries: [] },
            ],
          },
        ],
      },
    });
    const athletes: Starter[] = [
      ath("1", "1,4km senior", "Kvinner senior", "09:00:00"),
      ath("2", "1,4km senior", "Menn senior", "09:30:00"),
      ath("3", "1,2km junior", "Kvinner junior", "12:30:00"),
      ath("4", "1,2km junior", "Menn junior", "12:45:00"),
    ];

    const schedule = buildRaceSchedule(sprintRace, athletes, "nb");
    assert.deepEqual(
      schedule.map((e) => ({
        clock: e.firstStartClock,
        name: e.name,
        subtitle: e.subtitle,
        detailLine: e.detailLine,
      })),
      [
        { clock: "09:00", name: "Prolog — 1,4km senior", subtitle: "2 deltagere", detailLine: "Kvinner senior, Menn senior" },
        { clock: "12:30", name: "Prolog — 1,2km junior", subtitle: "2 deltagere", detailLine: "Kvinner junior, Menn junior" },
        { clock: "13:30", name: "Kvartfinaler — 1,2km junior", subtitle: "2 heat", detailLine: "Kvinner junior, Menn junior" },
        { clock: "14:11", name: "Semifinaler — 1,2km junior", subtitle: "2 heat", detailLine: "Kvinner junior, Menn junior" },
        { clock: "14:36", name: "Finale — 1,2km junior", subtitle: "2 heat", detailLine: "Kvinner junior, Menn junior" },
      ],
    );

    assert.deepEqual(
      schedule[2].rows.map((r) => ({ clock: r.clock, label: r.label, action: r.action?.kind })),
      [
        { clock: "13:30", label: "Kvinner junior — Kvartfinale 1", action: "sprint-finals" },
        { clock: "13:50", label: "Menn junior — Kvartfinale 1", action: "sprint-finals" },
      ],
    );
    assert.equal(schedule[4].rows[1].clock, "14:43");
  });
});
