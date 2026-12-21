import { html, LitElement } from "lit";
import { t0Icon } from "./icon.ts";
import { customElement, state } from "lit/decorators.js";
import type { Org, Race } from "t0/server/types.ts";
import { consume } from "@lit/context";
import { context, type T0AppContext } from "./context.ts";
import { consumePrefetchedRaceList, getRaces } from "../helpers/t0api.ts";
import { countryFlag, countryName } from "../helpers/country.ts";
import { flagIcon } from "./badge_svg.ts";
import { t } from "../helpers/language.ts";
import {
  formatRaceClassification,
  formatRaceClassificationLabel,
} from "../helpers/race_classification.ts";
import { filterIconButton } from "./filter_bar.ts";

type RaceStatus = "ongoing" | "today" | "upcoming" | "completed";

interface RaceLiveMeta {
  activeStarters?: number;
  finishedStarters?: number;
  lastEventAt?: string | null;
  lastPlannedStartAt?: string | null;
}

const parseRaceZdt = (raw: unknown): Temporal.ZonedDateTime | null => {
  if (!raw) return null;
  try {
    return Temporal.ZonedDateTime.from(String(raw));
  } catch {
    return null;
  }
};

const isRaceOngoingNow = (
  race: Race,
  from: Temporal.ZonedDateTime,
  until: Temporal.ZonedDateTime,
): boolean => {
  const nowMs = Temporal.Now.instant().epochMilliseconds;
  const fromMs = from.toInstant().epochMilliseconds;
  const untilMs = until.toInstant().epochMilliseconds;
  if (nowMs < fromMs || nowMs > untilMs) return false;

  const meta = (race as Race & { liveMeta?: RaceLiveMeta }).liveMeta;
  if (!meta) return true;

  const activeStarters = meta.activeStarters ?? 0;
  const finishedStarters = meta.finishedStarters ?? 0;
  if (activeStarters === 0 || finishedStarters >= activeStarters) {
    return false;
  }

  const THIRTY_MIN_MS = 30 * 60_000;
  const FORTY_FIVE_MIN_MS = 45 * 60_000;

  let withinLastEvent = false;
  if (meta.lastEventAt) {
    try {
      const lastEvMs = Temporal.Instant.from(meta.lastEventAt).epochMilliseconds;
      withinLastEvent = nowMs - lastEvMs <= THIRTY_MIN_MS;
    } catch {
      // ignore
    }
  }

  let withinStartWindow = false;
  if (meta.lastPlannedStartAt) {
    try {
      const lastStartMs = Temporal.Instant.from(meta.lastPlannedStartAt).epochMilliseconds;
      withinStartWindow = nowMs <= lastStartMs + FORTY_FIVE_MIN_MS;
    } catch {
      // ignore
    }
  } else {
    withinStartWindow = nowMs <= fromMs + 2 * 60 * 60_000;
  }

  return withinLastEvent || withinStartWindow;
};

const getRaceStatus = (race: Race): RaceStatus => {
  const from = parseRaceZdt(race.active?.from);
  if (!from) return "completed";
  const tz = race.active?.timeZone || from.timeZoneId || "Europe/Oslo";
  const today = Temporal.Now.plainDateISO(tz);
  const fromDate = from.toPlainDate();
  const until = parseRaceZdt(race.active?.until) ?? from;
  const untilDate = until.toPlainDate();

  if (
    Temporal.PlainDate.compare(today, fromDate) >= 0 &&
    Temporal.PlainDate.compare(today, untilDate) <= 0
  ) {
    return isRaceOngoingNow(race, from, until) ? "ongoing" : "today";
  }
  if (Temporal.PlainDate.compare(today, fromDate) < 0) {
    return "upcoming";
  }
  return "completed";
};

const getRaceOrg = (race: Race): Partial<Org> =>
  (race.orgs?.[0] as Partial<Org> | undefined) ??
  ((race as Race & { org?: Partial<Org> }).org) ??
  {};

const getRaceCountry = (race: Race): string => {
  const c = getRaceOrg(race).country?.trim().toUpperCase();
  if (c) return c;
  if (race.active?.timeZone === "Europe/Oslo") return "NO";
  return "";
};

const getRaceCounty = (race: Race): string =>
  getRaceOrg(race).adm1?.trim() || "";

const getRaceClub = (race: Race): string =>
  getRaceOrg(race).name?.trim() || "";

