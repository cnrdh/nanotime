import type { TimeSignal } from "../../server/kv/time_signal.ts";
import { computeAthleteResult, resolveStartNs } from "../../server/timing/engine.ts";
import {
  compareSignalEvents,
  type RaceSignalEvent,
  type PassSignalEvent,
} from "../../server/timing/signal_event.ts";
import type { Race, SignalChunk, Starter } from "../../server/types.ts";

export type RacePhase = "upcoming" | "live" | "completed";

export interface ClientLiveEvent {
  eventId: string;
  ns: string;
  UnitId: number;
  IncidentNumber: number;
  IncidentTimeStamp: string;
  used: string | null;
  src: RaceSignalEvent["src"];
  by: string;
  at: string;
  note?: string;
  raw?: string;
  station: {
    id: string;
    name: string;
    role: string;
    km?: number;
  };
  athlete: Starter;
}

export interface ClientAthletePass {
  id?: string;
  name: string;
  role?: string;
  rule?: string;
  km?: number;
  pass?: {
    timer: string;
    tag: string;
    ns: string;
    z: string;
  };
  elapsed?: string | null;
}

export interface ClientAthleteSignal {
  eventId: string;
  timer: string;
  tag?: string;
  ns: string;
  z: string;
  seq?: string;
  src: RaceSignalEvent["src"];
  by: string;
  at: string;
  note?: string;
  raw?: string;
  voided?: boolean;
}

export interface ClientAthleteTimeEntry {
  id: string;
  athlete: string;
  status: string | null;
  start: string | null;
  finish: string | null;
  used: string | null;
  passes: ClientAthletePass[];
  allSignals: ClientAthleteSignal[];
}

export interface ChunkManifestResponse {
  raceId: string;
  status: RacePhase;
  chunks: SignalChunk[];
}

export interface RaceMachineFetchers {
  fetchChunkManifest: (
    raceId: string,
    afterSeq: number,
    signal?: AbortSignal,
  ) => Promise<ChunkManifestResponse | null>;
  fetchSignalChunkNdjson: (
    raceId: string,
    name: string,
    signal?: AbortSignal,
  ) => Promise<string | null>;
  fetchLegacyLiveSnapshot?: (
    raceId: string,
    signal?: AbortSignal,
  ) => Promise<string | null>;
  fetchLegacyTimesSnapshot?: (
    raceId: string,
    signal?: AbortSignal,
  ) => Promise<string | null>;
}

const pad2 = (n: number) => String(n).padStart(2, "0");
const pad3 = (n: number) => String(n).padStart(3, "0");

const clockFromNs = (ns: bigint, timeZone: string): string => {
  const zdt = new Temporal.ZonedDateTime(ns, timeZone);
  return `${pad2(zdt.hour)}:${pad2(zdt.minute)}:${pad2(zdt.second)}.${pad3(zdt.millisecond)}`;
};

const zdtIsoFromNs = (ns: bigint, timeZone: string): string =>
  new Temporal.ZonedDateTime(ns, timeZone).toString();

export const inferRacePhase = (
  race: Race,
  nowInstant: Temporal.Instant = Temporal.Now.instant(),
): RacePhase => {
  try {
    const from = Temporal.ZonedDateTime.from(String(race.active?.from))
      .toInstant();
    const until = Temporal.ZonedDateTime.from(
      String(race.active?.until ?? race.active?.from),
    ).toInstant();
    if (Temporal.Instant.compare(nowInstant, from) < 0) return "upcoming";
    if (Temporal.Instant.compare(nowInstant, until) > 0) return "completed";
    return "live";
  } catch {
    return "completed";
  }
};

