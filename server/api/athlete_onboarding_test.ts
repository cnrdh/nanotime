import "../helpers/temporal_polyfill.ts";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { Hono } from "hono";
import {
  HEADER_RACE_ID,
  HEADER_RACE_PUBLIC,
  HEADER_RACE_STATUS,
  HEADER_ROLE,
  NanotimeRaceController,
  RACE_WS_PRIVATE_CLOSE_CODE,
  type RaceDoContextLike,
  type RaceDoNotification,
  type RaceWebSocketLike,
} from "../durable_objects/nanotime_race.ts";
import { runImportEqCli } from "../cli/import_eq.ts";
import { D1Storage } from "../storage/d1.ts";
import { InMemoryStorage } from "../storage/memory.ts";
import {
  publishRaceSnapshots,
  type R2BucketLike,
  type R2HttpMetadata,
} from "../storage/r2_snapshots.ts";
import { buildRaceDualChunks } from "../storage/signal_chunks.ts";
import { SqliteStorage } from "../storage/sqlite.ts";
import { createMockD1Database } from "../storage/testing/mock_d1.ts";
import { backfillAllRacesToRegistry } from "../timing/athlete_registry.ts";
import { LiveEventBus } from "../timing/live_bus.ts";
import type { EmitStation, Org, Race, Starter } from "../types.ts";
import worker from "../worker_app.ts";
import { createNanotimeApi } from "./api.ts";
import { type AuthConfig, createAuthRoutes, signPayload } from "./auth.ts";

const migrationsDir = new URL("../migrations/", import.meta.url);
const migrationSchema = readdirSync(migrationsDir)
  .filter((f) => f.endsWith(".sql"))
  .sort()
  .map((f) => readFileSync(new URL(f, migrationsDir), "utf8"))
  .join("\n");

class MockR2Bucket implements R2BucketLike {
  store = new Map<
    string,
    { bytes: Uint8Array; httpMetadata?: R2HttpMetadata; etag: string }
  >();
  #seq = 0;

  async put(
    key: string,
    value: string | ArrayBuffer | ArrayBufferView | ReadableStream,
    options?: { httpMetadata?: R2HttpMetadata },
  ) {
    const bytes = typeof value === "string"
      ? new TextEncoder().encode(value)
      : ArrayBuffer.isView(value)
      ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice()
      : value instanceof ArrayBuffer
      ? new Uint8Array(value)
      : new Uint8Array(await new Response(value).arrayBuffer());
    this.store.set(key, {
      bytes,
      httpMetadata: options?.httpMetadata,
      etag: `"v${++this.#seq}"`,
    });
  }

  async get(key: string) {
    const entry = this.store.get(key);
    if (!entry) return null;
    return {
      body: null,
      httpEtag: entry.etag,
      httpMetadata: entry.httpMetadata,
      text: async () => new TextDecoder().decode(entry.bytes),
      arrayBuffer: async () => entry.bytes.slice().buffer,
    };
  }

  async delete(keys: string | string[]) {
    for (const k of Array.isArray(keys) ? keys : [keys]) {
      this.store.delete(k);
    }
  }
}

class MockWebSocket implements RaceWebSocketLike {
  sent: string[] = [];
  closed: Array<{ code?: number; reason?: string }> = [];
  attachment: unknown = null;

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    this.sent.push(typeof data === "string" ? data : String(data));
  }

  close(code?: number, reason?: string): void {
    this.closed.push({ code, reason });
  }

  serializeAttachment(attachment: unknown): void {
    this.attachment = attachment;
  }

  deserializeAttachment(): unknown {
    return this.attachment;
  }
}

class MockDoStorage {
  data = new Map<string, unknown>();

  async get<T = unknown>(key: string): Promise<T | undefined> {
    const v = this.data.get(key);
    return v === undefined ? undefined : (structuredClone(v) as T);
  }

  async put<T = unknown>(key: string, value: T): Promise<void> {
    this.data.set(key, structuredClone(value));
  }
}

function createMockDoHarness() {
  const storage = new MockDoStorage();
  const sockets = new Map<MockWebSocket, string[]>();
  const ctx: RaceDoContextLike<MockWebSocket> = {
    storage,
    async blockConcurrencyWhile<T>(cb: () => Promise<T>): Promise<T> {
      return await cb();
    },
    acceptWebSocket(ws, tags = []) {
      sockets.set(ws, [...tags]);
    },
    getWebSockets(tag?: string) {
      const out: MockWebSocket[] = [];
      for (const [ws, tags] of sockets.entries()) {
        if (!tag || tags.includes(tag)) out.push(ws);
      }
      return out;
    },
    setWebSocketAutoResponse() {},
  };

  const makeController = () =>
    new NanotimeRaceController<MockWebSocket>(ctx, {
      skipAutoResponse: true,
      createWebSocketPair: () => ({
        client: new MockWebSocket(),
        server: new MockWebSocket(),
      }),
      createUpgradeResponse: () => new Response("upgraded", { status: 200 }),
    });

  return { storage, sockets, ctx, makeController };
}

const AUTH_CFG: AuthConfig = {
  googleClientId: "cid",
  googleClientSecret: "csec",
  authSecret: "athlete-onboarding-secret-key",
  adminEmails: "admin@nanotime.app",
  superuserEmails: "superuser@nanotime.app",
  pollSecret: "poll-secret",
};

async function sessionCookie(
  user: { sub: string; email: string; name: string },
  secret = AUTH_CFG.authSecret!,
): Promise<string> {
  const tok = await signPayload(
    {
      typ: "session",
      sub: user.sub,
      email: user.email,
      name: user.name,
      exp: Date.now() + 300_000,
    },
    secret,
  );
  return `nanotime_session=${tok}`;
}

function makeFixtureRace(overrides: Partial<Race> = {}): Race {
  const tz = "Europe/Oslo";
  const today = Temporal.Now.plainDateISO(tz).toString();
  return {
    id: "eq-tromso-2026",
    name: "Tromsø Skimaraton",
    public: true,
    where: { venue: { name: "Tromsø Skistadion" } },
    orgs: [{ id: "org_kvaloysletta", name: "Kvaløysletta Skilag", country: "NO" }],
    active: {
      from: `${today}T00:00:00+01:00[${tz}]`,
      until: `${today}T23:59:59+01:00[${tz}]`,
      timeZone: tz,
    },
    timers: [
      {
        id: "876200541",
        serial: 876200541,
        type: "emit",
        code: 248,
        role: "finish",
        name: "Mål",
        via: "emittiming",
      } as EmitStation,
    ],
    groups: [
      {
        name: "5 km",
        timers: [{ id: "pass-1", name: "Mål", role: "finish", ids: ["876200541"] }],
      },
    ],
    categories: [{ id: "cat-1", name: "M 18" }],
    ...overrides,
  };
}