const formatDateParts = (race: Race, lang: string) => {
  const zdt = parseRaceZdt(race.active?.from);
  if (!zdt) {
    return { shortDate: "—", year: "", desktopDate: "—", longDate: "" };
  }
  const locale = lang === "nb" ? "nb-NO" : lang === "nn" ? "nn-NO" : lang || "en-GB";
  const tz = race.active?.timeZone || zdt.timeZoneId || "Europe/Oslo";
  const inTz = zdt.withTimeZone(tz);
  const month = inTz
    .toLocaleString(locale, { month: "short" })
    .replace(/\.$/, "");
  const desktopDate = inTz.toLocaleString(locale, {
    day: "numeric",
    month: "long",
    year: "numeric",
  });
  const longDate = inTz.toLocaleString(locale, {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
  }) + ` (${tz})`;
  return {
    shortDate: `${inTz.day}. ${month}`,
    year: String(inTz.year),
    desktopDate,
    longDate,
  };
};

// Natural descending order: Today & Upcoming first (desc by date), then Completed (desc by date)
const sortRacesDesc = (races: Race[]): Race[] =>
  [...races].sort((a, b) => {
    const za = parseRaceZdt(a.active?.from);
    const zb = parseRaceZdt(b.active?.from);
    if (za && zb) {
      return Temporal.ZonedDateTime.compare(zb, za);
    }
    return 0;
  });

@customElement("t0-home")
export class T0Home extends LitElement {
  @consume({ context, subscribe: true })
  accessor context!: T0AppContext;

  @state()
  accessor races: Race[] = [];

  @state()
  accessor #loading = true;

  @state()
  accessor #fault: Error | undefined;

  @state()
  accessor #query = "";

  @state()
  accessor #country = "";

  @state()
  accessor #county = "";

  @state()
  accessor #club = "";

  @state()
  accessor #filtersOpen = false;

  #lastAuthEmail: string | null | undefined = undefined;

  override createRenderRoot() {
    return this;
  }

  override async connectedCallback() {
    super.connectedCallback();
    await this.#loadRaces(true);
  }

  override updated() {
    const auth = this.context?.auth;
    if (!auth?.loaded) return;
    const email = auth.user?.email ?? null;
    if (this.#lastAuthEmail === undefined) {
      this.#lastAuthEmail = email;
      return;
    }
    if (email !== this.#lastAuthEmail) {
      this.#lastAuthEmail = email;
      void this.#loadRaces();
    }
  }

