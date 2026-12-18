import "./helpers/temporal_polyfill.ts";
import { type Context, Hono } from "hono";
import { cors } from "hono/cors";
import { createNanotimeApi } from "./api/api.ts";
import {
  assertSameOriginMutation,
  type AuthConfig,
  isValidRaceId,
  isValidRawEmitChunkName,
  isValidSignalChunkName,
  readJsonBodyBounded,
  readSessionUser,
  timingSafeEqualStr,
} from "./api/auth.ts";
import { pollRacesOnce } from "./ingest/emit/sync_race.ts";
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
): { ok: true } | { ok: false; status: number; message: string } => {
  const configuredSecret = env.NANOTIME_POLL_SECRET?.trim();
  const hostname = new URL(request.url).hostname;
  const isLocal = hostname === "localhost" || hostname === "127.0.0.1";

  if (!configuredSecret) {
    if (isLocal) return { ok: true };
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
      const storage = new D1Storage(env.DB);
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
      const api = createNanotimeApi(storage, bus, authConfig, env.R2);
      const root = new Hono();
      root.use("/api/*", cors());

      // Serve per-race snapshots directly from R2 when available (0 D1 reads)
      if (env.R2) {
        const isOperatorBypass = (c: Context): boolean => {
          const op = c.req.query("operator");
          return op === "1" || op === "true";
        };
        root.get("/api/race/:id/signal/:name", async (c, next) => {
          if (isOperatorBypass(c)) return await next();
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
          if (isOperatorBypass(c)) return await next();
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
          if (c.req.query("athlete") || isOperatorBypass(c)) return await next();
          const hit = await serveR2Snapshot(c, env.R2, id, "times");
          return hit ?? await next();
        });
        root.get("/api/live/:id/snapshot", async (c, next) => {
          if (isOperatorBypass(c)) return await next();
          const id = c.req.param("id");
          if (!isValidRaceId(id)) return c.json({ error: "Invalid race ID" }, 400);
          const hit = await serveR2Snapshot(c, env.R2, id, "live");
          return hit ?? await next();
        });
      }

      const handleAdminPoll = async (c: Context) => {
        const sessionUser = await readSessionUser(c, authConfig, storage);
        if (sessionUser?.role === "admin") {
          assertSameOriginMutation(c, { requireJson: false });
        } else {
          const auth = isAuthorizedPollRequest(c.req.raw, env);
          if (!auth.ok) {
            return c.json({ ok: false, error: auth.message }, auth.status as 401 | 503);
          }
        }

        let raceId = c.req.query("raceId")?.trim() ||
          c.req.query("race_id")?.trim() ||
          undefined;
        if (!raceId && (c.req.header("content-type") ?? "").toLowerCase().includes("application/json")) {
          const body = await readJsonBodyBounded<{ raceId?: string }>(c, 4096);
          if (typeof body?.raceId === "string" && body.raceId.trim()) {
            raceId = body.raceId.trim();
          }
        }
        if (raceId && !isValidRaceId(raceId)) {
          return c.json({ ok: false, error: "Invalid race ID" }, 400);
        }

        const forcePublishAll = c.req.query("full") === "1" ||
          c.req.query("full") === "true";
        const races = await pollRacesOnce(storage, raceId, {
          r2: env.R2,
          forcePublishAll,
        });
        return c.json({
          ok: true,
          polledAt: Temporal.Now.instant().toString(),
          races,
        });
      };

      root.post("/api/admin/poll", (c) => handleAdminPoll(c));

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

  async scheduled(
    _controller: ScheduledController,
    env: WorkerEnv,
    _ctx: ExecutionContext,
  ): Promise<void> {
    const storage = new D1Storage(env.DB);
    try {
      await pollRacesOnce(storage, undefined, { r2: env.R2 });
    } finally {
      await storage.close();
    }
  },
};
