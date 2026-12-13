import { html, LitElement, PropertyValues } from "lit";
import { customElement, property } from "lit/decorators.js";

@customElement("t0-header")
export class T0Header extends LitElement {
  @property({ reflect: true })
  accessor heading = "";

  @property({ reflect: true })
  accessor subheading = "";

  override createRenderRoot() {
    return this;
  }

  override render() {
    return html`
      <header class="t0-header-row">
        <span class="t0-title-gradient text-base font-semibold">
          ${this.heading}
        </span>
        ${this.subheading
          ? html`<span class="text-base text-muted-foreground t0-header-sub">${this.subheading}</span>`
          : null}
        ${this.getAttribute("right")
          ? html`<span class="text-xs text-muted-foreground t0-header-sub">${this.getAttribute("right")}</span>`
          : null}
      </header>
    `;
  }
}
