import { sprintFinishOrderSnapshot } from "../timing/sprint_finish_order.ts";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import "../helpers/temporal_polyfill.ts";
import { canEditRace } from "../../app/helpers/race_auth.ts";
import { findRoute, setRoutes } from "../../app/routing/router.ts";
import { routes } from "../../app/routing/routes.ts";
import { RaceStateMachine } from "../../app/timing/race_machine.ts";
import { InMemoryStorage } from "../storage/memory.ts";
import type { R2BucketLike, R2HttpMetadata } from "../storage/r2_snapshots.ts";
import { LiveEventBus } from "../timing/live_bus.ts";
import type { EmitStation, Org, Race, Starter } from "../types.ts";
import { createNanotimeApi } from "./api.ts";
import { type AuthConfig, type AuthUser, signPayload } from "./auth.ts";
import { createRaceSyncHandler } from "./race_sync_handler.ts";
import type { EmitTransport } from "../ingest/emit/poller.ts";
import type { EmitIncidentApiV1, EmitUnitStatus } from "../ingest/emit/types.ts";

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

    const timingMatch = findRoute(new URL("https://nanotime.app/race/demo/timing"));
    assert.equal(timingMatch?.element, "t0-race");
    assert.equal(timingMatch?.params.id, "demo");
    assert.equal(timingMatch?.params.tab, "timing");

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

  it("POST /api/race/:id/sync enforces org-scoped auth, ingests Emit passes, invalidates chunk cache, and respects public flag", async () => {
    const storage = new InMemoryStorage();
    await storage.saveOrg({
      id: "org_a",
      name: "Org A",
      country: "NO",
      operators: ["op-a@example.com"],
    });
    await storage.saveOrg({
      id: "org_b",
      name: "Org B",
      country: "NO",
      operators: ["op-b@example.com"],
    });

    const race = makeSeedRace("race_sync_test", [
      { id: "org_a", name: "Org A", country: "NO" },
    ], "live");
    race.public = false;
    race.signalChunks = [];
    race.timers = [
      {
        id: "700123",
        type: "emit",
        serial: 700123,
        code: 90,
        role: "finish",
        via: "https://api.emit.se/v1",
        name: "Mål",
      },
    ];
    race.groups = [
      {
        name: "5 km",
        timers: [{ name: "Mål", role: "finish", ids: ["700123"], km: 5 }],
      },
    ];
    await storage.saveRace(race);

    const fromZdt = Temporal.ZonedDateTime.from(race.active.from);
    const passTime = fromZdt.add({ minutes: 15 });
    const passStamp =
      `${passTime.toPlainDate().toString()}T${passTime.toPlainTime().toString({ smallestUnit: "millisecond" })}`;

    await storage.saveRaceAthlete(race.id, {
      id: "ath_101",
      bib: 101,
      name: "Ingrid Test",
      cat: "M Senior",
      group: "5 km",
      tags: [4233292],
      startplanned: fromZdt.toString(),
    } as Starter);

    const passTimePart = passTime.toPlainTime().toString({
      smallestUnit: "millisecond",
    });
    const passDatePart = passTime.toPlainDate().toString();
    const origMsg =
      `!1\tY700123\tBM\tC90\tM1\tN4233292\tE${passTimePart}\tT00:15:00.000\tD${passDatePart}\tz${passDatePart} ${passTimePart.slice(0, 8)}`;

    const mockTransport: EmitTransport = {
      fetchPage: async (url: string): Promise<EmitIncidentApiV1> => ({
        Incidents: [
          {
            MessageType: "M",
            OriginalMessage: origMsg,
            Id: 1,
            UnitId: 700123,
            IncidentTimeStamp: passStamp,
            TransponderNumber: 4233292,
            PostCode: 90,
            IncidentNumber: 1,
            ServerTimeStamp: passStamp,
          },
        ],
        UnitStatus: {
          SerialNumber: 700123,
          PostCode: 90,
        } as EmitUnitStatus,
        NextRequest: url,
        NextSet: url,
      }),
    };

    const r2Map = new Map<string, string>();
    const r2: R2BucketLike = {
      put: async (key, value) => {
        r2Map.set(key, typeof value === "string" ? value : "bin");
      },
      get: async () => null,
      delete: async (keys) => {
        for (const k of Array.isArray(keys) ? keys : [keys]) r2Map.delete(k);
      },
    };

    const authWithSecret: AuthConfig = {
      ...AUTH_CONFIG,
      pollSecret: "super-poll-secret",
    };

    // Route-level auth check via full createNanotimeApi (race has no timers yet? no, test invalid/401/403/404 first)
    const syncApp = new Hono();
    syncApp.post(
      "/race/:id/sync",
      createRaceSyncHandler(storage, authWithSecret, r2, mockTransport),
    );
    const fullApi = createNanotimeApi(storage, new LiveEventBus(), authWithSecret, r2);

    const opACookie = await makeCookie("op-a@example.com", "Op A");
    const opBCookie = await makeCookie("op-b@example.com", "Op B");
    const viewerCookie = await makeCookie("viewer@example.com", "Viewer");
    const adminCookie = await makeCookie("admin@nanotime.app", "Admin");

    const postSync = (
      app: Hono,
      id: string,
      headers: Record<string, string> = {},
    ) =>
      app.fetch(
        new Request(`https://nanotime.app/race/${id}/sync`, {
          method: "POST",
          headers: {
            origin: "https://nanotime.app",
            ...headers,
          },
        }),
      );

    // 400 invalid ID, 401 unauthenticated, 403 viewer/wrong-org, 404 unknown race
    assert.equal((await postSync(fullApi, "bad..id", { cookie: opACookie })).status, 400);
    assert.equal((await postSync(fullApi, race.id)).status, 401);
    assert.equal((await postSync(fullApi, race.id, { cookie: viewerCookie })).status, 403);
    assert.equal((await postSync(fullApi, race.id, { cookie: opBCookie })).status, 403);
    assert.equal((await postSync(fullApi, "missing_race", { cookie: opACookie })).status, 404);

    // Warm dual chunk cache while 0 signals exist (for operator)
    const beforeChunksRes = await fullApi.fetch(
      new Request(`https://nanotime.app/race/${race.id}/chunks`, {
        headers: { cookie: opACookie },
      }),
    );
    assert.equal(beforeChunksRes.status, 200);
    const beforeChunks = (await beforeChunksRes.json()) as { chunks: unknown[] };
    assert.equal(beforeChunks.chunks.length, 0);

    // Org operator triggers sync on offline race -> ingests 1 incident, stays off R2
    const opRes = await postSync(syncApp, race.id, { cookie: opACookie });
    assert.equal(opRes.status, 200);
    const opJson = (await opRes.json()) as {
      ok: boolean;
      summary: { serials: number[]; fetched: number; inserted: number; errors: string[] };
    };
    assert.equal(opJson.ok, true);
    assert.deepEqual(opJson.summary.serials, [700123]);
    assert.equal(opJson.summary.fetched, 1);
    assert.equal(opJson.summary.inserted, 1);
    assert.deepEqual(opJson.summary.errors, []);
    assert.equal(r2Map.size, 0, "offline race sync must not publish to R2");

    // Dual chunk cache was invalidated -> chunks endpoint now returns the signal chunk immediately
    const afterChunksRes = await fullApi.fetch(
      new Request(`https://nanotime.app/race/${race.id}/chunks`, {
        headers: { cookie: opACookie },
      }),
    );
    assert.equal(afterChunksRes.status, 200);
    const afterChunks = (await afterChunksRes.json()) as {
      chunks: Array<{ seq: number; name: string; lines: number }>;
    };
    assert.equal(afterChunks.chunks.length, 1);
    assert.ok(afterChunks.chunks[0].lines >= 1);

    // Admin and pollSecret also authorized; once public, sync publishes to R2
    race.public = true;
    await storage.saveRace(race);
    const adminRes = await postSync(syncApp, race.id, { cookie: adminCookie });
    assert.equal(adminRes.status, 200);
    const secretRes = await syncApp.fetch(
      new Request(`https://nanotime.app/race/${race.id}/sync?full=1`, {
        method: "POST",
        headers: { authorization: "Bearer super-poll-secret" },
      }),
    );
    assert.equal(secretRes.status, 200);
    assert.ok(r2Map.has(`v0/race/${race.id}/meta.json`), "public race sync publishes to R2");
  });

  it("RaceStateMachine.refreshFromServer() loads newly synced chunks even on upcoming races", async (t) => {
    const race = makeSeedRace("race_refresh_upcoming", [], "upcoming");
    race.signalChunks = [];
    const machine = new RaceStateMachine(race, [
      { bib: 1, name: "A", cat: "M Senior", tags: [111] } as Starter,
    ]);

    t.after(() => machine.stop());
    let manifestCalls = 0;
    let chunksToReturn: Array<{ seq: number; name: string; lines: number }> = [];
    const chunkBody = JSON.stringify({
      v: 1,
      id: "ev_1",
      ns: "1700000000000000000",
      sub: "1",
      kind: "pass",
      at: "2026-01-01T10:00:00+01:00",
      src: "emit",
      by: "emit:700123",
      station: { id: "700123", name: "Mål", role: "finish" },
      emit: { unit: 700123, code: 90, incident: 1, tag: 111 },
    });

    machine.start({
      fetchChunkManifest: async (_id, afterSeq) => {
        manifestCalls++;
        return {
          status: "upcoming",
          lastSeq: chunksToReturn.length,
          chunks: chunksToReturn.filter((c) => c.seq > afterSeq),
        };
      },
      fetchSignalChunk: async () => chunkBody,
    });

    // Upcoming races load their manifest once, then poll slowly.
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(manifestCalls, 1);
    assert.equal(machine.signalLog.length, 0);

    // Operator clicks "Fetch timing": server now has 1 chunk
    chunksToReturn = [{ seq: 1, name: "000001-aabbccddeeff.ndjson", lines: 1 }];
    const added = await machine.refreshFromServer();
    assert.equal(manifestCalls, 2);
    assert.equal(added, 1);
    assert.equal(machine.signalLog.length, 1);
    machine.stop();
  });

  it("validates competition, startType, runs, sibling timing preservation, POST /race, and R2 scrub on switch to ideal", async () => {
    const { storage, orgA, race, app, cookies, patchRace, r2Writes } =
      await createSetupHarness("completed");
    race.public = true;
    race.active = {
      from: Temporal.ZonedDateTime.from("2026-04-20T18:00:00+02:00[Europe/Oslo]"),
      until: Temporal.ZonedDateTime.from("2026-04-20T21:00:00+02:00[Europe/Oslo]"),
      timeZone: "Europe/Oslo",
    };
    race.timers = [
      { id: "870100044", serial: 870100044, type: "emit", name: "Mål", role: "finish", via: "emittiming", code: 248 },
    ];
    await storage.saveRace(race);
    await storage.saveRaceAthlete(race.id, {
      id: "ath-scrub",
      bib: 201,
      gn: "Unpaired",
      fn: "Runner",
      gender: "",
      cat: "Idealtid",
      tags: ["46"],
      startplanned: "18:15:00",
    });
    await storage.saveRaceTagSignal({
      raceId: race.id,
      tag: "46",
      timer: "870100044",
      seq: 1n,
      ns: Temporal.ZonedDateTime.from("2026-04-20T18:18:39.465+02:00[Europe/Oslo]").epochNanoseconds,
      id: "emit:1",
    });

    // Validation 400 guards
    const invalidPayloads: unknown[] = [
      { competition: "relay" },
      { startType: "wave" },
      { competition: "ideal", runs: [{ run: 1, start: "18:15:00" }] },
      { runs: [{ run: 2, start: "18:15:00" }] },
      { runs: [{ run: 1, start: "18:20:00", end: "18:15:00" }] },
      {
        runs: [
          { run: 1, start: "18:15:00", end: "18:40:00" },
          { run: 2, start: "18:35:00", end: "18:50:00" },
        ],
      },
      { runs: [{ run: 1, start: "18:15:00", durationMinutes: 0 }] },
      { timing: { minElapsedSeconds: -1 } },
      { timing: { bucketResolutionMs: 0 } },
    ];
    for (const payload of invalidPayloads) {
      const bad = await patchRace(race.id, payload, { cookie: cookies.opA });
      assert.equal(bad.status, 400, `Expected 400 for ${JSON.stringify(payload)}`);
    }

    // Valid Ideal PATCH + R2 signal scrub
    r2Writes.length = 0;
    const validIdeal = await patchRace(
      race.id,
      {
        competition: "ideal",
        startType: "mass",
        runs: [
          { run: 1, label: "Run 1", start: "18:15:00", durationMinutes: 14, minElapsedSeconds: 2 },
          { run: 2, label: "Run 2", start: "18:35:00", durationMinutes: 14, minElapsedSeconds: 2 },
        ],
        timing: { resolution: 1000, minElapsedSeconds: 2, bucketResolutionMs: 1000 },
      },
      { cookie: cookies.opA },
    );
    assert.equal(validIdeal.status, 200);
    const idealJson = (await validIdeal.json()) as { ok: boolean; race: Race };
    assert.equal(idealJson.race.competition, "ideal");
    assert.equal(idealJson.race.startType, "mass");
    assert.equal(idealJson.race.runs?.length, 2);
    // R2 snapshots rebuilt and unpaired Round 1 signal chunk scrubbed
    assert.ok(r2Writes.includes(`v0/race/${race.id}/meta.json`));
    assert.equal((await storage.listRaceSignalChunks(race.id, 0)).length, 0);

    // Sibling timing preservation: patching resolution alone preserves minElapsedSeconds & bucketResolutionMs
    const resOnly = await patchRace(
      race.id,
      { timing: { resolution: 100 } },
      { cookie: cookies.opA },
    );
    assert.equal(resOnly.status, 200);
    const afterResOnly = (await storage.getRace(race.id))!;
    assert.equal(afterResOnly.timing?.resolution, 100);
    assert.equal(afterResOnly.timing?.minElapsedSeconds, 2);
    assert.equal(afterResOnly.timing?.bucketResolutionMs, 1000);

    // Patching minElapsedSeconds alone preserves resolution & bucketResolutionMs
    const minOnly = await patchRace(
      race.id,
      { timing: { minElapsedSeconds: 5 } },
      { cookie: cookies.opA },
    );
    assert.equal(minOnly.status, 200);
    const afterMinOnly = (await storage.getRace(race.id))!;
    assert.equal(afterMinOnly.timing?.resolution, 100);
    assert.equal(afterMinOnly.timing?.minElapsedSeconds, 5);
    assert.equal(afterMinOnly.timing?.bucketResolutionMs, 1000);

    // Null deletes optional keys
    const clearPatch = await patchRace(
      race.id,
      { competition: null, startType: null, runs: null, timing: { minElapsedSeconds: null } },
      { cookie: cookies.opA },
    );
    assert.equal(clearPatch.status, 200);
    const afterClear = (await storage.getRace(race.id))!;
    assert.equal(afterClear.competition, undefined);
    assert.equal(afterClear.startType, undefined);
    assert.equal(afterClear.runs, undefined);
    assert.equal(afterClear.timing?.minElapsedSeconds, undefined);
    assert.equal(afterClear.timing?.resolution, 100);

    // POST /api/race accepts optional competition/startType/runs and rejects ideal <2 runs
    const postBad = await app.request("https://nanotime.app/api/race", {
      method: "POST",
      headers: {
        cookie: cookies.opA,
        origin: "https://nanotime.app",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        name: "Bad Ideal",
        date: "2026-04-20",
        orgId: orgA.id,
        competition: "ideal",
      }),
    });
    assert.equal(postBad.status, 400);

    const postOk = await app.request("https://nanotime.app/api/race", {
      method: "POST",
      headers: {
        cookie: cookies.opA,
        origin: "https://nanotime.app",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        name: "Good Ideal",
        date: "2026-04-20",
        orgId: orgA.id,
        competition: "ideal",
        startType: "mass",
        runs: [
          { run: 1, start: "18:15:00", durationMinutes: 14 },
          { run: 2, start: "18:35:00", durationMinutes: 14 },
        ],
      }),
    });
    assert.equal(postOk.status, 201);
    const createdJson = (await postOk.json()) as { race: Race };
    assert.equal(createdJson.race.competition, "ideal");
    assert.equal(createdJson.race.startType, "mass");
    assert.equal(createdJson.race.runs?.length, 2);
  });
});

