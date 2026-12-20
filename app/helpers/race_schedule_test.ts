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
  it("orders øvelser/distances chronologically by earliest start and nests classes by earliest start", () => {
    const race = makeRace();
    const athletes: Starter[] = [
      ath("1", "10 km F", "Menn senior", "11:00:30"),
      ath("2", "10 km F", "Menn senior", "11:01:00"),
      ath("3", "10 km F", "Kvinner senior", "10:30:00"),
      ath("4", "5 km F", "G 15 år", "09:45:00"),
      ath("5", "5 km F", "J 15 år", "09:30:00"),
      ath("6", "5 km F", "J 15 år", "09:31:00"),
      ath("7", "2 km F", "G 11 år"),
    ];

    const schedule = buildRaceSchedule(race, athletes);
    assert.deepEqual(
      schedule.map((e) => ({
        name: e.name,
        first: e.firstStartClock,
        count: e.starterCount,
      })),
      [
        { name: "5 km F", first: "09:30", count: 3 },
        { name: "10 km F", first: "10:30", count: 3 },
        { name: "2 km F", first: "", count: 1 },
      ],
    );

    assert.deepEqual(
      schedule[0].classes.map((c) => ({
        name: c.name,
        first: c.firstStartClock,
        count: c.starterCount,
      })),
      [
        { name: "J 15 år", first: "09:30", count: 2 },
        { name: "G 15 år", first: "09:45", count: 1 },
      ],
    );

    assert.deepEqual(
      schedule[1].classes.map((c) => ({
        name: c.name,
        first: c.firstStartClock,
        count: c.starterCount,
      })),
      [
        { name: "Kvinner senior", first: "10:30", count: 1 },
        { name: "Menn senior", first: "11:00:30", count: 2 },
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
      schedule[0].classes.map((c) => c.name),
      ["Junior", "Senior"],
    );
  });
});
