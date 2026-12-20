import type {
  IdealResultSummary,
  RacePassRecord,
} from "../../server/storage/types.ts";
import {
  computeIdealDiagnostics,
  formatIdealFinishPair,
  formatIdealRunsPair,
  getIdealBucketResolutionMs,
  type IdealBucketGroup,
  type IdealDiagnostics,
} from "../../server/timing/ideal.ts";
import {
  type ReducedAthleteSignal,
  type ReducedLiveEvent,
  type ReducedRaceState,
  reduceRaceState,
  zdtIsoFromNs,
} from "../../server/timing/reduce_race.ts";
import { decodeSignalFrame } from "../../server/timing/signal_binary.ts";
import {
  parseTimeSignal,
  type TimeSignalEvent,
} from "../../server/timing/signal_event.ts";
import type { Race, SignalChunk, Starter } from "../../server/types.ts";
import { RaceTransport } from "./race_transport.ts";

export type RacePhase = "upcoming" | "live" | "completed";
export type RaceWsAudience = "public" | "operator";
export type RaceMetaReason =
  | "setup"
  | "startlist"
  | "sync"
  | "signal"
  | "lifecycle";

export type RaceWsServerEvent =
  | {
    type: "hello";
    raceId: string;
    status: RacePhase;
    public: boolean;
    latestSeq: number;
  }
  | {
    type: "chunks";
    raceId: string;
    audience: RaceWsAudience;
    chunks: SignalChunk[];
    latestSeq: number;
    status?: RacePhase;
  }
  | {
    type: "meta";
    raceId: string;
    audience: RaceWsAudience;
    status: RacePhase;
    public: boolean;
    reason: RaceMetaReason;
  };

export type ClientLiveEvent = ReducedLiveEvent;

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

export type ClientAthleteSignal = ReducedAthleteSignal;

export interface ClientRunEntry {
  run: number;
  label?: string;
  start: string;
  finish: string | null;
  used: string | null;
  timer?: string;
  tag?: string;
  passes: ClientAthletePass[];
}

export interface ClientIdealGroupEntry {
  athlete: Starter;
  entry: ClientAthleteTimeEntry;
  ideal: IdealResultSummary;
  rank: number;
  bucketSeconds: number;
  finishFormatted: string;
  runsFormatted: string;
}

export type IdealGroupFilter =
  | string
  | {
    query?: string;
    topN?: number;
    predicate?: (athlete: Starter, entry: ClientAthleteTimeEntry) => boolean;
  };

export interface ClientAthleteTimeEntry {
  id: string;
  athlete: string;
  status: string | null;
  start: string | null;
  finish: string | null;
  used: string | null;
  passes: ClientAthletePass[];
  allSignals: ClientAthleteSignal[];
  runs?: ClientRunEntry[];
  ideal?: IdealResultSummary;
}

export interface AthleteAuditEntry {
  event: TimeSignalEvent;
  voided: boolean;
}

const normalizeClientStarter = (a: Starter): Starter => {
  const copy: Starter = { ...a, tags: [...(a.tags ?? [])] };
  if (copy.start !== undefined && copy.start !== null && typeof copy.start !== "bigint") {
    try { copy.start = BigInt(copy.start); } catch { delete copy.start; }
  }
  if (copy.finish !== undefined && copy.finish !== null && typeof copy.finish !== "bigint") {
    try { copy.finish = BigInt(copy.finish); } catch { delete copy.finish; }
  }
  return copy;
};

export interface ChunkManifestResponse {
  competitionConfig?: Pick<Race, "competition" | "startType" | "runs" | "sprint" | "timing">;
  raceId: string;
  status: RacePhase;
  chunks: SignalChunk[];
}

export type SignalChunkPayload = Uint8Array | string;

export interface RaceMachineFetchers {
  /** Operator reviews must see decisions saved after a completed race's cached metadata. */
  preferFreshManifest?: boolean;
  fetchChunkManifest: (
    raceId: string,
    afterSeq: number,
    signal?: AbortSignal,
  ) => Promise<ChunkManifestResponse | null>;
  fetchSignalChunk?: (
    raceId: string,
    name: string,
    signal?: AbortSignal,
  ) => Promise<SignalChunkPayload | null>;
  /** @deprecated Alias for `fetchSignalChunk` (still accepts both `.nt0` binary and `.ndjson` text). */
  fetchSignalChunkNdjson?: (
    raceId: string,
    name: string,
    signal?: AbortSignal,
  ) => Promise<SignalChunkPayload | null>;
  fetchLegacyLiveSnapshot?: (
    raceId: string,
    signal?: AbortSignal,
  ) => Promise<string | null>;
  fetchLegacyTimesSnapshot?: (
    raceId: string,
    signal?: AbortSignal,
  ) => Promise<string | null>;
  createWebSocket?: (url: string) => WebSocket;
  fetchRaceMeta?: (
    raceId: string,
    signal?: AbortSignal,
  ) => Promise<Race | null>;
  fetchStartlist?: (
    raceId: string,
    signal?: AbortSignal,
  ) => Promise<Starter[] | null>;
}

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