it("Sprint API validates the roster and lets an operator change or clear one shared heat start", async () => {
  const { race, storage, patchRace, cookies, app } = await createSetupHarness();
  await storage.saveRace({ ...race, active: { from: "2026-12-19T09:00:00+01:00[Europe/Oslo]", until: "2026-12-19T23:59:00+01:00[Europe/Oslo]", timeZone: "Europe/Oslo" } });
  const athletes: Starter[] = Array.from({ length: 6 }, (_, i) => ({ id: `sprint-${i}`, gn: "Skier", fn: String(i), bib: i + 1, tags: [`00AB${i}`], cat: "Menn junior", gender: "m", startplanned: "12:00:00" }));
  await storage.saveRaceAthletes(race.id, athletes);
  const config = { classes: [{ cat: "Menn junior", prologueEnd: "13:20:00", heats: [{ id: "q1", round: "quarterfinal", number: 1, plannedStart: "13:50:00", end: "13:56:00", entries: athletes.map((a, i) => ({ athleteId: a.id, bib: 701 + i })) }] }] };
  const invalid = structuredClone(config); invalid.classes[0].heats[0].entries[0].athleteId = "missing";
  assert.equal((await patchRace(race.id, { competition: "sprint", sprint: invalid }, { cookie: cookies.opA })).status, 400);
  assert.equal((await patchRace(race.id, { competition: "sprint", startType: "individual", sprint: config }, { cookie: cookies.opA })).status, 200);
  const request = { sprintHeatStart: { heatId: "q1", gun: "13:50:02.125", expectedGun: null } };
  assert.equal((await patchRace(race.id, request)).status, 401);
  assert.equal((await patchRace(race.id, request, { cookie: cookies.opB })).status, 403);
  assert.equal((await patchRace(race.id, request, { cookie: cookies.opA })).status, 200);
  assert.equal((await patchRace(race.id, request, { cookie: cookies.opA })).status, 200); // idempotent retry
  assert.equal((await patchRace(race.id, { sprintHeatStart: { ...request.sprintHeatStart, gun: "13:50:05.000" } }, { cookie: cookies.opA })).status, 400); // stale conflicting edit
  assert.equal((await storage.getRace(race.id))?.sprint?.classes[0].heats[0].gun, "13:50:02.125");
  const response = await app.request(`https://nanotime.app/api/race/${race.id}/chunks?after=0`, { headers: { cookie: cookies.opA } });
  const manifest = await response.json();
  assert.equal(manifest.competitionConfig.sprint.classes[0].heats[0].gun, "13:50:02.125");
  assert.equal((await patchRace(race.id, { sprintHeatStart: { heatId: "q1", gun: null, expectedGun: "13:50:02.125" } }, { cookie: cookies.opA })).status, 200);
  assert.equal((await storage.getRace(race.id))?.sprint?.classes[0].heats[0].gun, undefined);
  assert.equal((await storage.listRaceAthletes(race.id))[0].bib, 1);
});


