import { tagBadge, sectionTagCount, type TagReadEvidence } from "./tag_badge.ts";
import { html, LitElement, type PropertyValueMap } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { customElement, property, state } from "lit/decorators.js";
import { apiUrl, byCat, byGroup, fetchT0, readSignalChunkResponse } from "../helpers/t0api.ts";
import { countryName } from "../helpers/country.ts";
import { flagIcon, medalIcon } from "./badge_svg.ts";
import {
  formatDurationAtResolution,
  formatMsAtResolution,
  raceResolution,
  truncateMsToResolution,
} from "../helpers/duration.ts";
import { isSectionActiveNow } from "../helpers/active.ts";
import { raceAthleteHref } from "../helpers/links.ts";
import { t } from "../helpers/language.ts";
import { canEditRace } from "../helpers/race_auth.ts";
import { t0Icon } from "./icon.ts";
import {
  chipCheck,
  compareClassByAge,
  compareDistance,
  raceGeoSelect,
  raceSearchBox,
  raceCounts,
} from "./filter_bar.ts";
import { type GeoFilter, geoPredicate } from "../helpers/geo_filter.ts";
import { consume } from "@lit/context";
import {
  context,
  type ListViewMode,
  raceContext,
  T0AppContext,
  T0RaceContext,
} from "./context.ts";
import type { Race, Starter } from "t0/server/types.ts";
import type { IdealResultSummary } from "t0/server/storage/types.ts";
import { formatIdealRunsPair } from "t0/server/timing/ideal.ts";
import {
  type ChunkManifestResponse,
  type RaceMachineFetchers,
  RaceStateMachine,
} from "../timing/race_machine.ts";

interface LiveMessage {
  id: string;
  order: number;
  highlightUntil: number;
  seq: number;
  time: string;
  used: string | null;
  usedMs: number | null;
  usedFormatted: string;
  ideal?: IdealResultSummary;
  searchHay: string;
  station: { id: string; name: string; role: string };
  athlete: Starter;
}

const durationToMs = (iso: string | null): number | null => {
  if (!iso) return null;
  try {
    const ms = Temporal.Duration.from(iso).total({ unit: "milliseconds" });
    return Number.isFinite(ms) && ms >= 0 ? ms : null;
  } catch {
    return null;
  }
};

const LIVE_HIGHLIGHT_MS = 8_000;

interface StationStanding {
  rank: number;
  behind: string | null;
}

const computeSectionStationRanks = (
  rows: LiveMessage[],
  resolution: number,
): Map<string, StationStanding> => {
  // Keep at most 1 (fastest/earliest) entry per (station, athlete) so an athlete
  // can never occupy two ranks at the same station even on legacy live snapshots.
  const bestByStationAthlete = new Map<
    string,
    Map<string, { id: string; ms: number }>
  >();
  for (const m of rows) {
    const ms = m.usedMs;
    if (ms === null) continue;
    const key = m.station.name || m.station.id || "";
    let perAth = bestByStationAthlete.get(key);
    if (!perAth) {
      perAth = new Map();
      bestByStationAthlete.set(key, perAth);
    }
    const prev = perAth.get(m.athlete.id);
    if (!prev || ms < prev.ms) {
      perAth.set(m.athlete.id, { id: m.id, ms });
    }
  }
  const standings = new Map<string, StationStanding>();
  for (const perAth of bestByStationAthlete.values()) {
    const list = [...perAth.values()].sort((a, b) => a.ms - b.ms);
    const leaderTrunc = list.length > 0
      ? truncateMsToResolution(list[0].ms, resolution)
      : 0;
    for (let i = 0; i < list.length; i++) {
      const curTrunc = truncateMsToResolution(list[i].ms, resolution);
      const prevTrunc = i > 0
        ? truncateMsToResolution(list[i - 1].ms, resolution)
        : null;
      const rank = i > 0 && curTrunc === prevTrunc
        ? (standings.get(list[i - 1].id)?.rank ?? i + 1)
        : i + 1;
      const diffMs = curTrunc - leaderTrunc;
      const behind = i > 0 && diffMs > 0
        ? `+${formatMsAtResolution(diffMs, resolution)}`
        : null;
      standings.set(list[i].id, { rank, behind });
    }
  }
  return standings;
};

@customElement("t0-live")
export class T0Live extends LitElement {
  @consume({ context: context, subscribe: true })
  @state()
  accessor context!: T0AppContext;

  @consume({ context: raceContext, subscribe: true })
  @state()
  accessor race!: T0RaceContext;

  #src: EventSource | null = null;
  #machine: RaceStateMachine | null = null;
  #machineUnsub: (() => void) | null = null;
  #machineCursor = 0;
  #received = new Set<string>();
  #highlightUntil = new Map<string, number>();
  #highlightTimer: ReturnType<typeof setTimeout> | null = null;
  #startedRaceId = "";
  #initialBurstDone = false;
  #burstTimer: ReturnType<typeof setTimeout> | null = null;
  #flushRaf: number | null = null;
  #sseStartMs = 0;
  #firstMsgLogged = false;
  #renderCount = 0;
  #messages = new Map<string, LiveMessage[]>();
  #allMessages: LiveMessage[] = [];
  #catRanksCache = new Map<string, Map<string, StationStanding>>();
  #total = 0;

  @state()
  accessor #groupBy: "cat" | "flat" = "cat";

  @state()
  accessor #stationFilter = "";

  @state()
  accessor #sleep = 500;

