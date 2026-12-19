import "../../server/helpers/temporal_polyfill.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildSegmentPerformance, buildFinishPerformance, segmentDurationNs, formatSegmentTime, type SegmentResult } from "./segment_performance.ts";
import type { Starter } from "../../server/types.ts";

const athlete = (id: string, extra: Partial<Starter> = {}): Starter => ({ id, gn: id, fn: "Test", startplanned: "10:00:00", tags: [], gender: "m", cat: "Junior", group: "10km", ...extra });
const row = (id: string, seconds: (number | null)[], status = "FIN"): SegmentResult => ({ id, status, passes: seconds.map((s, i) => ({ id: `point-${i}`, name: `Point ${i}`, elapsed: s === null ? null : `PT${s}S` })) });
const calculate = (results: SegmentResult[], athletes = results.map(r => athlete(r.id)), scope: "class" | "gender" | "group" = "class", resolution = 10) => buildSegmentPerformance({ athlete: athletes[0], athletes, results, target: results[0], scope, resolution });

test("compares adjacent segment time, not cumulative standing, and resolves tied ranks", () => {
  const segments = calculate([row("a", [10, 40]), row("b", [20, 30]), row("c", [30, 50])]);
  assert.deepEqual(segments.map(s => [s.durationNs, s.rank, s.percentile, s.total]), [[10_000_000_000n, 1, 100, 3], [30_000_000_000n, 3, 0, 3]]);
  const tied = calculate([row("a", [10.099]), row("b", [10.001]), row("c", [20])])[0];
  assert.deepEqual([tied.percentile, tied.rank, tied.tied], [75, 1, 2]);
  assert.equal(calculate([row("a", [10]), row("b", [10]), row("c", [10])])[0].percentile, 50);
});

test("filters the same course and selected cohort; counts only measured adjacent legs", () => {
  const results = [row("a", [20, 40]), row("b", [10, null]), row("c", [30, 60], "DNF"), row("d", [5, 10]), row("e", [40, 80]), row("f", [50, 100]), row("dns", [1, 2], "DNS"), row("dsq", [1, 2], "DSQ")];
  const athletes = results.map(r => athlete(r.id, r.id === "d" ? { group: "5km" } : r.id === "e" ? { cat: "Senior" } : r.id === "f" ? { gender: "f", cat: "Women" } : {}));
  assert.deepEqual(calculate(results, athletes).map(s => s.total), [3, 2]);
  assert.deepEqual(calculate(results, athletes, "gender").map(s => s.total), [4, 3]);
  assert.deepEqual(calculate(results, athletes, "group").map(s => s.total), [5, 4]);
  assert.equal(calculate(results, athletes)[1].percentile, 100);
});

test("missing, zero and reversed times stay missing; a lone measurement has no percentile", () => {
  const r = row("a", [10, null, 30, 30, 20]);
  assert.deepEqual(r.passes!.map((_, i) => segmentDurationNs(r, r.passes!, i)), [10_000_000_000n, null, null, null, null]);
  assert.equal(calculate([r])[0].percentile, null);
  assert.equal(calculate([r])[0].total, 1);
  assert.equal(calculate([r])[1].rank, null);
  assert.equal(formatSegmentTime(null), "—");
});

test("raw epoch nanoseconds and 1ns precision never pass through Number", () => {
  const epoch = 1_797_590_550_245_000_000n;
  const raw = (id: string, delta: bigint): SegmentResult => ({ id, passes: [
    { id: "lap1", name: "Lap", pass: { ns: epoch.toString() } },
    { id: "lap2", name: "Lap", pass: { ns: (epoch + delta).toString() } },
  ] });
  const rows = [raw("a", 1_000_000_001n), raw("b", 1_000_000_002n)];
  assert.equal(calculate(rows, undefined, "class", 1_000_000_000)[1].percentile, 100);
  assert.equal(calculate(rows, undefined, "class", 10)[1].percentile, 50);
  assert.equal(formatSegmentTime(90_061_234_999_999n), "25:01:01.234");
});