it("Sprint qualification switches require an authorized operator, persist through manifests and reset to Auto", async () => {
  const { race, storage, patchRace, cookies, app } = await createSetupHarness();
  await storage.saveRace({ ...race, active: { from: "2026-12-19T09:00:00+01:00[Europe/Oslo]", until: "2026-12-19T23:59:00+01:00[Europe/Oslo]", timeZone: "Europe/Oslo" } });
  const athletes: Starter[] = Array.from({ length: 6 }, (_, i) => ({ id: `sprint-${i}`, gn: "Skier", fn: String(i), bib: i + 1, tags: [`00AB${i}`], cat: "Menn junior", gender: "m", startplanned: "12:00:00" }));
  await storage.saveRaceAthletes(race.id, athletes);
  const config = { classes: [{ cat: "Menn junior", prologueEnd: "13:20:00", heats: [{ id: "q1", round: "quarterfinal", number: 1, plannedStart: "13:50:00", end: "13:56:00", entries: athletes.map((a, i) => ({ athleteId: a.id, bib: 701 + i })) }] }] };
  assert.equal((await patchRace(race.id, { competition: "sprint", startType: "individual", sprint: config }, { cookie: cookies.opA })).status, 200);
  const decision = { heatId: "q1", athleteId: "sprint-0", qualification: "Q", expectedQualification: null };
  assert.equal((await patchRace(race.id, { sprintQualification: decision })).status, 401);
  assert.equal((await patchRace(race.id, { sprintQualification: decision }, { cookie: cookies.opB })).status, 403);
  assert.equal((await patchRace(race.id, { sprintQualification: decision }, { cookie: cookies.opA })).status, 200);
  assert.equal((await patchRace(race.id, { sprintQualification: decision }, { cookie: cookies.opA })).status, 200);
  assert.equal((await patchRace(race.id, { sprintQualification: { ...decision, qualification: false } }, { cookie: cookies.opA })).status, 400);
  assert.equal((await patchRace(race.id, { sprintQualification: decision, sprint: config }, { cookie: cookies.opA })).status, 400);
  assert.equal((await patchRace(race.id, { sprintQualification: { ...decision, athleteId: "missing" } }, { cookie: cookies.opA })).status, 400);
  const response = await app.request(`https://nanotime.app/api/race/${race.id}/chunks?after=0`, { headers: { cookie: cookies.opA } });
  const manifest = await response.json();
  assert.equal(manifest.competitionConfig.sprint.classes[0].heats[0].entries[0].qualification, "Q");
  assert.equal((await patchRace(race.id, { sprintQualification: { ...decision, qualification: null, expectedQualification: "Q" } }, { cookie: cookies.opA })).status, 200);
  assert.deepEqual((await storage.getRace(race.id))?.sprint, config);
  assert.equal((await storage.listRaceAthletes(race.id))[0].bib, 1);
});


