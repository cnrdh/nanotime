import "./helpers/temporal_polyfill.ts";
import { type Context, Hono } from "hono";
import { cors } from "hono/cors";
import { createNanotimeApi } from "./api/api.ts";
import {
  assertSameOriginMutation,
  type AuthConfig,
  isRacePublic,
  isValidRaceId,
  isValidRawEmitChunkName,
  isValidSignalChunkName,
  readJsonBodyBounded,
  readSessionUser,
  timingSafeEqualStr,
} from "./api/auth.ts";
import { FetchEmitTransport, pollEmitIncidents } from "./ingest/emit/poller.ts";
import { type D1DatabaseLike, D1Storage } from "./storage/d1.ts";
import {
  publishRaceSnapshots,
  type R2BucketLike,
  serveR2RawEmitChunk,
  serveR2SignalChunk,
  serveR2Snapshot,
} from "./storage/r2_snapshots.ts";
import { appendLiveSignalChunk } from "./storage/signal_chunks.ts";
import {
  buildTagBearerLookup,
  emitTimerSerials,
  processIncidentIntoSignals,
} from "./timing/engine.ts";
import { LiveEventBus } from "./timing/live_bus.ts";
import type { RaceSignalEvent } from "./timing/signal_event.ts";
import { matchStartGateSignalsBatch } from "./timing/start_gate.ts";
import type { Race } from "./types.ts";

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

interface PollRaceSummary {
  raceId: string;
  name: string;
  serials: number[];
  pages: number;
  fetched: number;
  inserted: number;
  errors: string[];
}

const findTodaysActiveRaces = async (
  storage: D1Storage,
  nowInstant: Temporal.Instant = Temporal.Now.instant(),
): Promise<Race[]> => {
  const races = await storage.listRaces({ limit: 200, reverse: true });
  const active: Race[] = [];
  for (const race of races) {
    const tz = race.active?.timeZone || "Europe/Oslo";
    try {
      const today = nowInstant.toZonedDateTimeISO(tz).toPlainDate();
      const fromDate = Temporal.ZonedDateTime.from(race.active.from)
        .toPlainDate();
      const untilDate = Temporal.ZonedDateTime.from(
        race.active.until as string | Temporal.ZonedDateTime,
      ).toPlainDate();
      if (
        Temporal.PlainDate.compare(today, fromDate) >= 0 &&
        Temporal.PlainDate.compare(today, untilDate) <= 0
      ) {
        active.push(race);
      }
    } catch {
      // Skip races with unparseable active dates
    }
  }
  return active;
};

