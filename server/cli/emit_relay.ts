import "../helpers/temporal_polyfill.ts";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DEFAULT_POLL_INTERVAL_MS, parsePollIntervalMs } from "./poll_interval.ts";
import { createPollOutput } from "./poll_output.ts";
import { readRemoteJson, remoteRetryMs, RemoteRequestError } from "./remote_http.ts";
import { applyEnvSelection, type CliEnv, DEFAULT_REMOTE_ORIGIN, matchEnvArg, REPO_ROOT } from "./remote_cf.ts";
import { EmitRelayStore } from "./emit_relay_store.ts";
import { assertEmitCursor, parseRelayAck, parseRelayPlan, type EmitRelayPlan } from "../ingest/emit/relay_protocol.ts";
import { FetchEmitTransport, pollEmitIncidents, sleep, type EmitTransport } from "../ingest/emit/poller.ts";
import { raceEmitPollScope } from "../ingest/emit/time_cursor.ts";

export const HELP = `nt emit poll --env=production [race-id] [options]

This computer GETs Emit, retains its continuation and a durable upload queue,
then POSTs new incidents to Nanotime. No empty uploads. Restarts resume locally.

Options:
  --race-id <id>       One race (default: today's active races on the target)
  --interval-ms <ms>   Wait between caught-up Emit polls (default: ${DEFAULT_POLL_INTERVAL_MS}; env: POLL_INTERVAL_MS)
  --url <url>          Ingestion endpoint (default: ${DEFAULT_REMOTE_ORIGIN}/api/admin/emit; env: POLL_URL)
  --secret <token>     Bearer credential (env: NANOTIME_POLL_SECRET)
  --state <path>       Durable local queue (default: server/emit-relay.db)
  --timeout-ms <ms>    Network request timeout (default: 60000)
  --once              Drain and stop; retry busy uploads for up to 6 minutes
  --env <env>         production | local (local Worker at http://localhost:8787)
  -h, --help          Show help

Catch-up pages drain immediately. Station configuration refreshes once per minute.
Empty Emit replies print a dot; upload failures keep their incidents on disk.
`;

export interface EmitRelayOptions {
  url: string; secret: string; raceId: string; state: string;
  intervalMs: number; timeoutMs: number; once: boolean; help: boolean;
}
export function parseEmitRelayArgs(argv: string[], env: Record<string, string | undefined> = process.env): EmitRelayOptions {
  let envSel: CliEnv | undefined;
  let explicitUrl = Boolean(env.POLL_URL?.trim());
  const out: EmitRelayOptions = {
    url: env.POLL_URL?.trim() || `${DEFAULT_REMOTE_ORIGIN}/api/admin/emit`,
    secret: env.NANOTIME_POLL_SECRET?.trim() || "", raceId: env.POLL_RACE_ID?.trim() || "",
    state: resolve(REPO_ROOT, "server/emit-relay.db"),
    intervalMs: env.POLL_INTERVAL_MS?.trim() ? parsePollIntervalMs(env.POLL_INTERVAL_MS) : DEFAULT_POLL_INTERVAL_MS,
    timeoutMs: 60_000, once: false, help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i], match = matchEnvArg(argv, i);
    if (match) { envSel = applyEnvSelection(envSel, match.env); i += match.consumed - 1; continue; }
    if (arg === "--help" || arg === "-h") {out.help = true; return out;}
    if (arg === "--once") {out.once = true; continue;}
    if (!arg.startsWith("-") && !out.raceId) {out.raceId = arg; continue;}
    const [key, inline] = arg.split(/=(.*)/s);
    if (!["--url", "--secret", "--race-id", "--interval-ms", "--timeout-ms", "--state"].includes(key)) throw Error(`Unknown option: ${arg}`);
    const value = inline ?? argv[++i];
    if (!value || value.startsWith("--")) throw Error(`Missing value for ${key}`);
    if (key === "--url") {out.url = value; explicitUrl = true;}
    if (key === "--secret") out.secret = value;
    if (key === "--race-id") out.raceId = value;
    if (key === "--state") out.state = resolve(value);
    if (key === "--interval-ms") out.intervalMs = parsePollIntervalMs(value);
    if (key === "--timeout-ms") out.timeoutMs = Number(value);
  }
  if (envSel === "local" && !explicitUrl) out.url = "http://localhost:8787/api/admin/emit";
  const url = new URL(out.url);
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/api/admin/emit" ||
      (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))) throw Error("--url must be the /api/admin/emit endpoint (HTTPS, or local HTTP)");
  out.url = url.href;
  if (!Number.isSafeInteger(out.timeoutMs) || out.timeoutMs < 1000 || out.timeoutMs > 300_000) throw Error("--timeout-ms must be 1000–300000");
  if (out.raceId && !/^[a-zA-Z0-9_-]{1,64}$/.test(out.raceId)) throw Error("Invalid race ID");
  return out;
}

