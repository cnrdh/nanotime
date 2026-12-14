import "../helpers/temporal_polyfill.ts";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  applyEnvSelection,
  type CliEnv,
  DEFAULT_REMOTE_ORIGIN,
  matchEnvArg,
  REPO_ROOT,
} from "./remote_cf.ts";

export const HELP = `Usage: nt emit poll --env=production [options]

Trigger the Worker /api/admin/poll endpoint to pull new Emit incidents into D1 + R2.
Defaults to production (${DEFAULT_REMOTE_ORIGIN}/api/admin/poll).

Options:
  --env <env>          Target environment: production (default here) | local (http://localhost:8787)
  --url <url>          Override poll endpoint URL (env: POLL_URL)
  --race <id>          Only poll a specific race ID (alias: --race-id, env: POLL_RACE_ID)
  --secret <token>     Bearer secret (env: NANOTIME_POLL_SECRET or .env)
  --interval-ms <ms>   Poll interval in ms (default: 3000, env: POLL_INTERVAL_MS)
  --once               Run a single poll cycle and exit
  -h, --help           Show this help
`;

const readRawEnvSecret = (): string => {
  try {
    const envPath = existsSync(".env") ? ".env" : resolve(REPO_ROOT, ".env");
    if (!existsSync(envPath)) return "";
    const line = readFileSync(envPath, "utf8")
      .split(/\r?\n/)
      .find((l) => l.startsWith("NANOTIME_POLL_SECRET="));
    if (!line) return "";
    let val = line.slice("NANOTIME_POLL_SECRET=".length).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    return val;
  } catch {
    return "";
  }
};

export interface RemotePollOpts {
  url: string;
  secret: string;
  raceId: string;
  intervalMs: number;
  once: boolean;
  help: boolean;
}

export const parseRemotePollArgs = (
  argv: string[],
  env: Record<string, string | undefined> = process.env,
): RemotePollOpts => {
  let envSel: CliEnv | undefined;
  let explicitUrl = false;
  const out: RemotePollOpts = {
    url: env.POLL_URL?.trim() || `${DEFAULT_REMOTE_ORIGIN}/api/admin/poll`,
    secret: readRawEnvSecret() || env.NANOTIME_POLL_SECRET?.trim() || "",
    raceId: env.POLL_RACE_ID?.trim() || "",
    intervalMs: Number(env.POLL_INTERVAL_MS || "3000"),
    once: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const envMatch = matchEnvArg(argv, i);
    if (envMatch) {
      envSel = applyEnvSelection(envSel, envMatch.env);
      i += envMatch.consumed - 1;
      continue;
    }
    if (arg === "-h" || arg === "--help") {
      out.help = true;
      return out;
    } else if (arg === "--remote") {
      envSel = applyEnvSelection(envSel, "production");
    } else if (arg === "--local") {
      envSel = applyEnvSelection(envSel, "local");
    } else if (arg === "--url" && argv[i + 1]) {
      out.url = argv[++i];
      explicitUrl = true;
    } else if (arg === "--secret" && argv[i + 1]) {
      out.secret = argv[++i];
    } else if ((arg === "--race" || arg === "--race-id") && argv[i + 1]) {
      out.raceId = argv[++i];
    } else if (arg === "--interval-ms" && argv[i + 1]) {
      out.intervalMs = Math.max(500, Number(argv[++i]) || 3000);
    } else if (arg === "--once") {
      out.once = true;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (envSel === "local" && !explicitUrl) {
    out.url = "http://localhost:8787/api/admin/poll";
  }

  return out;
};

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(t);
      resolve();
    }, { once: true });
  });

const main = async () => {
  const cfg = parseRemotePollArgs(process.argv.slice(2));
  if (cfg.help) {
    console.log(HELP);
    process.exit(0);
  }
  const target = new URL(cfg.url);
  if (cfg.raceId) target.searchParams.set("raceId", cfg.raceId);

  const ac = new AbortController();
  const stop = () => ac.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  console.log(
    `Polling ${target.toString()} every ${cfg.intervalMs}ms${cfg.once ? " (once)" : ""} (Ctrl+C to stop)`,
  );

  let tick = 0;
  while (!ac.signal.aborted) {
    tick++;
    const headers: Record<string, string> = {};
    if (cfg.secret) headers["Authorization"] = `Bearer ${cfg.secret}`;

    try {
      const res = await fetch(target, {
        method: "POST",
        headers,
        signal: ac.signal,
      });
      const text = await res.text();
      if (!res.ok) {
        console.error(`[${new Date().toISOString()}] HTTP ${res.status}: ${text}`);
      } else {
        const data = JSON.parse(text) as {
          polledAt: string;
          races: {
            raceId: string;
            name: string;
            fetched: number;
            inserted: number;
            errors: string[];
          }[];
        };
        const totalInserted = data.races.reduce((s, r) => s + r.inserted, 0);
        const totalErrors = data.races.reduce((s, r) => s + r.errors.length, 0);
        if (tick === 1 || totalInserted > 0 || totalErrors > 0 || cfg.once) {
          const summary = data.races
            .map((r) => `${r.name}: +${r.inserted}/${r.fetched}${r.errors.length ? ` err=${r.errors.join(";")}` : ""}`)
            .join(" | ") || "no active races";
          console.log(`[${data.polledAt}] ${summary}`);
        }
      }
    } catch (err) {
      if (!ac.signal.aborted) {
        console.error(
          `[${new Date().toISOString()}] poll error:`,
          err instanceof Error ? err.message : String(err),
        );
      }
    }

    if (cfg.once || ac.signal.aborted) break;
    await sleep(cfg.intervalMs, ac.signal);
  }
};

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await main();
}
