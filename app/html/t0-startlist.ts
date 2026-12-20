import { sprintViewSwitch } from "./t0-sprint.ts";
import { orderStartlist } from "../helpers/startlist_order.ts";
import { tagBadge, sectionTagCount } from "./tag_badge.ts";
import { hasTagGuess } from "./tag_guess.ts";
import { countryName } from "../helpers/country.ts";
import { type GeoFilter, geoFilterLabels, geoPredicate } from "../helpers/geo_filter.ts";
import { flagIcon } from "./badge_svg.ts";

import { html, LitElement } from "lit";
import { t0Icon } from "./icon.ts";
import { customElement, query, state } from "lit/decorators.js";
import type { Starter } from "t0/server/types.ts";
import { consume } from "@lit/context";
import {
  context,
  raceContext,
  T0AppContext,
  T0RaceContext,
} from "./context.ts";
import { byCat, byGroup } from "../helpers/t0api.ts";
import { raceAthleteHref } from "../helpers/links.ts";
import { t } from "../helpers/language.ts";
import { canEditRace } from "../helpers/race_auth.ts";
import type { ClientAthleteTimeEntry } from "../timing/race_machine.ts";
import { starterTags } from "../helpers/starter_tags.ts";
import {
  countAthletesWithWarnings,
  detectAthleteWarnings,
  formatAthleteWarning,
} from "../helpers/athlete_warnings.ts";
import {
  chipCheck,
  compareClassByAge,
  compareDistance,
  raceSearchBox,
  raceCounts,
  raceGeoSelect,
} from "./filter_bar.ts";

type StartlistGroupBy = "cat" | "club";


const clubKey = (a: Starter, lang: string): string =>
  a.club?.trim() || t("common.noClub", lang);

const byClub = (athletes: Starter[], lang: string): [string, Starter[]][] => {
  const map = new Map<string, Starter[]>();
  for (const a of athletes) {
    const key = clubKey(a, lang);
    const list = map.get(key) ?? [];
    list.push(a);
    map.set(key, list);
  }
  const sortByStart = (a: Starter, b: Starter) =>
    (a.startplanned || "99:99:99").localeCompare(
      b.startplanned || "99:99:99",
    ) ||
    (a.bib ?? 999_999) - (b.bib ?? 999_999);

  return [...map.entries()]
    .sort(([a], [b]) => a.localeCompare(b, lang))
    .map(([club, list]) => [club, [...list].sort(sortByStart)]);
};

@customElement("t0-startlist")
export class T0Startlist extends LitElement {
  @consume({ context: raceContext, subscribe: true })
  @state()
  accessor race!: T0RaceContext;

  @consume({ context, subscribe: true })
  @state()
  accessor context!: T0AppContext;

  @state()
  accessor #groupBy: StartlistGroupBy = "cat";

  @state()
  accessor #noTagOnly = false;

  @state()
  accessor #guessOnly = false;

  @state()
  accessor #warningsOnly = false;

  @state()
  accessor #editorModalTab: "add" | "import" | null = null;

  @query("dialog.t0-startlist-dialog")
  accessor #editorDialog!: HTMLDialogElement;

  #editorPromise: Promise<typeof import("./t0-startlist-editor.ts")> | null =
    null;

