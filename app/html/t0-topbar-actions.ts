import { html, LitElement } from "lit";
import { customElement, query, state } from "lit/decorators.js";
import { consume } from "@lit/context";
import {
  context,
  raceContext,
  type T0AppContext,
  type T0RaceContext,
} from "./context.ts";
import { T0LangEvent } from "./events.ts";
import { SUPPORTED_LANGUAGES, t } from "../helpers/language.ts";
import { canEditRace } from "../helpers/race_auth.ts";
import { t0Icon } from "./icon.ts";

const initialsFor = (name?: string, email?: string): string => {
  const src = (name || email || "?").trim();
  const parts = src.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
  }
  return src.slice(0, 2).toUpperCase();
};

const googleLogoSvg = () =>
  html`<svg width="20" height="20" viewBox="0 0 48 48" aria-hidden="true">
    <path fill="#4285F4" d="M43.6 24.5c0-1.4-.1-2.8-.4-4.1H24v7.8h11a9.4 9.4 0 0 1-4.1 6.2v5.2h6.7c3.9-3.6 6-8.9 6-15.1Z"></path>
    <path fill="#34A853" d="M24 44c5.5 0 10.1-1.8 13.5-4.9l-6.7-5.2c-1.8 1.2-4.1 1.9-6.8 1.9-5.3 0-9.8-3.6-11.4-8.4H5.7v5.4A20.4 20.4 0 0 0 24 44Z"></path>
    <path fill="#FBBC05" d="M12.6 27.4a12.2 12.2 0 0 1 0-7.8v-5.4H5.7a20.3 20.3 0 0 0 0 18.6l6.9-5.4Z"></path>
    <path fill="#EA4335" d="M24 11.2c3 0 5.7 1 7.8 3l5.8-5.8A19.6 19.6 0 0 0 24 3a20.4 20.4 0 0 0-18.3 11.2l6.9 5.4c1.6-4.8 6.1-8.4 11.4-8.4Z"></path>
  </svg>`;

@customElement("t0-topbar-actions")
export class T0TopbarActions extends LitElement {
  @consume({ context, subscribe: true })
  @state()
  accessor context!: T0AppContext;

  @consume({ context: raceContext, subscribe: true })
  @state()
  accessor race: T0RaceContext | undefined = undefined;

  @state()
  accessor #signInOpen = false;

  @state()
  accessor #avatarFailedUrl = "";

