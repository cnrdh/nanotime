import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  applyGeoFilter,
  buildGeoOptions,
  buildGeoOrgIndex,
  parseGeoFilter,
  searchGeoOptions,
  serializeGeoFilter,
} from "./geo_filter.ts";
import type { Starter } from "t0/server/types.ts";

const mk = (
  id: string,
  club: string,
  country: string,
  team?: string,
): Starter => ({
  id,
  gn: id,
  fn: "X",
  gender: "m",
  cat: "M Senior",
  startplanned: "10:00:00",
  tags: [],
  club,
  country,
  ...(team ? { team } : {}),
});

const index = buildGeoOrgIndex([
  { name: "Tromsø IL", adm1: "Troms", adm2: "Tromsø" },
  { name: "Kvaløysletta Skilag", adm1: "Troms", adm2: "Tromsø" },
  { name: "Lierne IL", adm1: "Trøndelag", adm2: "Lierne" },
]);

const athletes: Starter[] = [
  mk("a", "Tromsø IL", "NOR", "Team A"),
  mk("b", "Kvaløysletta Skilag", "NOR"),
  mk("c", "Lierne IL", "NOR", "Team A"),
  mk("d", "Djurgården", "SWE"),
];

describe("geo_filter", () => {
  it("filters on each dimension, combining with AND", () => {
    assert.deepEqual(
      applyGeoFilter(athletes, { country: "SWE" }, index).map((a) => a.id),
      ["d"],
    );
    assert.deepEqual(
      applyGeoFilter(athletes, { county: "Troms" }, index).map((a) => a.id),
      ["a", "b"],
    );
    assert.deepEqual(
      applyGeoFilter(athletes, { municipality: "Lierne" }, index).map((a) =>
        a.id
      ),
      ["c"],
    );
    assert.deepEqual(
      applyGeoFilter(athletes, { team: "Team A", county: "Troms" }, index)
        .map((a) => a.id),
      ["a"],
    );
    assert.equal(applyGeoFilter(athletes, {}, index).length, 4);
  });

  it("builds faceted options that ignore a dimension's own selection", () => {
    const opts = buildGeoOptions(athletes, { county: "Troms" }, index, "nb");
    assert.deepEqual(opts.club.map((o) => o.value).sort(), [
      "Kvaløysletta Skilag",
      "Tromsø IL",
    ]);
    // county options still list every county so the user can switch
    assert.deepEqual(opts.county.map((o) => o.value).sort(), [
      "Troms",
      "Trøndelag",
    ]);
    assert.equal(opts.country.find((o) => o.value === "NOR")?.count, 2);
  });

  it("searches accent-insensitively with prefix matches first", () => {
    const opts = buildGeoOptions(athletes, {}, index, "nb").club;
    assert.equal(searchGeoOptions(opts, "tromso")[0].value, "Tromsø IL");
    assert.equal(searchGeoOptions(opts, "ski")[0].value, "Kvaløysletta Skilag");
    assert.equal(searchGeoOptions(opts, "zzz").length, 0);
    assert.equal(searchGeoOptions(opts, "").length, opts.length);
  });

  it("round-trips URL serialization", () => {
    const f = { country: "NOR", club: "Tromsø IL" };
    assert.deepEqual(parseGeoFilter(serializeGeoFilter(f)), f);
    assert.deepEqual(parseGeoFilter("bogus:1,club"), {});
  });
});