/**
 * Unified Client-Side Race State Machine.
 *
 * Consumes immutable nanotime-sorted `RaceSignalEvent` streams (from R2
 * `signal/*.ndjson` chunks today, or Golang SSE deltas in C3) and derives all
 * UI views — Results, Direkte (live feed), Startlist, Athlete Sheet, and Debug
 * — via the exact shared pure `reduceRaceState()` reducer used on the server.
 */
export class RaceStateMachine {
  race: Race;
  timeZone: string;
  phase: RacePhase;
  hydrated = false;
  lastChunkSeq = 0;
  connected = false;
  version = 0;
  /** Incremented whenever retroactive edits or out-of-order passes alter prior event order/contents. */
  rebuildGeneration = 0;

  #initialStarters: readonly Starter[];
  readonly #seenEventIds = new Set<string>();
  readonly #seenChunkNames = new Set<string>();
  readonly #listeners = new Set<() => void>();
  readonly #rawEvents: TimeSignalEvent[] = [];
  readonly #legacyEvents: ClientLiveEvent[] = [];
  readonly #legacyResults = new Map<string, ClientAthleteTimeEntry>();

  #hasSignalChunks = false;
  #reducedVersion = -1;
  #reduced: ReducedRaceState | null = null;
  #resultsCacheVersion = -1;
  #resultsCache = new Map<string, ClientAthleteTimeEntry>();
  #lastEventTailNs: bigint | null = null;

  #handlingWsMeta = false;
  readonly #transport: RaceTransport;

  get transportMode(): "ws" | "polling" {
    return this.#transport.transportMode;
  }

