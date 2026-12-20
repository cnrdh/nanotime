import { parseEmitElapsedNs } from "./elapsed.ts";
export { parseEmitElapsedNs } from "./elapsed.ts";
import { Temporal } from "temporal-polyfill";
import "../../helpers/temporal_polyfill.ts";
import { computePlannedStartNs } from "../../timing/engine.ts";
import { InMemoryStorage } from "../../storage/memory.ts";
import type { Race, Starter } from "../../types.ts";
import { parseEmitText } from "./parse.ts";
import { gateSignalFromEmit, tagSignalFromEmit } from "./to_time_signal.ts";
import { pollEmitIncidents, type EmitTransport } from "./poller.ts";
import { inferStationRole, medianNumber } from "./station_guess.ts";
import type { EmitIncident, EmitIncidentApiV1 } from "./types.ts";
import { DEFAULT_EMIT_OVERLAP_MS, raceEmitPollScope } from "./time_cursor.ts";

const MS = 1_000_000n;
const WINDOW = 3_000n * MS;
const MIN_MATCHES = 5;
const MIN_FRACTION = 0.75;
const abs = (n: bigint) => n < 0n ? -n : n;

export interface StartDiscoveryRead {
  serial: number;
  tag?: string;
  ns: bigint;
  code: number | null;
  elapsedNs?: bigint;
  clock: string;
  serverTime: string;
  kind: "tag" | "start-gate";
  incident: EmitIncident;
}

export interface StartDiscoveryStation {
  serial: number;
  code: number | null;
  role: "start" | "pass" | "finish";
  basis: "scheduled-starts" | "shared-start-tags" | "scheduled-gates" | "known-tags";
  matches: number;
  considered?: number;
  medianElapsedSec: number | null;
  reads: StartDiscoveryRead[];
  samples: string[];
}

export interface StartDiscoveryResult {
  knownTags: number;
  scheduledStarts: number;
  ambiguousStarts: number;
  cohortTags: string[];
  stations: StartDiscoveryStation[];
  candidates: { serial: number; matches: number; considered: number; reason: string }[];
}

export const discoveryRead = (incident: EmitIncident, timeZone: string): StartDiscoveryRead | null => {
  const message = parseEmitText(incident.OriginalMessage);
  if (message.Y !== incident.UnitId) return null;
  if (message.B === "M") {
    const signal = tagSignalFromEmit(message, timeZone);
    if (!signal) return null;
    return {
      serial: message.Y, tag: signal.tag, ns: signal.ns, code: signal.code ?? null,
      elapsedNs: parseEmitElapsedNs(message.T), clock: message.E, serverTime: message.z,
      kind: "tag", incident,
    };
  }
  if (message.B === "P") {
    const signal = gateSignalFromEmit(message, timeZone);
    // F0-1 is the start pulse. Reopening and finish photocell edges are not starts.
    if (!signal || signal.prefix[0] !== 0 || signal.prefix[1] !== 1) return null;
    return {
      serial: message.Y, ns: signal.ns, code: signal.code ?? null,
      clock: message.F.split(/\s+/)[1], serverTime: message.z, kind: "start-gate", incident,
    };
  }
  return null;
};

