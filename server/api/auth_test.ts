import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import "../helpers/temporal_polyfill.ts";
import { createNanotimeApi } from "./api.ts";
import { InMemoryStorage } from "../storage/memory.ts";
import type { R2BucketLike } from "../storage/r2_snapshots.ts";
import { LiveEventBus } from "../timing/live_bus.ts";
import { routes } from "../../app/routing/routes.ts";
import {
  assertSameOriginMutation,
  createAuthRoutes,
  popupCloseHtml,
  readJsonBodyBounded,
  replicateAvatarToR2,
  requireRole,
  resolveRole,
  safeReturnTo,
  signPayload,
  timingSafeEqualStr,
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
        typ: "session",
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
        typ: "session",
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

  it("blocks open redirects, backslashes, control chars, and HTML tags in safeReturnTo", () => {
    assert.equal(safeReturnTo(undefined), "/");
    assert.equal(safeReturnTo(""), "/");
    assert.equal(safeReturnTo("https://evil.example/steal"), "/");
    assert.equal(safeReturnTo("//evil.example/steal"), "/");
    assert.equal(safeReturnTo("/\\evil.example/steal"), "/");
    assert.equal(safeReturnTo("/race/1\r\nSet-Cookie: x=1"), "/");
    assert.equal(safeReturnTo("/race/1</script><script>alert(1)</script>"), "/");
    assert.equal(safeReturnTo("javascript:alert(1)"), "/");

    // Valid same-origin paths with query & hash are preserved
    assert.equal(safeReturnTo("/"), "/");
    assert.equal(
      safeReturnTo("/race/01m9kc47jfktztms0x6rgpv8h7/results?q=ola#top"),
      "/race/01m9kc47jfktztms0x6rgpv8h7/results?q=ola#top",
    );
  });

  it("escapes script-closing sequences and sanitizes returnTo in popupCloseHtml", () => {
    const xssReturn = "/ok</script><script>alert(1)</script>";
    const htmlOk = popupCloseHtml(xssReturn);
    assert.ok(!htmlOk.includes("</script><script>"));
    assert.ok(htmlOk.includes('location.replace("/")'));

    const xssErr = 'bad"</script><img src=x onerror=alert(1)>';
    const htmlErr = popupCloseHtml("/race/1", xssErr);
    // Count closing </script> tags: must be strictly 1 (the real closing tag)
    assert.equal(htmlErr.match(/<\/script>/gi)?.length, 1);
    assert.ok(htmlErr.includes("\\u003c/script\\u003e"));
    assert.ok(!htmlErr.includes("<img"));
  });

  it("enforces token typ separation, fail-closed prod secret, CSRF origin, body cap, and constant-time compare", async () => {
    assert.equal(timingSafeEqualStr("secret123", "secret123"), true);
    assert.equal(timingSafeEqualStr("secret123", "secret124"), false);
    assert.equal(timingSafeEqualStr("short", "much-longer"), false);

    // OAuth token cannot be replayed as a session cookie
    const cfg = {
      googleClientId: "cid",
      googleClientSecret: "csec",
      authSecret: "super-secret",
      adminEmails: "admin@nanotime.app",
    };
    const app = new Hono();
    app.route("/auth", createAuthRoutes(cfg));
    app.post("/mutate", async (c) => {
      assertSameOriginMutation(c, { requireJson: true });
      const body = await readJsonBodyBounded<{ ok?: boolean }>(c, 64);
      return c.json({ got: body });
    });

    const oauthAsSession = await signPayload(
      {
        typ: "oauth",
        email: "admin@nanotime.app",
        sub: "1",
        name: "Admin",
        exp: Date.now() + 60_000,
      },
      cfg.authSecret,
    );
    const meReplay = await app.request("/auth/me", {
      headers: { cookie: `nanotime_session=${oauthAsSession}` },
    });
    const meReplayJson = await meReplay.json();
    assert.equal(meReplayJson.authenticated, false);

    // Fail closed (503) on non-localhost when authSecret is missing
    const noSecretApp = new Hono();
    noSecretApp.route(
      "/auth",
      createAuthRoutes({ googleClientId: "cid", googleClientSecret: "csec" }),
    );
    const prodStart = await noSecretApp.request(
      "https://nanotime.app/auth/google",
    );
    assert.equal(prodStart.status, 503);

    // Ignore spoofed X-Forwarded-Host when constructing Google redirect_uri
    const redirectRes = await app.request("https://nanotime.app/auth/google", {
      headers: {
        "x-forwarded-host": "evil.example",
        "x-forwarded-proto": "http",
      },
    });
    assert.equal(redirectRes.status, 302);
    const loc = redirectRes.headers.get("location") ?? "";
    assert.ok(loc.includes(encodeURIComponent("https://nanotime.app/api/auth/google/callback")));
    assert.ok(!loc.includes("evil.example"));

    // CSRF origin / sec-fetch-site / content-type / body size caps
    const crossOrigin = await app.request("https://nanotime.app/mutate", {
      method: "POST",
      headers: {
        origin: "https://evil.example",
        "content-type": "application/json",
      },
      body: "{}",
    });
    assert.equal(crossOrigin.status, 403);

    const missingOriginProd = await app.request("https://nanotime.app/mutate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(missingOriginProd.status, 403);

    const wrongCt = await app.request("https://nanotime.app/mutate", {
      method: "POST",
      headers: {
        origin: "https://nanotime.app",
        "content-type": "text/plain",
      },
      body: "{}",
    });
    assert.equal(wrongCt.status, 415);

    const tooBig = await app.request("https://nanotime.app/mutate", {
      method: "POST",
      headers: {
        origin: "https://nanotime.app",
        "content-type": "application/json",
      },
      body: JSON.stringify({ pad: "x".repeat(200) }),
    });
    assert.equal(tooBig.status, 413);

    const okMut = await app.request("https://nanotime.app/mutate", {
      method: "POST",
      headers: {
        origin: "https://nanotime.app",
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
      },
      body: JSON.stringify({ ok: true }),
    });
    assert.equal(okMut.status, 200);
  });

  it("enforces org-scoped operator rights on /auth/me, /org/list, and POST /race", async () => {
    const storage = new InMemoryStorage();
    await storage.saveOrg({
      id: "org_a",
      name: "Tromsø Skiklubb Langrenn",
      country: "NO",
      adm1: "Troms",
      adm2: "Tromsø",
      venues: [{ id: "v1", name: "Tromsø Skistadion" }],
      operators: ["multi@club.no"],
    });
    await storage.saveOrg({
      id: "org_b",
      name: "Kvaløysletta Skilag",
      country: "NO",
      adm1: "Troms",
      adm2: "Tromsø",
      venues: [],
      operators: ["multi@club.no"],
    });
    await storage.saveOrg({
      id: "org_c",
      name: "Other Club IL",
      country: "NO",
      adm1: "Nordland",
      adm2: "Bodø",
      venues: [],
      operators: ["someone-else@other.no"],
    });

    const writtenR2Keys: string[] = [];
    const fakeR2: R2BucketLike = {
      async put(key) {
        writtenR2Keys.push(key);
      },
      async get() {
        return null;
      },
    };

    const cfg = {
      googleClientId: "cid",
      googleClientSecret: "csec",
      authSecret: "org-scope-secret",
      adminEmails: "boss@nanotime.app",
    };

    const api = createNanotimeApi(storage, new LiveEventBus(), cfg, fakeR2);

    const makeCookie = async (email: string, name: string) => {
      const tok = await signPayload(
        {
          typ: "session",
          sub: email,
          email,
          name,
          exp: Date.now() + 60_000,
        },
        cfg.authSecret,
      );
      return `nanotime_session=${tok}`;
    };

    const multiCookie = await makeCookie("multi@club.no", "Multi Op");
    const adminCookie = await makeCookie("boss@nanotime.app", "Super Admin");
    const viewerCookie = await makeCookie("viewer@example.com", "Viewer");

    // Public org list and single org never expose operator email lists
    const orgListRes = await api.request("https://nanotime.app/org/list");
    assert.equal(orgListRes.status, 200);
    const orgListJson = await orgListRes.json();
    assert.equal(orgListJson.orgs.length, 3);
    assert.equal("operators" in orgListJson.orgs[0], false);

    // Viewer also never sees operator email lists in /org/list
    const viewerOrgList = await (
      await api.request("https://nanotime.app/org/list", {
        headers: { cookie: viewerCookie },
      })
    ).json();
    assert.equal(
      viewerOrgList.orgs.every((o: Record<string, unknown>) => !("operators" in o)),
      true,
    );

    // Org-scoped operator sees operators ONLY for their own orgs, not org_c
    const opOrgList = await (
      await api.request("https://nanotime.app/org/list", {
        headers: { cookie: multiCookie },
      })
    ).json();
    const opOrgById = new Map<string, { operators?: string[] }>(
      opOrgList.orgs.map((o: { id: string; operators?: string[] }) => [o.id, o]),
    );
    assert.deepEqual(opOrgById.get("org_a")?.operators, ["multi@club.no"]);
    assert.deepEqual(opOrgById.get("org_b")?.operators, ["multi@club.no"]);
    assert.equal("operators" in (opOrgById.get("org_c") ?? {}), false);

    // Admin sees operators for ALL orgs
    const adminOrgList = await (
      await api.request("https://nanotime.app/org/list", {
        headers: { cookie: adminCookie },
      })
    ).json();
    const adminOrgById = new Map<string, { operators?: string[] }>(
      adminOrgList.orgs.map((o: { id: string; operators?: string[] }) => [o.id, o]),
    );
    assert.deepEqual(adminOrgById.get("org_a")?.operators, ["multi@club.no"]);
    assert.deepEqual(adminOrgById.get("org_c")?.operators, ["someone-else@other.no"]);

    const singleOrgRes = await api.request("https://nanotime.app/org/org_a");
    assert.equal(singleOrgRes.status, 200);
    const singleOrgJson = await singleOrgRes.json();
    assert.equal("operators" in singleOrgJson.org, false);

    // Multi-org operator sees ONLY their assigned orgs (with their operators) and is promoted to operator
    const multiMe = await (
      await api.request("https://nanotime.app/auth/me", {
        headers: { cookie: multiCookie },
      })
    ).json();
    assert.equal(multiMe.user.role, "operator");
    assert.equal(multiMe.user.canCreateRace, true);
    assert.deepEqual(
      multiMe.user.orgs.map((o: { id: string }) => o.id),
      ["org_b", "org_a"],
    );
    assert.deepEqual(multiMe.user.orgs[0].operators, ["multi@club.no"]);

    // Admin sees all orgs and canCreateRace
    const adminMe = await (
      await api.request("https://nanotime.app/auth/me", {
        headers: { cookie: adminCookie },
      })
    ).json();
    assert.equal(adminMe.user.role, "admin");
    assert.equal(adminMe.user.canCreateRace, true);
    assert.equal(adminMe.user.orgs.length, 3);

    // Viewer has no orgs and cannot create races
    const viewerMe = await (
      await api.request("https://nanotime.app/auth/me", {
        headers: { cookie: viewerCookie },
      })
    ).json();
    assert.equal(viewerMe.user.role, "viewer");
    assert.equal(viewerMe.user.canCreateRace, false);
    assert.deepEqual(viewerMe.user.orgs, []);

    const postRace = (cookie: string | null, body: unknown) =>
      api.request("https://nanotime.app/race", {
        method: "POST",
        headers: {
          origin: "https://nanotime.app",
          "sec-fetch-site": "same-origin",
          "content-type": "application/json",
          ...(cookie ? { cookie } : {}),
        },
        body: JSON.stringify(body),
      });

    // Unauthenticated -> 401
    assert.equal(
      (await postRace(null, { name: "Test", date: "2026-03-01", orgId: "org_a" }))
        .status,
      401,
    );

    // Viewer -> 403
    assert.equal(
      (await postRace(viewerCookie, { name: "Test", date: "2026-03-01", orgId: "org_a" }))
        .status,
      403,
    );

    // Operator cannot create race for unassigned org_c -> 403
    assert.equal(
      (await postRace(multiCookie, { name: "Test", date: "2026-03-01", orgId: "org_c" }))
        .status,
      403,
    );

    // Operator cannot create race for brand-new orgName -> 403
    assert.equal(
      (await postRace(multiCookie, { name: "Test", date: "2026-03-01", orgName: "New Club" }))
        .status,
      403,
    );

    // Operator CAN create race for their own org_a -> 201 (starts offline, not pushed to R2)
    const opCreate = await postRace(multiCookie, {
      name: "Kretsrenn 2026",
      date: "2026-03-01",
      orgId: "org_a",
    });
    assert.equal(opCreate.status, 201);
    const opRaceJson = await opCreate.json();
    assert.equal(opRaceJson.ok, true);
    assert.equal(opRaceJson.race.name, "Kretsrenn 2026");
    assert.equal(opRaceJson.race.public, false);
    assert.equal(opRaceJson.race.orgs[0].id, "org_a");
    assert.equal("operators" in opRaceJson.race.orgs[0], false);
    assert.equal(writtenR2Keys.length, 0);

    // Offline race is hidden from anonymous/viewer/other-org users, visible to org operator & admin
    const raceId = opRaceJson.race.id;
    assert.equal((await api.fetch(new Request(`https://nanotime.app/race/${raceId}`))).status, 404);
    assert.equal(
      (await api.fetch(new Request(`https://nanotime.app/race/${raceId}`, {
        headers: { cookie: viewerCookie },
      }))).status,
      404,
    );
    assert.equal(
      (await api.fetch(new Request(`https://nanotime.app/race/${raceId}`, {
        headers: { cookie: multiCookie },
      }))).status,
      200,
    );
    assert.equal(
      (await api.fetch(new Request(`https://nanotime.app/race/${raceId}`, {
        headers: { cookie: adminCookie },
      }))).status,
      200,
    );

    const anonListText = await (
      await api.fetch(new Request("https://nanotime.app/race/list"))
    ).text();
    assert.equal(anonListText.includes(raceId), false);

    const opListText = await (
      await api.fetch(
        new Request("https://nanotime.app/race/list", {
          headers: { cookie: multiCookie },
        }),
      )
    ).text();
    assert.equal(opListText.includes(raceId), true);

    // Admin CAN create race for ANY org (org_c) and for a brand-new orgName -> 201
    const adminExisting = await postRace(adminCookie, {
      name: "Bodø Sprint",
      date: "2026-03-05",
      orgId: "org_c",
    });
    assert.equal(adminExisting.status, 201);

    const adminNewOrg = await postRace(adminCookie, {
      name: "Finse Skimaraton",
      date: "2026-04-12",
      orgName: "Finse IL",
    });
    assert.equal(adminNewOrg.status, 201);
    const adminNewJson = await adminNewOrg.json();
    assert.equal(adminNewJson.race.orgs[0].name, "Finse IL");
    const createdOrg = await storage.getOrg(adminNewJson.race.orgs[0].id);
    assert.equal(createdOrg?.name, "Finse IL");

    // Validation errors -> 400
    assert.equal(
      (await postRace(adminCookie, { name: "", date: "2026-03-01", orgId: "org_a" }))
        .status,
      400,
    );
    assert.equal(
      (await postRace(adminCookie, { name: "Bad Date", date: "01-03-2026", orgId: "org_a" }))
        .status,
      400,
    );
    assert.equal(
      (await postRace(adminCookie, { name: "No Org", date: "2026-03-01" })).status,
      400,
    );
  });

  it("matches /account and /race/new before /race/:id in SPA routes", () => {
    const matchPath = (path: string) => {
      const url = new URL(path, "https://nanotime.app");
      for (const spec of routes) {
        const m = spec.matcher.exec(url);
        if (m) return { element: spec.element, groups: m.pathname.groups };
      }
      return null;
    };

    assert.equal(matchPath("/account")?.element, "t0-account");
    assert.equal(matchPath("/race/new")?.element, "t0-race-new");
    const raceMatch = matchPath("/race/01m9abc/startlist");
    assert.equal(raceMatch?.element, "t0-race");
    assert.equal(raceMatch?.groups.id, "01m9abc");
    assert.equal(raceMatch?.groups.tab, "startlist");
    const infoMatch = matchPath("/race/01m9abc/info");
    assert.equal(infoMatch?.element, "t0-race");
    assert.equal(infoMatch?.groups.id, "01m9abc");
    assert.equal(infoMatch?.groups.tab, "info");
  });

  it("replicates OAuth avatars into R2 under a fixed non-PII key with cache-busting version and safe validation", async () => {
    const writes = new Map<
      string,
      { bytes: Uint8Array; contentType?: string; cacheControl?: string }
    >();
    const r2: R2BucketLike = {
      async put(key, value, opts) {
        const bytes = ArrayBuffer.isView(value)
          ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
          : value instanceof ArrayBuffer
          ? new Uint8Array(value)
          : new TextEncoder().encode(String(value));
        writes.set(key, {
          bytes: new Uint8Array(bytes),
          contentType: opts?.httpMetadata?.contentType,
          cacheControl: opts?.httpMetadata?.cacheControl,
        });
      },
      async get() {
        return null;
      },
    };

    const pngV1 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    const pngV2 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9, 8, 7, 6]);
    const mockFetch =
      (bytes: Uint8Array, contentType = "image/png", status = 200): typeof fetch =>
      async () =>
        new Response(bytes.slice().buffer, {
          status,
          headers: { "content-type": contentType },
        });

    // 1. Replicates valid PNG to non-PII R2 key with immutable cache-control + ?v=
    const url1 = await replicateAvatarToR2(
      "https://lh3.googleusercontent.com/a/test=s96-c",
      "Operator@Example.com",
      r2,
      { fetchFn: mockFetch(pngV1) },
    );
    assert.ok(url1);
    assert.match(
      url1!,
      /^https:\/\/r2\.nanotime\.app\/v0\/avatar\/[0-9a-f]{16}\?v=[0-9a-f]{8}$/,
    );
    assert.equal(url1!.includes("operator"), false);
    assert.equal(writes.size, 1);
    const [key1, stored1] = [...writes.entries()][0];
    assert.equal(stored1.contentType, "image/png");
    assert.equal(stored1.cacheControl, "public, max-age=31536000, immutable");
    assert.deepEqual(stored1.bytes, pngV1);

    // 2. Re-login with updated photo overwrites the same R2 key with a new ?v= hash
    const url2 = await replicateAvatarToR2(
      "https://lh3.googleusercontent.com/a/test=s96-c",
      "  operator@example.com ",
      r2,
      { fetchFn: mockFetch(pngV2, "image/webp") },
    );
    assert.ok(url2);
    assert.equal(writes.size, 1);
    assert.equal(url2!.split("?")[0], url1!.split("?")[0]);
    assert.notEqual(url2, url1);
    assert.equal(writes.get(key1)?.contentType, "image/webp");

    // 3. Rejects SVG, non-image, non-HTTPS, oversized, HTTP error, and missing R2
    assert.equal(
      await replicateAvatarToR2(
        "https://lh3.googleusercontent.com/a/xss.svg",
        "operator@example.com",
        r2,
        { fetchFn: mockFetch(new TextEncoder().encode("<svg/>"), "image/svg+xml") },
      ),
      undefined,
    );
    assert.equal(
      await replicateAvatarToR2(
        "http://insecure.example.com/a.png",
        "operator@example.com",
        r2,
        { fetchFn: mockFetch(pngV1) },
      ),
      undefined,
    );
    assert.equal(
      await replicateAvatarToR2(
        "https://lh3.googleusercontent.com/a/big.png",
        "operator@example.com",
        r2,
        { fetchFn: mockFetch(new Uint8Array(300_000)) },
      ),
      undefined,
    );
    assert.equal(
      await replicateAvatarToR2(
        "https://lh3.googleusercontent.com/a/429.png",
        "operator@example.com",
        r2,
        { fetchFn: mockFetch(pngV1, "image/png", 429) },
      ),
      undefined,
    );
    assert.equal(
      await replicateAvatarToR2(
        "https://lh3.googleusercontent.com/a/test=s96-c",
        "operator@example.com",
        undefined,
        { fetchFn: mockFetch(pngV1) },
      ),
      undefined,
    );
  });
});