  get #viewMode(): ListViewMode {
    return this.race?.filters?.viewMode ?? "cards";
  }
  set #viewMode(viewMode: ListViewMode) {
    this.race?.updateFilters?.({ viewMode });
  }

  get #catFilter(): string {
    return this.race?.filters?.cat ?? "";
  }
  set #catFilter(cat: string) {
    this.race?.updateFilters?.({ cat });
  }

  get #groupFilter(): string {
    return this.race?.filters?.group ?? "";
  }
  set #groupFilter(group: string) {
    this.race?.updateFilters?.({ group });
  }

  get #genderFilter(): "" | "f" | "m" {
    return this.race?.filters?.gender ?? "";
  }
  set #genderFilter(gender: "" | "f" | "m") {
    this.race?.updateFilters?.({ gender });
  }

  get #query(): string {
    return this.race?.filters?.query ?? "";
  }
  set #query(query: string) {
    this.race?.updateFilters?.({ query });
  }

  get #geo(): GeoFilter {
    return this.race?.filters?.geo ?? {};
  }
  set #geo(geo: GeoFilter) {
    this.race?.updateFilters?.({ geo });
  }

  get #filtersOpen(): boolean {
    return this.race?.filters?.filtersOpen ?? true;
  }
  set #filtersOpen(filtersOpen: boolean) {
    this.race?.updateFilters?.({ filtersOpen });
  }

  @property({ type: Boolean })
  accessor showDebug = false;

  @state()
  accessor #mode: "live" | "sim" = "live";

  @state()
  accessor #connected = false;

  @state()
  accessor #replayDone = false;

  #standaloneOperatorMode = false;

  override createRenderRoot() {
    return this;
  }

  #canEdit(): boolean {
    return canEditRace(this.context?.auth?.user, this.race);
  }

  #openDebug(opener: HTMLElement) {
    this.dispatchEvent(
      new CustomEvent("t0-open-race-sheet", {
        bubbles: true,
        composed: true,
        detail: {
          tab: "debug",
          opener,
        },
      }),
    );
  }

  #isPastRace(): boolean {
    const raw = this.race?.active?.until ?? this.race?.active?.from;
    if (!raw) return false;
    try {
      const zdt = Temporal.ZonedDateTime.from(String(raw));
      return Temporal.Instant.compare(zdt.toInstant(), Temporal.Now.instant()) <
        0;
    } catch {
      return false;
    }
  }

  override willUpdate(_p: PropertyValueMap<this>) {
    if (this.race?.id && this.#startedRaceId !== this.race.id) {
      this.#startedRaceId = this.race.id;
      this.#mode = this.#isPastRace() ? "sim" : "live";
      this.#startLiveMessageSourcing();
      return;
    }
    if (
      this.#machine &&
      this.#machine !== this.race?.machine &&
      this.context?.auth?.loaded
    ) {
      const wantOp = this.#canEdit() && this.race?.competition === "ideal";
      if (wantOp !== this.#standaloneOperatorMode) {
        this.#standaloneOperatorMode = wantOp;
        void this.#machine.resetAndRefresh(this.#createMachineFetchers());
      }
    }
  }

  #stopSourcing() {
    this.#src?.close();
    this.#src = null;
    this.#machineUnsub?.();
    this.#machineUnsub = null;
    if (this.#machine && this.#machine !== this.race?.machine) {
      this.#machine.stop();
    }
    this.#machine = null;
    this.#machineCursor = 0;
    if (this.#highlightTimer !== null) {
      clearTimeout(this.#highlightTimer);
      this.#highlightTimer = null;
    }
    if (this.#burstTimer !== null) {
      clearTimeout(this.#burstTimer);
      this.#burstTimer = null;
    }
    if (this.#flushRaf !== null) {
      cancelAnimationFrame(this.#flushRaf);
      this.#flushRaf = null;
    }
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.#stopSourcing();
    this.#startedRaceId = "";
  }

  #scheduleFlush() {
    if (this.#flushRaf !== null) return;
    this.#flushRaf = requestAnimationFrame(() => {
      this.#flushRaf = null;
      this.requestUpdate();
      this.#scheduleHighlightExpiry();
    });
  }

  #scheduleHighlightExpiry() {
    if (this.#highlightTimer !== null) clearTimeout(this.#highlightTimer);
    this.#highlightTimer = null;
    const now = performance.now();
    let next = Infinity;
    for (const [id, until] of this.#highlightUntil) {
      if (until <= now) this.#highlightUntil.delete(id);
      else next = Math.min(next, until);
    }
    if (Number.isFinite(next)) {
      this.#highlightTimer = setTimeout(() => {
        this.#highlightTimer = null;
        this.#scheduleFlush();
      }, Math.max(1, next - now));
    }
  }

  #ingestPayload(
    payload: Record<string, unknown>,
    explicitEventId?: string,
    rebuilding = false,
  ): boolean {
    const evId = explicitEventId ||
      (typeof payload.eventId === "string" ? payload.eventId : "") ||
      `${payload.UnitId ?? ""}:${payload.IncidentNumber ?? ""}:${
        payload.Id ?? ""
      }`;
    const seen = this.#received.has(evId);
    if (seen && !rebuilding) return false;

    const athlete = payload.athlete as Starter | undefined;
    if (!athlete || (!athlete.id && athlete.bib === undefined)) return false;
    if (!seen && this.#initialBurstDone) {
      this.#highlightUntil.set(evId, performance.now() + LIVE_HIGHLIGHT_MS);
    }
    if (evId) this.#received.add(evId);

    const used: string | null = (payload.used as string | null) ?? null;
    const station = (payload.station as LiveMessage["station"]) ??
      { id: "", name: "", role: "pass" };
    const time = String(payload.IncidentTimeStamp ?? "");
    const resolution = raceResolution(this.race);
    const ideal = this.race?.competition === "ideal" && this.#machine
      ? this.#machine.getAthleteResult(athlete.id)?.ideal
      : undefined;
    const msg: LiveMessage = {
      id: evId || String(payload.Id),
      order: this.#total + 1,
      highlightUntil: this.#highlightUntil.get(evId) ?? 0,
      seq: Number(payload.IncidentNumber ?? 0),
      time,
      used,
      usedMs: durationToMs(used),
      usedFormatted: ideal
        ? `${ideal.diffFormatted} s`
        : used
        ? formatDurationAtResolution(used, resolution)
        : time,
      ...(ideal ? { ideal } : {}),
      searchHay: `${athlete.bib ?? ""} ${athlete.gn ?? ""} ${
        athlete.fn ?? ""
      } ${athlete.club ?? ""} ${athlete.team ?? ""} ${athlete.cat ?? ""} ${
        athlete.group ?? ""
      } ${station.name ?? ""}`.toLowerCase(),
      station,
      athlete,
    };

    const catKey = athlete.cat ?? "";
    let catList = this.#messages.get(catKey);
    if (!catList) {
      catList = [];
      this.#messages.set(catKey, catList);
    }
    catList.unshift(msg);
    this.#catRanksCache.delete(catKey);
    this.#allMessages.unshift(msg);

    this.#total++;
    return true;
  }

  #createMachineFetchers(): RaceMachineFetchers {
    const isOperatorIdeal = Boolean(
      this.#canEdit() && this.race?.competition === "ideal",
    );
    this.#standaloneOperatorMode = isOperatorIdeal;
    if (isOperatorIdeal) {
      return {
        fetchChunkManifest: async (raceId, afterSeq, signal) => {
          const res = await fetch(
            apiUrl(`/race/${raceId}/chunks?after=${afterSeq}&operator=1`),
            { signal, credentials: "same-origin" },
          );
          if (!res.ok) return null;
          return (await res.json()) as ChunkManifestResponse;
        },
        fetchSignalChunk: async (raceId, name, signal) => {
          const res = await fetch(
            apiUrl(`/race/${raceId}/signal/${name}?operator=1`),
            { signal, credentials: "same-origin" },
          );
          return await readSignalChunkResponse(name, res);
        },
        fetchLegacyLiveSnapshot: async (raceId, signal) => {
          const res = await fetch(
            apiUrl(`/live/${raceId}/snapshot?operator=1`),
            { signal, credentials: "same-origin" },
          );
          return res.ok ? await res.text() : null;
        },
      };
    }
    return {
      fetchChunkManifest: async (raceId, afterSeq, signal) => {
        const res = await fetch(
          apiUrl(`/race/${raceId}/chunks?after=${afterSeq}`),
          { signal },
        );
        if (!res.ok) return null;
        return (await res.json()) as ChunkManifestResponse;
      },
      fetchSignalChunk: async (raceId, name, signal) => {
        const res = await fetchT0(`/race/${raceId}/signal/${name}`, { signal });
        return await readSignalChunkResponse(name, res);
      },
      fetchLegacyLiveSnapshot: async (raceId, signal) => {
        const res = await fetchT0(`/live/${raceId}/snapshot`, { signal });
        return res.ok ? await res.text() : null;
      },
    };
  }

  #pairedIdealIds(machine: RaceStateMachine): Set<string> | null {
    if (this.race?.competition !== "ideal") return null;
    const ids = new Set<string>();
    for (const [id, entry] of machine.getResults()) {
      if (entry.ideal) ids.add(id);
    }
    return ids;
  }

  #startLiveMessageSourcing() {
    this.#stopSourcing();
    this.#received.clear();
    this.#highlightUntil.clear();
    this.#messages = new Map();
    this.#allMessages = [];
    this.#catRanksCache.clear();
    this.#total = 0;
    this.#connected = false;
    this.#replayDone = false;
    this.#initialBurstDone = this.#mode === "sim";
    this.#sseStartMs = performance.now();
    this.#firstMsgLogged = false;
    this.#renderCount = 0;

    if (this.#mode === "live") {
      const shared = this.race?.machine;
      const machine = shared ?? new RaceStateMachine(
        this.race as Race,
        this.race.athletes ?? [],
      );
      this.#machine = machine;
      this.#machineCursor = 0;
      let lastRebuildGen = machine.rebuildGeneration;

      const syncFromMachine = () => {
        this.#connected = machine.connected;
        const events = machine.events;
        // If a retroactive void/tag/start/gate or out-of-order pass rebuilt machine.events,
        // reset cursor cleanly even if the event count stayed the same.
        const rebuilding = machine.rebuildGeneration !== lastRebuildGen ||
          events.length < this.#machineCursor;
        if (rebuilding) {
          lastRebuildGen = machine.rebuildGeneration;
          this.#messages = new Map();
          this.#allMessages = [];
          this.#catRanksCache.clear();
          this.#total = 0;
          this.#machineCursor = 0;
        }
        let added = 0;
        const pairedIds = this.#pairedIdealIds(machine);
        while (this.#machineCursor < events.length) {
          const ev = events[this.#machineCursor++];
          if (pairedIds && !pairedIds.has(ev.athlete.id)) {
            continue;
          }
          if (
            this.#ingestPayload(
              ev as unknown as Record<string, unknown>,
              ev.eventId,
              rebuilding,
            )
          ) {
            added++;
          }
        }
        if (machine.hydrated && !this.#initialBurstDone) {
          this.#initialBurstDone = true;
        }
        if (added > 0 || machine.hydrated) {
          this.#scheduleFlush();
        }
      };

      this.#machineUnsub = machine.subscribe(syncFromMachine);
      if (shared) {
        syncFromMachine();
      } else {
        machine.start(this.#createMachineFetchers());
      }
      return;
    }

    // Local replay directly from shared RaceStateMachine (0 Worker SSE connections!)
    const sharedForSim = this.race?.machine;
    if (sharedForSim) {
      let lastRebuildGen = sharedForSim.rebuildGeneration;
      let replayStarted = false;

      const syncSimTail = () => {
        const events = sharedForSim.events;
        const rebuilding = sharedForSim.rebuildGeneration !== lastRebuildGen ||
          events.length < this.#machineCursor;
        if (rebuilding) {
          lastRebuildGen = sharedForSim.rebuildGeneration;
          if (this.#burstTimer !== null) {
            clearTimeout(this.#burstTimer);
            this.#burstTimer = null;
          }
          this.#replayDone = true;
          this.#connected = false;
          this.#messages = new Map();
          this.#allMessages = [];
          this.#catRanksCache.clear();
          this.#total = 0;
          this.#machineCursor = 0;
        }
        let added = 0;
        const pairedIds = this.#pairedIdealIds(sharedForSim);
        while (this.#machineCursor < events.length) {
          const ev = events[this.#machineCursor++];
          if (pairedIds && !pairedIds.has(ev.athlete.id)) {
            continue;
          }
          if (
            this.#ingestPayload(
              ev as unknown as Record<string, unknown>,
              ev.eventId,
              rebuilding,
            )
          ) {
            added++;
          }
        }
        if (added > 0) {
          this.#scheduleFlush();
        }
      };

      const beginLocalReplay = () => {
        if (replayStarted) return;
        replayStarted = true;
        lastRebuildGen = sharedForSim.rebuildGeneration;
        const pairedIds = this.#pairedIdealIds(sharedForSim);
        const snapshot = pairedIds
          ? sharedForSim.events.filter((ev) => pairedIds.has(ev.athlete.id))
          : [...sharedForSim.events];
        if (snapshot.length === 0) {
          this.#machineCursor = sharedForSim.events.length;
          this.#replayDone = true;
          this.#connected = false;
          this.#scheduleFlush();
          return;
        }
        this.#connected = true;
        let idx = 0;
        const step = () => {
          if (idx >= snapshot.length) {
            this.#machineCursor = sharedForSim.events.length;
            this.#replayDone = true;
            this.#connected = false;
            this.#burstTimer = null;
            this.#scheduleFlush();
            syncSimTail();
            return;
          }
          const ev = snapshot[idx++];
          this.#ingestPayload(
            ev as unknown as Record<string, unknown>,
            ev.eventId,
          );
          this.#scheduleFlush();
          this.#burstTimer = setTimeout(step, this.#sleep);
        };
        step();
      };

      this.#machine = sharedForSim;
      this.#machineUnsub = sharedForSim.subscribe(() => {
        if (!sharedForSim.hydrated) return;
        if (!replayStarted) {
          beginLocalReplay();
          return;
        }
        if (this.#replayDone || sharedForSim.rebuildGeneration !== lastRebuildGen) {
          syncSimTail();
        }
      });

      if (sharedForSim.hydrated) {
        beginLocalReplay();
      }
      return;
    }

    const endpoint = `/live/${this.race.id}/sim?sleep=${this.#sleep}`;
    console.debug(`[t0-live] connect ${endpoint} (mode=${this.#mode})`);
    const src = new EventSource(apiUrl(endpoint));
    this.#src = src;

    src.onopen = () => {
      this.#connected = true;
    };
    src.addEventListener("done", () => {
      this.#replayDone = true;
      this.#connected = false;
      src.close();
      if (this.#src === src) this.#src = null;
    });
    src.onerror = () => {
      this.#connected = false;
      this.#replayDone = true;
      src.close();
      if (this.#src === src) this.#src = null;
    };

    src.onmessage = ({ data, lastEventId }) => {
      const payload = JSON.parse(data);
      if (this.#ingestPayload(payload, lastEventId)) {
        this.#scheduleFlush();
      }
    };
  }

  #toggleGender(g: "f" | "m") {
    this.#genderFilter = this.#genderFilter === g ? "" : g;
    if (this.#genderFilter) {
      const matching = (this.race?.athletes ?? []).filter(
        (a) => a.gender === this.#genderFilter,
      );
      if (this.#catFilter && !matching.some((a) => a.cat === this.#catFilter)) {
        this.#catFilter = "";
      }
      if (
        this.#groupFilter &&
        !matching.some((a) => (a.group ?? "") === this.#groupFilter)
      ) {
        this.#groupFilter = "";
      }
    } else {
      this.#catFilter = "";
    }
  }

  override render() {
    const t0 = performance.now();
    this.#renderCount++;
    const { race } = this;
    const timingByAthlete = (this.#machine ?? race?.machine)?.getResults();
    const lang = this.context?.lang ?? "nb";

    // Deduplicate station options by display name (preferring logical split names
    // from group.timers / live messages so "Mål" never appears twice in the select).
    const stationByName = new Map<string, string>();
    for (const g of race.groups ?? []) {
      if (this.#groupFilter && g.name !== this.#groupFilter) continue;
      for (const gt of g.timers ?? []) {
        const name = (gt.name || gt.id || "").trim();
        if (name && !stationByName.has(name)) {
          stationByName.set(name, name);
        }
      }
    }
    for (const list of this.#messages.values()) {
      for (const m of list) {
        const name = (m.station.name || m.station.id || "").trim();
        if (name && !stationByName.has(name)) {
          stationByName.set(name, name);
        }
      }
    }
    if (stationByName.size === 0) {
      for (const timer of race.timers ?? []) {
        const name = (timer.name || String(timer.id)).trim();
        if (name && !stationByName.has(name)) {
          stationByName.set(name, name);
        }
      }
    }
    const stations = [...stationByName.entries()];

    const athletes = race.athletes ?? [];
    const genderAthletes = this.#genderFilter
      ? athletes.filter((a) => a.gender === this.#genderFilter)
      : athletes;
    const distanceAthletes = this.#groupFilter
      ? genderAthletes.filter((a) => (a.group ?? "") === this.#groupFilter)
      : genderAthletes;
    const groups = new Map(
      [...byGroup(genderAthletes)].map(([g, list]) => [
        g,
        new Set(list.map(({ cat }) => cat)),
      ]),
    );
    const catGroups = new Map(
      [...byGroup(distanceAthletes)].map(([g, list]) => [
        g,
        new Set(list.map(({ cat }) => cat)),
      ]),
    );

    const matchesStation = (m: LiveMessage) => {
      if (!this.#stationFilter || this.#stationFilter === "__all__") {
        return true;
      }
      return m.station.id === this.#stationFilter ||
        m.station.name === this.#stationFilter;
    };

    const latestPerAthlete = (rows: LiveMessage[]): LiveMessage[] => {
      if (this.#stationFilter !== "") return rows;
      const seen = new Set<string>();
      const out: LiveMessage[] = [];
      for (const m of rows) {
        if (seen.has(m.athlete.id)) continue;
        seen.add(m.athlete.id);
        out.push(m);
      }
      return out;
    };

    const q = this.#query.trim().toLowerCase();
    const geoOk = geoPredicate(this.#geo, this.race?.geoIndex);
    const matchesRow = (m: LiveMessage) => {
      if (!matchesStation(m)) return false;
      if (!geoOk(m.athlete)) return false;
      if (this.#genderFilter && m.athlete.gender !== this.#genderFilter) {
        return false;
      }
      if (this.#groupFilter && (m.athlete.group ?? "") !== this.#groupFilter) {
        return false;
      }
      if (!q) return true;
      return m.searchHay.includes(q);
    };

    const countedAthletes = distanceAthletes.filter(a =>
      (!this.#catFilter || a.cat === this.#catFilter) && geoOk(a) &&
      (!q || `${a.bib ?? ""} ${a.gn ?? ""} ${a.fn ?? ""} ${a.club ?? ""} ${a.team ?? ""} ${a.cat ?? ""} ${a.group ?? ""}`.toLowerCase().includes(q))
    );
    const counts = raceCounts(race, lang, countedAthletes);

    const allCats = [...new Set(
      [...catGroups.values()].flatMap((cs) => [...cs]),
    )].sort(compareClassByAge);
    const allGroupKeys = [...groups.keys()].sort(compareDistance);

    // Build athlete live status snapshot for active-on-course indicator
    const finishedIds = new Set<string>();
    const passedIds = new Set<string>();
    for (const list of this.#messages.values()) {
      for (const m of list) {
        passedIds.add(m.athlete.id);
        if (m.station.role === "finish") finishedIds.add(m.athlete.id);
      }
    }
    const liveRows = genderAthletes.map((a) => ({
      ...a,
      used: finishedIds.has(a.id) ? "PT1S" : null,
      resultStatus: a.status ?? (finishedIds.has(a.id) ? "FIN" : null),
      passes: passedIds.has(a.id) ? [{ elapsed: "PT1S" }] : [],
    }));

    const tActiveStart = performance.now();
    const nowMs = Date.now();
    const activeByCat = new Map<string, boolean>();
    for (const c of allCats) {
      activeByCat.set(
        c,
        isSectionActiveNow(liveRows.filter((a) => a.cat === c), race, nowMs),
      );
    }
    const activeByGroup = new Map<string, boolean>();
    for (const g of allGroupKeys) {
      activeByGroup.set(
        g,
        isSectionActiveNow(
          liveRows.filter((a) => (a.group ?? "") === g),
          race,
          nowMs,
        ),
      );
    }
    const activeMs = performance.now() - tActiveStart;

    const activeFilters: string[] = [];
    if (this.#genderFilter === "f") {
      activeFilters.push(t("common.women", lang));
    } else if (this.#genderFilter === "m") {
      activeFilters.push(t("common.men", lang));
    }
    if (this.#groupFilter) activeFilters.push(this.#groupFilter);
    if (this.#catFilter) activeFilters.push(this.#catFilter);
    if (this.#stationFilter) {
      const stationLabel = this.#stationFilter === "__all__"
        ? t("common.allStations", lang)
        : (stations.find(([id]) => id === this.#stationFilter)?.[1] ??
          this.#stationFilter);
      activeFilters.push(stationLabel);
    }

    const tSectionsStart = performance.now();
    const flatRows = this.#groupBy === "flat"
      ? this.#allMessages.filter((m) =>
        (!this.#catFilter || m.athlete.cat === this.#catFilter) && matchesRow(m)
      )
      : [];
    const visibleSections = this.#groupBy === "flat"
      ? []
      : Array.from(byCat(athletes) ?? [])
        .filter(([cat]) => !this.#catFilter || cat === this.#catFilter)
        .map(([cat]) => ({
          heading: cat,
          rows: latestPerAthlete(
            (this.#messages.get(cat) ?? []).filter(matchesRow),
          ),
          showCat: false,
        }))
        .filter((sec) => sec.rows.length > 0)
        .sort((a, b) => b.rows[0].order - a.rows[0].order);

    const visibleRowCount = this.#groupBy === "flat"
      ? flatRows.length
      : visibleSections.reduce((s, sec) => s + sec.rows.length, 0);
    const sectionsMs = performance.now() - tSectionsStart;
    const totalRenderMs = performance.now() - t0;
    console.debug(
      `[t0-live] render #${this.#renderCount}: total=${
        totalRenderMs.toFixed(1)
      }ms (active=${activeMs.toFixed(1)}ms, sections=${
        sectionsMs.toFixed(1)
      }ms, msgs=${this.#total}, visibleRows=${visibleRowCount})`,
    );

    const resolution = raceResolution(this.race);
    const isIdeal = race.competition === "ideal";
    const getCatRanks = (cat: string) => {
      if (isIdeal) {
        const idealRanks = new Map<string, StationStanding>();
        for (const list of this.#messages.values()) {
          for (const m of list) {
            if (m.ideal?.rank != null) {
              idealRanks.set(m.id, {
                rank: m.ideal.rank,
                behind: `<${m.ideal.bucketSeconds} s`,
              });
            }
          }
        }
        return idealRanks;
      }
      let ranks = this.#catRanksCache.get(cat);
      if (!ranks) {
        const allSectionRows = this.#messages.get(cat) ?? [];
        ranks = computeSectionStationRanks(allSectionRows, resolution);
        this.#catRanksCache.set(cat, ranks);
      }
      return ranks;
    };

    const canEdit = this.#canEdit();
    const idealDiag = isIdeal && canEdit && this.#machine
      ? this.#machine.getIdealDiagnostics()
      : null;

    return html`
      ${raceSearchBox({
        query: this.#query,
        placeholder: t("search.racersPlaceholder", lang),
        activeFilters,
        filtersOpen: this.#filtersOpen,
        counts,
        lang,
        onInput: (v) => {
          this.#query = v;
        },
        onClear: () => {
          this.#query = "";
        },
        onToggleFilters: () => {
          this.#filtersOpen = !this.#filtersOpen;
        },
      })}

      ${this.#filtersOpen
        ? html`
          <div class="t0-facet-bar">
            <div class="t0-facet-groups">
              <!-- Group-by facet (grouped by class vs ungrouped live stream) -->
              <span class="t0-facet-group" role="group" aria-label="${t(
                "common.groupBy",
                lang,
              )}">
                <button
                  type="button"
                  class="t0-chip"
                  aria-pressed="${this.#groupBy === "cat"}"
                  @click="${() => {
                    this.#groupBy = "cat";
                  }}"
                >
                  ${t0Icon("layout-list")}
                  <span>${t("common.class", lang)}</span>
                  ${chipCheck(this.#groupBy === "cat")}
                </button>
                <button
                  type="button"
                  class="t0-chip"
                  aria-pressed="${this.#groupBy === "flat"}"
                  @click="${() => {
                    this.#groupBy = "flat";
                  }}"
                >
                  ${t0Icon("activity")}
                  <span>${t("live.stream", lang)}</span>
                  ${chipCheck(this.#groupBy === "flat")}
                </button>
              </span>

              <!-- Gender facet -->
              <span class="t0-facet-group" role="group" aria-label="${t(
                "common.gender",
                lang,
              )}">
                <span class="t0-facet-icon" title="${t("common.gender", lang)}">
                  ${t0Icon("yin-yang")}
                </span>
                <button
                  type="button"
                  class="t0-chip"
                  aria-pressed="${this.#genderFilter === "f"}"
                  @click="${() => this.#toggleGender("f")}"
                >
                  <span>${t("common.women", lang)}</span>
                  ${chipCheck(this.#genderFilter === "f")}
                </button>
                <button
                  type="button"
                  class="t0-chip"
                  aria-pressed="${this.#genderFilter === "m"}"
                  @click="${() => this.#toggleGender("m")}"
                >
                  <span>${t("common.men", lang)}</span>
                  ${chipCheck(this.#genderFilter === "m")}
                </button>
              </span>

              <!-- Distance facet (default pill list) -->
              ${allGroupKeys.length > 0
                ? html`
                  <span class="t0-facet-group" role="group" aria-label="${t(
                    "common.distance",
                    lang,
                  )}">
                    <span class="t0-facet-icon" title="${t(
                      "common.distance",
                      lang,
                    )}">
                      ${t0Icon("route")}
                    </span>
                    ${allGroupKeys.map((g) => {
                      const active = activeByGroup.get(g) ?? false;
                      const pressed = this.#groupFilter === g;
                      return html`
                        <button
                          type="button"
                          class="t0-chip ${active ? "t0-chip-with-dot" : ""}"
                          aria-pressed="${pressed}"
                          title="${active
                            ? t("common.activeOnCourse", lang)
                            : g}"
                          @click="${() => {
                            this.#groupFilter = pressed ? "" : g;
                            if (
                              this.#groupFilter &&
                              this.#catFilter &&
                              !genderAthletes.some(
                                (a) =>
                                  (a.group ?? "") === this.#groupFilter &&
                                  a.cat === this.#catFilter,
                              )
                            ) {
                              this.#catFilter = "";
                            }
                          }}"
                        >
                          ${active
                            ? html`<span class="t0-pulse-dot" aria-hidden="true"></span>`
                            : null}
                          <span>${g}</span>
                          ${chipCheck(pressed)}
                        </button>
                      `;
                    })}
                  </span>
                `
                : null}

              <!-- Station selector -->
              ${stations.length > 1
                ? html`
                  <span class="t0-facet-group">
                    <span class="t0-facet-icon" title="${t(
                      "common.station",
                      lang,
                    )}">
                      ${t0Icon("history")}
                    </span>
                    <select
                      class="t0-facet-select"
                      aria-label="${t("common.station", lang)}"
                      .value="${this.#stationFilter}"
                      @change="${(e: Event) => {
                        this.#stationFilter =
                          (e.target as HTMLSelectElement).value;
                      }}"
                    >
                      <option value="">Auto</option>
                      <option value="__all__">${t(
                        "common.allStations",
                        lang,
                      )}</option>
                      ${stations.map(([id, name]) =>
                        html`<option value="${id}">${name}</option>`
                      )}
                    </select>
                  </span>
                `
                : null}

              <!-- Mobile class select -->
              <span class="t0-facet-group t0-facet-mobile-only">
                <span class="t0-facet-icon" title="${t(
                  "common.classes",
                  lang,
                )}">
                  ${t0Icon("category")}
                </span>
                <select
                  class="t0-facet-select"
                  aria-label="${t("common.filterClass", lang)}"
                  .value="${this.#catFilter}"
                  @change="${(e: Event) => {
                    this.#catFilter = (e.target as HTMLSelectElement).value;
                  }}"
                >
                  <option value="">
                    ${t("common.allClasses", lang)}
                  </option>
                  ${allCats.map((c) =>
                    html`<option value="${c}">${c}</option>`
                  )}
                </select>
              </span>
              ${raceGeoSelect({
                athletes,
                geo: this.#geo,
                index: this.race?.geoIndex,
                lang,
                onChange: (geo) => {
                  this.#geo = geo;
                },
              })}
            </div>

            <div
              style="display: inline-grid; grid-auto-flow: column; align-items: center; gap: 0.45rem; justify-self: end;">
              ${this.showDebug
                ? html`
                  <button
                    type="button"
                    class="t0-chip"
                    aria-haspopup="dialog"
                    aria-controls="t0-race-sheet"
                    aria-label="${t("nav.debug", lang)}"
                    title="${t("nav.debug", lang)}"
                    @click="${(e: MouseEvent) =>
                      this.#openDebug(e.currentTarget as HTMLElement)}"
                  >
                    ${t0Icon("bug")}
                    <span>${t("nav.debug", lang)}</span>
                  </button>
                `
                : null}
              <div class="t0-chip-group" role="group" aria-label="${t(
                "live.streamMode",
                lang,
              )}">
                <button
                  type="button"
                  class="t0-chip"
                  aria-pressed="${this.#mode === "live"}"
                  @click="${() => {
                    this.#mode = "live";
                    this.#startLiveMessageSourcing();
                  }}"
                >
                    ${this.#mode === "live"
                      ? `${this.#connected ? "●" : "○"} ${t("live.live", lang)}`
                      : t("live.live", lang)}
                  </button>
                <button
                  type="button"
                  class="t0-chip"
                  aria-pressed="${this.#mode === "sim"}"
                  @click="${() => {
                    this.#mode = "sim";
                    this.#startLiveMessageSourcing();
                  }}"
                >
                  ${this.#mode === "sim" && this.#replayDone
                    ? t("live.replayDone", lang)
                    : t("live.replay", lang)}
                </button>
              </div>
              ${this.#groupBy === "flat"
                ? html`
                  <span
                    class="t0-live-sort-hint"
                    title="${t("live.sortedByEventTime", lang)}"
                    aria-label="${t("live.sortedByEventTime", lang)}"
                  >
                    ${t0Icon("arrow-up")}
                  </span>
                `
                : null}
              <button
                type="button"
                class="t0-view-toggle"
                aria-pressed="${this.#viewMode === "compact"}"
                aria-label="${this.#viewMode === "compact"
                  ? "Cards"
                  : "Compact"}"
                title="${this.#viewMode === "compact" ? "Cards" : "Compact"}"
                @click="${() => {
                  this.#viewMode = this.#viewMode === "compact"
                    ? "cards"
                    : "compact";
                }}"
              >
                ${t0Icon(
                  this.#viewMode === "compact" ? "layout-rows" : "table",
                )}
              </button>
            </div>
          </div>

          <!-- Desktop class quick-filter pills (shown only after gender is selected) -->
          ${this.#genderFilter
            ? html`
              <div class="t0-pill-bar" role="group" aria-label="${t(
                "common.classes",
                lang,
              )}">
                <span class="t0-facet-icon" title="${t(
                  "common.classes",
                  lang,
                )}">
                  ${t0Icon("category")}
                </span>
                ${allCats.map((c) => {
                  const active = activeByCat.get(c) ?? false;
                  const pressed = this.#catFilter === c;
                  return html`
                    <button
                      type="button"
                      class="t0-chip ${active ? "t0-chip-with-dot" : ""}"
                      aria-pressed="${pressed}"
                      title="${active ? t("common.activeOnCourse", lang) : c}"
                      @click="${() => {
                        this.#catFilter = pressed ? "" : c;
                      }}"
                    >
                      ${active
                        ? html`<span class="t0-pulse-dot" aria-hidden="true"></span>`
                        : null}
                      <span>${c}</span>
                      ${chipCheck(pressed)}
                    </button>
                  `;
                })}
              </div>
            `
            : null}
        `
        : html`<div style="margin-bottom: 0.75rem;"></div>`}
      ${idealDiag
        ? html`
          <section class="t0-ideal-diag" aria-label="${t("ideal.diagnosticsTitle", lang)}">
            <div class="t0-ideal-diag-head">
              <strong class="text-sm">${t("ideal.diagnosticsTitle", lang)}</strong>
              <span class="t0-role-pill">${t("account.roleOperator", lang)}</span>
            </div>
            <div class="t0-ideal-diag-stats mono">
              <span>${t("ideal.run1", lang)}: <strong>${idealDiag.run1Count}</strong></span>
              <span>${t("ideal.run2", lang)}: <strong>${idealDiag.run2Count}</strong></span>
              <span>${t("ideal.paired", lang)}: <strong>${idealDiag.pairedCount}</strong></span>
              <span>${t("ideal.outOfWindow", lang)}: <strong>${idealDiag.outOfWindowCount}</strong></span>
              ${idealDiag.duplicateInWindowCount > 0
                ? html`<span>${t("ideal.duplicates", lang)}: <strong>${idealDiag.duplicateInWindowCount}</strong></span>`
                : null}
            </div>
            ${idealDiag.unpairedRun1.length > 0
              ? html`
                <details>
                  <summary class="text-xs text-muted-foreground" style="cursor: pointer;">
                    ${t("ideal.unpairedRun1", lang, { count: idealDiag.unpairedRun1.length })}
                  </summary>
                  <div class="t0-ideal-diag-list">
                    ${idealDiag.unpairedRun1.map((u) => html`
                      <div
                        class="t0-ideal-diag-row"
                        style="cursor: pointer;"
                        @click="${(e: Event) => openAthlete(e, u.athlete, null)}"
                      >
                        <span class="t0-bib-badge mono">${u.bib ?? "—"}</span>
                        <span>
                          ${u.athlete.gn ?? ""} <span class="font-bold">${u.athlete.fn ?? ""}</span>
                          ${u.tag ? html`<span class="mono text-xs text-muted-foreground">(#${u.tag})</span>` : null}
                        </span>
                        <span class="mono text-xs text-muted-foreground">
                          ${t("ideal.run1", lang)}: ${u.used} @ ${u.clock}
                        </span>
                      </div>
                    `)}
                  </div>
                </details>
              `
              : null}
            ${idealDiag.unpairedRun2.length > 0
              ? html`
                <details>
                  <summary class="text-xs text-muted-foreground" style="cursor: pointer;">
                    ${t("ideal.unpairedRun2", lang, { count: idealDiag.unpairedRun2.length })}
                  </summary>
                  <div class="t0-ideal-diag-list">
                    ${idealDiag.unpairedRun2.map((u) => html`
                      <div
                        class="t0-ideal-diag-row"
                        style="cursor: pointer;"
                        @click="${(e: Event) => openAthlete(e, u.athlete, null)}"
                      >
                        <span class="t0-bib-badge mono">${u.bib ?? "—"}</span>
                        <span>
                          ${u.athlete.gn ?? ""} <span class="font-bold">${u.athlete.fn ?? ""}</span>
                          ${u.tag ? html`<span class="mono text-xs text-muted-foreground">(#${u.tag})</span>` : null}
                        </span>
                        <span class="mono text-xs text-muted-foreground">
                          ${t("ideal.run2", lang)}: ${u.used} @ ${u.clock}
                        </span>
                      </div>
                    `)}
                  </div>
                </details>
              `
              : null}
          </section>
        `
        : null}
      ${this.#groupBy === "flat"
        ? (this.#viewMode === "compact"
          ? html`
            <div class="t0-table-wrap t0-live-list">
              <table class="t0-table t0-compact-table t0-live-compact">
                <colgroup>
                  <col class="t0-compact-col-rank" />
                  <col class="t0-compact-col-name" />
                  <col class="t0-compact-col-station" />
                  <col class="t0-compact-col-behind" />
                  <col class="t0-compact-col-time" />
                  <col class="t0-live-col-clock" />
                </colgroup>
                <tbody>
                  ${repeat(
                    flatRows,
                    (m) => m.id,
                    (m) =>
                      liveCompactRow(
                        lang,
                        true,
                        getCatRanks(m.athlete.cat ?? "").get(m.id) ?? null,
                        race.id,
                        timingByAthlete?.get(m.athlete.id),
                      )(m),
                  )}
                </tbody>
              </table>
            </div>
          `
          : html`
            <div class="t0-athlete-list t0-live-list text-sm sm:text-base">
              ${repeat(
                flatRows,
                (m) => m.id,
                (m, i) =>
                  liveEmitRow(
                    lang,
                    true,
                    getCatRanks(m.athlete.cat ?? "").get(m.id) ?? null,
                    race.id,
                    timingByAthlete?.get(m.athlete.id),
                  )(m, i),
              )}
            </div>
          `)
        : visibleSections.map(({ heading, rows, showCat }) => {
          const rankByMsgId = getCatRanks(heading);
          const uniquePassed = new Set(rows.map((m) => m.athlete.id)).size;
          const sectionAthletes = countedAthletes.filter(a => a.cat === heading);
          const totalInSection = sectionAthletes.length;
          const isActive = activeByCat.get(heading) ?? false;
          return html`
            <div class="relative t0-section-group" style="margin-bottom: 1rem;">
              <div
                class="sticky top-0 t0-section-header"
                style="display: grid; grid-template-columns: ${isActive
                  ? "auto minmax(0, 1fr) auto"
                  : "minmax(0, 1fr) auto"}; align-items: center; gap: 0.5rem;"
              >
                ${isActive
                  ? html`<span class="t0-pulse-dot" title="${
                    t("common.activeOnCourse", lang)
                  }"></span>`
                  : null}
                <t0-header heading="${heading}" subheading=""></t0-header>
                <span class="t0-section-meta">
                  <span
                    class="t0-live-sort-hint"
                    title="${t("live.sortedByEventTime", lang)}"
                    aria-label="${t("live.sortedByEventTime", lang)}"
                  >
                    ${t0Icon("arrow-up")}
                  </span>
                  <span class="t0-section-count text-xs text-muted-foreground mono" title="${t(
                    "live.racersPassedTotal",
                    lang,
                  )}">
                    ${t0Icon("category", { style: "font-size: 0.85rem;" })}
                    <span>${uniquePassed} / ${totalInSection}</span>
                    ${sectionTagCount(sectionAthletes, lang)}
                  </span>
                </span>
              </div>
              ${this.#viewMode === "compact"
                ? html`
                  <div class="t0-table-wrap t0-live-list">
                    <table class="t0-table t0-compact-table t0-live-compact">
                      <colgroup>
                        <col class="t0-compact-col-rank" />
                        <col class="t0-compact-col-name" />
                        <col class="t0-compact-col-station" />
                        <col class="t0-compact-col-behind" />
                        <col class="t0-compact-col-time" />
                        <col class="t0-live-col-clock" />
                      </colgroup>
                      <tbody>
                        ${repeat(
                          rows,
                          (m) => m.id,
                          (m) =>
                            liveCompactRow(
                              lang,
                              showCat,
                              rankByMsgId.get(m.id) ?? null,
                              race.id,
                              timingByAthlete?.get(m.athlete.id),
                            )(m),
                        )}
                      </tbody>
                    </table>
                  </div>
                `
                : html`
                  <div class="t0-athlete-list t0-live-list text-sm sm:text-base">
                    ${repeat(
                      rows,
                      (m) => m.id,
                      (m, i) =>
                        liveEmitRow(
                          lang,
                          showCat,
                          rankByMsgId.get(m.id) ?? null,
                          race.id,
                          timingByAthlete?.get(m.athlete.id),
                        )(
                          m,
                          i,
                        ),
                    )}
                  </div>
                `}
            </div>
          `;
        })}
    `;
  }
}

