import { consume } from "@lit/context";
import { html, LitElement } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { t } from "../helpers/language.ts";
import { encodeAthleteNameSlug } from "../helpers/links.ts";
import { context, type T0AppContext } from "./context.ts";
import { t0Icon } from "./icon.ts";

@customElement("t0-athlete-profile")
export class T0AthleteProfile extends LitElement {
  @consume({ context, subscribe: true })
  @state()
  accessor context!: T0AppContext;

  @property({ type: String })
  accessor id = "";

  @property({ type: String })
  accessor name = "";

  override createRenderRoot() {
    return this;
  }

  override render() {
    const lang = this.context?.lang ?? this.lang ?? "nb";
    const athleteId = (this.id || this.getAttribute("id") || "").trim();
    const athleteName = (this.name || this.getAttribute("name") || "").trim();
    const heading = athleteName || athleteId || t("debug.colAthlete", lang);

    return html`
      <div class="t0-race-shell">
        <main style="display: grid; align-content: start; gap: 1.25rem; padding-top: 1.25rem;">
          <div
            style="display: grid; grid-template-columns: 1fr auto; align-items: center; gap: 0.75rem;"
          >
            <t0-logo></t0-logo>
            <t0-topbar-actions></t0-topbar-actions>
          </div>

          <section style="display: grid; gap: 0.5rem;">
            <a
              href="/"
              class="text-sm text-muted-foreground"
              style="display: inline-grid; grid-auto-flow: column; align-items: center; justify-self: start; gap: 0.35rem; text-decoration: none;"
            >
              ${t0Icon("arrow-left")}
              <span>${t("notFound.allRaces", lang)}</span>
            </a>

            <div style="display: grid; gap: 0.35rem; padding: 1.25rem; border-radius: var(--radius); border: 1px solid var(--border); background: var(--card);">
              <h1
                class="text-xl sm:text-2xl font-bold"
                style="margin: 0; letter-spacing: -0.02em;${!athleteId && athleteName ? " text-transform: capitalize;" : ""}"
              >
                ${heading}
              </h1>
              <div class="mono text-xs text-muted-foreground">
                ${athleteId
                  ? `ID: ${athleteId}`
                  : `/athlete/name/${encodeAthleteNameSlug(athleteName)}`}
              </div>
              <p class="text-sm text-muted-foreground" style="margin: 0.5rem 0 0;">
                ${t("athlete.details", lang)} — nanotime.app
              </p>
            </div>
          </section>
        </main>
      </div>
    `;
  }
}
