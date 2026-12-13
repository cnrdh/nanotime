import { resolveStartNs } from "t0/server/timing/engine.ts";
import {
  compareSignalEvents,
  type RaceSignalEvent,
} from "t0/server/timing/signal_event.ts";
import type { Race, SignalChunk, Starter } from "t0/server/types.ts";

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
}

const pad2 = (n: number) => String(n).padStart(2, "0");
const pad3 = (n: number) => String(n).padStart(3, "0");

const clockFromNs = (ns: bigint, timeZone: string): string => {
  const zdt = new Temporal.ZonedDateTime(ns, timeZone);
  return `${pad2(zdt.hour)}:${pad2(zdt.minute)}:${pad2(zdt.second)}.${pad3(zdt.millisecond)}`;
};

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
 * Client-side Race State Machine consuming nanotime-sorted interpreted
 * `RaceSignalEvent` streams (from immutable R2 `signal/*.ndjson` chunks today,
 * or from Golang SSE deltas tomorrow).
 *
 * Supports all sources (`emit`, `camera`, `manual`, `photocell`, `rfid`) and
 * immutable edits (`pass`, `gate`, `start`, `tag`, `flag`, `void`) with full
 * blame (`by`, `at`, `src`, `note`, `raw`) and deterministic replay.
 */
export class RaceStateMachine {
  readonly race: Race;
  readonly timeZone: string;
  phase: RacePhase;
  hydrated = false;
  lastChunkSeq = 0;
  connected = false;

  readonly #athletesById = new Map<string, Starter>();
  readonly #athletesByBib = new Map<number, Starter>();
  readonly #tagToAthletes = new Map<string, Starter[]>();
  readonly #seenEventIds = new Set<string>();
  readonly #voidedTargets = new Set<string>();
  readonly #seenChunkNames = new Set<string>();
  readonly #listeners = new Set<() => void>();
  readonly #signalLog: RaceSignalEvent[] = [];
  readonly #events: ClientLiveEvent[] = [];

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
   * Apply interpreted `RaceSignalEvent` objects (from R2 `signal/*.ndjson` or
   * future Golang SSE deltas). Idempotent on `event.id`, preserves total `ns` order.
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

    for (const ev of fresh) {
      this.#signalLog.push(ev);

      if (ev.op === "void") {
        this.#voidedTargets.add(ev.target);
        // Remove any previously emitted derived pass matching the voided target
        for (let i = this.#events.length - 1; i >= 0; i--) {
          if (this.#events[i].eventId === ev.target) {
            this.#events.splice(i, 1);
          }
        }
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
        }
        continue;
      }

      if (ev.op === "pass") {
        if (this.#voidedTargets.has(ev.id)) continue;
        const sigNs = BigInt(ev.ns);
        const bearers: Starter[] = [];
        if (ev.athleteId) {
          const a = this.#athletesById.get(ev.athleteId);
          if (a) bearers.push(a);
        } else if (ev.bib !== undefined) {
          const a = this.#athletesByBib.get(ev.bib);
          if (a) bearers.push(a);
        } else if (ev.tag) {
          bearers.push(...(this.#tagToAthletes.get(ev.tag) ?? []));
        }

        const station = resolveStation(this.race, ev.timer, ev.station);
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
          addedPasses++;
        }
      }
    }

    return addedPasses;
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

  /** Fallback for races without signal chunks (e.g. EliteTiming UI imports). */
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
        } else if (
          !this.hydrated &&
          this.lastChunkSeq === 0 &&
          fetchers.fetchLegacyLiveSnapshot
        ) {
          const legacy = await fetchers.fetchLegacyLiveSnapshot(
            this.race.id,
            ac.signal,
          );
          if (legacy) added += this.applyLegacyLiveNdjson(legacy);
        }
        this.hydrated = true;
        this.#notify();
        return added;
      }

      if (!this.hydrated && fetchers.fetchLegacyLiveSnapshot) {
        const legacy = await fetchers.fetchLegacyLiveSnapshot(
          this.race.id,
          ac.signal,
        );
        if (legacy !== null) {
          added += this.applyLegacyLiveNdjson(legacy);
          this.connected = true;
          this.hydrated = true;
          this.#notify();
          return added;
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
