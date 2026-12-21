import { html, LitElement } from "lit";
import { customElement, state } from "lit/decorators.js";
import { consume } from "@lit/context";
import {
  type AuthOrgSummary,
  type AuthUser,
  context,
  type T0AppContext,
} from "./context.ts";
import { t } from "../helpers/language.ts";
import { flagIcon } from "./badge_svg.ts";
import { t0Icon } from "./icon.ts";

const initialsFor = (name?: string, email?: string): string => {
  const src = (name || email || "?").trim();
  const parts = src.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
  }
  return src.slice(0, 2).toUpperCase();
};

const roleLabel = (role: AuthUser["role"], lang: string): string => {
  switch (role) {
    case "admin":
      return t("account.roleAdmin", lang);
    case "operator":
      return t("account.roleOperator", lang);
    default:
      return t("account.roleViewer", lang);
  }
};

const roleDescription = (role: AuthUser["role"], lang: string): string => {
  switch (role) {
    case "admin":
      return t("account.roleDescAdmin", lang);
    case "operator":
      return t("account.roleDescOperator", lang);
    default:
      return t("account.roleDescViewer", lang);
  }
};

const googleLogoSvg = () =>
  html`<svg width="20" height="20" viewBox="0 0 48 48" aria-hidden="true">
    <path fill="#4285F4" d="M43.6 24.5c0-1.4-.1-2.8-.4-4.1H24v7.8h11a9.4 9.4 0 0 1-4.1 6.2v5.2h6.7c3.9-3.6 6-8.9 6-15.1Z"></path>
    <path fill="#34A853" d="M24 44c5.5 0 10.1-1.8 13.5-4.9l-6.7-5.2c-1.8 1.2-4.1 1.9-6.8 1.9-5.3 0-9.8-3.6-11.4-8.4H5.7v5.4A20.4 20.4 0 0 0 24 44Z"></path>
    <path fill="#FBBC05" d="M12.6 27.4a12.2 12.2 0 0 1 0-7.8v-5.4H5.7a20.3 20.3 0 0 0 0 18.6l6.9-5.4Z"></path>
    <path fill="#EA4335" d="M24 11.2c3 0 5.7 1 7.8 3l5.8-5.8A19.6 19.6 0 0 0 24 3a20.4 20.4 0 0 0-18.3 11.2l6.9 5.4c1.6-4.8 6.1-8.4 11.4-8.4Z"></path>
  </svg>`;

@customElement("t0-account")
export class T0Account extends LitElement {
  @consume({ context, subscribe: true })
  @state()
  accessor context!: T0AppContext;

  @state()
  accessor #adminOrgs: AuthOrgSummary[] | null = null;

  @state()
  accessor #avatarFailedUrl = "";

  #prevTitle = "";
  #adminOrgsFetched = false;

  protected override createRenderRoot() {
    return this;
  }

  override connectedCallback() {
    super.connectedCallback();
    this.#prevTitle = document.title;
    const lang = this.context?.lang ?? "nb";
    document.title = `${t("account.title", lang)} — nanotime`;
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    if (this.#prevTitle) {
      document.title = this.#prevTitle;
    }
  }

  override updated() {
    const user = this.context?.auth?.user;
    if (user?.role === "admin" && !this.#adminOrgsFetched) {
      this.#adminOrgsFetched = true;
      void this.#loadAdminOrgs();
    } else if (!user && this.#adminOrgsFetched) {
      this.#adminOrgsFetched = false;
      this.#adminOrgs = null;
    }
  }