const openAthlete = (
  e: Event,
  athlete: Starter,
  rank: number | null = null,
) => {
  e.preventDefault();
  e.currentTarget?.dispatchEvent(
    new CustomEvent("t0-open-athlete", {
      bubbles: true,
      composed: true,
      detail: { athlete, rank },
    }),
  );
};

const handleAthleteLinkClick = (
  e: MouseEvent,
  athlete: Starter,
  rank: number | null = null,
) => {
  if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) {
    e.stopPropagation();
    return;
  }
  e.stopPropagation();
  openAthlete(e, athlete, rank);
};

// IncidentTimeStamp is already formatted in the race's timezone by the reducer.
const liveClock = (time: string, lang: string) => {
  const parts = /^(\d{2}:\d{2}:\d{2})(\.\d+)?$/.exec(time);
  return time
    ? html`<span class="t0-live-clock mono text-xs text-muted-foreground"
        title="${t("segment.clock", lang)}: ${time}" aria-label="${t("segment.clock", lang)}: ${time}">
        ${t0Icon("clock")}<time datetime="${time}">${parts
          ? html`${parts[1]}<span class="t0-live-clock-fraction">${parts[2] ?? ""}</span>`
          : time}</time>
      </span>`
    : null;
};

const liveEmitRow = (
  lang: string,
  showCat = false,
  standing: StationStanding | null = null,
  raceId?: string,
  timing?: TagReadEvidence,
) => (m: LiveMessage, i: number) => {
  const { time, usedFormatted, station, athlete, ideal } = m;
  const isNew = m.highlightUntil > performance.now();
  const rank = standing?.rank ?? null;
  const behind = standing?.behind ?? null;
  const { bib, cat, gn, fn, club, country } = athlete;
  const isFinish = station.role === "finish";
  const stationLabel = ideal ? formatIdealRunsPair(ideal) : station.name;
  const name = [gn, fn].filter(Boolean).join(" ");
  const rankDisplay = (isFinish || Boolean(ideal)) && rank !== null && rank >= 1 && rank <= 3
    ? medalIcon(rank)
    : rank !== null ? String(rank) : "—";
  return html`
    <div
      class="t0-athlete-card t0-live-card ${isNew ? "t0-live-row-new" : ""}"
      ?data-last="${i === 0}"
      @click="${(e: Event) => openAthlete(e, athlete, rank)}"
    >
      <div class="t0-live-card-rank ${isFinish && rank !== null && rank <= 3
        ? "text-base" : "mono text-xs sm:text-sm text-muted-foreground"}"
        title="${rank !== null ? `${rank}.` : ""}">${rankDisplay}</div>
      <a class="t0-live-card-name text-sm sm:text-base font-medium"
        title="${name}" href="${raceAthleteHref(raceId, athlete)}"
        @click="${(e: MouseEvent) => handleAthleteLinkClick(e, athlete, rank)}"
      >${gn ?? ""} <span class="font-bold">${fn ?? ""}</span></a>
      <div class="t0-live-card-meta text-xs text-muted-foreground">
        ${bib !== undefined
          ? html`<span class="t0-bib-badge mono" title="${t("athlete.bib", lang)} ${bib}">${bib}</span>`
          : null}
        <span class="t0-live-club" title="${club ?? ""}">${country ? flagIcon(country) : null} ${club ||
          (country ? countryName(country, lang) : "")}</span>
        ${tagBadge(athlete, lang, timing)}
        ${showCat && cat ? html`<span class="t0-live-category">${cat}</span>` : null}
      </div>
      <div class="t0-live-card-elapsed mono" title="${behind ?? ""}">
        ${behind ? html`<span class="t0-live-card-gap text-xs t0-result-behind">${behind}</span>` : null}
        <span class="text-sm sm:text-base">${m.usedMs === null ? "—" : usedFormatted}</span>
      </div>
      <div class="t0-live-card-details text-xs text-muted-foreground">
        <span class="t0-live-card-station ${ideal ? "mono" : ""}" title="${stationLabel}">${stationLabel}</span>
        ${liveClock(time, lang)}
      </div>
    </div>
  `;
};

