import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Group, GroupTimerSpec } from "../../server/types.ts";
import { splitCourseIntoRounds } from "./course_rounds.ts";

const pt = (
  name: string,
  ids: string[] = ["1"],
  opts: { km?: number; role?: string } = {},
): GroupTimerSpec => ({
  name,
  role: opts.role ?? "pass",
  ids,
  ...(opts.km !== undefined ? { km: opts.km } : {}),
});

describe("splitCourseIntoRounds", () => {
  it("splits 4x5km (16 splits) into 4 rounds of 4", () => {
    const group: Group = {
      name: "4x5km",
      timers: [
        pt("2.0 km", ["a"], { km: 2 }),
        pt("3.7 km", ["b"], { km: 3.7 }),
        pt("4.6 km", ["c"], { km: 4.6 }),
        pt("5.0 km", ["d"], { km: 5 }),
        pt("7.1 km", ["a"], { km: 7.1 }),
        pt("8.9 km", ["b"], { km: 8.9 }),
        pt("9.8 km", ["c"], { km: 9.8 }),
        pt("10.2 km", ["d"], { km: 10.2 }),
        pt("12.2 km", ["d"], { km: 12.2 }),
        pt("14.0 km", ["x"], { km: 14 }),
        pt("14.9 km", ["y"], { km: 14.9 }),
        pt("15.3 km", ["z"], { km: 15.3 }),
        pt("17.4 km", ["m"], { km: 17.4 }),
        pt("19.2 km", ["n"], { km: 19.2 }),
        pt("19.8 km", ["o"], { km: 19.8 }),
        pt("Mål", ["f"], { km: 20.5, role: "finish" }),
      ],
    };

    const rounds = splitCourseIntoRounds(group);
    assert.equal(rounds.length, 4);
    assert.deepEqual(
      rounds.map((r) => r.timers.map((t) => t.name)),
      [
        ["2.0 km", "3.7 km", "4.6 km", "5.0 km"],
        ["7.1 km", "8.9 km", "9.8 km", "10.2 km"],
        ["12.2 km", "14.0 km", "14.9 km", "15.3 km"],
        ["17.4 km", "19.2 km", "19.8 km", "Mål"],
      ],
    );
  });

  it("splits explicit group.rounds even without NxD name", () => {
    const group: Group = {
      name: "15 km",
      rounds: 3,
      timers: [
        pt("2 km", ["a"]),
        pt("5 km", ["b"]),
        pt("7 km", ["a"]),
        pt("10 km", ["b"]),
        pt("12 km", ["a"]),
        pt("Mål", ["f"], { role: "finish" }),
      ],
    };

    const rounds = splitCourseIntoRounds(group);
    assert.equal(rounds.length, 3);
    assert.deepEqual(
      rounds.map((r) => r.timers.map((t) => t.name)),
      [
        ["2 km", "5 km"],
        ["7 km", "10 km"],
        ["12 km", "Mål"],
      ],
    );
  });

  it("detects repeated station cycles with a separate finish station (Atomicrennet 10 km)", () => {
    const group: Group = {
      name: "10 km",
      timers: [
        pt("1.2 km", ["876400299:71"]),
        pt("3 km", ["876100111:72"]),
        pt("4.4 km", ["876400299:71"]),
        pt("6.2 km", ["876100111:72"]),
        pt("7.6 km", ["876400299:71"]),
        pt("FV mål", ["876100111:72"]),
        pt("Mål", ["876200503:248"], { role: "finish" }),
      ],
    };

    const rounds = splitCourseIntoRounds(group);
    assert.equal(rounds.length, 3);
    assert.deepEqual(
      rounds.map((r) => r.timers.map((t) => t.name)),
      [
        ["1.2 km", "3 km"],
        ["4.4 km", "6.2 km"],
        ["7.6 km", "FV mål", "Mål"],
      ],
    );
  });

  it("detects periodic km loops when stations are shared across all splits (Trondheim 10 km F)", () => {
    const shared = ["a", "b", "c", "d", "e"];
    const group: Group = {
      name: "5km",
      timers: [
        pt("1.4 km", shared, { km: 1.4 }),
        pt("2.0 km", shared, { km: 2.0 }),
        pt("3.5 km", shared, { km: 3.5 }),
        pt("3.7 km", shared, { km: 3.7 }),
        pt("4.6 km", shared, { km: 4.6 }),
        pt("5.0 km", shared, { km: 5.0 }),
        pt("6.5 km", shared, { km: 6.5 }),
        pt("7.1 km", shared, { km: 7.1 }),
        pt("8.6 km", shared, { km: 8.6 }),
        pt("8.9 km", shared, { km: 8.9 }),
        pt("9.8 km", shared, { km: 9.8 }),
        pt("Mål", ["f1", "f2"], { km: 10.3, role: "finish" }),
      ],
    };

    const rounds = splitCourseIntoRounds(group);
    assert.equal(rounds.length, 2);
    assert.deepEqual(
      rounds.map((r) => r.timers.map((t) => t.name)),
      [
        ["1.4 km", "2.0 km", "3.5 km", "3.7 km", "4.6 km", "5.0 km"],
        ["6.5 km", "7.1 km", "8.6 km", "8.9 km", "9.8 km", "Mål"],
      ],
    );
  });

  it("keeps single-split-per-lap and point-to-point courses as 1 flat round", () => {
    const rulleski: Group = {
      name: "15 km",
      timers: [
        pt("Runde 1", ["248"], { role: "finish" }),
        pt("Runde 2", ["248"], { role: "finish" }),
        pt("Runde 3", ["248"], { role: "finish" }),
        pt("Runde 4", ["248"], { role: "finish" }),
        pt("Mål", ["248"], { role: "finish" }),
      ],
    };
    assert.equal(splitCourseIntoRounds(rulleski).length, 1);

    const pointToPoint: Group = {
      name: "P1: Konkurranse 44 Km",
      timers: [
        pt("SK", ["71"], { km: 0.5 }),
        pt("Flyan", ["72"], { km: 3 }),
        pt("Kvelifjellet", ["73"], { km: 7 }),
        pt("Nymyran", ["74"], { km: 19 }),
        pt("Grenserøysa", ["75"], { km: 29 }),
        pt("Torpet", ["76"], { km: 33 }),
        pt("Muruhatten", ["78"], { km: 38 }),
        pt("FV", ["79"], { km: 43.7 }),
        pt("Mål", ["248"], { km: 44, role: "finish" }),
      ],
    };
    assert.equal(splitCourseIntoRounds(pointToPoint).length, 1);
  });
});
