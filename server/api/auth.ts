import { Hono } from "hono";
import type { Context, MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import type { R2BucketLike } from "../storage/r2_snapshots.ts";
import type {
  AthleteExternalBinding,
  StorageBackend,
} from "../storage/types.ts";
import { resolveCanonicalGlobalAthlete } from "../timing/athlete_registry.ts";
import type { Org, Race } from "../types.ts";

export type AuthRole = "admin" | "operator" | "viewer";

export interface AuthOrgSummary {
  id: string;
  name: string;
  country?: string;
  operators?: string[];
}

export interface AuthUser {
  sub: string;
  email: string;
  name: string;
  picture?: string;
  role: AuthRole;
  canPoll: boolean;
  canCreateRace: boolean;
  orgs: AuthOrgSummary[];
  claimedAthleteUlids?: string[];
  unreadNotificationsCount?: number;
}

export interface AuthConfig {
  googleClientId?: string;
  googleClientSecret?: string;
  authSecret?: string;
  /** Optional explicit callback URL override (defaults to `<origin>/api/auth/google/callback`). */
  redirectUri?: string;
  /** Comma-separated list of admin emails (full access + polling). */
  adminEmails?: string;
  /** Comma-separated list of superuser emails (merged with adminEmails for admin role). */
  superuserEmails?: string;
  /** Comma-separated list of operator emails (allowed to poll & manage race ops). */
  operatorEmails?: string;
  /** Optional shared bearer secret for automated/cron Emit polling. */
  pollSecret?: string;
}

const SESSION_COOKIE = "nanotime_session";
const OAUTH_COOKIE = "nanotime_oauth";
const SESSION_TTL_SEC = 60 * 60 * 24 * 30; // 30 days
const OAUTH_TTL_SEC = 60 * 10; // 10 minutes
export const DEFAULT_R2_PUBLIC_ORIGIN = "https://r2.nanotime.app";
const AVATAR_MAX_BYTES = 262_144; // 256 KiB
const AVATAR_FETCH_TIMEOUT_MS = 3_000;
const ALLOWED_AVATAR_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/avif",
  "image/gif",
]);

const sha256Hex = async (input: string | Uint8Array): Promise<string> => {
  const bytes = typeof input === "string"
    ? new TextEncoder().encode(input)
    : input;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
};

/**
 * Replicate an OAuth provider's avatar image once at sign-in to a fixed,
 * non-PII R2 key (`v0/avatar/<sha256(email).slice(0,16)>`) with a short
 * content-hash query string so updated photos bust CDN cache immediately
 * while avoiding third-party requests and Google CDN 429s in browsers.
 */