  constructor(race: Race, athletes: Starter[]) {
    this.race = race;
    this.timeZone = race.active?.timeZone || "Europe/Oslo";
    this.phase = inferRacePhase(race);
    this.#hasSignalChunks = Array.isArray(race.signalChunks) &&
      race.signalChunks.length > 0;
    // Deep-copy once so initial starter snapshots remain strictly immutable across replays
    this.#initialStarters = athletes.map(normalizeClientStarter);
    this.#transport = new RaceTransport({
      getRaceId: () => this.race.id,
      getPhase: () => this.phase,
      setPhase: (phase) => {
        this.phase = phase;
      },
      inferPhase: () => inferRacePhase(this.race),
      getLastChunkSeq: () => this.lastChunkSeq,
      hasSeenChunks: () => this.#seenChunkNames.size > 0,
      isHydrated: () => this.hydrated,
      setConnected: (connected) => {
        this.connected = connected;
      },
      notify: () => this.#notify(),
      runSyncOnce: (fetchers, signal) => this.#runSyncOnce(fetchers, signal),
      runRefreshFromServer: (fetchers, reset, signal) =>
        this.#runRefreshFromServer(fetchers, reset, signal),
      applyWsChunks: (chunks, fetchers, ensureCatchUp, isStale) =>
        this.#applyWsChunks(chunks, fetchers, ensureCatchUp, isStale),
      applyWsMeta: (event, fetchers, isStale) =>
        this.#applyWsMeta(event, fetchers, isStale),
      finalizeCompletedMetaAndChunks: (fetchers, opts, isStale) =>
        this.#finalizeCompletedMetaAndChunks(fetchers, opts, isStale),
    });
  }

  #getReduced(): ReducedRaceState {
    if (this.#reduced && this.#reducedVersion === this.version) {
      return this.#reduced;
    }
    this.#reduced = reduceRaceState({
      race: this.race,
      initialStarters: this.#initialStarters,
      events: this.#rawEvents,
      includeLiveEvents: true,
    });
    this.#reducedVersion = this.version;
    return this.#reduced;
  }

  /** Whether this race has raw/interpreted signal chunks (vs legacy precomputed-only import). */
  get hasSignalSource(): boolean {
    return this.#hasSignalChunks || this.#rawEvents.length > 0;
  }

  /** Nanotime-ordered interpreted signal log (all sources, immutable, with blame). */
  get signalLog(): readonly TimeSignalEvent[] {
    return this.#getReduced().signalLog;
  }

  /** Derived live pass feed (excluding voided events). */
  get events(): readonly ClientLiveEvent[] {
    if (!this.hasSignalSource && this.#legacyEvents.length > 0) {
      return this.#legacyEvents;
    }
    return this.#getReduced().liveEvents;
  }

  /** Current athlete state after replaying non-voided start/tag/flag/gate events. */
  getAthlete(id: string): Starter | undefined {
    return this.#getReduced().athletesById.get(id);
  }

  getSprintResults() { return this.#getReduced().sprint; }

  /** All starters sorted by bib, reflecting live start/tag/flag/gate edits. */
  getAthletes(): readonly Starter[] {
    return this.#getReduced().athletes;
  }

  /**
   * Memoized per-athlete results map computed via the shared pure
   * `reduceRaceState()` engine (or legacy precomputed `times.ndjson` for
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
      if (this.race.competition === "ideal") {
        this.#recomputeLegacyIdealRanks(out);
      }
      this.#resultsCache = out;
      this.#resultsCacheVersion = this.version;
      return out;
    }

    const reduced = this.#getReduced();
    const mapPass = (p: RacePassRecord): ClientAthletePass => ({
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
    });

    for (const athlete of reduced.athletes) {
      const result = reduced.resultsByAthleteId.get(athlete.id);
      const activeCount = reduced.activeSignalCountByAthleteId.get(athlete.id) ?? 0;
      const legacyFallback = this.#legacyResults.get(athlete.id);

      if (
        activeCount === 0 &&
        !reduced.touchedAthleteIds.has(athlete.id) &&
        !this.hasSignalSource &&
        legacyFallback
      ) {
        out.set(athlete.id, legacyFallback);
        continue;
      }

      if (!result) continue;

      const start = result.startNs !== null
        ? zdtIsoFromNs(result.startNs, this.timeZone)
        : null;
      const finish = result.finishNs !== null
        ? zdtIsoFromNs(result.finishNs, this.timeZone)
        : null;

      const passes: ClientAthletePass[] = result.passes.map(mapPass);
      const runs: ClientRunEntry[] | undefined = result.runs
        ? result.runs.map((r) => ({
          run: r.run,
          ...(r.label !== undefined ? { label: r.label } : {}),
          start: zdtIsoFromNs(r.startNs, this.timeZone),
          finish: r.finishNs !== null ? zdtIsoFromNs(r.finishNs, this.timeZone) : null,
          used: r.usedDurationIso,
          ...(r.timer !== undefined ? { timer: r.timer } : {}),
          ...(r.tag !== undefined ? { tag: r.tag } : {}),
          passes: r.passes.map(mapPass),
        }))
        : undefined;

      out.set(athlete.id, {
        id: athlete.id,
        athlete: athlete.id,
        status: result.status,
        start,
        finish,
        used: result.usedDurationIso,
        passes,
        allSignals: reduced.auditSignalsByAthleteId.get(athlete.id) ?? [],
        ...(runs !== undefined ? { runs } : {}),
        ...(result.ideal !== undefined ? { ideal: result.ideal } : {}),
      });
    }

    this.#resultsCache = out;
    this.#resultsCacheVersion = this.version;
    return out;
  }

  #recomputeLegacyIdealRanks(entries: Map<string, ClientAthleteTimeEntry>): void {
    const bucketResMs = getIdealBucketResolutionMs(this.race);
    const athletesById = new Map(this.#initialStarters.map((a) => [a.id, a]));
    const paired: { id: string; entry: ClientAthleteTimeEntry; ideal: IdealResultSummary; bib: number }[] = [];
    for (const [id, entry] of entries) {
      if (!entry.ideal) continue;
      const ath = athletesById.get(id);
      paired.push({ id, entry, ideal: entry.ideal, bib: ath?.bib ?? 999_999 });
    }
    paired.sort((a, b) =>
      a.ideal.diffMs - b.ideal.diffMs ||
      a.bib - b.bib ||
      a.id.localeCompare(b.id)
    );
    let currentBucket: number | null = null;
    let currentRank = 0;
    for (const item of paired) {
      const bucketSeconds = Math.floor(item.ideal.diffMs / bucketResMs) + 1;
      if (bucketSeconds !== currentBucket) {
        currentBucket = bucketSeconds;
        currentRank += 1;
      }
      entries.set(item.id, {
        ...item.entry,
        ideal: {
          ...item.ideal,
          bucketSeconds,
          rank: currentRank,
        },
      });
    }
  }

  /**
   * Computes grouped Ideal-time leaderboard buckets (`<1 s`, `<2 s`, ...) with
   * dense sequential ranking across non-empty buckets. Any search/filter runs
   * AFTER rank assignment so filtered athletes retain their true overall rank.
   */
  getIdealGroups(
    filter?: IdealGroupFilter,
  ): IdealBucketGroup<ClientIdealGroupEntry>[] {
    const bucketResMs = getIdealBucketResolutionMs(this.race);
    const athletes = this.getAthletes();
    const results = this.getResults();
    const reduced = this.hasSignalSource ? this.#getReduced() : null;

    const rawPaired: {
      athlete: Starter;
      entry: ClientAthleteTimeEntry;
      ideal: IdealResultSummary;
      diffNs: bigint | null;
      bucketSeconds: number;
    }[] = [];

    for (const athlete of athletes) {
      const entry = results.get(athlete.id);
      if (!entry?.ideal) continue;
      const diffNs = reduced?.resultsByAthleteId.get(athlete.id)?.usedNs ?? null;
      const bucketSeconds = Math.floor(entry.ideal.diffMs / bucketResMs) + 1;
      rawPaired.push({
        athlete,
        entry,
        ideal: entry.ideal,
        diffNs,
        bucketSeconds,
      });
    }

    rawPaired.sort((a, b) => {
      if (a.diffNs !== null && b.diffNs !== null) {
        if (a.diffNs < b.diffNs) return -1;
        if (a.diffNs > b.diffNs) return 1;
      }
      if (a.ideal.diffMs !== b.ideal.diffMs) {
        return a.ideal.diffMs - b.ideal.diffMs;
      }
      const bibDiff = (a.athlete.bib ?? 999_999) - (b.athlete.bib ?? 999_999);
      if (bibDiff !== 0) return bibDiff;
      return a.athlete.id.localeCompare(b.athlete.id);
    });

    const totalByBucket = new Map<number, number>();
    const rankByBucket = new Map<number, number>();
    let currentBucket: number | null = null;
    let currentRank = 0;

    const rankedEntries: ClientIdealGroupEntry[] = rawPaired.map((item) => {
      if (item.bucketSeconds !== currentBucket) {
        currentBucket = item.bucketSeconds;
        currentRank += 1;
        rankByBucket.set(item.bucketSeconds, currentRank);
      }
      totalByBucket.set(
        item.bucketSeconds,
        (totalByBucket.get(item.bucketSeconds) ?? 0) + 1,
      );
      const rankedIdeal: IdealResultSummary = {
        ...item.ideal,
        bucketSeconds: item.bucketSeconds,
        rank: currentRank,
      };
      return {
        athlete: item.athlete,
        entry: { ...item.entry, ideal: rankedIdeal },
        ideal: rankedIdeal,
        rank: currentRank,
        bucketSeconds: item.bucketSeconds,
        finishFormatted: formatIdealFinishPair(rankedIdeal),
        runsFormatted: formatIdealRunsPair(rankedIdeal),
      };
    });

    const queryStr = typeof filter === "string"
      ? filter.trim().toLowerCase()
      : (filter?.query ?? "").trim().toLowerCase();
    const predicate = typeof filter === "object" && filter !== null
      ? filter.predicate
      : undefined;
    const topN = typeof filter === "object" && filter !== null
      ? filter.topN
      : undefined;

    let filtered = rankedEntries;
    if (predicate) {
      filtered = filtered.filter((item) => predicate(item.athlete, item.entry));
    }
    if (queryStr) {
      filtered = filtered.filter(({ athlete }) => {
        const fullName = `${athlete.gn ?? ""} ${athlete.fn ?? ""}`.trim();
        const tagsStr = [
          athlete.tag1 ?? "",
          athlete.tag2 ?? "",
          ...(athlete.tags ?? []),
        ].join(" ");
        const haystack = [
          athlete.bib !== undefined ? String(athlete.bib) : "",
          fullName,
          athlete.club ?? "",
          tagsStr,
        ]
          .join(" ")
          .toLowerCase();
        return haystack.includes(queryStr);
      });
    }
    if (typeof topN === "number" && topN > 0) {
      filtered = filtered.slice(0, topN);
    }

    const groups: IdealBucketGroup<ClientIdealGroupEntry>[] = [];
    let group: IdealBucketGroup<ClientIdealGroupEntry> | null = null;
    for (const item of filtered) {
      if (!group || group.bucketSeconds !== item.bucketSeconds) {
        group = {
          bucketSeconds: item.bucketSeconds,
          label: `<${item.bucketSeconds} s`,
          rank: rankByBucket.get(item.bucketSeconds) ?? item.rank,
          totalCount: totalByBucket.get(item.bucketSeconds) ?? 0,
          entries: [],
        };
        groups.push(group);
      }
      group.entries.push(item);
    }
    return groups;
  }

  /** Operator Ideal-time diagnostics from unredacted signal log. */
  getIdealDiagnostics(): IdealDiagnostics {
    return computeIdealDiagnostics(
      this.race,
      this.#getReduced().signalLog,
      this.#initialStarters,
    );
  }

  /** O(1) derived result + full signal/blame list for a single athlete. */
  getAthleteResult(athleteId: string): ClientAthleteTimeEntry | null {
    return this.getResults().get(athleteId) ?? null;
  }

  /** All immutable signal events affecting an athlete (passes, starts, tags, flags). */
  getAthleteAudit(athleteId: string): TimeSignalEvent[] {
    const reduced = this.#getReduced();
    const athlete = reduced.athletesById.get(athleteId);
    const tagSet = new Set((athlete?.tags ?? []).map(String));
    const bib = athlete?.bib;
    return reduced.signalLog.filter((ev) => {
      switch (ev.op) {
        case "pass":
        case "start":
          if (ev.athleteId) {
            return ev.athleteId === athleteId;
          }
          if (ev.bib !== undefined && ev.bib !== null) {
            return bib !== undefined && ev.bib === bib;
          }
          return Boolean(ev.tag && tagSet.has(ev.tag));
        case "tag":
        case "flag":
          return ev.athleteId === athleteId;
        default:
          return false;
      }
    });
  }

  #applyCompetitionConfig(config: ChunkManifestResponse["competitionConfig"]): void {
    if (!config) return;
    const { competition, startType, runs, sprint, timing } = this.race;
    const nextConfig = {
      competition: config.competition ?? "standard",
      startType: config.startType,
      runs: config.runs,
      sprint: config.sprint,
      timing: config.timing !== undefined ? config.timing : timing,
    };
    if (
      JSON.stringify({ competition: competition ?? "standard", startType, runs, sprint, timing }) ===
        JSON.stringify(nextConfig)
    ) {
      return;
    }
    this.updateRace({
      ...this.race,
      competition: undefined,
      startType: undefined,
      runs: undefined,
      sprint: undefined,
      ...nextConfig,
    });
  }

  /** Update race metadata in place without tearing down live polling or subscribers. */
  updateRace(nextRace: Race): void {
    const prevPhase = this.phase;
    this.race = nextRace;
    this.timeZone = nextRace.active?.timeZone || "Europe/Oslo";
    this.phase = inferRacePhase(nextRace);
    this.#hasSignalChunks = Array.isArray(nextRace.signalChunks) &&
      nextRace.signalChunks.length > 0;
    this.#reduced = null;
    this.#reducedVersion = -1;
    this.#resultsCacheVersion = -1;
    this.version++;
    this.rebuildGeneration++;
    if (!this.#handlingWsMeta) {
      const becameActiveOrLive =
        (prevPhase === "upcoming" && this.phase !== "upcoming") ||
        (prevPhase !== "live" && this.phase === "live");
      if (becameActiveOrLive) {
        this.#transport.handlePhaseTransition(this.phase, () => {
          this.hydrated = false;
        });
      }
    }
    this.#notify();
  }

  /** Audit entries paired with their active `voided` status from `voidedTargets`. */
  getAthleteAuditEntries(athleteId: string): AthleteAuditEntry[] {
    const reduced = this.#getReduced();
    const voidedTargets = reduced.voidedTargets;
    return this.getAthleteAudit(athleteId).map((event) => ({
      event,
      voided: voidedTargets.has(event.id),
    }));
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

  /**
   * Apply interpreted `RaceSignalEvent` objects (from R2 `signal/*.ndjson`,
   * operator edits via `POST /api/race/:id/signal`, or future Golang SSE deltas).
   * Idempotent on `event.id`, replays cleanly from immutable initial starters
   * so retroactive `tag` / `start` / `gate` / `flag` / `void` edits are exact.
   */
  applySignalEvents(incoming: TimeSignalEvent[]): number {
    const fresh: TimeSignalEvent[] = [];
    let isRetroactive = false;

    for (const ev of incoming) {
      if (!ev || !ev.id || this.#seenEventIds.has(ev.id)) continue;
      this.#seenEventIds.add(ev.id);
      fresh.push(ev);

      if (ev.op !== "pass") {
        isRetroactive = true;
      } else {
        const evNs = ev.ns;
        if (this.#lastEventTailNs !== null && evNs < this.#lastEventTailNs) {
          isRetroactive = true;
        }
        if (this.#lastEventTailNs === null || evNs > this.#lastEventTailNs) {
          this.#lastEventTailNs = evNs;
        }
      }
    }
    if (fresh.length === 0) return 0;

    for (const ev of fresh) {
      this.#rawEvents.push(ev);
    }
    if (isRetroactive) {
      this.rebuildGeneration++;
    }
    this.version++;
    return fresh.length;
  }

  /** Apply an operator event immediately and notify all subscribed UI views. */
  ingestLocalEvents(events: TimeSignalEvent[]): number {
    const applied = this.applySignalEvents(events);
    if (applied > 0) this.#notify();
    return applied;
  }

  /** Replace the baseline startlist in place and recompute derived views. */
  updateInitialStarters(starters: Starter[]): void {
    this.#initialStarters = starters.map(normalizeClientStarter);
    this.#reduced = null;
    this.#reducedVersion = -1;
    this.#resultsCacheVersion = -1;
    this.rebuildGeneration++;
    this.version++;
    this.#notify();
  }

  applySignalNdjson(text: string): number {
    const parsed: TimeSignalEvent[] = [];
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        parsed.push(parseTimeSignal(JSON.parse(trimmed)));
      } catch {
        // ignore malformed line
      }
    }
    return this.applySignalEvents(parsed);
  }

  applySignalBinary(bytes: Uint8Array): number {
    try {
      return this.applySignalEvents(decodeSignalFrame(bytes));
    } catch {
      return 0;
    }
  }

  applySignalChunk(payload: SignalChunkPayload): number {
    return typeof payload === "string"
      ? this.applySignalNdjson(payload)
      : this.applySignalBinary(payload);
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
          ...(Array.isArray(raw.runs) ? { runs: raw.runs } : {}),
          ...(raw.ideal ? { ideal: raw.ideal } : {}),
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
        this.#legacyEvents.push({
          eventId: evId,
          ns: "0",
          UnitId: Number(p.UnitId ?? 0),
          IncidentNumber: Number(p.IncidentNumber ?? 0),
          IncidentTimeStamp: String(p.IncidentTimeStamp ?? ""),
          used: (p.used as string | null) ?? null,
          src: "emit",
          by: `emit:${p.UnitId ?? ""}`,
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
  ): Promise<{ added: number; hadFailure: boolean }> {
    const pending = chunks
      .filter((c) => !this.#seenChunkNames.has(c.name))
      .sort((a, b) => a.seq - b.seq);
    if (pending.length === 0) return { added: 0, hadFailure: false };

    this.#hasSignalChunks = true;
    const fetchChunk = fetchers.fetchSignalChunk ?? fetchers.fetchSignalChunkNdjson;
    const bodies = await Promise.all(
      pending.map((c) =>
        fetchChunk
          ? fetchChunk(this.race.id, c.name, signal)
          : Promise.resolve(null)
      ),
    );

    let totalAdded = 0;
    let hadFailure = false;
    for (let i = 0; i < pending.length; i++) {
      const chunk = pending[i];
      const payload = bodies[i];
      if (payload === null) {
        hadFailure = true;
        continue;
      }
      this.#seenChunkNames.add(chunk.name);
      totalAdded += this.applySignalChunk(payload);
    }

    // Advance lastChunkSeq contiguously across all manifest chunks so a failed earlier
    // chunk is retried on the next poll, and once recovered, already-seen later chunks count too.
    const allSorted = [...chunks].sort((a, b) => a.seq - b.seq);
    for (const chunk of allSorted) {
      if (!this.#seenChunkNames.has(chunk.name)) break;
      if (chunk.seq > this.lastChunkSeq) {
        this.lastChunkSeq = chunk.seq;
      }
    }
    return { added: totalAdded, hadFailure };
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
    return this.#transport.syncOnce(fetchers);
  }

  async #runSyncOnce(
    fetchers: RaceMachineFetchers,
    signal: AbortSignal,
  ): Promise<number> {
    try {
      let added = 0;

      // Completed races hydrate directly from meta.json's immutable chunk manifest
      // (0 Worker invocations, 0 D1 reads, 0 polling!)
      if (
        !this.hydrated &&
        this.phase === "completed" &&
        !fetchers.preferFreshManifest &&
        Array.isArray(this.race.signalChunks) &&
        this.race.signalChunks.length > 0
      ) {
        const { added: chunkAdded, hadFailure } = await this.#loadChunks(
          this.race.signalChunks,
          fetchers,
          signal,
        );
        if (signal.aborted) return 0;
        added += chunkAdded;
        if (!hadFailure) {
          this.hydrated = true;
          this.connected = true;
        } else {
          this.connected = false;
        }
        this.#notify();
        return added;
      }

      const manifest = await fetchers.fetchChunkManifest(
        this.race.id,
        this.lastChunkSeq,
        signal,
      );
      if (signal.aborted) return 0;

      if (manifest) {
        this.#applyCompetitionConfig(manifest.competitionConfig);
        this.phase = manifest.status;
        let hadFailure = false;
        if (manifest.chunks.length > 0) {
          const res = await this.#loadChunks(
            manifest.chunks,
            fetchers,
            signal,
          );
          if (signal.aborted) return 0;
          added += res.added;
          hadFailure = res.hadFailure;
        } else if (!this.hydrated && this.lastChunkSeq === 0) {
          added += await this.#loadLegacyFallbacks(fetchers, signal);
          if (signal.aborted) return 0;
        }
        this.connected = !hadFailure;
        if (!hadFailure) {
          this.hydrated = true;
        }
        this.#notify();
        return added;
      }

      if (!this.hydrated) {
        const legacyAdded = await this.#loadLegacyFallbacks(fetchers, signal);
        if (signal.aborted) return 0;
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
      if ((err as { name?: string })?.name !== "AbortError" && !signal.aborted) {
        this.connected = false;
        this.#notify();
      }
      return 0;
    }
  }

  async #finalizeCompletedMetaAndChunks(
    fetchers: RaceMachineFetchers,
    opts: { metaAlreadyFetched?: boolean },
    isStale: () => boolean,
  ): Promise<boolean> {
    if (!opts.metaAlreadyFetched && fetchers.fetchRaceMeta) {
      try {
        const updatedRace = await fetchers.fetchRaceMeta(this.race.id);
        if (isStale()) return false;
        if (updatedRace) {
          this.#handlingWsMeta = true;
          try {
            this.updateRace(updatedRace);
          } finally {
            this.#handlingWsMeta = false;
          }
          this.phase = "completed";
        }
      } catch {
        // Fall through to chunk/manifest hydration
      }
    }

    if (isStale()) return false;

    if (
      Array.isArray(this.race.signalChunks) &&
      this.race.signalChunks.length > 0
    ) {
      const { hadFailure } = await this.#loadChunks(
        this.race.signalChunks,
        fetchers,
      );
      if (isStale()) return false;
      this.connected = !hadFailure;
      if (!hadFailure) {
        this.hydrated = true;
      }
      return false;
    }

    return !this.hydrated;
  }

  async #applyWsChunks(
    incoming: SignalChunk[],
    fetchers: RaceMachineFetchers,
    ensureCatchUp: () => Promise<boolean>,
    isStale: () => boolean,
  ): Promise<boolean> {
    const unseen = incoming.filter((c) => !this.#seenChunkNames.has(c.name));
    if (unseen.length > 0) {
      const sortedUnseen = [...unseen].sort((a, b) => a.seq - b.seq);
      let contiguousSeq = this.lastChunkSeq;
      let hasGap = false;
      for (const chunk of sortedUnseen) {
        if (chunk.seq > contiguousSeq + 1) {
          hasGap = true;
          break;
        }
        if (chunk.seq > contiguousSeq) {
          contiguousSeq = chunk.seq;
        }
      }

      if (hasGap) {
        const catchUpOk = await ensureCatchUp();
        if (!catchUpOk || isStale()) return false;
        let gapClosed = true;
        let expectedSeq = this.lastChunkSeq;
        for (const chunk of sortedUnseen) {
          if (chunk.seq > expectedSeq + 1) {
            gapClosed = false;
            break;
          }
          if (chunk.seq > expectedSeq) {
            expectedSeq = chunk.seq;
          }
        }
        if (gapClosed) {
          const { hadFailure } = await this.#loadChunks(incoming, fetchers);
          if (isStale()) return false;
          this.connected = !hadFailure;
          if (!hadFailure) {
            this.hydrated = true;
          }
        } else {
          this.connected = false;
        }
      } else {
        const { hadFailure } = await this.#loadChunks(incoming, fetchers);
        if (isStale()) return false;
        this.connected = !hadFailure;
        if (!hadFailure) {
          this.hydrated = true;
        }
      }
    } else {
      this.connected = true;
    }
    return true;
  }

  async #applyWsMeta(
    event: Extract<RaceWsServerEvent, { type: "meta" }>,
    fetchers: RaceMachineFetchers,
    isStale: () => boolean,
  ): Promise<{
    isCompleted: boolean;
    needsRefresh: boolean;
    metaAlreadyFetched: boolean;
  } | null> {
    const prevRace = this.race;
    const [updatedRace, updatedStarters] = await Promise.all([
      fetchers.fetchRaceMeta
        ? fetchers.fetchRaceMeta(this.race.id).catch(() => null)
        : Promise.resolve(null),
      fetchers.fetchStartlist
        ? fetchers.fetchStartlist(this.race.id).catch(() => null)
        : Promise.resolve(null),
    ]);
    if (isStale()) return null;

    this.#handlingWsMeta = true;
    try {
      if (updatedRace) {
        this.updateRace(updatedRace);
      }
      if (updatedStarters) {
        this.updateInitialStarters(updatedStarters);
      }
    } finally {
      this.#handlingWsMeta = false;
    }

    const isCompleted =
      event.status === "completed" || inferRacePhase(this.race) === "completed";
    if (isCompleted) {
      return {
        isCompleted: true,
        needsRefresh: false,
        metaAlreadyFetched: Boolean(updatedRace),
      };
    }

    const raceTimingChanged = Boolean(
      updatedRace &&
        (updatedRace.competition !== prevRace.competition ||
          updatedRace.startType !== prevRace.startType ||
          JSON.stringify(updatedRace.timing) !==
            JSON.stringify(prevRace.timing) ||
          JSON.stringify(updatedRace.groups) !==
            JSON.stringify(prevRace.groups) ||
          JSON.stringify(updatedRace.runs) !== JSON.stringify(prevRace.runs) ||
          JSON.stringify(updatedRace.sprint) !==
            JSON.stringify(prevRace.sprint) ||
          JSON.stringify(updatedRace.active) !==
            JSON.stringify(prevRace.active) ||
          updatedRace.public !== prevRace.public),
    );

    let needsRefresh = false;
    switch (event.reason) {
      case "sync":
      case "signal":
        needsRefresh = true;
        break;
      case "setup":
        needsRefresh = Boolean(
          !updatedRace || raceTimingChanged || fetchers.preferFreshManifest,
        );
        break;
      case "startlist":
        needsRefresh = !updatedStarters;
        break;
      case "lifecycle":
      default:
        break;
    }

    return {
      isCompleted: false,
      needsRefresh,
      metaAlreadyFetched: Boolean(updatedRace),
    };
  }

  async #runRefreshFromServer(
    fetchers: RaceMachineFetchers,
    reset: boolean,
    signal: AbortSignal,
  ): Promise<{ added: number; hadActivity: boolean }> {
    if (reset) {
      this.#seenEventIds.clear();
      this.#seenChunkNames.clear();
      this.#rawEvents.length = 0;
      this.#legacyEvents.length = 0;
      this.#legacyResults.clear();
      this.lastChunkSeq = 0;
      this.#lastEventTailNs = null;
      this.hydrated = false;
      this.#reduced = null;
      this.#reducedVersion = -1;
      this.#resultsCacheVersion = -1;
      this.version++;
      this.rebuildGeneration++;
    }

    try {
      let added = 0;
      const manifest = await fetchers.fetchChunkManifest(
        this.race.id,
        0,
        signal,
      );
      if (signal.aborted) return { added: 0, hadActivity: false };
      if (manifest) {
        this.#applyCompetitionConfig(manifest.competitionConfig);
        this.phase = manifest.status;
        let hadFailure = false;
        if (manifest.chunks.length > 0) {
          const res = await this.#loadChunks(manifest.chunks, fetchers, signal);
          if (signal.aborted) return { added: 0, hadActivity: false };
          added += res.added;
          hadFailure = res.hadFailure;
        } else {
          added += await this.#loadLegacyFallbacks(fetchers, signal);
          if (signal.aborted) return { added: 0, hadActivity: false };
        }
        this.connected = !hadFailure;
        if (!hadFailure) {
          this.hydrated = true;
        }
        this.#notify();
        return { added, hadActivity: added > 0 };
      }
      const legacyAdded = await this.#loadLegacyFallbacks(fetchers, signal);
      if (signal.aborted) return { added: 0, hadActivity: false };
      if (legacyAdded > 0) {
        this.connected = true;
        this.hydrated = true;
        this.#notify();
        return { added: legacyAdded, hadActivity: true };
      }
      return { added: 0, hadActivity: false };
    } catch (err) {
      if ((err as { name?: string })?.name !== "AbortError" && !signal.aborted) {
        this.connected = false;
        this.#notify();
      }
      return { added: 0, hadActivity: false };
    }
  }

  /**
   * Forces a fresh manifest fetch from seq 0 regardless of race phase
   * (`upcoming`, `live`, or already-hydrated `completed`). Used after an
   * explicit operator sync (`POST /api/race/:id/sync`) or when switching to
   * operator `?operator=1` chunk loading (`reset: true`).
   */
  async refreshFromServer(
    opts: { reset?: boolean; fetchers?: RaceMachineFetchers } = {},
  ): Promise<number> {
    return this.#transport.refreshFromServer(opts);
  }

  /** Resets seen chunks/events and reloads from seq 0 (e.g. upgrading to operator chunks). */
  async resetAndRefresh(fetchers?: RaceMachineFetchers): Promise<number> {
    return this.#transport.resetAndRefresh(fetchers);
  }

  start(fetchers: RaceMachineFetchers) {
    this.#transport.start(fetchers);
  }

  stop() {
    this.#transport.stop();
  }
}