const resolveStation = (
  race: Race,
  timer?: string,
  stationHint?: string,
): ClientLiveEvent["station"] => {
  if (timer) {
    const t = (race.timers ?? []).find(
      (x) =>
        String(x.id) === timer ||
        String((x as { serial?: number }).serial ?? "") === timer,
    );
    if (t) {
      return {
        id: String(t.id ?? timer),
        name: t.name ?? timer,
        role: t.role ?? "pass",
      };
    }
  }
  if (stationHint) {
    const lower = stationHint.toLowerCase();
    const t = (race.timers ?? []).find(
      (x) =>
        String(x.id).toLowerCase() === lower ||
        (x.role ?? "").toLowerCase() === lower ||
        (x.name ?? "").toLowerCase() === lower,
    );
    if (t) {
      return {
        id: String(t.id ?? stationHint),
        name: t.name ?? stationHint,
        role: t.role ?? "pass",
      };
    }
    return {
      id: stationHint,
      name: lower === "finish" ? "Mål" : stationHint,
      role: lower === "finish" ? "finish" : "pass",
    };
  }
  return { id: timer ?? "pass", name: timer ?? "Pass", role: "pass" };
};

/**
 * Resolve a timer ID for manual/camera passes that specify `station` (e.g. "finish")
 * instead of a hardware Emit serial so `computeAthleteResult` matches the right split.
 */
const resolveTimerIdForPass = (
  race: Race,
  athlete: Starter,
  ev: PassSignalEvent,
): string => {
  if (ev.timer) return String(ev.timer);
  const hint = (ev.station ?? "finish").toLowerCase();
  const group = (race.groups ?? []).find((g) => g.name === athlete.group);
  for (const gt of group?.timers ?? []) {
    if (
      (gt.role ?? "").toLowerCase() === hint ||
      (gt.name ?? "").toLowerCase() === hint ||
      String(gt.id ?? "").toLowerCase() === hint
    ) {
      if (gt.ids && gt.ids.length > 0) return String(gt.ids[0]);
    }
  }
  for (const t of race.timers ?? []) {
    if (
      (t.role ?? "").toLowerCase() === hint ||
      (t.name ?? "").toLowerCase() === hint ||
      String(t.id).toLowerCase() === hint
    ) {
      const serial = (t as { serial?: number }).serial;
      return String(serial ?? t.id);
    }
  }
  return ev.station ?? "finish";
};

/**
 * Unified Client-Side Race State Machine.
 *
 * Consumes immutable nanotime-sorted `RaceSignalEvent` streams (from R2
 * `signal/*.ndjson` chunks today, or Golang SSE deltas in C3) and derives all
 * UI views — Results, Direkte (live feed), Startlist, Athlete Sheet, and Debug
 * — from one single in-memory source of truth using the server's exact
 * `computeAthleteResult()` logic.
 */
export class RaceStateMachine {
  readonly race: Race;
  readonly timeZone: string;
  phase: RacePhase;
  hydrated = false;
  lastChunkSeq = 0;
  connected = false;
  version = 0;

  readonly #athletesById = new Map<string, Starter>();
  readonly #athletesByBib = new Map<number, Starter>();
  readonly #tagToAthletes = new Map<string, Starter[]>();
  readonly #seenEventIds = new Set<string>();
  readonly #voidedTargets = new Set<string>();
  readonly #seenChunkNames = new Set<string>();
  readonly #listeners = new Set<() => void>();
  readonly #signalLog: RaceSignalEvent[] = [];
  readonly #events: ClientLiveEvent[] = [];
  readonly #legacyResults = new Map<string, ClientAthleteTimeEntry>();

  #hasSignalChunks = false;
  #resultsCacheVersion = -1;
  #resultsCache = new Map<string, ClientAthleteTimeEntry>();
  #athletesCacheVersion = -1;
  #athletesCache: Starter[] = [];

  #timer: ReturnType<typeof setTimeout> | null = null;
  #abort: AbortController | null = null;
  #inFlight = false;
  #stopped = false;
  #quietTicks = 0;
  #fetchers: RaceMachineFetchers | null = null;
  #onVisibilityChange: (() => void) | null = null;

  constructor(race: Race, athletes: Starter[]) {
    this.race = race;
    this.timeZone = race.active?.timeZone || "Europe/Oslo";
    this.phase = inferRacePhase(race);
    this.#hasSignalChunks = Array.isArray(race.signalChunks) &&
      race.signalChunks.length > 0;

    for (const a of athletes) {
      const copy: Starter = { ...a, tags: [...(a.tags ?? [])] };
      this.#athletesById.set(copy.id, copy);
      if (copy.bib !== undefined) this.#athletesByBib.set(copy.bib, copy);
      for (const tag of copy.tags ?? []) {
        this.#linkTag(copy, String(tag));
      }
    }
  }

