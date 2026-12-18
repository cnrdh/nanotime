import { existsSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import "../helpers/temporal_polyfill.ts";
import { canEditRace } from "../../app/helpers/race_auth.ts";
import { RaceStateMachine } from "../../app/timing/race_machine.ts";
import { InMemoryStorage } from "../storage/memory.ts";
import type { R2BucketLike } from "../storage/r2_snapshots.ts";
import { LiveEventBus } from "../timing/live_bus.ts";
import { reduceRaceState } from "../timing/reduce_race.ts";
import type { Org, Race, Starter } from "../types.ts";
import { createNanotimeApi } from "./api.ts";
import { type AuthConfig, type AuthUser, signPayload } from "./auth.ts";

interface ConflictEntry {
  id?: string;
  bib: number;
  gn: string;
  fn: string;
  cat: string;
  club?: string;
  startplanned?: string;
  emiTag?: string;
}

interface DuplicateBibConflict {
  bib: number;
  source: "existing" | "batch";
  existing: ConflictEntry;
  incoming: ConflictEntry;
}

interface DuplicateBibResponse {
  error: string;
  code: string;
  conflicts: DuplicateBibConflict[];
}

const AUTH_CONFIG: AuthConfig = {
  googleClientId: "cid",
  googleClientSecret: "csec",
  authSecret: "startlist-test-secret",
  adminEmails: "admin@nanotime.app",
};

const makeCookie = async (email: string, name: string): Promise<string> => {
  const tok = await signPayload(
    {
      typ: "session",
      sub: email,
      email,
      name,
      exp: Date.now() + 60_000,
    },
    AUTH_CONFIG.authSecret!,
  );
  return `nanotime_session=${tok}`;
};

const makeRace = (
  id: string,
  orgs: Race["orgs"],
  phase: "upcoming" | "live" | "completed" = "upcoming",
): Race => {
  const now = Temporal.Now.instant();
  let fromInstant: Temporal.Instant;
  let untilInstant: Temporal.Instant;
  switch (phase) {
    case "upcoming":
      fromInstant = now.add({ hours: 2 });
      untilInstant = now.add({ hours: 6 });
      break;
    case "live":
      fromInstant = now.subtract({ hours: 1 });
      untilInstant = now.add({ hours: 3 });
      break;
    case "completed":
      fromInstant = now.subtract({ hours: 6 });
      untilInstant = now.subtract({ hours: 2 });
      break;
  }
  return {
    id,
    name: `Test Race (${phase})`,
    where: { venue: { id: "v1", name: "Storelva skistadion" } },
    orgs,
    active: {
      from: fromInstant.toZonedDateTimeISO("Europe/Oslo"),
      until: untilInstant.toZonedDateTimeISO("Europe/Oslo"),
      timeZone: "Europe/Oslo",
    },
    timers: [
      {
        id: "876200564",
        type: "emit",
        name: "Mål",
        role: "finish",
        via: "https://api.emit.se/v1",
      },
    ],
    groups: [
      {
        name: "5 km",
        timers: [
          { id: "finish", name: "Mål", role: "finish", ids: ["876200564"] },
        ],
      },
    ],
    categories: [],
  };
};

async function createTestHarness(phase: "upcoming" | "live" | "completed" = "upcoming") {
  const storage = new InMemoryStorage();
  const orgA: Org = {
    id: "org_a",
    name: "Kvaløysletta Skilag",
    country: "NO",
    adm1: "Troms",
    adm2: "Tromsø",
    venues: [{ id: "v1", name: "Storelva skistadion" }],
    operators: ["op-a@club.no"],
  };
  const orgB: Org = {
    id: "org_b",
    name: "Other Club IL",
    country: "NO",
    adm1: "Nordland",
    adm2: "Bodø",
    venues: [],
    operators: ["op-b@other.no"],
  };
  await storage.saveOrg(orgA);
  await storage.saveOrg(orgB);

  const race = makeRace("race_startlist_1", [
    { id: orgA.id, name: orgA.name, country: orgA.country },
  ], phase);
  await storage.saveRace(race);

  const r2Keys: string[] = [];
  const fakeR2: R2BucketLike = {
    async put(key) {
      r2Keys.push(key);
    },
    async get() {
      return null;
    },
  };

  const api = createNanotimeApi(storage, new LiveEventBus(), AUTH_CONFIG, fakeR2);
  const app = new Hono();
  app.route("/api", api);

  const cookies = {
    admin: await makeCookie("admin@nanotime.app", "Global Admin"),
    opA: await makeCookie("op-a@club.no", "Org A Operator"),
    opB: await makeCookie("op-b@other.no", "Org B Operator"),
    viewer: await makeCookie("viewer@example.com", "Spectator"),
  };

  const req = (
    method: "POST" | "PATCH" | "DELETE",
    path: string,
    opts: {
      cookie?: string | null;
      body?: unknown;
      origin?: string | null;
      referer?: string;
      secFetchSite?: string | null;
      contentType?: string | null;
    } = {},
  ) => {
    const headers: Record<string, string> = {};
    if (opts.origin !== null) {
      headers.origin = opts.origin ?? "https://nanotime.app";
    }
    if (opts.referer !== undefined) {
      headers.referer = opts.referer;
    }
    if (opts.secFetchSite !== null) {
      headers["sec-fetch-site"] = opts.secFetchSite ?? "same-origin";
    }
    if (opts.cookie) {
      headers.cookie = opts.cookie;
    }
    if (opts.body !== undefined && opts.contentType !== null) {
      headers["content-type"] = opts.contentType ?? "application/json";
    }
    return app.request(`https://nanotime.app${path}`, {
      method,
      headers,
      ...(opts.body !== undefined
        ? { body: typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body) }
        : {}),
    });
  };

  return { storage, orgA, orgB, race, r2Keys, app, cookies, req };
}

