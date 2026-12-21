import "./helpers/temporal_polyfill.ts";
import { type Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { createNanotimeApi } from "./api/api.ts";
import {
  assertSameOriginWebSocketUpgrade,
  type AuthConfig,
  canOperateRace,
  hasApprovedAthleteAccess,
  isRacePublic,
  isValidRaceId,
  isValidRawEmitChunkName,
  isValidSignalChunkName,
  readSessionUser,
  timingSafeEqualStr,
} from "./api/auth.ts";
import { createEmitIngestApi } from "./api/emit_ingest.ts";
import { createRaceTimingLock } from "./api/race_timing_lock.ts";
import { getCachedRaceDualChunks } from "./api/signal_chunks_handler.ts";
import {
  HEADER_OPERATOR_LATEST_SEQ,
  HEADER_PUBLIC_LATEST_SEQ,
  HEADER_RACE_ID,
  HEADER_RACE_PUBLIC,
  HEADER_RACE_STATUS,
  HEADER_ROLE,
  NANOTIME_HEADER_PREFIX,
  type RaceDoNotification,
  type RaceLiveNotifier,
  type RaceWsRole,
} from "./durable_objects/nanotime_race.ts";
import { type D1DatabaseLike, D1Storage } from "./storage/d1.ts";
import {
  type R2BucketLike,
  serveR2RawEmitChunk,
  serveR2SignalChunk,
  serveR2Snapshot,
} from "./storage/r2_snapshots.ts";
import { getRaceLifecycleStatus } from "./storage/signal_chunks.ts";
import { LiveEventBus } from "./timing/live_bus.ts";

export interface RaceDoStubLike {
  fetch(request: Request): Promise<Response>;
  notify(event: RaceDoNotification): Promise<void>;
}

export interface RaceDoNamespaceLike {
  getByName(name: string): RaceDoStubLike;
}

export interface WorkerEnv {
  DB: D1DatabaseLike;
  R2?: R2BucketLike;
  RACE_DO?: RaceDoNamespaceLike;
  NANOTIME_POLL_SECRET?: string;
  NANOTIME_AUTH_SECRET?: string;
  NANOTIME_AUTH_REDIRECT_URI?: string;
  NANOTIME_ADMIN_EMAILS?: string;
  NANOTIME_SUPERUSER_EMAILS?: string;
  NANOTIME_OPERATOR_EMAILS?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  ASSETS?: {
    fetch(request: Request): Promise<Response>;
  };
}

export const createRaceDoNotifier = (
  raceDo?: RaceDoNamespaceLike,
): RaceLiveNotifier | undefined => {
  if (!raceDo) return undefined;
  return {
    async notify(event: RaceDoNotification): Promise<void> {
      if (!isValidRaceId(event.raceId)) return;
      await raceDo.getByName(event.raceId).notify(event);
    },
  };
};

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

export const handleWorkerFetch = async (
  request: Request,
  env: WorkerEnv,
  ctx: ExecutionContext,
): Promise<Response> => {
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
      superuserEmails: env.NANOTIME_SUPERUSER_EMAILS,
      operatorEmails: env.NANOTIME_OPERATOR_EMAILS,
      pollSecret: env.NANOTIME_POLL_SECRET,
    };
    const notifier = createRaceDoNotifier(env.RACE_DO);
    const api = createNanotimeApi(
      storage,
      bus,
      authConfig,
      env.R2,
      createRaceTimingLock(env.DB),
      notifier,
    );
    const root = new Hono();

    if (env.RACE_DO) {
      const raceDo = env.RACE_DO;
      root.get("/api/race/:id/ws", async (c) => {
        const raceId = c.req.param("id");
        if (!isValidRaceId(raceId)) {
          return c.json({ error: "Invalid race ID" }, 400);
        }

        try {
          assertSameOriginWebSocketUpgrade(c.req.raw);
        } catch (err) {
          if (err instanceof HTTPException) {
            return c.json({ error: err.message }, err.status);
          }
          throw err;
        }

        if (c.req.header("upgrade")?.toLowerCase() !== "websocket") {
          return c.json({ error: "WebSocket upgrade required" }, 426);
        }

        const race = await storage.getRace(raceId);
        if (!race) {
          return c.json({ error: "Race not found" }, 404);
        }

        const pollOk = isAuthorizedPollRequest(c.req.raw, env).ok;
        const user = await readSessionUser(c, authConfig, storage);
        const isOperator = pollOk ||
          (user ? await canOperateRace(user, race, storage) : false);
        let role: RaceWsRole = isOperator ? "operator" : "public";

        if (!isRacePublic(race) && role !== "operator") {
          if (!(await hasApprovedAthleteAccess(user, race, storage))) {
            return c.json({ error: "Race not found" }, 404);
          }
          role = "athlete";
        }

        const status = getRaceLifecycleStatus(race);
        const publicChunks = await storage.listRaceSignalChunks(raceId, 0);
        const publicLatestSeq = publicChunks.length > 0
          ? publicChunks[publicChunks.length - 1].seq
          : 0;
        let operatorLatestSeq = publicLatestSeq;

        if (
          role === "operator" &&
          (race.competition === "ideal" || !isRacePublic(race))
        ) {
          const opBuilt = await getCachedRaceDualChunks(
            race,
            storage,
            "nte0",
            race.competition === "ideal" ? "operator" : "public",
          );
          if (opBuilt.length > 0) {
            operatorLatestSeq = Math.max(
              operatorLatestSeq,
              opBuilt[opBuilt.length - 1].seq,
            );
          }
        }

        const headers = new Headers(c.req.raw.headers);
        for (const key of [...headers.keys()]) {
          if (key.toLowerCase().startsWith(NANOTIME_HEADER_PREFIX)) {
            headers.delete(key);
          }
        }
        headers.set(HEADER_RACE_ID, raceId);
        headers.set(HEADER_ROLE, role);
        headers.set(HEADER_RACE_STATUS, status);
        headers.set(HEADER_RACE_PUBLIC, isRacePublic(race) ? "true" : "false");
        headers.set(HEADER_PUBLIC_LATEST_SEQ, String(publicLatestSeq));
        headers.set(HEADER_OPERATOR_LATEST_SEQ, String(operatorLatestSeq));

        const forwarded = new Request(c.req.raw, { headers });
        return await raceDo.getByName(raceId).fetch(forwarded);
      });
    }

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
        if (hit) return hit;
        if (hasSessionCookie(c)) return await next();
        // Do not fall through to full D1 rebuild on unauthenticated R2 miss (prevents DoS)
        return c.json({ error: "Signal chunk not found" }, 404);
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
        if (hit) return hit;
        if (hasSessionCookie(c)) return await next();
        return c.json({ error: "Raw Emit chunk not found" }, 404);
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
      createEmitIngestApi(
        storage,
        env.DB,
        env.R2,
        (req) => isAuthorizedPollRequest(req, env),
        notifier,
      ),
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
          `<https://r2.nanotime.app>; rel=preconnect; crossorigin`,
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
};

export default {
  fetch: handleWorkerFetch,
};
