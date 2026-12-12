import "../helpers/temporal_polyfill.ts";
import { existsSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const readRawEnvSecret = (): string => {
  try {
    if (!existsSync(".env")) return "";
    const line = readFileSync(".env", "utf8")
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

const parseArgs = (argv: string[]) => {
  const out = {
    url: process.env.POLL_URL?.trim() || "http://localhost:8787/api/admin/poll",
    secret: readRawEnvSecret() || process.env.NANOTIME_POLL_SECRET?.trim() || "",
    raceId: process.env.POLL_RACE_ID?.trim() || "",
    intervalMs: Number(process.env.POLL_INTERVAL_MS || "3000"),
    once: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--url" && argv[i + 1]) out.url = argv[++i];
    else if (arg === "--secret" && argv[i + 1]) out.secret = argv[++i];
    else if (arg === "--race-id" && argv[i + 1]) out.raceId = argv[++i];
    else if (arg === "--interval-ms" && argv[i + 1]) {
      out.intervalMs = Math.max(500, Number(argv[++i]) || 3000);
    } else if (arg === "--once") out.once = true;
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
  const cfg = parseArgs(process.argv.slice(2));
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

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await main();
}