it("Sprint order and schedule patches require authorization, validate edits and publish them to live clients", async () => {
  const { race, storage, patchRace, cookies, app } = await createSetupHarness();
  const athletes: Starter[] = Array.from({ length: 6 }, (_, i) => ({ id: `review-${i}`, gn: "Review", fn: String(i), bib: i + 1, tags: [`review-tag-${i}`], cat: "Junior", gender: "m", startplanned: "12:00:00" }));
  await storage.saveRaceAthletes(race.id, athletes);
  const sprint: NonNullable<Race["sprint"]> = { classes: [{ cat: "Junior", prologueEnd: "13:20:00", heats: [{ id: "f1", round: "final", number: 1, plannedStart: "14:50:00", end: "15:00:00", entries: athletes.map((a, i) => ({ athleteId: a.id, bib: 701 + i })) }] }] };
  await storage.saveRace({ ...race, competition: "sprint", startType: "individual", sprint, active: { from: "2026-12-19T09:00:00+01:00[Europe/Oslo]", until: "2026-12-19T23:59:00+01:00[Europe/Oslo]", timeZone: "Europe/Oslo" } });
  const heat = sprint.classes[0].heats[0];
  const order = { heatId: heat.id, expectedEntries: sprintFinishOrderSnapshot(heat), places: heat.entries.map((e, i) => ({ athleteId: e.athleteId, place: 6 - i })) };
  const schedule = { heatId: heat.id, plannedStart: "14:51:00", expectedPlannedStart: heat.plannedStart };
  for (const patch of [{ sprintFinishOrder: order }, { sprintHeatSchedule: schedule }]) {
    assert.equal((await patchRace(race.id, patch)).status, 401);
    assert.equal((await patchRace(race.id, patch, { cookie: cookies.opB })).status, 403);
    assert.equal((await patchRace(race.id, patch, { cookie: cookies.opA })).status, 200);
    assert.equal((await patchRace(race.id, patch, { cookie: cookies.opA })).status, 200);
  }
  assert.equal((await patchRace(race.id, { sprintFinishOrder: { ...order, places: null } }, { cookie: cookies.opA })).status, 400);
  assert.equal((await patchRace(race.id, { sprintFinishOrder: order, sprintHeatSchedule: schedule }, { cookie: cookies.opA })).status, 400);
  assert.equal((await patchRace(race.id, { sprintFinishOrder: order, sprint }, { cookie: cookies.opA })).status, 400);
  assert.equal((await patchRace(race.id, { sprintHeatSchedule: { ...schedule, plannedStart: "14:52:00" } }, { cookie: cookies.opA })).status, 400);
  const response = await app.request(`https://nanotime.app/api/race/${race.id}/chunks?after=0`, { headers: { cookie: cookies.opA } });
  const manifest = await response.json();
  const published = manifest.competitionConfig.sprint.classes[0].heats[0];
  assert.deepEqual(published.entries.map(e => e.place), [6, 5, 4, 3, 2, 1]);
  assert.equal(published.plannedStart, "14:51:00");
  assert.equal(published.end, "15:01:00");
  const saved = (await storage.getRace(race.id))!.sprint!.classes[0].heats[0];
  assert.equal((await patchRace(race.id, { sprintFinishOrder: { ...order, expectedEntries: sprintFinishOrderSnapshot(saved), places: null } }, { cookie: cookies.opA })).status, 200);
  assert.ok((await storage.getRace(race.id))!.sprint!.classes[0].heats[0].entries.every(e => e.place === undefined));
  assert.deepEqual(await storage.listRaceAthletes(race.id), athletes);
});

