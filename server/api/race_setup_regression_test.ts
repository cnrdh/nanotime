import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import "../helpers/temporal_polyfill.ts";
import {
  formatDurationAtResolution,
  raceResolution,
} from "../../app/helpers/duration.ts";
import { canEditRace } from "../../app/helpers/race_auth.ts";
import { findRoute, setRoutes } from "../../app/routing/router.ts";
import { routes } from "../../app/routing/routes.ts";
import { RaceStateMachine } from "../../app/timing/race_machine.ts";
import { InMemoryStorage } from "../storage/memory.ts";
import { SqliteStorage } from "../storage/sqlite.ts";
import { LiveEventBus } from "../timing/live_bus.ts";
import type { EmitStation, Org, Race, Starter, Timer } from "../types.ts";
import { createNanotimeApi } from "./api.ts";
import { type AuthConfig, type AuthUser, signPayload } from "./auth.ts";
import { serializeRaceForApi } from "./race_setup_handler.ts";

const AUTH_CONFIG: AuthConfig = {
  googleClientId: "cid",
  googleClientSecret: "csec",
  authSecret: "race-setup-regression-secret",
  adminEmails: "admin@nanotime.app",
  operatorEmails: "global-op@nanotime.app",
};

const makeCookie = async (email: string, name = email): Promise<string> => {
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
    dbUrl: "file:./races/regression.db",
    signalChunks: [{ seq: 1, name: "000001-abcdef123456.nt0", lines: 5 }],
    name: "Regression Race",
    where: { venue: { id: "v1", name: "Storelva" } },
    orgs: [{ id: "org_a", name: "Club A", country: "NO" }],
    active: {
      from: fromInstant.toZonedDateTimeISO("Europe/Oslo"),
      until: untilInstant.toZonedDateTimeISO("Europe/Oslo"),
      timeZone: "Europe/Oslo",
    },
    timing: { resolution: 10, resolutionMs: 100 },
    timers: [
      {
        id: "100",
        type: "emit",
        serial: 100,
        code: 10,
        role: "pass",
        via: "emittiming",
      } as EmitStation,
    ],
    groups: [
      {
        name: "5 km",
        rounds: 1,
        timers: [{ name: "Mål", role: "finish", km: 5, ids: ["100"] }],
      },
    ],
    categories: [{ id: "cat_1", name: "M Senior", gender: "m" }],
  };
};

async function createHarness(
  useSqlite = false,
  phase: "upcoming" | "live" | "completed" = "upcoming",
) {
  const storage = useSqlite ? new SqliteStorage(":memory:") : new InMemoryStorage();
  const orgA: Org = {
    id: "org_a",
    name: "Club A",
    country: "NO",
    adm1: "Troms",
    adm2: "Tromsø",
    venues: [{ id: "v1", name: "Storelva" }],
    operators: ["op-a@club.no"],
  };
  const orgB: Org = {
    id: "org_b",
    name: "Club B",
    country: "NO",
    adm1: "Nordland",
    adm2: "Bodø",
    venues: [],
    operators: ["op-b@other.no"],
  };
  await storage.saveOrg(orgA);
  await storage.saveOrg(orgB);

  const race = makeSeedRace("race_reg_1", phase);
  await storage.saveRace(race);

  const api = createNanotimeApi(storage, new LiveEventBus(), AUTH_CONFIG);
  const app = new Hono();
  app.route("/api", api);

  const cookies = {
    admin: await makeCookie("admin@nanotime.app"),
    opA: await makeCookie("op-a@club.no"),
    opB: await makeCookie("op-b@other.no"),
    globalOp: await makeCookie("global-op@nanotime.app"),
    viewer: await makeCookie("viewer@example.com"),
  };

  const patchRace = (raceId: string, body: unknown, cookie?: string) =>
    app.request(`https://nanotime.app/api/race/${encodeURIComponent(raceId)}`, {
      method: "PATCH",
      headers: {
        origin: "https://nanotime.app",
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
        ...(cookie ? { cookie } : {}),
      },
      body: JSON.stringify(body),
    });

  return { storage, race, cookies, patchRace };
}