  #linkTag(athlete: Starter, tag: string) {
    const key = tag.trim();
    if (!key) return;
    const list = this.#tagToAthletes.get(key) ?? [];
    if (!list.some((x) => x.id === athlete.id)) {
      list.push(athlete);
      this.#tagToAthletes.set(key, list);
    }
  }

  #unlinkTag(athlete: Starter, tag: string) {
    const key = tag.trim();
    const list = this.#tagToAthletes.get(key);
    if (!list) return;
    const next = list.filter((x) => x.id !== athlete.id);
    if (next.length > 0) this.#tagToAthletes.set(key, next);
    else this.#tagToAthletes.delete(key);
  }

  /** Whether this race has raw/interpreted signal chunks (vs legacy precomputed-only import). */
  get hasSignalSource(): boolean {
    return this.#hasSignalChunks || this.#signalLog.length > 0;
  }

  /** Nanotime-ordered interpreted signal log (all sources, immutable, with blame). */
  get signalLog(): readonly RaceSignalEvent[] {
    return this.#signalLog;
  }

  /** Derived live pass feed (excluding voided events). */
  get events(): readonly ClientLiveEvent[] {
    return this.#events;
  }

  /** Current athlete state after applying start/tag/flag events. */
  getAthlete(id: string): Starter | undefined {
    return this.#athletesById.get(id);
  }

  /** All starters sorted by bib, reflecting live start/tag/flag edits. */
  getAthletes(): readonly Starter[] {
    if (this.#athletesCacheVersion !== this.version) {
      this.#athletesCache = [...this.#athletesById.values()].sort(
        (a, b) => (a.bib ?? 0) - (b.bib ?? 0),
      );
      this.#athletesCacheVersion = this.version;
    }
    return this.#athletesCache;
  }

  /**
   * Memoized per-athlete results map computed via the server's exact
   * `computeAthleteResult()` engine (or legacy precomputed `times.ndjson` for
   * external imports that have no signal chunks).
   */
  getResults(): Map<string, ClientAthleteTimeEntry> {
    if (this.#resultsCacheVersion === this.version) {
      return this.#resultsCache;
    }

    const out = new Map<string, ClientAthleteTimeEntry>();

    if (!this.hasSignalSource && this.#legacyResults.size > 0) {
      for (const [id, entry] of this.#legacyResults) {
        out.set(id, entry);
      }
      this.#resultsCache = out;
      this.#resultsCacheVersion = this.version;
      return out;
    }

    // Group pass events by athlete ID (via direct athleteId, bib, or current tag links)
    const signalsByAthlete = new Map<
      string,
      { active: TimeSignal[]; audit: ClientAthleteSignal[] }
    >();

    const bucketFor = (athleteId: string) => {
      let b = signalsByAthlete.get(athleteId);
      if (!b) {
        b = { active: [], audit: [] };
        signalsByAthlete.set(athleteId, b);
      }
      return b;
    };

    for (const ev of this.#signalLog) {
      if (ev.op !== "pass") continue;
      const isVoided = this.#voidedTargets.has(ev.id);
      const bearers = this.#resolvePassBearers(ev);
      if (bearers.length === 0) continue;

      const nsBig = BigInt(ev.ns);
      const z = zdtIsoFromNs(nsBig, this.timeZone);
      const seqBig = BigInt(ev.seq ?? 0);

      for (const athlete of bearers) {
        const b = bucketFor(athlete.id);
        const timerId = resolveTimerIdForPass(this.race, athlete, ev);
        b.audit.push({
          eventId: ev.id,
          timer: timerId,
          ...(ev.tag ? { tag: ev.tag } : {}),
          ns: ev.ns,
          z,
          ...(ev.seq !== undefined ? { seq: ev.seq } : {}),
          src: ev.src,
          by: ev.by,
          at: ev.at,
          ...(ev.note ? { note: ev.note } : {}),
          ...(ev.raw ? { raw: ev.raw } : {}),
          ...(isVoided ? { voided: true } : {}),
        });

        if (!isVoided) {
          b.active.push({
            tag: ev.tag ?? `manual:${athlete.id}`,
            timer: timerId,
            seq: seqBig,
            ns: nsBig,
            id: ev.id,
            ...(ev.code !== undefined ? { code: ev.code } : {}),
          });
        }
      }
    }

    for (const athlete of this.#athletesById.values()) {
      const bucket = signalsByAthlete.get(athlete.id);
      const activeSignals = bucket?.active ?? [];
      const legacyFallback = this.#legacyResults.get(athlete.id);

      if (activeSignals.length === 0 && !this.hasSignalSource && legacyFallback) {
        out.set(athlete.id, legacyFallback);
        continue;
      }

      const result = computeAthleteResult({
        race: this.race,
        athlete,
        signals: activeSignals,
      });

      const start = result.startNs !== null
        ? zdtIsoFromNs(result.startNs, this.timeZone)
        : null;
      const finish = result.finishNs !== null
        ? zdtIsoFromNs(result.finishNs, this.timeZone)
        : null;

      const passes: ClientAthletePass[] = result.passes.map((p) => ({
        ...(p.id !== undefined ? { id: p.id } : {}),
        name: p.name,
        role: p.role,
        ...(p.rule !== undefined ? { rule: p.rule } : {}),
        ...(p.km !== undefined ? { km: p.km } : {}),
        ...(p.ns !== undefined
          ? {
            pass: {
              timer: p.timer ?? "",
              tag: p.tag ?? "",
              ns: p.ns.toString(),
              z: zdtIsoFromNs(p.ns, this.timeZone),
            },
          }
          : {}),
        elapsed: p.elapsedIso,
      }));

      out.set(athlete.id, {
        id: athlete.id,
        athlete: athlete.id,
        status: result.status,
        start,
        finish,
        used: result.usedDurationIso,
        passes,
        allSignals: bucket?.audit ?? [],
      });
    }

    this.#resultsCache = out;
    this.#resultsCacheVersion = this.version;
    return out;
  }

  /** O(1) derived result + full signal/blame list for a single athlete. */
  getAthleteResult(athleteId: string): ClientAthleteTimeEntry | null {
    return this.getResults().get(athleteId) ?? null;
  }

  /** All immutable signal events affecting an athlete (passes, starts, tags, flags, voids). */
  getAthleteAudit(athleteId: string): RaceSignalEvent[] {
    const athlete = this.#athletesById.get(athleteId);
    const tagSet = new Set((athlete?.tags ?? []).map(String));
    const bib = athlete?.bib;
    return this.#signalLog.filter((ev) => {
      if (ev.op === "pass") {
        if (ev.athleteId === athleteId) return true;
        if (bib !== undefined && ev.bib === bib) return true;
        if (ev.tag && tagSet.has(ev.tag)) return true;
        return false;
      }
      if (ev.op === "start") {
        return ev.athleteId === athleteId || (bib !== undefined && ev.bib === bib);
      }
      if (ev.op === "tag" || ev.op === "flag") {
        return ev.athleteId === athleteId;
      }
      return false;
    });
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  #notify() {
    for (const fn of this.#listeners) {
      fn();
    }
  }

  #resolvePassBearers(ev: PassSignalEvent): Starter[] {
    if (ev.athleteId) {
      const a = this.#athletesById.get(ev.athleteId);
      return a ? [a] : [];
    }
    if (ev.bib !== undefined) {
      const a = this.#athletesByBib.get(ev.bib);
      return a ? [a] : [];
    }
    if (ev.tag) {
      return this.#tagToAthletes.get(ev.tag) ?? [];
    }
    return [];
  }

  #appendDerivedPass(ev: PassSignalEvent): number {
    if (this.#voidedTargets.has(ev.id)) return 0;
    const sigNs = BigInt(ev.ns);
    const bearers = this.#resolvePassBearers(ev);
    if (bearers.length === 0) return 0;

    const station = resolveStation(this.race, ev.timer, ev.station);
    let added = 0;

    for (const athlete of bearers) {
      const { startNs } = resolveStartNs(this.race, athlete);
      // Skip pre-start warm-up chip reads (manual/camera passes are explicit)
      if (ev.src === "emit" && startNs !== null && sigNs <= startNs) {
        continue;
      }

      const used = startNs !== null && sigNs >= startNs
        ? Temporal.Instant.fromEpochNanoseconds(startNs)
          .until(Temporal.Instant.fromEpochNanoseconds(sigNs), {
            largestUnit: "hours",
          })
          .toString()
        : null;

      this.#events.push({
        eventId: bearers.length === 1 ? ev.id : `${ev.id}:${athlete.id}`,
        ns: ev.ns,
        UnitId: Number(ev.timer ?? 0) || 0,
        IncidentNumber: Number(ev.seq ?? 0) || 0,
        IncidentTimeStamp: clockFromNs(sigNs, this.timeZone),
        used,
        src: ev.src,
        by: ev.by,
        at: ev.at,
        ...(ev.note ? { note: ev.note } : {}),
        ...(ev.raw ? { raw: ev.raw } : {}),
        station,
        athlete,
      });
      added++;
    }
    return added;
  }

  #rebuildLiveEvents() {
    this.#events.length = 0;
    this.#signalLog.sort(compareSignalEvents);
    for (const ev of this.#signalLog) {
      if (ev.op === "pass") {
        this.#appendDerivedPass(ev);
      }
    }
  }

  /**
   * Apply interpreted `RaceSignalEvent` objects (from R2 `signal/*.ndjson`,
   * operator edits via `POST /api/race/:id/signal`, or future Golang SSE deltas).
   * Idempotent on `event.id`, preserves total `ns` order, and handles
   * retroactive `tag` / `start` / `void` edits deterministically.
   */
  applySignalEvents(incoming: RaceSignalEvent[]): number {
    const fresh: RaceSignalEvent[] = [];
    for (const ev of incoming) {
      if (!ev || !ev.id || this.#seenEventIds.has(ev.id)) continue;
      this.#seenEventIds.add(ev.id);
      fresh.push(ev);
    }
    if (fresh.length === 0) return 0;

    fresh.sort(compareSignalEvents);
    let addedPasses = 0;
    let needsLiveRebuild = false;

    for (const ev of fresh) {
      this.#signalLog.push(ev);

      if (ev.op === "void") {
        this.#voidedTargets.add(ev.target);
        needsLiveRebuild = true;
        continue;
      }

      if (ev.op === "tag") {
        const ath = this.#athletesById.get(ev.athleteId);
        if (ath) {
          for (const t of ev.add ?? []) this.#linkTag(ath, t);
          for (const t of ev.remove ?? []) this.#unlinkTag(ath, t);
          const tagSet = new Set(ath.tags ?? []);
          for (const t of ev.add ?? []) tagSet.add(t);
          for (const t of ev.remove ?? []) tagSet.delete(t);
          ath.tags = [...tagSet];
          needsLiveRebuild = true;
        }
        continue;
      }

      if (ev.op === "flag") {
        const ath = this.#athletesById.get(ev.athleteId);
        if (ath) {
          if (ev.status === null) delete ath.status;
          else ath.status = ev.status;
        }
        continue;
      }

      if (ev.op === "start") {
        const ath = this.#athletesById.get(ev.athleteId) ??
          (ev.bib !== undefined ? this.#athletesByBib.get(ev.bib) : undefined);
        if (ath) {
          ath.start = BigInt(ev.ns);
          needsLiveRebuild = true;
        }
        continue;
      }

      if (ev.op === "pass") {
        addedPasses += this.#appendDerivedPass(ev);
      }
    }

    if (needsLiveRebuild) {
      this.#rebuildLiveEvents();
    }

    this.version++;
    return addedPasses > 0 ? addedPasses : fresh.length;
  }

  /** Apply an operator event immediately and notify all subscribed UI views. */
  ingestLocalEvents(events: RaceSignalEvent[]): number {
    const applied = this.applySignalEvents(events);
    if (applied > 0) this.#notify();
    return applied;
  }

  applySignalNdjson(text: string): number {
    const parsed: RaceSignalEvent[] = [];
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        parsed.push(JSON.parse(trimmed) as RaceSignalEvent);
      } catch {
        // ignore malformed line
      }
    }
    return this.applySignalEvents(parsed);
  }

  /** Fallback for external-import races without signal chunks (e.g. EliteTiming splits). */
  applyLegacyTimesNdjson(text: string): number {
    let loaded = 0;
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const raw = JSON.parse(trimmed) as Partial<ClientAthleteTimeEntry>;
        const id = raw.id ?? raw.athlete;
        if (!id) continue;
        this.#legacyResults.set(id, {
          id,
          athlete: raw.athlete ?? id,
          status: raw.status ?? null,
          start: raw.start ?? null,
          finish: raw.finish ?? null,
          used: raw.used ?? null,
          passes: Array.isArray(raw.passes) ? raw.passes : [],
          allSignals: Array.isArray(raw.allSignals) ? raw.allSignals : [],
        });
        loaded++;
      } catch {
        // ignore malformed line
      }
    }
    if (loaded > 0) {
      this.version++;
    }
    return loaded;
  }

  /** Fallback live stream for races without signal chunks. */
  applyLegacyLiveNdjson(text: string): number {
    let added = 0;
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const p = JSON.parse(trimmed) as Record<string, unknown>;
        const athlete = p.athlete as Starter | undefined;
        if (!(athlete && "bib" in athlete && athlete.cat)) continue;
        const evId = (typeof p.eventId === "string" && p.eventId) ||
          `${p.UnitId ?? ""}:${p.IncidentNumber ?? ""}:${p.Id ?? ""}`;
        if (this.#seenEventIds.has(`legacy:${evId}`)) continue;
        this.#seenEventIds.add(`legacy:${evId}`);
        this.#events.push({
          eventId: evId,
          ns: "0",
          UnitId: Number(p.UnitId ?? 0),
          IncidentNumber: Number(p.IncidentNumber ?? 0),
          IncidentTimeStamp: String(p.IncidentTimeStamp ?? ""),
          used: (p.used as string | null) ?? null,
          src: "emit",
          by: `emit:${p.UnitId ?? ""}`,
          at: "",
          station: (p.station as ClientLiveEvent["station"]) ??
            { id: "", name: "", role: "pass" },
          athlete,
        });
        added++;
      } catch {
        // ignore malformed line
      }
    }
    if (added > 0) {
      this.version++;
    }
    return added;
  }

  async #loadChunks(
    chunks: SignalChunk[],
    fetchers: RaceMachineFetchers,
    signal?: AbortSignal,
  ): Promise<number> {
    const pending = chunks
      .filter((c) => !this.#seenChunkNames.has(c.name))
      .sort((a, b) => a.seq - b.seq);
    if (pending.length === 0) return 0;

    this.#hasSignalChunks = true;
    const bodies = await Promise.all(
      pending.map((c) =>
        fetchers.fetchSignalChunkNdjson(this.race.id, c.name, signal)
      ),
    );

    let totalAdded = 0;
    for (let i = 0; i < pending.length; i++) {
      const chunk = pending[i];
      const text = bodies[i];
      if (text === null) continue;
      this.#seenChunkNames.add(chunk.name);
      if (chunk.seq > this.lastChunkSeq) this.lastChunkSeq = chunk.seq;
      totalAdded += this.applySignalNdjson(text);
    }
    return totalAdded;
  }

  async #loadLegacyFallbacks(
    fetchers: RaceMachineFetchers,
    signal?: AbortSignal,
  ): Promise<number> {
    const [timesText, liveText] = await Promise.all([
      fetchers.fetchLegacyTimesSnapshot
        ? fetchers.fetchLegacyTimesSnapshot(this.race.id, signal)
        : Promise.resolve(null),
      fetchers.fetchLegacyLiveSnapshot
        ? fetchers.fetchLegacyLiveSnapshot(this.race.id, signal)
        : Promise.resolve(null),
    ]);
    let added = 0;
    if (timesText) added += this.applyLegacyTimesNdjson(timesText);
    if (liveText) added += this.applyLegacyLiveNdjson(liveText);
    return added;
  }

  async syncOnce(fetchers: RaceMachineFetchers): Promise<number> {
    if (this.#inFlight || this.#stopped) return 0;
    if (this.phase === "upcoming") {
      this.hydrated = true;
      this.connected = true;
      this.#notify();
      return 0;
    }
    if (this.phase === "completed" && this.hydrated) {
      return 0;
    }

    this.#inFlight = true;
    const ac = new AbortController();
    this.#abort = ac;

    try {
      let added = 0;

      // Completed races hydrate directly from meta.json's immutable chunk manifest
      // (0 Worker invocations, 0 D1 reads, 0 polling!)
      if (
        !this.hydrated &&
        this.phase === "completed" &&
        Array.isArray(this.race.signalChunks) &&
        this.race.signalChunks.length > 0
      ) {
        added += await this.#loadChunks(
          this.race.signalChunks,
          fetchers,
          ac.signal,
        );
        this.hydrated = true;
        this.connected = true;
        this.#notify();
        return added;
      }

      const manifest = await fetchers.fetchChunkManifest(
        this.race.id,
        this.lastChunkSeq,
        ac.signal,
      );

      if (manifest) {
        this.phase = manifest.status;
        this.connected = true;
        if (manifest.chunks.length > 0) {
          added += await this.#loadChunks(
            manifest.chunks,
            fetchers,
            ac.signal,
          );
        } else if (!this.hydrated && this.lastChunkSeq === 0) {
          added += await this.#loadLegacyFallbacks(fetchers, ac.signal);
        }
        this.hydrated = true;
        this.#notify();
        return added;
      }

      if (!this.hydrated) {
        const legacyAdded = await this.#loadLegacyFallbacks(fetchers, ac.signal);
        if (legacyAdded > 0) {
          this.connected = true;
          this.hydrated = true;
          this.#notify();
          return legacyAdded;
        }
      }

      this.connected = false;
      this.#notify();
      return 0;
    } catch (err) {
      if ((err as { name?: string })?.name !== "AbortError") {
        this.connected = false;
        this.#notify();
      }
      return 0;
    } finally {
      this.#inFlight = false;
      if (this.#abort === ac) this.#abort = null;
    }
  }

  #nextPollDelayMs(): number {
    if (this.#quietTicks <= 2) return 3_000;
    if (this.#quietTicks <= 5) return 5_000;
    if (this.#quietTicks <= 10) return 8_000;
    return 12_000;
  }

  #scheduleNext() {
    if (this.#stopped || this.phase !== "live" || !this.#fetchers) return;
    if (typeof document !== "undefined" && document.hidden) return;
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    this.#timer = setTimeout(async () => {
      this.#timer = null;
      if (this.#stopped || this.phase !== "live" || !this.#fetchers) return;
      const added = await this.syncOnce(this.#fetchers);
      this.#quietTicks = added > 0 ? 0 : this.#quietTicks + 1;
      this.#scheduleNext();
    }, this.#nextPollDelayMs());
  }

  start(fetchers: RaceMachineFetchers) {
    this.stop();
    this.#stopped = false;
    this.#fetchers = fetchers;
    this.#quietTicks = 0;

    if (typeof document !== "undefined") {
      this.#onVisibilityChange = () => {
        if (this.#stopped || this.phase !== "live" || !this.#fetchers) return;
        if (document.hidden) {
          if (this.#timer !== null) {
            clearTimeout(this.#timer);
            this.#timer = null;
          }
        } else {
          this.#quietTicks = 0;
          void this.syncOnce(this.#fetchers).then(() => this.#scheduleNext());
        }
      };
      document.addEventListener("visibilitychange", this.#onVisibilityChange);
    }

    void this.syncOnce(fetchers).then((added) => {
      if (added > 0) this.#quietTicks = 0;
      this.#scheduleNext();
    });
  }

  stop() {
    this.#stopped = true;
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    this.#abort?.abort();
    this.#abort = null;
    this.#inFlight = false;
    if (this.#onVisibilityChange && typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.#onVisibilityChange);
      this.#onVisibilityChange = null;
    }
  }
}