const liveCompactRow = (
  lang: string,
  showCat = false,
  standing: StationStanding | null = null,
  raceId?: string,
  timing?: TagReadEvidence,
) => (m: LiveMessage) => {
  const { time, usedFormatted, station, athlete, ideal } = m;
  const isNew = m.highlightUntil > performance.now();
  const rank = standing?.rank ?? null;
  const behind = standing?.behind ?? null;
  const { bib, cat, gn, fn } = athlete;
  const isFinish = station.role === "finish";
  const stationLabel = ideal ? formatIdealRunsPair(ideal) : station.name;
  const name = [gn, fn].filter(Boolean).join(" ");
  const rankDisplay = (isFinish || Boolean(ideal)) && rank !== null && rank >= 1 && rank <= 3
    ? medalIcon(rank)
    : rank !== null ? String(rank) : "—";
  return html`
    <tr class="t0-table-row ${isNew ? "t0-live-row-new" : ""}"
      title="${[stationLabel, behind].filter(Boolean).join(" · ")}"
      @click="${(e: Event) => openAthlete(e, athlete, rank)}">
      <td class="mono t0-col-nowrap text-muted-foreground"
        title="${rank !== null ? `${rank}.` : ""}">${rankDisplay}</td>
      <td class="t0-col-grow font-medium">
        <span class="t0-compact-name">
          ${bib !== undefined
            ? html`<span class="t0-bib-badge mono" title="${t("athlete.bib", lang)} ${bib}">${bib}</span>`
            : null}
          <a href="${raceAthleteHref(raceId, athlete)}" title="${name}"
            @click="${(e: MouseEvent) => handleAthleteLinkClick(e, athlete, rank)}"
          >${gn ?? ""} <span class="font-bold">${fn ?? ""}</span></a>
          ${tagBadge(athlete, lang, timing)}
          ${showCat && cat
            ? html`<span class="t0-live-category text-xs text-muted-foreground">${cat}</span>`
            : null}
        </span>
      </td>
      <td class="t0-live-station t0-col-nowrap text-xs text-muted-foreground ${ideal ? "mono" : ""}"
        title="${stationLabel}">${stationLabel}</td>
      <td class="t0-live-behind mono t0-col-num t0-col-nowrap t0-result-behind">${behind ?? ""}</td>
      <td class="mono t0-col-num t0-col-nowrap ${behind ? "t0-result-time-sub" : "font-medium"}"
        title="${behind ?? ""}">${m.usedMs === null ? "—" : usedFormatted}</td>
      <td class="t0-live-clock-cell mono t0-col-num t0-col-nowrap">${liveClock(time, lang)}</td>
    </tr>
  `;
};
