import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { Hono } from "hono";
import "../helpers/temporal_polyfill.ts";
import { canEditRace } from "../../app/helpers/race_auth.ts";
import { RaceStateMachine } from "../../app/timing/race_machine.ts";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("t0/server/")) {
      return {
        shortCircuit: true,
        url: new URL(
          `../${specifier.slice("t0/server/".length)}`,
          import.meta.url,
        ).href,
      };
    }
    return nextResolve(specifier, context);
  },
});
import { InMemoryStorage } from "../storage/memory.ts";
import type { R2BucketLike } from "../storage/r2_snapshots.ts";
import { computeAthleteResult } from "../timing/engine.ts";
import { LiveEventBus } from "../timing/live_bus.ts";
import { reduceRaceState } from "../timing/reduce_race.ts";
import { parseTimeSignal, type TimeSignalJson } from "../timing/signal_event.ts";
import type { Org, Race, Starter } from "../types.ts";
import { createNanotimeApi } from "./api.ts";
import { type AuthConfig, type AuthUser, signPayload } from "./auth.ts";

const AUTH_CONFIG: AuthConfig = {
  googleClientId: "cid",
  googleClientSecret: "csec",
  authSecret: "signal-handler-test-secret",
  adminEmails: "admin@nanotime.app",
  operatorEmails: "global-op@nanotime.app",
};

const zdtNs = (iso: string): bigint =>
  Temporal.ZonedDateTime.from(iso).epochNanoseconds;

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

const makeHardwarelessRace = (id: string, orgs: Race["orgs"]): Race => ({
  id,
  name: "Live Operator Actions Test Race",
  where: { venue: { id: "v1", name: "Storelva skistadion" } },
  orgs,
  active: {
    from: Temporal.ZonedDateTime.from("2026-12-17T09:00:00+01:00[Europe/Oslo]"),
    until: Temporal.ZonedDateTime.from("2026-12-17T16:00:00+01:00[Europe/Oslo]"),
    timeZone: "Europe/Oslo",
  },
  // Intentionally empty timers & split ids:[] to verify hardwareless manual/camera scoring
  timers: [],
  groups: [
    {
      name: "10 km",
      timers: [
        { id: "split-5km", name: "5 km", role: "pass", ids: [], km: 5 },
        { id: "finish", name: "Mål", role: "finish", ids: [], km: 10 },
      ],
    },
  ],
  categories: [],
});

async function createSignalHarness() {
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

  const race = makeHardwarelessRace("race_sig_1", [
    { id: orgA.id, name: orgA.name, country: orgA.country },
  ]);
  await storage.saveRace(race);

  const ath1: Starter = {
    id: "ath_1",
    bib: 101,
    gn: "Ada",
    fn: "Lovelace",
    gender: "f",
    cat: "K Senior",
    group: "10 km",
    club: "Kvaløysletta",
    startplanned: "10:00:00",
    tags: ["4000101"],
    tag1: "4000101",
  };
  const ath2: Starter = {
    id: "ath_2",
    bib: 102,
    gn: "Grace",
    fn: "Hopper",
    gender: "f",
    cat: "K Senior",
    group: "10 km",
    club: "Tromsø SK",
    startplanned: "10:01:00",
    tags: [],
  };
  await storage.saveRaceAthletes(race.id, [ath1, ath2]);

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

  const postSignal = (
    raceId: string,
    body: unknown,
    opts: {
      cookie?: string | null;
      origin?: string | null;
      secFetchSite?: string | null;
    } = {},
  ) => {
    const headers: Record<string, string> = {
      "content-type": "application/json",
    };
    if (opts.origin !== null) {
      headers.origin = opts.origin ?? "https://nanotime.app";
    }
    if (opts.secFetchSite !== null) {
      headers["sec-fetch-site"] = opts.secFetchSite ?? "same-origin";
    }
    if (opts.cookie) {
      headers.cookie = opts.cookie;
    }
    return app.request(
      `https://nanotime.app/api/race/${encodeURIComponent(raceId)}/signal`,
      {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      },
    );
  };

  return { storage, race, ath1, ath2, r2Writes, cookies, postSignal };
}