export const replicateAvatarToR2 = async (
  pictureUrl: string | undefined,
  email: string,
  r2: R2BucketLike | undefined,
  opts: { r2PublicOrigin?: string; fetchFn?: typeof fetch } = {},
): Promise<string | undefined> => {
  if (!r2 || !pictureUrl) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(pictureUrl);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:") return undefined;

  const normalizedEmail = email.trim().toLowerCase();
  if (!normalizedEmail) return undefined;

  try {
    const fetchFn = opts.fetchFn ?? fetch;
    const res = await fetchFn(parsed.href, {
      redirect: "follow",
      signal: AbortSignal.timeout(AVATAR_FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return undefined;

    const rawType = (res.headers.get("content-type") ?? "")
      .split(";")[0]
      .trim()
      .toLowerCase();
    if (!ALLOWED_AVATAR_TYPES.has(rawType)) return undefined;

    const contentLength = Number(res.headers.get("content-length") ?? "0");
    if (Number.isFinite(contentLength) && contentLength > AVATAR_MAX_BYTES) {
      return undefined;
    }

    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength === 0 || bytes.byteLength > AVATAR_MAX_BYTES) {
      return undefined;
    }

    const emailHash = (await sha256Hex(normalizedEmail)).slice(0, 16);
    const contentHash = (await sha256Hex(bytes)).slice(0, 8);
    const key = `v0/avatar/${emailHash}`;
    await r2.put(key, bytes, {
      httpMetadata: {
        contentType: rawType,
        cacheControl: "public, max-age=31536000, immutable",
      },
    });
    const origin = (opts.r2PublicOrigin ?? DEFAULT_R2_PUBLIC_ORIGIN).replace(
      /\/+$/,
      "",
    );
    return `${origin}/${key}?v=${contentHash}`;
  } catch {
    return undefined;
  }
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const toBase64Url = (bytes: Uint8Array): string => {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
};

const fromBase64Url = (b64: string): Uint8Array => {
  const padded = b64.replace(/-/g, "+").replace(/_/g, "/") +
    "=".repeat((4 - (b64.length % 4)) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
};

const randomToken = (byteLen = 32): string => {
  const bytes = new Uint8Array(byteLen);
  crypto.getRandomValues(bytes);
  return toBase64Url(bytes);
};

const sha256Base64Url = async (input: string): Promise<string> => {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(input));
  return toBase64Url(new Uint8Array(digest));
};

export const timingSafeEqualStr = (a: string, b: string): boolean => {
  const ab = encoder.encode(a);
  const bb = encoder.encode(b);
  const maxLen = Math.max(ab.length, bb.length);
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < maxLen; i++) {
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
};

export const isValidRaceId = (id: string | undefined): id is string =>
  typeof id === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(id);

export const isValidSignalChunkName = (
  name: string | undefined,
): name is string =>
  typeof name === "string" && /^\d{6}-[0-9a-f]{12}\.(nt[a-z]\d|ndjson)$/.test(name);

export const isValidRawEmitChunkName = (
  name: string | undefined,
): name is string =>
  typeof name === "string" && /^\d{6}-[0-9a-f]{12}\.txt$/.test(name);

const importHmacKey = (secret: string) =>
  crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );

export const signPayload = async (
  payload: unknown,
  secret: string,
): Promise<string> => {
  const body = toBase64Url(encoder.encode(JSON.stringify(payload)));
  const key = await importHmacKey(secret);
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(body));
  return `${body}.${toBase64Url(new Uint8Array(sig))}`;
};

export const verifyPayload = async <T>(
  token: string | undefined,
  secret: string,
): Promise<T | null> => {
  if (!token) return null;
  const dot = token.indexOf(".");
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const sigB64 = token.slice(dot + 1);
  try {
    const key = await importHmacKey(secret);
    const sigBytes = fromBase64Url(sigB64);
    const ok = await crypto.subtle.verify(
      "HMAC",
      key,
      sigBytes.buffer as ArrayBuffer,
      encoder.encode(body),
    );
    if (!ok) return null;
    const parsed = JSON.parse(decoder.decode(fromBase64Url(body))) as T & {
      exp?: number;
    };
    if (typeof parsed.exp === "number" && Date.now() > parsed.exp) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
};

const parseEmailSet = (raw?: string): Set<string> =>
  new Set(
    (raw ?? "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );

export const resolveRole = (email: string, config: AuthConfig): AuthRole => {
  const normalized = email.trim().toLowerCase();
  if (
    parseEmailSet(config.adminEmails).has(normalized) ||
    parseEmailSet(config.superuserEmails).has(normalized)
  ) {
    return "admin";
  }
  if (parseEmailSet(config.operatorEmails).has(normalized)) return "operator";
  return "viewer";
};

export const publicOrg = (org: Org): Omit<Org, "operators"> => {
  const { operators: _operators, ...rest } = org;
  return rest;
};

export const isOrgOperator = (
  email: string,
  org: Pick<Org, "operators">,
): boolean => {
  const normalized = email.trim().toLowerCase();
  if (!normalized || !Array.isArray(org.operators)) return false;
  return org.operators.some((e) => e.trim().toLowerCase() === normalized);
};

export const canOperateOrg = (
  user: Pick<AuthUser, "email" | "role">,
  org: Pick<Org, "operators">,
): boolean => {
  if (user.role === "admin") return true;
  return isOrgOperator(user.email, org);
};

export const isRacePublic = (
  race: Pick<Race, "public"> | null | undefined,
): boolean => race?.public !== false;

export const canOperateRace = async (
  user: Pick<AuthUser, "email" | "role"> | null | undefined,
  race: Pick<Race, "orgs"> | null | undefined,
  storage?: StorageBackend,
): Promise<boolean> => {
  if (!user || !race) return false;
  if (user.role === "admin") return true;
  for (const rawOrg of race.orgs ?? []) {
    const org = rawOrg as Partial<Org> | null | undefined;
    if (!org) continue;
    const orgId = typeof org.id === "string" ? org.id.trim() : "";
    if (orgId && storage) {
      const stored = await storage.getOrg(orgId);
      if (stored) {
        if (canOperateOrg(user, stored)) return true;
        continue;
      }
    }
    if (
      Array.isArray(org.operators) &&
      canOperateOrg(user, { operators: org.operators })
    ) {
      return true;
    }
  }
  return false;
};

export const matchesGoogleIdentity = (
  binding: Pick<AthleteExternalBinding, "provider" | "externalId">,
  user: Pick<AuthUser, "sub" | "email">,
): boolean => {
  if (binding.provider !== "google") return false;
  if (user.sub && binding.externalId === user.sub) return true;
  const userEmail = user.email.trim().toLowerCase();
  return Boolean(userEmail && binding.externalId.trim().toLowerCase() === userEmail);
};

export const hasApprovedAthleteAccess = async (
  user: Pick<AuthUser, "sub" | "email"> | null | undefined,
  race: Pick<Race, "id"> | null | undefined,
  storage?: StorageBackend,
): Promise<boolean> => {
  if (!user || !race || !storage) return false;
  const approvedBindings = await storage.listExternalBindings({
    provider: "google",
    status: "approved",
  });
  const matching = approvedBindings.filter((b) => matchesGoogleIdentity(b, user));
  if (matching.length === 0) return false;

  const approvedUlids = new Set<string>();
  for (const b of matching) {
    const canonical = await resolveCanonicalGlobalAthlete(storage, b.athleteUlid);
    approvedUlids.add(canonical ? canonical.ulid : b.athleteUlid);
  }

  const links = await storage.listAthleteRaceLinksByRace(race.id);
  for (const link of links) {
    if (approvedUlids.has(link.athleteUlid)) {
      return true;
    }
  }
  return false;
};

export const canViewRace = async (
  user: Pick<AuthUser, "sub" | "email" | "role"> | null | undefined,
  race: Pick<Race, "id" | "public" | "orgs"> | null | undefined,
  storage?: StorageBackend,
): Promise<boolean> => {
  if (!race) return false;
  if (isRacePublic(race)) return true;
  if (!user) return false;
  if (await canOperateRace(user, race, storage)) return true;
  return await hasApprovedAthleteAccess(user, race, storage);
};

export const canOperateAthlete = async (
  user: Pick<AuthUser, "email" | "role"> | null | undefined,
  athleteUlid: string,
  storage: StorageBackend,
): Promise<boolean> => {
  if (!user) return false;
  if (user.role === "admin") return true;
  if (user.role !== "operator") return false;
  const canonical = await resolveCanonicalGlobalAthlete(storage, athleteUlid);
  if (!canonical) return false;
  const links = await storage.listAthleteRaceLinksByUlid(canonical.ulid);
  if (links.length === 0) return false;
  const seenRaceIds = new Set<string>();
  for (const link of links) {
    if (seenRaceIds.has(link.raceId)) continue;
    seenRaceIds.add(link.raceId);
    const race = await storage.getRace(link.raceId);
    if (race && (await canOperateRace(user, race, storage))) {
      return true;
    }
  }
  return false;
};

/**
 * Ensures the caller is allowed to view `race`. Public races (`public !== false`)
 * are always visible; offline races (`public === false`) are visible only to
 * admins, org operators for the race, or athletes with an approved Google claim
 * linked to a starter in the race (returns 404 to everyone else so existence
 * is not leaked).
 */
export const assertCanViewRace = async (
  c: Context,
  race: Race | null | undefined,
  authConfig: AuthConfig,
  storage: StorageBackend,
): Promise<Race> => {
  if (!race) {
    throw new HTTPException(404, { message: "Race not found" });
  }
  if (isRacePublic(race)) return race;
  const user = await readSessionUser(c, authConfig, storage);
  if (!(await canViewRace(user, race, storage))) {
    throw new HTTPException(404, { message: "Race not found" });
  }
  c.header("Cache-Control", "private, no-store");
  c.header("Vary", "Cookie");
  return race;
};

export const resolveUserOrgs = async (
  email: string,
  role: AuthRole,
  storage?: StorageBackend,
): Promise<AuthOrgSummary[]> => {
  if (!storage) return [];
  const allOrgs = await storage.listOrgs();
  const matched = role === "admin"
    ? allOrgs
    : allOrgs.filter((org) => isOrgOperator(email, org));
  return matched
    .map((org): AuthOrgSummary => ({
      id: org.id,
      name: org.name,
      ...(org.country ? { country: org.country } : {}),
      operators: [...(org.operators ?? [])]
        .map((e) => e.trim().toLowerCase())
        .filter(Boolean)
        .sort(),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
};

const ROLE_RANK: Record<AuthRole, number> = {
  viewer: 0,
  operator: 1,
  admin: 2,
};

let fallbackDevSecret: string | null = null;

const getRequestOrigin = (c: Context): string => new URL(c.req.url).origin;

const isLocalHost = (c: Context): boolean => {
  const host = new URL(c.req.url).hostname;
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
};

const isSecureRequest = (c: Context): boolean =>
  new URL(c.req.url).protocol === "https:";

const resolveSigningSecret = (c: Context, config: AuthConfig): string | null => {
  if (config.authSecret?.trim()) return config.authSecret.trim();
  if (isLocalHost(c)) {
    if (!fallbackDevSecret) {
      fallbackDevSecret = randomToken(32);
    }
    return fallbackDevSecret;
  }
  return null;
};

/**
 * Enforces same-origin CSRF protection and optional JSON content-type
 * on cookie-authenticated mutation routes.
 */
export const assertSameOriginMutation = (
  c: Context,
  opts: { requireJson?: boolean } = {},
): void => {
  const expectedOrigin = getRequestOrigin(c);
  const fetchSite = c.req.header("sec-fetch-site")?.trim().toLowerCase();
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    throw new HTTPException(403, { message: "Cross-site request blocked" });
  }

  const origin = c.req.header("origin")?.trim();
  if (origin) {
    if (origin !== expectedOrigin) {
      throw new HTTPException(403, { message: "Invalid Origin" });
    }
  } else {
    const referer = c.req.header("referer")?.trim();
    if (referer) {
      let refOrigin = "";
      try {
        refOrigin = new URL(referer).origin;
      } catch {
        throw new HTTPException(403, { message: "Invalid Referer" });
      }
      if (refOrigin !== expectedOrigin) {
        throw new HTTPException(403, { message: "Invalid Referer" });
      }
    } else if (!isLocalHost(c) && fetchSite !== "same-origin") {
      throw new HTTPException(403, {
        message: "Missing Origin header on state-changing request",
      });
    }
  }

  if (opts.requireJson) {
    const ct = c.req.header("content-type")?.toLowerCase() ?? "";
    if (!ct.includes("application/json")) {
      throw new HTTPException(415, {
        message: "Content-Type must be application/json",
      });
    }
  }
};

/**
 * Enforces Cross-Site WebSocket Hijacking (CSWSH) protection on WebSocket
 * upgrade requests by validating `Sec-Fetch-Site` and `Origin` headers.
 */
export const assertSameOriginWebSocketUpgrade = (request: Request): void => {
  const url = new URL(request.url);
  const expectedOrigin = url.origin;
  const fetchSite = request.headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    throw new HTTPException(403, {
      message: "Cross-site WebSocket upgrade blocked",
    });
  }

  const origin = request.headers.get("origin")?.trim();
  if (origin) {
    if (origin !== expectedOrigin) {
      throw new HTTPException(403, { message: "Invalid Origin" });
    }
    return;
  }

  const host = url.hostname;
  const isLocal = host === "localhost" || host === "127.0.0.1" || host === "::1";
  if (!isLocal && fetchSite !== "same-origin") {
    throw new HTTPException(403, {
      message: "Missing Origin header on WebSocket upgrade",
    });
  }
};

export const readJsonBodyBounded = async <T = Record<string, unknown>>(
  c: Context,
  maxBytes = 16_384,
): Promise<T> => {
  const lenHeader = c.req.header("content-length");
  if (lenHeader !== undefined) {
    const declared = Number(lenHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new HTTPException(413, {
        message: `Request body exceeds ${maxBytes} bytes`,
      });
    }
  }
  const raw = await c.req.text();
  if (encoder.encode(raw).byteLength > maxBytes) {
    throw new HTTPException(413, {
      message: `Request body exceeds ${maxBytes} bytes`,
    });
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new HTTPException(400, { message: "Invalid JSON body" });
  }
};

export const safeReturnTo = (raw: string | undefined): string => {
  if (!raw || !raw.startsWith("/") || raw.startsWith("//")) return "/";
  // Reject backslashes, control chars, angle brackets, and quotes (WHATWG URL normalizes \ to /)
  if (/[\\\x00-\x1f\x7f<>]/.test(raw)) return "/";
  try {
    const parsed = new URL(raw, "https://nanotime.invalid");
    if (parsed.origin !== "https://nanotime.invalid") return "/";
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return "/";
  }
};

interface SessionTokenPayload {
  typ: "session";
  sub: string;
  email: string;
  name: string;
  picture?: string;
  exp: number;
}

interface OAuthStatePayload {
  typ: "oauth";
  state: string;
  codeVerifier: string;
  returnTo: string;
  popup?: boolean;
  exp: number;
}

const safeInlineJson = (value: unknown): string =>
  JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");

export const popupCloseHtml = (returnTo: string, error?: string): string => {
  const cleanReturn = safeReturnTo(returnTo);
  const payload = error
    ? safeInlineJson({ type: "t0-auth-error", error })
    : safeInlineJson({ type: "t0-auth-done" });
  const fallback = safeInlineJson(
    error ? `/?auth_error=${encodeURIComponent(error)}` : cleanReturn,
  );
  return `<!doctype html><meta charset="utf-8"><title>nanotime</title><script>
if (window.opener && !window.opener.closed) {
  try { window.opener.postMessage(${payload}, location.origin); } catch {}
  window.close();
} else {
  location.replace(${fallback});
}
</script>`;
};

const POPUP_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "content-security-policy":
    "default-src 'none'; script-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
} as const;

export const readSessionUser = async (
  c: Context,
  config: AuthConfig,
  storage?: StorageBackend,
): Promise<AuthUser | null> => {
  const secret = resolveSigningSecret(c, config);
  if (!secret) return null;
  const raw = getCookie(c, SESSION_COOKIE);
  const payload = await verifyPayload<SessionTokenPayload>(raw, secret);
  if (!payload?.email || payload.typ !== "session") return null;
  const baseRole = resolveRole(payload.email, config);
  const orgs = await resolveUserOrgs(payload.email, baseRole, storage);
  const role: AuthRole = baseRole === "viewer" && orgs.length > 0
    ? "operator"
    : baseRole;
  return {
    sub: payload.sub,
    email: payload.email,
    name: payload.name,
    picture: payload.picture,
    role,
    canPoll: role === "admin" || role === "operator",
    canCreateRace: role === "admin" || orgs.length > 0,
    orgs,
  };
};

export const requireRole = (
  config: AuthConfig,
  minRole: AuthRole,
  storage?: StorageBackend,
): MiddlewareHandler =>
async (c, next) => {
  const user = await readSessionUser(c, config, storage);
  if (!user) {
    return c.json({ error: "Authentication required" }, 401);
  }
  if (ROLE_RANK[user.role] < ROLE_RANK[minRole]) {
    return c.json({ error: "Insufficient permissions" }, 403);
  }
  c.set("authUser" as never, user as never);
  await next();
};

export const createAuthRoutes = (
  config: AuthConfig = {},
  storage?: StorageBackend,
  r2?: R2BucketLike,
) => {
  const app = new Hono();
  const isConfigured = Boolean(
    config.googleClientId?.trim() && config.googleClientSecret?.trim(),
  );

  app.get("/me", async (c) => {
    c.header("Cache-Control", "private, no-store");
    c.header("Vary", "Cookie");
    const user = await readSessionUser(c, config, storage);
    if (!user) {
      return c.json({
        authenticated: false,
        configured: isConfigured,
        user: null,
      });
    }

    let claimedAthleteUlids: string[] | undefined;
    let unreadNotificationsCount: number | undefined;

    if (storage) {
      const approvedGoogle = await storage.listExternalBindings({
        provider: "google",
        status: "approved",
      });
      const matching = approvedGoogle.filter((b) =>
        matchesGoogleIdentity(b, user)
      );
      const ulids = new Set<string>();
      for (const b of matching) {
        const canonical = await resolveCanonicalGlobalAthlete(
          storage,
          b.athleteUlid,
        );
        ulids.add(canonical ? canonical.ulid : b.athleteUlid);
      }
      claimedAthleteUlids = [...ulids];

      if (user.role === "admin") {
        const userEmail = user.email.trim().toLowerCase();
        const notifications = await storage.listNotifications({
          audienceRole: "admin",
          limit: 200,
        });
        let unread = 0;
        for (const n of notifications) {
          const isDismissed = n.dismissedBy.some(
            (e) => e.trim().toLowerCase() === userEmail,
          );
          if (isDismissed) continue;
          const isRead = n.readBy.some(
            (e) => e.trim().toLowerCase() === userEmail,
          );
          if (!isRead) unread++;
        }
        unreadNotificationsCount = unread;
      }
    }

    const enrichedUser: AuthUser = {
      ...user,
      ...(claimedAthleteUlids !== undefined ? { claimedAthleteUlids } : {}),
      ...(unreadNotificationsCount !== undefined
        ? { unreadNotificationsCount }
        : {}),
    };

    return c.json({
      authenticated: true,
      configured: isConfigured,
      user: enrichedUser,
      ...(unreadNotificationsCount !== undefined
        ? { unreadNotificationsCount }
        : {}),
    });
  });

  app.get("/google", async (c) => {
    if (!isConfigured) {
      return c.json(
        {
          error:
            "Google OAuth is not configured (set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET)",
        },
        503,
      );
    }

    const secret = resolveSigningSecret(c, config);
    if (!secret) {
      return c.json(
        { error: "NANOTIME_AUTH_SECRET is not configured" },
        503,
      );
    }

    const state = randomToken(24);
    const codeVerifier = randomToken(48);
    const codeChallenge = await sha256Base64Url(codeVerifier);
    const returnTo = safeReturnTo(c.req.query("returnTo"));
    const popup = c.req.query("popup") === "1";
    const redirectUri = config.redirectUri?.trim() ||
      `${getRequestOrigin(c)}/api/auth/google/callback`;

    const oauthToken = await signPayload(
      {
        typ: "oauth",
        state,
        codeVerifier,
        returnTo,
        ...(popup ? { popup: true } : {}),
        exp: Date.now() + OAUTH_TTL_SEC * 1000,
      } satisfies OAuthStatePayload,
      secret,
    );

    setCookie(c, OAUTH_COOKIE, oauthToken, {
      httpOnly: true,
      sameSite: "Lax",
      secure: isSecureRequest(c),
      path: "/",
      maxAge: OAUTH_TTL_SEC,
    });

    const params = new URLSearchParams({
      client_id: config.googleClientId!.trim(),
      redirect_uri: redirectUri,
      response_type: "code",
      scope: "openid email profile",
      state,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      prompt: "select_account",
    });

    return c.redirect(
      `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`,
    );
  });

  app.get("/google/callback", async (c) => {
    if (!isConfigured) {
      return c.json({ error: "Google OAuth is not configured" }, 503);
    }

    const secret = resolveSigningSecret(c, config);
    if (!secret) {
      return c.json({ error: "NANOTIME_AUTH_SECRET is not configured" }, 503);
    }

    const oauthCookie = getCookie(c, OAUTH_COOKIE);
    deleteCookie(c, OAUTH_COOKIE, { path: "/" });

    const saved = await verifyPayload<OAuthStatePayload>(oauthCookie, secret);
    const validSaved = saved?.typ === "oauth" ? saved : null;
    const respondError = (errCode: string) => {
      if (validSaved?.popup) {
        return new Response(popupCloseHtml(validSaved.returnTo, errCode), {
          status: 200,
          headers: POPUP_HEADERS,
        });
      }
      return c.redirect(`/?auth_error=${encodeURIComponent(errCode)}`);
    };

    const errParam = c.req.query("error");
    if (errParam) {
      return respondError(errParam);
    }

    const code = c.req.query("code");
    const state = c.req.query("state");
    if (!code || !state || !validSaved || validSaved.state !== state) {
      return respondError("invalid_state");
    }

    const redirectUri = config.redirectUri?.trim() ||
      `${getRequestOrigin(c)}/api/auth/google/callback`;

    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: config.googleClientId!.trim(),
        client_secret: config.googleClientSecret!.trim(),
        redirect_uri: redirectUri,
        grant_type: "authorization_code",
        code_verifier: validSaved.codeVerifier,
      }),
    });

    if (!tokenRes.ok) {
      return respondError("token_exchange_failed");
    }

    const tokenJson = (await tokenRes.json()) as { access_token?: string };
    if (!tokenJson.access_token) {
      return respondError("missing_access_token");
    }

    const userRes = await fetch(
      "https://openidconnect.googleapis.com/v1/userinfo",
      {
        headers: { authorization: `Bearer ${tokenJson.access_token}` },
      },
    );
    if (!userRes.ok) {
      return respondError("userinfo_failed");
    }

    const profile = (await userRes.json()) as {
      sub?: string;
      email?: string;
      email_verified?: boolean;
      name?: string;
      picture?: string;
    };

    if (!profile.sub || !profile.email || profile.email_verified !== true) {
      return respondError("unverified_email");
    }

    const picture = await replicateAvatarToR2(profile.picture, profile.email, r2);

    const sessionToken = await signPayload(
      {
        typ: "session",
        sub: profile.sub,
        email: profile.email,
        name: profile.name || profile.email,
        ...(picture ? { picture } : {}),
        exp: Date.now() + SESSION_TTL_SEC * 1000,
      } satisfies SessionTokenPayload,
      secret,
    );

    setCookie(c, SESSION_COOKIE, sessionToken, {
      httpOnly: true,
      sameSite: "Lax",
      secure: isSecureRequest(c),
      path: "/",
      maxAge: SESSION_TTL_SEC,
    });

    if (validSaved.popup) {
      return new Response(popupCloseHtml(validSaved.returnTo), {
        status: 200,
        headers: POPUP_HEADERS,
      });
    }
    return c.redirect(safeReturnTo(validSaved.returnTo));
  });

  app.post("/logout", (c) => {
    assertSameOriginMutation(c, { requireJson: false });
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
    return c.json({ ok: true });
  });

  return app;
};