  async #loadAdminOrgs() {
    try {
      const res = await fetch("/api/org/list", { credentials: "same-origin" });
      if (!res.ok) return;
      const data = (await res.json()) as { orgs?: AuthOrgSummary[] };
      this.#adminOrgs = Array.isArray(data.orgs) ? data.orgs : [];
    } catch {
      // Keep fallback to auth.user.orgs
    }
  }

  #onLogout = () => {
    this.dispatchEvent(
      new CustomEvent("t0-auth-logout", { bubbles: true, composed: true }),
    );
  };

  #onGoogleSignIn = (e: MouseEvent) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) {
      return;
    }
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
      `/api/auth/google?popup=1&returnTo=${encodeURIComponent("/account")}`,
      "nanotime-auth",
      `popup=yes,width=${width},height=${height},left=${left},top=${top}`,
    );
    if (popup) {
      e.preventDefault();
      popup.focus();
    }
  };

  #renderOrgRow(org: AuthOrgSummary, selfEmail: string, lang: string) {
    const href = org.id
      ? `/race/new?org=${encodeURIComponent(org.id)}`
      : "/race/new";
    const operators = org.operators ?? [];
    const selfNorm = selfEmail.trim().toLowerCase();
    return html`
      <li class="t0-account-org-item">
        <div class="t0-account-org-top">
          <div class="t0-account-org-info">
            ${org.country ? flagIcon(org.country) : null}
            <span class="t0-account-org-name">${org.name}</span>
            ${org.id
              ? html`<span class="t0-account-org-id mono">${org.id}</span>`
              : null}
          </div>
          <a href="${href}" class="t0-btn-secondary">
            ${t0Icon("plus", { style: "font-size: 0.95rem;" })}
            <span>${t("account.createRace", lang)}</span>
          </a>
        </div>
        <div class="t0-account-org-ops">
          <span class="t0-account-org-ops-label">${t("account.operators", lang)}</span>
          ${operators.length > 0
            ? html`
              <ul class="t0-operator-list">
                ${operators.map((email) => {
                  const isSelf = email.trim().toLowerCase() === selfNorm;
                  return html`
                    <li
                      class="t0-operator-chip mono${isSelf ? " t0-operator-chip-self" : ""}"
                    >
                      ${email}
                    </li>
                  `;
                })}
              </ul>
            `
            : html`
              <span class="t0-account-org-ops-empty">
                ${t("account.noOperatorsAssigned", lang)}
              </span>
            `}
        </div>
      </li>
    `;
  }

  override render() {
    const lang = this.context?.lang ??
      document.querySelector("n0-app")?.getAttribute("lang") ??
      "nb";
    const auth = this.context?.auth;
    const user = auth?.user ?? null;
    const isAdmin = user?.role === "admin";
    const canManageAthletes = isAdmin || user?.role === "operator";
    const claimedCount = user?.claimedAthleteUlids?.length ?? 0;
    const orgs = isAdmin && this.#adminOrgs !== null
      ? this.#adminOrgs
      : (user?.orgs ?? []);
    const canCreateRace = Boolean(user && (user.canCreateRace || isAdmin));

    const scopeText = !user
      ? ""
      : isAdmin
      ? t("account.permScopeAll", lang)
      : orgs.length > 0
      ? t("account.permScopeAssigned", lang, { count: orgs.length })
      : t("account.permScopeNone", lang);

    return html`
      <div class="t0-home-shell">
        <header class="t0-home-topbar">
          <div class="t0-home-brand">
            <t0-logo size="lg"></t0-logo>
          </div>
          <t0-topbar-actions class="t0-topbar-right"></t0-topbar-actions>
        </header>

        <main class="t0-page-main">
          <div class="t0-page-nav">
            <a href="/" class="t0-back-link">
              ${t0Icon("arrow-left", { style: "font-size: 0.95rem;" })}
              <span>${t("notFound.allRaces", lang)}</span>
            </a>
          </div>

          ${!auth?.loaded
            ? html`
              <section class="t0-surface-card">
                <p class="text-sm text-muted-foreground">${t("account.loading", lang)}</p>
              </section>
            `
            : !user
            ? html`
              <section class="t0-surface-card t0-account-signed-out">
                <h1 class="t0-page-title">${t("account.signedOutTitle", lang)}</h1>
                <p class="text-sm text-muted-foreground">${t("account.signedOutBody", lang)}</p>
                <div class="t0-page-actions">
                  <a
                    href="/api/auth/google?returnTo=%2Faccount"
                    class="t0-signin-provider"
                    @click="${this.#onGoogleSignIn}"
                  >
                    ${googleLogoSvg()}
                    <span>${t("auth.signInWithGoogle", lang)}</span>
                  </a>
                </div>
              </section>
            `
            : html`
              <div class="t0-account-layout">
                <section class="t0-surface-card t0-account-profile">
                  <div class="t0-account-avatar" aria-hidden="true">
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
                  </div>
                  <div class="t0-account-identity">
                    <div class="t0-account-name-row">
                      <h1 class="t0-page-title">${user.name}</h1>
                      <span class="t0-role-pill mono">${roleLabel(user.role, lang)}</span>
                    </div>
                    <p class="t0-account-email mono">${user.email}</p>
                    <p class="text-sm text-muted-foreground">
                      ${roleDescription(user.role, lang)}
                    </p>
                  </div>
                  <div class="t0-account-actions">
                    ${canManageAthletes
                      ? html`
                        <a href="/athletes" class="t0-btn-secondary">
                          ${t0Icon("users", { style: "font-size: 0.95rem;" })}
                          <span>${t("auth.globalAthletes", lang)}</span>
                        </a>
                      `
                      : null}
                    ${canCreateRace
                      ? html`
                        <a href="/race/new" class="t0-btn-primary">
                          ${t0Icon("plus", { style: "font-size: 0.95rem;" })}
                          <span>${t("account.createRace", lang)}</span>
                        </a>
                      `
                      : null}
                    <button
                      type="button"
                      class="t0-btn-secondary"
                      @click="${this.#onLogout}"
                    >
                      ${t0Icon("logout", { style: "font-size: 0.95rem;" })}
                      <span>${t("auth.signOut", lang)}</span>
                    </button>
                  </div>
                </section>

                <section class="t0-surface-card t0-account-section">
                  <div class="t0-section-heading-row">
                    <h2 class="t0-section-heading">${t("account.athleteIdentity", lang)}</h2>
                    <a href="/signup" class="t0-btn-secondary">
                      ${t0Icon("tag", { style: "font-size: 0.95rem;" })}
                      <span>${t("auth.claimAthlete", lang)}</span>
                    </a>
                  </div>
                  <p class="text-sm text-muted-foreground">
                    ${claimedCount > 0
                      ? t("account.claimedCount", lang, { count: claimedCount })
                      : t("account.noClaimedYet", lang)}
                  </p>
                </section>

                <section class="t0-surface-card t0-account-section">
                  <h2 class="t0-section-heading">${t("account.permissions", lang)}</h2>
                  <dl class="t0-account-perms">
                    <div class="t0-account-perm-row">
                      <dt>${t("account.role", lang)}</dt>
                      <dd class="mono">${roleLabel(user.role, lang)}</dd>
                    </div>
                    <div class="t0-account-perm-row">
                      <dt>${t("account.permScope", lang)}</dt>
                      <dd>${scopeText}</dd>
                    </div>
                    <div class="t0-account-perm-row">
                      <dt>${t("account.permCreateRace", lang)}</dt>
                      <dd class="${canCreateRace ? "t0-perm-yes" : "t0-perm-no"}">
                        ${canCreateRace ? t("account.allowed", lang) : t("account.restricted", lang)}
                      </dd>
                    </div>
                    <div class="t0-account-perm-row">
                      <dt>${t("account.permLiveOps", lang)}</dt>
                      <dd class="${user.canPoll ? "t0-perm-yes" : "t0-perm-no"}">
                        ${user.canPoll ? t("account.allowed", lang) : t("account.restricted", lang)}
                      </dd>
                    </div>
                  </dl>
                </section>

                <section class="t0-surface-card t0-account-section">
                  <div class="t0-section-heading-row">
                    <h2 class="t0-section-heading">${t("account.organizations", lang)}</h2>
                    ${isAdmin
                      ? html`<span class="t0-role-pill mono">${t("account.permScopeAll", lang)}</span>`
                      : null}
                  </div>
                  ${isAdmin
                    ? html`
                      <p class="text-sm text-muted-foreground">
                        ${t("account.adminOrgsHint", lang)}
                      </p>
                    `
                    : null}
                  ${orgs.length > 0
                    ? html`
                      <ul class="t0-account-org-list">
                        ${orgs.map((org) => this.#renderOrgRow(org, user.email, lang))}
                      </ul>
                    `
                    : isAdmin
                    ? html`
                      <p class="text-sm text-muted-foreground">
                        ${t("account.noRegisteredOrgs", lang)}
                      </p>
                    `
                    : html`
                      <div class="t0-account-empty">
                        <p class="text-sm font-medium">${t("account.noOrgsYet", lang)}</p>
                        <p class="text-sm text-muted-foreground">${t("account.noOrgsContact", lang)}</p>
                      </div>
                    `}
                </section>
              </div>
            `}
        </main>
      </div>
    `;
  }
}