it("keeps sport and discipline optional and validates, persists, and resets them across POST, PATCH, GET, racelist, and R2 meta.json", async () => {
  const storage = new InMemoryStorage();
  const orgA: Org = {
    id: "org_cls",
    name: "Classification IL",
    country: "NO",
    adm1: "Troms",
    adm2: "Tromsø",
    venues: [{ id: "v1", name: "Storelva" }],
    operators: ["op@cls.no"],
  };
  await storage.saveOrg(orgA);

  const r2Writes = new Map<string, string>();
  const fakeR2: R2BucketLike = {
    async put(key, val) {
      r2Writes.set(key, typeof val === "string" ? val : "");
    },
    async get() {
      return null;
    },
  };
  const notifications: Array<{ type: string; raceId: string; reason?: string }> = [];
  const notifier = {
    async notify(ev: { type: string; raceId: string; reason?: string }) {
      notifications.push(ev);
    },
  };

  const api = createNanotimeApi(
    storage,
    new LiveEventBus(),
    AUTH_CONFIG,
    fakeR2,
    undefined,
    notifier,
  );
  const app = new Hono();
  app.route("/api", api);

  const opCookie = await makeCookie("op@cls.no", "Op Cls");
  const jsonHeaders = {
    cookie: opCookie,
    origin: "https://nanotime.app",
    "sec-fetch-site": "same-origin",
    "content-type": "application/json",
  };

  // 1. POST /api/race without sport/discipline keeps them unset (never fabricated)
  const createUnsetRes = await app.request("https://nanotime.app/api/race", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({
      name: "Atomicrennet -fristil intervallstart",
      date: "2026-12-20",
      orgId: orgA.id,
    }),
  });
  assert.equal(createUnsetRes.status, 201);
  const createdUnset = (await createUnsetRes.json()) as { race: Race };
  assert.equal(createdUnset.race.sport, undefined);
  assert.equal(createdUnset.race.discipline, undefined);
  assert.equal("sport" in createdUnset.race, false);
  assert.equal("discipline" in createdUnset.race, false);

  // 2. POST /api/race rejects invalid sport/discipline and accepts explicit canonical & custom values
  for (const badBody of [
    { name: "Bad", date: "2026-12-20", orgId: orgA.id, sport: "" },
    { name: "Bad", date: "2026-12-20", orgId: orgA.id, sport: "   " },
    { name: "Bad", date: "2026-12-20", orgId: orgA.id, sport: "x".repeat(65) },
    { name: "Bad", date: "2026-12-20", orgId: orgA.id, discipline: 123 },
    { name: "Bad", date: "2026-12-20", orgId: orgA.id, discipline: "y".repeat(65) },
  ]) {
    const badRes = await app.request("https://nanotime.app/api/race", {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify(badBody),
    });
    assert.equal(badRes.status, 400);
  }

  const createCanonicalRes = await app.request("https://nanotime.app/api/race", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({
      name: "Explicit Langrenn Race",
      date: "2026-12-20",
      orgId: orgA.id,
      sport: "  Langrenn  ",
      discipline: "  Classical  ",
    }),
  });
  assert.equal(createCanonicalRes.status, 201);
  const createdCanonical = (await createCanonicalRes.json()) as { race: Race };
  assert.equal(createdCanonical.race.sport, "Langrenn");
  assert.equal(createdCanonical.race.discipline, "Classical");

  const createCustomRes = await app.request("https://nanotime.app/api/race", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({
      name: "Custom Biathlon Race",
      date: "2026-12-20",
      orgId: orgA.id,
      sport: "  Skiskyting  ",
      discipline: "  Sprint  ",
    }),
  });
  assert.equal(createCustomRes.status, 201);
  const createdCustom = (await createCustomRes.json()) as { race: Race };
  assert.equal(createdCustom.race.sport, "Skiskyting");
  assert.equal(createdCustom.race.discipline, "Sprint");

  // 3. PATCH /api/race/:id validates, persists, updates R2 meta.json, preserves notifier hook, and supports null clear
  for (const badPatch of [
    { sport: "" },
    { sport: "   " },
    { sport: 42 },
    { sport: "a".repeat(65) },
    { discipline: "" },
    { discipline: false },
    { discipline: "b".repeat(65) },
  ]) {
    const badRes = await app.request(
      `https://nanotime.app/api/race/${createdUnset.race.id}`,
      {
        method: "PATCH",
        headers: jsonHeaders,
        body: JSON.stringify(badPatch),
      },
    );
    assert.equal(badRes.status, 400);
  }

  // Publishing unset race omits sport & discipline in R2 meta.json, GET, and list
  const pubUnsetRes = await app.request(
    `https://nanotime.app/api/race/${createdUnset.race.id}`,
    {
      method: "PATCH",
      headers: jsonHeaders,
      body: JSON.stringify({ public: true }),
    },
  );
  assert.equal(pubUnsetRes.status, 200);
  const pubUnsetJson = (await pubUnsetRes.json()) as { race: Race };
  assert.equal(pubUnsetJson.race.sport, undefined);
  assert.equal(pubUnsetJson.race.discipline, undefined);
  assert.equal("sport" in pubUnsetJson.race, false);
  assert.equal("discipline" in pubUnsetJson.race, false);

  const metaUnset = JSON.parse(
    r2Writes.get(`v0/race/${createdUnset.race.id}/meta.json`)!,
  ) as { race: Race };
  assert.equal(metaUnset.race.sport, undefined);
  assert.equal(metaUnset.race.discipline, undefined);
  assert.equal("sport" in metaUnset.race, false);
  assert.equal("discipline" in metaUnset.race, false);

  const patchCustomRes = await app.request(
    `https://nanotime.app/api/race/${createdUnset.race.id}`,
    {
      method: "PATCH",
      headers: jsonHeaders,
      body: JSON.stringify({
        sport: "  Rulleski  ",
        discipline: "  Freestyle  ",
      }),
    },
  );
  assert.equal(patchCustomRes.status, 200);
  const patchedCustom = (await patchCustomRes.json()) as { race: Race };
  assert.equal(patchedCustom.race.sport, "Rulleski");
  assert.equal(patchedCustom.race.discipline, "Freestyle");
  assert.equal(notifications.at(-1)?.type, "meta");
  assert.equal(notifications.at(-1)?.reason, "setup");

  const metaObj = JSON.parse(
    r2Writes.get(`v0/race/${createdUnset.race.id}/meta.json`)!,
  ) as { race: Race };
  assert.equal(metaObj.race.sport, "Rulleski");
  assert.equal(metaObj.race.discipline, "Freestyle");

  const getRes = await app.request(
    `https://nanotime.app/api/race/${createdUnset.race.id}`,
  );
  assert.equal(getRes.status, 200);
  const getJson = (await getRes.json()) as { race: Race };
  assert.equal(getJson.race.sport, "Rulleski");
  assert.equal(getJson.race.discipline, "Freestyle");

  const listRes = await app.request("https://nanotime.app/api/race/list");
  assert.equal(listRes.status, 200);
  const listed = (await listRes.text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Race);
  const listedRace = listed.find((r) => r.id === createdUnset.race.id);
  assert.equal(listedRace?.sport, "Rulleski");
  assert.equal(listedRace?.discipline, "Freestyle");

  // RFC 7396 null deletes stored fields and omits them from API response, GET, and R2 meta.json
  const resetRes = await app.request(
    `https://nanotime.app/api/race/${createdUnset.race.id}`,
    {
      method: "PATCH",
      headers: jsonHeaders,
      body: JSON.stringify({ sport: null, discipline: null }),
    },
  );
  assert.equal(resetRes.status, 200);
  const resetJson = (await resetRes.json()) as { race: Race };
  assert.equal(resetJson.race.sport, undefined);
  assert.equal(resetJson.race.discipline, undefined);
  assert.equal("sport" in resetJson.race, false);
  assert.equal("discipline" in resetJson.race, false);

  const storedReset = await storage.getRace(createdUnset.race.id);
  assert.equal(storedReset?.sport, undefined);
  assert.equal(storedReset?.discipline, undefined);

  const metaReset = JSON.parse(
    r2Writes.get(`v0/race/${createdUnset.race.id}/meta.json`)!,
  ) as { race: Race };
  assert.equal(metaReset.race.sport, undefined);
  assert.equal(metaReset.race.discipline, undefined);
  assert.equal("sport" in metaReset.race, false);
  assert.equal("discipline" in metaReset.race, false);

  const getAfterResetRes = await app.request(
    `https://nanotime.app/api/race/${createdUnset.race.id}`,
  );
  assert.equal(getAfterResetRes.status, 200);
  const getAfterResetJson = (await getAfterResetRes.json()) as { race: Race };
  assert.equal(getAfterResetJson.race.sport, undefined);
  assert.equal(getAfterResetJson.race.discipline, undefined);
  assert.equal("sport" in getAfterResetJson.race, false);
  assert.equal("discipline" in getAfterResetJson.race, false);
});