  async #loadRaces(usePrefetch = false) {
    this.#loading = true;
    this.#fault = undefined;
    this.requestUpdate();
    try {
      const pending = usePrefetch ? consumePrefetchedRaceList() : undefined;
      this.races = sortRacesDesc(await (pending ?? getRaces()));
    } catch (e: unknown) {
      this.#fault = e instanceof Error ? e : new Error(String(e));
    } finally {
      this.#loading = false;
      this.requestUpdate();
    }
  }

  #matchesFilters(race: Race): boolean {
    if (this.#country && getRaceCountry(race) !== this.#country) return false;
    if (this.#county && getRaceCounty(race) !== this.#county) return false;
    if (this.#club && getRaceClub(race) !== this.#club) return false;

    const q = this.#query.trim().toLowerCase();
    if (!q) return true;
    const haystack = [
      race.name,
      getRaceClub(race),
      getRaceCounty(race),
      getRaceCountry(race),
      race.where?.venue?.name,
      ...(race.groups ?? []).map((g) => g.name),
      String(race.active?.from ?? ""),
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return haystack.includes(q);
  }

  #resetFilters() {
    this.#query = "";
    this.#country = "";
    this.#county = "";
    this.#club = "";
  }

  override render() {
    const lang = this.context?.lang ?? "nb";
    const allRaces = this.races;

    const countries = [...new Set(allRaces.map(getRaceCountry).filter(Boolean))]
      .sort();
    const counties = [...new Set(allRaces.map(getRaceCounty).filter(Boolean))]
      .sort();
    const clubs = [...new Set(allRaces.map(getRaceClub).filter(Boolean))]
      .sort((a, b) => a.localeCompare(b, lang));

    const visible = allRaces.filter((r) => this.#matchesFilters(r));
    const hasFacetFilters = Boolean(
      this.#country || this.#county || this.#club,
    );
    const hasActiveFilters = Boolean(this.#query || hasFacetFilters);

    return html`
      <div class="t0-home-shell">
        <header class="t0-home-topbar">
          <div class="t0-home-brand">
            <h1 class="sr-only">nanotime</h1>
            <t0-logo size="lg"></t0-logo>
          </div>
          <t0-topbar-actions class="t0-topbar-right"></t0-topbar-actions>
        </header>

        <main style="display: grid; align-content: start; gap: 0.85rem;">
          <!-- Prominent Search Box with inline Filter Icon -->
          <div class="t0-search-box">
            ${t0Icon("search", { style: "color: var(--muted-foreground); font-size: 1.15rem;" })}
            <input
              type="search"
              class="t0-search-input"
              aria-label="${t("home.searchPlaceholder", lang)}"
              placeholder="${t("home.searchPlaceholder", lang)}"
              .value="${this.#query}"
              @input="${(e: Event) => {
                this.#query = (e.target as HTMLInputElement).value;
              }}"
            />
            ${this.#query
              ? html`
                <button
                  type="button"
                  class="t0-clear-btn"
                  aria-label="${t("common.clearSearch", lang)}"
                  @click="${() => {
                    this.#query = "";
                  }}"
                >
                  ×
                </button>
              `
              : html`<span></span>`}

            ${filterIconButton({
              activeFilters: [
                ...(this.#country
                  ? [countryName(this.#country, lang) || this.#country]
                  : []),
                ...(this.#county ? [this.#county] : []),
                ...(this.#club ? [this.#club] : []),
              ],
              filtersOpen: this.#filtersOpen,
              lang,
              onToggle: () => {
                this.#filtersOpen = !this.#filtersOpen;
              },
            })}
          </div>

          <!-- Collapsible Compact Facet Filters -->
          ${this.#filtersOpen
            ? html`
              <div class="t0-filters-grid">
                <select
                  class="t0-filter-select"
                  aria-label="${t("common.allCountries", lang)}"
                  .value="${this.#country}"
                  @change="${(e: Event) => {
                    this.#country = (e.target as HTMLSelectElement).value;
                  }}"
                >
                  <option value="">${t("common.allCountries", lang)}</option>
                  ${countries.map((c) =>
                    html`
                      <option value="${c}">
                        ${countryFlag(c)} ${countryName(c, lang) || c}
                      </option>
                    `
                  )}
                </select>

                <select
                  class="t0-filter-select"
                  aria-label="${t("common.allCounties", lang)}"
                  .value="${this.#county}"
                  ?disabled="${counties.length === 0}"
                  @change="${(e: Event) => {
                    this.#county = (e.target as HTMLSelectElement).value;
                  }}"
                >
                  <option value="">${t("common.allCounties", lang)}</option>
                  ${counties.map((c) =>
                    html`
                      <option value="${c}">${c}</option>
                    `
                  )}
                </select>

                <select
                  class="t0-filter-select"
                  aria-label="${t("common.allClubs", lang)}"
                  .value="${this.#club}"
                  @change="${(e: Event) => {
                    this.#club = (e.target as HTMLSelectElement).value;
                  }}"
                >
                  <option value="">${t("common.allClubs", lang)}</option>
                  ${clubs.map((c) =>
                    html`
                      <option value="${c}">${c}</option>
                    `
                  )}
                </select>

                ${hasActiveFilters
                  ? html`
                    <button
                      type="button"
                      class="t0-filter-select"
                      style="text-align: center;"
                      @click="${() => this.#resetFilters()}"
                    >
                      ${t("common.reset", lang)}
                    </button>
                  `
                  : null}
              </div>
            `
            : null}

          <!-- Clean Flat Race List (no boxes-in-boxes) -->
          ${this.#fault
            ? html`
              <div style="padding-block: 1.5rem; display: grid; justify-items: start; gap: 0.5rem;">
                <strong class="text-sm" style="color: var(--destructive);">
                  ${t("home.unableToLoadRaces", lang)}
                </strong>
                <p class="text-sm" style="color: var(--muted-foreground); margin: 0;">
                  ${/failed to fetch|load failed|networkerror/i.test(
                      this.#fault.message,
                    )
                    ? t("home.networkError", lang)
                    : this.#fault.message}
                </p>
                <button
                  type="button"
                  class="t0-btn-secondary"
                  @click="${() => this.#loadRaces()}"
                >
                  ${t("common.retry", lang)}
                </button>
              </div>
            `
            : this.#loading
            ? html`
              <p class="text-sm" style="color: var(--muted-foreground); padding-block: 1.5rem;">
                ${t("home.loadingRaces", lang)}
              </p>
            `
            : visible.length === 0
            ? html`
              <div style="padding-block: 2rem; display: grid; place-items: center; gap: 0.75rem;">
                <p class="text-sm" style="color: var(--muted-foreground); margin: 0;">
                  ${hasActiveFilters
                    ? t("home.noRacesMatch", lang)
                    : t("home.noRaces", lang)}
                </p>
                ${hasActiveFilters
                  ? html`
                    <button
                      type="button"
                      class="t0-filter-select"
                      style="width: auto; padding-inline: 1rem;"
                      @click="${() => this.#resetFilters()}"
                    >
                      ${t("common.reset", lang)}
                    </button>
                  `
                  : html`
                    <button
                      type="button"
                      class="t0-btn-secondary"
                      @click="${() => this.#loadRaces()}"
                    >
                      ${t("common.retry", lang)}
                    </button>
                  `}
              </div>
            `
            : html`
              <div style="display: grid; gap: 1.25rem;">
                ${groupRacesIntoBands(visible, lang).map(({ label, races }) =>
                  html`
                    <section class="relative" style="display: grid; gap: 0.65rem;">
                      <div
                        class="sticky top-0"
                        style="background: var(--background); padding: 0.45rem 0.25rem; z-index: 10;"
                      >
                        <t0-header heading="${label}" subheading=""></t0-header>
                      </div>
                      <div class="t0-race-list">
                        ${races.map((race) => raceRow({ race, lang }))}
                      </div>
                    </section>
                  `
                )}
              </div>
            `}
        </main>
      </div>
    `;
  }
}

