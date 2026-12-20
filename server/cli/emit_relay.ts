import "../helpers/temporal_polyfill.ts";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DEFAULT_POLL_INTERVAL_MS, parsePollIntervalMs } from "./poll_interval.ts";
import { createPollOutput } from "./poll_output.ts";
import { readRemoteJson, remoteRetryMs, RemoteRequestError } from "./remote_http.ts";
import { applyEnvSelection, type CliEnv, DEFAULT_REMOTE_ORIGIN, matchEnvArg, REPO_ROOT } from "./remote_cf.ts";
import { EmitRelayStore } from "./emit_relay_store.ts";
import { assertEmitCursor, parseRelayAck, parseRelayPlan, type EmitRelayPlan } from "../ingest/emit/relay_protocol.ts";
import { createNodeEmitTransport, formatEmitError, pollEmitIncidents, sleep, type EmitTransport } from "../ingest/emit/poller.ts";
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
  --replay             Reset local cursors and re-read from race start date
  --once               Drain and stop; retry busy uploads for up to 6 minutes
  --env <env>          production | local (local Worker at http://localhost:8787)
  -h, --help           Show help

Catch-up pages drain immediately. Station configuration refreshes once per minute.
Empty Emit replies print a dot; upload failures keep their incidents on disk.
`;

export interface EmitRelayOptions {
  url: string; secret: string; raceId: string; state: string;
  intervalMs: number; timeoutMs: number; once: boolean; replay?: boolean; help: boolean;
}
export function parseEmitRelayArgs(argv: string[], env: Record<string, string | undefined> = process.env): EmitRelayOptions {
  let envSel: CliEnv | undefined;
  let explicitUrl = Boolean(env.POLL_URL?.trim());
  const out: EmitRelayOptions = {
    url: env.POLL_URL?.trim() || `${DEFAULT_REMOTE_ORIGIN}/api/admin/emit`,
    secret: env.NANOTIME_POLL_SECRET?.trim() || "", raceId: env.POLL_RACE_ID?.trim() || "",
    state: resolve(REPO_ROOT, "server/emit-relay.db"),
    intervalMs: env.POLL_INTERVAL_MS?.trim() ? parsePollIntervalMs(env.POLL_INTERVAL_MS) : DEFAULT_POLL_INTERVAL_MS,
    timeoutMs: 60_000, once: false, replay: false, help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i], match = matchEnvArg(argv, i);
    if (match) { envSel = applyEnvSelection(envSel, match.env); i += match.consumed - 1; continue; }
    if (arg === "--help" || arg === "-h") {out.help = true; return out;}
    if (arg === "--once") {out.once = true; continue;}
    if (arg === "--replay") {out.replay = true; continue;}
    if (!arg.startsWith("-") && !out.raceId) {out.raceId = arg; continue;}
    const [key, inline] = arg.split(/=(.*)/s);
    const value = inline ?? argv[++i];
    switch (key) {
      case "--url":
        if (!value || value.startsWith("--")) throw Error(`Missing value for ${key}`);
        out.url = value; explicitUrl = true;
        break;
      case "--secret":
        if (!value || value.startsWith("--")) throw Error(`Missing value for ${key}`);
        out.secret = value;
        break;
      case "--race-id":
        if (!value || value.startsWith("--")) throw Error(`Missing value for ${key}`);
        out.raceId = value;
        break;
      case "--state":
        if (!value || value.startsWith("--")) throw Error(`Missing value for ${key}`);
        out.state = resolve(value);
        break;
      case "--interval-ms":
        if (!value || value.startsWith("--")) throw Error(`Missing value for ${key}`);
        out.intervalMs = parsePollIntervalMs(value);
        break;
      case "--timeout-ms":
        if (!value || value.startsWith("--")) throw Error(`Missing value for ${key}`);
        out.timeoutMs = Number(value);
        break;
      default:
        throw Error(`Unknown option: ${arg}`);
    }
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

const PLAN_MAX_BYTES = 2 * 1024 * 1024;

export async function runEmitRelay(cfg: EmitRelayOptions, deps: RelayDeps = {}): Promise<void> {
  if (!cfg.secret.trim()) {
    throw Error("Missing poll secret: pass --secret <token> or set NANOTIME_POLL_SECRET");
  }
  const now = deps.now ?? Date.now;
  const waitFor = deps.sleep ?? sleep;
  const signal = deps.signal ?? new AbortController().signal;
  const output = createPollOutput(deps.log, deps.write);
  const fetcher = deps.fetch ?? fetch;
  const store = new EmitRelayStore(cfg.state, cfg.url);
  const isAuthError = (e: unknown) => e instanceof RemoteRequestError && [401, 403].includes(e.status ?? 0);
  const isPoisonBatchError = (e: unknown) => e instanceof RemoteRequestError && [400, 404, 413, 415, 422].includes(e.status ?? 0);
  const terminal = (e: unknown) => isAuthError(e) || isPoisonBatchError(e);
  const request = async (url: string, init?: RequestInit, maxBytes = 65_536) => {
    const started = now();
    const timer = setInterval(() => output.log(`${init?.method ?? "GET"} ${url}: waiting ${Math.round((now()-started)/1000)}s`), 10_000);
    try { return await readRemoteJson(await fetcher(url, {...init, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(cfg.timeoutMs)])}), maxBytes); }
    finally { clearInterval(timer); }
  };
  const transport = deps.transport ?? createNodeEmitTransport({
    fetchFn: (url, init) => fetcher(url, { ...init, redirect: "error" }),
    timeoutMs: cfg.timeoutMs,
    maxRetries: 2,
    sleepFn: deps.sleep,
  });
  const authHeaders = {"Authorization": `Bearer ${cfg.secret}`};
  const postHeaders = {"Authorization": `Bearer ${cfg.secret}`, "Content-Type": "application/json"};
  let plan: EmitRelayPlan | null = store.loadPlan();
  if (plan && cfg.raceId) plan = {...plan, races: plan.races.filter(r => r.raceId === cfg.raceId)};
  let refreshAt = 0, uploadAt = 0, failures = 0;
  let busySince: number | null = null;
  let replayApplied = !cfg.replay;
  // Allow a five-minute abandoned server lease to expire, without waiting forever.
  const onceBusyTimeoutMs = 6 * 60_000;
  const pollAt = new Map<string, number>();
  const stationFailures = new Map<string, number>();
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
          plan = parseRelayPlan(await request(url.href, {headers: authHeaders}, PLAN_MAX_BYTES));
          store.savePlan(plan); refreshAt = now() + 60_000;
          if (!replayApplied) {
            store.clearCheckpoints(plan.races.map(r => raceEmitPollScope(r.raceId, r.from, r.until)));
            replayApplied = true;
          }
          output.log(`Configured ${plan.races.length} race(s), ${plan.races.reduce((n,r)=>n+r.serials.length,0)} station(s)`);
        } catch (error) {
          if (signal.aborted) break;
          if (terminal(error) || cfg.once) throw error;
          refreshAt = now() + 60_000;
          output.error(`Configuration: ${formatEmitError(error)}${plan ? "; using cached stations" : "; retrying in 60s"}`);
        }
      }
      const stations = (plan?.races ?? []).flatMap(race => race.serials.map(serial => ({race, serial, key: raceEmitPollScope(race.raceId, race.from, race.until) + serial})));
      const validSerialsByScope = new Map<string, Set<number>>(
        (plan?.races ?? []).map(race => [raceEmitPollScope(race.raceId, race.from, race.until), new Set(race.serials)]),
      );
      let emitFailed = false;
      // Bounded parallel GETs; all received pages commit to SQLite before their cursor.
      for (let i = 0; i < stations.length && !signal.aborted; i += 4) {
        await Promise.all(stations.slice(i,i+4).map(async ({race, serial, key}) => {
          if ((pollAt.get(key) ?? 0) > now()) return;
          const result = await pollEmitIncidents({
            serial, storage: store.stationStorage(race),
            transport: {fetchPage: (url, signal) => {
              assertEmitCursor(url, serial, race.from, race.until);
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
          if (result.errors > 0) {
            emitFailed = true;
            const errCount = (stationFailures.get(key) ?? 0) + 1;
            stationFailures.set(key, errCount);
            pollAt.set(key, now() + remoteRetryMs(cfg.intervalMs, errCount));
          } else {
            stationFailures.delete(key);
            pollAt.set(key, result.stoppedReason === "max_pages" ? 0 : cfg.once ? Infinity : now() + cfg.intervalMs);
          }
        }));
      }
      if (now() >= uploadAt) {
        // Yield to Emit again after at most four upload batches during catch-up.
        for (let n = 0; n < 4 && !signal.aborted; n++) {
          const queued = store.nextBatch(validSerialsByScope);
          if (!queued) break; // No HTTP POST at all on idle cycles.
          const started = now();
          output.log(`Upload ${queued.batch.raceId}: sending=${queued.batch.incidents.length} pending=${store.pending()}`);
          try {
            const ack = parseRelayAck(await request(cfg.url, {method: "POST", headers: postHeaders, body: JSON.stringify(queued.batch)}), queued.batch);
            store.acknowledge(queued);
            failures = 0; uploadAt = 0; busySince = null;
            output.log(`Upload ${ack.raceId}: accepted=${ack.received} new=${ack.inserted} signals=${ack.signalsInserted} pending=${store.pending()} ${now()-started}ms`);
          } catch (error) {
            if (signal.aborted) break;
            const busy = error instanceof RemoteRequestError && error.status === 409;
            if (isAuthError(error) || (cfg.once && !busy)) throw error;
            if (isPoisonBatchError(error)) {
              store.quarantine(queued, String(error));
              output.error(`Quarantined ${queued.ids.length} rejected incident(s) for ${queued.batch.raceId}: ${String(error)} (quarantined=${store.quarantined()}, pending=${store.pending()})`);
              continue;
            }
            if (cfg.once && busy) {
              busySince ??= now();
            }
            const wait = remoteRetryMs(cfg.intervalMs, ++failures, error instanceof RemoteRequestError ? error.retryAfterMs : 0);
            uploadAt = now() + wait;
            if (busy) output.log(`Upload busy: ${String(error)}; ${store.pending()} queued on disk; retry in ${wait/1000}s`);
            else output.error(`Upload failed: ${String(error)}; ${store.pending()} queued on disk; retry in ${wait/1000}s`);
            break;
          }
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