it("PATCH /api/race/:id republishes signal chunks and manifest when standard race toggles private->public or self-heals empty manifest", async () => {
  const storage = new InMemoryStorage();
  await storage.saveOrg({
    id: "org_a",
    name: "Org A",
    country: "NO",
    operators: ["op-a@example.com"],
  });

  const race = makeSeedRace(
    "race_republish_chunks",
    [{ id: "org_a", name: "Org A", country: "NO" }],
    "completed",
  );
  race.public = true;
  race.timers = [
    {
      id: "876200564",
      type: "emit",
      serial: 876200564,
      code: 248,
      role: "finish",
      via: "https://api.emit.se/v1",
      name: "Mål",
    },
  ];
  race.groups = [
    {
      name: "5 km",
      timers: [{ name: "Mål", role: "finish", ids: ["876200564:248"], km: 5 }],
    },
  ];
  await storage.saveRace(race);
  await storage.saveRaceAthletes(race.id, [
    {
      id: "ath_1",
      type: "athlete",
      bib: 1,
      gn: "Ada",
      fn: "Lovelace",
      gender: "f",
      group: "5 km",
      cat: "Kvinner",
      startplanned: "11:00:00",
      tags: ["4417978"],
    },
  ]);

  const finishNs = Temporal.ZonedDateTime.from(race.active.from)
    .add({ minutes: 15 })
    .epochNanoseconds;
  await storage.saveRaceTagSignal({
    raceId: race.id,
    timer: "876200564",
    code: 248,
    tag: "4417978",
    seq: 1n,
    ns: finishNs,
  });

  const r2Store = new Map<string, string | Uint8Array>();
  const r2: R2BucketLike = {
    put: async (key, value) => {
      if (typeof value === "string") {
        r2Store.set(key, value);
      } else if (value instanceof ArrayBuffer) {
        r2Store.set(key, new Uint8Array(value.slice(0)));
      } else if (ArrayBuffer.isView(value)) {
        r2Store.set(
          key,
          new Uint8Array(
            value.buffer.slice(
              value.byteOffset,
              value.byteOffset + value.byteLength,
            ),
          ),
        );
      }
    },
    get: async (key) => {
      const val = r2Store.get(key);
      if (val === undefined) return null;
      return {
        body: null,
        text: async () =>
          typeof val === "string" ? val : new TextDecoder().decode(val),
        arrayBuffer: async () =>
          typeof val === "string"
            ? new TextEncoder().encode(val).buffer
            : val.slice().buffer,
      };
    },
    delete: async (keys) => {
      for (const k of Array.isArray(keys) ? keys : [keys]) {
        r2Store.delete(k);
      }
    },
    list: async (opts) => ({
      objects: [...r2Store.keys()]
        .filter((k) => !opts?.prefix || k.startsWith(opts.prefix))
        .map((key) => ({ key })),
      truncated: false,
    }),
  };

  const api = createNanotimeApi(storage, new LiveEventBus(), AUTH_CONFIG, r2);
  const opCookie = await makeCookie("op-a@example.com", "Op A");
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

  // 1. Take race offline -> wipes R2 snapshots and D1 chunk manifest
  const unpubRes = await patch({ public: false });
  assert.equal(unpubRes.status, 200);
  assert.equal(r2Store.size, 0);
  assert.equal((await storage.listRaceSignalChunks(race.id, 0)).length, 0);

  // 2. Re-publish standard race -> MUST rebuild & upload signal/*.nte0 + manifest + meta.json signalChunks
  const repubRes = await patch({ public: true });
  assert.equal(repubRes.status, 200);

  const storedChunks = await storage.listRaceSignalChunks(race.id, 0);
  assert.equal(storedChunks.length, 1);
  const chunkName = storedChunks[0].name;
  assert.ok(chunkName.endsWith(".nte0"));
  assert.ok(
    r2Store.has(`v0/race/${race.id}/signal/${chunkName}`),
    "signal chunk must be uploaded to R2 when republishing a standard race",
  );
  const metaAfterRepub = JSON.parse(
    r2Store.get(`v0/race/${race.id}/meta.json`) as string,
  ) as { race: Race };
  assert.equal(metaAfterRepub.race.signalChunks?.length, 1);
  assert.equal(metaAfterRepub.race.signalChunks?.[0].name, chunkName);

  // Public signal endpoint must serve the republished chunk directly from R2
  const sigRes = await api.fetch(
    new Request(`https://nanotime.app/race/${race.id}/signal/${chunkName}`),
  );
  assert.equal(sigRes.status, 200);
  assert.equal(sigRes.headers.get("x-nanotime-source"), "r2");

  // 3. Self-heal an already-broken public race with missing R2 signal chunks & empty manifest
  await storage.replaceRaceSignalChunks(race.id, []);
  r2Store.delete(`v0/race/${race.id}/signal/${chunkName}`);
  const healRes = await patch({ name: "Healed Race Name" });
  assert.equal(healRes.status, 200);
  const healedChunks = await storage.listRaceSignalChunks(race.id, 0);
  assert.equal(healedChunks.length, 1);
  assert.ok(r2Store.has(`v0/race/${race.id}/signal/${healedChunks[0].name}`));
  const healedMeta = JSON.parse(
    r2Store.get(`v0/race/${race.id}/meta.json`) as string,
  ) as { race: Race };
  assert.equal(healedMeta.race.signalChunks?.length, 1);
});

