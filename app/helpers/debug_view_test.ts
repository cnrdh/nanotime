import "../../server/helpers/temporal_polyfill.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { DebugView, type DebugFilters, type DebugRowItem } from "./debug_view.ts";

const filters: DebugFilters = {
  query: "", level: "info", phase: "", chip: "", sortKey: "clock", sortDir: "desc",
};
const row = (id: number, overrides: Partial<DebugRowItem> = {}): DebugRowItem => ({
  id: String(id), isNew: false, level: "info", phase: "pass", timeText: "12:00:00.000",
  serial: "541", code: "90", stationName: "Pass", seq: String(id), eventIdLabel: String(id),
  chip: String(id), athlete: null, used: null, deltaMs: null,
  event: { v: 0, id: String(id), ns: 1797591600000000000n + BigInt(id), src: "emit", op: "pass", tag: String(id) },
  ...overrides,
});

test("Debug filters and counts cover all 13,000 rows, independent of the viewport", () => {
  const view = new DebugView();
  const rows = Array.from({ length: 13_000 }, (_, i) => row(13_000 - i));
  rows[12_500] = row(500, {
    level: "warn", phase: "unknown-chip", rawRef: "raw/emit/archived.txt#L12000",
    event: { ...rows[12_500].event, note: "Missing finish" },
  });
  assert.equal(view.select(rows, filters).length, 13_000);
  assert.deepEqual(view.select(rows, { ...filters, query: "missing FINISH" }), [rows[12_500]]);
  assert.deepEqual(view.select(rows, { ...filters, query: "archived.txt#L12000" }), [rows[12_500]]);
  assert.deepEqual(view.select(rows, { ...filters, phase: "unknown-chip", chip: "500" }), [rows[12_500]]);
  const summary = view.summarize(rows, "info");
  assert.equal(summary.counts.total, 13_000);
  assert.equal(summary.counts.unknown, 1);
  assert.deepEqual(summary.unknownChips, [["500", 1]]);
  assert.equal(summary.levelCounts.warn, 1);
});

test("Debug scrolling reuses projections; new signals and associations invalidate them", () => {
  const view = new DebugView();
  const rows = [row(2), row(1)];
  const selected = view.select(rows, filters);
  assert.strictEqual(view.select(rows, { ...filters, query: "  " }), selected);
  const summary = view.summarize(rows, "info");
  view.select(rows, { ...filters, query: "unmatched" });
  assert.strictEqual(view.summarize(rows, "info"), summary, "search must not change global counters");
  const updated = [{ ...rows[0], stationName: "New station" }, rows[1]];
  assert.deepEqual(view.select(updated, { ...filters, query: "new station" }), [updated[0]]);
  const appended = [row(3), ...updated];
  assert.equal(view.select(appended, filters).length, 3);
  assert.equal(view.summarize(appended, "info").counts.total, 3);
});

test("Debug sorting preserves nanoseconds and orders missing values last", () => {
  const view = new DebugView();
  const rows = [row(10), row(2), row(1, { chip: "" })];
  assert.deepEqual(view.select(rows, { ...filters, sortDir: "asc" }).map(r => r.id), ["1", "2", "10"]);
  assert.deepEqual(view.select(rows, { ...filters, sortKey: "chip", sortDir: "asc" }).map(r => r.id), ["2", "10", "1"]);
  assert.deepEqual(view.select(rows, { ...filters, sortKey: "chip", sortDir: "desc" }).map(r => r.id), ["10", "2", "1"]);
  assert.deepEqual(rows.map(r => r.id), ["10", "2", "1"], "sorting must not mutate the signal snapshot");
});

test("Debug level and phase totals retain before/after and unknown-chip semantics", () => {
  const view = new DebugView();
  const rows = [row(4, { level: "debug", phase: "before" }), row(3, { level: "debug", phase: "after" }),
    row(2, { level: "error", phase: "unknown-chip" }), row(1)];
  const info = view.summarize(rows, "info");
  assert.equal(info.counts.total, 2);
  assert.equal(info.counts.before, 1);
  assert.equal(info.counts.after, 1);
  assert.equal(view.summarize(rows, "debug").counts.total, 4);
  assert.deepEqual(view.select(rows, { ...filters, level: "debug", phase: "before" }), [rows[0]]);
  assert.deepEqual(view.select(rows, { ...filters, level: "error" }), [rows[2]]);
});
