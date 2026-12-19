import { html, nothing, svg, type TemplateResult } from "lit";
import { t } from "../helpers/language.ts";
import { t0Icon } from "./icon.ts";
import "./t0-geo-select.ts";
import type { GeoFilter, GeoOrg, GeoOrgIndex } from "../helpers/geo_filter.ts";
import type { Starter } from "t0/server/types.ts";
import type { T0RaceContext } from "./context.ts";
import { hasFinishResult } from "../helpers/active.ts";

/** Shared geo / affiliation selectors for race lists. */
export const raceGeoSelect = ({
  athletes,
  geo,
  orgs,
  index,
  lang = "nb",
  onChange,
}: {
  athletes: readonly Starter[];
  geo: GeoFilter | undefined;
  orgs?: readonly GeoOrg[];
  index?: GeoOrgIndex;
  lang?: string;
  onChange: (next: GeoFilter) => void;
}) =>
  html`
    <span class="t0-facet-group">
      ${(["place", "club"] as const).map(mode => html`
        <t0-geo-select
          .mode="${mode}"
          .athletes="${athletes}"
          .orgs="${orgs ?? []}"
          .index="${index}"
          .value="${geo ?? {}}"
          .lang="${lang}"
          @t0-geo-change="${(e: CustomEvent<GeoFilter>) => onChange(e.detail)}"
        ></t0-geo-select>
      `)}
    </span>
  `;

/** Compact counts for the current athlete selection, independent of the selected split. */
export const raceCounts = (
  race: T0RaceContext | undefined,
  lang: string,
  athletes: readonly Starter[] = race?.athletes ?? [],
  finishersOverride?: number,
) => {
  const results = race?.machine?.getResults();
  const finishers = race?.machine && !race.machine.hydrated ? null : finishersOverride ?? athletes.filter(a => {
    const result = results?.get(a.id);
    return hasFinishResult(result
      ? { ...a, used: result.used, resultStatus: result.status }
      : a);
  }).length;
  return html`
    <span class="t0-race-counts">
      <span class="t0-facet-icon" title="${t("info.starters", lang)}" aria-label="${t("info.starters", lang)}: ${athletes.length}">
        ${t0Icon("users")}
        <span class="t0-facet-count mono" data-count="starters">${athletes.length}</span>
      </span>
      <span aria-hidden="true" class="text-muted-foreground">/</span>
      <span class="t0-facet-icon" title="${t("common.finishers", lang)}" aria-label="${t("common.finishers", lang)}: ${finishers ?? "—"}">
        ${t0Icon("trophy")}
        <span class="t0-facet-count mono" data-count="finishers">${finishers ?? "—"}</span>
      </span>
    </span>
  `;
};

export const filterBarsIcon = () =>
  svg`
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      aria-hidden="true"
    >
      <line x1="4" y1="7" x2="20" y2="7" />
      <line x1="7" y1="12" x2="17" y2="12" />
      <line x1="10" y1="17" x2="14" y2="17" />
    </svg>
  `;

export const chipCheck = (active: boolean) =>
  active ? html`<span class="t0-chip-check" aria-hidden="true">✓</span>` : null;

const classAgeRank = (cat: string): number => {
  const s = cat.trim().toLowerCase();
  const match = s.match(/\b(\d{1,2})\b/);
  if (match) return Number(match[1]);
  if (/\brekrutt\b|\byngre\b|\bbarn\b/.test(s)) return 0;
  if (/\bsenior\b|\bsen\b/.test(s)) return 21;
  return 999;
};

export const compareClassByAge = (a: string, b: string): number =>
  classAgeRank(a) - classAgeRank(b) ||
  a.localeCompare(b, "nb", { numeric: true });

const distanceMeters = (label: string): number => {
  const m = label.trim().toLowerCase().match(/(\d+(?:[.,]\d+)?)\s*(km|m)?\b/);
  if (!m) return Number.POSITIVE_INFINITY;
  const val = Number(m[1].replace(",", "."));
  return m[2] === "m" ? val : val * 1000;
};

export const compareDistance = (a: string, b: string): number =>
  distanceMeters(a) - distanceMeters(b) ||
  a.localeCompare(b, "nb", { numeric: true });

export const filterIconButton = ({
  activeFilters,
  filtersOpen,
  lang = "nb",
  onToggle,
}: {
  activeFilters: string[];
  filtersOpen: boolean;
  lang?: string;
  onToggle: () => void;
}) => {
  const count = activeFilters.length;
  const label = t("common.filters", lang);
  const activeHeading = t("common.activeFilters", lang);
  const titleText = count > 0
    ? `${activeHeading}: ${activeFilters.join(", ")}`
    : label;

  return html`
    <span class="t0-filter-btn-wrap">
      <button
        type="button"
        class="t0-filter-icon-btn"
        aria-expanded="${filtersOpen}"
        aria-label="${titleText}"
        title="${count > 0 ? nothing : label}"
        @click="${onToggle}"
      >
        ${filterBarsIcon()}
        ${count > 0
          ? html`<span class="t0-filter-badge">${count}</span>`
          : null}
      </button>
      ${count > 0
        ? html`
          <span class="t0-filter-tooltip" role="tooltip">
            <span class="t0-filter-tooltip-title">${activeHeading}</span>
            ${activeFilters.map((f) => html`<span>${f}</span>`)}
          </span>
        `
        : null}
    </span>
  `;
};

export const raceSearchBox = ({
  query,
  placeholder,
  activeFilters,
  filtersOpen,
  counts,
  lang = "nb",
  onInput,
  onClear,
  onToggleFilters,
}: {
  query: string;
  placeholder: string;
  activeFilters: string[];
  filtersOpen: boolean;
  counts?: TemplateResult;
  lang?: string;
  onInput: (val: string) => void;
  onClear: () => void;
  onToggleFilters: () => void;
}) =>
  html`
    <div class="t0-search-box" style="min-height: 44px; padding: 0 0.5rem 0 0.85rem;">
      ${t0Icon("search", { style: "color: var(--muted-foreground); font-size: 1rem;" })}
      <input
        type="search"
        class="t0-search-input"
        style="height: 42px; font-size: 0.9rem;"
        placeholder="${placeholder}"
        aria-label="${placeholder}"
        .value="${query}"
        @input="${(e: Event) =>
          onInput((e.target as HTMLInputElement).value)}"
      />
      ${query
        ? html`
          <button
            type="button"
            class="t0-clear-btn"
            aria-label="${t("common.clear", lang)}"
            @click="${onClear}"
          >
            ×
          </button>
        `
        : html`<span></span>`}
      <span class="t0-search-actions">
        ${counts ?? nothing}
        ${filterIconButton({
          activeFilters,
          filtersOpen,
          lang,
          onToggle: onToggleFilters,
        })}
      </span>
    </div>
  `;