describe("Signal Handler API, Scoring & Client Audit Integration", () => {
  it("enforces 401/403/400/404 auth, org-scoped RBAC, CSRF, and unknown athleteId checks on POST /api/race/:id/signal", async () => {
    const { race, ath1, cookies, postSignal } = await createSignalHarness();

    // 401 unauthenticated
    assert.equal(
      (await postSignal(race.id, { op: "flag", athleteId: ath1.id, status: "DNS" })).status,
      401,
    );

    // 403 wrong-org operator, NANOTIME_OPERATOR_EMAILS not in race.orgs, and viewer
    for (const badCookie of [cookies.opB, cookies.globalOp, cookies.viewer]) {
      assert.equal(
        (
          await postSignal(
            race.id,
            { op: "flag", athleteId: ath1.id, status: "DNS" },
            { cookie: badCookie },
          )
        ).status,
        403,
      );
    }

    // 403 CSRF cross-origin & missing Origin/Referer
    assert.equal(
      (
        await postSignal(
          race.id,
          { op: "flag", athleteId: ath1.id, status: "DNS" },
          { cookie: cookies.opA, origin: "https://evil.example" },
        )
      ).status,
      403,
    );
    assert.equal(
      (
        await postSignal(
          race.id,
          { op: "flag", athleteId: ath1.id, status: "DNS" },
          { cookie: cookies.opA, origin: null, secFetchSite: null },
        )
      ).status,
      403,
    );

    // 400 invalid raceId, 404 missing race
    assert.equal(
      (
        await postSignal(
          "bad race id!",
          { op: "flag", athleteId: ath1.id, status: "DNS" },
          { cookie: cookies.opA },
        )
      ).status,
      400,
    );
    assert.equal(
      (
        await postSignal(
          "missing_race",
          { op: "flag", athleteId: ath1.id, status: "DNS" },
          { cookie: cookies.opA },
        )
      ).status,
      404,
    );

    // 404 unknown athleteId on pass / start / flag / tag
    for (const payload of [
      { op: "pass", athleteId: "ath_missing", station: "finish" },
      { op: "start", athleteId: "ath_missing" },
      { op: "flag", athleteId: "ath_missing", status: "DNF" },
      { op: "tag", athleteId: "ath_missing", add: ["9999"] },
    ]) {
      assert.equal(
        (await postSignal(race.id, payload, { cookie: cookies.opA })).status,
        404,
      );
    }

    // 201 authorized org operator & global admin
    const opRes = await postSignal(
      race.id,
      { op: "flag", athleteId: ath1.id, status: "DNS" },
      { cookie: cookies.opA },
    );
    assert.equal(opRes.status, 201);
    const opJson = (await opRes.json()) as { ok: boolean; inserted: boolean; event: TimeSignalJson };
    assert.equal(opJson.ok, true);
    assert.equal(opJson.inserted, true);
    assert.equal(opJson.event.by, "op-a@club.no");

    const adminRes = await postSignal(
      race.id,
      { op: "flag", athleteId: ath1.id, status: null },
      { cookie: cookies.admin },
    );
    assert.equal(adminRes.status, 201);
  });

  it("handles flag (including COM->FIN & null clear), tag, start (athleteId & bib), hardwareless pass, void, and R2 publish", async () => {
    const { storage, race, ath1, ath2, r2Writes, cookies, postSignal } =
      await createSignalHarness();

    // 1. op:flag — DNS/DNF/DSQ/LPD/FIN, COM -> FIN normalization, null clear, 400 on empty/invalid
    for (const status of ["DNS", "DNF", "DSQ", "LPD", "FIN"] as const) {
      const r = await postSignal(
        race.id,
        { op: "flag", athleteId: ath1.id, status },
        { cookie: cookies.opA },
      );
      assert.equal(r.status, 201);
      const j = (await r.json()) as { event: { status: string } };
      assert.equal(j.event.status, status);
    }

    const comRes = await postSignal(
      race.id,
      { op: "flag", athleteId: ath1.id, status: "com" },
      { cookie: cookies.opA },
    );
    assert.equal(comRes.status, 201);
    assert.equal(((await comRes.json()) as { event: { status: string } }).event.status, "FIN");

    const clearRes = await postSignal(
      race.id,
      { op: "flag", athleteId: ath1.id, status: null },
      { cookie: cookies.opA },
    );
    assert.equal(clearRes.status, 201);
    assert.equal(((await clearRes.json()) as { event: { status: null } }).event.status, null);

    for (const badStatus of ["", "   ", "BOGUS"]) {
      assert.equal(
        (
          await postSignal(
            race.id,
            { op: "flag", athleteId: ath1.id, status: badStatus },
            { cookie: cookies.opA },
          )
        ).status,
        400,
      );
    }

    // Verify R2 chunk append + meta/times/live publish occurred
    assert.ok(r2Writes.some((k) => k.startsWith(`v0/race/${race.id}/signal/`)));
    assert.ok(r2Writes.includes(`v0/race/${race.id}/meta.json`));
    assert.ok(r2Writes.includes(`v0/race/${race.id}/times.ndjson`));
    assert.ok(r2Writes.includes(`v0/race/${race.id}/live.ndjson`));

    // 2. op:tag — link & unlink chip verified via reduceRaceState
    const linkRes = await postSignal(
      race.id,
      {
        op: "tag",
        athleteId: ath2.id,
        add: ["4999002"],
        ns: zdtNs("2026-12-17T10:05:00+01:00[Europe/Oslo]").toString(),
      },
      { cookie: cookies.opA },
    );
    assert.equal(linkRes.status, 201);
    const unlinkRes = await postSignal(
      race.id,
      {
        op: "tag",
        athleteId: ath2.id,
        remove: ["4999002"],
        ns: zdtNs("2026-12-17T10:06:00+01:00[Europe/Oslo]").toString(),
      },
      { cookie: cookies.opA },
    );
    assert.equal(unlinkRes.status, 201);

    const eventsAfterTag = await storage.listRaceEvents(race.id);
    const reducedTagOff = reduceRaceState({
      race,
      initialStarters: [ath1, ath2],
      events: eventsAfterTag,
      includeLiveEvents: false,
    });
    assert.deepEqual(reducedTagOff.athletesById.get(ath2.id)?.tags, []);

    // Re-link chip 4999002 so ath2 has a chip
    await postSignal(
      race.id,
      {
        op: "tag",
        athleteId: ath2.id,
        add: ["4999002"],
        ns: zdtNs("2026-12-17T10:07:00+01:00[Europe/Oslo]").toString(),
      },
      { cookie: cookies.opA },
    );

    // 3. op:start — override via athleteId AND via bib resolution
    const startAth1Ns = zdtNs("2026-12-17T10:00:05+01:00[Europe/Oslo]");
    const startAth1Res = await postSignal(
      race.id,
      { op: "start", athleteId: ath1.id, ns: startAth1Ns.toString(), src: "operator" },
      { cookie: cookies.opA },
    );
    assert.equal(startAth1Res.status, 201);
    const startAth1Event = ((await startAth1Res.json()) as { event: { id: string } }).event;

    const startAth2Ns = zdtNs("2026-12-17T10:01:10+01:00[Europe/Oslo]");
    const startAth2BibRes = await postSignal(
      race.id,
      { op: "start", bib: ath2.bib, ns: startAth2Ns.toString(), src: "operator" },
      { cookie: cookies.opA },
    );
    assert.equal(startAth2BibRes.status, 201);
    const startAth2Json = (await startAth2BibRes.json()) as {
      event: { id: string; athleteId?: string };
    };
    assert.equal(startAth2Json.event.athleteId, ath2.id);

    // 4. op:pass — manual split + camera finish on hardwareless race (race.timers = [])
    const splitAth1Ns = zdtNs("2026-12-17T10:12:05+01:00[Europe/Oslo]");
    const splitPassRes = await postSignal(
      race.id,
      {
        op: "pass",
        athleteId: ath1.id,
        station: "5 km",
        src: "manual",
        ns: splitAth1Ns.toString(),
      },
      { cookie: cookies.opA },
    );
    assert.equal(splitPassRes.status, 201);

    const finAth1Ns = zdtNs("2026-12-17T10:25:05+01:00[Europe/Oslo]");
    const finPassRes = await postSignal(
      race.id,
      {
        op: "pass",
        athleteId: ath1.id,
        station: "finish",
        src: "camera",
        ns: finAth1Ns.toString(),
      },
      { cookie: cookies.opA },
    );
    assert.equal(finPassRes.status, 201);
    const finEventId = ((await finPassRes.json()) as { event: { id: string } }).event.id;

    const eventsAfterPass = await storage.listRaceEvents(race.id);
    const reducedScored = reduceRaceState({
      race,
      initialStarters: [ath1, ath2],
      events: eventsAfterPass,
      includeLiveEvents: true,
    });
    const res1 = reducedScored.resultsByAthleteId.get(ath1.id);
    assert.ok(res1);
    assert.equal(res1.status, "FIN");
    assert.equal(res1.startNs, startAth1Ns);
    assert.equal(res1.finishNs, finAth1Ns);
    assert.equal(res1.usedDurationIso, "PT25M");
    assert.equal(res1.passes[0].elapsedIso, "PT12M");
    assert.equal(res1.passes[1].elapsedIso, "PT25M");

    // Cross-check computeAthleteResult directly with updated start
    const directRes = computeAthleteResult({
      race,
      athlete: reducedScored.athletesById.get(ath1.id)!,
      signals: [
        { tag: "manual:ath_1", timer: "split-5km", seq: 1n, ns: splitAth1Ns },
        { tag: "manual:ath_1", timer: "finish", seq: 2n, ns: finAth1Ns },
      ],
    });
    assert.equal(directRes.status, "FIN");
    assert.equal(directRes.usedDurationIso, "PT25M");

    // 5. op:void — void finish pass AND void start override
    const voidPassRes = await postSignal(
      race.id,
      { op: "void", target: finEventId },
      { cookie: cookies.opA },
    );
    assert.equal(voidPassRes.status, 201);

    const voidStartRes = await postSignal(
      race.id,
      { op: "void", target: startAth1Event.id },
      { cookie: cookies.opA },
    );
    assert.equal(voidStartRes.status, 201);

    const eventsAfterVoid = await storage.listRaceEvents(race.id);
    const reducedVoided = reduceRaceState({
      race,
      initialStarters: [ath1, ath2],
      events: eventsAfterVoid,
      includeLiveEvents: true,
    });
    const resVoided = reducedVoided.resultsByAthleteId.get(ath1.id);
    assert.ok(resVoided);
    assert.equal(resVoided.finishNs, null);
    assert.equal(resVoided.usedDurationIso, null);
    // Start falls back to planned start (10:00:00) once operator start override is voided
    assert.equal(resVoided.startNs, zdtNs("2026-12-17T10:00:00+01:00[Europe/Oslo]"));
    assert.ok(reducedVoided.voidedTargets.has(finEventId));
    assert.ok(reducedVoided.voidedTargets.has(startAth1Event.id));
  });

  it("exposes pass, start, tag, flag events with accurate voided status via RaceStateMachine.getAthleteAuditEntries and enforces canEditRace", () => {
    const race = makeHardwarelessRace("race_audit_client", [
      { id: "org_a", name: "Org A", country: "NO" },
    ]);
    const ath: Starter = {
      id: "ath_client",
      bib: 7,
      gn: "Marit",
      fn: "Bjørgen",
      gender: "f",
      cat: "K Elite",
      group: "10 km",
      startplanned: "10:00:00",
      tags: [],
    };
    const machine = new RaceStateMachine(race, [ath]);

    const tagEv = parseTimeSignal({
      v: 0,
      id: "ev-tag",
      ns: zdtNs("2026-12-17T09:50:00+01:00[Europe/Oslo]").toString(),
      src: "operator",
      by: "op-a@club.no",
      op: "tag",
      athleteId: ath.id,
      add: ["4100007"],
    });
    const startEv = parseTimeSignal({
      v: 0,
      id: "ev-start",
      ns: zdtNs("2026-12-17T10:00:02+01:00[Europe/Oslo]").toString(),
      src: "operator",
      by: "op-a@club.no",
      op: "start",
      athleteId: ath.id,
    });
    const passEv = parseTimeSignal({
      v: 0,
      id: "ev-pass",
      ns: zdtNs("2026-12-17T10:22:02+01:00[Europe/Oslo]").toString(),
      src: "camera",
      by: "op-a@club.no",
      op: "pass",
      athleteId: ath.id,
      station: "finish",
    });
    const flagEv = parseTimeSignal({
      v: 0,
      id: "ev-flag",
      ns: zdtNs("2026-12-17T10:23:00+01:00[Europe/Oslo]").toString(),
      src: "operator",
      by: "op-a@club.no",
      op: "flag",
      athleteId: ath.id,
      status: "FIN",
    });

    machine.ingestLocalEvents([tagEv, startEv, passEv]);
    assert.equal(machine.getAthleteResult(ath.id)?.used, "PT22M");

    machine.ingestLocalEvents([flagEv]);
    const beforeVoid = machine.getAthleteAuditEntries(ath.id);
    assert.deepEqual(
      beforeVoid.map((e) => [e.event.id, e.event.op, e.voided]),
      [
        ["ev-tag", "tag", false],
        ["ev-start", "start", false],
        ["ev-pass", "pass", false],
        ["ev-flag", "flag", false],
      ],
    );

    // Void pass & start via ingestLocalEvents
    const voidPass = parseTimeSignal({
      v: 0,
      id: "ev-void-pass",
      ns: zdtNs("2026-12-17T10:24:00+01:00[Europe/Oslo]").toString(),
      src: "operator",
      by: "op-a@club.no",
      op: "void",
      target: "ev-pass",
    });
    const voidStart = parseTimeSignal({
      v: 0,
      id: "ev-void-start",
      ns: zdtNs("2026-12-17T10:24:01+01:00[Europe/Oslo]").toString(),
      src: "operator",
      by: "op-a@club.no",
      op: "void",
      target: "ev-start",
    });
    machine.ingestLocalEvents([voidPass, voidStart]);

    const afterVoid = machine.getAthleteAuditEntries(ath.id);
    assert.deepEqual(
      afterVoid.map((e) => [e.event.id, e.event.op, e.voided]),
      [
        ["ev-tag", "tag", false],
        ["ev-start", "start", true],
        ["ev-pass", "pass", true],
        ["ev-flag", "flag", false],
      ],
    );
    assert.equal(machine.getAthleteResult(ath.id)?.finish, null);

    // canEditRace checks
    const makeUser = (role: AuthUser["role"], orgIds: string[]): AuthUser => ({
      sub: "1",
      email: "u@example.com",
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

  it("handles Gate 2 regression edge cases for parseBibField, op:tag validation/dedup, audit bib leak, and clockStringToEpochNs", async () => {
    const { storage, race, ath1, cookies, postSignal } =
      await createSignalHarness();

    const athBib0: Starter = {
      id: "ath_bib0",
      bib: 0,
      gn: "Zero",
      fn: "Starter",
      gender: "m",
      cat: "M Senior",
      group: "10 km",
      startplanned: "09:59:00",
      tags: ["4000000"],
    };
    await storage.saveRaceAthlete(race.id, athBib0);

    // 1. parseBibField: "   ", [], {} on op:"start"/"pass" must NOT coerce to bib: 0
    for (const badBib of ["   ", [], {}]) {
      for (const opPayload of [
        { op: "start", bib: badBib },
        { op: "pass", bib: badBib, station: "finish" },
      ]) {
        const res = await postSignal(race.id, opPayload, { cookie: cookies.opA });
        assert.equal(
          res.status,
          400,
          `Expected 400 for ${JSON.stringify(opPayload)}, got ${res.status}`,
        );
      }
    }
    const blankBibWithAth = await postSignal(
      race.id,
      { op: "pass", athleteId: ath1.id, bib: "   ", station: "finish" },
      { cookie: cookies.opA },
    );
    assert.equal(blankBibWithAth.status, 201);
    assert.equal(
      ((await blankBibWithAth.json()) as { event: { bib?: number } }).event.bib,
      undefined,
    );
    for (const nonScalarBib of [[], {}]) {
      const r = await postSignal(
        race.id,
        { op: "pass", athleteId: ath1.id, bib: nonScalarBib, station: "finish" },
        { cookie: cookies.opA },
      );
      assert.equal(r.status, 400);
    }

    // Valid bib: 0 and bib: "0" succeed and resolve to ath_bib0
    for (const validBib of [0, "0"] as const) {
      const startRes = await postSignal(
        race.id,
        { op: "start", bib: validBib },
        { cookie: cookies.opA },
      );
      assert.equal(startRes.status, 201);
      const startJson = (await startRes.json()) as {
        event: { athleteId?: string; bib?: number };
      };
      assert.equal(startJson.event.athleteId, athBib0.id);
      assert.equal(startJson.event.bib, 0);

      const passRes = await postSignal(
        race.id,
        { op: "pass", bib: validBib, station: "finish" },
        { cookie: cookies.opA },
      );
      assert.equal(passRes.status, 201);
      const passJson = (await passRes.json()) as {
        event: { athleteId?: string; bib?: number };
      };
      assert.equal(passJson.event.athleteId, athBib0.id);
      assert.equal(passJson.event.bib, 0);
    }

    // 2. op:tag validation & normalization: empty add+remove -> 400; non-string items -> 400; trim+dedup
    for (const badTagBody of [
      { op: "tag", athleteId: ath1.id, add: [], remove: [] },
      { op: "tag", athleteId: ath1.id },
      { op: "tag", athleteId: ath1.id, add: [null] },
      { op: "tag", athleteId: ath1.id, add: [123] },
      { op: "tag", athleteId: ath1.id, remove: [null] },
      { op: "tag", athleteId: ath1.id, remove: [123] },
    ]) {
      const r = await postSignal(race.id, badTagBody, { cookie: cookies.opA });
      assert.equal(
        r.status,
        400,
        `Expected 400 for ${JSON.stringify(badTagBody)}, got ${r.status}`,
      );
    }

    const dedupAddRes = await postSignal(
      race.id,
      { op: "tag", athleteId: ath1.id, add: ["  123  ", "123"] },
      { cookie: cookies.opA },
    );
    assert.equal(dedupAddRes.status, 201);
    const dedupAddJson = (await dedupAddRes.json()) as {
      event: { add?: string[] };
    };
    assert.deepEqual(dedupAddJson.event.add, ["123"]);

    const dedupRemRes = await postSignal(
      race.id,
      { op: "tag", athleteId: ath1.id, remove: ["  123  ", "123"] },
      { cookie: cookies.opA },
    );
    assert.equal(dedupRemRes.status, 201);
    const dedupRemJson = (await dedupRemRes.json()) as {
      event: { remove?: string[] };
    };
    assert.deepEqual(dedupRemJson.event.remove, ["123"]);

    // 3. RaceStateMachine.getAthleteAuditEntries: event with athleteId:"ath_1" & stale bib:0 must NOT leak into ath_0
    const ath0: Starter = {
      id: "ath_0",
      bib: 0,
      gn: "Zero",
      fn: "Bearer",
      gender: "f",
      cat: "K Senior",
      group: "10 km",
      startplanned: "10:00:00",
      tags: [],
    };
    const athOne: Starter = {
      id: "ath_1",
      bib: 1,
      gn: "One",
      fn: "Bearer",
      gender: "f",
      cat: "K Senior",
      group: "10 km",
      startplanned: "10:01:00",
      tags: [],
    };
    const machine = new RaceStateMachine(race, [ath0, athOne]);
    machine.ingestLocalEvents([
      parseTimeSignal({
        v: 0,
        id: "ev-stale-bib-start",
        ns: zdtNs("2026-12-17T10:01:05+01:00[Europe/Oslo]").toString(),
        src: "operator",
        by: "op-a@club.no",
        op: "start",
        athleteId: "ath_1",
        bib: 0,
      }),
      parseTimeSignal({
        v: 0,
        id: "ev-stale-bib-pass",
        ns: zdtNs("2026-12-17T10:21:05+01:00[Europe/Oslo]").toString(),
        src: "camera",
        by: "op-a@club.no",
        op: "pass",
        athleteId: "ath_1",
        bib: 0,
        station: "finish",
      }),
    ]);
    assert.deepEqual(machine.getAthleteAuditEntries("ath_0"), []);
    assert.deepEqual(
      machine.getAthleteAuditEntries("ath_1").map((e) => e.event.id),
      ["ev-stale-bib-start", "ev-stale-bib-pass"],
    );

    // 4. clockStringToEpochNs with ISO Instant active.from (no [timeZone] suffix)
    const { clockStringToEpochNs } = await import(
      "../../app/helpers/operator_signal.ts"
    );
    const nsStr = clockStringToEpochNs("10:15:30.250", {
      active: {
        from: "2025-12-10T08:00:00Z",
        until: "2025-12-10T16:00:00Z",
        timeZone: "Europe/Oslo",
      },
    });
    assert.equal(
      nsStr,
      zdtNs("2025-12-10T10:15:30.250+01:00[Europe/Oslo]").toString(),
    );
  });
});
