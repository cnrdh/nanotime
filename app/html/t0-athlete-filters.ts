//     // <t0-athlete-filters
//       .subcats="${this.subcategories}"
//       .subraces="${this.subraces}"
//       .categories="${this.categories}"
//     ></t0-athlete-filters>
//https://justinfagnani.com/2025/06/25/stop-using-custom-event/
import { html, LitElement } from "lit";
import { customElement, property } from "lit/decorators.js";
//import { Base } from "../franken-ui/components/shared/base.ts";

const empty = new Set(["", null, "null", undefined, "undefined"]);
const isEmpty = (v: string, set = empty) => set.has(v);

@customElement("t0-athlete-filters")
export class AthleteFilters extends LitElement {
  @property()
  accessor categories = new Set();

  @property()
  accessor subcats = new Map();

  @property()
  accessor subraces = new Set();

  @property()
  accessor filters = new Map();

  protected createRenderRoot(): HTMLElement | DocumentFragment {
    return this;
  }

  handleEvent(e: Event) {
    e.preventDefault();
    if ("currentTarget" in e) {
      const { filter, value } = e.currentTarget.dataset;

      if (!filter) {
        const { value } = e.detail;
        const detail = [e.target.name, value];

        if (isEmpty(value)) {
          this.dispatchEvent(
            new CustomEvent("t0-filter-off", {
              detail: e.target.name,
              bubbles: true,
            }),
          );
        } else {
          this.filters.set(e.target.name, value);
          this.dispatchEvent(
            new CustomEvent("t0-filter", { detail, bubbles: true }),
          );
        }
      } else {
        this.filters.delete("cat");
        if (!this.filters.has(value) || !this.filters.get(value) !== value) {
          this.filters.set(filter, value);
          const detail = [filter, value];
          console.warn(detail);
          this.dispatchEvent(
            new CustomEvent("t0-filter", { detail, bubbles: true }),
          );
        } else {
          this.filters.delete(filter);
          const detail = filter;
          this.dispatchEvent(
            new CustomEvent("t0-filter-off", { detail, bubbles: true }),
          );
        }
      }
      this.requestUpdate("filters");
    }
  }

  races() {
    if (this.filters.has("cat")) {
    }
    return this.races;
  }

  cats() {
    if (this.filters.has("group")) {
      const subrace = this.filters.get("group");
      return this.subcats.has(subrace)
        ? this.subcats.get(subrace)
        : this.categories;
    }
    this.requestUpdate();
    return this.categories;
  }

  render() {
    return html`
      <div style="padding:4px 0 4px 0">
        <input
          name="search"
          @input="${this}"
          class="uk-input"
          type="text"
          placeholder="Søk utøver (navn, klubb, klasse, startnummer…)"
          autocomplete="off"
        />
      </div>
      <ul class="uk-subnav uk-subnav-secondary">
        <li>
          <uk-icon icon="filter"></uk-icon>
        </li>

        ${["Alle", ...this.subraces ?? []]?.map((subrace, i) =>
          html`
            <li
              @click="${this}"
              data-filter="group"
              data-value="${i > 0 ? subrace : ""}"
              class="${this.filters.get("group") === subrace
                ? "uk-active"
                : null}"
            >
              <a href="#">${subrace}</a>
            </li>
          `
        )}
      </ul>
      <ul class="uk-subnav">
        <li>
          <uk-select
            reactive
            name="group"
            placeholder="Øvelse"
            icon="chevron-down"
            cls-custom="button: uk-input-fake w-full; dropdown: w-full"
            @uk-select:input="${this}"
          >
            <select hidden>
              ${[
                "Alle øvelser",
                ...this.subraces ?? [],
              ]?.map((
                cat,
                i,
              ) =>
                html`
                  <option value="${i > 0 ? cat : ""}">${cat}</option>
                `
              )}
            </select>
          </uk-select>
        </li>

        <li>
          <uk-select
            reactive
            searchable
            name="cat"
            placeholder="Klasse"
            search-placeholder="Søk"
            icon="chevron-down"
            cls-custom="button: uk-input-fake w-full; dropdown: w-full"
            @uk-select:input="${this}"
          >
            <select hidden>
              ${[
                "Alle klasser",
                ...this.cats(),
              ]?.map((
                cat,
                i,
              ) =>
                html`
                  <option value="${i > 0 ? cat : ""}">${cat}</option>
                `
              )}
            </select>
          </uk-select>
        </li>

        <li
          @click="${this}"
          data-filter="gender"
          data-value="M"
          class="${this.filters.get("gender") === "M" ? "uk-active" : null}"
        >
          <a href="#">Menn</a>
        </li>
        <li
          @click="${this}"
          data-filter="gender"
          data-value="F"
          class="${this.filters.get("gender") === "F" ? "uk-active" : null}"
        >
          <a href="#">Kvinner</a>
        </li>
      </ul>
    `;
  }
}