const groupRacesIntoBands = (
  races: Race[],
  lang: string,
): { label: string; races: Race[] }[] => {
  const today: Race[] = [];
  const upcoming: Race[] = [];
  const byYear = new Map<string, Race[]>();

  for (const race of races) {
    const status = getRaceStatus(race);
    if (status === "ongoing" || status === "today") {
      today.push(race);
    } else if (status === "upcoming") {
      upcoming.push(race);
    } else {
      const zdt = parseRaceZdt(race.active?.from);
      const year = zdt ? String(zdt.year) : "—";
      const list = byYear.get(year) ?? [];
      list.push(race);
      byYear.set(year, list);
    }
  }

  const bands: { label: string; races: Race[] }[] = [];
  if (today.length > 0) {
    bands.push({ label: t("home.today", lang), races: today });
  }
  if (upcoming.length > 0) {
    bands.push({ label: t("home.upcoming", lang), races: upcoming });
  }
  const yearsDesc = [...byYear.keys()].sort((a, b) => b.localeCompare(a));
  for (const year of yearsDesc) {
    bands.push({ label: year, races: byYear.get(year)! });
  }
  return bands;
};

const statusLabel = (status: RaceStatus, lang: string) => {
  switch (status) {
    case "ongoing":
      return html`
        <span class="t0-badge t0-badge-live">
          <span class="t0-pulse-dot" aria-hidden="true"></span>
          <span>${t("home.ongoing", lang)}</span>
        </span>
      `;
    case "today":
      return html`
        <span class="t0-badge">
          <span>${t("home.today", lang)}</span>
        </span>
      `;
    case "upcoming":
      return html`
        <span class="t0-badge t0-badge-upcoming">
          ${t("home.upcoming", lang)}
        </span>
      `;
    default:
      return null;
  }
};

const raceRow = ({ race, lang }: { race: Race; lang: string }) => {
  const status = getRaceStatus(race);
  const { shortDate, year, desktopDate, longDate } = formatDateParts(race, lang);
  const venue = race.where?.venue?.name?.trim() || "";
  const country = getRaceCountry(race);
  const classification = formatRaceClassification(race, lang, t);
  const classificationLabel = formatRaceClassificationLabel(race, lang, t);

  const debugSuffix = new URLSearchParams(globalThis.location.search).has("debug")
    ? "?debug"
    : "";

  return html`
    <a
      href="/race/${race.id}${debugSuffix}"
      class="t0-home-row ${status === "ongoing" ? "t0-home-row-live" : ""}"
    >
      <div class="t0-card-body">
        <div class="t0-race-title-group">
          ${race.public === false
            ? html`
              <span
                class="t0-private-indicator"
                role="img"
                aria-label="${t("home.private", lang)}"
                title="${t("home.private", lang)}"
              >
                ${t0Icon("lock")}
              </span>
            `
            : null}
          <h2
            class="text-base sm:text-lg font-semibold"
            style="letter-spacing: -0.015em; line-height: 1.3; margin: 0; min-width: 0;"
          >
            ${race.name}
          </h2>
        </div>

        ${venue || country || classification
          ? html`
            <p class="t0-card-meta text-xs sm:text-sm">
              ${country || venue
                ? html`
                  <span class="t0-card-place">
                    ${country ? html`${flagIcon(country)} ` : null}${venue}
                  </span>
                `
                : null}
              ${classification
                ? html`
                  <span
                    class="t0-card-classification"
                    title="${classificationLabel}"
                  >
                    ${classification}
                  </span>
                `
                : null}
            </p>
          `
          : null}
      </div>

      <div class="t0-date-col" title="${longDate}">
        <span class="t0-date-long text-xs sm:text-sm" style="color: var(--muted-foreground); font-variant-numeric: tabular-nums;">
          ${desktopDate}
        </span>
        <span class="t0-date-short text-xs sm:text-sm" style="color: var(--muted-foreground); font-variant-numeric: tabular-nums;">
          ${shortDate} ${year}
        </span>
        ${statusLabel(status, lang)}
      </div>
    </a>
  `;
};