interface RelayDeps {
  fetch?: typeof fetch; transport?: EmitTransport; signal?: AbortSignal;
  log?: (line: string) => void; write?: (text: string) => void;
  now?: () => number; sleep?: typeof sleep;
}

export async function runEmitRelay(cfg: EmitRelayOptions, deps: RelayDeps = {}): Promise<void> {
  const now = deps.now ?? Date.now;
  const waitFor = deps.sleep ?? sleep;
  const signal = deps.signal ?? new AbortController().signal;
  const output = createPollOutput(deps.log, deps.write);
  const fetcher = deps.fetch ?? fetch;
  const store = new EmitRelayStore(cfg.state, cfg.url);
  const terminal = (e: unknown) => e instanceof RemoteRequestError && [400,401,403,404,413,415,422].includes(e.status ?? 0);
  const request = async (url: string, init?: RequestInit) => {
    const started = now();
    const timer = setInterval(() => output.log(`${init?.method ?? "GET"} ${url}: waiting ${Math.round((now()-started)/1000)}s`), 10_000);
    try { return await readRemoteJson(await fetcher(url, {...init, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(cfg.timeoutMs)])})); }
    finally { clearInterval(timer); }
  };
  const transport = deps.transport ?? new FetchEmitTransport((url, init) => fetcher(url, {
    ...init, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(cfg.timeoutMs)]),
  }));
  const headers = {"Authorization": `Bearer ${cfg.secret}`, "Content-Type": "application/json"};
  let plan: EmitRelayPlan | null = store.loadPlan();
  if (plan && cfg.raceId) plan = {...plan, races: plan.races.filter(r => r.raceId === cfg.raceId)};
  let refreshAt = 0, uploadAt = 0, failures = 0;
  let busySince: number | null = null;
  // Allow a five-minute abandoned server lease to expire, without waiting forever.
  const onceBusyTimeoutMs = 6 * 60_000;
  const pollAt = new Map<string, number>();
  output.log(`Emit GET on this computer → POST new incidents to ${cfg.url}; interval ${cfg.intervalMs}ms; queue ${cfg.state} (${store.pending()} pending)`);
  try {
    while (!signal.aborted) {
      if (cfg.once && busySince !== null && now() - busySince >= onceBusyTimeoutMs) {
        throw Error(`Race remained busy for 6 minutes; check for another poller or stuck server processing. ${store.pending()} incidents remain queued`);
      }
      if (now() >= refreshAt) {
        try {
          const url = new URL(cfg.url);
          if (cfg.raceId) url.searchParams.set("raceId", cfg.raceId);
          plan = parseRelayPlan(await request(url.href, {headers}));
          store.savePlan(plan); refreshAt = now() + 60_000;
          output.log(`Configured ${plan.races.length} race(s), ${plan.races.reduce((n,r)=>n+r.serials.length,0)} station(s)`);
        } catch (error) {
          if (signal.aborted) break;
          if (terminal(error) || cfg.once) throw error;
          refreshAt = now() + 60_000;
          output.error(`Configuration: ${String(error)}${plan ? "; using cached stations" : "; retrying in 60s"}`);
        }
      }
      const stations = (plan?.races ?? []).flatMap(race => race.serials.map(serial => ({race, serial, key: raceEmitPollScope(race.raceId, race.from, race.until) + serial})));
      let emitFailed = false;
      // Bounded parallel GETs; all received pages commit to SQLite before their cursor.
      for (let i = 0; i < stations.length && !signal.aborted; i += 4) {
        await Promise.all(stations.slice(i,i+4).map(async ({race, serial, key}) => {
          if ((pollAt.get(key) ?? 0) > now()) return;
          const result = await pollEmitIncidents({
            serial, storage: store.stationStorage(race),
            transport: {fetchPage: (url, signal) => {
              assertEmitCursor(url, serial, race.from);
              return transport.fetchPage(url, signal);
            }}, from: race.from, maxDate: race.until,
            checkpointScope: raceEmitPollScope(race.raceId, race.from, race.until),
            continuationOnly: true, resumeFromCheckpoint: true, saveCheckpoint: true,
            once: true, maxPages: 1, signal, initialWaitMs: cfg.intervalMs, maxWaitMs: cfg.intervalMs,
            onPage: page => {
              if (page.incidentCount === 0) output.dot();
              else output.log(`Emit ${serial}: received=${page.incidentCount} queued=${page.insertedCount} pending=${store.pending()}`);
            },
            onError: () => output.breakLine(),
          });
          emitFailed ||= result.errors > 0;
          pollAt.set(key, result.stoppedReason === "max_pages" ? 0 : cfg.once && !result.errors ? Infinity : now() + cfg.intervalMs);
        }));
      }
      if (now() >= uploadAt) {
        try {
          // Yield to Emit again after at most four upload batches during catch-up.
          for (let n = 0; n < 4 && !signal.aborted; n++) {
            const queued = store.nextBatch();
            if (!queued) break; // No HTTP POST at all on idle cycles.
            const started = now();
            output.log(`Upload ${queued.batch.raceId}: sending=${queued.batch.incidents.length} pending=${store.pending()}`);
            const ack = parseRelayAck(await request(cfg.url, {method: "POST", headers, body: JSON.stringify(queued.batch)}), queued.batch);
            store.acknowledge(queued);
            failures = 0; uploadAt = 0; busySince = null;
            output.log(`Upload ${ack.raceId}: accepted=${ack.received} new=${ack.inserted} signals=${ack.signalsInserted} pending=${store.pending()} ${now()-started}ms`);
          }
        } catch (error) {
          if (signal.aborted) break;
          const busy = error instanceof RemoteRequestError && error.status === 409;
          if (terminal(error) || (cfg.once && !busy)) throw error;
          if (cfg.once && busy) {
            busySince ??= now();
          }
          const wait = remoteRetryMs(cfg.intervalMs, ++failures, error instanceof RemoteRequestError ? error.retryAfterMs : 0);
          uploadAt = now() + wait;
          if (busy) output.log(`Upload busy: ${String(error)}; ${store.pending()} queued on disk; retry in ${wait/1000}s`);
          else output.error(`Upload failed: ${String(error)}; ${store.pending()} queued on disk; retry in ${wait/1000}s`);
        }
      }
      if (cfg.once && emitFailed) throw Error(`Emit fetch failed; ${store.pending()} queued incidents retained for retry`);
      const nextPoll = Math.min(...stations.map(s => pollAt.get(s.key) ?? 0));
      if (cfg.once && nextPoll === Infinity && store.pending() === 0) return;
      const busyDeadline = cfg.once && busySince !== null ? busySince + onceBusyTimeoutMs : Infinity;
      const nextAction = Math.min(refreshAt, nextPoll, store.pending() ? uploadAt : Infinity, busyDeadline);
      await waitFor(Math.max(1, Math.min(cfg.intervalMs, nextAction - now())), signal);
    }
  } finally {
    if (signal.aborted) output.log(`Stopped; ${store.pending()} incidents remain safely queued`);
    store.close();
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const ac = new AbortController();
  process.once("SIGINT", () => ac.abort()); process.once("SIGTERM", () => ac.abort());
  try {
    const cfg = parseEmitRelayArgs(process.argv.slice(2));
    if (cfg.help) console.log(HELP); else await runEmitRelay(cfg, {signal: ac.signal});
  } catch (error) {
    console.error(`\nEmit relay failed: ${error instanceof Error ? error.message : String(error)}. Unacknowledged incidents remain on disk.`);
    process.exitCode = 1;
  }
}
