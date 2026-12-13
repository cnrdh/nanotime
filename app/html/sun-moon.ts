import { t } from "../helpers/language.ts";

customElements.define(
  "sun-moon",
  class extends HTMLElement {
    handleEvent() {
      this.dispatchEvent(new CustomEvent("basecoat:theme", { bubbles: true }));
    }
    connectedCallback() {
      this.addEventListener("click", this);
      const lang = document.querySelector("n0-app")?.getAttribute("lang") ?? "nb";
      const label = t("common.toggleTheme", lang);
      this.innerHTML = `<button
          type="button"
          class="t0-icon-btn"
          aria-label="${label}"
          title="${label}"
        >
          <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.5"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path stroke="none" d="M0 0h24v24H0z" fill="none"></path>
            <path d="M12 12m-9 0a9 9 0 1 0 18 0a9 9 0 1 0 -18 0"></path>
            <path d="M12 3l0 18"></path>
            <path d="M12 9l4.65 -4.65"></path>
            <path d="M12 14.3l7.37 -7.37"></path>
            <path d="M12 19.6l8.85 -8.85"></path>
          </svg>
        </button>`;
    }
  },
);
