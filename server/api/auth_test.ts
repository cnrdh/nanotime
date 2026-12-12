import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import {
  createAuthRoutes,
  requireRole,
  resolveRole,
  signPayload,
  verifyPayload,
} from "./auth.ts";

describe("auth & ACL", () => {
  it("signs and verifies payloads and rejects tampered or expired tokens", async () => {
    const secret = "test-secret-key-123";
    const token = await signPayload(
      { email: "race@nanotime.app", exp: Date.now() + 60_000 },
      secret,
    );
    const verified = await verifyPayload<{ email: string }>(token, secret);
    assert.equal(verified?.email, "race@nanotime.app");

    assert.equal(await verifyPayload(token, "wrong-secret"), null);
    assert.equal(await verifyPayload(`${token}x`, secret), null);

    const expired = await signPayload(
      { email: "race@nanotime.app", exp: Date.now() - 1000 },
      secret,
    );
    assert.equal(await verifyPayload(expired, secret), null);
  });

  it("resolves admin, operator, and viewer roles from ACL lists", () => {
    const cfg = {
      adminEmails: "boss@nanotime.app",
      operatorEmails: "timemaster@club.no, volunteer@club.no",
    };
    assert.equal(resolveRole("BOSS@nanotime.app", cfg), "admin");
    assert.equal(resolveRole("volunteer@club.no", cfg), "operator");
    assert.equal(resolveRole("spectator@example.com", cfg), "viewer");
  });

  it("enforces requireRole middleware and serves /me with session cookie", async () => {
    const cfg = {
      googleClientId: "cid",
      googleClientSecret: "csec",
      authSecret: "super-secret",
      adminEmails: "admin@nanotime.app",
      operatorEmails: "op@nanotime.app",
    };
    const app = new Hono();
    app.route("/auth", createAuthRoutes(cfg));
    app.get("/poll", requireRole(cfg, "operator"), (c) => c.json({ ok: true }));

    // Unauthenticated
    const r0 = await app.request("/auth/me");
    assert.equal(r0.status, 200);
    const j0 = await r0.json();
    assert.equal(j0.authenticated, false);
    assert.equal(j0.configured, true);

    const p0 = await app.request("/poll");
    assert.equal(p0.status, 401);

    // Viewer blocked from /poll
    const viewerTok = await signPayload(
      {
        sub: "1",
        email: "viewer@example.com",
        name: "Viewer",
        exp: Date.now() + 60_000,
      },
      cfg.authSecret,
    );
    const p1 = await app.request("/poll", {
      headers: { cookie: `nanotime_session=${viewerTok}` },
    });
    assert.equal(p1.status, 403);

    // Operator allowed on /poll and /me shows canPoll: true
    const opTok = await signPayload(
      {
        sub: "2",
        email: "op@nanotime.app",
        name: "Operator",
        exp: Date.now() + 60_000,
      },
      cfg.authSecret,
    );
    const p2 = await app.request("/poll", {
      headers: { cookie: `nanotime_session=${opTok}` },
    });
    assert.equal(p2.status, 200);

    const meRes = await app.request("/auth/me", {
      headers: { cookie: `nanotime_session=${opTok}` },
    });
    const me = await meRes.json();
    assert.equal(me.authenticated, true);
    assert.equal(me.user.role, "operator");
    assert.equal(me.user.canPoll, true);
  });
});
