import "../helpers/temporal_polyfill.ts";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { createNanotimeApi } from "../api/api.ts";
import {
  assertSameOriginWebSocketUpgrade,
  type AuthConfig,
  signPayload,
} from "../api/auth.ts";
import { createRaceSyncHandler } from "../api/race_sync_handler.ts";
import type { EmitTransport } from "../ingest/emit/poller.ts";
import type { EmitIncidentApiV1 } from "../ingest/emit/types.ts";
import { D1Storage } from "../storage/d1.ts";
import { InMemoryStorage } from "../storage/memory.ts";
import type { R2BucketLike, R2HttpMetadata } from "../storage/r2_snapshots.ts";
import { createMockD1Database } from "../storage/testing/mock_d1.ts";
import { LiveEventBus } from "../timing/live_bus.ts";
import type { EmitStation, Org, Race, Starter } from "../types.ts";
import worker from "../worker_app.ts";
import {
  HEADER_RACE_ID,
  HEADER_RACE_PUBLIC,
  HEADER_RACE_STATUS,
  HEADER_ROLE,
  NanotimeRaceController,
  RACE_DO_STATE_KEY,
  RACE_WS_PRIVATE_CLOSE_CODE,
  type RaceDoContextLike,
  type RaceDoNotification,
  type RaceLiveNotifier,
  type RaceWebSocketLike,
} from "./nanotime_race.ts";

class MockWebSocket implements RaceWebSocketLike {
  sent: string[] = [];
  closed: Array<{ code?: number; reason?: string }> = [];
  attachment: unknown = null;
  throwOnSend = false;

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (this.throwOnSend) {
      throw new Error("Socket broken");
    }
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
    const val = this.data.get(key);
    return val === undefined ? undefined : (structuredClone(val) as T);
  }

  async put<T = unknown>(key: string, value: T): Promise<void> {
    this.data.set(key, structuredClone(value));
  }
}

function createMockDoHarness(existingSockets?: Map<MockWebSocket, string[]>) {
  const storage = new MockDoStorage();
  const sockets = existingSockets ?? new Map<MockWebSocket, string[]>();
  const autoResponses: unknown[] = [];

  const ctx: RaceDoContextLike<MockWebSocket> = {
    storage,
    async blockConcurrencyWhile<T>(cb: () => Promise<T>): Promise<T> {
      return await cb();
    },
    acceptWebSocket(ws: MockWebSocket, tags: string[] = []): void {
      sockets.set(ws, [...tags]);
    },
    getWebSockets(tag?: string): MockWebSocket[] {
      const out: MockWebSocket[] = [];
      for (const [ws, tags] of sockets.entries()) {
        if (!tag || tags.includes(tag)) {
          out.push(ws);
        }
      }
      return out;
    },
    setWebSocketAutoResponse(pair: unknown): void {
      autoResponses.push(pair);
    },
  };

  const makeController = () =>
    new NanotimeRaceController<MockWebSocket>(ctx, {
      autoResponsePair: { request: "ping", response: "pong" },
      createWebSocketPair: () => ({
        client: new MockWebSocket(),
        server: new MockWebSocket(),
      }),
      createUpgradeResponse: () => new Response("upgraded", { status: 200 }),
    });

  return {
    storage,
    sockets,
    autoResponses,
    ctx,
    makeController,
  };
}

class MockR2 implements R2BucketLike {
  map = new Map<string, Uint8Array>();

  async put(
    key: string,
    value: string | ArrayBuffer | ArrayBufferView | ReadableStream,
    _opts?: { httpMetadata?: R2HttpMetadata },
  ) {
    const bytes = typeof value === "string"
      ? new TextEncoder().encode(value)
      : ArrayBuffer.isView(value)
      ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice()
      : value instanceof ArrayBuffer
      ? new Uint8Array(value)
      : new Uint8Array(await new Response(value).arrayBuffer());
    this.map.set(key, bytes);
  }

  async get(key: string) {
    const bytes = this.map.get(key);
    if (!bytes) return null;
    return {
      body: null,
      httpEtag: '"test"',
      text: async () => new TextDecoder().decode(bytes),
      arrayBuffer: async () => bytes.slice().buffer,
    };
  }

  async delete(keys: string | string[]) {
    for (const k of Array.isArray(keys) ? keys : [keys]) {
      this.map.delete(k);
    }
  }
}

const AUTH_CONFIG: AuthConfig = {
  googleClientId: "cid",
  googleClientSecret: "csec",
  authSecret: "do-test-secret",
  adminEmails: "admin@nanotime.app",
  pollSecret: "poll-secret",
};

