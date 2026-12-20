import { Temporal } from "temporal-polyfill";
import "../helpers/temporal_polyfill.ts";
import { ndjson } from "../helpers/json.ts";
import { fetchEmitTimingStatus, fetchEmitTimingTags, type EmitTimingStatusRow } from "../ingest/emit/emittiming_live.ts";
import { StartDiscoveryScanner, matchStationsToStarts } from "../ingest/emit/discover_starts.ts";
import { createNodeEmitTransport, sleep } from "../ingest/emit/poller.ts";
import { guessAndApplyStationsToRace } from "../ingest/emit/station_guess.ts";
import type { GateSignal } from "../kv/time_signal.ts";
import type { StorageBackend } from "../storage/types.ts";
import { buildTagBearerLookup, processIncidentIntoSignals, recomputeRaceResults } from "../timing/engine.ts";
import { matchStartGateSignalsBatch } from "../timing/start_gate.ts";
import type { Race, Starter } from "../types.ts";
import type { EmitDiscoverDeps, EmitDiscoverOpts, EmitDiscoverSummary } from "./emit_discover.ts";

export const runStartDiscover = async (
  opts: EmitDiscoverOpts, deps: EmitDiscoverDeps, race: Race, starters: Starter[], storage?: StorageBackend,
): Promise<EmitDiscoverSummary> => {
  const log = deps.log ?? console.log;
  const emit = (value: object) => ndjson(value, log);
  const fetchFn = deps.fetchFn ?? globalThis.fetch;
  const transport = deps.emitTransport ?? createNodeEmitTransport({ fetchFn, sleepFn: deps.sleepFn });
  const scanner = new StartDiscoveryScanner();
  const zone = race.active.timeZone;
  const from = Temporal.ZonedDateTime.from(String(race.active.from)).withTimeZone(zone).toPlainDate().toString();
  const until = Temporal.ZonedDateTime.from(String(race.active.until)).withTimeZone(zone).toPlainDate().toString();
  const since = opts.allDates ? from : (opts.since ?? from);
  const interval = opts.poll ? Math.max(500, opts.intervalMs) : Math.max(30_000, opts.intervalMs);
  let nextFullScanAt = 0;
  let advertisedStations = 0;
  const summary: EmitDiscoverSummary = {
    raceId: race.id, raceName: race.name, watchedTags: 0, matchedPasses: 0, polls: 0,
    attachedSerials: [], htmlSignalsInserted: 0, apiIncidentsInserted: 0,
    apiSignalsInserted: 0, apiGateSignalsInserted: 0, apiPolledSerials: [], stations: [],
  };
  const attached = new Set<number>();
  const processed = new Set<string>();
  const tagBearers = storage && (opts.poll || opts.ingest) ? await buildTagBearerLookup(storage, race.id) : undefined;
  let currentRace = race;
  const status = new Map<number, EmitTimingStatusRow>();
  if (!opts.asJson) {
    log(`Discovering Emit stations from known tags and planned starts: ${race.name} (${race.id})`);
    log(`Known tags match at any race station. Schedule matching: +/-3s, minimum 5 distinct starts, 75% agreement. Date: ${since}..${until} (${zone}).`);
    log(`Probes use public status/tags and Emit API history; tag identities remain unassigned. Watch interval: ${interval / 1000}s.`);
  }

  while (!deps.signal?.aborted) {
    summary.polls++;
    const errors: string[] = [];
    const fullScan = Date.now() >= nextFullScanAt;
    const candidates = new Set(fullScan ? opts.serials : summary.stations.map(s => s.serial));
    if (fullScan) {
      const [statusResult, tagsResult] = await Promise.allSettled([
        opts.includeStatus ? fetchEmitTimingStatus({ baseUrl: opts.baseUrl, fetchFn, signal: deps.signal,
          serials: opts.serials.length ? opts.serials : undefined }) : Promise.resolve([]),
        fetchEmitTimingTags({ baseUrl: opts.baseUrl, fetchFn, signal: deps.signal,
          serials: opts.serials.length ? opts.serials : undefined }),
      ]);
      if (statusResult.status === "fulfilled") {
        for (const row of statusResult.value) {
          status.set(row.serial, row);
          if (row.serverTime.slice(0, 10) >= since && row.serverTime.slice(0, 10) <= until) candidates.add(row.serial);
        }
      } else errors.push(`status.php: ${String(statusResult.reason)}`);
      if (tagsResult.status === "fulfilled") {
        for (const row of tagsResult.value) {
          if (row.serverTime.slice(0, 10) >= since && row.serverTime.slice(0, 10) <= until) candidates.add(row.serial);
        }
      } else errors.push(`tags.php: ${String(tagsResult.reason)}`);
      nextFullScanAt = Date.now() + 30_000;
      advertisedStations = candidates.size;
    }
    // Explicit station filters apply even if a source ignores its POST filter.
    const serials = [...candidates].filter(s => !opts.serials.length || opts.serials.includes(s));
    if (!opts.asJson) log(`Scan ${summary.polls}: checking ${serials.length} advertised station(s)…`);
    const scan = await scanner.scan(serials, { transport, from: since, until, signal: deps.signal });
    const result = matchStationsToStarts(race, starters, scan.incidents, opts.tags.map(String));
    summary.watchedTags = result.cohortTags.length;
    summary.matchedPasses = result.stations.reduce((n, s) => n + s.reads.length, 0);
    summary.startDiscovery = {
      knownTags: result.knownTags,
      scheduledStarts: result.scheduledStarts, ambiguousStarts: result.ambiguousStarts,
      scannedStations: advertisedStations, incompleteStations: scan.incomplete,
      errors: [...errors, ...scan.errors.map(e => `${e.serial}: ${e.error}`)],
      candidates: result.candidates.filter(c => !result.stations.some(s => s.serial === c.serial)),
    };
    const applied = guessAndApplyStationsToRace(currentRace, result.stations.map(s => ({
      serial: s.serial, code: s.code, role: s.role, medianElapsedSec: s.medianElapsedSec,
      hits: s.reads.length, uniqueAthletes: s.matches,
    })));
    if (opts.attach && storage && applied.changed) {
      currentRace = applied.race;
      await storage.saveRace(currentRace);
      for (const serial of applied.attachedSerials) attached.add(serial);
    }
    summary.attachedSerials = [...attached];
    summary.stations = result.stations.map(s => {
      const reads = [...s.reads].sort((a, b) => a.ns < b.ns ? -1 : 1);
      const st = status.get(s.serial);
      const mapping = applied.mappings.find(m => m.serial === s.serial);
      return {
        serial: s.serial, code: s.code, role: s.role, hits: reads.length,
        uniqueAthletes: s.basis === "known-tags" ? s.matches : new Set(reads.flatMap(r => r.tag ? [r.tag] : [])).size,
        firstPassTime: reads[0].clock, lastPassTime: reads.at(-1)!.clock,
        firstServerTime: reads[0].serverTime, lastServerTime: reads.at(-1)!.serverTime,
        medianElapsedSec: s.medianElapsedSec, guessedSplit: mapping?.name,
        online: st?.online, tagsToday: st?.tagsToday, samples: s.samples,
        evidence: { basis: s.basis, matches: s.matches, considered: s.considered },
      };
    });

    if (storage && (opts.poll || opts.ingest)) {
      const accepted = new Set(result.stations.map(s => s.serial));
      // Canonical API IDs retain the normal storage/signal idempotency. Probe
      // checkpoints stay in memory and never advance the race's live cursor.
      const matchedIds = new Set(result.stations.flatMap(s => s.reads.map(r => `${s.serial}:${r.incident.MessageType}:${r.incident.Id}`)));
      let changed = false;
      const gates: GateSignal[] = [];
      for (const incident of scan.incidents) {
        const key = `${incident.UnitId}:${incident.MessageType}:${incident.Id}`;
        if (!accepted.has(incident.UnitId) || processed.has(key)) continue;
        if (!opts.poll && (!matchedIds.has(key) || incident.MessageType !== "TagPassMessage")) continue;
        const saved = await storage.saveIncident(incident);
        if (saved.inserted) summary.apiIncidentsInserted++;
        const outcome = await processIncidentIntoSignals({ race: currentRace, incident, storage, tagBearers, deferRecompute: true });
        if (outcome.kind === "tag" && outcome.inserted) { summary.apiSignalsInserted++; changed = true; }
        if (outcome.kind === "gate" && outcome.inserted) { summary.apiGateSignalsInserted++; changed = true; }
        if (outcome.kind === "gate" && opts.matchStartGate) {
          gates.push(outcome.signal);
        }
        processed.add(key);
      }
      if (gates.length) await matchStartGateSignalsBatch({ race: currentRace, storage, signals: gates });
      if (changed) await recomputeRaceResults(currentRace, storage);
      summary.apiPolledSerials = [...accepted];
    }

    if (opts.asJson) emit({ kind: "summary", ...summary });
    else {
      log(`Watching ${result.knownTags} known tags; matched ${result.cohortTags.length} known/start tags; ${result.stations.length} station(s).`);
      log("SERIAL     | CODE | ROLE   | EVIDENCE            | MATCHES | FIRST        | LAST");
      for (const s of summary.stations) {
        const evidence = s.evidence!;
        log(`${String(s.serial).padEnd(10)} | ${String(s.code ?? "-").padStart(4)} | ${s.role.padEnd(6)} | ${evidence.basis.padEnd(19)} | ${String(evidence.matches).padStart(7)} | ${s.firstPassTime.padEnd(12)} | ${s.lastPassTime}`);
        if (evidence.basis !== "shared-start-tags") log(`  ${s.samples.join("; ")}`);
      }
      for (const c of summary.startDiscovery.candidates.filter(c => c.matches >= 5)) log(`  Candidate ${c.serial}: ${c.matches}/${c.considered} — ${c.reason}`);
      for (const error of summary.startDiscovery.errors) log(`  Warning: ${error}`);
      if (scan.incomplete.length) log(`  Partial history: ${scan.incomplete.join(", ")}. Watch mode continues from its in-memory cursor; absent stations are not ruled out.`);
      if (!result.scheduledStarts) log("No usable planned start times in this startlist.");
      else if (result.ambiguousStarts) log(`${result.ambiguousStarts} simultaneous planned starts excluded from schedule matching.`);
      if (!result.stations.length) log(result.knownTags
        ? "No matching reads yet; known tags can identify stations at the first intermediate or finish. Continue watching or restrict the scan with --serials."
        : "No station has enough evidence yet; supply known --tags or wait for at least five distinct individual starts.");
      if (result.stations.length) {
        if (!opts.attach && !opts.ingest && !opts.poll) {
          log("Discovery only: no stations or timing data saved to the race.");
          log(`Attach stations: nt emit discover --race-id ${race.id} --attach --once`);
          log(`Attach + import timings: nt emit discover --race-id ${race.id} --live --once`);
          log("Omit --once from --live to continue polling.");
        } else {
          log(`Saved: ${summary.attachedSerials.length} new station(s), ${summary.apiIncidentsInserted} incidents, ${summary.apiSignalsInserted} tag signals, ${summary.apiGateSignalsInserted} gate signals.`);
          if (!opts.poll && !opts.ingest) log(`Stations attached; timings not imported. Run: nt emit discover --race-id ${race.id} --live --once`);
        }
      }
    }
    if (opts.once || (opts.maxPolls !== undefined && summary.polls >= opts.maxPolls)) break;
    await (deps.sleepFn ?? sleep)(interval, deps.signal);
  }
  return summary;
};
