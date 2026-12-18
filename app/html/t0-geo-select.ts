import { html, LitElement, nothing } from "lit";
import { customElement, property, query, state } from "lit/decorators.js";
import "../css/geo-select.css";
import { t0Icon } from "./icon.ts";
import {
  applyGeoFilter,
  buildGeoOptions,
  buildGeoOrgIndex,
  GEO_DIMENSIONS,
  type GeoDimension,
  type GeoFilter,
  type GeoOption,
  type GeoOrg,
  hasGeoFilter,
  searchGeoOptions,
} from "../helpers/geo_filter.ts";
import type { Starter } from "t0/server/types.ts";

type Scope = "all" | GeoDimension;

const copy = (lang: string) => {
  const isNo = lang === "nb" || lang === "nn" || lang === "no";
  return isNo
    ? {
      trigger: "Sted og klubb",
      search: "Søk land, fylke, kommune, klubb, lag…",
      all: "Alle",
      clear: "Fjern alle",
      none: "Ingen treff",
      remove: "Fjern filter",
      dims: {
        country: "Land",
        county: "Fylke",
        municipality: "Kommune",
        club: "Klubb",
        team: "Lag",
      } as Record<GeoDimension, string>,
    }
    : {
      trigger: "Place & club",
      search: "Search country, county, municipality, club, team…",
      all: "All",
      clear: "Clear all",
      none: "No matches",
      remove: "Remove filter",
      dims: {
        country: "Country",
        county: "County",
        municipality: "Municipality",
        club: "Club",
        team: "Team",
      } as Record<GeoDimension, string>,
    };
};

declare global {
  interface HTMLElementTagNameMap {
    "t0-geo-select": T0GeoSelect;
  }
}

/**
 * Searchable geo / affiliation filter for Live and Results.
 *
 * Usage (not wired into the app yet):
 * ```html
 * <t0-geo-select
 *   .athletes=${athletes}
 *   .orgs=${orgs}            // optional: resolves county / municipality from club
 *   .value=${geoFilter}
 *   .lang=${lang}
 *   @t0-geo-change=${(e) => geoFilter = e.detail}
 * ></t0-geo-select>
 * ```
 * Filter athletes with `applyGeoFilter(athletes, filter, buildGeoOrgIndex(orgs))`.
 */
@customElement("t0-geo-select")
export class T0GeoSelect extends LitElement {
  @property({ attribute: false })
  accessor athletes: readonly Starter[] = [];

  @property({ attribute: false })
  accessor orgs: readonly GeoOrg[] = [];

  @property({ attribute: false })
  accessor value: GeoFilter = {};

  @property()
  accessor lang = "nb";

  @state()
  accessor #open = false;

  @state()
  accessor #query = "";

  @state()
  accessor #scope: Scope = "all";

  @state()
  accessor #active = 0;

  @query("input[type=search]")
  accessor #input!: HTMLInputElement | null;

  #uid = `geo-${Math.random().toString(36).slice(2, 8)}`;

  protected override createRenderRoot() {
    return this;
  }

  override connectedCallback() {
    super.connectedCallback();
    document.addEventListener("pointerdown", this.#onOutside, true);
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    document.removeEventListener("pointerdown", this.#onOutside, true);
  }

  #onOutside = (e: Event) => {
    if (this.#open && !e.composedPath().includes(this)) this.#close();
  };

  #close() {
    this.#open = false;
    this.#query = "";
    this.#active = 0;
  }

  #emit(next: GeoFilter) {
    this.dispatchEvent(
      new CustomEvent<GeoFilter>("t0-geo-change", {
        detail: next,
        bubbles: true,
        composed: true,
      }),
    );
  }

