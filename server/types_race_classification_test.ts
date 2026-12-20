import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import "./helpers/temporal_polyfill.ts";
import { createGetXIdHandler, createRaceGetHandler } from "./api/kv_handlers.ts";
import { createRacelistHandler } from "./api/racelist_handlers.ts";
import {
  parseRaceConfigArgs,
  RACE_CONFIG_JSON_SCHEMA,
  runRaceConfig,
  validateNodeAgainstSchema,
  validateRaceConfigPatch,
} from "./cli/race_config.ts";
import { importNsfTimingRace } from "./ingest/elite/import_nsftiming.ts";
import { raceFromEqEvent } from "./ingest/eq/race_from_eq.ts";
import { InMemoryStorage } from "./storage/memory.ts";
import {
  publishRaceSnapshots,
  type R2BucketLike,
  raceSnapshotKey,
} from "./storage/r2_snapshots.ts";
import { SqliteStorage } from "./storage/sqlite.ts";
import {
  DEFAULT_RACE_DISCIPLINE,
  DEFAULT_RACE_SPORT,
  normalizeRaceDiscipline,
  normalizeRaceSport,
  type Race,
} from "./types.ts";

const makeLegacyRace = (id: string, isToday = false): Race => {
  const now = Temporal.Now.zonedDateTimeISO("Europe/Oslo");
  const from = isToday
    ? now.subtract({ hours: 1 })
    : Temporal.ZonedDateTime.from("2025-12-13T11:00:00+01:00[Europe/Oslo]");
  const until = isToday
    ? now.add({ hours: 3 })
    : Temporal.ZonedDateTime.from("2025-12-13T16:00:00+01:00[Europe/Oslo]");
  return {
    id,
    public: true,
    name: "Legacy Race Without Classification",
    where: { venue: { name: "Storelva" } },
    orgs: [{ id: "org_1", name: "Test IL", country: "NO" }],
    active: { from, until, timeZone: "Europe/Oslo" },
    timers: [],
    categories: [],
  };
};