test("checkpoint IDs distinguish repeated labels and unrelated courses cannot fill missing points", () => {
  const target = { id: "a", passes: [{ id: "lap1", name: "Lap", elapsed: "PT10S" }, { id: "lap2", name: "Lap", elapsed: "PT20S" }] };
  const other = { id: "b", passes: [{ id: "wrong1", name: "Lap", elapsed: "PT5S" }, { id: "wrong2", name: "Lap", elapsed: "PT10S" }] };
  assert.equal(segmentDurationNs(other, target.passes, 1), null);
  const legacy = { id: "c", passes: target.passes.map(({ id, ...p }) => p) };
  assert.equal(segmentDurationNs(legacy, target.passes, 1), 10_000_000_000n);
});

test("live updates change denominator, duplicates do not, and start uses absolute gate time", () => {
  const r: SegmentResult = { id: "a", start: "2026-12-18T11:42:30.245+01:00", passes: [{ name: "First", pass: { ns: "1797590551245000001" } }] };
  assert.equal(segmentDurationNs(r, r.passes!, 0), 1_000_000_001n);
  assert.equal(calculate([row("a", [10]), row("b", [null])])[0].percentile, null);
  assert.equal(calculate([row("a", [10]), row("b", [20]), row("b", [20])])[0].total, 2);
});


test("total percentiles use race duration, with finish-time ties and identical segment scale", () => {
  const rows = [row("a", [10, 40]), row("b", [20, 30]), row("c", [30, 50])]
    .map(r => ({ ...r, used: r.passes!.at(-1)!.elapsed }));
  assert.deepEqual(buildFinishPerformance(rows, "a", 10), { rank: 2, total: 3, percentile: 50 });
  assert.equal(buildFinishPerformance(rows, "b", 10)!.percentile, 100);
  assert.equal(buildFinishPerformance(rows, "c", 10)!.percentile, 0);
  const tied = [{ id: "a", used: "PT10.099S" }, { id: "b", used: "PT10.001S" }, { id: "c", used: "PT20S" }];
  assert.deepEqual(buildFinishPerformance(tied, "a", 10), { rank: 1, total: 3, percentile: 75 });
  assert.equal(buildFinishPerformance(tied, "a", 10)!.percentile,
    calculate([row("a", [10.099]), row("b", [10.001]), row("c", [20])])[0].percentile);
  assert.equal(buildFinishPerformance(tied.map(r => ({ ...r, used: "PT10S" })), "a", 10)!.percentile, 50);
});

test("total percentiles exclude unfinished, invalid and duplicate results and update with new finishers", () => {
  const rows: SegmentResult[] = [{ id: "a", used: "PT10S" }, { id: "b", used: null },
    ...["DNS", "DNF", "DSQ", "LPD"].map(status => ({ id: status, status, used: "PT1S" })),
    { id: "bad", used: "invalid" }, { id: "zero", used: "PT0S" }, { id: "negative", used: "-PT1S" }];
  assert.deepEqual(buildFinishPerformance(rows, "a", 10), { rank: 1, total: 1, percentile: null });
  assert.equal(buildFinishPerformance(rows, "DNF", 10), null);
  assert.equal(buildFinishPerformance(rows, "b", 10), null);
  rows.push({ id: "b", used: "PT20S" }, { id: "b", used: "PT20S" });
  assert.deepEqual(buildFinishPerformance(rows, "a", 10), { rank: 1, total: 2, percentile: 100 });
  assert.deepEqual(buildFinishPerformance(rows, "b", 10), { rank: 2, total: 2, percentile: 0 });
});

test("total race rankings preserve nanoseconds above Number's safe integer range", () => {
  const rows = [{ id: "a", used: "PT9007199.254740993S" }, { id: "b", used: "PT9007199.254740994S" }];
  assert.deepEqual(buildFinishPerformance(rows, "a", 1_000_000_000), { rank: 1, total: 2, percentile: 100 });
  assert.deepEqual(buildFinishPerformance(rows, "b", 1_000_000_000), { rank: 2, total: 2, percentile: 0 });
  assert.equal(buildFinishPerformance(rows, "a", 10)!.percentile, 50);
});