/** Discovery evidence only: no inferred tag-to-athlete assignment is returned or saved. */
export const matchStationsToStarts = (
  race: Race, starters: readonly Starter[], incidents: readonly EmitIncident[],
  extraTags: readonly string[] = [],
): StartDiscoveryResult => {
  const zone = race.active.timeZone;
  const slots = new Map<bigint, number>();
  for (const starter of starters) {
    const ns = computePlannedStartNs(race, starter);
    if (ns !== null) slots.set(ns, (slots.get(ns) ?? 0) + 1);
  }
  const schedule = [...slots.keys()].sort((a, b) => a < b ? -1 : 1);
  const result: StartDiscoveryResult = {
    knownTags: 0,
    scheduledStarts: starters.filter(s => computePlannedStartNs(race, s) !== null).length,
    ambiguousStarts: [...slots.values()].filter(n => n > 1).reduce((a, b) => a + b, 0),
    cohortTags: [], stations: [], candidates: [],
  };
  // Linked chips provide independent station evidence, even when the race has
  // shared starts, incomplete tag registration, or no start-reader signals.
  // Preserve string identifiers and discard chips with conflicting bearers.
  const owners = new Map<string, Map<string, bigint | null>>();
  for (const starter of starters) {
    for (const raw of [...(starter.tags ?? []), starter.tag1, starter.tag2]) {
      if (raw == null || !String(raw).trim()) continue;
      const tag = String(raw).trim();
      const bearers = owners.get(tag) ?? new Map<string, bigint | null>();
      bearers.set(starter.id, computePlannedStartNs(race, starter));
      owners.set(tag, bearers);
    }
  }
  for (const raw of extraTags) {
    const tag = raw.trim();
    if (tag && !owners.has(tag)) owners.set(tag, new Map([[`tag:${tag}`, null]]));
  }
  const known = new Map([...owners].flatMap(([tag, bearers]) => {
    if (bearers.size !== 1) return [];
    const [athleteId, startNs] = [...bearers][0];
    return [[tag, { athleteId, startNs }] as const];
  }));
  result.knownTags = known.size;
  const matchSlot = (ns: bigint): bigint | undefined => {
    const matches = schedule.filter(s => abs(s - ns) <= WINDOW);
    return matches.length === 1 && slots.get(matches[0]) === 1 ? matches[0] : undefined;
  };
  const time = (ns: bigint) => Temporal.Instant.fromEpochNanoseconds(ns)
    .toZonedDateTimeISO(zone).toPlainTime().toString({ smallestUnit: "millisecond" });
  const readsBySerial = new Map<number, StartDiscoveryRead[]>();
  const seen = new Set<string>();
  for (const incident of incidents) {
    const read = discoveryRead(incident, zone);
    if (!read) continue;
    const key = `${read.serial}:${read.kind}:${read.tag ?? ""}:${read.ns}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const rows = readsBySerial.get(read.serial) ?? [];
    rows.push(read);
    readsBySerial.set(read.serial, rows);
  }

  const anchors: { read: StartDiscoveryRead; slot: bigint }[] = [];
  const anchorSerials = new Set<number>();
  const gateStations: StartDiscoveryStation[] = [];
  for (const [serial, reads] of readsBySerial) {
    for (const kind of ["tag", "start-gate"] as const) {
      const relevant = reads.filter(r => schedule.length > 0 && r.kind === kind &&
        (kind === "start-gate" || ((r.code === 0 || r.code === null) && r.elapsedNs === 0n)) &&
        r.ns >= schedule[0] - WINDOW && r.ns <= schedule.at(-1)! + WINDOW);
      if (!relevant.length) continue;
      // One tag / scheduled start contributes at most once. Repeated reads cannot
      // turn one skier (or a reader left in front of the antenna) into five matches.
      const unique = new Map<string, StartDiscoveryRead>();
      for (const r of relevant) {
        const key = r.tag ?? String(r.ns / (3_000n * MS));
        const prev = unique.get(key);
        const slot = matchSlot(r.ns);
        const prevSlot = prev ? matchSlot(prev.ns) : undefined;
        if (!prev || (slot !== undefined && (prevSlot === undefined || abs(r.ns - slot) < abs(prev.ns - prevSlot)))) {
          unique.set(key, r);
        }
      }
      const matched = [...unique.values()].flatMap(read => {
        const slot = matchSlot(read.ns);
        return slot === undefined ? [] : [{ read, slot }];
      });
      const distinctSlots = new Set(matched.map(m => m.slot)).size;
      const accepted = distinctSlots >= MIN_MATCHES && matched.length / unique.size >= MIN_FRACTION;
      if (!accepted) {
        result.candidates.push({ serial, matches: distinctSlots, considered: unique.size,
          reason: `Needs ${MIN_MATCHES} distinct scheduled starts and 75% matching ${kind === "tag" ? "tags" : "pulses"}` });
        continue;
      }
      const samples = matched.slice(-3).map(({ read, slot }) =>
        `${read.tag ? `tag ${read.tag}: ` : ""}${time(slot)} -> ${read.clock} (${Number(read.ns - slot) / 1e6 >= 0 ? "+" : ""}${(Number(read.ns - slot) / 1e9).toFixed(3)}s)`);
      if (kind === "tag") {
        // Retain every matching reset cycle of each tag, including reused chips.
        for (const read of relevant) {
          const slot = matchSlot(read.ns);
          if (slot !== undefined) anchors.push({ read, slot });
        }
        anchorSerials.add(serial);
        result.stations.push({ serial, code: 0, role: "start", basis: "scheduled-starts",
          matches: distinctSlots, considered: unique.size, medianElapsedSec: 0,
          reads: matched.map(m => m.read), samples });
      } else {
        const code = matched[0].read.code;
        gateStations.push({ serial, code, role: inferStationRole(code, 0), basis: "scheduled-gates",
          matches: distinctSlots, considered: unique.size, medianElapsedSec: 0,
          reads: matched.map(m => m.read), samples });
      }
    }
  }

  const byTag = new Map<string, typeof anchors>();
  for (const anchor of anchors) {
    const list = byTag.get(anchor.read.tag!) ?? [];
    list.push(anchor);
    byTag.set(anchor.read.tag!, list);
  }
  result.cohortTags = [...byTag.keys()];
  const traces: { read: StartDiscoveryRead; cycle: string; elapsed: number }[] = [];
  for (const reads of readsBySerial.values()) {
    for (const read of reads) {
      if (!read.tag || read.elapsedNs === undefined || read.elapsedNs <= 0n) continue;
      const inferredStart = read.ns - read.elapsedNs;
      const fits = (byTag.get(read.tag) ?? []).filter(a => abs(a.read.ns - inferredStart) <= WINDOW && read.ns >= a.read.ns);
      const matchingSlots = new Set(fits.map(a => a.slot));
      if (matchingSlots.size !== 1) continue;
      const slot = fits[0].slot;
      traces.push({ read, cycle: `${read.tag}:${slot}`, elapsed: Number(read.ns - slot) / 1e9 });
    }
  }
  // Ignore warm-up / return-to-start reads after the first finish of that cycle.
  // Keep nearby redundant finish receivers (which can differ by milliseconds).
  const finishes = new Map<string, bigint>();
  for (const t of traces) {
    if (inferStationRole(t.read.code, t.elapsed) !== "finish") continue;
    const prev = finishes.get(t.cycle);
    if (prev === undefined || t.read.ns < prev) finishes.set(t.cycle, t.read.ns);
  }
  for (const [serial] of readsBySerial) {
    if (anchorSerials.has(serial)) continue;
    const matched = traces.filter(t => t.read.serial === serial &&
      (!finishes.has(t.cycle) || t.read.ns <= finishes.get(t.cycle)! + WINDOW));
    const tags = new Set(matched.map(t => t.read.tag!));
    if (!matched.length) continue;
    if (tags.size < MIN_MATCHES) {
      result.candidates.push({ serial, matches: tags.size, considered: tags.size,
        reason: `Needs ${MIN_MATCHES} shared start tags in the same reset cycle` });
      continue;
    }
    const code = matched.find(t => t.read.code !== null)?.read.code ?? null;
    const elapsed = medianNumber(matched.map(t => t.elapsed));
    result.stations.push({ serial, code, role: inferStationRole(code, elapsed),
      basis: "shared-start-tags", matches: tags.size, medianElapsedSec: elapsed,
      reads: matched.map(t => t.read), samples: [...tags].slice(-3).map(t => `tag ${t}`) });
  }
  const fromNs = Temporal.ZonedDateTime.from(String(race.active.from)).epochNanoseconds;
  const untilNs = Temporal.ZonedDateTime.from(String(race.active.until)).epochNanoseconds;
  const cohort = new Set(result.cohortTags);
  for (const [serial, reads] of readsBySerial) {
    const matched = reads.flatMap(read => {
      const owner = read.tag ? known.get(read.tag) : undefined;
      if (!owner || read.kind !== "tag" || read.ns < fromNs - WINDOW || read.ns > untilNs) return [];
      if (owner.startNs !== null && read.ns < owner.startNs - WINDOW) return [];
      return [{ read, owner }];
    });
    if (!matched.length) continue;
    for (const { read } of matched) cohort.add(read.tag!);
    if (result.stations.some(s => s.serial === serial)) continue;
    const code = matched.find(m => m.read.code !== null)?.read.code ?? null;
    const elapsed = medianNumber(matched.flatMap(({ read, owner }) =>
      owner.startNs === null ? [] : [Number(read.ns - owner.startNs) / 1e9]));
    result.stations.push({ serial, code, role: inferStationRole(code, elapsed), basis: "known-tags",
      matches: new Set(matched.map(m => m.owner.athleteId)).size, medianElapsedSec: elapsed,
      reads: matched.map(m => m.read),
      samples: [...new Set(matched.map(m => m.read.tag!))].slice(-3).map(tag => `tag ${tag}`) });
  }
  result.cohortTags = [...cohort];
  for (const station of gateStations) {
    if (!result.stations.some(s => s.serial === station.serial)) {
      result.candidates.push({ serial: station.serial, matches: station.matches, considered: station.considered!,
        reason: "Start pulses match the schedule, but shared tag evidence is missing; review before attaching" });
    }
  }
  result.stations.sort((a, b) => (a.medianElapsedSec ?? 0) - (b.medianElapsedSec ?? 0) || a.serial - b.serial);
  return result;
};

/** Bounded read-only probe, using the normal pagination/gap recovery in memory. */
export class StartDiscoveryScanner {
  private stores = new Map<number, InMemoryStorage>();
  private incidents = new Map<string, EmitIncident>();
  private pendingPages = new Map<number, Map<string, EmitIncidentApiV1>>();
  private scope = "";

  async scan(serials: readonly number[], options: {
    transport: EmitTransport; from: string; until: string; signal?: AbortSignal;
  }): Promise<{ incidents: EmitIncident[]; incomplete: number[]; errors: { serial: number; error: string }[] }> {
    const scope = raceEmitPollScope("discovery", options.from, options.until);
    if (scope !== this.scope) {
      this.stores.clear();
      this.incidents.clear();
      this.pendingPages.clear();
      this.scope = scope;
    }
    const pending = [...new Set(serials)];
    const incomplete: number[] = [];
    const errors: { serial: number; error: string }[] = [];
    await Promise.all(Array.from({ length: Math.min(4, pending.length) }, async () => {
      while (pending.length && !options.signal?.aborted) {
        const serial = pending.shift()!;
        const storage = this.stores.get(serial) ?? new InMemoryStorage();
        this.stores.set(serial, storage);
        const pages = this.pendingPages.get(serial) ?? new Map<string, EmitIncidentApiV1>();
        this.pendingPages.set(serial, pages);
        // Includes gap recovery requests in the limit, not just main pages.
        let requests = 0;
        let budgetReached = false;
        const timeout = AbortSignal.timeout(20_000);
        const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
        const transport: EmitTransport = { fetchPage: async (url) => {
          signal.throwIfAborted();
          const cached = pages.get(url);
          if (cached) return cached;
          if (++requests > 48) {
            budgetReached = true;
            throw new Error("Probe request limit reached; partial station history");
          }
          const page = await options.transport.fetchPage(url, signal);
          pages.set(url, page);
          return page;
        } };
        try {
          const stats = await pollEmitIncidents({ serial, storage, transport,
            from: options.from, maxDate: options.until, saveCheckpoint: true,
            checkpointScope: scope, timeOverlapMs: DEFAULT_EMIT_OVERLAP_MS,
            resumeFromCheckpoint: true, once: true, maxPages: 16,
            // The transport bounds new requests. Retain an unfinished page's
            // successful responses across scans so a large gap can progress.
            maxPortGapPages: Infinity, maxTagPassGapPages: Infinity, maxConsecutiveErrors: 1,
            onPage: () => { pages.clear(); },
            signal, onIncident: ({ incident }) => {
              if (incident.UnitId === serial) this.incidents.set(`${serial}:${incident.MessageType}:${incident.Id}`, incident);
            },
          });
          if (stats.stoppedReason !== "once_complete") incomplete.push(serial);
        } catch (error) {
          // Invalid responses must be fetched again, not cached indefinitely.
          if (!budgetReached) pages.clear();
          incomplete.push(serial);
          errors.push({ serial, error: error instanceof Error ? error.message : String(error) });
        }
      }
    }));
    return { incidents: [...this.incidents.values()], incomplete, errors };
  }
}
