import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  applyGeoFilter,
  buildGeoOptions,
  buildGeoOrgIndex,
  loadClubPlaceIndex,
  GEO_UNKNOWN,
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
  it("loads club geography for both place options and actual filtering", async () => {
    const places = await loadClubPlaceIndex();
    const racers = [mk("a", "Kvaløysletta Skilag", "NOR"), mk("b", "Bardu IL", "NOR"), mk("c", "Unknown club", "NOR")];
    assert.deepEqual(applyGeoFilter(racers, { county: "Troms" }, places).map(a => a.id), ["a", "b"]);
    assert.deepEqual(applyGeoFilter(racers, { municipality: "Tromsø" }, places).map(a => a.id), ["a"]);
    assert.equal(buildGeoOptions(racers, {}, places).municipality.find(o => o.value === "Bardu")?.count, 1);
  });

  it("resolves unambiguous club abbreviations, without guessing ambiguous or unknown clubs", () => {
    const places = buildGeoOrgIndex([
      { name: "Varden Meråker Idrettslag", adm1: "Trøndelag", adm2: "Meråker" },
      { name: "IL Same", adm1: "A", adm2: "A" },
      { name: "Same IL", adm1: "B", adm2: "B" },
    ]);
    const racers = [mk("a", "IL Varden Meråker", "NOR"), mk("b", "Same Idrettslag", "NOR"), mk("c", "Varden", "NOR")];
    assert.deepEqual(applyGeoFilter(racers, { municipality: "Meråker" }, places).map(a => a.id), ["a"]);
    assert.equal(applyGeoFilter(racers, { county: "A" }, places).length, 0);
    assert.equal(applyGeoFilter(racers, { county: "B" }, places).length, 0);
  });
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
      GEO_UNKNOWN,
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


it("missing place values have explicit labels, counts and URL-persistent filters", () => {
  const racers = [...athletes, mk("missing", "", "  ")];
  const options = buildGeoOptions(racers, {}, index, "nb");
  assert.deepEqual(options.county.find(o => o.value === GEO_UNKNOWN), {
    dimension: "county", value: GEO_UNKNOWN, label: "Uten fylke", count: 2,
  });
  assert.equal(options.country.find(o => o.value === GEO_UNKNOWN)?.label, "Uten land");
  assert.equal(options.municipality.find(o => o.value === GEO_UNKNOWN)?.label, "Uten kommune");
  assert.deepEqual(applyGeoFilter(racers, { county: GEO_UNKNOWN }, index).map(a => a.id), ["d", "missing"]);
  assert.deepEqual(applyGeoFilter(racers, { country: "SWE", county: GEO_UNKNOWN }, index).map(a => a.id), ["d"]);
  assert.deepEqual(applyGeoFilter(racers, { country: GEO_UNKNOWN }, index).map(a => a.id), ["missing"]);
  assert.equal(buildGeoOptions(racers, { county: GEO_UNKNOWN }, index).club[0].value, "Djurgården");
  const filter = { county: GEO_UNKNOWN, municipality: GEO_UNKNOWN };
  assert.deepEqual(parseGeoFilter(serializeGeoFilter(filter)), filter);
  assert.equal(applyGeoFilter(racers, {}, index).length, 5);
});


it("missing clubs and teams are independently selectable and preserve other filters", () => {
  const racers = [...athletes, mk("missing", "", "NOR")];
  const options = buildGeoOptions(racers, {}, index, "nb");
  assert.equal(options.club.find(o => o.value === GEO_UNKNOWN)?.label, "Uten klubb");
  assert.equal(options.club.find(o => o.value === GEO_UNKNOWN)?.count, 1);
  assert.equal(options.team.find(o => o.value === GEO_UNKNOWN)?.label, "Uten lag");
  assert.equal(options.team.find(o => o.value === GEO_UNKNOWN)?.count, 3);
  assert.deepEqual(applyGeoFilter(racers, { club: GEO_UNKNOWN }, index).map(a => a.id), ["missing"]);
  assert.deepEqual(applyGeoFilter(racers, { team: GEO_UNKNOWN, county: "Troms" }, index).map(a => a.id), ["b"]);
  const filter = { club: GEO_UNKNOWN, team: GEO_UNKNOWN };
  assert.deepEqual(parseGeoFilter(serializeGeoFilter(filter)), filter);
  assert.deepEqual(applyGeoFilter(racers, filter, index).map(a => a.id), ["missing"]);
});
