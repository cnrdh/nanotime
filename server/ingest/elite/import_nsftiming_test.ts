import "../../helpers/temporal_polyfill.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryStorage } from "../../storage/memory.ts";
import { importNsfTimingRace } from "./import_nsftiming.ts";

const makeMockFetch = (routes: Record<string, unknown>): typeof fetch =>
  (async (input: string | URL | Request) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.href
      : input.url;
    const path = new URL(url).pathname;
    if (!(path in routes)) {
      return new Response("Not Found", { status: 404 });
    }
    return new Response(JSON.stringify(routes[path]), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

const baseRacePayload = {
  Id: "3016",
  Name: "Skandinavisk Cup Trondheim - Fredag",
  Organizer: "Strindheim IL",
  Place: "Granåsen",
  Nation: "NOR",
  FromDate: "2026-12-18T00:00:00",
  ToDate: "2026-12-18T00:00:00",
  Class: {
    "c1_3016": {
      ID: "c1_3016",
      Name: "Menn junior",
      Gender: "M",
      FreeTextDistance: "10 km",
      Level: {
        "l1_3016": { ID: "l1_3016", CourseID: "k1_3016" },
      },
    },
  },
  Courses: [
    {
      ID: "k1_3016",
      Name: "10 km",
      Intermediates: [
        { ID: "i1_3016", Name: "Mål", Ipos: 1, Distance: 10000, IsFinnish: true, IsVisible: true },
      ],
    },
  ],
};

test("importNsfTimingRace preserves existing athlete tags, race.timing, and Emit timers on re-import", async () => {
  const storage = new InMemoryStorage();
  const raceId = "01m9zqa0b2t4059d5ynjw670w1";

  // 1. Initial import before startlist draw (no bibs, no start times, no chips)
  await importNsfTimingRace({
    nsfId: 3016,
    apiKey: "test-key",
    storage,
    raceId,
    fetchFn: makeMockFetch({
      "/api/livePG/GetRace/3016": baseRacePayload,
      "/api/livePG/GetAthletes/3016": [
        {
          ID: "a1_3016",
          TaId: "8466964",
          FirstName: "Birk",
          LastName: "Helgeland",
          Club: "Kvaløysletta Skilag",
          Nation: "NOR",
          Birth: "2008-01-01T00:00:00",
          Gender: "F",
          Chipno: [],
        },
        {
          ID: "a2_3016",
          TaId: "9999999",
          FirstName: "Ola",
          LastName: "Nordmann",
          Club: "Strindheim IL",
          Nation: "NOR",
          Birth: "2008-01-01T00:00:00",
          Gender: "F",
          Chipno: [],
        },
      ],
      "/api/livePG/GetAthleteLevels/3016": [
        {
          ID: "al1_3016",
          ClassID: "c1_3016",
          AthleteID: "a1_3016",
          Startno: 0,
          StartTime: "0001-01-01T00:00:00",
          Status: 1, // Entried -> should NOT map to DNS
        },
        {
          ID: "al2_3016",
          ClassID: "c1_3016",
          AthleteID: "a2_3016",
          Startno: 0,
          StartTime: "0001-01-01T00:00:00",
          Status: 102, // DNS
        },
      ],
      "/api/livePG/GetTimes/3016": {},
    }),
  });

  // Verify Status: 1 = active (undefined), Status: 102 = DNS
  const initialAthletes = await storage.listRaceAthletes(raceId);
  const birk0 = initialAthletes.find((a) => a.id === "8466964");
  const ola0 = initialAthletes.find((a) => a.id === "9999999");
  assert.ok(birk0);
  assert.ok(ola0);
  assert.strictEqual(birk0.status, undefined);
  assert.strictEqual(birk0.gender, "m");
  assert.strictEqual(ola0.status, "DNS");

  // Enrich Birk & Ola with EQ-discovered tags + add Emit station & timing config
  await storage.saveRaceAthlete(raceId, { ...birk0, tags: ["4348504", "4000001"] });
  await storage.saveRaceAthlete(raceId, { ...ola0, tags: ["4111111"] });
  const race0 = await storage.getRace(raceId);
  assert.ok(race0);
  await storage.saveRace({
    ...race0,
    timing: { resolutionMs: 100 },
    timers: [
      ...(race0.timers ?? []),
      {
        id: "876400206",
        type: "emit",
        name: "Nedkjøring",
        serial: 876400206,
        code: 70,
        role: "pass",
        via: "https://api.emit.se/v1",
      },
    ],
  });

  // 2. Re-import after startlist draw (bibs + start times added; Birk still has Chipno: [], Ola gets a new chip)
  await importNsfTimingRace({
    nsfId: 3016,
    apiKey: "test-key",
    storage,
    raceId,
    fetchFn: makeMockFetch({
      "/api/livePG/GetRace/3016": baseRacePayload,
      "/api/livePG/GetAthletes/3016": [
        {
          ID: "a1_3016",
          TaId: "8466964",
          FirstName: "Birk",
          LastName: "Helgeland",
          Club: "Kvaløysletta Skilag",
          Nation: "NOR",
          Birth: "2008-01-01T00:00:00",
          Gender: "F",
          Chipno: [],
        },
        {
          ID: "a2_3016",
          TaId: "9999999",
          FirstName: "Ola",
          LastName: "Nordmann",
          Club: "Strindheim IL",
          Nation: "NOR",
          Birth: "2008-01-01T00:00:00",
          Gender: "F",
          Chipno: ["4222222", "4111111"],
        },
      ],
      "/api/livePG/GetAthleteLevels/3016": [
        {
          ID: "al1_3016",
          ClassID: "c1_3016",
          AthleteID: "a1_3016",
          Startno: 42,
          StartTime: "2026-12-18T10:21:00",
          Status: 1,
        },
        {
          ID: "al2_3016",
          ClassID: "c1_3016",
          AthleteID: "a2_3016",
          Startno: 43,
          StartTime: "2026-12-18T10:21:30",
          Status: 1,
        },
      ],
      "/api/livePG/GetTimes/3016": {},
    }),
  });

  const updatedAthletes = await storage.listRaceAthletes(raceId);
  const birk1 = updatedAthletes.find((a) => a.id === "8466964");
  const ola1 = updatedAthletes.find((a) => a.id === "9999999");
  assert.ok(birk1);
  assert.ok(ola1);

  assert.strictEqual(birk1.bib, 42);
  assert.strictEqual(birk1.startplanned, "10:21:00");
  assert.deepStrictEqual(birk1.tags, ["4348504", "4000001"]);

  assert.strictEqual(ola1.bib, 43);
  assert.strictEqual(ola1.startplanned, "10:21:30");
  assert.strictEqual(ola1.status, undefined);
  assert.deepStrictEqual(ola1.tags, ["4222222", "4111111"]);

  const race1 = await storage.getRace(raceId);
  assert.ok(race1);
  assert.deepStrictEqual(race1.timing, { resolutionMs: 100 });
  assert.ok(
    race1.timers?.some((t) => t.type === "emit" && t.id === "876400206"),
    "Emit station timer should be preserved across NSF re-import",
  );
});
