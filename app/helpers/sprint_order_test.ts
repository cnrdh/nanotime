import assert from "node:assert/strict";
import { test } from "node:test";
import { sprintOrderConflicts } from "./sprint_order.ts";
import type { SprintHeat } from "../../server/timing/sprint_types.ts";
import type { SprintRow } from "../../server/timing/sprint.ts";

const row = (id: string, usedNs: bigint | null, status = "FIN"): SprintRow => ({
  athlete: { id, gn: "Review", fn: id, tags: [], cat: "Junior", gender: "m", startplanned: "14:50:00" },
  place: null, status,
  result: { usedNs, status, passes: [] } as SprintRow["result"],
});
const heat = (ids = ["a", "b", "c"]): SprintHeat => ({
  id: "final", round: "final", number: 1, plannedStart: "14:50:00", end: "15:00:00",
  entries: ids.map((athleteId, i) => ({ athleteId, bib: 701 + i, place: i + 1 })),
});

test("marks both sides of every strict inversion, without changing saved order or times", () => {
  const h = heat(["a", "b", "c", "d"]);
  const rows = [row("a", 151_790_000_000n), row("b", 150_730_000_000n), row("c", 151_760_000_000n), row("d", 154_110_000_000n)];
  const original = structuredClone({ h, rows });
  const conflicts = sprintOrderConflicts(h, rows, 100);
  assert.deepEqual(Object.fromEntries(conflicts), {
    a: { place: 1, conflictingBibs: [702, 703] },
    b: { place: 2, conflictingBibs: [701] },
    c: { place: 3, conflictingBibs: [701] },
  });
  assert.deepEqual(sprintOrderConflicts(h, [...rows].reverse(), 100), conflicts);
  assert.deepEqual({ h, rows }, original);
});

test("matching time order and unsaved automatic positions have no warning", () => {
  const h = heat(), rows = [row("a", 1_000_000_000n), row("b", 2_000_000_000n), row("c", 3_000_000_000n)];
  assert.equal(sprintOrderConflicts(h, rows, 100).size, 0);
  for (const entry of h.entries) delete entry.place;
  rows[0].result!.usedNs = 4_000_000_000n;
  assert.equal(sprintOrderConflicts(h, rows, 100).size, 0);
});

test("equal published times can be video-ordered without a warning", () => {
  const h = heat(["a", "b"]), rows = [row("a", 150_739_999_999n), row("b", 150_730_000_001n)];
  assert.equal(sprintOrderConflicts(h, rows, 100).size, 0);
  assert.equal(sprintOrderConflicts(h, rows, 1000).size, 2);
});

test("missing times, non-finishers and unreviewed places cannot contradict the saved sequence", () => {
  const h = heat(), rows = [row("a", null, "STARTED"), row("b", 2_000_000_000n), row("c", 3_000_000_000n)];
  assert.equal(sprintOrderConflicts(h, rows, 100).size, 0);
  rows[0] = row("a", 4_000_000_000n, "DSQ");
  assert.equal(sprintOrderConflicts(h, rows, 100).size, 0);
  rows[0] = row("a", 4_000_000_000n);
  h.entries[0].status = "DNF";
  assert.equal(sprintOrderConflicts(h, rows, 100).size, 0);
  delete h.entries[0].status; delete h.entries[0].place;
  assert.equal(sprintOrderConflicts(h, rows, 100).size, 0);
});