const makeCookie = async (email: string, name = "Operator"): Promise<string> => {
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

const makeRace = (overrides: Partial<Race> = {}): Race => {
  const tz = "Europe/Oslo";
  const today = Temporal.Now.plainDateISO(tz).toString();
  return {
    id: "race_do_1",
    name: "DO Test Race",
    public: true,
    where: { venue: { name: "Test Arena" } },
    orgs: [{ id: "org_1", name: "Test Club", country: "NO" }],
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
        name: "1 km",
        timers: [{ id: "pass-1", name: "Mål", role: "pass", ids: ["876200541"] }],
      },
    ],
    categories: [{ id: "cat-1", name: "M" }],
    ...overrides,
  };
};

describe("NanotimeRace Durable Object controller & Worker WebSocket integration", () => {
  it("persists state in ctx.storage across eviction/hibernation, configures edge ping auto-response, and isolates socket send errors", async () => {
    const h = createMockDoHarness();
    const do1 = h.makeController();

    assert.deepEqual(h.autoResponses, [{ request: "ping", response: "pong" }]);

    // Reject non-WS request
    const nonWs = await do1.fetch(new Request("https://nanotime.app/api/race/r1/ws"));
    assert.equal(nonWs.status, 426);

    // Connect 2 public sockets and 1 operator socket
    const connect = (role: "public" | "operator", extra: Record<string, string> = {}) =>
      do1.fetch(
        new Request("https://nanotime.app/api/race/r1/ws", {
          headers: {
            upgrade: "websocket",
            [HEADER_RACE_ID]: "r1",
            [HEADER_ROLE]: role,
            [HEADER_RACE_STATUS]: "live",
            [HEADER_RACE_PUBLIC]: "true",
            ...extra,
          },
        }),
      );

    assert.equal((await connect("public")).status, 200);
    assert.equal((await connect("public")).status, 200);
    assert.equal((await connect("operator")).status, 200);

    const pubSockets = h.ctx.getWebSockets("public");
    const opSockets = h.ctx.getWebSockets("operator");
    assert.equal(pubSockets.length, 2);
    assert.equal(opSockets.length, 1);

    // Verify hello frames
    assert.deepEqual(JSON.parse(pubSockets[0].sent[0]), {
      type: "hello",
      raceId: "r1",
      status: "live",
      public: true,
      latestSeq: 0,
    });
    assert.deepEqual(pubSockets[0].attachment, { role: "public", raceId: "r1" });
    assert.deepEqual(opSockets[0].attachment, { role: "operator", raceId: "r1" });

    // Edge ping fallback in webSocketMessage
    await do1.webSocketMessage(pubSockets[0], "ping");
    assert.equal(pubSockets[0].sent[1], "pong");

    // Break first public socket to verify per-socket error isolation
    pubSockets[0].throwOnSend = true;

    await do1.notify({
      type: "chunks",
      raceId: "r1",
      audience: "public",
      chunks: [{ seq: 3, name: "000003-abcdef123456.nte0", lines: 4 }],
      latestSeq: 3,
      status: "live",
    });

    // Broken socket was closed; healthy public & operator sockets received frame
    assert.equal(pubSockets[0].closed[0]?.code, 1011);
    assert.equal(pubSockets[1].sent.length, 2);
    assert.equal(opSockets[0].sent.length, 2);
    assert.equal(JSON.parse(pubSockets[1].sent[1]).latestSeq, 3);

    // Operator-only notification (e.g. ideal Run 1) MUST NOT reach public sockets
    await do1.notify({
      type: "chunks",
      raceId: "r1",
      audience: "operator",
      chunks: [{ seq: 4, name: "000004-999999999999.nte0", lines: 2 }],
      latestSeq: 4,
    });
    assert.equal(pubSockets[1].sent.length, 2);
    assert.equal(opSockets[0].sent.length, 3);
    assert.equal(JSON.parse(opSockets[0].sent[2]).audience, "operator");

    // Simulate DO eviction & cold wake-up using the exact same storage + hibernated sockets
    const do2 = h.makeController();
    const restoredState = await do2.getState();
    assert.deepEqual(restoredState, {
      raceId: "r1",
      status: "live",
      public: true,
      publicLatestSeq: 3,
      operatorLatestSeq: 4,
    });
    assert.deepEqual(h.storage.data.get(RACE_DO_STATE_KEY), restoredState);

    // New public socket connecting after wake receives persisted publicLatestSeq=3
    await do2.fetch(
      new Request("https://nanotime.app/api/race/r1/ws", {
        headers: {
          upgrade: "websocket",
          [HEADER_RACE_ID]: "r1",
          [HEADER_ROLE]: "public",
          [HEADER_RACE_STATUS]: "live",
          [HEADER_RACE_PUBLIC]: "true",
        },
      }),
    );
    const pubSocketsAfterWake = h.ctx.getWebSockets("public");
    const newestPub = pubSocketsAfterWake[pubSocketsAfterWake.length - 1];
    assert.equal(JSON.parse(newestPub.sent[0]).latestSeq, 3);

    // Flipping public -> false closes all public sockets with 4003 and notifies operator only
    await do2.notify({
      type: "meta",
      raceId: "r1",
      audience: "operator",
      status: "live",
      public: false,
      reason: "setup",
    });
    assert.equal(pubSockets[1].closed.at(-1)?.code, RACE_WS_PRIVATE_CLOSE_CODE);
    assert.equal(newestPub.closed.at(-1)?.code, RACE_WS_PRIVATE_CLOSE_CODE);
    assert.equal(opSockets[0].closed.length, 0);
    assert.deepEqual(JSON.parse(opSockets[0].sent[3]), {
      type: "meta",
      raceId: "r1",
      audience: "operator",
      status: "live",
      public: false,
      reason: "setup",
    });
  });

  it("enforces CSWSH Origin/Sec-Fetch-Site checks, 404 privacy on private races, header sanitization, and 501 fallback", async () => {
    // CSWSH checks
    assert.throws(
      () =>
        assertSameOriginWebSocketUpgrade(
          new Request("https://nanotime.app/api/race/r1/ws", {
            headers: { origin: "https://evil.example" },
          }),
        ),
      /Invalid Origin/,
    );
    assert.throws(
      () =>
        assertSameOriginWebSocketUpgrade(
          new Request("https://nanotime.app/api/race/r1/ws", {
            headers: {
              origin: "https://nanotime.app",
              "sec-fetch-site": "cross-site",
            },
          }),
        ),
      /Cross-site WebSocket upgrade blocked/,
    );
    assert.throws(
      () =>
        assertSameOriginWebSocketUpgrade(
          new Request("https://nanotime.app/api/race/r1/ws"),
        ),
      /Missing Origin header/,
    );
    assert.doesNotThrow(() =>
      assertSameOriginWebSocketUpgrade(
        new Request("https://nanotime.app/api/race/r1/ws", {
          headers: {
            origin: "https://nanotime.app",
            "sec-fetch-site": "same-origin",
          },
        }),
      )
    );

    // 501 fallback in createNanotimeApi (Node server/main.ts) and worker_app without RACE_DO
    const memStorage = new InMemoryStorage();
    const api = createNanotimeApi(memStorage, new LiveEventBus(), AUTH_CONFIG);
    const res501Api = await api.fetch(
      new Request("https://nanotime.app/race/r1/ws"),
    );
    assert.equal(res501Api.status, 501);
    assert.deepEqual(await res501Api.json(), {
      error: "WebSocket live stream unavailable",
    });

    const migrationsDir = new URL("../migrations/", import.meta.url);
    const schema = readdirSync(migrationsDir)
      .filter((f) => f.endsWith(".sql"))
      .sort()
      .map((f) => readFileSync(new URL(f, migrationsDir), "utf8"))
      .join("\n");
    const mockD1 = createMockD1Database(schema);
    try {
      const storage = new D1Storage(mockD1.db);
      const org: Org = {
        id: "org_1",
        name: "Test Club",
        country: "NO",
        adm1: "",
        adm2: "",
        venues: [],
        operators: ["op@club.no"],
      };
      await storage.saveOrg(org);
      await storage.saveRace(makeRace({ id: "pub_race", public: true }));
      await storage.saveRace(makeRace({ id: "priv_race", public: false }));

      const res501Worker = await worker.fetch(
        new Request("https://nanotime.app/api/race/pub_race/ws"),
        { DB: mockD1.db },
        {} as ExecutionContext,
      );
      assert.equal(res501Worker.status, 501);

      const forwardedRequests: Request[] = [];
      const fakeDo = {
        getByName(_name: string) {
          return {
            async fetch(req: Request): Promise<Response> {
              forwardedRequests.push(req);
              return new Response("ok", { status: 200 });
            },
            async notify(_ev: RaceDoNotification): Promise<void> {},
          };
        },
      };
      const env = {
        DB: mockD1.db,
        RACE_DO: fakeDo,
        NANOTIME_AUTH_SECRET: AUTH_CONFIG.authSecret,
        NANOTIME_ADMIN_EMAILS: AUTH_CONFIG.adminEmails,
      };
      const ctx = {} as ExecutionContext;

      // 400 on invalid raceId
      assert.equal(
        (await worker.fetch(
          new Request("https://nanotime.app/api/race/bad$id/ws", {
            headers: {
              origin: "https://nanotime.app",
              upgrade: "websocket",
            },
          }),
          env,
          ctx,
        )).status,
        400,
      );

      // 403 on CSWSH mismatch
      assert.equal(
        (await worker.fetch(
          new Request("https://nanotime.app/api/race/pub_race/ws", {
            headers: {
              origin: "https://attacker.example",
              upgrade: "websocket",
            },
          }),
          env,
          ctx,
        )).status,
        403,
      );

      // 426 when Upgrade header is absent
      assert.equal(
        (await worker.fetch(
          new Request("https://nanotime.app/api/race/pub_race/ws", {
            headers: { origin: "https://nanotime.app" },
          }),
          env,
          ctx,
        )).status,
        426,
      );

      // 404 on missing race OR unauthenticated private race (never 403)
      assert.equal(
        (await worker.fetch(
          new Request("https://nanotime.app/api/race/missing_race/ws", {
            headers: {
              origin: "https://nanotime.app",
              upgrade: "websocket",
            },
          }),
          env,
          ctx,
        )).status,
        404,
      );
      assert.equal(
        (await worker.fetch(
          new Request("https://nanotime.app/api/race/priv_race/ws", {
            headers: {
              origin: "https://nanotime.app",
              upgrade: "websocket",
            },
          }),
          env,
          ctx,
        )).status,
        404,
      );

      // Attacker spoofing X-Nanotime-Role: operator on public race gets stripped & overwritten to "public"
      const pubUpgrade = await worker.fetch(
        new Request("https://nanotime.app/api/race/pub_race/ws", {
          headers: {
            origin: "https://nanotime.app",
            upgrade: "websocket",
            "x-nanotime-role": "operator",
            "x-nanotime-custom": "spoof",
          },
        }),
        env,
        ctx,
      );
      assert.equal(pubUpgrade.status, 200);
      assert.equal(forwardedRequests[0].headers.get(HEADER_ROLE), "public");
      assert.equal(forwardedRequests[0].headers.get("x-nanotime-custom"), null);

      // Authenticated operator can upgrade on private race and gets role="operator"
      const opCookie = await makeCookie("op@club.no");
      const privUpgrade = await worker.fetch(
        new Request("https://nanotime.app/api/race/priv_race/ws", {
          headers: {
            origin: "https://nanotime.app",
            upgrade: "websocket",
            cookie: opCookie,
          },
        }),
        env,
        ctx,
      );
      assert.equal(privUpgrade.status, 200);
      assert.equal(forwardedRequests[1].headers.get(HEADER_ROLE), "operator");
      assert.equal(
        forwardedRequests[1].headers.get(HEADER_RACE_PUBLIC),
        "false",
      );
    } finally {
      mockD1.close();
    }
  });

  it("fans out notifications across emit-batches, sync, signal, setup, and startlist mutations while preserving ideal Run 1 privacy and non-fatal error isolation", async () => {
    const migrationsDir = new URL("../migrations/", import.meta.url);
    const schema = readdirSync(migrationsDir)
      .filter((f) => f.endsWith(".sql"))
      .sort()
      .map((f) => readFileSync(new URL(f, migrationsDir), "utf8"))
      .join("\n");
    const mockD1 = createMockD1Database(schema);
    const r2 = new MockR2();
    const events: RaceDoNotification[] = [];
    let shouldFailNotify = false;

    const fakeDo = {
      getByName(_name: string) {
        return {
          async fetch(): Promise<Response> {
            return new Response("ok", { status: 200 });
          },
          async notify(event: RaceDoNotification): Promise<void> {
            if (shouldFailNotify) throw new Error("Simulated DO failure");
            events.push(event);
          },
        };
      },
    };

    try {
      const storage = new D1Storage(mockD1.db);
      const tz = "Europe/Oslo";
      const today = Temporal.Now.plainDateISO(tz).toString();
      const org: Org = {
        id: "org_1",
        name: "Test Club",
        country: "NO",
        adm1: "",
        adm2: "",
        venues: [],
        operators: ["op@club.no"],
      };
      await storage.saveOrg(org);

      const idealRace = makeRace({
        id: "ideal_fanout",
        competition: "ideal",
        startType: "mass",
        runs: [
          { run: 1, start: "10:00:00", end: "10:20:00", durationMinutes: 20 },
          { run: 2, start: "10:30:00", end: "10:50:00", durationMinutes: 20 },
        ],
      });
      await storage.saveRace(idealRace);
      const ath: Starter = {
        id: "ath_1",
        bib: 10,
        gn: "Ada",
        fn: "Skier",
        gender: "f",
        cat: "K",
        tags: ["10"],
        startplanned: "10:00:00",
      };
      await storage.saveRaceAthletes(idealRace.id, [ath]);

      const env = {
        DB: mockD1.db,
        R2: r2,
        RACE_DO: fakeDo,
        NANOTIME_POLL_SECRET: AUTH_CONFIG.pollSecret,
        NANOTIME_AUTH_SECRET: AUTH_CONFIG.authSecret,
        NANOTIME_ADMIN_EMAILS: AUTH_CONFIG.adminEmails,
      };
      const ctx = {} as ExecutionContext;
      const opCookie = await makeCookie("op@club.no");

      // 1. Emit ingest: Unpaired Run 1 -> audience MUST be "operator" only
      const r1Res = await worker.fetch(
        new Request(`https://nanotime.app/api/race/${idealRace.id}/emit-batches`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${AUTH_CONFIG.pollSecret}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            incidents: [{
              Id: 1,
              UnitId: 876200541,
              IncidentNumber: 1,
              PostCode: 248,
              MessageType: "TagPassMessage",
              ServerTimeStamp: `${today}T10:05:00`,
              OriginalMessage:
                `!1\tY876200541\tBM\tE10:05:00.000\tT00:05:00.000\tN10\tC248\tO0\tM1\tz${today} 10:05:00\t`,
            }],
          }),
        }),
        env,
        ctx,
      );
      assert.equal(r1Res.status, 200);
      assert.equal(events.length, 1);
      assert.equal(events[0].type, "chunks");
      assert.equal(events[0].audience, "operator");

      // 2. Emit ingest: Run 2 pairing -> notifies "public" AND "operator"
      events.length = 0;
      const r2Res = await worker.fetch(
        new Request(`https://nanotime.app/api/race/${idealRace.id}/emit-batches`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${AUTH_CONFIG.pollSecret}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            incidents: [{
              Id: 2,
              UnitId: 876200541,
              IncidentNumber: 2,
              PostCode: 248,
              MessageType: "TagPassMessage",
              ServerTimeStamp: `${today}T10:35:00`,
              OriginalMessage:
                `!2\tY876200541\tBM\tE10:35:00.500\tT00:35:00.500\tN10\tC248\tO0\tM2\tz${today} 10:35:00\t`,
            }],
          }),
        }),
        env,
        ctx,
      );
      assert.equal(r2Res.status, 200);
      assert.ok(events.some((e) => e.type === "chunks" && e.audience === "public"));

      // 3. Notify failure is non-fatal to emit ingest
      shouldFailNotify = true;
      const rFailNotify = await worker.fetch(
        new Request("https://nanotime.app/api/admin/emit", {
          method: "POST",
          headers: {
            authorization: `Bearer ${AUTH_CONFIG.pollSecret}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            raceId: idealRace.id,
            incidents: [{
              Id: 3,
              UnitId: 876200541,
              IncidentNumber: 3,
              PostCode: 248,
              MessageType: "TagPassMessage",
              ServerTimeStamp: `${today}T10:06:00`,
              OriginalMessage:
                `!3\tY876200541\tBM\tE10:06:00.000\tT00:06:00.000\tN99\tC248\tO0\tM3\tz${today} 10:06:00\t`,
            }],
          }),
        }),
        env,
        ctx,
      );
      assert.equal(rFailNotify.status, 200);
      shouldFailNotify = false;

      // 4. POST /api/race/:id/signal (unpaired athlete Run 1 pass -> operator only)
      events.length = 0;
      const ath2: Starter = {
        id: "ath_2",
        bib: 11,
        gn: "Bjarne",
        fn: "Skier",
        gender: "m",
        cat: "M",
        tags: ["11"],
        startplanned: "10:00:00",
      };
      await storage.saveRaceAthletes(idealRace.id, [ath2]);
      const sigRes = await worker.fetch(
        new Request(`https://nanotime.app/api/race/${idealRace.id}/signal`, {
          method: "POST",
          headers: {
            cookie: opCookie,
            origin: "https://nanotime.app",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            op: "pass",
            athleteId: "ath_2",
            station: "finish",
            ns: Temporal.ZonedDateTime.from(
              `${today}T10:08:00.000+01:00[${tz}]`,
            ).epochNanoseconds.toString(),
          }),
        }),
        env,
        ctx,
      );
      assert.equal(sigRes.status, 201);
      assert.ok(events.length >= 1);
      assert.ok(events.every((e) => e.audience === "operator"));

      // 5. POST/PATCH/DELETE /api/race/:id/athletes
      events.length = 0;
      const addAth = await worker.fetch(
        new Request(`https://nanotime.app/api/race/${idealRace.id}/athletes`, {
          method: "POST",
          headers: {
            cookie: opCookie,
            origin: "https://nanotime.app",
            "content-type": "application/json",
          },
          body: JSON.stringify({ gn: "Cecilie", fn: "Ny", bib: 12, cat: "K" }),
        }),
        env,
        ctx,
      );
      assert.equal(addAth.status, 201);
      const addedJson = (await addAth.json()) as { athletes: Array<{ id: string }> };
      const addedId = addedJson.athletes[0].id;
      assert.ok(
        events.some((e) => e.type === "meta" && e.reason === "startlist" && e.audience === "public"),
      );

      events.length = 0;
      const patchAth = await worker.fetch(
        new Request(
          `https://nanotime.app/api/race/${idealRace.id}/athletes/${addedId}`,
          {
            method: "PATCH",
            headers: {
              cookie: opCookie,
              origin: "https://nanotime.app",
              "content-type": "application/json",
            },
            body: JSON.stringify({ fn: "Oppdatert", tag1: "12" }),
          },
        ),
        env,
        ctx,
      );
      assert.equal(patchAth.status, 200);
      assert.ok(
        events.some((e) => e.type === "meta" && e.reason === "startlist"),
      );

      events.length = 0;
      const delAth = await worker.fetch(
        new Request(
          `https://nanotime.app/api/race/${idealRace.id}/athletes/${addedId}`,
          {
            method: "DELETE",
            headers: {
              cookie: opCookie,
              origin: "https://nanotime.app",
            },
          },
        ),
        env,
        ctx,
      );
      assert.equal(delAth.status, 200);
      assert.ok(
        events.some((e) => e.type === "meta" && e.reason === "startlist"),
      );

      // 6. PATCH /api/race/:id flipping public true -> false
      events.length = 0;
      const setupPatch = await worker.fetch(
        new Request(`https://nanotime.app/api/race/${idealRace.id}`, {
          method: "PATCH",
          headers: {
            cookie: opCookie,
            origin: "https://nanotime.app",
            "content-type": "application/json",
          },
          body: JSON.stringify({ public: false }),
        }),
        env,
        ctx,
      );
      assert.equal(setupPatch.status, 200);
      assert.deepEqual(events, [{
        type: "meta",
        raceId: idealRace.id,
        audience: "operator",
        status: "live",
        public: false,
        reason: "setup",
      }]);

      // 7. createRaceSyncHandler notifier hook
      const syncEvents: RaceDoNotification[] = [];
      const syncNotifier: RaceLiveNotifier = {
        async notify(ev) {
          syncEvents.push(ev);
        },
      };
      const syncRace = makeRace({ id: "sync_race_1", public: true });
      await storage.saveRace(syncRace);
      await storage.saveRaceAthletes(syncRace.id, [{
        id: "sync_ath_1",
        bib: 1,
        gn: "Sync",
        fn: "Skier",
        gender: "m",
        cat: "M",
        tags: ["55"],
        startplanned: "10:00:00",
      }]);
      const mockTransport: EmitTransport = {
        async fetchPage(url: string) {
          return {
            Incidents: [{
              MessageType: "TagPassMessage",
              OriginalMessage:
                `!41\tY876200541\tBM\tE10:11:00.000\tT00:11:00.000\tN55\tC248\tO0\tM41\tz${today} 10:11:00\t`,
              Id: 41,
              UnitId: 876200541,
              IncidentTimeStamp: "10:11:00.000",
              TransponderNumber: 55,
              PostCode: 248,
              IncidentNumber: 41,
              ServerTimeStamp: `${today}T10:11:00`,
            }],
            NextRequest: url,
            NextSet: "",
          } as unknown as EmitIncidentApiV1;
        },
      };
      const syncHandler = createRaceSyncHandler(
        storage,
        AUTH_CONFIG,
        r2,
        mockTransport,
        (_id, work) => work(),
        syncNotifier,
      );
      const syncApi = createNanotimeApi(
        storage,
        new LiveEventBus(),
        AUTH_CONFIG,
        r2,
      );
      syncApi.post("/race/:id/sync-test", syncHandler);
      const syncRes = await syncApi.fetch(
        new Request(`https://nanotime.app/race/${syncRace.id}/sync-test`, {
          method: "POST",
          headers: { authorization: `Bearer ${AUTH_CONFIG.pollSecret}` },
        }),
      );
      assert.equal(syncRes.status, 200);
      assert.equal(syncEvents.length, 1);
      assert.equal(syncEvents[0].type, "chunks");
      assert.equal(syncEvents[0].audience, "public");
    } finally {
      mockD1.close();
    }
  });

  it("preserves publicLatestSeq on cold DO when an ideal public race receives operator-only Run 1 before Run 2 pairs prior to any WS connect", async () => {
    const h = createMockDoHarness();
    const ctrl = h.makeController();

    // 1. Cold DO (stored === null): Run 1 unpaired chunk arrives with audience="operator"
    await ctrl.notify({
      type: "chunks",
      raceId: "ideal_cold_1",
      audience: "operator",
      chunks: [{ seq: 1, name: "000001-oprun1111111.nte0", lines: 1 }],
      latestSeq: 1,
      status: "live",
    });

    // 2. Run 2 pairs before any WS connects: public chunk arrives with audience="public"
    await ctrl.notify({
      type: "chunks",
      raceId: "ideal_cold_1",
      audience: "public",
      chunks: [{ seq: 1, name: "000001-pubpair22222.nte0", lines: 2 }],
      latestSeq: 1,
      status: "live",
    });

    const state = await ctrl.getState();
    assert.equal(state?.public, true);
    assert.equal(state?.publicLatestSeq, 1);

    // 3. First public spectator connects (e.g. unseeded local dev with HEADER_PUBLIC_LATEST_SEQ=0)
    await ctrl.fetch(
      new Request("https://nanotime.app/api/race/ideal_cold_1/ws", {
        headers: {
          upgrade: "websocket",
          [HEADER_RACE_ID]: "ideal_cold_1",
          [HEADER_ROLE]: "public",
          [HEADER_RACE_STATUS]: "live",
          [HEADER_RACE_PUBLIC]: "true",
        },
      }),
    );
    const pubSockets = h.ctx.getWebSockets("public");
    assert.equal(pubSockets.length, 1);
    assert.equal(JSON.parse(pubSockets[0].sent[0]).latestSeq, 1);
  });

  it("persists before caching on storage failure, preserves meta public:false against chunks public:true, and notifies public chunks on ideal tag edit without r2", async () => {
    // 1. Persist-first, cache-second
    const h = createMockDoHarness();
    const ctrl = h.makeController();
    await ctrl.notify({
      type: "meta",
      raceId: "persist_1",
      audience: "public",
      status: "live",
      public: true,
      reason: "setup",
    });

    const origPut = h.storage.put.bind(h.storage);
    h.storage.put = async () => {
      throw new Error("Storage write failed");
    };
    await assert.rejects(
      () =>
        ctrl.notify({
          type: "meta",
          raceId: "persist_1",
          audience: "operator",
          status: "completed",
          public: false,
          reason: "setup",
        }),
      /Storage write failed/,
    );
    const afterFailedPut = await ctrl.getState();
    assert.equal(afterFailedPut?.status, "live");
    assert.equal(afterFailedPut?.public, true);

    // 2. Meta public:false is not overwritten to true by chunks with public:true
    h.storage.put = origPut;
    await ctrl.notify({
      type: "meta",
      raceId: "persist_1",
      audience: "operator",
      status: "live",
      public: false,
      reason: "setup",
    });
    await ctrl.notify({
      type: "chunks",
      raceId: "persist_1",
      audience: "operator",
      chunks: [{ seq: 2, name: "000002-123456abcdef.nte0", lines: 1 }],
      latestSeq: 2,
      public: true,
    });
    assert.equal((await ctrl.getState())?.public, false);

    // 3. Ideal tag edit without R2 emits public chunks notification when paired athlete tags change
    const mem = new InMemoryStorage();
    const tz = "Europe/Oslo";
    const today = Temporal.Now.plainDateISO(tz).toString();
    const org: Org = {
      id: "org_tag",
      name: "Tag Club",
      country: "NO",
      adm1: "",
      adm2: "",
      venues: [],
      operators: ["op@tag.no"],
    };
    await mem.saveOrg(org);
    const idealRace = makeRace({
      id: "ideal_tag_nor2",
      orgs: [{ id: org.id, name: org.name, country: org.country }],
      competition: "ideal",
      startType: "mass",
      runs: [
        { run: 1, start: "10:00:00", end: "10:20:00", durationMinutes: 20 },
        { run: 2, start: "10:30:00", end: "10:50:00", durationMinutes: 20 },
      ],
    });
    await mem.saveRace(idealRace);
    await mem.saveRaceAthletes(idealRace.id, [{
      id: "ath_tag_1",
      bib: 7,
      gn: "Tag",
      fn: "Tester",
      gender: "m",
      cat: "M",
      tags: ["77"],
      tag1: "77",
      startplanned: "10:00:00",
    }]);
    const { ingestRaceTimingBatch } = await import("../ingest/emit/sync_race.ts");
    await ingestRaceTimingBatch(mem, idealRace, [
      {
        Id: 101,
        UnitId: 876200541,
        IncidentNumber: 1,
        PostCode: 248,
        MessageType: "TagPassMessage",
        ServerTimeStamp: `${today}T10:05:00`,
        OriginalMessage:
          `!101\tY876200541\tBM\tE10:05:00.000\tT00:05:00.000\tN77\tC248\tO0\tM1\tz${today} 10:05:00\t`,
      },
      {
        Id: 102,
        UnitId: 876200541,
        IncidentNumber: 2,
        PostCode: 248,
        MessageType: "TagPassMessage",
        ServerTimeStamp: `${today}T10:35:00`,
        OriginalMessage:
          `!102\tY876200541\tBM\tE10:35:00.200\tT00:35:00.200\tN77\tC248\tO0\tM2\tz${today} 10:35:00\t`,
      },
    ]);

    const tagEvents: RaceDoNotification[] = [];
    const tagNotifier: RaceLiveNotifier = {
      async notify(ev) {
        tagEvents.push(ev);
      },
    };
    const tagApi = createNanotimeApi(
      mem,
      new LiveEventBus(),
      AUTH_CONFIG,
      undefined,
      undefined,
      tagNotifier,
    );
    const tagCookie = await makeCookie("op@tag.no", "TagOp");
    const tagPatchRes = await tagApi.fetch(
      new Request(`https://nanotime.app/race/${idealRace.id}/athletes/ath_tag_1`, {
        method: "PATCH",
        headers: {
          cookie: tagCookie,
          origin: "https://nanotime.app",
          "content-type": "application/json",
        },
        body: JSON.stringify({ tag1: "88" }),
      }),
    );
    assert.equal(tagPatchRes.status, 200);
    assert.ok(
      tagEvents.some((e) => e.type === "chunks" && e.audience === "public"),
      "paired ideal athlete tag edit without r2 must emit public chunks notification",
    );
    assert.ok(
      tagEvents.some((e) => e.type === "meta" && e.reason === "startlist" && e.audience === "public"),
    );
  });

  it("emits public chunks notification and advances DO publicLatestSeq when ideal Run 2 pairs via ingestRaceTimingBatch without R2", async () => {
    const h = createMockDoHarness();
    const ctrl = h.makeController();
    const mem = new InMemoryStorage();
    const tz = "Europe/Oslo";
    const today = Temporal.Now.plainDateISO(tz).toString();
    const idealRace = makeRace({
      id: "ideal_sync_nor2",
      competition: "ideal",
      startType: "mass",
      runs: [
        { run: 1, start: "10:00:00", end: "10:20:00", durationMinutes: 20 },
        { run: 2, start: "10:30:00", end: "10:50:00", durationMinutes: 20 },
      ],
    });
    await mem.saveRace(idealRace);
    await mem.saveRaceAthletes(idealRace.id, [{
      id: "ath_sync_1",
      bib: 10,
      gn: "Ada",
      fn: "Skier",
      gender: "f",
      cat: "K",
      tags: ["10"],
      startplanned: "10:00:00",
    }]);

    const { ingestRaceTimingBatch } = await import("../ingest/emit/sync_race.ts");
    const notifier: RaceLiveNotifier = {
      async notify(ev) {
        await ctrl.notify(ev);
      },
    };

    // Run 1 (unpaired) on cold DO without R2
    await ingestRaceTimingBatch(mem, idealRace, [{
      Id: 201,
      UnitId: 876200541,
      IncidentNumber: 1,
      PostCode: 248,
      MessageType: "TagPassMessage",
      ServerTimeStamp: `${today}T10:05:00`,
      OriginalMessage:
        `!201\tY876200541\tBM\tE10:05:00.000\tT00:05:00.000\tN10\tC248\tO0\tM1\tz${today} 10:05:00\t`,
    }], { notifier });
    assert.equal((await ctrl.getState())?.publicLatestSeq, 0);

    // Run 2 (pairs ath_sync_1) without R2 -> must emit public chunks & advance publicLatestSeq
    await ingestRaceTimingBatch(mem, idealRace, [{
      Id: 202,
      UnitId: 876200541,
      IncidentNumber: 2,
      PostCode: 248,
      MessageType: "TagPassMessage",
      ServerTimeStamp: `${today}T10:35:00`,
      OriginalMessage:
        `!202\tY876200541\tBM\tE10:35:00.500\tT00:35:00.500\tN10\tC248\tO0\tM2\tz${today} 10:35:00\t`,
    }], { notifier });

    const state = await ctrl.getState();
    assert.ok(
      (state?.publicLatestSeq ?? 0) >= 1,
      `Expected publicLatestSeq >= 1 when ideal Run 2 pairs without R2, got ${state?.publicLatestSeq}`,
    );
  });
});
