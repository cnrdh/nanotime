import "../../server/helpers/temporal_polyfill.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Race, Starter } from "../../server/types.ts";
import { reverseRaceSections } from "./result_order.ts";

const race: Partial<Race> = {
  active: { from: "2026-12-18T10:00:00+01:00[Europe/Oslo]", until: "2026-12-19T18:00:00+01:00[Europe/Oslo]", timeZone: "Europe/Oslo" },
  categories: ["Early", "Middle", "Late"].map(name => ({ name })),
};
const row = (cat: string, startplanned: string): Starter => ({
  id: `${cat}-${startplanned}`, gn: cat, fn: "", cat, group: "5km", gender: "", tags: [], startplanned,
});

test("results follow reverse class start order without changing athlete ranks", () => {
  const early = [row("Early", "13:00:00"), row("Early", "10:00:00")];
  const late = [row("Late", "12:00:00")], middle = [row("Middle", "11:00:00")];
  const sections = new Map([["Early", early], ["Late", late], ["Middle", middle]]);
  const sorted = reverseRaceSections(sections, race);
  assert.deepEqual([...sorted.keys()], ["Late", "Middle", "Early"]);
  assert.strictEqual(sorted.get("Early"), early, "class start uses earliest starter, not fastest racer's start");
  assert.deepEqual([...sections.keys()], ["Early", "Late", "Middle"], "input is unchanged");
  assert.deepEqual([...reverseRaceSections(new Map([["Early", early], ["Late", late]]), race).keys()], ["Late", "Early"]);
});

test("start order compares local clocks and dated starts at nanosecond precision", () => {
  const sections = new Map([
    ["Earlier", [row("Earlier", "2026-12-18T10:00:00Z")]],
    ["Later", [row("Later", "11:00:00.000000001")]],
    ["Next day", [row("Next day", "2026-12-19T09:00:00+01:00")]],
  ]);
  assert.deepEqual([...reverseRaceSections(sections, race).keys()], ["Next day", "Later", "Earlier"]);
});

test("missing or tied starts use reverse configured order, with stable fallback", () => {
  for (const clock of ["", "bad clock", "10:00:00"]) {
    const sections = new Map(["Middle", "Early", "Late"].map(cat => [cat, [row(cat, clock)]]));
    assert.deepEqual([...reverseRaceSections(sections, race).keys()], ["Late", "Middle", "Early"]);
  }
  const sections = new Map(["A", "B"].map(cat => [cat, [row(cat, "")]]));
  assert.deepEqual([...reverseRaceSections(sections, {}).keys()], ["B", "A"]);
});