describe("Race sport & discipline classification", () => {
  it("normalizes missing, blank, non-string values to undefined and trims custom values", () => {
    assert.equal(DEFAULT_RACE_SPORT, "Langrenn");
    assert.equal(DEFAULT_RACE_DISCIPLINE, "Classical");

    assert.equal(normalizeRaceSport(undefined), undefined);
    assert.equal(normalizeRaceSport(null), undefined);
    assert.equal(normalizeRaceSport(""), undefined);
    assert.equal(normalizeRaceSport("   "), undefined);
    assert.equal(normalizeRaceSport(42), undefined);
    assert.equal(normalizeRaceSport("  Skiskyting  "), "Skiskyting");
    assert.equal(normalizeRaceSport("  Langrenn  "), "Langrenn");

    assert.equal(normalizeRaceDiscipline(undefined), undefined);
    assert.equal(normalizeRaceDiscipline(null), undefined);
    assert.equal(normalizeRaceDiscipline(""), undefined);
    assert.equal(normalizeRaceDiscipline(" \t "), undefined);
    assert.equal(normalizeRaceDiscipline({}), undefined);
    assert.equal(normalizeRaceDiscipline("  Freestyle  "), "Freestyle");
    assert.equal(normalizeRaceDiscipline("  Classical  "), "Classical");
  });

  it("omits unset sport & discipline and trims explicit values on GET, list, and R2 meta.json without mutating raw storage", async () => {
    const storage = new InMemoryStorage();
    const pastRace = makeLegacyRace("race_legacy_past", false);
    const todayRace = makeLegacyRace("race_legacy_today", true);
    const blankRace: Race = {
      ...makeLegacyRace("race_blank", false),
      sport: "   ",
      discipline: "",
    };
    const canonicalRace: Race = {
      ...makeLegacyRace("race_canonical", false),
      sport: "  Langrenn  ",
      discipline: "  Classical  ",
    };
    const customRace: Race = {
      ...makeLegacyRace("race_custom", false),
      sport: "Skiskyting",
      discipline: "Sprint",
    };

    await storage.saveRace(pastRace);
    await storage.saveRace(todayRace);
    await storage.saveRace(blankRace);
    await storage.saveRace(canonicalRace);
    await storage.saveRace(customRace);

    const app = new Hono();
    app.get("/api/race/list", createRacelistHandler(storage));
    app.get("/api/race/:id", createRaceGetHandler(storage));

    const xApp = new Hono();
    xApp.get("/race/:id", createGetXIdHandler(storage));

    // createRaceGetHandler keeps unset sport/discipline undefined (and omits keys)
    const getPastRes = await app.request("/api/race/race_legacy_past");
    assert.equal(getPastRes.status, 200);
    const getPastJson = (await getPastRes.json()) as { race: Race };
    assert.equal(getPastJson.race.sport, undefined);
    assert.equal(getPastJson.race.discipline, undefined);
    assert.equal("sport" in getPastJson.race, false);
    assert.equal("discipline" in getPastJson.race, false);

    // Blank values are also omitted rather than fabricated
    const getBlankRes = await app.request("/api/race/race_blank");
    assert.equal(getBlankRes.status, 200);
    const getBlankJson = (await getBlankRes.json()) as { race: Race };
    assert.equal(getBlankJson.race.sport, undefined);
    assert.equal(getBlankJson.race.discipline, undefined);
    assert.equal("sport" in getBlankJson.race, false);
    assert.equal("discipline" in getBlankJson.race, false);

    // Explicit canonical values are trimmed and returned cleanly
    const getCanonicalRes = await app.request("/api/race/race_canonical");
    assert.equal(getCanonicalRes.status, 200);
    const getCanonicalJson = (await getCanonicalRes.json()) as { race: Race };
    assert.equal(getCanonicalJson.race.sport, "Langrenn");
    assert.equal(getCanonicalJson.race.discipline, "Classical");

    const rawPast = await storage.getRace("race_legacy_past");
    assert.equal(rawPast?.sport, undefined);
    assert.equal(rawPast?.discipline, undefined);

    // createGetXIdHandler also omits unset values and preserves explicit ones
    const getXRes = await xApp.request("/race/race_legacy_past");
    assert.equal(getXRes.status, 200);
    const getXJson = (await getXRes.json()) as { race: Race };
    assert.equal(getXJson.race.sport, undefined);
    assert.equal(getXJson.race.discipline, undefined);
    assert.equal("sport" in getXJson.race, false);
    assert.equal("discipline" in getXJson.race, false);

    const getXCustomRes = await xApp.request("/race/race_custom");
    assert.equal(getXCustomRes.status, 200);
    const getXCustomJson = (await getXCustomRes.json()) as { race: Race };
    assert.equal(getXCustomJson.race.sport, "Skiskyting");
    assert.equal(getXCustomJson.race.discipline, "Sprint");

    // GET /api/race/list streams NDJSON omitting unset sport & discipline while keeping explicit ones
    const listRes = await app.request("/api/race/list");
    assert.equal(listRes.status, 200);
    const lines = (await listRes.text())
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Race & { liveMeta?: unknown });
    assert.equal(lines.length, 5);
    const byId = new Map(lines.map((r) => [r.id, r]));
    assert.equal(byId.get("race_legacy_past")?.sport, undefined);
    assert.equal(byId.get("race_legacy_past")?.discipline, undefined);
    assert.equal("sport" in byId.get("race_legacy_past")!, false);
    assert.equal("discipline" in byId.get("race_legacy_past")!, false);
    assert.equal(byId.get("race_legacy_today")?.sport, undefined);
    assert.equal(byId.get("race_legacy_today")?.discipline, undefined);
    assert.ok(byId.get("race_legacy_today")?.liveMeta);
    assert.equal(byId.get("race_blank")?.sport, undefined);
    assert.equal(byId.get("race_blank")?.discipline, undefined);
    assert.equal(byId.get("race_canonical")?.sport, "Langrenn");
    assert.equal(byId.get("race_canonical")?.discipline, "Classical");
    assert.equal(byId.get("race_custom")?.sport, "Skiskyting");
    assert.equal(byId.get("race_custom")?.discipline, "Sprint");

    // R2 meta.json omits unset sport & discipline and preserves explicit ones
    const r2Data = new Map<string, string>();
    const fakeR2: R2BucketLike = {
      async put(key, val) {
        r2Data.set(key, typeof val === "string" ? val : "");
      },
      async get() {
        return null;
      },
    };
    await publishRaceSnapshots(pastRace, storage, fakeR2, { only: ["meta"] });
    const metaPast = JSON.parse(
      r2Data.get(raceSnapshotKey(pastRace.id, "meta"))!,
    ) as { race: Race };
    assert.equal(metaPast.race.sport, undefined);
    assert.equal(metaPast.race.discipline, undefined);
    assert.equal("sport" in metaPast.race, false);
    assert.equal("discipline" in metaPast.race, false);

    await publishRaceSnapshots(canonicalRace, storage, fakeR2, { only: ["meta"] });
    const metaCanonical = JSON.parse(
      r2Data.get(raceSnapshotKey(canonicalRace.id, "meta"))!,
    ) as { race: Race };
    assert.equal(metaCanonical.race.sport, "Langrenn");
    assert.equal(metaCanonical.race.discipline, "Classical");

    await publishRaceSnapshots(customRace, storage, fakeR2, { only: ["meta"] });
    const metaCustom = JSON.parse(
      r2Data.get(raceSnapshotKey(customRace.id, "meta"))!,
    ) as { race: Race };
    assert.equal(metaCustom.race.sport, "Skiskyting");
    assert.equal(metaCustom.race.discipline, "Sprint");
  });

  it("validates sport & discipline in RACE_CONFIG_JSON_SCHEMA (maxLength, minLength, null reset) and CLI runRaceConfig", async () => {
    assert.deepEqual(RACE_CONFIG_JSON_SCHEMA.properties?.sport?.type, [
      "string",
      "null",
    ]);
    assert.equal(RACE_CONFIG_JSON_SCHEMA.properties?.sport?.minLength, 1);
    assert.equal(RACE_CONFIG_JSON_SCHEMA.properties?.sport?.maxLength, 64);
    assert.equal(RACE_CONFIG_JSON_SCHEMA.properties?.sport?.default, undefined);
    assert.deepEqual(RACE_CONFIG_JSON_SCHEMA.properties?.discipline?.type, [
      "string",
      "null",
    ]);
    assert.equal(RACE_CONFIG_JSON_SCHEMA.properties?.discipline?.minLength, 1);
    assert.equal(RACE_CONFIG_JSON_SCHEMA.properties?.discipline?.maxLength, 64);
    assert.equal(RACE_CONFIG_JSON_SCHEMA.properties?.discipline?.default, undefined);

    // Direct schema node maxLength check
    assert.throws(
      () => validateNodeAgainstSchema("x".repeat(65), { type: "string", maxLength: 64 }, "sport"),
      /at most 64 characters/,
    );
    assert.throws(
      () => validateRaceConfigPatch({ sport: "" }, "r1"),
      /non-empty string/,
    );
    assert.throws(
      () => validateRaceConfigPatch({ discipline: "   " }, "r1"),
      /non-empty string/,
    );
    assert.throws(
      () => validateRaceConfigPatch({ discipline: "a".repeat(65) }, "r1"),
      /at most 64 characters/,
    );

    const maxPatch = { sport: "  " + "s".repeat(64) + "  ", discipline: "Freestyle" };
    validateRaceConfigPatch(maxPatch, "r1");
    assert.equal(maxPatch.sport, "s".repeat(64));

    const dir = await mkdtemp(join(tmpdir(), "nanotime_cfg_cls_"));
    const dbPath = join(dir, "test.db");
    try {
      const s = new SqliteStorage(dbPath);
      await s.saveRace(makeLegacyRace("cfg-cls-1"));
      await s.close();

      // Inspect output omits unset sport & discipline instead of fabricating Langrenn/Classical
      const inspectUnsetLines: string[] = [];
      await runRaceConfig(
        parseRaceConfigArgs(["cfg-cls-1", "--sqlite", dbPath]),
        { log: (line) => inspectUnsetLines.push(line) },
      );
      assert.equal(inspectUnsetLines.some((l) => l.includes("Sport:")), false);
      assert.equal(inspectUnsetLines.some((l) => l.includes("Discipline:")), false);

      await runRaceConfig(
        parseRaceConfigArgs([
          "cfg-cls-1",
          "--sqlite",
          dbPath,
          "--set",
          "sport=Langrenn",
          "--set",
          "discipline=Classical",
        ]),
        { log: () => {} },
      );

      const inspectSetLines: string[] = [];
      await runRaceConfig(
        parseRaceConfigArgs(["cfg-cls-1", "--sqlite", dbPath]),
        { log: (line) => inspectSetLines.push(line) },
      );
      assert.ok(inspectSetLines.some((l) => l.includes("Sport:") && l.includes("Langrenn")));
      assert.ok(inspectSetLines.some((l) => l.includes("Discipline:") && l.includes("Classical")));

      await runRaceConfig(
        parseRaceConfigArgs([
          "cfg-cls-1",
          "--sqlite",
          dbPath,
          "--set",
          "sport=Rulleski",
          "--set",
          "discipline=Freestyle",
        ]),
        { log: () => {} },
      );

      const s2 = new SqliteStorage(dbPath);
      const afterSet = await s2.getRace("cfg-cls-1");
      assert.equal(afterSet?.sport, "Rulleski");
      assert.equal(afterSet?.discipline, "Freestyle");
      await s2.close();

      // RFC 7396 null resets/deletes keys
      await runRaceConfig(
        parseRaceConfigArgs([
          "cfg-cls-1",
          "--sqlite",
          dbPath,
          "--set",
          '{"sport":null,"discipline":null}',
        ]),
        { log: () => {} },
      );

      const s3 = new SqliteStorage(dbPath);
      const afterReset = await s3.getRace("cfg-cls-1");
      assert.equal(afterReset?.sport, undefined);
      assert.equal(afterReset?.discipline, undefined);
      await s3.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps sport and unknown discipline undefined in EQ and NSF Timing importers while resolving explicit discipline hints", async () => {
    // EQ importer: ambiguous race names stay undefined (never fabricated as Langrenn/Classical)
    const eqUnset = raceFromEqEvent(
      { Navn: "Vinterrenn 2026", ForsteStart: "2026-02-01T11:00:00" },
      "eq-unset",
    );
    assert.equal(eqUnset.sport, undefined);
    assert.equal(eqUnset.discipline, undefined);
    assert.equal("sport" in eqUnset, false);
    assert.equal("discipline" in eqUnset, false);

    const eqAtomicNoHint = raceFromEqEvent(
      { Navn: "Atomicrennet", ForsteStart: "2026-02-01T11:00:00" },
      "eq-atomic-plain",
    );
    assert.equal(eqAtomicNoHint.sport, undefined);
    assert.equal(eqAtomicNoHint.discipline, undefined);

    const eqAtomicFristil = raceFromEqEvent(
      {
        Navn: "Atomicrennet -fristil intervallstart",
        ForsteStart: "2026-02-01T11:00:00",
      },
      "eq-atomic-free",
    );
    assert.equal(eqAtomicFristil.sport, undefined);
    assert.equal(eqAtomicFristil.discipline, "Freestyle");

    const eqFree = raceFromEqEvent(
      {
        Navn: "Sonerenn",
        Disiplin: { Navn: "Fristil", Kode: "F" },
        ForsteStart: "2026-02-01T11:00:00",
      },
      "eq-free",
    );
    assert.equal(eqFree.sport, undefined);
    assert.equal(eqFree.discipline, "Freestyle");

    const eqSprint = raceFromEqEvent(
      { Navn: "KM Sprint", ForsteStart: "2026-02-01T11:00:00" },
      "eq-sprint",
    );
    assert.equal(eqSprint.discipline, "Sprint");

    const eqRelay = raceFromEqEvent(
      { Navn: "KM Stafett 3x5km", ForsteStart: "2026-02-01T11:00:00" },
      "eq-relay",
    );
    assert.equal(eqRelay.discipline, "Relay");

    const eqSkiathlon = raceFromEqEvent(
      { Navn: "NM Skiathlon", ForsteStart: "2026-02-01T11:00:00" },
      "eq-skiathlon",
    );
    assert.equal(eqSkiathlon.discipline, "Skiathlon");

    // NSF Timing importer
    const storage = new InMemoryStorage();
    const makeFetch = (racePayload: Record<string, unknown>): typeof fetch =>
      (async (input: string | URL | Request) => {
        const u = typeof input === "string"
          ? input
          : input instanceof URL
          ? input.href
          : input.url;
        const p = new URL(u).pathname;
        if (p.startsWith("/api/livePG/GetRace/")) {
          return new Response(JSON.stringify(racePayload), { status: 200 });
        }
        if (p.startsWith("/api/livePG/GetAthletes/")) {
          return new Response("[]", { status: 200 });
        }
        if (p.startsWith("/api/livePG/GetAthleteLevels/")) {
          return new Response("[]", { status: 200 });
        }
        if (p.startsWith("/api/livePG/GetTimes/")) {
          return new Response("{}", { status: 200 });
        }
        return new Response("Not Found", { status: 404 });
      }) as typeof fetch;

    await importNsfTimingRace({
      nsfId: 4001,
      apiKey: "k",
      storage,
      raceId: "nsf-free",
      fetchFn: makeFetch({
        Id: "4001",
        Name: "Skandinavisk Cup - 10 km Fristil",
        Organizer: "Strindheim IL",
        Place: "Granåsen",
        Nation: "NOR",
        Sport: "1",
        FromDate: "2026-12-18T00:00:00",
        ToDate: "2026-12-18T00:00:00",
      }),
    });
    const nsfFree = await storage.getRace("nsf-free");
    assert.equal(nsfFree?.sport, undefined);
    assert.equal(nsfFree?.discipline, "Freestyle");

    await importNsfTimingRace({
      nsfId: 4002,
      apiKey: "k",
      storage,
      raceId: "nsf-unset",
      fetchFn: makeFetch({
        Id: "4002",
        Name: "Norgescup Søndag",
        Organizer: "Strindheim IL",
        Place: "Granåsen",
        Nation: "NOR",
        Sport: "1",
        FromDate: "2026-12-20T00:00:00",
        ToDate: "2026-12-20T00:00:00",
      }),
    });
    const nsfUnset = await storage.getRace("nsf-unset");
    assert.equal(nsfUnset?.sport, undefined);
    assert.equal(nsfUnset?.discipline, undefined);
    assert.equal("sport" in nsfUnset!, false);
    assert.equal("discipline" in nsfUnset!, false);
  });
});
