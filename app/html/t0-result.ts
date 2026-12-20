import { filterSprintResults } from "../helpers/sprint_filter.ts";
import { sprintResultsNav } from "./t0-sprint.ts";
import { tagBadge, sectionTagCount, type TagReadEvidence } from "./tag_badge.ts";
import "./sun-moon.ts";
import { countryName } from "../helpers/country.ts";
import { flagIcon, medalIcon } from "./badge_svg.ts";

import { html, LitElement, PropertyValues } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import type { Race, Starter } from "t0/server/types.ts";
import { consume } from "@lit/context";
import {
  context,
  raceContext,
  T0AppContext,
  T0RaceContext,
} from "./context.ts";
import {
  byGroup,
  byGroupAndCatFastestFirst,
  getNdjson,
} from "../helpers/t0api.ts";
import type {
  ClientAthleteTimeEntry,
  ClientIdealGroupEntry,
  ClientRunEntry,
} from "../timing/race_machine.ts";
import { type GeoFilter, geoFilterLabels, geoPredicate, hasGeoFilter } from "../helpers/geo_filter.ts";
import type { IdealResultSummary } from "t0/server/storage/types.ts";
import {
  formatIdealFinishPair,
  formatIdealRunsPair,
  getIdealBucketResolutionMs,
  type IdealBucketGroup,
} from "t0/server/timing/ideal.ts";
import {
  DEFAULT_PUBLIC_RESOLUTION,
  durationToNs,
  formatDurationAtResolution,
  formatNsAtResolution,
  raceResolution,
  truncateNsToResolution,
} from "../helpers/duration.ts";
import { hasFinishResult, isSectionActiveNow, sectionProgress } from "../helpers/active.ts";
import { reverseRaceSections } from "../helpers/result_order.ts";
import { raceAthleteHref } from "../helpers/links.ts";
import { t } from "../helpers/language.ts";
import { t0Icon } from "./icon.ts";
import {
  chipCheck,
  compareClassByAge,
  compareDistance,
  raceGeoSelect,
  raceSearchBox,
  raceCounts,
} from "./filter_bar.ts";

const INITIAL_RENDER_LIMIT = 48;
const RENDER_BATCH_STEP = 160;

@customElement("t0-result")
export class T0Result extends LitElement {
  @consume({ context: raceContext, subscribe: true })
  @state()
  accessor race!: T0RaceContext;

  @consume({ context, subscribe: true })
  @state()
  accessor context!: T0AppContext;

  @state()
  accessor #results = new Map<string, ResultRow[]>();

  @state()
  accessor #filter = new URLSearchParams();

  @state()
  accessor times: ResultRow[] = [];

  @state()
  accessor groups = new Map<string, Set<string>>();

  @state()
  accessor #groupBy: "cat" | "group" = "cat";

  @state()
  accessor #selectedStation = "";

  @state()
  accessor #topN: 0 | 3 | 6 = 0;

  @state()
  accessor #renderLimit = INITIAL_RENDER_LIMIT;

