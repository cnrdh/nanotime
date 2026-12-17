import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import "../helpers/temporal_polyfill.ts";
import { canEditRace } from "../../app/helpers/race_auth.ts";
import { RaceStateMachine } from "../../app/timing/race_machine.ts";
import { parseStartlistText } from "../helpers/startlist_import.ts";
import { InMemoryStorage } from "../storage/memory.ts";
import { SqliteStorage } from "../storage/sqlite.ts";
import type { StorageBackend } from "../storage/types.ts";
import { LiveEventBus } from "../timing/live_bus.ts";
import { reduceRaceState } from "../timing/reduce_race.ts";
import type { Org, Race, Starter } from "../types.ts";
import { createNanotimeApi } from "./api.ts";
import { type AuthConfig, signPayload } from "./auth.ts";

const AUTH_CONFIG: AuthConfig = {
  googleClientId: "cid",
  googleClientSecret: "csec",
  authSecret: "regression-probe-secret",
  adminEmails: "admin@nanotime.app",
  operatorEmails: "global-op@nanotime.app",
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
    name: `Regression Race (${phase})`,
    where: { venue: { id: "v1", name: "Storelva" } },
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

async function createHarness(
  storage: StorageBackend,
  phase: "upcoming" | "live" | "completed" = "upcoming",
) {
  const orgA: Org = {
    id: "org_a",
    name: "Org A",
    country: "NO",
    adm1: "Troms",
    adm2: "Tromsø",
    venues: [],
    operators: ["org-a-op@club.no"],
  };
  const orgB: Org = {
    id: "org_b",
    name: "Org B",
    country: "NO",
    adm1: "Nordland",
    adm2: "Bodø",
    venues: [],
    operators: ["org-b-op@other.no"],
  };
  await storage.saveOrg(orgA);
  await storage.saveOrg(orgB);

  const race = makeRace(
    "race_reg_1",
    [{ id: orgA.id, name: orgA.name, country: orgA.country }],
    phase,
  );
  await storage.saveRace(race);

  const api = createNanotimeApi(storage, new LiveEventBus(), AUTH_CONFIG);
  const app = new Hono();
  app.route("/api", api);

  const cookies = {
    admin: await makeCookie("admin@nanotime.app", "Admin"),
    globalOp: await makeCookie("global-op@nanotime.app", "Global Op"),
    orgAOp: await makeCookie("org-a-op@club.no", "Org A Op"),
    orgBOp: await makeCookie("org-b-op@other.no", "Org B Op"),
    viewer: await makeCookie("viewer@example.com", "Viewer"),
  };

  const req = (
    method: "POST" | "PATCH" | "DELETE" | "GET",
    path: string,
    opts: {
      cookie?: string | null;
      body?: unknown;
      origin?: string | null;
      secFetchSite?: string | null;
    } = {},
  ) => {
    const headers: Record<string, string> = {};
    if (opts.origin !== null && method !== "GET") {
      headers.origin = opts.origin ?? "https://nanotime.app";
    }
    if (opts.secFetchSite !== null && method !== "GET") {
      headers["sec-fetch-site"] = opts.secFetchSite ?? "same-origin";
    }
    if (opts.cookie) {
      headers.cookie = opts.cookie;
    }
    if (opts.body !== undefined) {
      headers["content-type"] = "application/json";
    }
    return app.request(`https://nanotime.app${path}`, {
      method,
      headers,
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
  };

  return { storage, race, orgA, orgB, cookies, req };
}

describe("Startlist Gate 2 Empirical Probe & Regression Tests", () => {
  it("CSV edge cases: BOM, CRLF, quoted commas/semicolons/newlines, trailing empty lines, bib=0, invalid bibs/times", async () => {
    const { cookies, req, race } = await createHarness(new InMemoryStorage());
    const url = `/api/race/${race.id}/athletes`;

    // 1. BOM + CRLF + quoted fields with commas, semicolons, newlines, escaped quotes + trailing empty lines + bib=0
    const csvBomCrlf =
      "\uFEFFbib,gn,fn,startplanned,cat,club,emiTag\r\n" +
      '0,"Ada ""A""","Lovelace, Jr.\r\nLine2",9:05,"K;Senior","Club, A;1",100\r\n' +
      "\r\n\r\n";
    const res1 = await req("POST", url, {
      cookie: cookies.orgAOp,
      body: { format: "csv", text: csvBomCrlf },
    });
    assert.equal(res1.status, 201);
    const json1 = (await res1.json()) as { added: number; athletes: Starter[] };
    assert.equal(json1.added, 1);
    assert.equal(json1.athletes[0].bib, 0);
    assert.equal(json1.athletes[0].gn, 'Ada "A"');
    assert.equal(json1.athletes[0].fn, "Lovelace, Jr.\r\nLine2");
    assert.equal(json1.athletes[0].cat, "K;Senior");
    assert.equal(json1.athletes[0].club, "Club, A;1");
    assert.equal(json1.athletes[0].startplanned, "09:05:00");
    assert.deepEqual(json1.athletes[0].tags, ["100"]);

    // 2. Semicolon CSV with leading blank line before header (BUG: detectCsvDelimiter stops at first newline)
    const semiLeadingBlank = "\n\nbib;gn;fn\n10;Ola;Nordmann\n";
    const parsedSemiBlank = parseStartlistText("csv", semiLeadingBlank);
    assert.equal(
      parsedSemiBlank.ok,
      true,
      `Expected leading blank line in semicolon CSV to parse, got: ${JSON.stringify(parsedSemiBlank.errors)}`,
    );
    assert.equal(parsedSemiBlank.starters.length, 1);
    assert.equal(parsedSemiBlank.starters[0].bib, "10");

    // 3. Invalid bibs: -1, 1.5, "abc"
    for (const badBib of [-1, 1.5, "abc", "-1", "1.5"]) {
      const r = await req("POST", url, {
        cookie: cookies.orgAOp,
        body: { bib: badBib, gn: "Bad", fn: "Bib" },
      });
      assert.equal(r.status, 400, `Expected 400 for bib=${JSON.stringify(badBib)}`);
    }

    // 4. Invalid startplanned: 25:00, 9:99
    for (const badTime of ["25:00", "9:99", "24:00", "10:00:60"]) {
      const r = await req("POST", url, {
        cookie: cookies.orgAOp,
        body: { bib: 99, gn: "Bad", fn: "Time", startplanned: badTime },
      });
      assert.equal(r.status, 400, `Expected 400 for startplanned=${badTime}`);
    }
  });

  it("Duplicate bib edge cases: bib=0 vs bib=0, 3 rows sharing bib=42, PATCH 42->42, PATCH removing bib, PATCH colliding bib", async () => {
    const { storage, race, cookies, req } = await createHarness(new InMemoryStorage());
    const url = `/api/race/${race.id}/athletes`;

    const postZero = await req("POST", url, {
      cookie: cookies.orgAOp,
      body: { bib: 0, gn: "Zero", fn: "Existing" },
    });
    assert.equal(postZero.status, 201);

    // Existing bib 0 vs incoming bib 0 -> 409
    const dupZero = await req("POST", url, {
      cookie: cookies.orgAOp,
      body: { bib: 0, gn: "Zero", fn: "Incoming" },
    });
    assert.equal(dupZero.status, 409);
    const dupZeroJson = (await dupZero.json()) as {
      code: string;
      conflicts: Array<{ bib: number; source: string }>;
    };
    assert.equal(dupZeroJson.code, "DUPLICATE_BIB");
    assert.equal(dupZeroJson.conflicts[0].bib, 0);
    assert.equal(dupZeroJson.conflicts[0].source, "existing");

    // Batch with 3 rows sharing bib 42 -> 409 with 2 conflicts, nothing persisted
    const batch42 = await req("POST", url, {
      cookie: cookies.orgAOp,
      body: {
        athletes: [
          { bib: 42, gn: "First", fn: "FortyTwo" },
          { bib: 42, gn: "Second", fn: "FortyTwo" },
          { bib: 42, gn: "Third", fn: "FortyTwo" },
        ],
      },
    });
    assert.equal(batch42.status, 409);
    const batch42Json = (await batch42.json()) as {
      code: string;
      conflicts: Array<{ bib: number; source: string; incoming: { gn: string } }>;
    };
    assert.equal(batch42Json.code, "DUPLICATE_BIB");
    assert.equal(batch42Json.conflicts.length, 2);
    assert.equal(batch42Json.conflicts[0].bib, 42);
    assert.equal(batch42Json.conflicts[0].source, "batch");
    assert.equal(batch42Json.conflicts[1].bib, 42);
    assert.equal(batch42Json.conflicts[1].incoming.gn, "Third");
    assert.equal((await storage.listRaceAthletes(race.id)).length, 1);

    // Create two athletes: bib 42 and bib 43
    const createTwo = await req("POST", url, {
      cookie: cookies.orgAOp,
      body: {
        athletes: [
          { bib: 42, gn: "Ath", fn: "FortyTwo" },
          { bib: 43, gn: "Ath", fn: "FortyThree" },
        ],
      },
    });
    assert.equal(createTwo.status, 201);
    const twoJson = (await createTwo.json()) as { athletes: Starter[] };
    const ath42 = twoJson.athletes[0];
    const ath43 = twoJson.athletes[1];

    // PATCH keeping athlete's own current bib (42 -> 42) must succeed (200, not 409!)
    const keep42 = await req("PATCH", `${url}/${ath42.id}`, {
      cookie: cookies.orgAOp,
      body: { bib: 42, club: "Updated Club" },
    });
    assert.equal(keep42.status, 200);
    const keep42Json = (await keep42.json()) as { starter: Starter };
    assert.equal(keep42Json.starter.bib, 42);
    assert.equal(keep42Json.starter.club, "Updated Club");

    // PATCH setting bib to another athlete's bib (43 -> 42) -> 409
    const collide42 = await req("PATCH", `${url}/${ath43.id}`, {
      cookie: cookies.orgAOp,
      body: { bib: 42 },
    });
    assert.equal(collide42.status, 409);

    // PATCH removing bib (bib: null, and bib: "")
    const removeBibNull = await req("PATCH", `${url}/${ath43.id}`, {
      cookie: cookies.orgAOp,
      body: { bib: null },
    });
    assert.equal(removeBibNull.status, 200);
    const removeBibNullJson = (await removeBibNull.json()) as { starter: Starter };
    assert.equal(removeBibNullJson.starter.bib, undefined);

    const restoreBib = await req("PATCH", `${url}/${ath43.id}`, {
      cookie: cookies.orgAOp,
      body: { bib: 43 },
    });
    assert.equal(restoreBib.status, 200);

    const removeBibEmpty = await req("PATCH", `${url}/${ath43.id}`, {
      cookie: cookies.orgAOp,
      body: { bib: "" },
    });
    assert.equal(removeBibEmpty.status, 200);
    const removeBibEmptyJson = (await removeBibEmpty.json()) as { starter: Starter };
    assert.equal(removeBibEmptyJson.starter.bib, undefined);
  });

  it("Tag (emiTag) lifecycle: remove via op:tag then PATCH re-add, clear tag1+tag2, upcoming vs live/completed", async () => {
    const { storage, race, cookies, req } = await createHarness(
      new InMemoryStorage(),
      "live",
    );
    const createRes = await req("POST", `/api/race/${race.id}/athletes`, {
      cookie: cookies.orgAOp,
      body: { bib: 1, gn: "Tag", fn: "Tester", emiTag: "100" },
    });
    assert.equal(createRes.status, 201);
    const athId = ((await createRes.json()) as { athletes: Starter[] }).athletes[0].id;

    // Remove "100" via POST /api/race/:id/signal (using admin since signal_chunks_handler org-op RBAC is Branch 3)
    const sigRes = await req("POST", `/api/race/${race.id}/signal`, {
      cookie: cookies.admin,
      body: { op: "tag", athleteId: athId, remove: ["100"] },
    });
    assert.equal(sigRes.status, 201);

    // Later PATCH sets emiTag: "100" again
    const reAddPatch = await req("PATCH", `/api/race/${race.id}/athletes/${athId}`, {
      cookie: cookies.orgAOp,
      body: { emiTag: "100" },
    });
    assert.equal(reAddPatch.status, 200);
    const reAddJson = (await reAddPatch.json()) as {
      starter: Starter;
      tagEvent?: { op: string; add?: string[]; remove?: string[] };
    };
    assert.deepEqual(reAddJson.starter.tags, ["100"]);
    assert.equal(reAddJson.starter.tag1, "100");
    assert.ok(reAddJson.tagEvent, "Expected op:tag event when re-adding tag removed by op:tag");
    assert.deepEqual(reAddJson.tagEvent?.add, ["100"]);

    // Replay with reduceRaceState confirms "100" is active
    const events = await storage.listRaceEvents(race.id);
    const reduced = reduceRaceState({
      race,
      initialStarters: [reAddJson.starter],
      events,
      includeLiveEvents: false,
    });
    assert.deepEqual(reduced.athletesById.get(athId)?.tags, ["100"]);

    // 2. Athlete has tags: ["100", "200"], PATCH clears emiTag: "" -> both tag1 and tag2 cleared
    const dualRes = await req("POST", `/api/race/${race.id}/athletes`, {
      cookie: cookies.orgAOp,
      body: { bib: 2, gn: "Dual", fn: "Tags", tags: ["100", "200"] },
    });
    assert.equal(dualRes.status, 201);
    const dualStarter = ((await dualRes.json()) as { athletes: Starter[] }).athletes[0];
    assert.equal(dualStarter.tag1, "100");
    assert.equal(dualStarter.tag2, "200");

    const clearDualRes = await req("PATCH", `/api/race/${race.id}/athletes/${dualStarter.id}`, {
      cookie: cookies.orgAOp,
      body: { emiTag: "" },
    });
    assert.equal(clearDualRes.status, 200);
    const clearDualJson = (await clearDualRes.json()) as {
      starter: Starter;
      tagEvent?: { op: string; remove?: string[] };
    };
    assert.deepEqual(clearDualJson.starter.tags, []);
    assert.equal("tag1" in clearDualJson.starter, false);
    assert.equal("tag2" in clearDualJson.starter, false);
    assert.deepEqual(clearDualJson.tagEvent?.remove?.sort(), ["100", "200"]);

    // 3. Upcoming race with NO events vs completed race
    const up = await createHarness(new InMemoryStorage(), "upcoming");
    const upAdd = await up.req("POST", `/api/race/${up.race.id}/athletes`, {
      cookie: up.cookies.orgAOp,
      body: { bib: 3, gn: "Up", fn: "Starter", emiTag: "300" },
    });
    const upId = ((await upAdd.json()) as { athletes: Starter[] }).athletes[0].id;
    const upPatch = await up.req("PATCH", `/api/race/${up.race.id}/athletes/${upId}`, {
      cookie: up.cookies.orgAOp,
      body: { emiTag: "301" },
    });
    assert.equal(upPatch.status, 200);
    const upPatchJson = (await upPatch.json()) as { tagEvent?: unknown; starter: Starter };
    assert.equal(upPatchJson.tagEvent, undefined);
    assert.deepEqual(upPatchJson.starter.tags, ["301"]);

    const comp = await createHarness(new InMemoryStorage(), "completed");
    const compAdd = await comp.req("POST", `/api/race/${comp.race.id}/athletes`, {
      cookie: comp.cookies.orgAOp,
      body: { bib: 4, gn: "Comp", fn: "Starter", emiTag: "400" },
    });
    const compId = ((await compAdd.json()) as { athletes: Starter[] }).athletes[0].id;
    const compPatch = await comp.req("PATCH", `/api/race/${comp.race.id}/athletes/${compId}`, {
      cookie: comp.cookies.orgAOp,
      body: { emiTag: "401" },
    });
    assert.equal(compPatch.status, 200);
    const compPatchJson = (await compPatch.json()) as {
      tagEvent?: { op: string; add?: string[]; remove?: string[] };
    };
    assert.equal(compPatchJson.tagEvent?.op, "tag");
    assert.deepEqual(compPatchJson.tagEvent?.add, ["401"]);
    assert.deepEqual(compPatchJson.tagEvent?.remove, ["400"]);

    // 4. Reproduces silent removal of op:tag-added secondary chip when editing non-tag metadata
    // with t0-startlist-editor.ts's PATCH payload shape ({ club: "...", emiTag: "100" })
    const addSecondRes = await req("POST", `/api/race/${race.id}/signal`, {
      cookie: cookies.admin,
      body: { op: "tag", athleteId: athId, add: ["200"] },
    });
    assert.equal(addSecondRes.status, 201);
    const editClubPayload = {
      bib: 1,
      gn: "Tag",
      fn: "Tester",
      startplanned: "",
      cat: "",
      club: "Edited Club",
      group: "",
      gender: "",
      emiTag: "100",
      status: null,
    };
    const editClubRes = await req("PATCH", `/api/race/${race.id}/athletes/${athId}`, {
      cookie: cookies.orgAOp,
      body: editClubPayload,
    });
    assert.equal(editClubRes.status, 200);
    const postEditEvents = await storage.listRaceEvents(race.id);
    const postEditReduced = reduceRaceState({
      race,
      initialStarters: [((await storage.getRaceAthlete(race.id, athId))!)],
      events: postEditEvents,
      includeLiveEvents: false,
    });
    assert.deepEqual(
      postEditReduced.athletesById.get(athId)?.tags,
      ["100", "200"],
      "Editing club while keeping primary emiTag='100' should not unlink op:tag-added secondary chip '200'",
    );
  });

  it("Auth/CSRF & Storage backends: NANOTIME_OPERATOR_EMAILS not in race.orgs gets 403, Org.operators succeeds across SQLite & Memory", async () => {
    const dir = await mkdtemp(join(tmpdir(), "t0_startlist_reg_"));
    try {
      const backends: StorageBackend[] = [
        new InMemoryStorage(),
        new SqliteStorage(join(dir, "test.db")),
      ];

      for (const backend of backends) {
        try {
          const { race, cookies, req } = await createHarness(backend, "live");
          const url = `/api/race/${race.id}/athletes`;

          // Global NANOTIME_OPERATOR_EMAILS user NOT in race.orgs MUST get 403!
          const globalPost = await req("POST", url, {
            cookie: cookies.globalOp,
            body: { bib: 1, gn: "Blocked", fn: "GlobalOp" },
          });
          assert.equal(globalPost.status, 403);

          // User in Org.operators of race.orgs[0] MUST get 201 / 200
          const orgPost = await req("POST", url, {
            cookie: cookies.orgAOp,
            body: { bib: 1, gn: "Allowed", fn: "OrgOp", emiTag: "555" },
          });
          assert.equal(orgPost.status, 201);
          const createdId = ((await orgPost.json()) as { athletes: Starter[] }).athletes[0].id;

          const globalPatch = await req("PATCH", `${url}/${createdId}`, {
            cookie: cookies.globalOp,
            body: { club: "Hacked" },
          });
          assert.equal(globalPatch.status, 403);

          const globalDel = await req("DELETE", `${url}/${createdId}`, {
            cookie: cookies.globalOp,
          });
          assert.equal(globalDel.status, 403);

          const orgPatch = await req("PATCH", `${url}/${createdId}`, {
            cookie: cookies.orgAOp,
            body: { club: "Legit Club", emiTag: "556" },
          });
          assert.equal(orgPatch.status, 200);
          const patched = await backend.getRaceAthlete(race.id, createdId);
          assert.equal(patched?.club, "Legit Club");
          assert.deepEqual(patched?.tags, ["556"]);

          const orgDel = await req("DELETE", `${url}/${createdId}`, {
            cookie: cookies.orgAOp,
          });
          assert.equal(orgDel.status, 200);
          assert.equal(await backend.getRaceAthlete(race.id, createdId), null);
        } finally {
          await backend.close?.();
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("Client RaceStateMachine.updateInitialStarters preserves signalLog/liveEvents and recomputes results", () => {
    const race: Race = {
      id: "race_client_reg",
      name: "Client Reg Race",
      where: { venue: { id: "v1", name: "Storelva" } },
      orgs: [{ id: "org_a", name: "Org A", country: "NO" }],
      active: {
        from: Temporal.ZonedDateTime.from("2026-12-17T09:00:00+01:00[Europe/Oslo]"),
        until: Temporal.ZonedDateTime.from("2026-12-17T17:00:00+01:00[Europe/Oslo]"),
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
    const s1: Starter = {
      id: "ath-1",
      bib: 10,
      gn: "Ada",
      fn: "Lovelace",
      gender: "f",
      cat: "K Senior",
      group: "5 km",
      club: "Old Club",
      startplanned: "10:00:00",
      tags: ["1001"],
    };
    const machine = new RaceStateMachine(race, [s1]);
    const finishNs = Temporal.ZonedDateTime.from(
      "2026-12-17T10:15:00+01:00[Europe/Oslo]",
    ).epochNanoseconds;
    machine.ingestLocalEvents([
      {
        v: 0,
        op: "pass",
        id: "pass-1",
        ns: finishNs,
        src: "emit",
        device: "876200564",
        tag: "1001",
      },
    ]);
    assert.equal(machine.signalLog.length, 1);
    assert.equal(machine.events.length, 1);
    assert.equal(machine.getAthleteResult("ath-1")?.status, "FIN");

    // Update starter metadata + add new starter
    const s1Updated: Starter = { ...s1, club: "New Club" };
    const s2: Starter = {
      id: "ath-2",
      bib: 11,
      gn: "Grace",
      fn: "Hopper",
      gender: "f",
      cat: "K Senior",
      group: "5 km",
      startplanned: "10:01:00",
      tags: ["1002"],
    };
    machine.updateInitialStarters([s1Updated, s2]);

    assert.equal(machine.signalLog.length, 1);
    assert.equal(machine.events.length, 1);
    assert.equal(machine.events[0].athlete.club, "New Club");
    assert.equal(machine.getAthlete("ath-1")?.club, "New Club");
    assert.equal(machine.getAthleteResult("ath-1")?.status, "FIN");
    assert.equal(machine.getAthletes().length, 2);

    // Defensive check on canEditRace
    assert.equal(
      canEditRace(
        {
          sub: "1",
          email: "global-op@nanotime.app",
          name: "Global",
          role: "operator",
          canPoll: true,
          canCreateRace: false,
          orgs: [],
        },
        race,
      ),
      false,
    );
  });
});
