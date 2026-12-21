import "../helpers/temporal_polyfill.ts";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { D1Storage } from "../storage/d1.ts";
import { InMemoryStorage } from "../storage/memory.ts";
import { SqliteStorage } from "../storage/sqlite.ts";
import { createMockD1Database } from "../storage/testing/mock_d1.ts";
import type { Race, Starter } from "../types.ts";
import {
  backfillAllRacesToRegistry,
  backfillStorageToRegistry,
  mergeGlobalAthletes,
  resolveCanonicalGlobalAthlete,
  splitAthleteRaceLink,
  syncRaceToRegistry,
  syncStarterToRegistry,
} from "./athlete_registry.ts";

const migrationsDir = new URL("../migrations/", import.meta.url);
const migrationSchema = readdirSync(migrationsDir)
  .filter((f) => f.endsWith(".sql"))
  .sort()
  .map((f) => readFileSync(new URL(f, migrationsDir), "utf8"))
  .join("\n");

function makeRace(id: string, opts: { public?: boolean; name?: string } = {}): Race {
  return {
    id,
    name: opts.name ?? `Race ${id}`,
    public: opts.public ?? true,
    where: { venue: { name: "Storelva" } },
    orgs: [{ id: "org_kvaloysletta", name: "Kvaløysletta Skilag", country: "NO" }],
    active: {
      from: Temporal.ZonedDateTime.from("2026-02-10T10:00:00+01:00[Europe/Oslo]"),
      until: Temporal.ZonedDateTime.from("2026-02-10T16:00:00+01:00[Europe/Oslo]"),
      timeZone: "Europe/Oslo",
    },
    timers: [],
    groups: [],
    categories: [],
  };
}

