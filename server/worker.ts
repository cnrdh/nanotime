import "./helpers/temporal_polyfill.ts";
import { type Context, Hono } from "hono";
import { createNanotimeApi } from "./api/api.ts";
import {
  type AuthConfig,
  isValidRaceId,
  isValidRawEmitChunkName,
  isValidSignalChunkName,
  timingSafeEqualStr,
} from "./api/auth.ts";
import { createEmitIngestApi } from "./api/emit_ingest.ts";
import { createRaceTimingLock } from "./api/race_timing_lock.ts";
import { type D1DatabaseLike, D1Storage } from "./storage/d1.ts";
import {
  type R2BucketLike,
  serveR2RawEmitChunk,
  serveR2SignalChunk,
  serveR2Snapshot,
} from "./storage/r2_snapshots.ts";
import { LiveEventBus } from "./timing/live_bus.ts";

export interface WorkerEnv {
  DB: D1DatabaseLike;
  R2?: R2BucketLike;
  NANOTIME_POLL_SECRET?: string;
  NANOTIME_AUTH_SECRET?: string;
  NANOTIME_AUTH_REDIRECT_URI?: string;
  NANOTIME_ADMIN_EMAILS?: string;
  NANOTIME_OPERATOR_EMAILS?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  ASSETS?: {
    fetch(request: Request): Promise<Response>;
  };
}

const isAuthorizedPollRequest = (
  request: Request,
  env: WorkerEnv,
): { ok: true } | { ok: false; status: 401 | 503; message: string } => {
  const configuredSecret = env.NANOTIME_POLL_SECRET?.trim();
  if (!configuredSecret) {
    return {
      ok: false,
      status: 503,
      message: "NANOTIME_POLL_SECRET is not configured on Worker",
    };
  }

  const authHeader = request.headers.get("authorization") ?? "";
  const bearer = authHeader.toLowerCase().startsWith("bearer ")
    ? authHeader.slice(7).trim()
    : "";
  const headerSecret = request.headers.get("x-poll-secret")?.trim() ?? "";
  const provided = bearer || headerSecret;

  if (!provided || !timingSafeEqualStr(provided, configuredSecret)) {
    return { ok: false, status: 401, message: "Unauthorized" };
  }
  return { ok: true };
};

