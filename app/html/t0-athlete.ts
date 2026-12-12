import { T0LangEvent } from "./events.ts";
// see nerdy dev and https://codepen.io/editor/chriscoyier/pen/01961b02-63cb-7f5b-8b98-dfd02d5420e1/ca8110591c1b7d7c8a41a51c9917b46a
// & CTD app=
customElements.define(
  "t0-athlete",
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
      const lang = document.querySelector("t0-app")?.getAttribute("lang");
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
