import { html, LitElement, nothing } from "lit";
import { customElement, property } from "lit/decorators.js";
import "../css/operator-setup.css";
import { t } from "../helpers/language.ts";
import { t0Icon } from "./icon.ts";
import type { T0RaceContext } from "./context.ts";

type SidebarRaceTab = "results" | "live" | "startlist" | "setup" | "debug";

const sidebarLabel = (lang: string, key: "kicker" | "raceNav" | "workspace"): string => {
  const isNo = lang === "nb" || lang === "nn" || lang === "no";
  switch (key) {
    case "kicker":
      return isNo ? "Operatør" : "Operator";
    case "raceNav":
      return isNo ? "Rennvisning" : "Race views";
    case "workspace":
      return isNo ? "Arbeidsområde" : "Workspace";
  }
};

declare global {
  interface HTMLElementTagNameMap {
    "t0-operator-sidebar": T0OperatorSidebar;
  }
}

@customElement("t0-operator-sidebar")
export class T0OperatorSidebar extends LitElement {
  @property({ attribute: false })
  accessor race: T0RaceContext | null = null;

  @property({ type: String })
  accessor activeTab: string = "results";

  @property({ type: String })
  override accessor lang: string = "nb";

  protected override createRenderRoot() {
    return this;
  }

  #onRaceLinkClick(e: MouseEvent, tab: SidebarRaceTab) {
    if (e.defaultPrevented) return;
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) {
      return;
    }
    e.preventDefault();
    this.dispatchEvent(
      new CustomEvent("t0-race-tab", {
        bubbles: true,
        composed: true,
        detail: { tab },
      }),
    );
  }

  override render() {
    const raceId = this.race?.id;
    if (!raceId) return null;
    const lang = this.lang || "nb";
    const encodedId = encodeURIComponent(raceId);
    const currentPath = globalThis.location?.pathname ?? "";

    const raceLinks: ReadonlyArray<{
      tab: SidebarRaceTab;
      href: string;
      label: string;
      icon: string;
    }> = [
      {
        tab: "results",
        href: `/race/${encodedId}/results`,
        label: t("nav.results", lang),
        icon: "trophy",
      },
      {
        tab: "live",
        href: `/race/${encodedId}/live`,
        label: t("nav.live", lang),
        icon: "building-broadcast-tower",
      },
      {
        tab: "startlist",
        href: `/race/${encodedId}/startlist`,
        label: t("nav.startlist", lang),
        icon: "clock",
      },
      {
        tab: "setup",
        href: `/race/${encodedId}/setup`,
        label: t("nav.setup", lang),
        icon: "category",
      },
      {
        tab: "debug",
        href: `/race/${encodedId}/debug`,
        label: t("nav.debug", lang),
        icon: "bug",
      },
    ];

    const workspaceLinks: ReadonlyArray<{
      href: string;
      label: string;
      icon: string;
      current: boolean;
    }> = [
      {
        href: "/account",
        label: t("auth.account", lang),
        icon: "user",
        current: currentPath === "/account",
      },
      {
        href: "/race/new",
        label: t("auth.newRace", lang),
        icon: "plus",
        current: currentPath === "/race/new",
      },
    ];

    return html`
      <aside class="t0-op-sidebar-card" aria-label="${sidebarLabel(lang, "kicker")}">
        <div class="t0-op-sidebar-head">
          <p class="t0-op-sidebar-kicker">${sidebarLabel(lang, "kicker")}</p>
          ${this.race?.name
            ? html`<p class="t0-op-sidebar-race">${this.race.name}</p>`
            : null}
        </div>

        <nav class="t0-op-sidebar-nav" aria-label="${sidebarLabel(lang, "raceNav")}">
          ${raceLinks.map((item) => {
            const isActive = this.activeTab === item.tab;
            return html`
              <a
                href="${item.href}"
                class="t0-op-sidebar-link"
                aria-current="${isActive ? "page" : nothing}"
                @click="${(e: MouseEvent) => this.#onRaceLinkClick(e, item.tab)}"
              >
                ${t0Icon(item.icon)}
                <span>${item.label}</span>
              </a>
            `;
          })}
        </nav>

        <hr class="t0-op-sidebar-sep" />

        <nav class="t0-op-sidebar-nav" aria-label="${sidebarLabel(lang, "workspace")}">
          ${workspaceLinks.map((item) =>
            html`
              <a
                href="${item.href}"
                class="t0-op-sidebar-link"
                aria-current="${item.current ? "page" : nothing}"
              >
                ${t0Icon(item.icon)}
                <span>${item.label}</span>
              </a>
            `
          )}
        </nav>
      </aside>
    `;
  }
}
