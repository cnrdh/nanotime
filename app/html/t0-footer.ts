import { T0LangEvent } from "./events.ts";

customElements.define(
  "t0-footer",
  class extends HTMLElement {
    handleEvent({ type, target }: Event) {
      if (
        "change" === type && target && target instanceof HTMLSelectElement
      ) {
        const { name, selectedIndex } = target;
        switch (name) {
          case "lang": {
            const lang = target.options[selectedIndex].value;
            return this.dispatchEvent(new T0LangEvent(lang));
          }
        }
      }
    }

    connectedCallback() {
      const lang = document.querySelector("n0-app")?.getAttribute("lang");
      this.addEventListener("change", this);
      const selectedIf = (l: string) => l === lang ? "selected" : "";
      this.innerHTML = `<footer>
  <select name="lang" class="select w-[180px]">
    <optgroup label="Språk">
      <option value="en" ${selectedIf("en")}>English</option>
      <option value="nb" ${selectedIf("nb")}>Norsk bokmål</option>
    </optgroup>
  </select>
</footer>`;
    }

    disconnectedCallback() {
      this.removeEventListener("change", this);
    }
  },
);