  #select(o: GeoOption) {
    this.#emit({ ...this.value, [o.dimension]: o.value });
    this.#query = "";
    this.#active = 0;
    this.#input?.focus();
  }

  #remove(dim: GeoDimension) {
    const next = { ...this.value };
    delete next[dim];
    this.#emit(next);
  }

  #visible(): GeoOption[] {
    const index = buildGeoOrgIndex(this.orgs);
    const all = buildGeoOptions(this.athletes, this.value, index, this.lang);
    const pool = this.#scope === "all"
      ? GEO_DIMENSIONS.flatMap((d) => all[d])
      : all[this.#scope];
    const filtered = this.#scope === "all"
      ? pool.filter((o) => this.value[o.dimension] !== o.value)
      : pool;
    const found = searchGeoOptions(filtered, this.#query);
    // Without a query, "all" scope would be huge: show only the top few per dimension.
    if (this.#scope === "all" && !this.#query.trim()) {
      return GEO_DIMENSIONS.flatMap((d) =>
        found.filter((o) => o.dimension === d).slice(0, 4)
      );
    }
    return found.slice(0, 60);
  }

  #onKeydown = (e: KeyboardEvent, rows: GeoOption[]) => {
    switch (e.key) {
      case "ArrowDown":
        e.preventDefault();
        this.#active = Math.min(rows.length - 1, this.#active + 1);
        break;
      case "ArrowUp":
        e.preventDefault();
        this.#active = Math.max(0, this.#active - 1);
        break;
      case "Enter":
        e.preventDefault();
        if (rows[this.#active]) this.#select(rows[this.#active]);
        break;
      case "Escape":
        e.preventDefault();
        this.#close();
        break;
      case "Backspace":
        if (!this.#query) {
          const last = [...GEO_DIMENSIONS].reverse().find((d) =>
            this.value[d]
          );
          if (last) this.#remove(last);
        }
        break;
      default:
        break;
    }
  };

  #chipLabel(dim: GeoDimension, value: string): string {
    const index = buildGeoOrgIndex(this.orgs);
    const opt = buildGeoOptions(this.athletes, {}, index, this.lang)[dim]
      .find((o) => o.value === value);
    return opt?.label ?? value;
  }

  override render() {
    const msg = copy(this.lang);
    const rows = this.#open ? this.#visible() : [];
    const activeCount = GEO_DIMENSIONS.filter((d) => this.value[d]).length;
    const listId = `${this.#uid}-list`;
    const byDim = this.#open
      ? buildGeoOptions(
        this.athletes,
        this.value,
        buildGeoOrgIndex(this.orgs),
        this.lang,
      )
      : null;
    const scopes = (["all", ...GEO_DIMENSIONS] as Scope[]).filter((s) =>
      s === "all" || (byDim?.[s].length ?? 0) > 0 || Boolean(this.value[s])
    );
    const matchCount = hasGeoFilter(this.value)
      ? applyGeoFilter(this.athletes, this.value, buildGeoOrgIndex(this.orgs))
        .length
      : this.athletes.length;

    return html`
      <div class="t0-geo">
        <div class="t0-geo-bar">
          <button
            type="button"
            class="t0-geo-trigger"
            aria-haspopup="listbox"
            aria-expanded="${this.#open}"
            aria-controls="${listId}"
            @click="${() => {
              if (this.#open) {
                this.#close();
                return;
              }
              this.#open = true;
              void this.updateComplete.then(() => this.#input?.focus());
            }}"
          >
            ${t0Icon("map-pin")}
            <span>${msg.trigger}</span>
            ${activeCount > 0
              ? html`<span class="t0-geo-badge">${activeCount}</span>`
              : nothing}
            ${t0Icon("chevron-down")}
          </button>

          ${GEO_DIMENSIONS.filter((d) => this.value[d]).map((d) =>
            html`
              <span class="t0-geo-chip">
                <span class="t0-geo-chip-dim">${msg.dims[d]}</span>
                <span class="t0-geo-chip-val">
                  ${this.#chipLabel(d, this.value[d] as string)}
                </span>
                <button
                  type="button"
                  class="t0-geo-chip-x"
                  aria-label="${msg.remove}: ${msg.dims[d]}"
                  @click="${() => this.#remove(d)}"
                >
                  ×
                </button>
              </span>
            `
          )}
          ${activeCount > 0
            ? html`
              <span class="t0-geo-count mono">${matchCount}</span>
              <button
                type="button"
                class="t0-geo-clear"
                @click="${() => this.#emit({})}"
              >
                ${msg.clear}
              </button>
            `
            : nothing}
        </div>

        ${this.#open
          ? html`
            <div class="t0-geo-panel">
              <label class="t0-geo-search">
                ${t0Icon("search")}
                <input
                  type="search"
                  role="combobox"
                  aria-expanded="true"
                  aria-controls="${listId}"
                  aria-activedescendant="${rows[this.#active]
                    ? `${this.#uid}-opt-${this.#active}`
                    : ""}"
                  autocomplete="off"
                  placeholder="${msg.search}"
                  .value="${this.#query}"
                  @input="${(e: InputEvent) => {
                    this.#query = (e.target as HTMLInputElement).value;
                    this.#active = 0;
                  }}"
                  @keydown="${(e: KeyboardEvent) => this.#onKeydown(e, rows)}"
                />
              </label>

              <div class="t0-geo-scopes" role="tablist">
                ${scopes.map((s) =>
                  html`
                    <button
                      type="button"
                      role="tab"
                      class="t0-geo-scope"
                      aria-selected="${this.#scope === s}"
                      @click="${() => {
                        this.#scope = s;
                        this.#active = 0;
                        this.#input?.focus();
                      }}"
                    >
                      ${s === "all" ? msg.all : msg.dims[s]}
                    </button>
                  `
                )}
              </div>

              <ul id="${listId}" class="t0-geo-list" role="listbox">
                ${rows.length === 0
                  ? html`<li class="t0-geo-none">${msg.none}</li>`
                  : rows.map((o, i) =>
                    html`
                      <li
                        id="${this.#uid}-opt-${i}"
                        role="option"
                        class="t0-geo-opt"
                        aria-selected="${this.value[o.dimension] === o.value}"
                        data-active="${i === this.#active}"
                        @pointerenter="${() => (this.#active = i)}"
                        @click="${() => this.#select(o)}"
                      >
                        <span class="t0-geo-opt-label">${o.label}</span>
                        ${this.#scope === "all"
                          ? html`
                            <span class="t0-geo-opt-dim">
                              ${msg.dims[o.dimension]}
                            </span>
                          `
                          : nothing}
                        <span class="t0-geo-opt-count mono">${o.count}</span>
                      </li>
                    `
                  )}
              </ul>
            </div>
          `
          : nothing}
      </div>
    `;
  }
}