describe("Startlist API & Client Integration", () => {
  it("enforces 401 unauthenticated, 403 wrong-org/viewer/CSRF, and allows org operator & admin on POST/PATCH/DELETE", async () => {
    const { storage, race, cookies, req } = await createTestHarness("upcoming");
    const seeded: Starter = {
      id: "ath_seed",
      bib: 10,
      gn: "Ada",
      fn: "Lovelace",
      gender: "f",
      cat: "K Senior",
      club: "Tromsø SK",
      startplanned: "10:00:00",
      tags: ["4000001"],
      tag1: "4000001",
    };
    await storage.saveRaceAthlete(race.id, seeded);

    const baseAthletesUrl = `/api/race/${race.id}/athletes`;
    const itemUrl = `${baseAthletesUrl}/${seeded.id}`;

    // 1. 401 unauthenticated
    assert.equal(
      (await req("POST", baseAthletesUrl, { body: { gn: "Unauth", fn: "User" } })).status,
      401,
    );
    assert.equal(
      (await req("PATCH", itemUrl, { body: { club: "X" } })).status,
      401,
    );
    assert.equal(
      (await req("DELETE", itemUrl)).status,
      401,
    );

    // 2. 403 wrong-org operator and viewer
    for (const badCookie of [cookies.opB, cookies.viewer]) {
      assert.equal(
        (await req("POST", baseAthletesUrl, {
          cookie: badCookie,
          body: { gn: "Blocked", fn: "User" },
        })).status,
        403,
      );
      assert.equal(
        (await req("PATCH", itemUrl, {
          cookie: badCookie,
          body: { club: "Blocked" },
        })).status,
        403,
      );
      assert.equal(
        (await req("DELETE", itemUrl, { cookie: badCookie })).status,
        403,
      );
    }

    // 3. 403 CSRF cross-origin & missing Origin/Referer
    for (const csrfOpts of [
      { origin: "https://evil.example" },
      { origin: null, secFetchSite: null },
    ]) {
      assert.equal(
        (await req("POST", baseAthletesUrl, {
          cookie: cookies.opA,
          body: { gn: "Csrf", fn: "Test" },
          ...csrfOpts,
        })).status,
        403,
      );
      assert.equal(
        (await req("PATCH", itemUrl, {
          cookie: cookies.opA,
          body: { club: "Csrf" },
          ...csrfOpts,
        })).status,
        403,
      );
      assert.equal(
        (await req("DELETE", itemUrl, {
          cookie: cookies.opA,
          ...csrfOpts,
        })).status,
        403,
      );
    }

    // 4. Org operator succeeds (201 POST, 200 PATCH)
    const opPost = await req("POST", baseAthletesUrl, {
      cookie: cookies.opA,
      body: { bib: 11, gn: "Grace", fn: "Hopper", cat: "K Senior" },
    });
    assert.equal(opPost.status, 201);
    const opPostJson = await opPost.json() as { ok: boolean; added: number; athletes: Starter[] };
    assert.equal(opPostJson.ok, true);
    assert.equal(opPostJson.added, 1);

    const opPatch = await req("PATCH", `${baseAthletesUrl}/${opPostJson.athletes[0].id}`, {
      cookie: cookies.opA,
      body: { club: "Senja Ski" },
    });
    assert.equal(opPatch.status, 200);

    // 5. Global admin succeeds (201 POST, 200 PATCH, 200 DELETE)
    const adminPost = await req("POST", baseAthletesUrl, {
      cookie: cookies.admin,
      body: { bib: 12, gn: "Alan", fn: "Turing", cat: "M Senior" },
    });
    assert.equal(adminPost.status, 201);
    const adminPostJson = await adminPost.json() as { athletes: Starter[] };
    const adminAthId = adminPostJson.athletes[0].id;

    const adminPatch = await req("PATCH", `${baseAthletesUrl}/${adminAthId}`, {
      cookie: cookies.admin,
      body: { cat: "M Elite" },
    });
    assert.equal(adminPatch.status, 200);

    const adminDel = await req("DELETE", `${baseAthletesUrl}/${adminAthId}`, {
      cookie: cookies.admin,
    });
    assert.equal(adminDel.status, 200);
  });

  it("supports single add (bib: 0, startplanned normalization, BigInt safety) and bulk CSV/JSON imports, rejecting invalid payloads with 400", async () => {
    const { storage, race, r2Keys, cookies, req } = await createTestHarness("upcoming");
    const url = `/api/race/${race.id}/athletes`;

    // 1. Single starter with bib: 0, emiTag, H:MM startplanned normalization
    const singleRes = await req("POST", url, {
      cookie: cookies.opA,
      body: {
        bib: 0,
        gn: "Zero",
        fn: "Starter",
        startplanned: "9:05",
        cat: "K 17",
        club: "Storelva",
        gender: "k",
        emiTag: "4383000",
      },
    });
    assert.equal(singleRes.status, 201);
    const singleJson = await singleRes.json() as {
      ok: boolean;
      added: number;
      athletes: Array<Record<string, unknown>>;
    };
    assert.equal(singleJson.added, 1);
    assert.equal(singleJson.athletes[0].bib, 0);
    assert.equal(singleJson.athletes[0].startplanned, "09:05:00");
    assert.equal(singleJson.athletes[0].gender, "f");
    assert.deepEqual(singleJson.athletes[0].tags, ["4383000"]);
    assert.equal(singleJson.athletes[0].tag1, "4383000");

    // Verify BigInt safety when PATCHing a starter that already has bigint start/finish in storage
    const zeroId = String(singleJson.athletes[0].id);
    const storedZero = await storage.getRaceAthlete(race.id, zeroId);
    assert.ok(storedZero);
    await storage.saveRaceAthlete(race.id, {
      ...storedZero,
      start: 1765620300123456789n,
      finish: 1765622100987654321n,
    });
    const bigintPatch = await req("PATCH", `${url}/${zeroId}`, {
      cookie: cookies.opA,
      body: { club: "Storelva SK" },
    });
    assert.equal(bigintPatch.status, 200);
    const bigintJson = await bigintPatch.json() as { starter: Record<string, unknown> };
    assert.equal(bigintJson.starter.start, "1765620300123456789");
    assert.equal(bigintJson.starter.finish, "1765622100987654321");
    assert.equal(bigintJson.starter.bib, 0);

    // 2. Bulk CSV import (comma delimiter + quoted fields with escaped quotes & commas)
    const commaCsv = [
      'bib,gn,fn,startplanned,cat,club,emiTag',
      '101,"Martine ""M""","Nitteberg, Jr.",9:30,"J 16 år","Senja, Ski",4383071',
      '102,Ingrid,Solberg,10:05:15,K Senior,Tromsø SK,4383072',
    ].join("\n");
    const csvCommaRes = await req("POST", url, {
      cookie: cookies.opA,
      body: { format: "csv", text: commaCsv },
    });
    assert.equal(csvCommaRes.status, 201);
    const csvCommaJson = await csvCommaRes.json() as { added: number; athletes: Starter[] };
    assert.equal(csvCommaJson.added, 2);
    assert.equal(csvCommaJson.athletes[0].bib, 101);
    assert.equal(csvCommaJson.athletes[0].gn, 'Martine "M"');
    assert.equal(csvCommaJson.athletes[0].fn, "Nitteberg, Jr.");
    assert.equal(csvCommaJson.athletes[0].club, "Senja, Ski");
    assert.equal(csvCommaJson.athletes[0].startplanned, "09:30:00");
    assert.equal(csvCommaJson.athletes[1].startplanned, "10:05:15");

    // 3. Bulk CSV import (semicolon delimiter + Norwegian header aliases)
    const semiCsv = [
      "Startnr;Fornavn;Etternavn;Starttid;Klasse;Klubb;Brikke",
      "103;Ola;Nordmann;9:45;M Senior;Kvaløysletta Skilag;4383073",
    ].join("\n");
    const csvSemiRes = await req("POST", url, {
      cookie: cookies.opA,
      body: { format: "csv", text: semiCsv },
    });
    assert.equal(csvSemiRes.status, 201);
    const csvSemiJson = await csvSemiRes.json() as { added: number; athletes: Starter[] };
    assert.equal(csvSemiJson.added, 1);
    assert.equal(csvSemiJson.athletes[0].bib, 103);
    assert.equal(csvSemiJson.athletes[0].cat, "M Senior");
    assert.equal(csvSemiJson.athletes[0].club, "Kvaløysletta Skilag");
    assert.equal(csvSemiJson.athletes[0].startplanned, "09:45:00");
    assert.deepEqual(csvSemiJson.athletes[0].tags, ["4383073"]);

    // 4. Bulk JSON import variants: { athletes }, { starters }, and { format: "json", text }
    const jsonAthletesRes = await req("POST", url, {
      cookie: cookies.opA,
      body: {
        athletes: [{ bib: 104, name: "Kari Traa", class: "K Elite", club: "Voss IL", startTime: "8:00" }],
      },
    });
    assert.equal(jsonAthletesRes.status, 201);
    const jsonAthletesBody = await jsonAthletesRes.json() as { athletes: Starter[] };
    assert.equal(jsonAthletesBody.athletes[0].gn, "Kari");
    assert.equal(jsonAthletesBody.athletes[0].fn, "Traa");
    assert.equal(jsonAthletesBody.athletes[0].startplanned, "08:00:00");

    const jsonStartersRes = await req("POST", url, {
      cookie: cookies.opA,
      body: {
        starters: [{ bib: 105, gn: "Petter", fn: "Northug", cat: "M Elite" }],
      },
    });
    assert.equal(jsonStartersRes.status, 201);

    const jsonTextRes = await req("POST", url, {
      cookie: cookies.opA,
      body: {
        format: "json",
        text: JSON.stringify([{ bib: 106, gn: "Marit", fn: "Bjørgen", cat: "K Elite", emiTag: "4383076" }]),
      },
    });
    assert.equal(jsonTextRes.status, 201);
    assert.equal((await storage.listRaceAthletes(race.id)).length, 7);
    assert.ok(r2Keys.includes(`v0/race/${race.id}/startlist.ndjson`));
    assert.ok(r2Keys.includes(`v0/race/${race.id}/meta.json`));

    // 5. Reject malformed / empty imports with 400
    const badPayloads: unknown[] = [
      {},
      { athletes: [] },
      { starters: [] },
      { format: "csv", text: "" },
      { format: "csv", text: "bib,gn,fn\n" },
      { format: "json", text: "{not valid json" },
      { format: "json", text: "[]" },
      { gn: "Bad", fn: "Time", startplanned: "25:99" },
      { gn: "Bad", fn: "Bib", bib: -5 },
      { bib: 999, gn: "", fn: "" },
    ];
    for (const badBody of badPayloads) {
      const res = await req("POST", url, { cookie: cookies.opA, body: badBody });
      assert.equal(res.status, 400, `Expected 400 for payload ${JSON.stringify(badBody)}`);
    }
  });

  it("returns atomic 409 DUPLICATE_BIB with both conflicting entries for existing, batch, and PATCH conflicts", async () => {
    const { storage, race, cookies, req } = await createTestHarness("upcoming");
    const url = `/api/race/${race.id}/athletes`;

    const existingA: Starter = {
      id: "ath_existing_101",
      bib: 101,
      gn: "Ada",
      fn: "Lovelace",
      gender: "f",
      cat: "K Senior",
      club: "Tromsø SK",
      startplanned: "10:00:00",
      tags: ["4000101"],
      tag1: "4000101",
    };
    const existingB: Starter = {
      id: "ath_existing_102",
      bib: 102,
      gn: "Grace",
      fn: "Hopper",
      gender: "f",
      cat: "K Senior",
      club: "Senja Ski",
      startplanned: "10:01:00",
      tags: ["4000102"],
      tag1: "4000102",
    };
    await storage.saveRaceAthletes(race.id, [existingA, existingB]);

    // 1. Conflict against existing starter -> atomic batch persists nothing!
    const existingConflictRes = await req("POST", url, {
      cookie: cookies.opA,
      body: {
        athletes: [
          { bib: 150, gn: "Should", fn: "NotPersist", cat: "M Senior" },
          { bib: 101, gn: "Duplicate", fn: "Incoming", cat: "K Elite", club: "Other", emiTag: "999" },
        ],
      },
    });
    assert.equal(existingConflictRes.status, 409);
    const existingConflictJson = await existingConflictRes.json() as DuplicateBibResponse;
    assert.equal(existingConflictJson.code, "DUPLICATE_BIB");
    assert.equal(existingConflictJson.conflicts.length, 1);
    assert.equal(existingConflictJson.conflicts[0].bib, 101);
    assert.equal(existingConflictJson.conflicts[0].source, "existing");
    assert.equal(existingConflictJson.conflicts[0].existing.gn, "Ada");
    assert.equal(existingConflictJson.conflicts[0].existing.fn, "Lovelace");
    assert.equal(existingConflictJson.conflicts[0].incoming.gn, "Duplicate");
    assert.equal(existingConflictJson.conflicts[0].incoming.fn, "Incoming");
    assert.equal((await storage.listRaceAthletes(race.id)).length, 2);

    // 2. Conflict within the import batch -> atomic batch persists nothing!
    const batchConflictRes = await req("POST", url, {
      cookie: cookies.opA,
      body: {
        athletes: [
          { bib: 201, gn: "Unique", fn: "Row", cat: "M Senior" },
          { bib: 202, gn: "First", fn: "Batch", cat: "K Senior", club: "Club A" },
          { bib: 202, gn: "Second", fn: "Batch", cat: "K Senior", club: "Club B" },
        ],
      },
    });
    assert.equal(batchConflictRes.status, 409);
    const batchConflictJson = await batchConflictRes.json() as DuplicateBibResponse;
    assert.equal(batchConflictJson.code, "DUPLICATE_BIB");
    assert.equal(batchConflictJson.conflicts.length, 1);
    assert.equal(batchConflictJson.conflicts[0].bib, 202);
    assert.equal(batchConflictJson.conflicts[0].source, "batch");
    assert.equal(batchConflictJson.conflicts[0].existing.gn, "First");
    assert.equal(batchConflictJson.conflicts[0].incoming.gn, "Second");
    assert.equal((await storage.listRaceAthletes(race.id)).length, 2);

    // 3. Conflict on PATCH changing bib to another starter's bib
    const patchConflictRes = await req("PATCH", `${url}/${existingB.id}`, {
      cookie: cookies.opA,
      body: { bib: 101 },
    });
    assert.equal(patchConflictRes.status, 409);
    const patchConflictJson = await patchConflictRes.json() as DuplicateBibResponse;
    assert.equal(patchConflictJson.code, "DUPLICATE_BIB");
    assert.equal(patchConflictJson.conflicts[0].bib, 101);
    assert.equal(patchConflictJson.conflicts[0].existing.gn, "Ada");
    assert.equal(patchConflictJson.conflicts[0].incoming.gn, "Grace");
    assert.equal((await storage.getRaceAthlete(race.id, existingB.id))?.bib, 102);
  });

  it("allows editing starter details and emiTag in upcoming, live, and completed races, syncs op:tag events, and supports DELETE", async () => {
    // Verify PATCH works across upcoming, live, and completed phases
    for (const phase of ["upcoming", "live", "completed"] as const) {
      const { storage, race, cookies, req } = await createTestHarness(phase);
      const starter: Starter = {
        id: `ath_${phase}`,
        bib: 55,
        gn: "Henrik",
        fn: "Ibsen",
        gender: "m",
        cat: "M Senior",
        club: "Skien IL",
        startplanned: "11:00:00",
        tags: ["5550001"],
        tag1: "5550001",
      };
      await storage.saveRaceAthlete(race.id, starter);

      const patchRes = await req("PATCH", `/api/race/${race.id}/athletes/${starter.id}`, {
        cookie: cookies.opA,
        body: {
          bib: 56,
          startplanned: "11:05",
          cat: "M Elite",
          club: "Oslo SK",
          emiTag: "6660001",
        },
      });
      assert.equal(patchRes.status, 200, `PATCH should succeed during ${phase} phase`);
      const patchJson = await patchRes.json() as {
        ok: boolean;
        starter: Starter;
        tagEvent?: Record<string, unknown>;
      };
      assert.equal(patchJson.starter.bib, 56);
      assert.equal(patchJson.starter.startplanned, "11:05:00");
      assert.equal(patchJson.starter.cat, "M Elite");
      assert.equal(patchJson.starter.club, "Oslo SK");
      assert.deepEqual(patchJson.starter.tags, ["6660001"]);
      assert.equal(patchJson.starter.tag1, "6660001");
      assert.equal(patchJson.starter.tag2, undefined);

      if (phase !== "upcoming") {
        assert.ok(patchJson.tagEvent, `Expected tagEvent in ${phase} phase`);
      }
    }

    // Verify clearing emiTag removes tag1/tag2 & emits op:tag remove, and re-adding emits op:tag add
    const { storage, race, cookies, req } = await createTestHarness("live");
    const initialStarter: Starter = {
      id: "ath_tag_sync",
      bib: 77,
      gn: "Birgit",
      fn: "Skarstein",
      gender: "f",
      cat: "K Senior",
      club: "Frol IL",
      startplanned: "11:10:00",
      tags: ["7770001", "7770002"],
      tag1: "7770001",
      tag2: "7770002",
    };
    await storage.saveRaceAthlete(race.id, initialStarter);

    // Clear emiTag
    const clearRes = await req("PATCH", `/api/race/${race.id}/athletes/${initialStarter.id}`, {
      cookie: cookies.opA,
      body: { emiTag: "" },
    });
    assert.equal(clearRes.status, 200);
    const clearJson = await clearRes.json() as {
      starter: Starter;
      tagEvent?: { op: string; remove?: string[]; add?: string[] };
    };
    assert.deepEqual(clearJson.starter.tags, []);
    assert.equal(clearJson.starter.tag1, undefined);
    assert.equal(clearJson.starter.tag2, undefined);
    assert.equal(clearJson.tagEvent?.op, "tag");
    assert.deepEqual(clearJson.tagEvent?.remove?.sort(), ["7770001", "7770002"]);

    // Verify stored starter also cleared tag1/tag2
    const storedAfterClear = await storage.getRaceAthlete(race.id, initialStarter.id);
    assert.deepEqual(storedAfterClear?.tags, []);
    assert.equal(storedAfterClear?.tag1, undefined);
    assert.equal(storedAfterClear?.tag2, undefined);

    // Re-add previously removed tag via PATCH
    const reAddRes = await req("PATCH", `/api/race/${race.id}/athletes/${initialStarter.id}`, {
      cookie: cookies.opA,
      body: { emiTag: "7770001" },
    });
    assert.equal(reAddRes.status, 200);
    const reAddJson = await reAddRes.json() as {
      starter: Starter;
      tagEvent?: { op: string; add?: string[]; remove?: string[] };
    };
    assert.deepEqual(reAddJson.starter.tags, ["7770001"]);
    assert.equal(reAddJson.starter.tag1, "7770001");
    assert.equal(reAddJson.tagEvent?.op, "tag");
    assert.deepEqual(reAddJson.tagEvent?.add, ["7770001"]);

    // Verify reduceRaceState replays events and ends with tag "7770001" active
    const events = await storage.listRaceEvents(race.id);
    assert.equal(events.length, 2);
    const reducedFromInitial = reduceRaceState({
      race,
      initialStarters: [initialStarter],
      events,
      includeLiveEvents: false,
    });
    assert.deepEqual(reducedFromInitial.athletesById.get(initialStarter.id)?.tags, ["7770001"]);

    // Delete starter and verify second delete returns 404
    const del1 = await req("DELETE", `/api/race/${race.id}/athletes/${initialStarter.id}`, {
      cookie: cookies.opA,
    });
    assert.equal(del1.status, 200);
    const del1Json = await del1.json() as { ok: boolean; deletedId: string };
    assert.equal(del1Json.ok, true);
    assert.equal(del1Json.deletedId, initialStarter.id);
    assert.equal(await storage.getRaceAthlete(race.id, initialStarter.id), null);

    const del2 = await req("DELETE", `/api/race/${race.id}/athletes/${initialStarter.id}`, {
      cookie: cookies.opA,
    });
    assert.equal(del2.status, 404);
  });

  it("updates RaceStateMachine via updateInitialStarters and evaluates canEditRace accurately", () => {
    const race = makeRace("race_client_1", [
      { id: "org_a", name: "Org A", country: "NO" },
    ], "live");
    const s1: Starter = {
      id: "ath-1",
      bib: 1,
      gn: "Ada",
      fn: "Lovelace",
      gender: "f",
      cat: "K Senior",
      startplanned: "10:00:00",
      tags: ["1001"],
    };
    const s2: Starter = {
      id: "ath-2",
      bib: 2,
      gn: "Grace",
      fn: "Hopper",
      gender: "f",
      cat: "K Senior",
      startplanned: "10:01:00",
      tags: ["1002"],
    };

    const machine = new RaceStateMachine(race, [s1]);
    const initialVersion = machine.version;
    const initialGen = machine.rebuildGeneration;

    let notifications = 0;
    const unsub = machine.subscribe(() => {
      notifications++;
    });

    machine.updateInitialStarters([s1, s2]);
    unsub();

    assert.equal(notifications, 1);
    assert.equal(machine.version, initialVersion + 1);
    assert.equal(machine.rebuildGeneration, initialGen + 1);
    assert.deepEqual(
      machine.getAthletes().map((a) => a.id),
      ["ath-1", "ath-2"],
    );

    // canEditRace checks
    const makeUser = (role: AuthUser["role"], orgIds: string[]): AuthUser => ({
      sub: "1",
      email: "user@example.com",
      name: "User",
      role,
      canPoll: role !== "viewer",
      canCreateRace: role === "admin" || orgIds.length > 0,
      orgs: orgIds.map((id) => ({ id, name: id })),
    });

    assert.equal(canEditRace(null, race), false);
    assert.equal(canEditRace(makeUser("viewer", []), race), false);
    assert.equal(canEditRace(makeUser("operator", ["org_b"]), race), false);
    assert.equal(canEditRace(makeUser("operator", ["org_a"]), race), true);
    assert.equal(canEditRace(makeUser("admin", []), race), true);
  });

  it("accepts identical re-uploads as no-conflict (unchanged) while still flagging differing bibs as 409", async () => {
    const { storage, race, cookies, req } = await createTestHarness("upcoming");
    const url = `/api/race/${race.id}/athletes`;

    const csv1 = [
      "bib,gn,fn,startplanned,cat,club,emiTag",
      "101,Ada,Lovelace,10:00:00,K Senior,Tromsø SK,4383071",
      "102,Grace,Hopper,10:00:30,K Senior,Kvaløysletta,4383072",
    ].join("\n");

    // 1. Initial upload -> 201 (added: 2, unchanged: 0)
    const first = await req("POST", url, {
      cookie: cookies.opA,
      body: { format: "csv", text: csv1 },
    });
    assert.equal(first.status, 201);
    const firstJson = (await first.json()) as {
      ok: boolean;
      added: number;
      unchanged: number;
      athletes: Starter[];
    };
    assert.equal(firstJson.added, 2);
    assert.equal(firstJson.unchanged, 0);

    // 2. Exact re-upload of identical file -> 200 (added: 0, unchanged: 2, no duplicate rows)
    const replay = await req("POST", url, {
      cookie: cookies.opA,
      body: { format: "csv", text: csv1 },
    });
    assert.equal(replay.status, 200);
    const replayJson = (await replay.json()) as {
      ok: boolean;
      added: number;
      unchanged: number;
      athletes: Starter[];
    };
    assert.equal(replayJson.ok, true);
    assert.equal(replayJson.added, 0);
    assert.equal(replayJson.unchanged, 2);
    assert.equal(replayJson.athletes.length, 0);
    assert.equal((await storage.listRaceAthletes(race.id)).length, 2);

    // 3. Re-upload with identical existing + 1 brand-new + 1 intra-batch identical duplicate -> 201 (added: 1, unchanged: 3)
    const csv2 = [
      csv1,
      "103,Margaret,Hamilton,10:01:00,K Senior,Tromsø SK,4383073",
      "103,Margaret,Hamilton,10:01:00,K Senior,Tromsø SK,4383073",
    ].join("\n");
    const mixed = await req("POST", url, {
      cookie: cookies.opA,
      body: { format: "csv", text: csv2 },
    });
    assert.equal(mixed.status, 201);
    const mixedJson = (await mixed.json()) as {
      ok: boolean;
      added: number;
      unchanged: number;
      athletes: Starter[];
    };
    assert.equal(mixedJson.added, 1);
    assert.equal(mixedJson.unchanged, 3);
    assert.equal(mixedJson.athletes[0].bib, 103);
    assert.equal((await storage.listRaceAthletes(race.id)).length, 3);

    // 4. Re-upload where bib 101 has a changed club -> STILL 409 DUPLICATE_BIB
    const csvChanged = [
      "bib,gn,fn,startplanned,cat,club,emiTag",
      "101,Ada,Lovelace,10:00:00,K Senior,Changed Club,4383071",
      "104,Katherine,Johnson,10:01:30,K Senior,Tromsø SK,4383074",
    ].join("\n");
    const conflict = await req("POST", url, {
      cookie: cookies.opA,
      body: { format: "csv", text: csvChanged },
    });
    assert.equal(conflict.status, 409);
    // Atomic: bib 104 must NOT have been persisted
    assert.equal((await storage.listRaceAthletes(race.id)).length, 3);
  });

  it("imports Ideal-race CSV/TSV/NDJSON without gender/cat/startplanned using race-config defaults and normalizes open gender", async () => {
    const { storage, race, cookies, req } = await createTestHarness("upcoming");
    race.competition = "ideal";
    race.startType = "mass";
    race.runs = [
      { run: 1, label: "Run 1", start: "18:15:00", durationMinutes: 14 },
      { run: 2, label: "Run 2", start: "18:35:00", durationMinutes: 14 },
    ];
    race.categories = [{ id: "cat_ideal", name: "Idealtid", gender: "" }];
    race.groups = [{ name: "1 km idealtid", timers: [] }];
    await storage.saveRace(race);

    const url = `/api/race/${race.id}/athletes`;

    // 1. Minimal CSV omitting gender, cat, startplanned, group -> inherits race-config defaults
    const minimalCsv = [
      "bib,tag,name",
      "201,1,Erle Sagerup-Nordkild",
      "202,2,William Birkelund",
    ].join("\n");
    const minRes = await req("POST", url, {
      cookie: cookies.opA,
      body: { format: "csv", text: minimalCsv },
    });
    assert.equal(minRes.status, 201);
    const minJson = (await minRes.json()) as { added: number; athletes: Starter[] };
    assert.equal(minJson.added, 2);
    assert.equal(minJson.athletes[0].gender, "");
    assert.equal(minJson.athletes[0].cat, "Idealtid");
    assert.equal(minJson.athletes[0].startplanned, "18:15:00");
    assert.equal(minJson.athletes[0].group, "1 km idealtid");
    assert.deepEqual(minJson.athletes[0].tags, ["1"]);

    // 2. Open/mixed gender tokens ("x", "open", "mixed", "alle") normalize to "x", while invalid genders still 400
    const openNdjson = [
      JSON.stringify({ bib: 203, tag: "3", name: "Open X", gender: "x" }),
      JSON.stringify({ bib: 204, tag: "4", name: "Open Word", gender: "open" }),
      JSON.stringify({ bib: 205, tag: "5", name: "Mixed Word", gender: "mixed" }),
      JSON.stringify({ bib: 206, tag: "6", name: "Alle Word", gender: "alle" }),
    ].join("\n");
    const openRes = await req("POST", url, {
      cookie: cookies.opA,
      body: { format: "json", text: openNdjson },
    });
    assert.equal(openRes.status, 201);
    const openJson = (await openRes.json()) as { athletes: Starter[] };
    assert.equal(openJson.athletes.length, 4);
    assert.ok(openJson.athletes.every((a) => a.gender === "x"));

    const invalidGenderRes = await req("POST", url, {
      cookie: cookies.opA,
      body: { format: "csv", text: "bib,name,gender\n207,Bad Gender,alien\n" },
    });
    assert.equal(invalidGenderRes.status, 400);

    // 3. Full 2026 athletes_2026_nt.{csv,tsv,ndjson} when accessible outside restricted sandboxes
    const fixtureDir = "/home/che/@cnrdh/ski_deno/data/2026-04-20";
    for (const [ext, format] of [
      ["csv", "csv"],
      ["tsv", "csv"],
      ["ndjson", "json"],
    ] as const) {
      const filePath = `${fixtureDir}/athletes_2026_nt.${ext}`;
      if (!existsSync(filePath)) continue;
      const { race: fRace, cookies: fCookies, req: fReq } =
        await createTestHarness("upcoming");
      const content = readFileSync(filePath, "utf8");
      const res = await fReq("POST", `/api/race/${fRace.id}/athletes`, {
        cookie: fCookies.opA,
        body: { format, text: content },
      });
      assert.equal(res.status, 201, `Expected 201 importing ${filePath}`);
      const imported = (await res.json()) as { added: number; athletes: Starter[] };
      assert.equal(imported.added, 93);
      assert.equal(imported.athletes[0].bib, 201);
      assert.equal(imported.athletes[0].gender, "");
      assert.equal(imported.athletes[0].cat, "Idealtid");
    }
  });
});