describe("Race Setup Gate 2 Empirical Regression Suite", () => {
  it("preserves immutable fields even when all tampered keys are supplied", async () => {
    const { storage, race, cookies, patchRace } = await createHarness(true);
    const res = await patchRace(
      race.id,
      {
        id: "hacked_id",
        orgs: [{ id: "org_b", name: "Club B", country: "NO" }],
        signalChunks: [{ seq: 99, name: "999999-ffffffffffff.nt0", lines: 1 }],
        eqEventId: 1,
        dbUrl: "libsql://evil.example",
        categories: [{ id: "cat_evil", name: "Evil", gender: "f" }],
        name: "Legit Update",
      },
      cookies.opA,
    );
    assert.equal(res.status, 200);
    const json = (await res.json()) as { race: Race };
    assert.equal(json.race.id, race.id);
    assert.deepEqual(json.race.orgs, race.orgs);
    assert.deepEqual(json.race.signalChunks, race.signalChunks);
    assert.equal(json.race.eqEventId, race.eqEventId);
    assert.equal(json.race.dbUrl, race.dbUrl);
    assert.deepEqual(json.race.categories, race.categories);

    const reloaded = await storage.getRace(race.id);
    assert.ok(reloaded);
    assert.equal(reloaded.id, race.id);
    assert.deepEqual(reloaded.orgs, race.orgs);
    assert.deepEqual(reloaded.signalChunks, race.signalChunks);
    assert.equal(reloaded.eqEventId, race.eqEventId);
    assert.equal(reloaded.dbUrl, race.dbUrl);
    assert.deepEqual(reloaded.categories, race.categories);
  });

  it("handles active window formats, DST boundaries, invalid inputs, and SqliteStorage roundtrip", async () => {
    const { storage, race, cookies, patchRace } = await createHarness(true);

    // Local ISO without seconds & with seconds
    const res1 = await patchRace(
      race.id,
      {
        active: {
          from: "2026-12-17T09:00",
          until: "2026-12-17T09:00:30",
          timeZone: "Europe/Oslo",
        },
      },
      cookies.opA,
    );
    assert.equal(res1.status, 200);
    const j1 = (await res1.json()) as { race: Race };
    assert.equal(j1.race.active.from, "2026-12-17T09:00:00+01:00[Europe/Oslo]");
    assert.equal(j1.race.active.until, "2026-12-17T09:00:30+01:00[Europe/Oslo]");

    // SqliteStorage saveRace + getRace + serializeRaceForApi roundtrip
    const fromDb = await storage.getRace(race.id);
    assert.ok(fromDb);
    assert.ok(fromDb.active.from instanceof Temporal.ZonedDateTime);
    assert.ok(fromDb.active.until instanceof Temporal.ZonedDateTime);
    const apiShape = serializeRaceForApi(fromDb);
    assert.deepEqual(apiShape.active, j1.race.active);

    // ZonedDateTime input + DST fall-back ordering (02:30+02:00 < 02:30+01:00)
    const resDstOk = await patchRace(
      race.id,
      {
        active: {
          from: "2026-10-25T02:30:00+02:00[Europe/Oslo]",
          until: "2026-10-25T02:30:00+01:00[Europe/Oslo]",
          timeZone: "Europe/Oslo",
        },
      },
      cookies.opA,
    );
    assert.equal(resDstOk.status, 200);

    // Reversed DST instants -> 400
    assert.equal(
      (
        await patchRace(
          race.id,
          {
            active: {
              from: "2026-10-25T02:30:00+01:00[Europe/Oslo]",
              until: "2026-10-25T02:30:00+02:00[Europe/Oslo]",
              timeZone: "Europe/Oslo",
            },
          },
          cookies.opA,
        )
      ).status,
      400,
    );

    // Partial active objects, invalid timezone, from > until -> 400
    const badActives = [
      { from: "2026-12-17T09:00", timeZone: "Europe/Oslo" },
      { until: "2026-12-17T12:00", timeZone: "Europe/Oslo" },
      { from: "2026-12-17T09:00", until: "2026-12-17T12:00" },
      { from: "2026-12-17T12:00", until: "2026-12-17T09:00", timeZone: "Europe/Oslo" },
      { from: "2026-12-17T09:00", until: "2026-12-17T12:00", timeZone: "Mars/Olympus" },
      { from: "2026-12-17T09:00", until: "2026-12-17T12:00", timeZone: "+01:00" },
    ];
    for (const active of badActives) {
      assert.equal(
        (await patchRace(race.id, { active }, cookies.opA)).status,
        400,
        `Expected 400 for active=${JSON.stringify(active)}`,
      );
    }
  });

  it("validates timers & groups boundary conditions and clears with empty arrays", async () => {
    const { race, cookies, patchRace } = await createHarness();

    // Multi-code serial sharing + code 0 + code 65535
    const okRes = await patchRace(
      race.id,
      {
        timers: [
          { serial: 100, code: 0, role: "start" },
          { serial: 100, code: 20, role: "pass" },
          { serial: 200, code: 65535, role: "finish" },
        ],
        groups: [
          {
            name: "Sprint",
            timers: [{ name: "Start", role: "start", km: 0, ids: ["100:0"] }],
          },
        ],
      },
      cookies.opA,
    );
    assert.equal(okRes.status, 200);
    const okJson = (await okRes.json()) as { race: Race };
    assert.deepEqual(
      okJson.race.timers.map((t) => t.id),
      ["100:0", "100:20", "200"],
    );

    // Invalid timers & groups -> 400
    const badPayloads: unknown[] = [
      { timers: [{ serial: 100, code: 10, role: "pass" }, { serial: 100, code: 10, role: "pass" }] },
      { timers: [{ serial: 100, code: 65536, role: "pass" }] },
      { timers: [{ serial: 100, code: -1, role: "pass" }] },
      { timers: [{ serial: 0, code: 10, role: "pass" }] },
      { timers: [{ serial: -1, code: 10, role: "pass" }] },
      { groups: [{ name: "Sprint", timers: [{ name: "Bad", role: "pass", km: -1, ids: [] }] }] },
      { groups: [{ name: "Sprint", timers: [{ name: "Bad", role: "pass", km: "NaN", ids: [] }] }] },
    ];
    for (const bad of badPayloads) {
      assert.equal(
        (await patchRace(race.id, bad, cookies.opA)).status,
        400,
        `Expected 400 for ${JSON.stringify(bad)}`,
      );
    }

    // Empty arrays clear existing config
    const cleared = await patchRace(race.id, { timers: [], groups: [] }, cookies.opA);
    assert.equal(cleared.status, 200);
    const clearedJson = (await cleared.json()) as { race: Race };
    assert.deepEqual(clearedJson.race.timers, []);
    assert.deepEqual(clearedJson.race.groups, []);
  });

  it("REGRESSION: rejects duplicate (serial, code) even when distinct explicit ids are supplied", async () => {
    const { race, cookies, patchRace } = await createHarness();
    const res = await patchRace(
      race.id,
      {
        timers: [
          { id: "station-a", serial: 100, code: 10, role: "pass" },
          { id: "station-b", serial: 100, code: 10, role: "pass" },
        ],
      },
      cookies.opA,
    );
    assert.equal(
      res.status,
      400,
      "Two Emit stations sharing the same (serial, code) must be rejected with 400 even with distinct explicit ids",
    );
  });

  it("REGRESSION: allows saving setup changes on a race that contains non-emit Timer entries (as preserved by t0-race-setup)", async () => {
    const { storage, race, cookies, patchRace } = await createHarness();
    const nonEmitTimer: Timer = {
      id: "cam-finish",
      type: "camera",
      name: "Finish Camera",
      role: "finish",
      via: "camera",
    };
    await storage.saveRace({
      ...race,
      timers: [
        ...race.timers,
        nonEmitTimer,
      ],
    });

    // Mirrors what t0-race-setup submits: [...emitTimers, ...this.#nonEmitTimers]
    const res = await patchRace(
      race.id,
      {
        name: "Updated With Non-Emit Timer",
        timers: [
          { id: "100", type: "emit", serial: 100, code: 10, role: "pass", via: "emittiming" },
          nonEmitTimer,
        ],
      },
      cookies.opA,
    );
    assert.equal(
      res.status,
      200,
      "Existing non-emit Timer entries submitted by t0-race-setup must not fail PATCH /api/race/:id with 400",
    );
  });

  it("validates timing.resolution edge cases and clears legacy resolutionMs", async () => {
    const { race, cookies, patchRace } = await createHarness();

    assert.equal((await patchRace(race.id, { timing: { resolution: 1 } }, cookies.opA)).status, 200);
    const resMax = await patchRace(
      race.id,
      { timing: { resolution: 1_000_000_000 } },
      cookies.opA,
    );
    assert.equal(resMax.status, 200);
    const maxJson = (await resMax.json()) as { race: Race };
    assert.equal(maxJson.race.timing?.resolution, 1_000_000_000);
    assert.equal(maxJson.race.timing?.resolutionMs, undefined);

    assert.equal((await patchRace(race.id, { timing: { resolution: 500 } }, cookies.opA)).status, 400);

    const cleared = await patchRace(race.id, { timing: null }, cookies.opA);
    assert.equal(cleared.status, 200);
    const clearedJson = (await cleared.json()) as { race: Race };
    assert.equal(clearedJson.race.timing, undefined);
  });

  it("updates RaceStateMachine in-place: upcoming -> live triggers fetchers and recomputes results with new groups & resolution", async (t) => {
    const race = makeSeedRace("race_machine_reg", "upcoming");
    const baseZdt = Temporal.ZonedDateTime.from("2026-12-17T10:00:00+01:00[Europe/Oslo]");
    race.groups = [
      {
        name: "5 km",
        timers: [
          { id: "split", name: "2.5 km", role: "pass", km: 2.5, ids: ["200"] },
          { id: "fin", name: "Mål", role: "finish", km: 5, ids: ["300"] },
        ],
      },
    ];
    const starters: Starter[] = [
      {
        id: "ath-1",
        bib: 1,
        gn: "Ada",
        fn: "Lovelace",
        gender: "f",
        cat: "K Senior",
        group: "5 km",
        startplanned: "10:00:00",
        start: baseZdt.epochNanoseconds,
        tags: ["tag1"],
      },
    ];

    const machine = new RaceStateMachine(race, starters);
    t.after(() => machine.stop());
    let manifestStatus = "upcoming";
    let manifestCalls = 0;
    machine.start({
      fetchChunkManifest: async () => {
        manifestCalls++;
        return { raceId: race.id, status: manifestStatus, chunks: [] };
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(machine.phase, "upcoming");
    assert.equal(manifestCalls, 1);

    machine.applySignalEvents([
      {
        v: 0,
        op: "pass",
        id: "p1",
        ns: baseZdt.add({ minutes: 5 }).epochNanoseconds,
        src: "emit",
        device: "200",
        tag: "tag1",
      },
      {
        v: 0,
        op: "pass",
        id: "p2",
        ns: baseZdt.add({ minutes: 10, seconds: 1, milliseconds: 234 }).epochNanoseconds,
        src: "emit",
        device: "300",
        tag: "tag1",
      },
    ]);

    const before = machine.getAthleteResult("ath-1");
    assert.equal(before?.passes.length, 2);
    assert.equal(
      formatDurationAtResolution(before!.used!, raceResolution(machine.race)),
      "10:01.2",
    );

    const now = Temporal.Now.instant();
    const liveRace: Race = {
      ...race,
      active: {
        from: now.subtract({ minutes: 5 }).toZonedDateTimeISO("Europe/Oslo"),
        until: now.add({ hours: 2 }).toZonedDateTimeISO("Europe/Oslo"),
        timeZone: "Europe/Oslo",
      },
      timing: { resolution: 1000 },
      groups: [
        {
          name: "5 km",
          timers: [
            { id: "fin", name: "Mål", role: "finish", km: 5, ids: ["300"] },
          ],
        },
      ],
    };

    manifestStatus = "live";
    machine.updateRace(liveRace);
    await new Promise((r) => setTimeout(r, 30));
    machine.stop();

    assert.equal(machine.phase, "live");
    assert.equal(manifestCalls, 2);
    const after = machine.getAthleteResult("ath-1");
    assert.equal(after?.passes.length, 1);
    assert.equal(
      formatDurationAtResolution(after!.used!, raceResolution(machine.race)),
      "10:01.234",
    );
  });

  it("enforces org-scoped RBAC: global NANOTIME_OPERATOR_EMAILS -> 403, Org.operators -> 200, ADMIN -> 200", async () => {
    const { race, cookies, patchRace } = await createHarness();
    assert.equal((await patchRace(race.id, { name: "X" }, cookies.globalOp)).status, 403);
    assert.equal((await patchRace(race.id, { name: "X" }, cookies.opB)).status, 403);
    assert.equal((await patchRace(race.id, { name: "Y" }, cookies.opA)).status, 200);
    assert.equal((await patchRace(race.id, { name: "Z" }, cookies.admin)).status, 200);

    // Client canEditRace + /race/:id/setup route check
    setRoutes(routes);
    const match = findRoute(new URL("https://nanotime.app/race/race_reg_1/setup/"));
    assert.equal(match?.element, "t0-race");
    assert.equal(match?.params.tab, "setup");

    const globalOpUser: AuthUser = {
      sub: "g",
      email: "global-op@nanotime.app",
      name: "Global Op",
      role: "operator",
      canPoll: true,
      canCreateRace: false,
      orgs: [],
    };
    assert.equal(canEditRace(globalOpUser, race), false);
  });
});
