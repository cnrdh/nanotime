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
      <header style="display: inline-grid; grid-auto-flow: column; align-items: baseline; gap: 0.5rem;">
        <span class="t0-title-gradient text-base font-semibold">
          ${this.heading}
        </span>
        ${this.subheading
          ? html`<span class="text-xs text-muted-foreground">${this.subheading}</span>`
          : null}
        ${this.getAttribute("right")
          ? html`<span class="text-xs text-muted-foreground">${this.getAttribute("right")}</span>`
          : null}
      </header>
    `;
  }
}