  @query("dialog.t0-signin-dialog")
  accessor #signInDialog!: HTMLDialogElement;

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
    if (this.context?.auth?.user && this.#signInOpen) {
      this.#closeSignIn();
    }
  }

  #onLangChange(e: Event) {
    const code = (e.target as HTMLSelectElement).value;
    if (code) {
      this.dispatchEvent(new T0LangEvent(code));
    }
  }

  #closeUserMenu() {
    const details = this.querySelector<HTMLDetailsElement>("details.t0-user-menu");
    if (details) details.open = false;
  }

  #onLogout() {
    this.#closeUserMenu();
    this.dispatchEvent(
      new CustomEvent("t0-auth-logout", { bubbles: true, composed: true }),
    );
  }

  #openTiming() {
    this.#closeUserMenu();
    const opener = this.querySelector<HTMLElement>("details.t0-user-menu > summary");
    this.dispatchEvent(
      new CustomEvent("t0-open-race-sheet", {
        bubbles: true,
        composed: true,
        detail: { tab: "timing", opener },
      }),
    );
  }

  async #openSignIn() {
    this.#signInOpen = true;
    await this.updateComplete;
    if (this.#signInDialog && !this.#signInDialog.open) {
      this.#signInDialog.showModal();
    }
  }

  #closeSignIn() {
    if (this.#signInDialog?.open) {
      this.#signInDialog.close();
    }
    this.#signInOpen = false;
  }

  #onSignInBackdropClick = (e: MouseEvent) => {
    if (e.target === this.#signInDialog) {
      this.#closeSignIn();
    }
  };

  #onGoogleSignIn = (e: MouseEvent) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) {
      return;
    }
    const returnTo = encodeURIComponent(
      `${globalThis.location?.pathname ?? "/"}${globalThis.location?.search ?? ""}`,
    );
    const width = 500;
    const height = 640;
    const left = Math.max(
      0,
      Math.round((globalThis.screenX ?? 0) + ((globalThis.outerWidth ?? width) - width) / 2),
    );
    const top = Math.max(
      0,
      Math.round((globalThis.screenY ?? 0) + ((globalThis.outerHeight ?? height) - height) / 2),
    );
    const popup = globalThis.open(
      `/api/auth/google?popup=1&returnTo=${returnTo}`,
      "nanotime-auth",
      `popup=yes,width=${width},height=${height},left=${left},top=${top}`,
    );
    if (popup) {
      e.preventDefault();
      popup.focus();
    }
  };

  override render() {
    const lang = this.context?.lang ??
      document.querySelector("n0-app")?.getAttribute("lang") ??
      "nb";
    const activeLabel = SUPPORTED_LANGUAGES.find((l) => l.code === lang)?.label ?? lang;
    const auth = this.context?.auth;
    const user = auth?.user ?? null;
    const canTimeCurrentRace = Boolean(this.race?.id) && canEditRace(user, this.race);
    const canManageAthletes = user?.role === "admin" || user?.role === "operator";
    const unreadNotifications =
      user?.role === "admin"
        ? (auth?.unreadNotificationsCount ?? user.unreadNotificationsCount ?? 0)
        : 0;
    const signInTitle = t("auth.signIn", lang);
    const signInWithGoogle = t("auth.signInWithGoogle", lang);
    const signOutLabel = t("auth.signOut", lang);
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
                  class="t0-icon-btn t0-avatar-btn"
                  aria-label="${user.name}"
                  title="${user.name} (${user.role})"
                >
                  ${user.picture && user.picture !== this.#avatarFailedUrl
                    ? html`<img
                      src="${user.picture}"
                      alt=""
                      decoding="async"
                      referrerpolicy="no-referrer"
                      @error="${() => {
                        this.#avatarFailedUrl = user.picture ?? "";
                      }}"
                    />`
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
                  <hr class="t0-user-menu-sep" />
                  <a
                    href="/account"
                    class="t0-user-menu-btn"
                    @click="${() => this.#closeUserMenu()}"
                  >
                    ${t0Icon("user", { style: "font-size: 0.95rem;" })}
                    <span>${t("auth.account", lang)}</span>
                  </a>
                  <a
                    href="/signup"
                    class="t0-user-menu-btn"
                    @click="${() => this.#closeUserMenu()}"
                  >
                    ${t0Icon("tag", { style: "font-size: 0.95rem;" })}
                    <span>${t("auth.claimAthlete", lang)}</span>
                  </a>
                  ${canManageAthletes
                    ? html`
                      <a
                        href="/athletes"
                        class="t0-user-menu-btn t0-user-menu-btn-badged"
                        @click="${() => this.#closeUserMenu()}"
                      >
                        ${t0Icon("users", { style: "font-size: 0.95rem;" })}
                        <span>${t("auth.globalAthletes", lang)}</span>
                        ${unreadNotifications > 0
                          ? html`<span class="t0-unread-badge mono">${unreadNotifications}</span>`
                          : null}
                      </a>
                    `
                    : null}
                  ${canTimeCurrentRace
                    ? html`
                      <button
                        type="button"
                        class="t0-user-menu-btn"
                        aria-haspopup="dialog"
                        aria-controls="t0-race-sheet"
                        @click="${() => this.#openTiming()}"
                      >
                        ${t0Icon("stopwatch", { style: "font-size: 0.95rem;" })}
                        <span>${t("nav.timing", lang)}</span>
                      </button>
                    `
                    : null}
                  ${user.canCreateRace || user.role === "admin"
                    ? html`
                      <a
                        href="/race/new"
                        class="t0-user-menu-btn"
                        @click="${() => this.#closeUserMenu()}"
                      >
                        ${t0Icon("plus", { style: "font-size: 0.95rem;" })}
                        <span>${t("auth.newRace", lang)}</span>
                      </a>
                    `
                    : null}
                  <hr class="t0-user-menu-sep" />
                  <button
                    type="button"
                    class="t0-user-menu-btn"
                    @click="${() => this.#onLogout()}"
                  >
                    ${t0Icon("logout", { style: "font-size: 0.95rem;" })}
                    <span>${signOutLabel}</span>
                  </button>
                </div>
              </details>
            `
            : html`
              <button
                type="button"
                class="t0-icon-btn"
                aria-label="${signInTitle}"
                title="${signInTitle}"
                aria-haspopup="dialog"
                @click="${() => this.#openSignIn()}"
              >
                ${t0Icon("user", { style: "font-size: 1.125rem;" })}
              </button>
            `}
        </div>
      </div>

      <dialog
        class="t0-dialog t0-signin-dialog"
        aria-labelledby="t0-signin-title"
        @click="${this.#onSignInBackdropClick}"
        @close="${() => {
          this.#signInOpen = false;
        }}"
      >
        ${this.#signInOpen
          ? html`
            <div class="t0-signin-card">
              <header class="t0-signin-header">
                <span class="t0-title-gradient t0-logo-wordmark t0-signin-brand">nanotime</span>
                <button
                  type="button"
                  class="t0-clear-btn"
                  aria-label="${t("common.close", lang)}"
                  @click="${() => this.#closeSignIn()}"
                >
                  ×
                </button>
              </header>

              <h2 id="t0-signin-title" class="t0-signin-title">${signInTitle}</h2>

              <div class="t0-signin-providers">
                <a
                  href="/api/auth/google?returnTo=${returnTo}"
                  class="t0-signin-provider"
                  @click="${this.#onGoogleSignIn}"
                >
                  ${googleLogoSvg()}
                  <span>${signInWithGoogle}</span>
                </a>
                <a
                  href="/signup"
                  class="t0-btn-secondary t0-signin-signup-link"
                  @click="${() => this.#closeSignIn()}"
                >
                  ${t0Icon("tag", { style: "font-size: 0.95rem;" })}
                  <span>${t("auth.signUpAthlete", lang)}</span>
                </a>
              </div>
            </div>
          `
          : null}
      </dialog>
    `;
  }
}