it("PATCH /api/race/:id and POST /api/race handle R2 / R2_PRIVATE visibility toggling (false->false, false->true, true->false) and Ideal Run 1 redaction", async () => {
  const storage = new InMemoryStorage();
  await storage.saveOrg({
    id: "org_vis",
    name: "Vis IL",
    country: "NO",
    operators: ["op@vis.no"],
  });

  type Entry = { body: string | Uint8Array; httpMetadata?: R2HttpMetadata };
  const makeBucket = () => {
    const map = new Map<string, Entry>();
    const bucket: R2BucketLike & { map: Map<string, Entry> } = {
      map,
      put: async (key, value, opts) => {
        if (typeof value === "string") {
          map.set(key, { body: value, httpMetadata: opts?.httpMetadata });
        } else if (value instanceof ArrayBuffer) {
          map.set(key, { body: new Uint8Array(value.slice(0)), httpMetadata: opts?.httpMetadata });
        } else if (ArrayBuffer.isView(value)) {
          map.set(key, {
            body: new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength)),
            httpMetadata: opts?.httpMetadata,
          });
        }
      },
      get: async (key) => {
        const entry = map.get(key);
        if (!entry) return null;
        return {
          body: null,
          httpMetadata: entry.httpMetadata,
          text: async () =>
            typeof entry.body === "string"
              ? entry.body
              : new TextDecoder().decode(entry.body),
          arrayBuffer: async () =>
            typeof entry.body === "string"
              ? new TextEncoder().encode(entry.body).buffer
              : entry.body.slice().buffer,
        };
      },
      delete: async (keys) => {
        for (const k of Array.isArray(keys) ? keys : [keys]) {
          map.delete(k);
        }
      },
      list: async (opts) => ({
        objects: [...map.keys()]
          .filter((k) => !opts?.prefix || k.startsWith(opts.prefix))
          .map((key) => ({ key })),
        truncated: false,
      }),
    };
    return bucket;
  };

  const r2Public = makeBucket();
  const r2Private = makeBucket();
  const api = createNanotimeApi(
    storage,
    new LiveEventBus(),
    AUTH_CONFIG,
    r2Public,
    undefined,
    undefined,
    r2Private,
  );
  const opCookie = await makeCookie("op@vis.no", "Vis Op");
  const jsonHeaders = {
    origin: "https://nanotime.app",
    "content-type": "application/json",
    cookie: opCookie,
  };

  // 1. POST /api/race (public: false) seeds initial snapshots ONLY to R2_PRIVATE
  const createRes = await api.fetch(
    new Request("https://nanotime.app/race", {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        name: "Private Ideal Toggle Race",
        date: "2026-04-20",
        orgId: "org_vis",
        competition: "ideal",
        startType: "mass",
        runs: [
          { run: 1, label: "Run 1", start: "10:00:00", durationMinutes: 20 },
          { run: 2, label: "Run 2", start: "10:30:00", durationMinutes: 20 },
        ],
      }),
    }),
  );
  assert.equal(createRes.status, 201);
  const createdRace = ((await createRes.json()) as { race: Race }).race;
  assert.equal(createdRace.public, false);
  assert.equal(r2Public.map.size, 0, "POST /race must never write to public R2");
  assert.ok(r2Private.map.has(`v0/race/${createdRace.id}/meta.json`));
  assert.ok(r2Private.map.has(`v0/race/${createdRace.id}/startlist.ndjson`));
  assert.ok(r2Private.map.has(`v0/race/${createdRace.id}/times.ndjson`));
  assert.ok(r2Private.map.has(`v0/race/${createdRace.id}/live.ndjson`));

  // Seed athletes & tag signals: ath_paired (Run 1 + Run 2) and ath_unpaired (Run 1 only)
  await storage.saveRaceAthletes(createdRace.id, [
    {
      id: "ath_paired",
      type: "athlete",
      bib: 1,
      gn: "Paired",
      fn: "Skier",
      gender: "f",
      cat: "K",
      startplanned: "10:00:00",
      tags: ["101"],
    },
    {
      id: "ath_unpaired",
      type: "athlete",
      bib: 2,
      gn: "Unpaired",
      fn: "RunOne",
      gender: "m",
      cat: "M",
      startplanned: "10:00:00",
      tags: ["202"],
    },
  ]);
  const r1Start = Temporal.ZonedDateTime.from("2026-04-20T10:05:00+02:00[Europe/Oslo]").epochNanoseconds;
  const r2Start = Temporal.ZonedDateTime.from("2026-04-20T10:35:00+02:00[Europe/Oslo]").epochNanoseconds;
  await storage.saveRaceTagSignal({
    raceId: createdRace.id,
    timer: "876200564",
    code: 248,
    tag: "101",
    seq: 1n,
    ns: r1Start,
  });
  await storage.saveRaceTagSignal({
    raceId: createdRace.id,
    timer: "876200564",
    code: 248,
    tag: "101",
    seq: 2n,
    ns: r2Start + 500_000_000n,
  });
  await storage.saveRaceTagSignal({
    raceId: createdRace.id,
    timer: "876200564",
    code: 248,
    tag: "202",
    seq: 3n,
    ns: r1Start + 1_000_000_000n,
  });

  const patch = (body: unknown) =>
    api.fetch(
      new Request(`https://nanotime.app/race/${createdRace.id}`, {
        method: "PATCH",
        headers: jsonHeaders,
        body: JSON.stringify(body),
      }),
    );

  // 2. false -> false (editing timers & metadata on already-private race) republishes R2_PRIVATE without touching R2
  const editTimersRes = await patch({
    name: "Private Ideal Renamed",
    timers: [{ serial: 876200564, code: 248, role: "finish", name: "Mål" }],
  });
  assert.equal(editTimersRes.status, 200);
  assert.equal(r2Public.map.size, 0);
  const privMeta = JSON.parse(
    r2Private.map.get(`v0/race/${createdRace.id}/meta.json`)!.body as string,
  ) as { race: Race };
  assert.equal(privMeta.race.name, "Private Ideal Renamed");
  assert.ok((privMeta.race.signalChunks?.length ?? 0) >= 1);
  const privTimes = r2Private.map.get(`v0/race/${createdRace.id}/times.ndjson`)!.body as string;
  assert.ok(privTimes.includes("ath_paired"));
  assert.ok(privTimes.includes("ath_unpaired"));
  const privUnpairedLine = privTimes.trim().split("\n").map((l) => JSON.parse(l)).find((r) => r.id === "ath_unpaired");
  assert.equal(privUnpairedLine.runs?.length, 2, "private R2_PRIVATE times.ndjson keeps unpaired Run 1 for operators");
  assert.ok(privUnpairedLine.runs?.[0]?.finish !== null);
  assert.equal(privUnpairedLine.runs?.[1]?.finish, null);

  const editNameOnlyRes = await patch({ name: "Private Ideal Renamed Again" });
  assert.equal(editNameOnlyRes.status, 200);
  assert.equal(r2Public.map.size, 0);
  const privMeta2 = JSON.parse(
    r2Private.map.get(`v0/race/${createdRace.id}/meta.json`)!.body as string,
  ) as { race: Race };
  assert.equal(privMeta2.race.name, "Private Ideal Renamed Again");
  for (const [, entry] of r2Private.map.entries()) {
    assert.equal(entry.httpMetadata?.cacheControl, "private, no-store");
  }

  // 3. false -> true: deletes R2_PRIVATE without wiping the new manifest and publishes redacted public snapshots to R2
  const toPublicRes = await patch({ public: true });
  assert.equal(toPublicRes.status, 200);
  assert.equal(r2Private.map.size, 0, "false -> true must delete all R2_PRIVATE objects");
  assert.ok(r2Public.map.has(`v0/race/${createdRace.id}/meta.json`));
  assert.ok(r2Public.map.has(`v0/race/${createdRace.id}/startlist.ndjson`));
  assert.ok(r2Public.map.has(`v0/race/${createdRace.id}/times.ndjson`));
  assert.ok(r2Public.map.has(`v0/race/${createdRace.id}/live.ndjson`));

  // Manifest in storage must NOT be wiped by deleteRaceSnapshots(r2Private)
  const publicManifest = await storage.listRaceSignalChunks(createdRace.id, 0);
  assert.equal(publicManifest.length, 1);
  assert.ok(r2Public.map.has(`v0/race/${createdRace.id}/signal/${publicManifest[0].name}`));
  const pubMeta = JSON.parse(
    r2Public.map.get(`v0/race/${createdRace.id}/meta.json`)!.body as string,
  ) as { race: Race };
  assert.equal(pubMeta.race.signalChunks?.length, 1);
  assert.equal(pubMeta.race.signalChunks?.[0].name, publicManifest[0].name);

  // Public Ideal snapshots scrub unpaired Run 1 athlete
  const pubTimes = r2Public.map.get(`v0/race/${createdRace.id}/times.ndjson`)!.body as string;
  const pubRows = pubTimes.trim().split("\n").map((l) => JSON.parse(l));
  const pubPaired = pubRows.find((r) => r.id === "ath_paired");
  const pubUnpaired = pubRows.find((r) => r.id === "ath_unpaired");
  assert.equal(pubPaired.status, "FIN");
  assert.equal(pubUnpaired.runs, undefined, "unpaired Run 1 must be redacted in public R2 times.ndjson");
  assert.deepEqual(pubUnpaired.passes, []);
  const pubLive = r2Public.map.get(`v0/race/${createdRace.id}/live.ndjson`)!.body as string;
  const pubLiveRows = pubLive.trim().split("\n").filter(Boolean).map((l) =>
    JSON.parse(l) as { TransponderNumber?: number; athlete?: { id?: string } }
  );
  assert.ok(
    pubLiveRows.some((r) => r.TransponderNumber === 101 || r.athlete?.id === "ath_paired"),
    "paired athlete passes appear in public R2 live.ndjson",
  );
  assert.ok(
    !pubLiveRows.some((r) => r.TransponderNumber === 202 || r.athlete?.id === "ath_unpaired"),
    "unpaired Run 1 tag must not appear in public R2 live.ndjson",
  );

  // 4. true -> false: deletes R2 objects and publishes operator-visibility snapshots to R2_PRIVATE
  const toPrivateRes = await patch({ public: false });
  assert.equal(toPrivateRes.status, 200);
  assert.equal(r2Public.map.size, 0, "true -> false must delete all public R2 objects");
  assert.ok(r2Private.map.has(`v0/race/${createdRace.id}/meta.json`));
  assert.ok(r2Private.map.has(`v0/race/${createdRace.id}/startlist.ndjson`));
  assert.ok(r2Private.map.has(`v0/race/${createdRace.id}/times.ndjson`));
  assert.ok(r2Private.map.has(`v0/race/${createdRace.id}/live.ndjson`));
  const privManifestAfter = await storage.listRaceSignalChunks(createdRace.id, 0);
  assert.equal(privManifestAfter.length, 1);
  assert.ok(r2Private.map.has(`v0/race/${createdRace.id}/signal/${privManifestAfter[0].name}`));
  const privTimesAfter = r2Private.map.get(`v0/race/${createdRace.id}/times.ndjson`)!.body as string;
  const privUnpairedAfter = privTimesAfter
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l))
    .find((r) => r.id === "ath_unpaired");
  assert.equal(privUnpairedAfter.runs?.length, 2, "R2_PRIVATE restores unpaired Run 1 for operators");
  assert.ok(privUnpairedAfter.runs?.[0]?.finish !== null);
  assert.equal(privUnpairedAfter.runs?.[1]?.finish, null);
  for (const [, entry] of r2Private.map.entries()) {
    assert.equal(entry.httpMetadata?.cacheControl, "private, no-store");
  }
});