async function seedIdentityFixture(storage: InMemoryStorage | D1Storage) {
  const orgKvaloysletta: Org = {
    id: "org_kvaloysletta",
    name: "Kvaløysletta Skilag",
    country: "NO",
    adm1: "Troms",
    adm2: "Tromsø",
    venues: [],
    operators: ["op-kvaloysletta@club.no"],
  };
  const orgOther: Org = {
    id: "org_other",
    name: "Other Club IL",
    country: "NO",
    adm1: "Nordland",
    adm2: "Bodø",
    venues: [],
    operators: ["op-other@club.no"],
  };
  await storage.saveOrg(orgKvaloysletta);
  await storage.saveOrg(orgOther);

  const eqPublicRace = makeFixtureRace({
    id: "eq-tromso-2026",
    name: "EQ Public Tromsø",
    public: true,
    orgs: [orgKvaloysletta],
  });
  const nsfPrivateRace = makeFixtureRace({
    id: "01m9zqa0b2t4059d5ynjw670w1",
    name: "Secret NSF Private Cup",
    public: false,
    competition: "ideal",
    startType: "mass",
    where: { venue: { name: "Secret Storelva Arena" } },
    orgs: [orgKvaloysletta],
    runs: [
      { run: 1, start: "10:00:00", end: "10:20:00", durationMinutes: 20 },
      { run: 2, start: "10:30:00", end: "10:50:00", durationMinutes: 20 },
    ],
  });
  const otherOrgRace = makeFixtureRace({
    id: "other-org-private",
    name: "Other Org Championship",
    public: false,
    orgs: [orgOther],
  });

  await storage.saveRace(eqPublicRace);
  await storage.saveRace(nsfPrivateRace);
  await storage.saveRace(otherOrgRace);

  const birkEq: Starter = {
    id: "688005",
    bib: 41,
    gn: "Birk",
    fn: "Helgeland",
    gender: "n",
    club: "Kvaløysletta Skilag",
    tags: ["4348504"],
    cat: "M 18",
  };
  const birkNsf: Starter = {
    id: "8466964",
    bib: 77,
    gn: "Birk",
    fn: "Helgeland",
    gender: "m",
    year: 2008,
    club: "Kvaløysletta skilag",
    country: "NOR",
    tags: ["4348504"],
    startplanned: "10:00:00",
    cat: "M 18 år",
  };
  const birkHansen: Starter = {
    id: "900001",
    bib: 12,
    gn: "Birk",
    fn: "Hansen",
    gender: "m",
    club: "Other Club IL",
    tags: [],
    cat: "M Senior",
  };
  const kariOther: Starter = {
    id: "900002",
    bib: 13,
    gn: "Kari",
    fn: "Nordmann",
    gender: "f",
    club: "Other Club IL",
    tags: [],
    cat: "K Senior",
  };

  await storage.saveRaceAthletes(eqPublicRace.id, [birkEq]);
  await storage.saveRaceAthletes(nsfPrivateRace.id, [birkNsf]);
  await storage.saveRaceAthletes(otherOrgRace.id, [birkHansen, kariOther]);

  await backfillAllRacesToRegistry(storage);

  const birkLink = await storage.getAthleteRaceLink(nsfPrivateRace.id, "8466964");
  const kariLink = await storage.getAthleteRaceLink(otherOrgRace.id, "900002");
  const hansenLink = await storage.getAthleteRaceLink(otherOrgRace.id, "900001");
  assert.ok(birkLink && kariLink && hansenLink);

  return {
    orgKvaloysletta,
    orgOther,
    eqPublicRace,
    nsfPrivateRace,
    otherOrgRace,
    birkUlid: birkLink.athleteUlid,
    kariUlid: kariLink.athleteUlid,
    hansenUlid: hansenLink.athleteUlid,
  };
}

