import { html, LitElement } from "lit";
import { customElement, state } from "lit/decorators.js";
import { consume } from "@lit/context";
import {
  type AuthOrgSummary,
  context,
  type T0AppContext,
} from "./context.ts";
import { t } from "../helpers/language.ts";
import { t0Icon } from "./icon.ts";

interface OrgOption {
  value: string;
  id: string;
  name: string;
  country?: string;
}

const NEW_ORG_VALUE = "__new__";

const todayIsoDate = (): string => {
  try {
    return Temporal.Now.plainDateISO("Europe/Oslo").toString();
  } catch {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, "0");
    const d = String(now.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }
};

const googleLogoSvg = () =>
  html`<svg width="20" height="20" viewBox="0 0 48 48" aria-hidden="true">
    <path fill="#4285F4" d="M43.6 24.5c0-1.4-.1-2.8-.4-4.1H24v7.8h11a9.4 9.4 0 0 1-4.1 6.2v5.2h6.7c3.9-3.6 6-8.9 6-15.1Z"></path>
    <path fill="#34A853" d="M24 44c5.5 0 10.1-1.8 13.5-4.9l-6.7-5.2c-1.8 1.2-4.1 1.9-6.8 1.9-5.3 0-9.8-3.6-11.4-8.4H5.7v5.4A20.4 20.4 0 0 0 24 44Z"></path>
    <path fill="#FBBC05" d="M12.6 27.4a12.2 12.2 0 0 1 0-7.8v-5.4H5.7a20.3 20.3 0 0 0 0 18.6l6.9-5.4Z"></path>
    <path fill="#EA4335" d="M24 11.2c3 0 5.7 1 7.8 3l5.8-5.8A19.6 19.6 0 0 0 24 3a20.4 20.4 0 0 0-18.3 11.2l6.9 5.4c1.6-4.8 6.1-8.4 11.4-8.4Z"></path>
  </svg>`;

@customElement("t0-race-new")
export class T0RaceNew extends LitElement {
  @consume({ context, subscribe: true })
  @state()
  accessor context!: T0AppContext;

  @state()
  accessor #name = "";

  @state()
  accessor #date = todayIsoDate();

  @state()
  accessor #selectedOrg = "";

  @state()
  accessor #newOrgName = "";

  @state()
  accessor #catalogOrgs: OrgOption[] = [];

  @state()
  accessor #catalogLoaded = false;

  @state()
  accessor #submitting = false;

  @state()
  accessor #error = "";

  #prevTitle = "";
  #preselectOrgId = "";
  #catalogFetchStarted = false;

  protected override createRenderRoot() {
    return this;
  }

  override connectedCallback() {
    super.connectedCallback();
    this.#prevTitle = document.title;
    const lang = this.context?.lang ?? "nb";
    document.title = `${t("raceNew.title", lang)} — nanotime`;
    try {
      const params = new URLSearchParams(globalThis.location?.search ?? "");
      this.#preselectOrgId = params.get("org")?.trim() ?? "";
    } catch {
      this.#preselectOrgId = "";
    }
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    if (this.#prevTitle) {
      document.title = this.#prevTitle;
    }
  }

