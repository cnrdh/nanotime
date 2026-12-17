import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import "../helpers/temporal_polyfill.ts";
import { canEditRace } from "../../app/helpers/race_auth.ts";
import { findRoute, setRoutes } from "../../app/routing/router.ts";
import { routes } from "../../app/routing/routes.ts";
import { RaceStateMachine } from "../../app/timing/race_machine.ts";
import { InMemoryStorage } from "../storage/memory.ts";
import type { R2BucketLike } from "../storage/r2_snapshots.ts";
import { LiveEventBus } from "../timing/live_bus.ts";
import type { EmitStation, Org, Race, Starter } from "../types.ts";
import { createNanotimeApi } from "./api.ts";
import { type AuthConfig, type AuthUser, signPayload } from "./auth.ts";

const AUTH_CONFIG: AuthConfig = {
  googleClientId: "cid",
  googleClientSecret: "csec",
  authSecret: "race-setup-test-secret",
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

const makeSeedRace = (
  id: string,
  orgs: Race["orgs"],
  phase: "upcoming" | "live" | "completed" = "upcoming",
): Race => {
  const now = Temporal.Now.instant();
  let fromInstant: Temporal.Instant;
  let untilInstant: Temporal.Instant;
  switch (phase) {
    case "upcoming":
      fromInstant = now.add({ hours: 3 });
      untilInstant = now.add({ hours: 7 });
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
    eqEventId: 79991,
    dbUrl: "file:./races/setup_test.db",
    signalChunks: [{ seq: 1, name: "000001-abcdef123456.nt0", lines: 5 }],
    name: "Initial Race Name",
    where: { venue: { id: "v1", name: "Storelva skistadion" } },
    orgs,
    active: {
      from: fromInstant.toZonedDateTimeISO("Europe/Oslo"),
      until: untilInstant.toZonedDateTimeISO("Europe/Oslo"),
      timeZone: "Europe/Oslo",
    },
    timing: { resolution: 10, resolutionMs: 100 },
    timers: [],
    groups: [],
    categories: [{ id: "cat_1", name: "M Senior", gender: "m" }],
  };
};

async function createSetupHarness(phase: "upcoming" | "live" | "completed" = "upcoming") {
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

  const race = makeSeedRace(
    "race_setup_1",
    [{ id: orgA.id, name: orgA.name, country: orgA.country }],
    phase,
  );
  await storage.saveRace(race);

  const r2Writes: string[] = [];
  const fakeR2: R2BucketLike = {
    async put(key) {
      r2Writes.push(key);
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
    globalOp: await makeCookie("global-op@nanotime.app", "Env Operator"),
    viewer: await makeCookie("viewer@example.com", "Viewer"),
  };

  const patchRace = (
    raceId: string,
    body: unknown,
    opts: {
      cookie?: string | null;
      origin?: string | null;
      secFetchSite?: string | null;
      contentType?: string | null;
    } = {},
  ) => {
    const headers: Record<string, string> = {};
    if (opts.origin !== null) {
      headers.origin = opts.origin ?? "https://nanotime.app";
    }
    if (opts.secFetchSite !== null) {
      headers["sec-fetch-site"] = opts.secFetchSite ?? "same-origin";
    }
    if (opts.cookie) {
      headers.cookie = opts.cookie;
    }
    if (opts.contentType !== null) {
      headers["content-type"] = opts.contentType ?? "application/json";
    }
    return app.request(`https://nanotime.app/api/race/${encodeURIComponent(raceId)}`, {
      method: "PATCH",
      headers,
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  };

  return { storage, orgA, orgB, race, r2Writes, app, cookies, patchRace };
}

describe("Race Setup API & Client Integration", () => {
  it("enforces 401/403/400/404 auth, CSRF, and validation guards on PATCH /api/race/:id", async () => {
    const { race, cookies, patchRace } = await createSetupHarness("upcoming");

    // 401 unauthenticated
    assert.equal(
      (await patchRace(race.id, { name: "New Name" })).status,
      401,
    );

    // 403 wrong-org operator, NANOTIME_OPERATOR_EMAILS user not in race.orgs, and viewer
    for (const badCookie of [cookies.opB, cookies.globalOp, cookies.viewer]) {
      assert.equal(
        (await patchRace(race.id, { name: "Forbidden" }, { cookie: badCookie })).status,
        403,
      );
    }

    // 403 CSRF cross-origin & missing Origin/Referer
    assert.equal(
      (
        await patchRace(
          race.id,
          { name: "Evil Origin" },
          { cookie: cookies.opA, origin: "https://evil.example" },
        )
      ).status,
      403,
    );
    assert.equal(
      (
        await patchRace(
          race.id,
          { name: "No Origin" },
          { cookie: cookies.opA, origin: null, secFetchSite: null },
        )
      ).status,
      403,
    );

    // 400 invalid raceId, 404 missing race
    assert.equal(
      (await patchRace("invalid race id!", { name: "X" }, { cookie: cookies.opA })).status,
      400,
    );
    assert.equal(
      (await patchRace("missing_race_id", { name: "X" }, { cookie: cookies.opA })).status,
      404,
    );

    // 200 authorized org operator & global admin
    const opRes = await patchRace(
      race.id,
      { name: "Updated by Org Op" },
      { cookie: cookies.opA },
    );
    assert.equal(opRes.status, 200);
    const opJson = (await opRes.json()) as { ok: boolean; race: Race };
    assert.equal(opJson.ok, true);
    assert.equal(opJson.race.name, "Updated by Org Op");

    const adminRes = await patchRace(
      race.id,
      { name: "Updated by Admin" },
      { cookie: cookies.admin },
    );
    assert.equal(adminRes.status, 200);
    const adminJson = (await adminRes.json()) as { ok: boolean; race: Race };
    assert.equal(adminJson.race.name, "Updated by Admin");
  });

  it("persists race details, timing resolution, Emit stations, and courses/splits, preserves immutable fields, publishes R2, and rejects invalid payloads with 400", async () => {
    const { storage, race, r2Writes, cookies, patchRace } = await createSetupHarness("upcoming");

    // 1. Update details with local ISO date-time strings, resolution, multi-code stations, and courses/splits
    const res1 = await patchRace(
      race.id,
      {
        id: "tampered_id",
        orgs: [{ id: "org_b", name: "Tampered Org", country: "NO" }],
        signalChunks: [],
        eqEventId: 99999,
        dbUrl: "memory://tampered",
        categories: [],
        name: "  Kvaløya Vinterrenn 2026  ",
        where: { venue: { id: "v_new", name: "  Kvaløysletta Skistadion  " } },
        active: {
          from: "2026-12-20T09:30",
          until: "2026-12-20T15:45:00",
          timeZone: "Europe/Oslo",
        },
        timing: { resolution: 1000 },
        timers: [
          { serial: 876100008, code: 0, role: "start", name: "Start Gate" },
          { serial: 876300011, code: 70, role: "pass", name: "2.5 km" },
          { serial: 876300011, code: 80, role: "pass", name: "7.5 km" },
          { serial: 876200564, code: 248, role: "finish", name: "Mål" },
        ],
        groups: [
          {
            name: "10 km",
            rounds: 2,
            timers: [
              { name: "2.5 km", role: "pass", km: 2.5, ids: ["876300011:70"] },
              { name: "Mål", role: "finish", km: 10, ids: ["876200564"] },
            ],
          },
        ],
      },
      { cookie: cookies.opA },
    );
    assert.equal(res1.status, 200);
    const json1 = (await res1.json()) as { ok: boolean; race: Race };
    assert.equal(json1.ok, true);
    assert.equal(json1.race.name, "Kvaløya Vinterrenn 2026");
    assert.equal(json1.race.where.venue.name, "Kvaløysletta Skistadion");
    assert.equal(json1.race.timing?.resolution, 1000);
    assert.equal(json1.race.timing?.resolutionMs, undefined);

    // Multi-code serial sharing yields canonical `${serial}:${code}` IDs, unique serial yields `${serial}`
    const timers = json1.race.timers as EmitStation[];
    assert.equal(timers.length, 4);
    assert.equal(timers[0].id, "876100008");
    assert.equal(timers[0].via, "emittiming");
    assert.equal(timers[0].type, "emit");
    assert.equal(timers[1].id, "876300011:70");
    assert.equal(timers[2].id, "876300011:80");
    assert.equal(timers[3].id, "876200564");

    assert.equal(json1.race.groups?.length, 1);
    assert.equal(json1.race.groups?.[0].rounds, 2);
    assert.equal(json1.race.groups?.[0].timers?.[0].km, 2.5);
    assert.equal(json1.race.groups?.[0].timers?.[1].km, 10);

    // Immutable fields preserved in both response and storage
    const stored = await storage.getRace(race.id);
    assert.ok(stored);
    assert.equal(stored.id, race.id);
    assert.deepEqual(stored.orgs, race.orgs);
    assert.deepEqual(stored.signalChunks, race.signalChunks);
    assert.equal(stored.eqEventId, 79991);
    assert.equal(stored.dbUrl, "file:./races/setup_test.db");
    assert.deepEqual(stored.categories, race.categories);
    assert.ok(stored.active.from instanceof Temporal.ZonedDateTime);
    assert.ok(stored.active.until instanceof Temporal.ZonedDateTime);
    assert.equal(stored.active.from.toString(), "2026-12-20T09:30:00+01:00[Europe/Oslo]");
    assert.equal(stored.active.until.toString(), "2026-12-20T15:45:00+01:00[Europe/Oslo]");

    // R2 snapshot publish hook invoked for meta, times, live
    assert.ok(r2Writes.includes(`v0/race/${race.id}/meta.json`));
    assert.ok(r2Writes.includes(`v0/race/${race.id}/times.ndjson`));
    assert.ok(r2Writes.includes(`v0/race/${race.id}/live.ndjson`));

    // 2. ZonedDateTime active window inputs with timezone conversion
    const res2 = await patchRace(
      race.id,
      {
        active: {
          from: "2026-12-21T10:00:00Z",
          until: "2026-12-21T14:00:00+01:00[Europe/Oslo]",
          timeZone: "Europe/Oslo",
        },
        timing: { resolution: 1_000_000_000 },
      },
      { cookie: cookies.opA },
    );
    assert.equal(res2.status, 200);
    const stored2 = await storage.getRace(race.id);
    assert.equal(stored2?.active.from.toString(), "2026-12-21T11:00:00+01:00[Europe/Oslo]");
    assert.equal(stored2?.active.until.toString(), "2026-12-21T14:00:00+01:00[Europe/Oslo]");
    assert.equal(stored2?.timing?.resolution, 1_000_000_000);

    // 3. Reject invalid inputs with 400
    const badPayloads: unknown[] = [
      { name: "   " },
      { name: "x".repeat(161) },
      { active: { from: "2026-12-20T09:00", until: "2026-12-20T12:00", timeZone: "Mars/Olympus" } },
      { active: { from: "2026-12-20T14:00", until: "2026-12-20T09:00", timeZone: "Europe/Oslo" } },
      { active: { from: "not-a-date", until: "2026-12-20T12:00", timeZone: "Europe/Oslo" } },
      { timing: { resolution: 50 } },
      { timing: { resolution: 0 } },
      { groups: [{ name: "", timers: [] }] },
      { groups: [{ name: "5 km", timers: [{ name: "Split", role: "pass", km: -1, ids: [] }] }] },
      { groups: [{ name: "5 km", timers: [{ name: "Split", role: "bogus", km: 2, ids: [] }] }] },
      { timers: [{ serial: 0, code: 10, role: "pass" }] },
      { timers: [{ serial: 876200564, code: 70000, role: "finish" }] },
      { timers: [{ serial: 876200564, code: 248, role: "bogus" }] },
    ];
    for (const bad of badPayloads) {
      const badRes = await patchRace(race.id, bad, { cookie: cookies.opA });
      assert.equal(badRes.status, 400, `Expected 400 for payload ${JSON.stringify(bad)}`);
    }
  });

  it("matches /race/demo/setup route and updates RaceStateMachine in-place via updateRace", () => {
    // 1. Route matching
    setRoutes(routes);
    const setupMatch = findRoute(new URL("https://nanotime.app/race/demo/setup"));
    assert.ok(setupMatch);
    assert.equal(setupMatch.element, "t0-race");
    assert.equal(setupMatch.params.id, "demo");
    assert.equal(setupMatch.params.tab, "setup");

    const athMatch = findRoute(new URL("https://nanotime.app/race/demo/ath-42"));
    assert.equal(athMatch?.element, "t0-race");
    assert.equal(athMatch?.params.athlete, "ath-42");
    assert.equal(athMatch?.params.tab, undefined);

    // 2. RaceStateMachine.updateRace updates race, timeZone, phase, version, rebuildGeneration & notifies subscribers
    const initialRace = makeSeedRace("race_machine_setup", [
      { id: "org_a", name: "Org A", country: "NO" },
    ], "upcoming");
    const starters: Starter[] = [
      {
        id: "ath-1",
        bib: 1,
        gn: "Ada",
        fn: "Lovelace",
        gender: "f",
        cat: "K Senior",
        startplanned: "10:00:00",
        tags: ["1001"],
      },
    ];
    const machine = new RaceStateMachine(initialRace, starters);
    assert.equal(machine.phase, "upcoming");
    assert.equal(machine.timeZone, "Europe/Oslo");

    const prevVersion = machine.version;
    const prevRebuild = machine.rebuildGeneration;
    let notifications = 0;
    const unsub = machine.subscribe(() => {
      notifications++;
    });

    const liveRace = makeSeedRace("race_machine_setup", [
      { id: "org_a", name: "Org A", country: "NO" },
    ], "live");
    liveRace.name = "Updated Live Name";
    liveRace.active.timeZone = "UTC";

    machine.updateRace(liveRace);
    assert.equal(notifications, 1);
    assert.equal(machine.race.name, "Updated Live Name");
    assert.equal(machine.timeZone, "UTC");
    assert.equal(machine.phase, "live");
    assert.equal(machine.version, prevVersion + 1);
    assert.equal(machine.rebuildGeneration, prevRebuild + 1);

    // Subscription stays intact for subsequent updates
    const completedRace = makeSeedRace("race_machine_setup", [
      { id: "org_a", name: "Org A", country: "NO" },
    ], "completed");
    machine.updateRace(completedRace);
    assert.equal(notifications, 2);
    assert.equal(machine.phase, "completed");
    unsub();

    // 3. canEditRace verification
    const makeUser = (role: AuthUser["role"], orgIds: string[]): AuthUser => ({
      sub: "1",
      email: "u@example.com",
      name: "User",
      role,
      canPoll: role !== "viewer",
      canCreateRace: role === "admin" || orgIds.length > 0,
      orgs: orgIds.map((id) => ({ id, name: id })),
    });
    assert.equal(canEditRace(null, liveRace), false);
    assert.equal(canEditRace(makeUser("viewer", []), liveRace), false);
    assert.equal(canEditRace(makeUser("operator", ["org_b"]), liveRace), false);
    assert.equal(canEditRace(makeUser("operator", ["org_a"]), liveRace), true);
    assert.equal(canEditRace(makeUser("admin", []), liveRace), true);
  });

  it("validates links (href, title, hreflang, label) and enforces public/offline visibility + R2 delete on unpublish", async () => {
    const storage = new InMemoryStorage();
    await storage.saveOrg({
      id: "org_a",
      name: "Org A",
      country: "NO",
      adm1: "",
      adm2: "",
      venues: [],
      operators: ["op-a@example.com"],
    });
    const race = makeSeedRace("race_vis_links", [
      { id: "org_a", name: "Org A", country: "NO" },
    ], "upcoming");
    race.public = false;
    await storage.saveRace(race);

    const r2Map = new Map<string, string>();
    const r2Deleted: string[] = [];
    const r2: R2BucketLike = {
      put: async (key, value) => {
        r2Map.set(key, typeof value === "string" ? value : "bin");
      },
      get: async () => null,
      delete: async (keys) => {
        const list = Array.isArray(keys) ? keys : [keys];
        for (const k of list) {
          r2Map.delete(k);
          r2Deleted.push(k);
        }
      },
    };
    const api = createNanotimeApi(storage, new LiveEventBus(), AUTH_CONFIG, r2);
    const opCookie = await makeCookie("op-a@example.com", "Op A");
    const viewerCookie = await makeCookie("viewer@example.com", "Viewer");

    const patch = (body: unknown) =>
      api.fetch(
        new Request(`https://nanotime.app/race/${race.id}`, {
          method: "PATCH",
          headers: {
            origin: "https://nanotime.app",
            "content-type": "application/json",
            cookie: opCookie,
          },
          body: JSON.stringify(body),
        }),
      );

    // Offline race: anonymous/viewer get 404 on race, times, chunks
    assert.equal((await api.fetch(new Request(`https://nanotime.app/race/${race.id}`))).status, 404);
    assert.equal(
      (await api.fetch(new Request(`https://nanotime.app/times/${race.id}`, { headers: { cookie: viewerCookie } }))).status,
      404,
    );
    assert.equal(
      (await api.fetch(new Request(`https://nanotime.app/race/${race.id}/chunks`))).status,
      404,
    );
    // Operator can read offline race
    assert.equal(
      (await api.fetch(new Request(`https://nanotime.app/race/${race.id}`, { headers: { cookie: opCookie } }))).status,
      200,
    );

    // Reject javascript: href and invalid hreflang
    assert.equal(
      (await patch({ links: [{ href: "javascript:alert(1)", label: "XSS" }] })).status,
      400,
    );
    assert.equal(
      (await patch({ links: [{ href: "https://kskilag.no/", hreflang: "bad lang!" }] })).status,
      400,
    );

    // Save valid links while still offline -> NOT written to R2
    const linksRes = await patch({
      links: [
        {
          href: "https://kskilag.no/",
          label: "Klubb",
          title: "Kvaløysletta Skilag",
          hreflang: "nb",
        },
      ],
    });
    assert.equal(linksRes.status, 200);
    const linksJson = (await linksRes.json()) as { race: Race };
    assert.deepEqual(linksJson.race.links, [
      {
        href: "https://kskilag.no/",
        label: "Klubb",
        title: "Kvaløysletta Skilag",
        hreflang: "nb",
      },
    ]);
    assert.equal(r2Map.size, 0);

    // Publish race -> visible to anonymous & written to R2
    const pubRes = await patch({ public: true });
    assert.equal(pubRes.status, 200);
    assert.equal((await api.fetch(new Request(`https://nanotime.app/race/${race.id}`))).status, 200);
    assert.ok(r2Map.has(`v0/race/${race.id}/meta.json`));
    assert.ok(r2Map.has(`v0/race/${race.id}/startlist.ndjson`));

    // Take offline -> deleted from R2 & hidden from anonymous again
    const unpubRes = await patch({ public: false });
    assert.equal(unpubRes.status, 200);
    assert.equal((await api.fetch(new Request(`https://nanotime.app/race/${race.id}`))).status, 404);
    assert.ok(r2Deleted.includes(`v0/race/${race.id}/meta.json`));
    assert.equal(r2Map.size, 0);
  });
});