const pollRacesOnce = async (
  storage: D1Storage,
  raceId?: string,
  r2?: R2BucketLike,
  forcePublishAll = false,
): Promise<PollRaceSummary[]> => {
  let targetRaces: Race[];
  if (raceId) {
    const race = await storage.getRace(raceId);
    targetRaces = race ? [race] : [];
  } else {
    targetRaces = await findTodaysActiveRaces(storage);
  }

  const summaries: PollRaceSummary[] = [];

  for (const race of targetRaces) {
    const serials = emitTimerSerials(race);
    if (serials.length === 0) {
      summaries.push({
        raceId: race.id,
        name: race.name,
        serials: [],
        pages: 0,
        fetched: 0,
        inserted: 0,
        errors: [],
      });
      continue;
    }

    const tagBearers = await buildTagBearerLookup(storage, race.id);
    let signalChain: Promise<void> = Promise.resolve();
    const enqueueSignalWork = (fn: () => Promise<void>): Promise<void> => {
      const next = signalChain.then(fn, fn);
      signalChain = next.catch(() => {});
      return next;
    };

    let pages = 0;
    let fetched = 0;
    let inserted = 0;
    const errors: string[] = [];
    const newRawLines: string[] = [];
    const newSignalEvents: RaceSignalEvent[] = [];
    let raceMinDate: string | undefined;
    try {
      const tz = race.active?.timeZone || "Europe/Oslo";
      if (race.active?.from) {
        raceMinDate = Temporal.ZonedDateTime.from(String(race.active.from))
          .withTimeZone(tz)
          .toPlainDate()
          .toString();
      }
    } catch {
      // ignore unparseable race.active.from
    }

    const emitTransport = new FetchEmitTransport((input, init) => {
      const timeoutSignal = AbortSignal.timeout(5000);
      const signal = init?.signal
        ? AbortSignal.any([init.signal, timeoutSignal])
        : timeoutSignal;
      return fetch(input, { ...init, signal });
    });

    const settled = await Promise.allSettled(
      serials.map((serial) =>
        pollEmitIncidents({
          serial,
          storage,
          transport: emitTransport,
          from: raceMinDate,
          once: true,
          maxPages: 10,
          onError: (err) => {
            errors.push(err instanceof Error ? err.message : String(err));
          },
          onIncident: ({ incident, inserted: incidentInserted }) =>
            enqueueSignalWork(async () => {
              const outcome = await processIncidentIntoSignals({
                race,
                incident,
                storage,
                tagBearers,
              });
              if (
                incidentInserted &&
                outcome.kind !== "ignored" &&
                incident.OriginalMessage?.trim()
              ) {
                newRawLines.push(incident.OriginalMessage.trim());
              }
              if (outcome.kind === "gate" && outcome.inserted) {
                const batch = await matchStartGateSignalsBatch({
                  race,
                  storage,
                  signals: [outcome.signal],
                });
                for (const item of batch.results) {
                  if (
                    item.outcome.status === "matched" &&
                    item.outcome.starter
                  ) {
                    const updatedStarter = item.outcome.starter;
                    if (item.outcome.startEvent) {
                      newSignalEvents.push(item.outcome.startEvent);
                    }
                    for (const tag of new Set(updatedStarter.tags ?? [])) {
                      const list = tagBearers.get(String(tag));
                      if (list) {
                        const idx = list.findIndex(
                          (a) => a.id === updatedStarter.id,
                        );
                        if (idx >= 0) list[idx] = updatedStarter;
                      }
                    }
                  }
                }
              }
            }),
        })
      ),
    );

    await signalChain;

    for (const outcome of settled) {
      if (outcome.status === "fulfilled") {
        pages += outcome.value.successfulPages;
        fetched += outcome.value.incidentsSeen;
        inserted += outcome.value.incidentsInserted;
      } else {
        errors.push(
          outcome.reason instanceof Error
            ? outcome.reason.message
            : String(outcome.reason),
        );
      }
    }

    if (r2 && isRacePublic(race)) {
      if (forcePublishAll) {
        await publishRaceSnapshots(race, storage, r2, {
          only: ["signal", "meta", "startlist", "times", "live"],
        });
      } else if (
        newRawLines.length > 0 ||
        newSignalEvents.length > 0 ||
        inserted > 0
      ) {
        if (newRawLines.length > 0 || newSignalEvents.length > 0) {
          const appended = await appendLiveSignalChunk(
            race,
            { rawEmitLines: newRawLines, events: newSignalEvents },
            storage,
            r2,
          );
          await publishRaceSnapshots(race, storage, r2, {
            only: appended ? ["meta", "times"] : ["times"],
            persistManifest: false,
          });
        } else {
          await publishRaceSnapshots(race, storage, r2, {
            only: ["times"],
            persistManifest: false,
          });
        }
      }
    }

    summaries.push({
      raceId: race.id,
      name: race.name,
      serials,
      pages,
      fetched,
      inserted,
      errors,
    });
  }

  return summaries;
};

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
      };
      const api = createNanotimeApi(storage, bus, authConfig, env.R2);
      const root = new Hono();
      root.use("/api/*", cors());

      // Serve per-race snapshots directly from R2 when available (0 D1 reads)
      if (env.R2) {
        root.get("/api/race/:id/signal/:name", async (c) => {
          const id = c.req.param("id");
          const name = c.req.param("name");
          if (!isValidRaceId(id) || !isValidSignalChunkName(name)) {
            return c.json({ error: "Signal chunk not found" }, 404);
          }
          const hit = await serveR2SignalChunk(env.R2, id, name);
          // Do not fall through to full D1 rebuild on R2 miss (prevents unauthenticated DoS)
          return hit ?? c.json({ error: "Signal chunk not found" }, 404);
        });
        root.get("/api/race/:id/raw/emit/:name", async (c) => {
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
          if (c.req.query("athlete")) return await next();
          const hit = await serveR2Snapshot(c, env.R2, id, "times");
          return hit ?? await next();
        });
        root.get("/api/live/:id/snapshot", async (c, next) => {
          const id = c.req.param("id");
          if (!isValidRaceId(id)) return c.json({ error: "Invalid race ID" }, 400);
          const hit = await serveR2Snapshot(c, env.R2, id, "live");
          return hit ?? await next();
        });
      }

      const handleSync = async (
        c: Context,
        explicitRaceId?: string,
      ) => {
        const sessionUser = await readSessionUser(c, authConfig, storage);
        if (sessionUser?.canPoll) {
          assertSameOriginMutation(c, { requireJson: false });
        } else {
          const auth = isAuthorizedPollRequest(c.req.raw, env);
          if (!auth.ok) {
            return c.json({ ok: false, error: auth.message }, auth.status as 401 | 503);
          }
        }

        let raceId = explicitRaceId?.trim() ||
          c.req.query("raceId")?.trim() ||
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
        const races = await pollRacesOnce(
          storage,
          raceId,
          env.R2,
          forcePublishAll,
        );
        return c.json({
          ok: true,
          polledAt: Temporal.Now.instant().toString(),
          races,
        });
      };

      root.post("/api/race/:id/sync", (c) => handleSync(c, c.req.param("id")));
      root.post("/api/admin/poll", (c) => handleSync(c));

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
      await pollRacesOnce(storage, undefined, env.R2);
    } finally {
      await storage.close();
    }
  },
};