  #ensureEditorLoaded(): Promise<typeof import("./t0-startlist-editor.ts")> {
    if (!this.#editorPromise) {
      this.#editorPromise = import("./t0-startlist-editor.ts");
    }
    return this.#editorPromise;
  }

  async #openEditorModal(tab: "add" | "import") {
    await this.#ensureEditorLoaded();
    this.#editorModalTab = tab;
    await this.updateComplete;
    if (this.#editorDialog && !this.#editorDialog.open) {
      this.#editorDialog.showModal();
    }
  }

  #closeEditorModal() {
    if (this.#editorDialog?.open) {
      this.#editorDialog.close();
    }
    this.#editorModalTab = null;
  }

  #handleEditorBackdropClick = (e: MouseEvent) => {
    if (e.target === this.#editorDialog) {
      this.#closeEditorModal();
    }
  };

  get #genderFilter(): "" | "f" | "m" {
    return this.race?.filters?.gender ?? "";
  }
  set #genderFilter(gender: "" | "f" | "m") {
    this.race?.updateFilters?.({ gender });
  }

  get #selectedGroup(): string {
    return this.race?.filters?.group ?? "";
  }
  set #selectedGroup(group: string) {
    this.race?.updateFilters?.({ group });
  }

  get #selectedCat(): string {
    return this.race?.filters?.cat ?? "";
  }
  set #selectedCat(cat: string) {
    this.race?.updateFilters?.({ cat });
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

  override createRenderRoot() {
    return this;
  }

  #toggleGender(g: "f" | "m") {
    this.#genderFilter = this.#genderFilter === g ? "" : g;
    const allAthletes = this.race?.athletes ?? [];
    if (this.#selectedGroup) {
      const stillValid = allAthletes.some(
        (a) =>
          (a.group ?? "") === this.#selectedGroup &&
          (!this.#genderFilter || a.gender === this.#genderFilter),
      );
      if (!stillValid) this.#selectedGroup = "";
    }
    if (this.#selectedCat) {
      const stillValid = allAthletes.some(
        (a) =>
          a.cat === this.#selectedCat &&
          (!this.#genderFilter || a.gender === this.#genderFilter) &&
          (!this.#selectedGroup || (a.group ?? "") === this.#selectedGroup),
      );
      if (!stillValid) this.#selectedCat = "";
    }
  }

  @state()
  accessor #sprintHeats = false;

  override render() {
    const { race } = this;
    const lang = this.context?.lang ?? "nb";
    const sprintSwitch = this.race?.competition === "sprint"
      ? sprintViewSwitch(this.#sprintHeats, lang, value => { this.#sprintHeats = value; }) : null;
    if (this.race?.competition === "sprint" && this.#sprintHeats) return html`${sprintSwitch}<t0-sprint></t0-sprint>`;

    const allAthletes = race?.athletes ?? [];
    const canEdit = canEditRace(this.context?.auth?.user, race);
    const guessCount = allAthletes.filter(a => a.tagGuesses?.length).length;

    const genderAthletes = this.#genderFilter
      ? allAthletes.filter((a) => a.gender === this.#genderFilter)
      : allAthletes;
    const distanceAthletes = this.#selectedGroup
      ? genderAthletes.filter((a) => (a.group ?? "") === this.#selectedGroup)
      : genderAthletes;

    const visibleGroups = new Map(
      [...byGroup(genderAthletes)].map(([g, list]) => [
        g,
        new Set(list.map(({ cat }) => cat)),
      ]),
    );
    const visibleCatGroups = new Map(
      [...byGroup(distanceAthletes)].map(([g, list]) => [
        g,
        new Set(list.map(({ cat }) => cat)),
      ]),
    );
    const allGroupKeys = [...visibleGroups.keys()].sort(compareDistance);
    const allCats = [...new Set(
      [...visibleCatGroups.values()].flatMap((cs) => [...cs]),
    )].sort(compareClassByAge);

    const q = this.#query.trim().toLowerCase();
    const geoOk = geoPredicate(this.#geo, race?.geoIndex);
    const matchesQuery = (a: Starter) => {
      if (canEdit && this.#guessOnly && !a.tagGuesses?.length) return false;
      if (!geoOk(a)) return false;
      if (!q) return true;
      const hay = `${a.bib ?? ""} ${a.gn ?? ""} ${a.fn ?? ""} ${a.club ?? ""} ${
        a.team ?? ""
      } ${a.cat ?? ""} ${a.group ?? ""} ${a.status ?? ""} ${
        starterTags(a).join(" ")
      }`.toLowerCase();
      return hay.includes(q);
    };

    const matchesVisible = (a: Starter) => matchesQuery(a) &&
      (!this.#noTagOnly || starterTags(a).length === 0) &&
      (!canEdit || !this.#warningsOnly || detectAthleteWarnings(a).length > 0);

    const baseAthletes = this.#selectedCat
      ? distanceAthletes.filter((a) => a.cat === this.#selectedCat)
      : distanceAthletes;

    const sections: {
      heading: string;
      subheading: string;
      athletes: Starter[];
    }[] = (this.#groupBy === "club"
      ? byClub(baseAthletes, lang)
        .map(([club, athletes]) => ({
          heading: club,
          subheading: "",
          athletes: orderStartlist(athletes.filter(matchesVisible)),
        }))
      : [...byCat(baseAthletes)].map(([_cat, athletes]) => ({
        heading: athletes.at(0)?.cat ?? "",
        subheading: athletes.at(0)?.group ?? "",
        athletes: orderStartlist(athletes.filter(matchesVisible)),
      }))).filter((s) => s.athletes.length > 0);

    const counts = raceCounts(race, lang, sections.flatMap(s => s.athletes));
    const timingByAthlete = race?.machine?.getResults();
    if (canEdit) {
      void this.#ensureEditorLoaded();
    }

    const activeFilters = geoFilterLabels(this.#geo, lang);
    if (this.#genderFilter === "f") {
      activeFilters.push(t("common.women", lang));
    } else if (this.#genderFilter === "m") {
      activeFilters.push(t("common.men", lang));
    }
    if (this.#selectedGroup) activeFilters.push(this.#selectedGroup);
    if (this.#selectedCat) activeFilters.push(this.#selectedCat);
    const nb = lang === "nb";
    if (canEdit && this.#guessOnly) activeFilters.push(t("tagGuess.suggestions", lang, { count: guessCount }));
    if (this.#noTagOnly) activeFilters.push(t("common.withoutTag", lang));
    if (canEdit && this.#warningsOnly) activeFilters.push(t("athleteWarn.filterLabel", lang));
    const withoutTagCount =
      baseAthletes.filter((a) => matchesQuery(a) && starterTags(a).length === 0).length;
    const warningCount = canEdit
      ? countAthletesWithWarnings(baseAthletes.filter(matchesQuery))
      : 0;

    return html`
      ${sprintSwitch}
      ${allAthletes.length === 0 && canEdit
        ? html`
          <section class="t0-surface-card t0-startlist-empty-card">
            <p class="text-sm text-muted-foreground" style="margin: 0;">
              ${nb
                ? "Ingen deltakere i startlisten ennå."
                : "No starters in the start list yet."}
            </p>
            <div class="t0-page-actions">
              <button
                type="button"
                class="t0-btn-primary"
                @click="${() => void this.#openEditorModal("add")}"
              >
                ${t0Icon("plus", { style: "font-size: 0.95rem;" })}
                <span>${nb ? "Legg til deltaker" : "Add athlete"}</span>
              </button>
              <button
                type="button"
                class="t0-btn-secondary"
                @click="${() => void this.#openEditorModal("import")}"
              >
                <span>${nb ? "Importer CSV / JSON" : "Import CSV / JSON"}</span>
              </button>
            </div>
          </section>
        `
        : html`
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
                  <!-- Group-by facet (Klasse / Klubb) -->
                  <span class="t0-facet-group" role="group" aria-label="${t(
                    "common.groupBy",
                    lang,
                  )}">
                    <span class="t0-facet-icon" title="${t(
                      "common.groupBy",
                      lang,
                    )}">
                      ${t0Icon("list")}
                    </span>
                    <button
                      type="button"
                      class="t0-chip"
                      aria-pressed="${this.#groupBy === "cat"}"
                      @click="${() => {
                        this.#groupBy = "cat";
                      }}"
                    >
                      <span>${t("common.class", lang)}</span>
                      ${chipCheck(this.#groupBy === "cat")}
                    </button>
                    <button
                      type="button"
                      class="t0-chip"
                      aria-pressed="${this.#groupBy === "club"}"
                      @click="${() => {
                        this.#groupBy = "club";
                      }}"
                    >
                      <span>${t("common.club", lang)}</span>
                      ${chipCheck(this.#groupBy === "club")}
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

                  <!-- Distance facet -->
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
                          const pressed = this.#selectedGroup === g;
                          return html`
                            <button
                              type="button"
                              class="t0-chip"
                              aria-pressed="${pressed}"
                              @click="${() => {
                                this.#selectedGroup = pressed ? "" : g;
                                if (
                                  this.#selectedGroup &&
                                  this.#selectedCat &&
                                  !genderAthletes.some(
                                    (a) =>
                                      (a.group ?? "") === this.#selectedGroup &&
                                      a.cat === this.#selectedCat,
                                  )
                                ) {
                                  this.#selectedCat = "";
                                }
                              }}"
                            >
                              <span>${g}</span>
                              ${chipCheck(pressed)}
                            </button>
                          `;
                        })}
                      </span>
                    `
                    : null}

                  ${canEdit && (guessCount > 0 || this.#guessOnly) ? html`
                    <span class="t0-facet-group">
                      <button type="button" class="t0-chip t0-tag-guess-filter" aria-pressed="${this.#guessOnly}"
                        title="${t("tagGuess.reviewHint", lang)}" @click="${() => { this.#guessOnly = !this.#guessOnly; }}">
                        ${t0Icon("tag")} ${t("tagGuess.suggestions", lang, { count: guessCount })}
                        ${chipCheck(this.#guessOnly)}
                      </button>
                    </span>` : null}

                  <!-- Without-tag pill -->
                  ${withoutTagCount > 0 || this.#noTagOnly
                    ? html`
                      <span class="t0-facet-group" role="group">
                        <button
                          type="button"
                          class="t0-chip"
                          aria-pressed="${this.#noTagOnly}"
                          title="${t("common.athletesWithoutTag", lang)}"
                          @click="${() => {
                            this.#noTagOnly = !this.#noTagOnly;
                          }}"
                        >
                          ${t0Icon("tag-off")}
                          <span>${t("common.withoutTag", lang)}</span>
                          <span class="t0-facet-count mono">${withoutTagCount}</span>
                          ${chipCheck(this.#noTagOnly)}
                        </button>
                      </span>
                    `
                    : null}

                  ${canEdit && (warningCount > 0 || this.#warningsOnly)
                    ? html`
                      <span class="t0-facet-group" role="group" aria-label="${t(
                        "athleteWarn.filterLabel",
                        lang,
                      )}">
                        <button
                          type="button"
                          class="t0-chip"
                          aria-pressed="${this.#warningsOnly}"
                          @click="${() => {
                            this.#warningsOnly = !this.#warningsOnly;
                          }}"
                        >
                          <span style="color: var(--color-warn); display: inline-grid; place-items: center;">
                            ${t0Icon("alert-triangle")}
                          </span>
                          <span>${t("athleteWarn.filterLabel", lang)}</span>
                          <span class="t0-facet-count mono">${warningCount}</span>
                          ${chipCheck(this.#warningsOnly)}
                        </button>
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
                          @change="${(e: Event) => {
                            this.#selectedCat =
                              (e.target as HTMLSelectElement).value;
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
                    `
                    : null}
                  ${raceGeoSelect({
                    athletes: allAthletes,
                    geo: this.#geo,
                    index: race?.geoIndex,
                    lang,
                    onChange: (geo) => { this.#geo = geo; },
                  })}
                </div>

                <div class="t0-startlist-toolbar-right">
                  ${canEdit
                    ? html`
                      <button
                        type="button"
                        class="t0-chip"
                        aria-label="${nb
                          ? "Legg til eller importer deltakere"
                          : "Add or import starters"}"
                        title="${nb
                          ? "Legg til eller importer deltakere"
                          : "Add or import starters"}"
                        @click="${() => void this.#openEditorModal("add")}"
                      >
                        ${t0Icon("plus", { style: "font-size: 0.9rem;" })}
                        <span>${nb ? "Legg til" : "Add"}</span>
                      </button>
                    `
                    : null}
                  <button
                    type="button"
                    class="t0-view-toggle"
                    aria-pressed="${this.#viewMode === "compact"}"
                    aria-label="${this.#viewMode === "compact"
                      ? "Cards"
                      : "Compact"}"
                    title="${this.#viewMode === "compact"
                      ? "Cards"
                      : "Compact"}"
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
              ${this.#groupBy === "cat" && this.#genderFilter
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
                      const pressed = this.#selectedCat === c;
                      return html`
                        <button
                          type="button"
                          class="t0-chip"
                          aria-pressed="${pressed}"
                          @click="${() => {
                            this.#selectedCat = pressed ? "" : c;
                          }}"
                        >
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

          ${sections.map(({ heading, subheading, athletes }) =>
            html`
              <div class="relative t0-section-group" style="margin-bottom: 1rem;">
                <div
                  class="sticky top-0 t0-section-header"
                  style="display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: baseline; gap: 0.5rem;"
                >
                  <t0-header
                    heading="${heading}"
                    subheading="${subheading}"
                  ></t0-header>
                  <span class="t0-section-count text-xs text-muted-foreground mono">
                    ${t0Icon(this.#groupBy === "club" ? "flag" : "category", { style: "font-size: 0.85rem;" })}
                    <span>${athletes.length}</span>
                    ${sectionTagCount(athletes, lang)}
                  </span>
                </div>
                ${this.#viewMode === "compact"
                  ? html`
                    <div class="t0-table-wrap">
                      <table class="t0-table t0-compact-table">
                        <colgroup>
                          <col class="t0-compact-col-bib" />
                          <col class="t0-compact-col-name" />
                          <col class="t0-compact-col-club" />
                          <col class="t0-compact-col-start" />
                        </colgroup>
                        <tbody>
                          ${athletes.map((m, i) =>
                            startlistCompactRow(
                              m,
                              i,
                              lang,
                              this.#groupBy,
                              this.race?.active?.timeZone ?? "Europe/Oslo",
                              this.race?.id,
                              timingByAthlete?.get(m.id),
                              canEdit,
                            )
                          )}
                        </tbody>
                      </table>
                    </div>
                  `
                  : html`
                    <div class="t0-athlete-list text-sm sm:text-base">
                      ${athletes.map((m, i) =>
                        startlistRow(
                          m,
                          i,
                          lang,
                          this.#groupBy,
                          this.race?.active?.timeZone ?? "Europe/Oslo",
                          this.race?.id,
                          timingByAthlete?.get(m.id),
                          canEdit,
                        )
                      )}
                    </div>
                  `}
              </div>
            `
          )}
        `}

      ${canEdit
        ? html`
          <dialog
            class="t0-dialog t0-startlist-dialog"
            @click="${this.#handleEditorBackdropClick}"
            @close="${() => {
              this.#editorModalTab = null;
            }}"
          >
            ${this.#editorModalTab
              ? html`
                <div class="t0-dialog-inner">
                  <header
                    style="display: grid; grid-template-columns: 1fr auto; align-items: center; gap: 1rem;"
                  >
                    <h2
                      class="text-lg font-semibold"
                      style="margin: 0; letter-spacing: -0.02em;"
                    >
                      ${nb ? "Startliste" : "Start list"}
                    </h2>
                    <button
                      type="button"
                      class="t0-clear-btn"
                      aria-label="${t("common.close", lang)}"
                      @click="${() => this.#closeEditorModal()}"
                    >
                      ×
                    </button>
                  </header>
                  <t0-startlist-editor
                    .race="${race}"
                    .lang="${lang}"
                    .initialTab="${this.#editorModalTab}"
                  ></t0-startlist-editor>
                </div>
              `
              : null}
          </dialog>
        `
        : null}
    `;
  }
}

const openAthlete = (e: Event, athlete: Starter) => {
  e.preventDefault();
  e.currentTarget?.dispatchEvent(
    new CustomEvent("t0-open-athlete", {
      bubbles: true,
      composed: true,
      detail: { athlete },
    }),
  );
};

const handleAthleteLinkClick = (e: MouseEvent, athlete: Starter) => {
  if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) {
    e.stopPropagation();
    return;
  }
  e.stopPropagation();
  openAthlete(e, athlete);
};

const formatStartClock = (
  startplanned?: string,
  start?: bigint | string,
  timeZone = "Europe/Oslo",
): string => {
  if (startplanned?.trim()) return startplanned.trim();
  if (start === undefined || start === null) return "";
  const raw = String(start).trim();
  if (/^\d{15,}$/.test(raw)) {
    try {
      return new Temporal.ZonedDateTime(BigInt(raw), timeZone)
        .toPlainTime()
        .toString()
        .slice(0, 8);
    } catch {
      return "";
    }
  }
  if (raw.includes("T")) return raw.substring(11, 19);
  return raw;
};

const formatGateDiff = (
  startplanned?: string,
  start?: bigint | string,
  timeZone = "Europe/Oslo",
): { diff: string; gateClock: string } | null => {
  if (!startplanned?.trim() || start === undefined || start === null) {
    return null;
  }
  const raw = String(start).trim();
  if (!/^\d{15,}$/.test(raw)) return null;
  try {
    const actualPt = new Temporal.ZonedDateTime(BigInt(raw), timeZone)
      .toPlainTime();
    const plannedPt = Temporal.PlainTime.from(startplanned.trim());
    let diffMs = Math.round(
      plannedPt.until(actualPt, { largestUnit: "milliseconds" }).total({
        unit: "milliseconds",
      }),
    );
    if (diffMs > 43_200_000) diffMs -= 86_400_000;
    if (diffMs < -43_200_000) diffMs += 86_400_000;
    const sign = diffMs >= 0 ? "+" : "-";
    const absSec = (Math.abs(diffMs) / 1000).toFixed(3);
    return {
      diff: `${sign}${absSec}s`,
      gateClock: actualPt.toString({ fractionalSecondDigits: 3 }),
    };
  } catch {
    return null;
  }
};

const startlistRow = (
  starter: Starter,
  _i: number,
  lang: string,
  groupBy: StartlistGroupBy,
  timeZone = "Europe/Oslo",
  raceId?: string,
  timing?: ClientAthleteTimeEntry,
  showWarnings = false,
) => {
  const { bib, gn, fn, club, team, country, cat, group, startplanned, start } =
    starter;
  const hh_mm_ss = formatStartClock(startplanned, start, timeZone);
  const gate = formatGateDiff(startplanned, start, timeZone);
  const guessed = hasTagGuess(starter);
  const withoutTag = starterTags(starter).length === 0;
  const warnings = showWarnings ? detectAthleteWarnings(starter) : [];
  const warnTip = warnings.map((w) => formatAthleteWarning(w, lang, t)).join(" ");

  const subtitle = groupBy === "club"
    ? html`
      <span
        class="text-xs sm:text-sm text-muted-foreground t0-startlist-meta"
      >
        ${cat ? html`<span>${cat}</span>` : null}
        ${group ? html`<span>${group}</span>` : null}
        ${tagBadge(starter, lang, timing)}
      </span>
    `
    : html`
      <span
        class="text-xs sm:text-sm text-muted-foreground t0-startlist-meta"
      >
        <span class="t0-startlist-club">
          ${country ? flagIcon(country) : null} ${[club, team].filter((s) =>
            s?.length
          ).join(" / ")} ${(!club && !team && country)
            ? countryName(country, lang)
            : null}
        </span>
        ${tagBadge(starter, lang, timing)}
      </span>
    `;

  const startTip = [gate?.diff, gate && withoutTag ? t("tagGuess.startWithoutTag", lang) : "", guessed ? t("tagGuess.reviewHint", lang) : ""].filter(Boolean).join(" · ");

  const card = html`
    <div
      class="t0-athlete-card t0-startlist-card"
      style="grid-template-columns: max-content minmax(0, 1fr) auto;"
      @click="${(e: Event) => openAthlete(e, starter)}"
    >
      <div class="t0-bib-badge mono t0-startlist-bib"
        title="${t("athlete.bib", lang)}" aria-label="${t("athlete.bib", lang)} ${bib ?? '—'}">${bib ?? "—"}</div>
      <div class="t0-startlist-identity" style="display: contents;">
        <span
          class="text-sm sm:text-base font-medium t0-startlist-name"
        >
          <a href="${raceAthleteHref(
            raceId,
            starter,
          )}" style="text-decoration: none; color: inherit;" @click="${(
            e: MouseEvent,
          ) => handleAthleteLinkClick(e, starter)}">${gn ?? ""} <span class="font-bold">${fn ?? ""}</span></a>
          ${warnings.length > 0
            ? html`<span class="t0-warn-badge-icon" title="${warnTip}" aria-label="${warnTip}">${t0Icon("alert-triangle")}</span>`
            : null}
        </span>
        ${subtitle}
      </div>
      <div class="t0-startlist-clock">
        <div
          class="mono"
          title="${startTip}"
          style="display: inline-grid; grid-auto-flow: column; align-items: center; gap: 0.35rem; justify-self: end; font-variant-numeric: tabular-nums;"
        >
          ${hh_mm_ss
            ? html`${
              t0Icon("clock", {
                style: `font-size: 0.9rem; color: ${
                  (guessed || (gate && withoutTag)) ? "var(--color-warn)" : gate ? "var(--color-live)" : "var(--muted-foreground)"
                }; opacity: ${gate ? "0.9" : "0.65"};`,
              })
            }<span class="text-sm sm:text-base">${hh_mm_ss}</span>`
            : null}
        </div>
      </div>
    </div>
  `;

  return card;
};

const startlistCompactRow = (
  starter: Starter,
  _i: number,
  lang: string,
  groupBy: StartlistGroupBy,
  timeZone = "Europe/Oslo",
  raceId?: string,
  timing?: ClientAthleteTimeEntry,
  showWarnings = false,
) => {
  const { bib, gn, fn, club, team, country, cat, group, startplanned, start } =
    starter;
  const hh_mm_ss = formatStartClock(startplanned, start, timeZone);
  const gate = formatGateDiff(startplanned, start, timeZone);
  const guessed = hasTagGuess(starter);
  const withoutTag = starterTags(starter).length === 0;
  const warnings = showWarnings ? detectAthleteWarnings(starter) : [];
  const warnTip = warnings.map((w) => formatAthleteWarning(w, lang, t)).join(" ");
  const startTip = [gate?.diff, gate && withoutTag ? t("tagGuess.startWithoutTag", lang) : "", guessed ? t("tagGuess.reviewHint", lang) : ""].filter(Boolean).join(" · ");
  const clubText = [club, team].filter((s) => s?.length).join(" / ");
  const metaCell = groupBy === "club"
    ? html`${[cat, group].filter(Boolean).join(" · ")} ${tagBadge(starter, lang, timing)}`
    : html`${
      country
        ? html`
          ${flagIcon(country)}
        `
        : null
    }${clubText || (country ? countryName(country, lang) : "")}${
      tagBadge(starter, lang, timing)
    }`;

  return html`
    <tr
      class="t0-table-row"
      @click="${(e: Event) => openAthlete(e, starter)}"
    >
      <td class="t0-col-nowrap" title="${bib !== undefined
        ? `${t("athlete.bib", lang)} ${bib}`
        : ""}">
        ${bib !== undefined
          ? html`<span class="t0-bib-badge mono">${bib}</span>`
          : ""}
      </td>
      <td class="t0-col-grow font-medium">
        <a href="${raceAthleteHref(
          raceId,
          starter,
        )}" style="text-decoration: none; color: inherit;"
          @click="${(e: MouseEvent) =>
            handleAthleteLinkClick(e, starter)}">${gn ?? ""} <span class="font-bold">${fn ?? ""}</span></a>
        ${warnings.length > 0
          ? html`<span class="t0-warn-badge-icon" title="${warnTip}" aria-label="${warnTip}">${t0Icon("alert-triangle")}</span>`
          : null}
      </td>
      <td class="t0-compact-club text-xs text-muted-foreground">
        ${metaCell}
      </td>
      <td class="mono t0-col-num t0-col-nowrap" title="${startTip}"
        style="font-variant-numeric: tabular-nums;">
        ${hh_mm_ss
          ? html`
            <span
              style="display: inline-grid; grid-auto-flow: column; align-items: center; gap: 0.3rem;">${t0Icon(
                "clock",
                {
                  style: `font-size: 0.82rem; color: ${
                    (guessed || (gate && withoutTag)) ? "var(--color-warn)" : gate ? "var(--color-live)" : "var(--muted-foreground)"
                  }; opacity: ${gate ? "0.9" : "0.65"};`,
                },
              )}<span>${hh_mm_ss}</span></span>
          `
          : ""}
      </td>
    </tr>
  `;
};
