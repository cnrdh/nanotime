import { html, LitElement } from "lit";
import { customElement, state } from "lit/decorators.js";
import { consume } from "@lit/context";
import { context, type T0AppContext } from "./context.ts";
import { T0LangEvent } from "./events.ts";
import { SUPPORTED_LANGUAGES, t } from "../helpers/language.ts";
import { t0Icon } from "./icon.ts";

const initialsFor = (name?: string, email?: string): string => {
  const src = (name || email || "?").trim();
  const parts = src.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
  }
  return src.slice(0, 2).toUpperCase();
};

@customElement("t0-topbar-actions")
export class T0TopbarActions extends LitElement {
  @consume({ context, subscribe: true })
  @state()
  accessor context!: T0AppContext;

  override createRenderRoot() {
    return this;
  }

  override updated() {
    const lang = this.context?.lang ??
      document.querySelector("n0-app")?.getAttribute("lang") ??
      "nb";
    const select = this.querySelector<HTMLSelectElement>("select.t0-lang-select");
    if (select && select.value !== lang) {
      select.value = lang;
    }
  }

  #onLangChange(e: Event) {
    const code = (e.target as HTMLSelectElement).value;
    if (code) {
      this.dispatchEvent(new T0LangEvent(code));
    }
  }

  #onLogout() {
    const details = this.querySelector<HTMLDetailsElement>("details.t0-user-menu");
    if (details) details.open = false;
    this.dispatchEvent(
      new CustomEvent("t0-auth-logout", { bubbles: true, composed: true }),
    );
  }

  override render() {
    const lang = this.context?.lang ??
      document.querySelector("n0-app")?.getAttribute("lang") ??
      "nb";
    const activeLabel = SUPPORTED_LANGUAGES.find((l) => l.code === lang)?.label ?? lang;
    const auth = this.context?.auth;
    const user = auth?.user ?? null;
    const returnTo = encodeURIComponent(
      `${globalThis.location?.pathname ?? "/"}${globalThis.location?.search ?? ""}`,
    );

    return html`
      <div class="t0-topbar-actions" role="toolbar" aria-label="${t("common.controls", lang)}">
        <span class="t0-lang-wrap" title="${activeLabel}">
          <span class="t0-lang-fallback-icon" aria-hidden="true">
            ${t0Icon("world", { style: "font-size: 1.125rem;" })}
          </span>
          <select
            class="t0-lang-select"
            name="lang"
            aria-label="${t("common.language", lang)} (${activeLabel})"
            title="${activeLabel}"
            .value="${lang}"
            @change="${this.#onLangChange}"
          >
            <button aria-label="${t("common.language", lang)} (${activeLabel})">
              ${t0Icon("world", { style: "font-size: 1.125rem;" })}
            </button>
            ${SUPPORTED_LANGUAGES.map(({ code, label }) =>
              html`
                <option value="${code}" ?selected="${code === lang}">
                  ${label}
                </option>
              `
            )}
          </select>
        </span>

        <sun-moon></sun-moon>

        <div class="t0-topbar-auth" data-slot="auth">
          ${user
            ? html`
              <details class="t0-user-menu">
                <summary
                  class="t0-avatar-btn"
                  aria-label="${user.name}"
                  title="${user.name} (${user.role})"
                >
                  ${user.picture
                    ? html`<img src="${user.picture}" alt="" referrerpolicy="no-referrer" />`
                    : html`<span>${initialsFor(user.name, user.email)}</span>`}
                </summary>
                <div class="t0-user-popover">
                  <div style="display: grid; gap: 0.1rem; padding: 0.35rem 0.5rem;">
                    <span class="text-xs font-semibold">${user.name}</span>
                    <span class="text-xs text-muted-foreground">${user.email}</span>
                    ${user.role !== "viewer"
                      ? html`<span class="t0-role-pill mono">${user.role}</span>`
                      : null}
                  </div>
                  <button
                    type="button"
                    class="t0-user-menu-btn"
                    @click="${() => this.#onLogout()}"
                  >
                    ${t0Icon("logout", { style: "font-size: 0.95rem;" })}
                    <span>${lang === "nb" ? "Logg ut" : "Sign out"}</span>
                  </button>
                </div>
              </details>
            `
            : html`
              <a
                href="/api/auth/google?returnTo=${returnTo}"
                class="t0-icon-btn"
                aria-label="${lang === "nb" ? "Logg inn med Google" : "Sign in with Google"}"
                title="${lang === "nb" ? "Logg inn med Google" : "Sign in with Google"}"
              >
                ${t0Icon("user", { style: "font-size: 1.125rem;" })}
              </a>
            `}
        </div>
      </div>
    `;
  }
}
