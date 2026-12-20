import { html, LitElement, nothing } from "lit";
import { customElement, property, query, state } from "lit/decorators.js";
import "../css/geo-select.css";
import { t0Icon } from "./icon.ts";
import {
  applyGeoFilter,
  buildGeoOptions,
  buildGeoOrgIndex,
  type GeoDimension,
  type GeoFilter,
  type GeoOption,
  type GeoOrg,
  type GeoOrgIndex,
  hasGeoFilter,
  searchGeoOptions,
} from "../helpers/geo_filter.ts";
import type { Starter } from "t0/server/types.ts";

type Scope = "all" | GeoDimension;

const copy = (lang: string, mode: "place" | "club") => {
  const isNo = lang === "nb" || lang === "nn" || lang === "no";
  return isNo
    ? {
      trigger: mode === "place" ? "Sted" : "Klubb",
      search: mode === "place" ? "Søk land, fylke, kommune…" : "Søk klubb, lag…",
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
      trigger: mode === "place" ? "Place" : "Club",
      search: mode === "place" ? "Search country, county, municipality…" : "Search club, team…",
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
 * Searchable geo / affiliation filter for race lists.
 *
 * Usage:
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
  accessor index: GeoOrgIndex | undefined = undefined;

  @property()
  accessor mode: "place" | "club" = "place";

  get #dimensions(): readonly GeoDimension[] {
    return this.mode === "place" ? ["country", "county", "municipality"] : ["club", "team"];
  }

  get #index(): GeoOrgIndex { return this.index ?? buildGeoOrgIndex(this.orgs); }

  @state() accessor #panelTop = 0;
  @state() accessor #panelLeft = 0;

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
  #lastInnerWidth = 0;

  protected override createRenderRoot() {
    return this;
  }

  override connectedCallback() {
    super.connectedCallback();
    this.#lastInnerWidth = window.innerWidth;
    document.addEventListener("pointerdown", this.#onOutside, true);
    window.addEventListener("scroll", this.#onWindowScroll);
    window.addEventListener("resize", this.#onWindowResize);
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    document.removeEventListener("pointerdown", this.#onOutside, true);
    window.removeEventListener("scroll", this.#onWindowScroll);
    window.removeEventListener("resize", this.#onWindowResize);
  }

  #onWindowScroll = () => { if (this.#open) this.#close(); };

  #onWindowResize = () => {
    const nextWidth = window.innerWidth;
    if (nextWidth === this.#lastInnerWidth) return;
    this.#lastInnerWidth = nextWidth;
    if (this.#open) this.#close();
  };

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
    this.#input?.focus({ preventScroll: true });
  }

  #remove(dim: GeoDimension) {
    const next = { ...this.value };
    delete next[dim];
    this.#emit(next);
  }

  #visible(): GeoOption[] {
    const index = this.#index;
    const all = buildGeoOptions(this.athletes, this.value, index, this.lang);
    const pool = this.#scope === "all"
      ? this.#dimensions.flatMap((d) => all[d])
      : all[this.#scope];
    const filtered = this.#scope === "all"
      ? pool.filter((o) => this.value[o.dimension] !== o.value)
      : pool;
    const found = searchGeoOptions(filtered, this.#query);
    // Without a query, "all" scope would be huge: show only the top few per dimension.
    if (this.#scope === "all" && !this.#query.trim()) {
      return this.#dimensions.flatMap((d) =>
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
          const last = [...this.#dimensions].reverse().find((d) =>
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
    const index = this.#index;
    const opt = buildGeoOptions(this.athletes, {}, index, this.lang)[dim]
      .find((o) => o.value === value);
    return opt?.label ?? value;
  }

  override render() {
    const msg = copy(this.lang, this.mode);
    const rows = this.#open ? this.#visible() : [];
    const activeCount = this.#dimensions.filter((d) => this.value[d]).length;
    const listId = `${this.#uid}-list`;
    const byDim = this.#open
      ? buildGeoOptions(
        this.athletes,
        this.value,
        this.#index,
        this.lang,
      )
      : null;
    const scopes = (["all", ...this.#dimensions] as Scope[]).filter((s) =>
      s === "all" || (byDim?.[s].length ?? 0) > 0 || Boolean(this.value[s])
    );
    const matchCount = hasGeoFilter(this.value)
      ? applyGeoFilter(this.athletes, this.value, this.#index)
        .length
      : this.athletes.length;

    return html`
      <div class="t0-geo">
        <div class="t0-geo-bar">
          <span class="t0-facet-icon" title="${msg.trigger}">${t0Icon(this.mode === "place" ? "map-pin" : "flag")}</span>
          <button
            type="button"
            class="t0-chip t0-geo-trigger"
            aria-haspopup="listbox"
            aria-expanded="${this.#open}"
            aria-controls="${listId}"
            @click="${(e: MouseEvent) => {
              if (this.#open) {
                this.#close();
                return;
              }
              const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
              const width = Math.min(368, window.innerWidth - 32);
              this.#panelTop = rect.bottom + 6;
              this.#panelLeft = Math.max(16, Math.min(rect.left, window.innerWidth - width - 16));
              this.#open = true;
              void this.updateComplete.then(() => this.#input?.focus({ preventScroll: true }));
            }}"
          >
            <span>${msg.trigger}</span>
            ${activeCount > 0
              ? html`<span class="t0-geo-badge">${activeCount}</span>`
              : nothing}
            ${t0Icon("chevron-down")}
          </button>
        </div>

        ${this.#open
          ? html`
            <div class="t0-geo-panel" style="top: ${this.#panelTop}px; left: ${this.#panelLeft}px;">
              <div class="t0-geo-selections">
                ${this.#dimensions.filter((d) => this.value[d]).map((d) =>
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
                      @click="${() => {
                        const next = { ...this.value };
                        for (const dimension of this.#dimensions) delete next[dimension];
                        this.#emit(next);
                      }}"
                    >
                      ${msg.clear}
                    </button>
                  `
                  : nothing}
              </div>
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
                        this.#input?.focus({ preventScroll: true });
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