  override updated() {
    const user = this.context?.auth?.user;
    if (!user) return;

    if (user.role === "admin" && !this.#catalogFetchStarted) {
      this.#catalogFetchStarted = true;
      void this.#loadCatalogOrgs();
      return;
    }

    if (user.role !== "admin" && !this.#selectedOrg) {
      const userOrgs = user.orgs ?? [];
      if (
        this.#preselectOrgId &&
        userOrgs.some((o) => o.id === this.#preselectOrgId)
      ) {
        this.#selectedOrg = this.#preselectOrgId;
      } else if (userOrgs.length === 1) {
        this.#selectedOrg = userOrgs[0].id;
      }
    }
  }

  async #loadCatalogOrgs() {
    try {
      const res = await fetch("/api/org/list", { credentials: "same-origin" });
      if (!res.ok) {
        this.#catalogLoaded = true;
        return;
      }
      const data = (await res.json()) as {
        orgs?: Array<{ id?: string; name: string; country?: string }>;
      };
      const seen = new Set<string>();
      const opts: OrgOption[] = [];
      for (const raw of data.orgs ?? []) {
        const name = raw.name?.trim();
        if (!name) continue;
        const id = raw.id?.trim() ?? "";
        const value = id || `name:${name}`;
        if (seen.has(value)) continue;
        seen.add(value);
        opts.push({
          value,
          id,
          name,
          ...(raw.country ? { country: raw.country } : {}),
        });
      }
      this.#catalogOrgs = opts;
      if (!this.#selectedOrg) {
        if (
          this.#preselectOrgId &&
          opts.some((o) => o.value === this.#preselectOrgId)
        ) {
          this.#selectedOrg = this.#preselectOrgId;
        } else if (opts.length === 0) {
          this.#selectedOrg = NEW_ORG_VALUE;
        }
      }
    } catch {
      // Keep admin able to enter a new org name even if catalog fetch fails
      if (!this.#selectedOrg) {
        this.#selectedOrg = NEW_ORG_VALUE;
      }
    } finally {
      this.#catalogLoaded = true;
    }
  }

  #getOrgOptions(): OrgOption[] {
    const user = this.context?.auth?.user;
    if (!user) return [];
    if (user.role === "admin") {
      if (this.#catalogOrgs.length > 0) return this.#catalogOrgs;
      return (user.orgs ?? []).map((o: AuthOrgSummary) => ({
        value: o.id,
        id: o.id,
        name: o.name,
        country: o.country,
      }));
    }
    return (user.orgs ?? []).map((o: AuthOrgSummary) => ({
      value: o.id,
      id: o.id,
      name: o.name,
      country: o.country,
    }));
  }

  #onGoogleSignIn = (e: MouseEvent) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) {
      return;
    }
    const returnTo = encodeURIComponent(
      `${globalThis.location?.pathname ?? "/race/new"}${globalThis.location?.search ?? ""}`,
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

  #onSubmit = async (e: SubmitEvent) => {
    e.preventDefault();
    if (this.#submitting) return;
    const lang = this.context?.lang ?? "nb";
    const user = this.context?.auth?.user;
    if (!user) return;

    const name = this.#name.trim();
    const date = this.#date.trim();
    const isAdmin = user.role === "admin";
    const options = this.#getOrgOptions();
    const usingNewOrg = isAdmin &&
      (this.#selectedOrg === NEW_ORG_VALUE ||
        (this.#catalogLoaded && options.length === 0));

    const payload: Record<string, string> = { name, date };

    if (usingNewOrg) {
      const orgName = this.#newOrgName.trim();
      if (!orgName) {
        this.#error = t("raceNew.errorGeneric", lang);
        return;
      }
      payload.orgName = orgName;
    } else {
      const chosen = options.find((o) => o.value === this.#selectedOrg);
      if (!chosen) {
        this.#error = t("raceNew.errorGeneric", lang);
        return;
      }
      if (chosen.id) {
        payload.orgId = chosen.id;
      } else {
        payload.orgName = chosen.name;
        if (chosen.country) payload.country = chosen.country;
      }
    }

    this.#submitting = true;
    this.#error = "";

    try {
      const res = await fetch("/api/race", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        race?: { id?: string };
      };
      if (!res.ok || !data.race?.id) {
        this.#error = data.error || t("raceNew.errorGeneric", lang);
        return;
      }

      this.dispatchEvent(
        new CustomEvent("t0-navigate", {
          bubbles: true,
          composed: true,
          detail: { path: `/race/${data.race.id}/startlist` },
        }),
      );
    } catch {
      this.#error = t("raceNew.errorGeneric", lang);
    } finally {
      this.#submitting = false;
    }
  };

  override render() {
    const lang = this.context?.lang ??
      document.querySelector("n0-app")?.getAttribute("lang") ??
      "nb";
    const auth = this.context?.auth;
    const user = auth?.user ?? null;
    const isAdmin = user?.role === "admin";
    const canCreateRace = Boolean(user && (user.canCreateRace || isAdmin));
    const options = this.#getOrgOptions();
    const showNewOrgInput = isAdmin &&
      (this.#selectedOrg === NEW_ORG_VALUE ||
        (this.#catalogLoaded && options.length === 0));
    const returnTo = encodeURIComponent(
      `${globalThis.location?.pathname ?? "/race/new"}${globalThis.location?.search ?? ""}`,
    );

    return html`
      <div class="t0-home-shell">
        <header class="t0-home-topbar">
          <div class="t0-home-brand">
            <t0-logo size="lg"></t0-logo>
          </div>
          <t0-topbar-actions class="t0-topbar-right"></t0-topbar-actions>
        </header>

        <main class="t0-page-main t0-page-main-narrow">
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
                <h1 class="t0-page-title">${t("raceNew.title", lang)}</h1>
                <p class="text-sm text-muted-foreground">${t("raceNew.signInRequired", lang)}</p>
                <div class="t0-page-actions">
                  <a
                    href="/api/auth/google?returnTo=${returnTo}"
                    class="t0-signin-provider"
                    @click="${this.#onGoogleSignIn}"
                  >
                    ${googleLogoSvg()}
                    <span>${t("auth.signInWithGoogle", lang)}</span>
                  </a>
                </div>
              </section>
            `
            : !canCreateRace
            ? html`
              <section class="t0-surface-card t0-account-signed-out">
                <h1 class="t0-page-title">${t("raceNew.noAccessTitle", lang)}</h1>
                <p class="text-sm text-muted-foreground">${t("raceNew.noAccessBody", lang)}</p>
                <div class="t0-page-actions">
                  <a href="/account" class="t0-btn-primary">
                    ${t0Icon("user", { style: "font-size: 0.95rem;" })}
                    <span>${t("raceNew.viewAccount", lang)}</span>
                  </a>
                </div>
              </section>
            `
            : html`
              <section class="t0-surface-card t0-sheet-card">
                <header class="t0-sheet-header">
                  <h1 class="t0-page-title">${t("raceNew.title", lang)}</h1>
                  <p class="text-sm text-muted-foreground">${t("raceNew.subtitle", lang)}</p>
                </header>

                <form class="t0-form" @submit="${this.#onSubmit}">
                  <div class="t0-field">
                    <label class="t0-label" for="t0-race-name">
                      ${t("raceNew.nameLabel", lang)}
                    </label>
                    <input
                      id="t0-race-name"
                      name="name"
                      type="text"
                      class="t0-input"
                      required
                      maxlength="160"
                      autocomplete="off"
                      placeholder="${t("raceNew.namePlaceholder", lang)}"
                      .value="${this.#name}"
                      @input="${(e: InputEvent) => {
                        this.#name = (e.target as HTMLInputElement).value;
                      }}"
                    />
                  </div>

                  <div class="t0-field">
                    <label class="t0-label" for="t0-race-date">
                      ${t("raceNew.dateLabel", lang)}
                    </label>
                    <input
                      id="t0-race-date"
                      name="date"
                      type="date"
                      class="t0-input"
                      required
                      .value="${this.#date}"
                      @input="${(e: InputEvent) => {
                        this.#date = (e.target as HTMLInputElement).value;
                      }}"
                    />
                  </div>

                  <div class="t0-field">
                    <label class="t0-label" for="t0-race-org">
                      ${t("raceNew.organizerLabel", lang)}
                    </label>
                    ${options.length > 0
                      ? html`
                        <select
                          id="t0-race-org"
                          name="org"
                          class="t0-input"
                          required
                          .value="${this.#selectedOrg}"
                          @change="${(e: Event) => {
                            this.#selectedOrg = (e.target as HTMLSelectElement).value;
                            this.#error = "";
                          }}"
                        >
                          <option value="" disabled ?selected="${!this.#selectedOrg}">
                            ${t("raceNew.organizerSelectPlaceholder", lang)}
                          </option>
                          ${options.map((org) =>
                            html`
                              <option
                                value="${org.value}"
                                ?selected="${this.#selectedOrg === org.value}"
                              >
                                ${org.name}
                              </option>
                            `
                          )}
                          ${isAdmin
                            ? html`
                              <option
                                value="${NEW_ORG_VALUE}"
                                ?selected="${this.#selectedOrg === NEW_ORG_VALUE}"
                              >
                                ${t("raceNew.organizerNewOption", lang)}
                              </option>
                            `
                            : null}
                        </select>
                      `
                      : null}
                    ${showNewOrgInput
                      ? html`
                        <input
                          id="${options.length > 0 ? "t0-race-org-new" : "t0-race-org"}"
                          name="orgName"
                          type="text"
                          class="t0-input"
                          required
                          maxlength="160"
                          autocomplete="organization"
                          aria-label="${t("raceNew.organizerNewLabel", lang)}"
                          placeholder="${t("raceNew.organizerNewPlaceholder", lang)}"
                          .value="${this.#newOrgName}"
                          @input="${(e: InputEvent) => {
                            this.#newOrgName = (e.target as HTMLInputElement).value;
                          }}"
                        />
                      `
                      : null}
                  </div>

                  ${this.#error
                    ? html`
                      <p class="t0-form-error" role="alert">${this.#error}</p>
                    `
                    : null}

                  <div class="t0-form-actions">
                    <button
                      type="submit"
                      class="t0-btn-primary"
                      ?disabled="${this.#submitting}"
                    >
                      ${this.#submitting
                        ? t("raceNew.creating", lang)
                        : t("raceNew.submit", lang)}
                    </button>
                    <a href="/" class="t0-btn-secondary">
                      ${t("raceNew.cancel", lang)}
                    </a>
                  </div>
                </form>
              </section>
            `}
        </main>
      </div>
    `;
  }
}
