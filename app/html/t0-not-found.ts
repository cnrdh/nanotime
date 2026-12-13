import { html, LitElement } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { consume } from "@lit/context";
import type { Org, Race } from "t0/server/types.ts";
import { context, type T0AppContext } from "./context.ts";
import { getRaces } from "../helpers/t0api.ts";
import { countryFlag } from "../helpers/country.ts";
import { t } from "../helpers/language.ts";

const parseRaceZdt = (raw: unknown): Temporal.ZonedDateTime | null => {
  if (!raw) return null;
  try {
    return Temporal.ZonedDateTime.from(String(raw));
  } catch {
    return null;
  }
};

const getRaceOrg = (race: Race): Partial<Org> =>
  (race.orgs?.[0] as Partial<Org> | undefined) ??
  ((race as Race & { org?: Partial<Org> }).org) ??
  {};

const getRaceCountry = (race: Race): string => {
  const c = getRaceOrg(race).country?.trim().toUpperCase();
  if (c) return c;
  if (race.active?.timeZone === "Europe/Oslo") return "NO";
  return "";
};

const formatDateShort = (race: Race, lang: string) => {
  const zdt = parseRaceZdt(race.active?.from);
  if (!zdt) return { desktop: "—", mobile: "—" };
  const locale = lang === "nb" ? "nb-NO" : "en-GB";
  const tz = race.active?.timeZone || zdt.timeZoneId || "Europe/Oslo";
  const inTz = zdt.withTimeZone(tz);
  const month = inTz.toLocaleString(locale, { month: "short" }).replace(/\.$/, "");
  const desktop = inTz.toLocaleString(locale, {
    day: "numeric",
    month: "long",
    year: "numeric",
  });
  return {
    desktop,
    mobile: `${inTz.day}. ${month} ${inTz.year}`,
  };
};

@customElement("t0-not-found")
export class T0NotFound extends LitElement {
  @consume({ context, subscribe: true })
  @state()
  accessor context!: T0AppContext;

  @property({ type: String })
  accessor kind: "page" | "race" = "page";

  @property({ type: String })
  accessor path = "";

  @state()
  accessor #recentRaces: Race[] = [];

  #prevTitle = "";

  protected override createRenderRoot() {
    return this;
  }

  override async connectedCallback() {
    super.connectedCallback();
    this.#prevTitle = document.title;
    document.title = "Nanotime";
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    if (this.#prevTitle) {
      document.title = this.#prevTitle;
    }
  }

  override render() {
    const lang = this.context?.lang ??
      document.querySelector("n0-app")?.getAttribute("lang") ??
      "nb";

    const heading = this.kind === "race"
      ? t("notFound.raceTitle", lang)
      : t("notFound.pageTitle", lang);
    const subtitle = this.kind === "race"
      ? t("notFound.raceSubtitle", lang)
      : t("notFound.pageSubtitle", lang);
    const shownPath = this.path || globalThis.location?.pathname || "";
    const canGoBack = typeof globalThis.history !== "undefined" &&
      globalThis.history.length > 1;

    return html`
      <div class="t0-home-shell">
        <header class="t0-home-topbar">
          <div class="t0-home-brand">
            <t0-logo size="lg"></t0-logo>
          </div>
          <t0-topbar-actions class="t0-topbar-right"></t0-topbar-actions>
        </header>

        <main class="t0-not-found-main">
          <section class="t0-not-found-hero" aria-labelledby="t0-not-found-heading">
            <span class="t0-not-found-code mono" aria-hidden="true">
              404
            </span>
            <h1 id="t0-not-found-heading" class="t0-not-found-title">
              ${heading}
            </h1>
            <p class="t0-not-found-subtitle">
              ${subtitle}
            </p>
            ${shownPath
              ? html`<p class="t0-not-found-path mono">${shownPath}</p>`
              : null}

            <div class="t0-not-found-actions">
              <a href="/" class="t0-btn-primary">
                <quiet-icon
                  name="arrow-left"
                  class="t0-not-found-arrow"
                  style="font-size: 0.95rem;"
                ></quiet-icon>
                <span>${t("notFound.allRaces", lang)}</span>
              </a>
              ${canGoBack
                ? html`
                  <button
                    type="button"
                    class="t0-btn-secondary"
                    @click="${() => globalThis.history.back()}"
                  >
                    ${t("notFound.goBack", lang)}
                  </button>
                `
                : null}
            </div>
          </section>
        </main>
      </div>
    `;
  }
}
