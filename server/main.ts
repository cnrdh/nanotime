import "./helpers/temporal_polyfill.ts";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { createNanotimeApi } from "./api/api.ts";
import { createStorage, type StorageKind } from "./storage/factory.ts";
import { LiveEventBus } from "./timing/live_bus.ts";

const resolveStorageKind = (raw: string | undefined): StorageKind => {
  if (raw === "sqlite" || raw === "memory" || raw === "deno-kv" || raw === "both") {
    return raw;
  }
  return "sqlite";
};

const env = typeof process !== "undefined" ? process.env : {};
const storageKind = resolveStorageKind(env.T0_STORAGE);
const kvPath = env.T0_KV_PATH;
const sqlitePath = env.T0_SQLITE_PATH;
const portEnv = env.T0_PORT ?? env.PORT;
const port = portEnv !== undefined ? Number(portEnv) : 8000;
const hostname = env.T0_HOSTNAME ?? env.HOST;

const storage = await createStorage({
  kind: storageKind,
  kvPath,
  sqlitePath: sqlitePath ?? (storageKind === "sqlite" || storageKind === "both" ? "./t0.db" : undefined),
});

const bus = new LiveEventBus();
const api = createNanotimeApi(storage, bus, {
  googleClientId: env.GOOGLE_CLIENT_ID,
  googleClientSecret: env.GOOGLE_CLIENT_SECRET,
  authSecret: env.NANOTIME_AUTH_SECRET,
  redirectUri: env.NANOTIME_AUTH_REDIRECT_URI,
  adminEmails: env.NANOTIME_ADMIN_EMAILS,
  operatorEmails: env.NANOTIME_OPERATOR_EMAILS,
});
const root = new Hono();
root.route("/api", api);
root.route("/", api);

const resolvedPort = Number.isFinite(port) ? port : 8000;
const server = serve(
  {
    fetch: root.fetch,
    port: resolvedPort,
    ...(hostname ? { hostname } : {}),
  },
  (info) => {
    console.log(
      `Nanotime server listening on http://${info.address === "::" ? "localhost" : info.address}:${info.port} (storage: ${storageKind})`,
    );
  },
);

let shuttingDown = false;
const shutdown = () => {
  if (shuttingDown) return;
  shuttingDown = true;
  server.close(async () => {
    try {
      await storage.close();
    } finally {
      process.exit(0);
    }
  });
};

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, shutdown);
}
