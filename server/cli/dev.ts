#!/usr/bin/env node
import { spawn, type ChildProcess } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveWranglerCmd, wranglerEnv } from "./remote_cf.ts";

const cliDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(cliDir, "../..");
const serverDir = resolve(repoRoot, "server");
const appDir = resolve(repoRoot, "app");
const viteBin = resolve(appDir, "node_modules/.bin/vite");

const HELP = `Usage: nt dev [options]

Start local Nanotime development servers (API + Vite app by default).

Options:
  --server    Only start the Node API server (port 8000)
  --app       Only start the Vite frontend dev server (port 5173)
  --cf        Build app and run Cloudflare Workers dev (wrangler dev)
  --preview   Serve the built app (port 4173) and API without watch mode.
              Use npm run preview to build first. PREVIEW_PORT overrides 4173.
  -h, --help  Show this help
`;

const args = process.argv.slice(2);
let onlyServer = false;
let onlyApp = false;
let cfMode = false;
let previewMode = false;

for (const a of args) {
  if (a === "-h" || a === "--help") {
    console.log(HELP);
    process.exit(0);
  } else if (a === "--server") {
    onlyServer = true;
  } else if (a === "--app") {
    onlyApp = true;
  } else if (a === "--preview") {
    previewMode = true;
  } else if (a === "--cf") {
    cfMode = true;
  } else {
    console.error(`Unknown option: ${a}\n\n${HELP}`);
    process.exit(1);
  }
}

if (cfMode && previewMode) {
  console.error("--cf and --preview cannot be combined");
  process.exit(1);
}

const children: ChildProcess[] = [];
let shuttingDown = false;

const shutdown = (code = 0) => {
  if (shuttingDown) return;
  shuttingDown = true;
  const running = children.filter((child) =>
    child.pid && child.exitCode === null && child.signalCode === null
  );
  const closed = running.map((child) => new Promise<void>((resolve) => {
    child.once("close", () => resolve());
    child.kill("SIGTERM");
  }));
  const timeout = setTimeout(() => {
    for (const child of running) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
    process.exit(code);
  }, 5000);
  timeout.unref();
  void Promise.all(closed).then(() => {
    clearTimeout(timeout);
    process.exit(code);
  });
};

process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));

const start = (
  cmd: string,
  cmdArgs: string[],
  cwd: string,
  label: string,
  env: NodeJS.ProcessEnv = process.env,
): ChildProcess => {
  const child = spawn(cmd, cmdArgs, {
    cwd,
    stdio: "inherit",
    env,
  });
  children.push(child);
  child.on("error", (err) => {
    console.error(`[nt dev] Could not start ${label}: ${err.message}`);
    shutdown(1);
  });
  child.on("exit", (code, signal) => {
    if (!shuttingDown) {
      if (code && code !== 0) {
        console.error(`[nt dev] ${label} exited with code ${code}`);
      } else if (signal) {
        console.error(`[nt dev] ${label} killed by ${signal}`);
      }
      shutdown(code ?? 0);
    }
  });
  return child;
};

if (cfMode) {
  const build = spawn(viteBin, ["build"], { cwd: appDir, stdio: "inherit" });
  build.on("exit", (code) => {
    if (code !== 0) process.exit(code ?? 1);
    const w = resolveWranglerCmd(["dev"]);
    start(w.cmd, w.args, repoRoot, "wrangler", wranglerEnv());
  });
} else {
  const runServer = onlyServer || !onlyApp;
  const runApp = onlyApp || !onlyServer;
  const apiPort = process.env.T0_PORT ?? process.env.PORT ?? "8000";
  const env = previewMode
    ? {
      ...process.env,
      NODE_ENV: "production",
      T0_HOSTNAME: process.env.T0_HOSTNAME ?? process.env.HOST ?? "127.0.0.1",
      VITE_API_PROXY: runServer
        ? `http://127.0.0.1:${apiPort}`
        : process.env.VITE_API_PROXY ?? `http://127.0.0.1:${apiPort}`,
    }
    : process.env;

  if (runServer) {
    start(
      process.execPath,
      ["--env-file-if-exists=../.env", ...(previewMode ? [] : ["--watch"]), "main.ts"],
      serverDir,
      "server",
      env,
    );
  }
  if (runApp) {
    start(viteBin, previewMode
      ? ["preview", "--host", "127.0.0.1", "--port", process.env.PREVIEW_PORT ?? "4173", "--strictPort"]
      : [], appDir, "app", env);
  }
}