describe("athlete_registry", () => {
  it("assigns ULIDs idempotently across repeated syncs and preserves Starter.id", async () => {
    const storage = new InMemoryStorage();
    const race = makeRace("eq-race-1");
    const starters: Starter[] = [
      {
        id: "688005",
        bib: 12,
        gn: "Birk",
        fn: "Helgeland",
        gender: "n",
        club: "Kvaløysletta Skilag",
        tags: ["4348504"],
        tag1: "4348504",
        tag2: "105",
        cat: "G18",
      },
      {
        id: "01unknownbib00000000000001",
        bib: 999,
        gn: "Unknown",
        fn: "Bib",
        gender: "n",
        cat: "",
        unknownBib: true,
        tags: [],
      },
      {
        id: "01emptyname000000000000001",
        bib: 998,
        gn: "   ",
        fn: "",
        gender: "n",
        cat: "",
        tags: [],
      },
    ];

    await storage.saveRace(race);
    await storage.saveRaceAthletes(race.id, starters);

    const single1 = await syncStarterToRegistry(storage, race.id, starters[0]);
    assert.ok(single1);
    assert.equal(single1.createdAthlete, true);
    assert.equal(single1.createdLink, true);
    assert.match(single1.athlete.ulid, /^[0-9a-hjkmnp-tv-z]{26}$/);
    assert.deepEqual(single1.link.tags, ["4348504", "105"]);
    assert.equal(await syncStarterToRegistry(storage, race.id, starters[1]), null);
    assert.equal(await syncStarterToRegistry(storage, race.id, starters[2]), null);

    // Re-run via syncRaceToRegistry and backfillAllRacesToRegistry
    const raceStats = await syncRaceToRegistry(race, starters, storage);
    assert.equal(raceStats.athletesCreated, 0);
    assert.equal(raceStats.linksCreated, 0);
    assert.equal(raceStats.skipped, 2);

    const backfillStats = await backfillAllRacesToRegistry(storage);
    assert.equal(backfillStats.racesProcessed, 1);
    assert.equal(backfillStats.athletesCreated, 0);
    assert.equal(backfillStats.linksCreated, 0);
    assert.equal(backfillStats.skipped, 2);

    const allAthletes = await storage.listGlobalAthletes();
    assert.equal(allAthletes.length, 1);
    assert.equal(allAthletes[0].ulid, single1.athlete.ulid);

    // Starter.id in race_athletes remains untouched
    const savedStarters = await storage.listRaceAthletes(race.id);
    assert.deepEqual(
      savedStarters.map((s) => s.id),
      [
        "01emptyname000000000000001",
        "01unknownbib00000000000001",
        "688005",
      ],
    );
  });

  it("unifies Birk Helgeland across EQ (688005) and private NSF race (8466964), enriching missing metadata", async () => {
    const storage = new SqliteStorage(":memory:");
    try {
      const eqRace = makeRace("eq-tromso-2026", { public: true, name: "EQ Tromsø" });
      const nsfPrivateRace = makeRace("01m9zqa0b2t4059d5ynjw670w1", {
        public: false,
        name: "NSF Private Race",
      });

      const eqStarter: Starter = {
        id: "688005",
        bib: 41,
        gn: "Birk",
        fn: "Helgeland",
        gender: "n", // neutral in older EQ import
        club: "Kvaløysletta Skilag",
        tags: ["4348504"],
        cat: "M 18",
      };
      const nsfStarter: Starter = {
        id: "8466964",
        bib: 7,
        gn: "Birk",
        fn: "Helgeland",
        gender: "m",
        year: 2008,
        club: "Kvaløysletta skilag",
        country: "NOR",
        tags: ["4348504"],
        cat: "M 18 år",
      };

      await storage.saveRace(eqRace);
      await storage.saveRaceAthletes(eqRace.id, [eqStarter]);
      await storage.saveRace(nsfPrivateRace);
      await storage.saveRaceAthletes(nsfPrivateRace.id, [nsfStarter]);

      await backfillAllRacesToRegistry(storage);

      const globals = await storage.listGlobalAthletes();
      assert.equal(globals.length, 1);
      const birk = globals[0];
      assert.equal(birk.canonicalName, "Birk Helgeland");
      assert.equal(birk.birthYear, 2008);
      assert.equal(birk.gender, "m");
      assert.equal(birk.country, "NOR");

      const links = await storage.listAthleteRaceLinksByUlid(birk.ulid);
      assert.equal(links.length, 2);
      assert.deepEqual(
        links.map((l) => [l.raceId, l.localAthleteId]),
        [
          ["01m9zqa0b2t4059d5ynjw670w1", "8466964"],
          ["eq-tromso-2026", "688005"],
        ],
      );

      // Local Starter.id values remain completely untouched
      assert.equal((await storage.getRaceAthlete(eqRace.id, "688005"))?.id, "688005");
      assert.equal(
        (await storage.getRaceAthlete(nsfPrivateRace.id, "8466964"))?.id,
        "8466964",
      );
    } finally {
      await storage.close();
    }
  });

  it("syncs multiple separate race databases idempotently into one shared registry", async () => {
    const db1 = new SqliteStorage(":memory:");
    const db2 = new SqliteStorage(":memory:");
    const registry = new SqliteStorage(":memory:");
    try {
      const r1 = makeRace("db1_race");
      const r2 = makeRace("db2_race");
      await db1.saveRace(r1);
      await db1.saveRaceAthletes(r1.id, [
        {
          id: "688005",
          bib: 1,
          gn: "Birk",
          fn: "Helgeland",
          gender: "m",
          club: "Kvaløysletta Skilag",
          tags: ["4348504"],
          cat: "M",
        },
      ]);

      await db2.saveRace(r2);
      await db2.saveRaceAthletes(r2.id, [
        {
          id: "8466964",
          bib: 2,
          gn: "Birk",
          fn: "Helgeland",
          gender: "m",
          year: 2008,
          club: "Kvaloysletta Skilag",
          tags: ["4348504"],
          cat: "M",
        },
      ]);

      const stats1 = await backfillStorageToRegistry(db1, registry);
      assert.equal(stats1.athletesCreated, 1);
      assert.equal(stats1.linksCreated, 1);

      const stats2 = await backfillStorageToRegistry(db2, registry);
      assert.equal(stats2.athletesCreated, 0);
      assert.equal(stats2.athletesUpdated, 1);
      assert.equal(stats2.linksCreated, 1);

      // Repeat backfills from both DBs must be pure no-ops
      const repeat1 = await backfillStorageToRegistry(db1, registry);
      const repeat2 = await backfillStorageToRegistry(db2, registry);
      assert.equal(repeat1.athletesCreated, 0);
      assert.equal(repeat1.linksCreated, 0);
      assert.equal(repeat2.athletesCreated, 0);
      assert.equal(repeat2.linksCreated, 0);

      const all = await registry.listGlobalAthletes();
      assert.equal(all.length, 1);
      assert.equal(all[0].birthYear, 2008);
      assert.equal((await registry.listAthleteRaceLinksByUlid(all[0].ulid)).length, 2);
    } finally {
      await db1.close();
      await db2.close();
      await registry.close();
    }
  });

  it("disambiguates identical names representing distinct athletes", async () => {
    const storage = new InMemoryStorage();
    const race1 = makeRace("race_disambig_1");
    const race2 = makeRace("race_disambig_2");

    // 1. Same name + different clubs (only a short 3-digit club rental tag, not a personal 5+ digit tag)
    const r1 = await syncStarterToRegistry(storage, race1.id, {
      id: "ext-101",
      bib: 1,
      gn: "Ola",
      fn: "Nordmann",
      gender: "m",
      club: "Tromsø Skiklubb",
      tags: ["101"],
      cat: "M",
    });
    const r2 = await syncStarterToRegistry(storage, race2.id, {
      id: "ext-202",
      bib: 2,
      gn: "Ola",
      fn: "Nordmann",
      gender: "m",
      club: "Kvaløysletta Skilag",
      tags: ["101"],
      cat: "M",
    });
    assert.ok(r1 && r2);
    assert.notEqual(r1.athlete.ulid, r2.athlete.ulid);

    // 2. Same name + same club + different birthYear -> distinct ULIDs
    const y1 = await syncStarterToRegistry(storage, race1.id, {
      id: "ext-301",
      bib: 3,
      gn: "Erik",
      fn: "Hansen",
      gender: "m",
      year: 2005,
      club: "Alta IF",
      tags: [],
      cat: "M",
    });
    const y2 = await syncStarterToRegistry(storage, race2.id, {
      id: "ext-302",
      bib: 4,
      gn: "Erik",
      fn: "Hansen",
      gender: "m",
      year: 1978,
      club: "Alta IF",
      tags: [],
      cat: "M",
    });
    assert.ok(y1 && y2);
    assert.notEqual(y1.athlete.ulid, y2.athlete.ulid);

    // 3. Same name + different definite gender -> distinct ULIDs
    const g1 = await syncStarterToRegistry(storage, race1.id, {
      id: "ext-401",
      bib: 5,
      gn: "Kim",
      fn: "Solberg",
      gender: "f",
      club: "Bodø SK",
      tags: [],
      cat: "K",
    });
    const g2 = await syncStarterToRegistry(storage, race2.id, {
      id: "ext-402",
      bib: 6,
      gn: "Kim",
      fn: "Solberg",
      gender: "m",
      club: "Bodø SK",
      tags: [],
      cat: "M",
    });
    assert.ok(g1 && g2);
    assert.notEqual(g1.athlete.ulid, g2.athlete.ulid);
  });

  it("supports mergeGlobalAthletes (with mergedIntoUlid + binding dedup) and splitAthleteRaceLink", async () => {
    const storage = new InMemoryStorage();
    const r1 = makeRace("merge_race_1");
    const r2 = makeRace("merge_race_2");
    await storage.saveRace(r1);
    await storage.saveRace(r2);

    const a1 = await syncStarterToRegistry(storage, r1.id, {
      id: "local-1",
      bib: 10,
      gn: "Birk",
      fn: "Helgeland",
      gender: "n",
      club: "Kvaløysletta Skilag",
      tags: [],
      cat: "M",
    });
    const a2 = await syncStarterToRegistry(storage, r2.id, {
      id: "local-2",
      bib: 20,
      gn: "Birk",
      fn: "Helgeland",
      gender: "m",
      year: 2008,
      club: "Bardufoss OIF",
      country: "NOR",
      tags: [],
      cat: "M",
    });
    assert.ok(a1 && a2);
    assert.notEqual(a1.athlete.ulid, a2.athlete.ulid);

    // Add overlapping and distinct bindings before merge
    await storage.saveExternalBinding({
      id: "b_src_approved",
      athleteUlid: a2.athlete.ulid,
      provider: "google",
      externalId: "g-birk",
      status: "approved",
      createdAt: "2026-12-21T10:00:00Z",
      updatedAt: "2026-12-21T10:00:00Z",
    });
    await storage.saveExternalBinding({
      id: "b_tgt_pending",
      athleteUlid: a1.athlete.ulid,
      provider: "google",
      externalId: "g-birk",
      status: "pending",
      createdAt: "2026-12-21T09:00:00Z",
      updatedAt: "2026-12-21T09:00:00Z",
    });
    await storage.saveExternalBinding({
      id: "b_src_fis",
      athleteUlid: a2.athlete.ulid,
      provider: "fis",
      externalId: "3421234",
      status: "pending",
      createdAt: "2026-12-21T10:05:00Z",
      updatedAt: "2026-12-21T10:05:00Z",
    });

    const mergeRes = await mergeGlobalAthletes(
      storage,
      a2.athlete.ulid,
      a1.athlete.ulid,
    );
    assert.equal(mergeRes.merged, true);
    assert.equal(mergeRes.linksReassigned, 1);
    assert.equal(mergeRes.bindingsReassigned, 2);
    assert.equal(mergeRes.source.mergedIntoUlid, a1.athlete.ulid);
    assert.equal(mergeRes.target.birthYear, 2008);
    assert.equal(mergeRes.target.gender, "m");
    assert.equal(mergeRes.target.country, "NOR");

    // Canonical resolution follows mergedIntoUlid
    const resolved = await resolveCanonicalGlobalAthlete(storage, a2.athlete.ulid);
    assert.equal(resolved?.ulid, a1.athlete.ulid);

    // Deduplicated bindings: approved google binding won over pending
    const targetBindings = await storage.listExternalBindings({
      athleteUlid: a1.athlete.ulid,
    });
    assert.deepEqual(
      targetBindings.map((b) => [b.id, b.provider, b.status]),
      [
        ["b_src_fis", "fis", "pending"],
        ["b_src_approved", "google", "approved"],
      ],
    );

    // Re-syncing starter from r2 keeps it linked to canonical target ULID
    const resynced = await syncStarterToRegistry(storage, r2.id, {
      id: "local-2",
      bib: 20,
      gn: "Birk",
      fn: "Helgeland",
      gender: "m",
      year: 2008,
      club: "Bardufoss OIF",
      country: "NOR",
      tags: [],
      cat: "M",
    });
    assert.equal(resynced?.athlete.ulid, a1.athlete.ulid);

    // Split local-2 back out into a fresh ULID
    const splitNew = await splitAthleteRaceLink(storage, {
      ulid: a1.athlete.ulid,
      raceId: r2.id,
      localAthleteId: "local-2",
    });
    assert.equal(splitNew.createdNewAthlete, true);
    assert.notEqual(splitNew.athlete.ulid, a1.athlete.ulid);
    assert.equal(splitNew.athlete.birthYear, 2008);
    assert.equal(splitNew.athlete.club, "Bardufoss OIF");
    assert.equal(splitNew.link.source, "split");
    assert.equal(splitNew.link.matchConfidence, "manual");
    assert.equal(
      (await storage.listAthleteRaceLinksByUlid(a1.athlete.ulid)).length,
      1,
    );

    // Split/reassign into an explicit target ULID
    const splitTarget = await splitAthleteRaceLink(storage, {
      ulid: splitNew.athlete.ulid,
      raceId: r2.id,
      localAthleteId: "local-2",
      targetUlid: a1.athlete.ulid,
    });
    assert.equal(splitTarget.createdNewAthlete, false);
    assert.equal(splitTarget.athlete.ulid, a1.athlete.ulid);
    assert.equal(
      (await storage.listAthleteRaceLinksByUlid(a1.athlete.ulid)).length,
      2,
    );
  });

  it("keeps D1 query count strictly bounded (<= 50 calls) on a 533-starter race", async () => {
    const mock = createMockD1Database(migrationSchema);
    try {
      const storage = new D1Storage(mock.db);
      const race = makeRace("d1-budget-race");
      await storage.saveRace(race);

      const starters: Starter[] = Array.from({ length: 533 }, (_, i) => ({
        id: String(700000 + i),
        bib: i + 1,
        gn: `Athlete${i}`,
        fn: `Runner${i % 17}`,
        gender: i % 2 === 0 ? "m" : "f",
        year: 1990 + (i % 20),
        club: `Club ${i % 12}`,
        tags: [String(4300000 + i)],
        cat: "Senior",
      }));

      mock.metrics.calls = 0;
      const firstStats = await syncRaceToRegistry(race, starters, storage);
      const initialCalls = mock.metrics.calls;
      assert.equal(firstStats.athletesCreated, 533);
      assert.equal(firstStats.linksCreated, 533);
      assert.ok(
        initialCalls <= 50,
        `Expected D1 query calls <= 50 on initial 533-starter sync, got ${initialCalls}`,
      );

      // Idempotent second run should do minimal read-only queries
      mock.metrics.calls = 0;
      const secondStats = await syncRaceToRegistry(race, starters, storage);
      const repeatCalls = mock.metrics.calls;
      assert.equal(secondStats.athletesCreated, 0);
      assert.equal(secondStats.linksCreated, 0);
      assert.ok(
        repeatCalls <= 10,
        `Expected D1 query calls <= 10 on idempotent repeat sync, got ${repeatCalls}`,
      );
    } finally {
      mock.close();
    }
  });

  it("prevents intra-batch false merge when an earlier linked starter enriches missing birthYear/gender", async () => {
    const storage = new InMemoryStorage();
    const race = makeRace("intra-batch-conflict");
    await storage.saveRace(race);

    const existingUlid = "01intrabatch00000000000001";
    const now = Temporal.Now.instant().toString();
    await storage.saveGlobalAthlete({
      ulid: existingUlid,
      canonicalName: "Sander Solberg",
      gn: "Sander",
      fn: "Solberg",
      normalizedName: "sander solberg",
      club: "Tromsø SK",
      createdAt: now,
      updatedAt: now,
    });
    await storage.saveAthleteRaceLink({
      raceId: race.id,
      localAthleteId: "s1",
      athleteUlid: existingUlid,
      source: "auto",
      matchConfidence: "new",
      gn: "Sander",
      fn: "Solberg",
      club: "Tromsø SK",
      createdAt: now,
      updatedAt: now,
    });

    const starters: Starter[] = [
      {
        id: "s1",
        bib: 1,
        gn: "Sander",
        fn: "Solberg",
        gender: "m",
        year: 2004,
        club: "Tromsø SK",
        tags: [],
        cat: "M 22",
      },
      {
        id: "s2",
        bib: 2,
        gn: "Sander",
        fn: "Solberg",
        gender: "f",
        year: 2008,
        club: "Tromsø SK",
        tags: [],
        cat: "K 18",
      },
    ];

    const stats = await syncRaceToRegistry(race, starters, storage);
    assert.equal(stats.athletesUpdated, 1);
    assert.equal(stats.athletesCreated, 1);

    const link1 = await storage.getAthleteRaceLink(race.id, "s1");
    const link2 = await storage.getAthleteRaceLink(race.id, "s2");
    assert.ok(link1 && link2);
    assert.equal(link1.athleteUlid, existingUlid);
    assert.notEqual(link2.athleteUlid, existingUlid);

    const g1 = await storage.getGlobalAthlete(existingUlid);
    assert.equal(g1?.birthYear, 2004);
    assert.equal(g1?.gender, "m");
  });
});