export default {
  async fetch(
    request: Request,
    env: WorkerEnv,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
      const storage = new D1Storage(env.DB, { batchChunkSize: 200 });
      const bus = new LiveEventBus();
      const authConfig: AuthConfig = {
        googleClientId: env.GOOGLE_CLIENT_ID,
        googleClientSecret: env.GOOGLE_CLIENT_SECRET,
        authSecret: env.NANOTIME_AUTH_SECRET,
        redirectUri: env.NANOTIME_AUTH_REDIRECT_URI,
        adminEmails: env.NANOTIME_ADMIN_EMAILS,
        operatorEmails: env.NANOTIME_OPERATOR_EMAILS,
        pollSecret: env.NANOTIME_POLL_SECRET,
      };
      const api = createNanotimeApi(storage, bus, authConfig, env.R2, createRaceTimingLock(env.DB));
      const root = new Hono();

      // Serve per-race snapshots directly from R2 when available (0 D1 reads)
      if (env.R2) {
        const hasSessionCookie = (c: Context): boolean =>
          Boolean(c.req.header("cookie")?.includes("nanotime_session="));
        const isOperatorQuery = (c: Context): boolean => {
          const op = c.req.query("operator");
          return op === "1" || op === "true";
        };
        const rejectUnauthBypass = (c: Context): Response | null => {
          if (env.NANOTIME_AUTH_SECRET && !hasSessionCookie(c)) {
            return c.json({ ok: false, error: "Authentication required" }, 401);
          }
          return null;
        };
        root.get("/api/race/:id/signal/:name", async (c, next) => {
          if (isOperatorQuery(c)) {
            const rejected = rejectUnauthBypass(c);
            return rejected ?? await next();
          }
          const id = c.req.param("id");
          const name = c.req.param("name");
          if (!isValidRaceId(id) || !isValidSignalChunkName(name)) {
            return c.json({ error: "Signal chunk not found" }, 404);
          }
          const hit = await serveR2SignalChunk(env.R2, id, name);
          // Do not fall through to full D1 rebuild on R2 miss (prevents unauthenticated DoS)
          return hit ?? c.json({ error: "Signal chunk not found" }, 404);
        });
        root.get("/api/race/:id/raw/emit/:name", async (c, next) => {
          if (isOperatorQuery(c)) {
            const rejected = rejectUnauthBypass(c);
            return rejected ?? await next();
          }
          const id = c.req.param("id");
          const name = c.req.param("name");
          if (!isValidRaceId(id) || !isValidRawEmitChunkName(name)) {
            return c.json({ error: "Raw Emit chunk not found" }, 404);
          }
          const hit = await serveR2RawEmitChunk(env.R2, id, name);
          return hit ?? c.json({ error: "Raw Emit chunk not found" }, 404);
        });
        root.get("/api/race/:id", async (c, next) => {
          const id = c.req.param("id");
          if (id === "list") return await next();
          if (!isValidRaceId(id)) return c.json({ error: "Invalid race ID" }, 400);
          const hit = await serveR2Snapshot(c, env.R2, id, "meta");
          return hit ?? await next();
        });
        root.get("/api/athletes/:raceid", async (c, next) => {
          const id = c.req.param("raceid");
          if (!isValidRaceId(id)) return c.json({ error: "Invalid race ID" }, 400);
          const hit = await serveR2Snapshot(c, env.R2, id, "startlist");
          return hit ?? await next();
        });
        root.get("/api/times/:raceid", async (c, next) => {
          const id = c.req.param("raceid");
          if (!isValidRaceId(id)) return c.json({ error: "Invalid race ID" }, 400);
          if (isOperatorQuery(c)) {
            const rejected = rejectUnauthBypass(c);
            return rejected ?? await next();
          }
          if (c.req.query("athlete")) return await next();
          const hit = await serveR2Snapshot(c, env.R2, id, "times");
          return hit ?? await next();
        });
        root.get("/api/live/:id/snapshot", async (c, next) => {
          if (isOperatorQuery(c)) {
            const rejected = rejectUnauthBypass(c);
            return rejected ?? await next();
          }
          const id = c.req.param("id");
          if (!isValidRaceId(id)) return c.json({ error: "Invalid race ID" }, 400);
          const hit = await serveR2Snapshot(c, env.R2, id, "live");
          return hit ?? await next();
        });
      }

      root.route(
        "/api/admin/emit",
        createEmitIngestApi(storage, env.DB, env.R2, (req) => isAuthorizedPollRequest(req, env)),
      );

      root.route("/api", api);
      return await root.fetch(request, env, ctx);
    }

    if (env.ASSETS) {
      const assetRes = await env.ASSETS.fetch(request);
      if (
        request.method === "GET" &&
        url.hostname === "nanotime.app"
      ) {
        const raceMatch = url.pathname.match(
          /^\/race\/([a-zA-Z0-9_-]+)(?:\/([a-zA-Z0-9_-]+))?\/?$/,
        );
        if (raceMatch && raceMatch[1] !== "new") {
          const [, raceId] = raceMatch;
          const headers = new Headers(assetRes.headers);
          const base = `https://r2.nanotime.app/v0/race/${raceId}`;
          const preloads = [
            `<${base}/meta.json>; rel=preload; as=fetch; crossorigin=anonymous`,
            `<${base}/startlist.ndjson>; rel=preload; as=fetch; crossorigin=anonymous`,
          ];
          for (const link of preloads) {
            headers.append("Link", link);
          }
          return new Response(assetRes.body, {
            status: assetRes.status,
            statusText: assetRes.statusText,
            headers,
          });
        }
      }
      return assetRes;
    }
    return new Response("Not Found", { status: 404 });
  },

};