  get #selectedCat(): string {
    return this.race?.filters?.cat ?? "";
  }
  set #selectedCat(cat: string) {
    this.race?.updateFilters?.({ cat });
  }

  get #selectedGroup(): string {
    return this.race?.filters?.group ?? "";
  }
  set #selectedGroup(group: string) {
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

  get #viewMode(): "cards" | "compact" {
    return this.race?.filters?.viewMode ?? "cards";
  }
  set #viewMode(viewMode: "cards" | "compact") {
    this.race?.updateFilters?.({ viewMode });
  }

  #lastFiltersRef: unknown = null;
  #lastMachineVersion = -1;
  #loadedRaceId = "";
  #renderRaf = 0;
  #pendingMoreRows = false;
  #printMql: MediaQueryList | null = null;

  #cancelRenderBatch() {
    if (this.#renderRaf && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.#renderRaf);
    }
    this.#renderRaf = 0;
  }

  #resetRenderLimit() {
    this.#cancelRenderBatch();
    this.#renderLimit = INITIAL_RENDER_LIMIT;
  }

  #flushAllRowsForPrint = () => {
    this.#cancelRenderBatch();
    if (this.#renderLimit < Number.MAX_SAFE_INTEGER) {
      this.#renderLimit = Number.MAX_SAFE_INTEGER;
      this.performUpdate();
    }
  };

  #handlePrintMediaChange = (e: MediaQueryListEvent) => {
    if (e.matches) this.#flushAllRowsForPrint();
  };

  override connectedCallback() {
    super.connectedCallback();
    globalThis.addEventListener?.("beforeprint", this.#flushAllRowsForPrint);
    if (typeof globalThis.matchMedia === "function") {
      this.#printMql = globalThis.matchMedia("print");
      this.#printMql.addEventListener?.("change", this.#handlePrintMediaChange);
    }
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.#cancelRenderBatch();
    globalThis.removeEventListener?.("beforeprint", this.#flushAllRowsForPrint);
    this.#printMql?.removeEventListener?.(
      "change",
      this.#handlePrintMediaChange,
    );
    this.#printMql = null;
    this.#loadedRaceId = "";
    this.#lastMachineVersion = -1;
    this.#renderLimit = INITIAL_RENDER_LIMIT;
  }

  #syncFromMachine() {
    const machine = this.race?.machine;
    if (!machine) return;
    const athletes = [...machine.getAthletes()];
    const timesById = machine.getResults();
    this.#applyTimesMap(athletes, timesById);
  }

  #applyTimesMap(
    athletes: Starter[],
    timesById: Map<string, TimeEntry | ClientAthleteTimeEntry>,
  ) {
    const results: ResultRow[] = athletes.map((a) => {
      const entry = timesById.get(a.id);
      return {
        ...a,
        tagTiming: entry,
        used: entry?.used ? Temporal.Duration.from(entry.used) : null,
        clockTime: entry?.finish ?? null,
        resultStatus: a.status ?? entry?.status ?? null,
        passes: entry?.passes ?? [],
        ...(entry?.runs ? { runs: entry.runs } : {}),
        ...(entry?.ideal ? { ideal: entry.ideal } : {}),
      };
    });
    this.times = results;

    this.groups = new Map(
      [...byGroup(athletes)].map(([g, c]) => [
        g,
        new Set(c.map(({ cat }) => cat)),
      ]),
    );
    this.#recomputeView(false);
  }

  override willUpdate(_p: PropertyValues<this>) {
    const machine = this.race?.machine;
    if (machine) {
      const raceChanged = this.#loadedRaceId !== (this.race.id ?? "");
      if (raceChanged) {
        this.#resetRenderLimit();
      }
      if (!machine.hydrated) {
        this.#loadedRaceId = this.race.id ?? "";
        this.#lastFiltersRef = this.race?.filters ?? null;
        if (this.groups.size === 0 && (this.race.athletes?.length ?? 0) > 0) {
          this.groups = new Map(
            [...byGroup(this.race.athletes)].map(([g, c]) => [
              g,
              new Set(c.map(({ cat }) => cat)),
            ]),
          );
        }
        return;
      }
      const ver = this.race.machineVersion ?? machine.version;
      if (raceChanged || this.#lastMachineVersion !== ver) {
        this.#loadedRaceId = this.race.id ?? "";
        this.#lastMachineVersion = ver;
        this.#syncFromMachine();
        this.#lastFiltersRef = this.race?.filters ?? null;
        return;
      }
    }
    if (this.race?.filters && this.race.filters !== this.#lastFiltersRef) {
      this.#lastFiltersRef = this.race.filters;
      this.#resetRenderLimit();
      if (this.times.length > 0) {
        this.#recomputeView(false);
      }
    }
  }

  override updated(_p: PropertyValues<this>) {
    if (
      !this.race?.machine && this.race?.id &&
      this.#loadedRaceId !== this.race.id
    ) {
      this.#loadedRaceId = this.race.id;
      this.#resetRenderLimit();
      void this.getTimes();
    }
    if (
      this.#pendingMoreRows && !this.#renderRaf &&
      typeof requestAnimationFrame === "function"
    ) {
      this.#renderRaf = requestAnimationFrame(() => {
        this.#renderRaf = 0;
        this.#renderLimit += RENDER_BATCH_STEP;
      });
    }
  }

  override createRenderRoot() {
    return this;
  }

  #recomputeView(triggerUpdate = true) {
    let subset = this.times;
    if (this.#genderFilter) {
      subset = subset.filter((t) => t.gender === this.#genderFilter);
    }
    if (this.#selectedGroup) {
      subset = subset.filter((t) => (t.group ?? "") === this.#selectedGroup);
    }
    if (this.#groupBy === "cat" && this.#selectedCat) {
      subset = subset.filter((t) => t.cat === this.#selectedCat);
    }

    const singleStation =
      this.#selectedStation && this.#selectedStation !== "__all__"
        ? this.#selectedStation
        : "";
    const withSelectedTime = singleStation
      ? subset.map((row) => {
        const matchPass = (row.passes ?? []).find(
          (p) =>
            p.name === singleStation ||
            p.id === singleStation,
        );
        return {
          ...row,
          used: matchPass?.elapsed
            ? Temporal.Duration.from(matchPass.elapsed)
            : null,
          clockTime: matchPass?.pass?.z ?? null,
        };
      })
      : subset;

    if (this.#groupBy === "group") {
      const grouped = new Map<string, ResultRow[]>();
      for (const row of withSelectedTime) {
        const key = row.group?.trim() || "—";
        const list = grouped.get(key) ?? [];
        list.push(row);
        grouped.set(key, list);
      }
      for (const [key, list] of grouped) {
        list.sort((a, b) => {
          if (a.used && b.used) {
            return Temporal.Duration.compare(a.used, b.used);
          }
          if (a.used) return -1;
          if (b.used) return 1;
          return (a.bib ?? 999999) - (b.bib ?? 999999);
        });
        grouped.set(key, list);
      }
      this.#results = grouped;
    } else {
      this.#results = byGroupAndCatFastestFirst(
        withSelectedTime as unknown as Starter[],
      ) as Map<string, ResultRow[]>;
    }
    this.#results = reverseRaceSections(this.#results, this.race);
    const resolution = raceResolution(this.race);
    for (const list of this.#results.values()) {
      let prevBucket: bigint | null = null;
      let prevRank = 0;
      for (let idx = 0; idx < list.length; idx++) {
        const row = list[idx];
        if (!row.used) {
          row.rank = null;
          continue;
        }
        const bucket = truncateNsToResolution(
          durationToNs(row.used),
          resolution,
        );
        const rank = prevBucket !== null && bucket === prevBucket
          ? prevRank
          : idx + 1;
        row.rank = rank;
        prevBucket = bucket;
        prevRank = rank;
      }
    }
    if (triggerUpdate) {
      this.#resetRenderLimit();
      this.requestUpdate();
    }
  }

  #toggleGender(g: "f" | "m") {
    this.#genderFilter = this.#genderFilter === g ? "" : g;
    if (this.#genderFilter) {
      const matching = this.times.filter((t) =>
        t.gender === this.#genderFilter
      );
      if (
        this.#selectedCat && !matching.some((t) => t.cat === this.#selectedCat)
      ) {
        this.#selectedCat = "";
      }
      if (
        this.#selectedGroup &&
        !matching.some((t) => (t.group ?? "") === this.#selectedGroup)
      ) {
        this.#selectedGroup = "";
      }
    } else {
      this.#selectedCat = "";
    }
    this.#recomputeView();
  }

  handleCatSelect(e: Event) {
    this.#selectedCat = (e.target as HTMLSelectElement).value;
    this.#recomputeView();
  }

  handleGroupSelect(e: Event) {
    this.#selectedGroup = (e.target as HTMLSelectElement).value;
    this.#recomputeView();
  }

  handleStationSelect(e: Event) {
    this.#selectedStation = (e.target as HTMLSelectElement).value;
    this.#recomputeView();
  }

  async getTimes(retryAttempt = 0) {
    const { id, athletes = [] } = this.race;
    if (!id) return;

    const times = await getNdjson<TimeEntry>(["times", id].join("/"));
    if (times.length === 0 && athletes.length > 0) {
      if (retryAttempt < 3) {
        setTimeout(
          () => this.getTimes(retryAttempt + 1),
          800 * (retryAttempt + 1),
        );
      }
      if (this.times.length > 0) return;
    }

    const timesById = new Map<string, TimeEntry>(
      times.map((t) => [t.id ?? t.athlete, t]),
    );
    this.#applyTimesMap(athletes, timesById);
    this.requestUpdate();
  }

  @property()
  accessor sprintPage: "prologue" | "finals" = "prologue";

  override render() {
    const lang = this.context?.lang ?? "nb";
    const sprintSwitch = this.race?.competition === "sprint"
      ? sprintResultsNav(this.race.id!, this.sprintPage, lang) : null;
    const sprintFinals = this.race?.competition === "sprint" && this.sprintPage === "finals";
    const sprintClasses = sprintFinals ? filterSprintResults(
      this.race.machine?.getSprintResults()?.classes ?? [], this.race.athletes ?? [],
      this.race.filters, this.race.geoIndex, this.#topN,
    ) : [];
    const sprintRows = sprintClasses.flatMap(c => c.heats.flatMap(h => h.rows));

    if (this.race?.competition === "ideal") {
      return this.#renderIdealView(lang);
    }
    const q = this.#query.trim().toLowerCase();
    const geoOk = geoPredicate(this.#geo, this.race?.geoIndex);
    const matchesQuery = (a: Starter & { resultStatus?: string | null }) => {
      if (!geoOk(a)) return false;
      if (!q) return true;
      const hay = `${a.bib ?? ""} ${a.gn ?? ""} ${a.fn ?? ""} ${
        a.club ?? ""
      } ${a.team ?? ""} ${a.cat ?? ""} ${a.group ?? ""} ${
        a.resultStatus ?? ""
      } ${a.status ?? ""}`.toLowerCase();
      return hay.includes(q);
    };
    const countRows = this.times.length > 0 ? this.times : this.race?.athletes ?? [];
    const countedAthletes = sprintFinals ? [...new Map(sprintRows.map(r => [r.athlete.id, r.athlete])).values()] : countRows.filter(a =>
      (!this.#genderFilter || a.gender === this.#genderFilter) &&
      (!this.#selectedGroup || (a.group ?? "") === this.#selectedGroup) &&
      (this.#groupBy !== "cat" || !this.#selectedCat || a.cat === this.#selectedCat) &&
      matchesQuery(a)
    );
    const counts = raceCounts(this.race, lang, countedAthletes, sprintFinals
      ? new Set(sprintRows.filter(r => r.status === "FIN").map(r => r.athlete.id)).size : undefined);

    const stationNames = new Set<string>();
    for (const g of this.race?.groups ?? []) {
      for (const t of g.timers ?? []) {
        if (t.name) stationNames.add(t.name);
      }
    }
    for (const timer of this.race?.timers ?? []) {
      if (timer.name) stationNames.add(timer.name);
    }

    const sourceRows = this.times.length > 0
      ? this.times
      : ((this.race?.athletes ?? []) as ResultRow[]);
    const genderTimes = this.#genderFilter
      ? sourceRows.filter((t) => t.gender === this.#genderFilter)
      : sourceRows;
    const distanceTimes = this.#selectedGroup
      ? genderTimes.filter((t) => (t.group ?? "") === this.#selectedGroup)
      : genderTimes;
    const hasResult = hasFinishResult;
    const anyFinisher = sourceRows.some(hasResult);
    // Class / distance selectors only offer entries with >0 skiers in goal
    // (the current selection is always kept so it can be cleared).
    const visibleGroups = new Map(
      [...byGroup(
        genderTimes.filter((t) =>
          sprintFinals || hasResult(t) || (this.#selectedGroup !== "" &&
            (t.group ?? "") === this.#selectedGroup)
        ),
      )].map(([g, c]) => [
        g,
        new Set(c.map(({ cat }) => cat)),
      ]),
    );
    const visibleCatGroups = new Map(
      [...byGroup(
        distanceTimes.filter((t) =>
          sprintFinals || hasResult(t) || (this.#selectedCat !== "" && t.cat === this.#selectedCat)
        ),
      )].map(([g, c]) => [
        g,
        new Set(c.map(({ cat }) => cat)),
      ]),
    );
    const allCats = [...new Set(
      [...visibleCatGroups.values()].flatMap((cs) => [...cs]),
    )].sort(compareClassByAge);
    const allGroupKeys = [...visibleGroups.keys()].sort(compareDistance);

    const activeByCat = new Map<string, boolean>();
    for (const c of allCats) {
      activeByCat.set(
        c,
        isSectionActiveNow(
          distanceTimes.filter((a) => a.cat === c),
          this.race,
        ),
      );
    }
    const activeByGroup = new Map<string, boolean>();
    for (const g of allGroupKeys) {
      activeByGroup.set(
        g,
        isSectionActiveNow(
          genderTimes.filter((a) => (a.group ?? "") === g),
          this.race,
        ),
      );
    }

    const splitStations = [...stationNames].filter((name) => {
      const low = name.toLowerCase();
      return low !== "mål" && low !== "finish";
    });
    const activeFilters: string[] = [];
    if (this.#genderFilter === "f") {
      activeFilters.push(t("common.women", lang));
    } else if (this.#genderFilter === "m") {
      activeFilters.push(t("common.men", lang));
    }
    if (this.#selectedGroup) activeFilters.push(this.#selectedGroup);
    if (this.#selectedCat) activeFilters.push(this.#selectedCat);
    if (!sprintFinals && this.#selectedStation) {
      activeFilters.push(
        this.#selectedStation === "__all__"
          ? t("common.allStations", lang)
          : this.#selectedStation,
      );
    }
    if (this.#topN === 3) activeFilters.push(t("common.podium", lang));
    else if (this.#topN === 6) activeFilters.push(t("common.top6", lang));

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
              ${sprintSwitch}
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

              <!-- Top N (Podium / Top 6) quick filter -->
              <span class="t0-facet-group" role="group" aria-label="${t(
                "common.podium",
                lang,
              )}">
                <span class="t0-facet-icon" title="${t("common.podium", lang)}">
                  ${t0Icon("trophy")}
                </span>
                <button
                  type="button"
                  class="t0-chip"
                  aria-pressed="${this.#topN === 3}"
                  @click="${() => {
                    this.#topN = this.#topN === 3 ? 0 : 3;
                  }}"
                >
                  <span>${t("common.podium", lang)}</span>
                  ${chipCheck(this.#topN === 3)}
                </button>
                <button
                  type="button"
                  class="t0-chip"
                  aria-pressed="${this.#topN === 6}"
                  @click="${() => {
                    this.#topN = this.#topN === 6 ? 0 : 6;
                  }}"
                >
                  <span>${t("common.top6", lang)}</span>
                  ${chipCheck(this.#topN === 6)}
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
                      const pressed = this.#selectedGroup === g;
                      return html`
                        <button
                          type="button"
                          class="t0-chip ${active ? "t0-chip-with-dot" : ""}"
                          aria-pressed="${pressed}"
                          title="${active
                            ? t("common.activeOnCourse", lang)
                            : g}"
                          @click="${() => {
                            this.#selectedGroup = pressed ? "" : g;
                            if (
                              this.#selectedGroup &&
                              this.#selectedCat &&
                              !genderTimes.some(
                                (t) =>
                                  (t.group ?? "") === this.#selectedGroup &&
                                  t.cat === this.#selectedCat,
                              )
                            ) {
                              this.#selectedCat = "";
                            }
                            this.#recomputeView();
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

              <!-- Station selector (only if race has intermediate splits) -->
              ${!sprintFinals && splitStations.length > 0
                ? html`
                  <span class="t0-facet-group">
                    <span class="t0-facet-icon" title="${t(
                      "common.station",
                      lang,
                    )}">
                      ${t0Icon("history")}
                    </span>
                    <select
                      name="station"
                      class="t0-facet-select"
                      aria-label="${t("common.station", lang)}"
                      .value="${this.#selectedStation}"
                      @change="${this.handleStationSelect}"
                    >
                      <option value="">${t("common.finish", lang)}</option>
                      <option value="__all__">${t(
                        "common.allStations",
                        lang,
                      )}</option>
                      ${splitStations.map((name) =>
                        html`<option value="${name}">${name}</option>`
                      )}
                    </select>
                  </span>
                `
                : null}

              <!-- Mobile class select -->
              ${this.#groupBy === "cat"
                ? html`
                  <span class="t0-facet-group t0-facet-mobile-only">
                    <span class="t0-facet-icon" title="${t(
                      "common.classes",
                      lang,
                    )}">
                      ${t0Icon("category")}
                    </span>
                    <select
                      name="cat"
                      class="t0-facet-select"
                      aria-label="${t("common.filterClass", lang)}"
                      .value="${this.#selectedCat}"
                      @change="${this.handleCatSelect}"
                    >
                      <option value="">
                        ${t("common.allClasses", lang)}
                      </option>
                      ${allCats.map((c) =>
                        html`<option value="${c}">${c}</option>`
                      )}
                    </select>
                  </span>
                `
                : null}
              ${raceGeoSelect({
                athletes: this.race?.athletes ?? [],
                geo: this.#geo,
                index: this.race?.geoIndex,
                lang,
                onChange: (geo) => {
                  this.#geo = geo;
                },
              })}
            </div>

            <button
              type="button"
              class="t0-view-toggle"
              aria-pressed="${this.#viewMode === "compact"}"
              aria-label="${this.#viewMode === "compact" ? "Cards" : "Compact"}"
              title="${this.#viewMode === "compact" ? "Cards" : "Compact"}"
              @click="${() => {
                this.#viewMode = this.#viewMode === "compact"
                  ? "cards"
                  : "compact";
              }}"
            >
              ${t0Icon(this.#viewMode === "compact" ? "layout-rows" : "table")}
            </button>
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
                  const pressed = this.#selectedCat === c;
                  return html`
                    <button
                      type="button"
                      class="t0-chip ${active ? "t0-chip-with-dot" : ""}"
                      aria-pressed="${pressed}"
                      title="${active ? t("common.activeOnCourse", lang) : c}"
                      @click="${() => {
                        this.#selectedCat = pressed ? "" : c;
                        this.#recomputeView();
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
        : sprintSwitch
        ? html`<div class="t0-facet-bar"><div class="t0-facet-groups">${sprintSwitch}</div></div>`
        : html`<div style="margin-bottom: 0.75rem;"></div>`}
      ${(() => {
        if (sprintFinals) {
          this.#pendingMoreRows = false;
          return html`<t0-sprint .visibleClasses=${sprintClasses}></t0-sprint>`;
        }
        if (this.race?.machine && !this.race.machine.hydrated) {
          this.#pendingMoreRows = false;
          return html`
            <div
              class="text-sm text-muted-foreground"
              aria-busy="true"
              style="padding: 1.5rem 0.25rem;"
            >
              …
            </div>
          `;
        }
        let renderedRows = 0;
        let hasMoreRows = false;
        const limit = this.#renderLimit;
        const resolution = raceResolution(this.race);
        const isFinishView = !this.#selectedStation ||
          this.#selectedStation.toLowerCase() === "mål" ||
          this.#selectedStation.toLowerCase() === "finish";

        const sections = [...this.#results ?? []].map(([sectionKey, athletes]) => {
          const leaderUsed = athletes.find((a) => a.used)?.used ?? null;
          const visibleRows = athletes.filter((a) => {
            if (
              this.#topN > 0 &&
              (a.rank === null || a.rank === undefined || a.rank > this.#topN)
            ) {
              return false;
            }
            return matchesQuery(a);
          });
          if (visibleRows.length === 0) return null;
          const progress = sectionProgress(visibleRows, this.race);
          // During a race, hide classes with nobody in goal yet (unless searching or a class is selected).
          if (anyFinisher && !q && !this.#selectedCat && progress.finished === 0) {
            return null;
          }
          if (renderedRows >= limit) {
            hasMoreRows = true;
            return null;
          }
          const remaining = limit - renderedRows;
          const batchRows = visibleRows.length > remaining
            ? visibleRows.slice(0, remaining)
            : visibleRows;
          if (batchRows.length < visibleRows.length) {
            hasMoreRows = true;
          }
          renderedRows += batchRows.length;

          const isActive = isSectionActiveNow(athletes, this.race);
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
                <t0-header
                  heading="${this.#groupBy === "group"
                    ? sectionKey
                    : athletes.at(0)?.cat ?? ""}"
                  subheading="${this.#groupBy === "group"
                    ? ""
                    : athletes.at(0)?.group ?? ""}"
                ></t0-header>
                <span class="t0-section-count text-xs text-muted-foreground mono">
                  ${t0Icon("category", { style: "font-size: 0.85rem;" })}
                  <span
                    title="${t("common.finishers", lang)}: ${progress.finished} · ${t("common.started", lang)}: ${progress.started}"
                  >${progress.finished < progress.started
                    ? `${progress.finished}/${progress.started}`
                    : progress.finished}</span>
                  ${sectionTagCount(visibleRows, lang)}
                </span>
              </div>
              ${this.#selectedStation === "__all__"
                ? renderAllStationsTable({
                  race: this.race,
                  groupName: this.#groupBy === "group"
                    ? sectionKey
                    : athletes.at(0)?.group,
                  sectionAthletes: athletes,
                  visibleRows: batchRows,
                  leaderUsed,
                  lang,
                  showCat: this.#groupBy === "group",
                  compact: this.#viewMode === "compact",
                })
                : this.#viewMode === "compact"
                ? html`
                  <div class="t0-table-wrap">
                    <table class="t0-table t0-compact-table">
                      <colgroup>
                        <col class="t0-compact-col-rank" />
                        <col class="t0-compact-col-name" />
                        <col class="t0-compact-col-club" />
                        <col class="t0-compact-col-behind" />
                        <col class="t0-compact-col-time" />
                      </colgroup>
                      <tbody>
                        ${batchRows.map((m) =>
                          resultCompactRow(
                            m,
                            lang,
                            leaderUsed,
                            this.#groupBy === "group",
                            isFinishView,
                            resolveResultKm(
                              this.race,
                              m.group,
                              this.#selectedStation,
                            ),
                            resolution,
                            this.race?.id,
                          )
                        )}
                      </tbody>
                    </table>
                  </div>
                `
                : html`
                  <div class="t0-athlete-list text-sm sm:text-base">
                    ${batchRows.map((m) =>
                      resultRow(
                        m,
                        lang,
                        leaderUsed,
                        this.#groupBy === "group",
                        isFinishView,
                        resolveResultKm(
                          this.race,
                          m.group,
                          this.#selectedStation,
                        ),
                        resolution,
                        this.race?.id,
                      )
                    )}
                  </div>
                `}
            </div>
          `;
        });
        this.#pendingMoreRows = hasMoreRows;
        return sections;
      })()}
    `;
  }

  #getFallbackIdealGroups(): IdealBucketGroup<ClientIdealGroupEntry>[] {
    const bucketResMs = getIdealBucketResolutionMs(this.race as Race);
    const rawPaired: {
      athlete: Starter;
      entry: ClientAthleteTimeEntry;
      ideal: IdealResultSummary;
      bucketSeconds: number;
    }[] = [];

    for (const row of this.times) {
      if (!row.ideal) continue;
      const bucketSeconds = Math.floor(row.ideal.diffMs / bucketResMs) + 1;
      rawPaired.push({
        athlete: row,
        entry: {
          id: row.id,
          athlete: row.id,
          status: row.resultStatus ?? null,
          start: null,
          finish: row.clockTime ?? null,
          used: row.used ? row.used.toString() : null,
          passes: [],
          allSignals: [],
          ...(row.runs ? { runs: row.runs } : {}),
          ideal: row.ideal,
        },
        ideal: row.ideal,
        bucketSeconds,
      });
    }

    rawPaired.sort(
      (a, b) =>
        a.ideal.diffMs - b.ideal.diffMs ||
        (a.athlete.bib ?? 999_999) - (b.athlete.bib ?? 999_999) ||
        a.athlete.id.localeCompare(b.athlete.id),
    );

    const totalByBucket = new Map<number, number>();
    const rankByBucket = new Map<number, number>();
    let currentBucket: number | null = null;
    let currentRank = 0;

    const ranked = rawPaired.map((item) => {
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

    const q = this.#query.trim().toLowerCase();
    let filtered = ranked.filter(({ athlete }) =>
      geoPredicate(this.#geo, this.race?.geoIndex)(athlete)
    );
    if (q) {
      filtered = filtered.filter(({ athlete }) => {
        const hay = [
          athlete.bib !== undefined ? String(athlete.bib) : "",
          `${athlete.gn ?? ""} ${athlete.fn ?? ""}`.trim(),
          athlete.club ?? "",
          athlete.tag1 ?? "",
          athlete.tag2 ?? "",
          ...(athlete.tags ?? []),
        ]
          .join(" ")
          .toLowerCase();
        return hay.includes(q);
      });
    }
    if (this.#topN > 0) {
      filtered = filtered.slice(0, this.#topN);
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

  #renderIdealView(lang: string) {
    const counts = raceCounts(this.race, lang);
    const machine = this.race?.machine;
    const isHydrating = Boolean(machine && !machine.hydrated);
    const geoPred = geoPredicate(this.#geo, this.race?.geoIndex);
    const groups = machine
      ? machine.getIdealGroups({
        query: this.#query,
        topN: this.#topN > 0 ? this.#topN : undefined,
        ...(geoPred ? { predicate: geoPred } : {}),
      })
      : this.#getFallbackIdealGroups();

    const activeFilters: string[] = [];
    if (this.#topN === 3) activeFilters.push(t("common.podium", lang));
    else if (this.#topN === 6) activeFilters.push(t("common.top6", lang));
    activeFilters.push(...geoFilterLabels(this.#geo, lang));

    const pairedTotal = machine
      ? [...machine.getResults().values()].filter((r) => Boolean(r.ideal)).length
      : this.times.filter((r) => Boolean(r.ideal)).length;
    const isFiltered = Boolean(this.#query.trim() || this.#topN > 0 || hasGeoFilter(this.#geo));
    const visibleTotal = groups.reduce((s, g) => s + g.entries.length, 0);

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
              <span class="t0-facet-group" role="group" aria-label="${t(
                "common.podium",
                lang,
              )}">
                <span class="t0-facet-icon" title="${t("common.paired", lang)}">
                  ${t0Icon("trophy")}
                  <span class="t0-facet-count mono">${isFiltered ? `${visibleTotal} / ${pairedTotal}` : pairedTotal}</span>
                </span>
                <button
                  type="button"
                  class="t0-chip"
                  aria-pressed="${this.#topN === 3}"
                  @click="${() => {
                    this.#topN = this.#topN === 3 ? 0 : 3;
                  }}"
                >
                  <span>${t("common.podium", lang)}</span>
                  ${chipCheck(this.#topN === 3)}
                </button>
                <button
                  type="button"
                  class="t0-chip"
                  aria-pressed="${this.#topN === 6}"
                  @click="${() => {
                    this.#topN = this.#topN === 6 ? 0 : 6;
                  }}"
                >
                  <span>${t("common.top6", lang)}</span>
                  ${chipCheck(this.#topN === 6)}
                </button>
              </span>
              ${raceGeoSelect({
                athletes: this.race?.athletes ?? [],
                geo: this.#geo,
                index: this.race?.geoIndex,
                lang,
                onChange: (geo) => {
                  this.#geo = geo;
                },
              })}
            </div>

            <button
              type="button"
              class="t0-view-toggle"
              aria-pressed="${this.#viewMode === "compact"}"
              aria-label="${this.#viewMode === "compact" ? "Cards" : "Compact"}"
              title="${this.#viewMode === "compact" ? "Cards" : "Compact"}"
              @click="${() => {
                this.#viewMode = this.#viewMode === "compact"
                  ? "cards"
                  : "compact";
              }}"
            >
              ${t0Icon(this.#viewMode === "compact" ? "layout-rows" : "table")}
            </button>
          </div>
        `
        : html`<div style="margin-bottom: 0.75rem;"></div>`}

      ${isHydrating
        ? html`
          <div
            class="text-sm text-muted-foreground"
            aria-busy="true"
            style="padding: 1.5rem 0.25rem;"
          >
            …
          </div>
        `
        : groups.length === 0
        ? html`
          <p class="text-sm text-muted-foreground" style="padding: 1rem 0.25rem;">
            ${t("ideal.noPairedYet", lang)}
          </p>
        `
        : groups.map((bucket) => {
          const countLabel = isFiltered && bucket.entries.length !== bucket.totalCount
            ? `${bucket.entries.length} / ${bucket.totalCount}`
            : String(bucket.entries.length);
          const tableTemplate = html`
            <table class="t0-table t0-ideal-table">
              <colgroup>
                <col class="t0-ideal-col-rank" />
                <col class="t0-ideal-col-diff" />
                <col class="t0-ideal-col-name" />
                <col class="t0-ideal-col-bib" />
                <col class="t0-ideal-col-tag" />
                <col class="t0-ideal-col-finish" />
                <col class="t0-ideal-col-runs" />
              </colgroup>
              <thead>
                <tr>
                  <th class="t0-col-nowrap">${t("ideal.colRank", lang)}</th>
                  <th class="t0-col-num t0-col-nowrap">${t("ideal.colDiff", lang)}</th>
                  <th>${t("ideal.colName", lang)}</th>
                  <th class="t0-col-num t0-col-nowrap">${t("ideal.colBib", lang)}</th>
                  <th class="t0-col-num t0-col-nowrap">${t("ideal.colTag", lang)}</th>
                  <th class="t0-col-num t0-col-nowrap">${t("ideal.colFinish", lang)}</th>
                  <th class="t0-col-num t0-col-nowrap">${t("ideal.colRuns", lang)}</th>
                </tr>
              </thead>
              <tbody>
                ${bucket.entries.map((item) =>
                  idealTableRow(item, lang, this.race?.id)
                )}
              </tbody>
            </table>
          `;
          return html`
            <section class="t0-ideal-bucket">
              <div class="t0-section-header t0-ideal-bucket-head">
                <h2 class="t0-ideal-bucket-title mono">
                  <span>${bucket.label}</span>
                  <span class="t0-ideal-bucket-count text-xs text-muted-foreground">(${countLabel})</span>
                </h2>
                <span class="t0-section-count text-xs text-muted-foreground mono">
                  #${bucket.rank}
                </span>
              </div>

              ${this.#viewMode === "compact"
                ? html`<div class="t0-table-wrap">${tableTemplate}</div>`
                : html`
                  <div class="t0-athlete-list t0-ideal-screen-cards text-sm sm:text-base">
                    ${bucket.entries.map((item) =>
                      idealCardRow(item, lang, this.race?.id)
                    )}
                  </div>
                  <div class="t0-table-wrap t0-print-block-only">${tableTemplate}</div>
                `}
            </section>
          `;
        })}
    `;
  }
}

interface TimeEntry {
  id?: string;
  athlete: string;
  status?: string | null;
  finish?: string | null;
  used: string | null;
  runs?: ClientRunEntry[];
  ideal?: IdealResultSummary;
  passes?: {
    id?: string;
    name: string;
    role?: string;
    elapsed?: string | null;
    pass?: { z?: string; tag?: string };
  }[];
}

interface ResultRow extends Starter {
  tagTiming?: TagReadEvidence;
  used: Temporal.Duration | null;
  rank?: number | null;
  clockTime?: string | null;
  resultStatus?: string | null;
  runs?: ClientRunEntry[];
  ideal?: IdealResultSummary;
  passes?: {
    id?: string;
    name: string;
    role?: string;
    elapsed?: string | null;
    pass?: { z?: string; tag?: string };
  }[];
}

const EXPLICIT_FLAGS = new Set(["DNS", "DNF", "DSQ", "LPD", "FIN", "COM"]);

const formatFlagLabel = (flag: string, lang: string): string => {
  if (flag === "FIN" || flag === "COM") return t("common.completed", lang);
  return flag;
};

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

const formatBehind = (
  used: Temporal.Duration | null,
  leaderUsed: Temporal.Duration | null,
  resolution: number,
): string | null => {
  if (!used || !leaderUsed) return null;
  const diffNs = truncateNsToResolution(durationToNs(used), resolution) -
    truncateNsToResolution(durationToNs(leaderUsed), resolution);
  if (diffNs <= 0n) return null;
  return `+${formatNsAtResolution(diffNs, resolution)}`;
};

const formatClockTooltip = (zdtStr?: string | null): string => {
  if (!zdtStr) return "";
  try {
    const zdt = Temporal.ZonedDateTime.from(zdtStr);
    return `${zdt.toPlainTime().toString().slice(0, 12)} (${zdt.timeZoneId})`;
  } catch {
    return String(zdtStr);
  }
};

const resolveResultKm = (
  race: T0RaceContext | undefined,
  groupName: string | undefined,
  selectedStation: string,
): number | null => {
  const groupSpec = groupName
    ? (race?.groups ?? []).find((g) => g.name === groupName)
    : undefined;
  const timers = groupSpec?.timers ?? [];
  if (timers.length > 0) {
    if (selectedStation) {
      const target = selectedStation.toLowerCase();
      const match = timers.find((gt) => gt.name.toLowerCase() === target);
      if (typeof match?.km === "number" && match.km > 0) return match.km;
    } else {
      const fin = timers.find((gt) => gt.role === "finish") ??
        timers[timers.length - 1];
      if (typeof fin?.km === "number" && fin.km > 0) return fin.km;
    }
  }
  if (!selectedStation && groupName) {
    const m = groupName.match(/(\d+(?:[.,]\d+)?)\s*(km|m)\b/i);
    if (m) {
      const val = Number(m[1].replace(",", "."));
      if (Number.isFinite(val) && val > 0) {
        return m[2].toLowerCase() === "m" ? val / 1000 : val;
      }
    }
  }
  return null;
};

const formatSpeedPace = (
  used: Temporal.Duration | null,
  km: number | null,
  lang: string,
): string => {
  if (!used || !km || km <= 0) return "";
  const ms = used.total({ unit: "milliseconds" });
  if (!(ms > 0)) return "";
  const kmh = km / (ms / 3_600_000);
  if (!Number.isFinite(kmh) || kmh < 0.5 || kmh > 80) return "";
  const secPerKm = Math.round((ms / 1000) / km);
  const pm = Math.floor(secPerKm / 60);
  const ps = secPerKm % 60;
  const minkm = `${String(pm).padStart(2, "0")}:${String(ps).padStart(2, "0")}`;
  return `${kmh.toFixed(1)} ${t("athlete.speedUnit", lang)} · ${minkm} /km`;
};

const computePctBehind = (
  used: Temporal.Duration | null,
  leaderUsed: Temporal.Duration | null,
): { pct: number; label: string; isLeader: boolean } | null => {
  if (!used || !leaderUsed) return null;
  const leaderMs = leaderUsed.total({ unit: "milliseconds" });
  const rowMs = used.total({ unit: "milliseconds" });
  if (!(leaderMs > 0) || rowMs < leaderMs) return null;
  const pct = ((rowMs - leaderMs) / leaderMs) * 100;
  if (pct < 0.05) {
    return { pct: 0, label: "", isLeader: true };
  }
  const label = pct < 10 ? `+${pct.toFixed(1)}%` : `+${Math.round(pct)}%`;
  return { pct, label, isLeader: false };
};

const gapInfographic = (
  pctInfo: { pct: number; label: string; isLeader: boolean } | null,
  speedPace = "",
) => {
  if (!pctInfo) return null;
  const fillPct = pctInfo.isLeader
    ? 100
    : Math.min(100, Math.max(2, 100 - pctInfo.pct));
  const pctText = pctInfo.isLeader ? "+0%" : pctInfo.label;
  const title = speedPace ? `${pctText} · ${speedPace}` : pctText;
  return html`
    <span
      class="t0-gap-meter"
      role="meter"
      aria-valuemin="0"
      aria-valuemax="100"
      aria-valuenow="${Math.round(fillPct)}"
      aria-valuetext="${title}"
      aria-label="${title}"
      title="${title}"
    >
      <span class="t0-gap-track" aria-hidden="true">
        <span class="t0-gap-fill" style="width: ${fillPct.toFixed(1)}%;"></span>
      </span>
    </span>
  `;
};

const idealCardRow = (
  item: ClientIdealGroupEntry,
  lang: string,
  raceId?: string,
) => {
  const { athlete, ideal, rank, finishFormatted, runsFormatted } = item;
  const rankDisplay = rank >= 1 && rank <= 3
    ? medalIcon(rank)
    : String(rank);
  const clubText = [athlete.club, athlete.team]
    .filter((s) => s?.length)
    .join(" / ");
  return html`
    <div
      class="t0-athlete-card t0-ideal-card"
      @click="${(e: Event) => openAthlete(e, athlete, rank)}"
    >
      <div
        class="${rank <= 3
          ? "text-base"
          : "mono text-xs sm:text-sm text-muted-foreground"}"
        title="${rank}."
      >
        ${rankDisplay}
      </div>
      <div class="t0-ideal-card-main">
        <span class="text-sm sm:text-base font-medium t0-ideal-card-name">
          <a
            href="${raceAthleteHref(raceId, athlete)}"
            style="text-decoration: none; color: inherit;"
            @click="${(e: MouseEvent) =>
              handleAthleteLinkClick(e, athlete, rank)}"
          >${athlete.gn ?? ""} <span class="font-bold">${athlete.fn ?? ""}</span></a>
        </span>
        <span class="text-xs sm:text-sm text-muted-foreground t0-ideal-card-meta">
          ${athlete.bib !== undefined
            ? html`
              <span class="t0-bib-badge mono" title="${t("athlete.bib", lang)} ${athlete.bib}">
                ${athlete.bib}
              </span>
            `
            : null}
          ${tagBadge(athlete, lang, item.entry)}
          ${clubText
            ? html`<span>${athlete.country ? flagIcon(athlete.country) : null} ${clubText}</span>`
            : null}
        </span>
      </div>
      <div class="mono t0-ideal-card-times">
        <span class="text-sm sm:text-base font-semibold">${ideal.diffFormatted} s</span>
        <span class="text-xs text-muted-foreground">${runsFormatted}</span>
        <span class="text-xs text-muted-foreground">${finishFormatted}</span>
      </div>
    </div>
  `;
};

const idealTableRow = (
  item: ClientIdealGroupEntry,
  lang: string,
  raceId?: string,
) => {
  const { athlete, ideal, rank, finishFormatted, runsFormatted } = item;
  return html`
    <tr
      class="t0-table-row"
      @click="${(e: Event) => openAthlete(e, athlete, rank)}"
    >
      <td
        class="mono t0-col-nowrap ${rank <= 3 ? "text-base" : "text-muted-foreground"}"
        style="font-variant-numeric: tabular-nums;"
        title="${rank}."
      >
        ${rank <= 3
          ? html`
            <span class="t0-screen-only">${medalIcon(rank)}</span>
            <span class="t0-print-inline-only">${rank}</span>
          `
          : rank}
      </td>
      <td
        class="mono t0-col-num t0-col-nowrap font-semibold"
        style="font-variant-numeric: tabular-nums;"
      >
        ${ideal.diffFormatted}
      </td>
      <td class="t0-col-grow font-medium t0-ideal-cell-name">
        <a
          href="${raceAthleteHref(raceId, athlete)}"
          style="text-decoration: none; color: inherit;"
          @click="${(e: MouseEvent) =>
            handleAthleteLinkClick(e, athlete, rank)}"
        >${athlete.gn ?? ""} <span class="font-bold">${athlete.fn ?? ""}</span></a>
      </td>
      <td
        class="mono t0-col-num t0-col-nowrap"
        style="font-variant-numeric: tabular-nums;"
        title="${athlete.bib !== undefined ? `${t("athlete.bib", lang)} ${athlete.bib}` : ""}"
      >
        ${athlete.bib !== undefined ? athlete.bib : ""}
      </td>
      <td
        class="mono t0-col-num t0-col-nowrap text-muted-foreground"
        style="font-variant-numeric: tabular-nums;"
      >
        ${tagBadge(athlete, lang, item.entry)}
      </td>
      <td
        class="mono t0-col-num t0-col-nowrap text-muted-foreground"
        style="font-variant-numeric: tabular-nums;"
      >
        ${finishFormatted}
      </td>
      <td
        class="mono t0-col-num t0-col-nowrap"
        style="font-variant-numeric: tabular-nums;"
      >
        ${runsFormatted}
      </td>
    </tr>
  `;
};

const resultRow = (
  row: ResultRow,
  lang: string,
  leaderUsed: Temporal.Duration | null = null,
  showCat = false,
  showMedals = true,
  km: number | null = null,
  resolution = DEFAULT_PUBLIC_RESOLUTION,
  raceId?: string,
) => {
  const {
    bib,
    cat,
    used,
    clockTime,
    resultStatus,
    gn,
    fn,
    club,
    team,
    country,
  } = row;
  const rank = row.rank ?? null;
  const rankDisplay = showMedals && rank !== null && rank >= 1 && rank <= 3
    ? medalIcon(rank)
    : rank !== null
    ? String(rank)
    : "";
  const behind = rank && rank > 1
    ? formatBehind(used, leaderUsed, resolution)
    : null;
  const pctInfo = computePctBehind(used, leaderUsed);
  const speedPace = formatSpeedPace(used, km, lang);
  const runsSummary = !speedPace && row.runs && row.runs.length >= 2
    ? row.runs
      .map((r) =>
        r.used
          ? `${r.label ?? `R${r.run}`}: ${formatDurationAtResolution(r.used, resolution)}`
          : null
      )
      .filter(Boolean)
      .join(" · ")
    : "";
  const clubText = [club, team].filter((s) => s?.length).join(" / ");
  const flagLabel = resultStatus && EXPLICIT_FLAGS.has(resultStatus)
    ? formatFlagLabel(resultStatus, lang)
    : null;
  return html`
    <div
      class="t0-athlete-card"
      style="grid-template-columns: 3ch 1fr auto;"
      @click="${(e: Event) => openAthlete(e, row, rank)}"
    >
      <div class="${showMedals && rank !== null && rank <= 3
        ? "text-base"
        : "mono text-xs sm:text-sm text-muted-foreground"}" title="${rank !==
          null
        ? `${rank}.`
        : ""}">${rankDisplay}</div>
      <div
        style="display: grid; grid-template-columns: 1fr; gap: 0.1rem; min-width: 0;">
        <span
          class="text-sm sm:text-base font-medium"
          style="display: inline-grid; grid-auto-flow: column; justify-content: start; align-items: baseline; gap: 0.45rem;"
        >
          <a href="${raceAthleteHref(
            raceId,
            row,
          )}" style="text-decoration: none; color: inherit;"
            @click="${(e: MouseEvent) =>
              handleAthleteLinkClick(e, row, rank)}">${gn ?? ""} <span class="font-bold">${fn ?? ""}</span></a>
        </span>
        <span class="text-xs sm:text-sm text-muted-foreground"
          style="display: grid; grid-auto-flow: column; grid-auto-columns: max-content; justify-content: start; align-items: center; gap: 0.25rem 0.45rem;">
          ${bib !== undefined
            ? html`
              <span class="t0-bib-badge mono"
                title="${t("athlete.bib", lang)} ${bib}">${bib}</span>
            `
            : null}
          <span>${country ? flagIcon(country) : null} ${clubText ||
            (country ? countryName(country, lang) : "")}</span>
          ${showCat && cat ? html`<span>${cat}</span>` : null}
          ${tagBadge(row, lang, row.tagTiming)}
        </span>
      </div>
      <div
        class="mono ${!used ? "text-muted-foreground" : ""}"
        title="${speedPace || runsSummary}"
        style="display: grid; justify-items: end; gap: 0.08rem; font-variant-numeric: tabular-nums;"
      >
        <span class="text-sm sm:text-base font-normal ${behind
          ? "t0-result-time-sub"
          : ""}">${used
          ? formatDurationAtResolution(used, resolution)
          : flagLabel ?? ""}</span>
        ${runsSummary
          ? html`<span class="text-xs text-muted-foreground">${runsSummary}</span>`
          : null}
        ${gapInfographic(pctInfo, speedPace)}
        ${behind
          ? html`
            <span
              class="text-sm sm:text-base font-normal t0-result-behind">${behind}</span>
          `
          : null}
      </div>
    </div>
  `;
};

const resultCompactRow = (
  row: ResultRow,
  lang: string,
  leaderUsed: Temporal.Duration | null = null,
  showCat = false,
  showMedals = true,
  km: number | null = null,
  resolution = DEFAULT_PUBLIC_RESOLUTION,
  raceId?: string,
) => {
  const {
    bib,
    gn,
    fn,
    club,
    team,
    country,
    cat,
    used,
    clockTime,
    resultStatus,
  } = row;
  const rank = row.rank ?? null;
  const rankDisplay = showMedals && rank !== null && rank >= 1 && rank <= 3
    ? medalIcon(rank)
    : rank !== null
    ? String(rank)
    : "";
  const behind = rank && rank > 1
    ? formatBehind(used, leaderUsed, resolution)
    : null;
  const pctInfo = computePctBehind(used, leaderUsed);
  const speedPace = formatSpeedPace(used, km, lang);
  const runsSummary = !speedPace && row.runs && row.runs.length >= 2
    ? row.runs
      .map((r) =>
        r.used
          ? `${r.label ?? `R${r.run}`}: ${formatDurationAtResolution(r.used, resolution)}`
          : null
      )
      .filter(Boolean)
      .join(" · ")
    : "";
  const clubText = [club, team].filter((s) => s?.length).join(" / ");
  const flagLabel = resultStatus && EXPLICIT_FLAGS.has(resultStatus)
    ? formatFlagLabel(resultStatus, lang)
    : null;
  const behindTip = pctInfo && !pctInfo.isLeader
    ? [pctInfo.label, speedPace].filter(Boolean).join(" · ")
    : "";
  return html`
    <tr
      class="t0-table-row"
      @click="${(e: Event) => openAthlete(e, row, rank)}"
    >
      <td class="mono t0-col-nowrap text-muted-foreground"
        style="font-variant-numeric: tabular-nums;"
        title="${rank !== null ? `${rank}.` : ""}">${rankDisplay}</td>
      <td class="t0-col-grow font-medium">
        <span class="t0-compact-name">
          ${bib !== undefined
            ? html`
              <span class="t0-bib-badge mono"
                title="${t("athlete.bib", lang)} ${bib}">${bib}</span>
            `
            : null}
          <a href="${raceAthleteHref(
            raceId,
            row,
          )}" style="text-decoration: none; color: inherit;" @click="${(
            e: MouseEvent,
          ) => handleAthleteLinkClick(e, row, rank)}">${gn ?? ""} <span class="font-bold">${fn ?? ""}</span></a>
          ${showCat && cat
            ? html`<span class="text-xs text-muted-foreground">${cat}</span>`
            : null}
        </span>
        ${tagBadge(row, lang, row.tagTiming)}
      </td>
      <td class="t0-compact-club text-xs text-muted-foreground">
        ${country ? flagIcon(country) : null} ${clubText ||
          (country ? countryName(country, lang) : "")}
      </td>
      <td
        class="mono t0-col-num t0-col-nowrap font-normal t0-result-behind"
        title="${behindTip}"
        style="font-variant-numeric: tabular-nums;"
      >
        ${behind ?? ""}
      </td>
      <td
        class="mono t0-col-num t0-col-nowrap font-normal ${!used
          ? "text-muted-foreground"
          : behind
          ? "t0-result-time-sub"
          : ""}"
        title="${speedPace}"
        style="font-variant-numeric: tabular-nums;"
      >
        ${used ? formatDurationAtResolution(used, resolution) : flagLabel ?? ""}
      </td>
    </tr>
  `;
};

interface ExpectedStationCol {
  index: number;
  id?: string;
  name: string;
  role: string;
  km?: number;
}

interface SplitStanding {
  elapsed: Temporal.Duration;
  rank: number;
  behind: string | null;
  clockTime: string | null;
}

const resolveExpectedStationCols = (
  race: T0RaceContext | undefined,
  groupName: string | undefined,
  athletes: ResultRow[],
  lang: string,
): ExpectedStationCol[] => {
  const groupSpec = groupName
    ? (race?.groups ?? []).find((g) => g.name === groupName)
    : undefined;
  if (groupSpec?.timers && groupSpec.timers.length > 0) {
    return groupSpec.timers.map((gt, index) => ({
      index,
      id: gt.id,
      name: gt.name,
      role: gt.role,
      km: gt.km,
    }));
  }
  let bestPasses: NonNullable<ResultRow["passes"]> = [];
  for (const a of athletes) {
    if ((a.passes?.length ?? 0) > bestPasses.length) {
      bestPasses = a.passes ?? [];
    }
  }
  if (bestPasses.length > 0) {
    return bestPasses.map((p, index) => ({
      index,
      id: p.id,
      name: p.name,
      role: p.role ?? (index === bestPasses.length - 1 ? "finish" : "pass"),
    }));
  }
  return [{ index: 0, name: t("common.finish", lang), role: "finish" }];
};

const matchPassForCol = (
  row: ResultRow,
  col: ExpectedStationCol,
): { elapsed: Temporal.Duration | null; clockTime: string | null } => {
  const passes = row.passes ?? [];
  const byIdx = passes[col.index];
  const pass = byIdx &&
      (byIdx.name === col.name || (col.id !== undefined && byIdx.id === col.id))
    ? byIdx
    : passes.find((p) =>
      p.name === col.name || (col.id !== undefined && p.id === col.id)
    );
  if (pass?.elapsed) {
    try {
      return {
        elapsed: Temporal.Duration.from(pass.elapsed),
        clockTime: pass.pass?.z ?? null,
      };
    } catch {
      return { elapsed: null, clockTime: pass.pass?.z ?? null };
    }
  }
  if (col.role === "finish" && row.used) {
    return { elapsed: row.used, clockTime: row.clockTime ?? null };
  }
  return { elapsed: null, clockTime: pass?.pass?.z ?? null };
};

const computeSplitStandings = (
  athletes: ResultRow[],
  cols: ExpectedStationCol[],
  resolution: number,
): Map<string, SplitStanding>[] =>
  cols.map((col) => {
    const entries: {
      id: string;
      elapsed: Temporal.Duration;
      ns: bigint;
      clockTime: string | null;
    }[] = [];
    for (const a of athletes) {
      const m = matchPassForCol(a, col);
      if (!m.elapsed) continue;
      const ns = durationToNs(m.elapsed);
      if (ns < 0n) continue;
      entries.push({
        id: a.id,
        elapsed: m.elapsed,
        ns,
        clockTime: m.clockTime,
      });
    }
    entries.sort((a, b) => (a.ns < b.ns ? -1 : a.ns > b.ns ? 1 : 0));
    const map = new Map<string, SplitStanding>();
    const leaderElapsed = entries[0]?.elapsed ?? null;
    let prevBucket: bigint | null = null;
    let prevRank = 0;
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      const bucket = truncateNsToResolution(e.ns, resolution);
      const rank = prevBucket !== null && bucket === prevBucket
        ? prevRank
        : i + 1;
      prevBucket = bucket;
      prevRank = rank;
      const behind = rank > 1
        ? formatBehind(e.elapsed, leaderElapsed, resolution)
        : null;
      map.set(e.id, {
        elapsed: e.elapsed,
        rank,
        behind,
        clockTime: e.clockTime,
      });
    }
    return map;
  });

const renderAllStationsTable = ({
  race,
  groupName,
  sectionAthletes,
  visibleRows,
  leaderUsed,
  lang,
  showCat,
  compact,
}: {
  race: T0RaceContext | undefined;
  groupName: string | undefined;
  sectionAthletes: ResultRow[];
  visibleRows: ResultRow[];
  leaderUsed: Temporal.Duration | null;
  lang: string;
  showCat: boolean;
  compact: boolean;
}) => {
  const resolution = raceResolution(race);
  const cols = resolveExpectedStationCols(
    race,
    groupName,
    sectionAthletes,
    lang,
  );
  const standingsByCol = computeSplitStandings(
    sectionAthletes,
    cols,
    resolution,
  );

  return html`
    <div class="t0-table-wrap">
      <table class="t0-table t0-splits-matrix-table ${compact
        ? "t0-splits-matrix-compact"
        : ""}">
        <thead>
          <tr>
            <th class="t0-col-nowrap"></th>
            <th>${t("debug.colAthlete", lang)}</th>
            ${cols.map((col) =>
              html`
                <th class="t0-col-num t0-col-nowrap">
                  <span class="t0-splits-th">
                    <span>${col.name}</span>
                    ${col.km !== undefined && col.km > 0
                      ? html`<span class="t0-splits-th-km mono">${col.km} km</span>`
                      : null}
                  </span>
                </th>
              `
            )}
            <th class="t0-col-num t0-col-nowrap">+/-</th>
          </tr>
        </thead>
        <tbody>
          ${visibleRows.map((row) => {
            const {
              bib,
              gn,
              fn,
              club,
              team,
              country,
              cat,
              used,
              resultStatus,
            } = row;
            const rank = row.rank ?? null;
            const rankDisplay = rank !== null && rank >= 1 && rank <= 3
              ? medalIcon(rank)
              : rank !== null
              ? String(rank)
              : "";
            const behind = rank && rank > 1
              ? formatBehind(used, leaderUsed, resolution)
              : null;
            const clubText = [club, team].filter((s) => s?.length).join(" / ");
            const flagLabel = resultStatus && EXPLICIT_FLAGS.has(resultStatus)
              ? formatFlagLabel(resultStatus, lang)
              : null;

            return html`
              <tr
                class="t0-table-row"
                @click="${(e: Event) => openAthlete(e, row, rank)}"
              >
                <td
                  class="mono t0-col-nowrap ${rank !== null && rank <= 3
                    ? "text-base"
                    : "text-muted-foreground"}"
                  style="font-variant-numeric: tabular-nums;"
                  title="${rank !== null ? `${rank}.` : ""}"
                >${rankDisplay}</td>
                <td>
                  <div class="t0-splits-athlete">
                    <span class="t0-compact-name font-medium">
                      ${compact && bib !== undefined
                        ? html`
                          <span class="t0-bib-badge mono"
                            title="${t(
                              "athlete.bib",
                              lang,
                            )} ${bib}">${bib}</span>
                        `
                        : null}
                      <a href="${raceAthleteHref(
                        race?.id,
                        row,
                      )}" style="text-decoration: none; color: inherit;" @click="${(
                        e: MouseEvent,
                      ) => handleAthleteLinkClick(e, row, rank)}">${gn ??
                        ""} <span class="font-bold">${fn ?? ""}</span></a>
                      ${showCat && cat
                        ? html`<span class="text-xs text-muted-foreground">${cat}</span>`
                        : null}
                    </span>
                    <span class="t0-splits-athlete-sub text-xs text-muted-foreground" style="display: grid; grid-auto-flow: column; grid-auto-columns: max-content; justify-content: start; align-items: center; gap: 0.25rem 0.4rem;">
                      ${!compact && bib !== undefined
                        ? html`
                          <span class="t0-bib-badge mono"
                            title="${t(
                              "athlete.bib",
                              lang,
                            )} ${bib}">${bib}</span>
                        `
                        : null}
                      <span>${country ? flagIcon(country) : null} ${clubText ||
                        (country ? countryName(country, lang) : "")}</span>
                      ${tagBadge(row, lang, row.tagTiming)}
                    </span>
                  </div>
                </td>
                ${cols.map((col, colIdx) => {
                  const st = standingsByCol[colIdx]?.get(row.id) ?? null;
                  const isFinishCol = col.role === "finish";
                  if (isFinishCol) {
                    const km = resolveResultKm(race, row.group, "");
                    const speedPace = formatSpeedPace(used, km, lang);
                    return html`
                      <td
                        class="mono t0-col-num t0-col-nowrap font-normal ${!used
                          ? "text-muted-foreground"
                          : behind
                          ? "t0-result-time-sub"
                          : ""}"
                        title="${speedPace}"
                        style="font-variant-numeric: tabular-nums;"
                      >
                        ${used
                          ? formatDurationAtResolution(used, resolution)
                          : flagLabel ?? ""}
                      </td>
                    `;
                  }
                  if (!st) {
                    return html`<td class="mono t0-col-num t0-col-nowrap"></td>`;
                  }
                  const splitSpeed = formatSpeedPace(
                    st.elapsed,
                    col.km ?? null,
                    lang,
                  );
                  const tip = [splitSpeed, st.behind ?? ""].filter(Boolean)
                    .join(" · ");
                  return html`
                    <td
                      class="mono t0-col-num t0-col-nowrap"
                      title="${tip}"
                      style="font-variant-numeric: tabular-nums;"
                    >
                      <span class="t0-splits-cell">
                        <span class="t0-splits-cell-main">
                          <span>${formatDurationAtResolution(
                            st.elapsed,
                            resolution,
                          )}</span>
                          <span
                            class="t0-splits-cell-rank"
                            ?data-leader="${st.rank === 1}"
                          >(${st.rank})</span>
                        </span>
                        ${st.behind
                          ? html`<span class="t0-splits-cell-behind">${st.behind}</span>`
                          : null}
                      </span>
                    </td>
                  `;
                })}
                <td
                  class="mono t0-col-num t0-col-nowrap font-normal t0-result-behind"
                  style="font-variant-numeric: tabular-nums;"
                >
                  ${behind ?? ""}
                </td>
              </tr>
            `;
          })}
        </tbody>
      </table>
    </div>
  `;
};