describe("Athlete identity onboarding & private race access control", () => {
  it("supports Google sign-up candidate ranking, safe private-race masking, claim submission, CSRF, and notifications (R2)", async () => {
    const storage = new InMemoryStorage();
    const fx = await seedIdentityFixture(storage);
    const api = createNanotimeApi(storage, new LiveEventBus(), AUTH_CFG);

    // createAuthRoutes without storage continues working cleanly
    const authOnlyApp = new Hono();
    authOnlyApp.route("/auth", createAuthRoutes(AUTH_CFG));
    const birkCookie = await sessionCookie({
      sub: "google-sub-birk",
      email: "birk@example.com",
      name: "Birk Helgeland",
    });
    const authOnlyMe = await authOnlyApp.request("https://nanotime.app/auth/me", {
      headers: { cookie: birkCookie },
    });
    assert.equal(authOnlyMe.status, 200);
    const authOnlyJson = await authOnlyMe.json();
    assert.equal(authOnlyJson.authenticated, true);
    assert.equal(authOnlyJson.user.claimedAthleteUlids, undefined);

    // Unauthenticated endpoints must return 401
    for (const path of [
      "/athlete-claims/candidates",
      "/athlete-claims",
      "/global-athletes",
      "/notifications",
    ]) {
      const res = await api.request(`https://nanotime.app${path}`);
      assert.equal(res.status, 401, `Expected 401 on unauthenticated ${path}`);
    }

    // Signed-in Birk sees ranked candidates with Birk Helgeland #1 and NO private race leaks
    const candRes = await api.request("https://nanotime.app/athlete-claims/candidates", {
      headers: { cookie: birkCookie },
    });
    assert.equal(candRes.status, 200);
    assert.equal(candRes.headers.get("cache-control"), "private, no-store");
    const candText = await candRes.text();
    assert.equal(candText.includes(fx.nsfPrivateRace.id), false);
    assert.equal(candText.includes("Secret NSF Private Cup"), false);
    assert.equal(candText.includes("Secret Storelva Arena"), false);

    const candJson = JSON.parse(candText);
    assert.equal(candJson.candidates[0].ulid, fx.birkUlid);
    assert.equal(candJson.candidates[0].score, 1);
    assert.equal(candJson.candidates[0].privateRaceCount, 1);
    assert.equal(candJson.candidates[0].raceCount, 2);
    assert.deepEqual(
      candJson.candidates[0].races.map((r: { raceId: string }) => r.raceId),
      [fx.eqPublicRace.id],
    );
    assert.equal(candJson.candidates[0].races[0].bib, 41);

    // Cross-origin CSRF & missing JSON content-type blocked on POST /athlete-claims
    const crossSiteRes = await api.request("https://nanotime.app/athlete-claims", {
      method: "POST",
      headers: {
        cookie: birkCookie,
        origin: "https://evil.example",
        "content-type": "application/json",
      },
      body: JSON.stringify({ athleteUlid: fx.birkUlid }),
    });
    assert.equal(crossSiteRes.status, 403);

    const badCtRes = await api.request("https://nanotime.app/athlete-claims", {
      method: "POST",
      headers: {
        cookie: birkCookie,
        origin: "https://nanotime.app",
        "content-type": "text/plain",
      },
      body: JSON.stringify({ athleteUlid: fx.birkUlid }),
    });
    assert.equal(badCtRes.status, 415);

    // Same-origin claim submission creates pending binding + admin notification
    const submitRes = await api.request("https://nanotime.app/athlete-claims", {
      method: "POST",
      headers: {
        cookie: birkCookie,
        origin: "https://nanotime.app",
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
      },
      body: JSON.stringify({ athleteUlid: fx.birkUlid, note: "That is me" }),
    });
    assert.equal(submitRes.status, 201);
    const submitJson = await submitRes.json();
    assert.equal(submitJson.binding.status, "pending");
    assert.equal(submitJson.binding.provider, "google");
    assert.equal(submitJson.binding.externalId, "google-sub-birk");

    // Idempotent re-submit while pending returns 200 without duplicating notification
    const resubmitPending = await api.request("https://nanotime.app/athlete-claims", {
      method: "POST",
      headers: {
        cookie: birkCookie,
        origin: "https://nanotime.app",
        "content-type": "application/json",
      },
      body: JSON.stringify({ athleteUlid: fx.birkUlid }),
    });
    assert.equal(resubmitPending.status, 200);
    const resubmitJson = await resubmitPending.json();
    assert.equal(resubmitJson.binding.id, submitJson.binding.id);

    // GET /athlete-claims omits private race while pending
    const myClaimsPending = await (
      await api.request("https://nanotime.app/athlete-claims", {
        headers: { cookie: birkCookie },
      })
    ).json();
    assert.equal(myClaimsPending.claims.length, 1);
    assert.equal(myClaimsPending.claims[0].binding.status, "pending");
    assert.deepEqual(
      myClaimsPending.claims[0].races.map((r: { raceId: string }) => r.raceId),
      [fx.eqPublicRace.id],
    );

    // Admin and superuser see the claim_submitted notification
    const adminCookie = await sessionCookie({
      sub: "admin-1",
      email: "admin@nanotime.app",
      name: "Admin",
    });
    const superuserCookie = await sessionCookie({
      sub: "super-1",
      email: "superuser@nanotime.app",
      name: "Superuser",
    });

    const notifRes = await api.request("https://nanotime.app/notifications", {
      headers: { cookie: superuserCookie },
    });
    assert.equal(notifRes.status, 200);
    const notifJson = await notifRes.json();
    assert.equal(notifJson.unreadCount, 1);
    assert.equal(notifJson.notifications.length, 1);
    assert.equal(notifJson.notifications[0].eventType, "claim_submitted");
    assert.equal(notifJson.notifications[0].athleteUlid, fx.birkUlid);
    assert.equal(notifJson.notifications[0].bindingId, submitJson.binding.id);

    // Rejecting claim blocks re-submission with 409
    const rejectRes = await api.request(
      `https://nanotime.app/athlete-bindings/${submitJson.binding.id}/reject`,
      {
        method: "POST",
        headers: {
          cookie: adminCookie,
          origin: "https://nanotime.app",
        },
      },
    );
    assert.equal(rejectRes.status, 200);

    const resubmitRejected = await api.request("https://nanotime.app/athlete-claims", {
      method: "POST",
      headers: {
        cookie: birkCookie,
        origin: "https://nanotime.app",
        "content-type": "application/json",
      },
      body: JSON.stringify({ athleteUlid: fx.birkUlid }),
    });
    assert.equal(resubmitRejected.status, 409);
  });

  it("gates private race endpoints, R2 fallback, Ideal Run 1 redaction, and DO WebSockets strictly on approved claims (R3)", async () => {
    const mockD1 = createMockD1Database(migrationSchema);
    const r2 = new MockR2Bucket();
    const doHarness = createMockDoHarness();
    const controller = doHarness.makeController();
    const forwardedWsRequests: Request[] = [];

    const fakeDo = {
      getByName(_name: string) {
        return {
          async fetch(req: Request): Promise<Response> {
            forwardedWsRequests.push(req);
            return await controller.fetch(req);
          },
          async notify(ev: RaceDoNotification): Promise<void> {
            await controller.notify(ev);
          },
        };
      },
    };

    try {
      const storage = new D1Storage(mockD1.db);
      const fx = await seedIdentityFixture(storage);
      const tz = "Europe/Oslo";
      const today = Temporal.Now.plainDateISO(tz).toString();
      const privateRaceId = fx.nsfPrivateRace.id;

      // Seed a second starter who finishes Run 1 + Run 2 (creates a real public chunk),
      // while Birk (8466964) only passes in Run 1 (remains unpaired & redacted for non-operators).
      await storage.saveRaceAthlete(privateRaceId, {
        id: "8466965",
        bib: 78,
        gn: "Ingrid",
        fn: "Paired",
        gender: "f",
        cat: "K",
        tags: ["4348505"],
        startplanned: "10:00:00",
      });

      const env = {
        DB: mockD1.db,
        R2: r2,
        RACE_DO: fakeDo,
        NANOTIME_AUTH_SECRET: AUTH_CFG.authSecret,
        NANOTIME_ADMIN_EMAILS: AUTH_CFG.adminEmails,
        NANOTIME_SUPERUSER_EMAILS: AUTH_CFG.superuserEmails,
        NANOTIME_POLL_SECRET: AUTH_CFG.pollSecret,
      };
      const ctx = {} as ExecutionContext;

      // Ingest Run 1 for Birk (unpaired -> operator-only) + Run 1 & 2 for Ingrid (paired -> public chunk)
      const ingestRes = await worker.fetch(
        new Request(`https://nanotime.app/api/race/${privateRaceId}/emit-batches`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${AUTH_CFG.pollSecret}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            incidents: [
              {
                Id: 1,
                UnitId: 876200541,
                IncidentNumber: 1,
                PostCode: 248,
                MessageType: "TagPassMessage",
                ServerTimeStamp: `${today}T10:05:00`,
                OriginalMessage:
                  `!1\tY876200541\tBM\tE10:05:00.000\tT00:05:00.000\tN4348504\tC248\tO0\tM1\tz${today} 10:05:00\t`,
              },
              {
                Id: 2,
                UnitId: 876200541,
                IncidentNumber: 2,
                PostCode: 248,
                MessageType: "TagPassMessage",
                ServerTimeStamp: `${today}T10:06:00`,
                OriginalMessage:
                  `!2\tY876200541\tBM\tE10:06:00.000\tT00:06:00.000\tN4348505\tC248\tO0\tM2\tz${today} 10:06:00\t`,
              },
              {
                Id: 3,
                UnitId: 876200541,
                IncidentNumber: 3,
                PostCode: 248,
                MessageType: "TagPassMessage",
                ServerTimeStamp: `${today}T10:36:00`,
                OriginalMessage:
                  `!3\tY876200541\tBM\tE10:36:00.500\tT00:36:00.500\tN4348505\tC248\tO0\tM3\tz${today} 10:36:00\t`,
              },
            ],
          }),
        }),
        env,
        ctx,
      );
      assert.equal(ingestRes.status, 200);

      const [pubBuilt, opBuilt] = await Promise.all([
        buildRaceDualChunks(fx.nsfPrivateRace, storage, undefined, "nte0", "public"),
        buildRaceDualChunks(fx.nsfPrivateRace, storage, undefined, "nte0", "operator"),
      ]);
      assert.ok(pubBuilt.length >= 1);
      assert.ok(opBuilt.length >= 1);

      await storage.replaceRaceSignalChunks(
        privateRaceId,
        pubBuilt.map((c) => ({
          seq: c.seq,
          name: c.signalName,
          lines: c.lines,
          ...(c.fromNs ? { fromNs: c.fromNs } : {}),
          ...(c.untilNs ? { untilNs: c.untilNs } : {}),
          ...(c.rawName ? { raw: c.rawName } : {}),
        })),
      );
      const chunkName = pubBuilt[0].signalName;
      const rawChunkName = pubBuilt[0].rawName!;
      assert.ok(rawChunkName);
      // Public races may have R2 snapshots, whereas private races never publish to R2 (R2 misses fall through to D1 + auth)
      await publishRaceSnapshots(fx.eqPublicRace, storage, r2);

      const birkCookie = await sessionCookie({
        sub: "google-sub-birk",
        email: "birk@example.com",
        name: "Birk Helgeland",
      });
      const opCookie = await sessionCookie({
        sub: "op-kval-sub",
        email: "op-kvaloysletta@club.no",
        name: "Kvaløysletta Operator",
      });

      // Submit claim -> pending
      const claimRes = await worker.fetch(
        new Request("https://nanotime.app/api/athlete-claims", {
          method: "POST",
          headers: {
            cookie: birkCookie,
            origin: "https://nanotime.app",
            "content-type": "application/json",
          },
          body: JSON.stringify({ athleteUlid: fx.birkUlid }),
        }),
        env,
        ctx,
      );
      assert.equal(claimRes.status, 201);
      const { binding } = (await claimRes.json()) as { binding: { id: string } };

      const assertPrivateRaceDenied = async (cookie?: string) => {
        const hdrs = cookie ? { cookie } : {};
        for (const path of [
          `/api/race/${privateRaceId}`,
          `/api/athletes/${privateRaceId}`,
          `/api/times/${privateRaceId}`,
          `/api/race/${privateRaceId}/chunks`,
          `/api/race/${privateRaceId}/signal/${chunkName}`,
          `/api/live/${privateRaceId}/snapshot`,
        ]) {
          const r = await worker.fetch(
            new Request(`https://nanotime.app${path}`, { headers: hdrs }),
            env,
            ctx,
          );
          assert.equal(r.status, 404, `Expected 404 on ${path} while denied`);
        }

        const wsRes = await worker.fetch(
          new Request(`https://nanotime.app/api/race/${privateRaceId}/ws`, {
            headers: {
              ...hdrs,
              origin: "https://nanotime.app",
              upgrade: "websocket",
            },
          }),
          env,
          ctx,
        );
        assert.equal(wsRes.status, 404);

        const listText = await (
          await worker.fetch(
            new Request("https://nanotime.app/api/race/list", { headers: hdrs }),
            env,
            ctx,
          )
        ).text();
        assert.equal(listText.includes(privateRaceId), false);
      };

      // Unauthenticated and pending Birk are denied everywhere
      await assertPrivateRaceDenied();
      await assertPrivateRaceDenied(birkCookie);

      // Reject -> still denied
      await worker.fetch(
        new Request(`https://nanotime.app/api/athlete-bindings/${binding.id}/reject`, {
          method: "POST",
          headers: { cookie: opCookie, origin: "https://nanotime.app" },
        }),
        env,
        ctx,
      );
      await assertPrivateRaceDenied(birkCookie);

      // Approve -> Birk gains access
      const approveRes = await worker.fetch(
        new Request(`https://nanotime.app/api/athlete-bindings/${binding.id}/approve`, {
          method: "POST",
          headers: { cookie: opCookie, origin: "https://nanotime.app" },
        }),
        env,
        ctx,
      );
      assert.equal(approveRes.status, 200);

      // /api/auth/me exposes claimedAthleteUlids
      const meJson = await (
        await worker.fetch(
          new Request("https://nanotime.app/api/auth/me", {
            headers: { cookie: birkCookie },
          }),
          env,
          ctx,
        )
      ).json();
      assert.deepEqual(meJson.user.claimedAthleteUlids, [fx.birkUlid]);

      // /api/race/list now includes private race (with Ideal Run 1 redacted)
      const birkListText = await (
        await worker.fetch(
          new Request("https://nanotime.app/api/race/list", {
            headers: { cookie: birkCookie },
          }),
          env,
          ctx,
        )
      ).text();
      assert.equal(birkListText.includes(privateRaceId), true);
      const listLines = birkListText
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { id: string; liveMeta?: { finishedStarters: number } });
      const privLine = listLines.find((r) => r.id === privateRaceId);
      assert.equal(privLine?.liveMeta?.finishedStarters, 1);

      // Private race endpoints succeed with Cache-Control: private, no-store
      for (const path of [
        `/api/race/${privateRaceId}`,
        `/api/athletes/${privateRaceId}`,
        `/api/times/${privateRaceId}`,
        `/api/race/${privateRaceId}/chunks`,
        `/api/live/${privateRaceId}/snapshot`,
      ]) {
        const res = await worker.fetch(
          new Request(`https://nanotime.app${path}`, {
            headers: { cookie: birkCookie },
          }),
          env,
          ctx,
        );
        assert.equal(res.status, 200, `Expected 200 on ${path} for approved Birk`);
        assert.equal(res.headers.get("cache-control"), "private, no-store");
        assert.equal(res.headers.get("vary"), "Cookie");
      }

      // Ideal Run 1 must remain redacted in /api/times for non-operator Birk (while paired Ingrid is FIN)
      const birkTimesText = await (
        await worker.fetch(
          new Request(`https://nanotime.app/api/times/${privateRaceId}`, {
            headers: { cookie: birkCookie },
          }),
          env,
          ctx,
        )
      ).text();
      const birkTimes = birkTimesText
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { id?: string; athleteId?: string; status: string });
      assert.equal(birkTimes.length, 2);
      assert.equal(
        birkTimes.find((t) => (t.athleteId ?? t.id) === "8466964")?.status,
        "UNKNOWN",
      );
      assert.equal(
        birkTimes.find((t) => (t.athleteId ?? t.id) === "8466965")?.status,
        "FIN",
      );

      // R2 signal & raw/emit chunk miss falls through when session cookie is present (serves 200 to Birk, 404 to unauth)
      const birkSigRes = await worker.fetch(
        new Request(
          `https://nanotime.app/api/race/${privateRaceId}/signal/${chunkName}`,
          { headers: { cookie: birkCookie } },
        ),
        env,
        ctx,
      );
      assert.equal(birkSigRes.status, 200);
      const birkRawRes = await worker.fetch(
        new Request(
          `https://nanotime.app/api/race/${privateRaceId}/raw/emit/${rawChunkName}`,
          { headers: { cookie: birkCookie } },
        ),
        env,
        ctx,
      );
      assert.equal(birkRawRes.status, 200);
      const unauthSigRes = await worker.fetch(
        new Request(
          `https://nanotime.app/api/race/${privateRaceId}/signal/${chunkName}`,
        ),
        env,
        ctx,
      );
      assert.equal(unauthSigRes.status, 404);
      const unauthRawRes = await worker.fetch(
        new Request(
          `https://nanotime.app/api/race/${privateRaceId}/raw/emit/${rawChunkName}`,
        ),
        env,
        ctx,
      );
      assert.equal(unauthRawRes.status, 404);

      // Operator/debug modes remain strictly 403 for approved athlete viewer
      for (const path of [
        `/api/race/${privateRaceId}/chunks?operator=1`,
        `/api/race/${privateRaceId}/signal/${chunkName}?operator=1`,
        `/api/race/${privateRaceId}/raw/emit/${rawChunkName}?operator=1`,
        `/api/live/${privateRaceId}/snapshot?operator=1`,
        `/api/live/${privateRaceId}/snapshot?debug=1`,
        `/api/live/${privateRaceId}?debug=1`,
      ]) {
        const forbiddenRes = await worker.fetch(
          new Request(`https://nanotime.app${path}`, {
            headers: { cookie: birkCookie },
          }),
          env,
          ctx,
        );
        assert.equal(forbiddenRes.status, 403, `Expected 403 on ${path} for non-operator`);
      }

      // Even with ?operator=1 on /api/times, non-operator Birk still receives redacted Ideal Run 1
      const opQueryTimes = (await (
        await worker.fetch(
          new Request(`https://nanotime.app/api/times/${privateRaceId}?operator=1`, {
            headers: { cookie: birkCookie },
          }),
          env,
          ctx,
        )
      ).text())
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { id?: string; athleteId?: string; status: string });
      assert.equal(
        opQueryTimes.find((t) => (t.athleteId ?? t.id) === "8466964")?.status,
        "UNKNOWN",
      );

      // Worker WebSocket upgrade assigns role="athlete" for approved Birk and role="operator" for operator
      const birkWsRes = await worker.fetch(
        new Request(`https://nanotime.app/api/race/${privateRaceId}/ws`, {
          headers: {
            cookie: birkCookie,
            origin: "https://nanotime.app",
            upgrade: "websocket",
          },
        }),
        env,
        ctx,
      );
      assert.equal(birkWsRes.status, 200);
      assert.equal(forwardedWsRequests[0].headers.get(HEADER_ROLE), "athlete");
      assert.equal(
        forwardedWsRequests[0].headers.get(HEADER_RACE_PUBLIC),
        "false",
      );

      const opWsRes = await worker.fetch(
        new Request(`https://nanotime.app/api/race/${privateRaceId}/ws`, {
          headers: {
            cookie: opCookie,
            origin: "https://nanotime.app",
            upgrade: "websocket",
          },
        }),
        env,
        ctx,
      );
      assert.equal(opWsRes.status, 200);
      assert.equal(forwardedWsRequests[1].headers.get(HEADER_ROLE), "operator");

      // Direct DO socket isolation check: athlete receives public chunks & meta, NOT operator-only chunks
      const athleteSock = doHarness.ctx.getWebSockets("athlete")[0];
      const operatorSock = doHarness.ctx.getWebSockets("operator")[0];
      assert.ok(athleteSock && operatorSock);
      assert.equal(JSON.parse(athleteSock.sent[0]).type, "hello");

      // Operator-only chunk (e.g., Ideal Run 1) MUST NOT be delivered to athleteSock
      await controller.notify({
        type: "chunks",
        raceId: privateRaceId,
        audience: "operator",
        chunks: [{ seq: 2, name: opBuilt[0].signalName, lines: opBuilt[0].lines }],
        latestSeq: 2,
      });
      assert.equal(athleteSock.sent.length, 1);
      assert.equal(operatorSock.sent.length, 2);

      // Public chunk MUST be delivered to athleteSock without closing it
      await controller.notify({
        type: "chunks",
        raceId: privateRaceId,
        audience: "public",
        chunks: [{ seq: 3, name: chunkName, lines: 1 }],
        latestSeq: 3,
      });
      assert.equal(athleteSock.sent.length, 2);
      assert.equal(athleteSock.closed.length, 0);

      // Meta update on private race notifies athleteSock without closing it
      await controller.notify({
        type: "meta",
        raceId: privateRaceId,
        audience: "operator",
        status: "live",
        public: false,
        reason: "startlist",
      });
      assert.equal(athleteSock.sent.length, 3);
      assert.equal(JSON.parse(athleteSock.sent[2]).type, "meta");
      assert.equal(athleteSock.closed.length, 0);

      // Also verify DO rejects raw public role on private race with 404
      const rejectPublicDo = await controller.fetch(
        new Request("https://nanotime.app/api/race/priv/ws", {
          headers: {
            upgrade: "websocket",
            [HEADER_RACE_ID]: privateRaceId,
            [HEADER_ROLE]: "public",
            [HEADER_RACE_STATUS]: "live",
            [HEADER_RACE_PUBLIC]: "false",
          },
        }),
      );
      assert.equal(rejectPublicDo.status, 404);
      assert.equal(RACE_WS_PRIVATE_CLOSE_CODE, 4003);

      // Revoking approval immediately revokes private race access
      await worker.fetch(
        new Request(`https://nanotime.app/api/athlete-bindings/${binding.id}/reject`, {
          method: "POST",
          headers: { cookie: opCookie, origin: "https://nanotime.app" },
        }),
        env,
        ctx,
      );
      await assertPrivateRaceDenied(birkCookie);
    } finally {
      mockD1.close();
    }
  });

  it("enforces admin/superuser/operator authorization, binding uniqueness, merge/split scoping, and admin notifications (R4)", async () => {
    const storage = new InMemoryStorage();
    const fx = await seedIdentityFixture(storage);
    const api = createNanotimeApi(storage, new LiveEventBus(), AUTH_CFG);

    const adminCookie = await sessionCookie({
      sub: "admin-sub",
      email: "admin@nanotime.app",
      name: "Admin",
    });
    const superuserCookie = await sessionCookie({
      sub: "super-sub",
      email: "superuser@nanotime.app",
      name: "Superuser",
    });
    const opKvalCookie = await sessionCookie({
      sub: "op-kval-sub",
      email: "op-kvaloysletta@club.no",
      name: "Kvaløysletta Op",
    });
    const opOtherCookie = await sessionCookie({
      sub: "op-other-sub",
      email: "op-other@club.no",
      name: "Other Op",
    });
    const viewerCookie = await sessionCookie({
      sub: "viewer-sub",
      email: "viewer@example.com",
      name: "Viewer",
    });

    // Viewer blocked from staff and notification endpoints
    assert.equal(
      (await api.request("https://nanotime.app/global-athletes", {
        headers: { cookie: viewerCookie },
      })).status,
      403,
    );
    assert.equal(
      (await api.request("https://nanotime.app/notifications", {
        headers: { cookie: viewerCookie },
      })).status,
      403,
    );
    assert.equal(
      (await api.request("https://nanotime.app/notifications", {
        headers: { cookie: opKvalCookie },
      })).status,
      403,
    );

    // Unlinked athlete cannot be merged by operator (prevents vacuous .every() bypass)
    const now = Temporal.Now.instant().toString();
    const orphanUlid = "01orphan000000000000000001";
    await storage.saveGlobalAthlete({
      ulid: orphanUlid,
      canonicalName: "Orphan Skier",
      gn: "Orphan",
      fn: "Skier",
      normalizedName: "orphan skier",
      createdAt: now,
      updatedAt: now,
    });
    const opOrphanMerge = await api.request(
      `https://nanotime.app/global-athletes/${orphanUlid}/merge`,
      {
        method: "POST",
        headers: {
          cookie: opKvalCookie,
          origin: "https://nanotime.app",
          "content-type": "application/json",
        },
        body: JSON.stringify({ targetUlid: fx.birkUlid }),
      },
    );
    assert.equal(opOrphanMerge.status, 403);

    // Operator cannot merge across managed + unmanaged orgs (fx.birkUlid vs fx.hansenUlid)
    const opCrossOrgMerge = await api.request(
      `https://nanotime.app/global-athletes/${fx.hansenUlid}/merge`,
      {
        method: "POST",
        headers: {
          cookie: opKvalCookie,
          origin: "https://nanotime.app",
          "content-type": "application/json",
        },
        body: JSON.stringify({ targetUlid: fx.birkUlid }),
      },
    );
    assert.equal(opCrossOrgMerge.status, 403);

    // Operator from other org cannot add/approve/edit/delete/split on Birk (org_kvaloysletta)
    const opOtherAdd = await api.request(
      `https://nanotime.app/global-athletes/${fx.birkUlid}/bindings`,
      {
        method: "POST",
        headers: {
          cookie: opOtherCookie,
          origin: "https://nanotime.app",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          provider: "fis",
          externalId: "3420001",
          status: "approved",
        }),
      },
    );
    assert.equal(opOtherAdd.status, 403);

    // Birk submits Google claim -> pending
    const birkCookie = await sessionCookie({
      sub: "google-sub-birk",
      email: "birk@example.com",
      name: "Birk Helgeland",
    });
    const claimRes = await api.request("https://nanotime.app/athlete-claims", {
      method: "POST",
      headers: {
        cookie: birkCookie,
        origin: "https://nanotime.app",
        "content-type": "application/json",
      },
      body: JSON.stringify({ athleteUlid: fx.birkUlid }),
    });
    assert.equal(claimRes.status, 201);
    const claimBindingId = (await claimRes.json()).binding.id as string;

    // op-other cannot approve Birk's binding
    assert.equal(
      (await api.request(
        `https://nanotime.app/athlete-bindings/${claimBindingId}/approve`,
        {
          method: "POST",
          headers: { cookie: opOtherCookie, origin: "https://nanotime.app" },
        },
      )).status,
      403,
    );

    // op-kvaloysletta CAN approve Birk's binding -> triggers operator_approved_binding notification
    const opApproveRes = await api.request(
      `https://nanotime.app/athlete-bindings/${claimBindingId}/approve`,
      {
        method: "POST",
        headers: { cookie: opKvalCookie, origin: "https://nanotime.app" },
      },
    );
    assert.equal(opApproveRes.status, 200);
    assert.equal((await opApproveRes.json()).binding.status, "approved");

    // Admin/superuser sees both claim_submitted and operator_approved_binding notifications
    const adminMe = await (
      await api.request("https://nanotime.app/auth/me", {
        headers: { cookie: superuserCookie },
      })
    ).json();
    assert.equal(adminMe.user.role, "admin");
    assert.equal(adminMe.user.unreadNotificationsCount, 2);

    const notifs = await (
      await api.request("https://nanotime.app/notifications", {
        headers: { cookie: superuserCookie },
      })
    ).json();
    assert.equal(notifs.unreadCount, 2);
    const opApprovedNotif = notifs.notifications.find(
      (n: { eventType: string }) => n.eventType === "operator_approved_binding",
    );
    assert.ok(opApprovedNotif);
    assert.equal(opApprovedNotif.actorEmail, "op-kvaloysletta@club.no");
    assert.deepEqual(opApprovedNotif.messageData.orgNames, ["Kvaløysletta Skilag"]);

    // Notification read / dismiss / read-all lifecycle
    assert.equal(
      (await api.request(
        `https://nanotime.app/notifications/${opApprovedNotif.id}/read`,
        {
          method: "POST",
          headers: { cookie: superuserCookie, origin: "https://nanotime.app" },
        },
      )).status,
      200,
    );
    const afterOneRead = await (
      await api.request("https://nanotime.app/notifications", {
        headers: { cookie: superuserCookie },
      })
    ).json();
    assert.equal(afterOneRead.unreadCount, 1);

    assert.equal(
      (await api.request(
        `https://nanotime.app/notifications/${opApprovedNotif.id}/dismiss`,
        {
          method: "POST",
          headers: { cookie: superuserCookie, origin: "https://nanotime.app" },
        },
      )).status,
      200,
    );
    const afterDismiss = await (
      await api.request("https://nanotime.app/notifications", {
        headers: { cookie: superuserCookie },
      })
    ).json();
    assert.equal(afterDismiss.notifications.length, 1);

    assert.equal(
      (await api.request("https://nanotime.app/notifications/read-all", {
        method: "POST",
        headers: { cookie: superuserCookie, origin: "https://nanotime.app" },
      })).status,
      200,
    );
    const afterReadAll = await (
      await api.request("https://nanotime.app/notifications", {
        headers: { cookie: superuserCookie },
      })
    ).json();
    assert.equal(afterReadAll.unreadCount, 0);

    // Uniqueness checks (409):
    // 1. Approving second distinct Google account on same athlete ULID -> 409
    const secondGoogleOnBirk = await api.request(
      `https://nanotime.app/global-athletes/${fx.birkUlid}/bindings`,
      {
        method: "POST",
        headers: {
          cookie: adminCookie,
          origin: "https://nanotime.app",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          provider: "google",
          externalId: "other-google-sub",
          status: "approved",
        }),
      },
    );
    assert.equal(secondGoogleOnBirk.status, 409);

    // 2. Approving same (provider, externalId) on a second ULID -> 409
    const addFisBirk = await api.request(
      `https://nanotime.app/global-athletes/${fx.birkUlid}/bindings`,
      {
        method: "POST",
        headers: {
          cookie: opKvalCookie,
          origin: "https://nanotime.app",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          provider: "fis",
          externalId: "3420001",
          externalLabel: "FIS 3420001",
          status: "approved",
        }),
      },
    );
    assert.equal(addFisBirk.status, 201);

    const dupFisOnKari = await api.request(
      `https://nanotime.app/global-athletes/${fx.kariUlid}/bindings`,
      {
        method: "POST",
        headers: {
          cookie: superuserCookie,
          origin: "https://nanotime.app",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          provider: "fis",
          externalId: "3420001",
          status: "approved",
        }),
      },
    );
    assert.equal(dupFisOnKari.status, 409);

    // Superuser can add/patch/delete Strava binding and edit/merge/split any athlete
    const addStravaKari = await api.request(
      `https://nanotime.app/global-athletes/${fx.kariUlid}/bindings`,
      {
        method: "POST",
        headers: {
          cookie: superuserCookie,
          origin: "https://nanotime.app",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          provider: "strava",
          externalId: "strava-9911",
          status: "pending",
        }),
      },
    );
    assert.equal(addStravaKari.status, 201);
    const stravaId = (await addStravaKari.json()).binding.id as string;

    assert.equal(
      (await api.request(`https://nanotime.app/athlete-bindings/${stravaId}`, {
        method: "PATCH",
        headers: {
          cookie: superuserCookie,
          origin: "https://nanotime.app",
          "content-type": "application/json",
        },
        body: JSON.stringify({ status: "approved", note: "Verified Strava" }),
      })).status,
      200,
    );
    assert.equal(
      (await api.request(`https://nanotime.app/athlete-bindings/${stravaId}`, {
        method: "DELETE",
        headers: { cookie: superuserCookie, origin: "https://nanotime.app" },
      })).status,
      200,
    );

    // Operator can split Birk's EQ link and merge it back (both within org_kvaloysletta)
    const splitRes = await api.request(
      `https://nanotime.app/global-athletes/${fx.birkUlid}/split`,
      {
        method: "POST",
        headers: {
          cookie: opKvalCookie,
          origin: "https://nanotime.app",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          raceId: fx.eqPublicRace.id,
          localAthleteId: "688005",
        }),
      },
    );
    assert.equal(splitRes.status, 200);
    const splitUlid = (await splitRes.json()).athlete.ulid as string;
    assert.notEqual(splitUlid, fx.birkUlid);

    const opSameOrgMerge = await api.request(
      `https://nanotime.app/global-athletes/${splitUlid}/merge`,
      {
        method: "POST",
        headers: {
          cookie: opKvalCookie,
          origin: "https://nanotime.app",
          "content-type": "application/json",
        },
        body: JSON.stringify({ targetUlid: fx.birkUlid }),
      },
    );
    assert.equal(opSameOrgMerge.status, 200);

    // Superuser can merge orphanUlid -> fx.hansenUlid and run backfill
    assert.equal(
      (await api.request(`https://nanotime.app/global-athletes/${orphanUlid}/merge`, {
        method: "POST",
        headers: {
          cookie: superuserCookie,
          origin: "https://nanotime.app",
          "content-type": "application/json",
        },
        body: JSON.stringify({ targetUlid: fx.hansenUlid }),
      })).status,
      200,
    );
    assert.equal(
      (await api.request("https://nanotime.app/global-athletes/backfill", {
        method: "POST",
        headers: { cookie: superuserCookie, origin: "https://nanotime.app" },
      })).status,
      200,
    );
  });

  it("syncs and cleans up athlete_race_links on POST/PATCH/DELETE /api/race/:id/athletes", async () => {
    const storage = new InMemoryStorage();
    await storage.saveOrg({
      id: "org_1",
      name: "Test Club",
      country: "NO",
      adm1: "",
      adm2: "",
      venues: [],
      operators: ["op@club.no"],
    });
    const race = makeFixtureRace({
      id: "startlist-sync-race",
      orgs: [{ id: "org_1", name: "Test Club", country: "NO" }],
    });
    await storage.saveRace(race);

    const api = createNanotimeApi(storage, new LiveEventBus(), AUTH_CFG);
    const opCookie = await sessionCookie({
      sub: "op-1",
      email: "op@club.no",
      name: "Operator",
    });

    // POST /race/:id/athletes -> syncs starter into global_athletes + athlete_race_links
    const addRes = await api.request(
      `https://nanotime.app/race/${race.id}/athletes`,
      {
        method: "POST",
        headers: {
          cookie: opCookie,
          origin: "https://nanotime.app",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          gn: "Ingrid",
          fn: "Solbakken",
          bib: 15,
          cat: "K Senior",
          club: "Test Club",
        }),
      },
    );
    assert.equal(addRes.status, 201);
    const addedId = (await addRes.json()).athletes[0].id as string;
    const linkAfterAdd = await storage.getAthleteRaceLink(race.id, addedId);
    assert.ok(linkAfterAdd);
    const initialUlid = linkAfterAdd.athleteUlid;

    // PATCH /race/:id/athletes/:athleteId -> updates link & enriches global athlete without changing ULID
    const patchRes = await api.request(
      `https://nanotime.app/race/${race.id}/athletes/${addedId}`,
      {
        method: "PATCH",
        headers: {
          cookie: opCookie,
          origin: "https://nanotime.app",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          gender: "f",
          tag1: "4349999",
          club: "Test Club Elite",
        }),
      },
    );
    assert.equal(patchRes.status, 200);
    const linkAfterPatch = await storage.getAthleteRaceLink(race.id, addedId);
    assert.equal(linkAfterPatch?.athleteUlid, initialUlid);
    assert.equal(linkAfterPatch?.club, "Test Club Elite");
    assert.deepEqual(linkAfterPatch?.tags, ["4349999"]);
    const globalAfterPatch = await storage.getGlobalAthlete(initialUlid);
    assert.equal(globalAfterPatch?.gender, "f");

    // DELETE /race/:id/athletes/:athleteId -> removes athlete_race_links entry
    const delRes = await api.request(
      `https://nanotime.app/race/${race.id}/athletes/${addedId}`,
      {
        method: "DELETE",
        headers: { cookie: opCookie, origin: "https://nanotime.app" },
      },
    );
    assert.equal(delRes.status, 200);
    assert.equal(await storage.getAthleteRaceLink(race.id, addedId), null);
  });

  it("enforces GET /athlete-claims privacy for operator-submitted bindings, case-insensitive Google uniqueness, multi-org ?orgId= filtering, and private EQ R2 guard", async () => {
    const storage = new InMemoryStorage();
    const fx = await seedIdentityFixture(storage);

    // Add a multi-org race listing org_other first and org_kvaloysletta second (orgs[1])
    const multiOrgPublicRace = makeFixtureRace({
      id: "multi-org-public",
      name: "Multi Org Public Race",
      public: true,
      orgs: [fx.orgOther, fx.orgKvaloysletta],
    });
    await storage.saveRace(multiOrgPublicRace);
    await storage.saveRaceAthletes(multiOrgPublicRace.id, [
      {
        id: "700700",
        bib: 55,
        gn: "Maren",
        fn: "MultiOrg",
        gender: "f",
        club: "Kvaløysletta Skilag",
        tags: [],
        cat: "K Senior",
      },
    ]);
    await backfillAllRacesToRegistry(storage);

    const marenLink = await storage.getAthleteRaceLink(
      multiOrgPublicRace.id,
      "700700",
    );
    assert.ok(marenLink);

    // Link Birk to an unmanaged private race (fx.otherOrgRace) as well
    const now = Temporal.Now.instant().toString();
    await storage.saveAthleteRaceLink({
      raceId: fx.otherOrgRace.id,
      localAthleteId: "ext-birk-other",
      athleteUlid: fx.birkUlid,
      source: "auto",
      matchConfidence: "manual",
      gn: "Birk",
      fn: "Helgeland",
      createdAt: now,
      updatedAt: now,
    });

    const api = createNanotimeApi(storage, new LiveEventBus(), AUTH_CFG);
    const adminCookie = await sessionCookie({
      sub: "admin-sub",
      email: "admin@nanotime.app",
      name: "Admin",
    });
    const opKvalCookie = await sessionCookie({
      sub: "op-kval-sub",
      email: "op-kvaloysletta@club.no",
      name: "Kvaløysletta Op",
    });

    // 1. Operator creates an approved Google binding for a DIFFERENT externalId on Birk;
    // submittedByUserId === op-kval-sub, so GET /athlete-claims includes this binding,
    // and MUST NOT expose fx.otherOrgRace (private race in unmanaged org_other).
    const addOtherGoogle = await api.request(
      `https://nanotime.app/global-athletes/${fx.birkUlid}/bindings`,
      {
        method: "POST",
        headers: {
          cookie: opKvalCookie,
          origin: "https://nanotime.app",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          provider: "google",
          externalId: "Runner.Mixed@Example.COM",
          status: "approved",
        }),
      },
    );
    assert.equal(addOtherGoogle.status, 201);

    const opClaimsRes = await api.request("https://nanotime.app/athlete-claims", {
      headers: { cookie: opKvalCookie },
    });
    assert.equal(opClaimsRes.status, 200);
    const opClaimsJson = (await opClaimsRes.json()) as {
      claims: Array<{ races: Array<{ raceId: string }> }>;
    };
    assert.equal(opClaimsJson.claims.length, 1);
    const visibleRaceIds = opClaimsJson.claims[0].races.map((r) => r.raceId);
    assert.equal(visibleRaceIds.includes(fx.otherOrgRace.id), false);
    assert.equal(visibleRaceIds.includes(fx.eqPublicRace.id), true);

    // 2. Case-insensitive Google email uniqueness across ULIDs returns 409
    const dupMixedCaseDirect = await api.request(
      `https://nanotime.app/global-athletes/${fx.kariUlid}/bindings`,
      {
        method: "POST",
        headers: {
          cookie: adminCookie,
          origin: "https://nanotime.app",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          provider: "google",
          externalId: "runner.mixed@example.com",
          status: "approved",
        }),
      },
    );
    assert.equal(dupMixedCaseDirect.status, 409);

    const addPendingMixed = await api.request(
      `https://nanotime.app/global-athletes/${fx.kariUlid}/bindings`,
      {
        method: "POST",
        headers: {
          cookie: adminCookie,
          origin: "https://nanotime.app",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          provider: "google",
          externalId: "runner.mixed@example.com",
          status: "pending",
        }),
      },
    );
    assert.equal(addPendingMixed.status, 201);
    const pendingMixedId = (await addPendingMixed.json()).binding.id as string;
    const approvePendingMixed = await api.request(
      `https://nanotime.app/athlete-bindings/${pendingMixedId}/approve`,
      {
        method: "POST",
        headers: { cookie: adminCookie, origin: "https://nanotime.app" },
      },
    );
    assert.equal(approvePendingMixed.status, 409);

    // 3. Multi-org ?orgId= filter finds athlete whose race lists orgId at race.orgs[1]
    const filterSecondOrgRes = await api.request(
      `https://nanotime.app/global-athletes?orgId=${fx.orgKvaloysletta.id}`,
      { headers: { cookie: adminCookie } },
    );
    assert.equal(filterSecondOrgRes.status, 200);
    const filterJson = (await filterSecondOrgRes.json()) as {
      athletes: Array<{ athlete: { ulid: string } }>;
    };
    assert.equal(
      filterJson.athletes.some((a) => a.athlete.ulid === marenLink.athleteUlid),
      true,
    );

    // 4. Private race R2 publish guard in import_eq (--env=production must never publish R2 objects for public: false)
    const sqlite = new SqliteStorage(":memory:");
    const eqR2 = new MockR2Bucket();
    let d1Sql = "";
    try {
      const existingPrivateEq = makeFixtureRace({
        id: "private-eq-import-race",
        eqEventId: 85443,
        name: "Private EQ Import Race",
        public: false,
      });
      await sqlite.saveRace(existingPrivateEq);

      const res = await runImportEqCli(
        {
          eqEventId: 85443,
          raceId: existingPrivateEq.id,
          forceNew: false,
          env: "production",
          onlyWithBib: false,
          pollEmit: false,
          emitSerials: [],
          matchStartGate: false,
          importFlags: false,
          d1: "nanotime-db",
          bucket: "nanotime-r2",
          jurisdiction: "eu",
          sqlitePath: ":memory:",
          json: true,
          help: false,
        },
        {
          storage: sqlite,
          eqClient: {
            async getEvent() {
              return {
                UID: 85443,
                Navn: "Private EQ Import Race",
                Dato: "2026-12-21",
                StartTid: "2026-12-21 10:00:00",
                StoppTid: "2026-12-21 16:00:00",
                TidsSone: "Europe/Oslo",
                Arrangor: "Kvaløysletta Skilag",
                Sted: "Storelva",
              };
            },
            async getContestants() {
              return {
                "1": {
                  Startnummer: 10,
                  Utover: {
                    UID: 688005,
                    Fornavn: "Birk",
                    Etternavn: "Helgeland",
                    Kjonn: "M",
                    Klubbnavn: "Kvaløysletta Skilag",
                  },
                  Klasse: { Navn: "M 18" },
                  Chip1: "4348504",
                },
              };
            },
          },
          remoteR2Bucket: eqR2,
          execRemoteD1(_db, sql) {
            d1Sql = sql;
          },
          log() {},
        },
      );
      assert.equal(res.exitCode, 0);
      assert.equal(res.summary?.r2ObjectsWritten, 0);
      assert.equal(eqR2.store.size, 0);
      assert.equal(res.summary?.syncedToD1, true);
      assert.equal(d1Sql.includes("global_athletes"), true);
      assert.equal(d1Sql.includes("athlete_race_links"), true);
    } finally {
      await sqlite.close();
    }
  });
});
