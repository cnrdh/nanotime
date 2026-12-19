import assert from "node:assert/strict";
import { test } from "node:test";
import type { Starter } from "../../server/types.ts";
import type { SprintClassResult, SprintHeatResult, SprintRow } from "../../server/timing/sprint.ts";
import { filterSprintResults } from "./sprint_filter.ts";
import { buildGeoOrgIndex, GEO_UNKNOWN } from "./geo_filter.ts";

const athlete = (id: string, bib: number, gender: "m" | "f", club = "Club A"): Starter => ({
  id, bib, gn: "Skier", fn: id, gender, club, cat: gender === "m" ? "Menn junior" : "Kvinner junior", group: "1.2 km", tags: [`hex:${id}`], startplanned: "12:00:00",
});
const starters = [athlete("one", 301, "m"), athlete("three", 303, "m", "Club B"), athlete("woman", 401, "f")];
const row = (a: Starter, bib: number, place: number, qualification: "Q" | "q"): SprintRow => ({ athlete: { ...a, bib }, place, qualification, status: "FIN", result: null });
const heat = (id: string, rows: SprintRow[]): SprintHeatResult => ({
  heat: { id, round: "quarterfinal", number: 1, plannedStart: "14:00:00", end: "14:05:00", entries: [] }, gunNs: 1n, rows, complete: true, issues: [],
});
const classes: SprintClassResult[] = [
  { cat: "Menn junior", heats: [heat("m", [row(starters[0], 701, 1, "Q"), row(starters[1], 713, 3, "q")]), { ...heat("sf", []), heat: { ...heat("sf", []).heat, round: "semifinal" } }], qualifications: [] },
  { cat: "Kvinner junior", heats: [heat("f", [row(starters[2], 801, 1, "Q")])], qualifications: [] },
];

test("sprint gender/class/distance filters keep only matching classes and their unassigned later rounds", () => {
  const men = filterSprintResults(classes, starters, { gender: "m" });
  assert.deepEqual(men.map(c => c.cat), ["Menn junior"]);
  assert.equal(men[0].heats.length, 2);
  assert.deepEqual(filterSprintResults(classes, starters, { gender: "f" }).map(c => c.cat), ["Kvinner junior"]);
  assert.equal(filterSprintResults(classes, starters, { cat: "Menn junior", gender: "f" }).length, 0);
  assert.equal(filterSprintResults(classes, starters, { group: "5 km" }).length, 0);
});

test("sprint search uses heat bibs and preserves original place and qualification", () => {
  const selected = filterSprintResults(classes, starters, { query: "713" });
  assert.equal(selected.length, 1);
  assert.equal(selected[0].heats.length, 1);
  assert.equal(selected[0].heats[0].rows.length, 1);
  assert.equal(selected[0].heats[0].rows[0].place, 3);
  assert.equal(selected[0].heats[0].rows[0].qualification, "q");
  assert.equal(filterSprintResults(classes, starters, { query: "303" }).length, 0);
  assert.equal(classes[0].heats[0].rows.length, 2, "filtering must not mutate race state");
});

test("sprint affiliation/place filters and podium use full-field ranks", () => {
  const index = buildGeoOrgIndex([{ name: "Club B", adm1: "Troms", adm2: "Tromsø" }]);
  assert.equal(filterSprintResults(classes, starters, { geo: { club: "Club B", municipality: "Tromsø" } }, index)[0].heats[0].rows[0].athlete.bib, 713);
  assert.equal(filterSprintResults(classes, starters, { geo: { municipality: GEO_UNKNOWN } }, index)[0].heats[0].rows[0].athlete.bib, 701);
  assert.equal(filterSprintResults(classes, starters, { query: "713" }, index, 2).length, 0);
  assert.equal(filterSprintResults(classes, starters, { query: "713" }, index, 3)[0].heats[0].rows[0].place, 3);
});
