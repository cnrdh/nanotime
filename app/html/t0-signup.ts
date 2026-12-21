import { html, LitElement } from "lit";
import { customElement, state } from "lit/decorators.js";
import { consume } from "@lit/context";
import { context, type T0AppContext } from "./context.ts";
import { t } from "../helpers/language.ts";
import { flagIcon } from "./badge_svg.ts";
import { t0Icon } from "./icon.ts";

type ClaimStatus = "pending" | "approved" | "rejected";

interface CandidateRaceSummary {
  raceId: string;
  name?: string;
  date?: string;
  orgName?: string;
  club?: string;
  bib?: number;
  cat?: string;
  group?: string;
  public?: boolean;
}

interface CandidateAthlete {
  ulid: string;
  canonicalName: string;
  gn?: string;
  fn?: string;
  birthYear?: number | null;
  gender?: string | null;
  club?: string | null;
  country?: string | null;
  score: number;
  raceCount?: number;
  privateRaceCount?: number;
  races?: CandidateRaceSummary[];
  myBindingStatus?: ClaimStatus | null;
  myBindingId?: string | null;
}

interface RawClaimEntry {
  id?: string;
  athleteUlid?: string;
  status?: ClaimStatus;
  note?: string | null;
  createdAt?: string;
  canonicalName?: string;
  binding?: {
    id?: string;
    athleteUlid?: string;
    status?: ClaimStatus;
    note?: string | null;
    createdAt?: string;
  };
  athlete?: {
    ulid?: string;
    canonicalName?: string;
    club?: string | null;
    birthYear?: number | null;
    gender?: string | null;
    country?: string | null;
  } | null;
  races?: CandidateRaceSummary[];
}

interface NormalizedClaim {
  id: string;
  athleteUlid: string;
  canonicalName: string;
  status: ClaimStatus;
  note: string;
  club?: string | null;
  birthYear?: number | null;
  country?: string | null;
  races: CandidateRaceSummary[];
}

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

const statusLabel = (status: ClaimStatus, lang: string): string => {
  switch (status) {
    case "approved":
      return t("signup.statusApproved", lang);
    case "rejected":
      return t("signup.statusRejected", lang);
    case "pending":
    default:
      return t("signup.statusPending", lang);
  }
};

const statusPillClass = (status: ClaimStatus): string => {
  switch (status) {
    case "approved":
      return "t0-status-pill t0-status-approved";
    case "rejected":
      return "t0-status-pill t0-status-rejected";
    case "pending":
    default:
      return "t0-status-pill t0-status-pending";
  }
};

const genderLabel = (gender: string | null | undefined, lang: string): string => {
  switch (gender?.toLowerCase()) {
    case "f":
      return t("common.women", lang);
    case "m":
      return t("common.men", lang);
    default:
      return "";
  }
};

const normalizeClaim = (raw: RawClaimEntry): NormalizedClaim => {
  const b = raw.binding;
  const athleteUlid = b?.athleteUlid ?? raw.athleteUlid ?? raw.athlete?.ulid ?? "";
  const id = b?.id ?? raw.id ?? athleteUlid;
  const status: ClaimStatus = b?.status ?? raw.status ?? "pending";
  return {
    id,
    athleteUlid,
    canonicalName: raw.athlete?.canonicalName ?? raw.canonicalName ?? athleteUlid,
    status,
    note: b?.note ?? raw.note ?? "",
    club: raw.athlete?.club ?? null,
    birthYear: raw.athlete?.birthYear ?? null,
    country: raw.athlete?.country ?? null,
    races: Array.isArray(raw.races) ? raw.races : [],
  };
};

@customElement("t0-signup")
export class T0Signup extends LitElement {
  @consume({ context, subscribe: true })
  @state()
  accessor context!: T0AppContext;

  @state()
  accessor #avatarFailedUrl = "";

  @state()
  accessor #searchQuery = "";

  @state()
  accessor #queryUsed = "";

  @state()
  accessor #candidates: CandidateAthlete[] = [];

  @state()
  accessor #candidatesLoading = false;

  @state()
  accessor #candidatesError = "";

  @state()
  accessor #claims: NormalizedClaim[] = [];

  @state()
  accessor #claimsLoading = false;

  @state()
  accessor #claimsError = "";

  @state()
  accessor #claimingUlid = "";

  @state()
  accessor #claimNotes: Record<string, string> = {};

  @state()
  accessor #claimFeedback: { ulid?: string; message: string; isError: boolean } | null = null;

  #prevTitle = "";
  #loadedForUserSub = "";

  protected override createRenderRoot() {
    return this;
  }

  override connectedCallback() {
    super.connectedCallback();
    this.#prevTitle = document.title;
    const lang = this.context?.lang ?? "nb";
    document.title = `${t("signup.title", lang)} — nanotime`;
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    if (this.#prevTitle) {
      document.title = this.#prevTitle;
    }
  }

  override updated() {
    const user = this.context?.auth?.user;
    if (user && this.#loadedForUserSub !== user.sub) {
      this.#loadedForUserSub = user.sub;
      void this.#loadAll();
    } else if (!user && this.#loadedForUserSub) {
      this.#loadedForUserSub = "";
      this.#candidates = [];
      this.#claims = [];
      this.#queryUsed = "";
      this.#claimFeedback = null;
    }
  }

  async #loadAll() {
    await Promise.all([this.#loadClaims(), this.#loadCandidates(this.#searchQuery)]);
  }

  async #loadClaims() {
    const lang = this.context?.lang ?? "nb";
    this.#claimsLoading = true;
    this.#claimsError = "";
    try {
      const res = await fetch("/api/athlete-claims", {
        credentials: "same-origin",
      });
      if (!res.ok) {
        this.#claimsError = t("signup.claimsLoadError", lang);
        return;
      }
      const data = (await res.json()) as { claims?: RawClaimEntry[] };
      this.#claims = Array.isArray(data.claims)
        ? data.claims.map(normalizeClaim)
        : [];
    } catch {
      this.#claimsError = t("signup.claimsLoadError", lang);
    } finally {
      this.#claimsLoading = false;
    }
  }

  async #loadCandidates(query: string) {
    const lang = this.context?.lang ?? "nb";
    this.#candidatesLoading = true;
    this.#candidatesError = "";
    try {
      const qs = query.trim() ? `?q=${encodeURIComponent(query.trim())}` : "";
      const res = await fetch(`/api/athlete-claims/candidates${qs}`, {
        credentials: "same-origin",
      });
      if (!res.ok) {
        this.#candidatesError = t("signup.candidatesLoadError", lang);
        return;
      }
      const data = (await res.json()) as {
        candidates?: CandidateAthlete[];
        queryUsed?: string;
      };
      this.#candidates = Array.isArray(data.candidates) ? data.candidates : [];
      this.#queryUsed = typeof data.queryUsed === "string" ? data.queryUsed : query.trim();
    } catch {
      this.#candidatesError = t("signup.candidatesLoadError", lang);
    } finally {
      this.#candidatesLoading = false;
    }
  }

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
      `/api/auth/google?popup=1&returnTo=${encodeURIComponent("/signup")}`,
      "nanotime-auth",
      `popup=yes,width=${width},height=${height},left=${left},top=${top}`,
    );
    if (popup) {
      e.preventDefault();
      popup.focus();
    }
  };

  #onSearchSubmit = (e: SubmitEvent) => {
    e.preventDefault();
    void this.#loadCandidates(this.#searchQuery);
  };

  #onClearSearch = () => {
    this.#searchQuery = "";
    void this.#loadCandidates("");
  };

  async #submitClaim(athleteUlid: string) {
    if (this.#claimingUlid) return;
    const lang = this.context?.lang ?? "nb";
    const note = (this.#claimNotes[athleteUlid] ?? "").trim();
    this.#claimingUlid = athleteUlid;
    this.#claimFeedback = null;
    try {
      const res = await fetch("/api/athlete-claims", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          athleteUlid,
          ...(note ? { note } : {}),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        alreadyApproved?: boolean;
        error?: string;
      };
      if (!res.ok) {
        this.#claimFeedback = {
          ulid: athleteUlid,
          message: data.error || t("signup.claimError", lang),
          isError: true,
        };
        return;
      }
      this.#claimFeedback = {
        ulid: athleteUlid,
        message: data.alreadyApproved
          ? t("signup.claimAlreadyApproved", lang)
          : t("signup.claimSubmitted", lang),
        isError: false,
      };
      if (data.alreadyApproved) {
        this.dispatchEvent(
          new CustomEvent("t0-auth-refresh", { bubbles: true, composed: true }),
        );
      }
      await this.#loadAll();
    } catch {
      this.#claimFeedback = {
        ulid: athleteUlid,
        message: t("signup.claimError", lang),
        isError: true,
      };
    } finally {
      this.#claimingUlid = "";
    }
  }

  #renderRaceMeta(r: CandidateRaceSummary, lang: string, linked: boolean) {
    const label = r.name || r.raceId;
    return html`
      <li class="t0-signup-race-item">
        <div class="t0-signup-race-main">
          ${linked
            ? html`
              <a href="/race/${encodeURIComponent(r.raceId)}" class="t0-signup-race-link">
                ${r.public === false ? t0Icon("lock", { style: "font-size: 0.85rem;" }) : null}
                <span>${label}</span>
              </a>
            `
            : html`<span class="t0-signup-race-name">${label}</span>`}
          ${r.date ? html`<span class="t0-signup-meta-chip mono">${r.date}</span>` : null}
          ${r.orgName ? html`<span class="t0-signup-meta-chip">${r.orgName}</span>` : null}
        </div>
        <div class="t0-signup-race-tags">
          ${r.cat ? html`<span class="t0-signup-meta-chip">${r.cat}</span>` : null}
          ${r.bib !== undefined && r.bib !== null
            ? html`<span class="t0-signup-meta-chip mono">${t("signup.bibNumber", lang, { bib: r.bib })}</span>`
            : null}
          ${r.club ? html`<span class="t0-signup-meta-chip">${r.club}</span>` : null}
        </div>
      </li>
    `;
  }

  #renderClaimCard(claim: NormalizedClaim, lang: string) {
    return html`
      <li class="t0-signup-claim-item">
        <div class="t0-signup-claim-head">
          <div class="t0-signup-claim-title">
            <strong>${claim.canonicalName}</strong>
            <span class="t0-signup-ulid mono">${claim.athleteUlid}</span>
          </div>
          <span class="${statusPillClass(claim.status)}">
            ${statusLabel(claim.status, lang)}
          </span>
        </div>

        ${claim.note
          ? html`<p class="text-xs text-muted-foreground t0-signup-claim-note">${claim.note}</p>`
          : null}

        ${claim.status === "pending"
          ? html`<p class="text-xs text-muted-foreground">${t("signup.pendingHint", lang)}</p>`
          : claim.status === "rejected"
          ? html`<p class="text-xs text-muted-foreground">${t("signup.rejectedHint", lang)}</p>`
          : claim.races.length > 0
          ? html`
            <div class="t0-signup-races-block">
              <span class="t0-signup-sublabel">${t("signup.unlockedRaces", lang)}</span>
              <ul class="t0-signup-race-list">
                ${claim.races.map((r) => this.#renderRaceMeta(r, lang, true))}
              </ul>
            </div>
          `
          : null}
      </li>
    `;
  }

  #renderCandidateCard(c: CandidateAthlete, lang: string) {
    const matchPct = Math.max(0, Math.min(100, Math.round((c.score ?? 0) * 100)));
    const genderText = genderLabel(c.gender, lang);
    const publicRaces = c.races ?? [];
    const totalRaces = c.raceCount ?? publicRaces.length + (c.privateRaceCount ?? 0);
    const privateCount = c.privateRaceCount ?? 0;
    const isClaiming = this.#claimingUlid === c.ulid;
    const existingStatus = c.myBindingStatus ?? null;
    const feedback = this.#claimFeedback?.ulid === c.ulid ? this.#claimFeedback : null;

    return html`
      <article class="t0-signup-candidate-card">
        <div class="t0-signup-candidate-head">
          <div class="t0-signup-candidate-identity">
            <h3 class="t0-signup-candidate-name">${c.canonicalName}</h3>
            <span class="t0-signup-ulid mono">${c.ulid}</span>
          </div>
          <span class="t0-match-pill mono">${t("signup.matchPct", lang, { pct: matchPct })}</span>
        </div>

        <div class="t0-signup-meta-grid">
          ${c.club ? html`<span class="t0-signup-meta-chip">${c.club}</span>` : null}
          ${c.birthYear
            ? html`<span class="t0-signup-meta-chip mono">${t("signup.bornYear", lang, { year: c.birthYear })}</span>`
            : null}
          ${genderText ? html`<span class="t0-signup-meta-chip">${genderText}</span>` : null}
          ${c.country
            ? html`
              <span class="t0-signup-meta-chip t0-signup-country-chip">
                ${flagIcon(c.country)}
                <span class="mono">${c.country}</span>
              </span>
            `
            : null}
          ${totalRaces > 0
            ? html`<span class="t0-signup-meta-chip">${t("signup.raceCount", lang, { count: totalRaces })}</span>`
            : null}
          ${privateCount > 0
            ? html`
              <span class="t0-signup-meta-chip t0-signup-private-chip">
                ${t0Icon("lock", { style: "font-size: 0.8rem;" })}
                <span>${t("signup.privateRaceCount", lang, { count: privateCount })}</span>
              </span>
            `
            : null}
        </div>

        ${publicRaces.length > 0
          ? html`
            <ul class="t0-signup-race-list">
              ${publicRaces.map((r) => this.#renderRaceMeta(r, lang, false))}
            </ul>
          `
          : null}

        ${feedback
          ? html`
            <p
              class="${feedback.isError ? "t0-form-error" : "t0-form-success"}"
              role="${feedback.isError ? "alert" : "status"}"
            >
              ${feedback.message}
            </p>
          `
          : null}

        <div class="t0-signup-candidate-actions">
          ${existingStatus
            ? html`
              <span class="${statusPillClass(existingStatus)}">
                ${statusLabel(existingStatus, lang)}
              </span>
            `
            : html`
              <input
                type="text"
                class="t0-input t0-signup-note-input"
                maxlength="240"
                aria-label="${t("signup.noteLabel", lang)}"
                placeholder="${t("signup.notePlaceholder", lang)}"
                .value="${this.#claimNotes[c.ulid] ?? ""}"
                @input="${(e: InputEvent) => {
                  this.#claimNotes = {
                    ...this.#claimNotes,
                    [c.ulid]: (e.target as HTMLInputElement).value,
                  };
                }}"
              />
              <button
                type="button"
                class="t0-btn-primary"
                ?disabled="${Boolean(this.#claimingUlid)}"
                @click="${() => this.#submitClaim(c.ulid)}"
              >
                ${isClaiming ? t("signup.claimingButton", lang) : t("signup.claimButton", lang)}
              </button>
            `}
        </div>
      </article>
    `;
  }

  override render() {
    const lang = this.context?.lang ??
      document.querySelector("n0-app")?.getAttribute("lang") ??
      "nb";
    const auth = this.context?.auth;
    const user = auth?.user ?? null;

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
                <h1 class="t0-page-title">${t("signup.title", lang)}</h1>
                <p class="text-sm text-muted-foreground">${t("signup.subtitle", lang)}</p>
                <p class="text-sm text-muted-foreground">${t("signup.howItWorks", lang)}</p>
                <div class="t0-page-actions">
                  <a
                    href="/api/auth/google?returnTo=%2Fsignup"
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
                    <h1 class="t0-page-title">${t("signup.title", lang)}</h1>
                    <p class="t0-account-email mono">${user.name} (${user.email})</p>
                    <p class="text-sm text-muted-foreground">${t("signup.signedInHint", lang)}</p>
                  </div>
                  <div class="t0-account-actions">
                    <a href="/account" class="t0-btn-secondary">
                      ${t0Icon("user", { style: "font-size: 0.95rem;" })}
                      <span>${t("auth.account", lang)}</span>
                    </a>
                  </div>
                </section>

                <section class="t0-surface-card t0-account-section">
                  <h2 class="t0-section-heading">${t("signup.myClaimsTitle", lang)}</h2>
                  ${this.#claimsLoading
                    ? html`<p class="text-sm text-muted-foreground">${t("account.loading", lang)}</p>`
                    : this.#claimsError
                    ? html`<p class="t0-form-error" role="alert">${this.#claimsError}</p>`
                    : this.#claims.length > 0
                    ? html`
                      <ul class="t0-signup-claim-list">
                        ${this.#claims.map((claim) => this.#renderClaimCard(claim, lang))}
                      </ul>
                    `
                    : html`
                      <p class="text-sm text-muted-foreground">${t("signup.noClaimsYet", lang)}</p>
                    `}
                </section>

                <section class="t0-surface-card t0-account-section">
                  <div class="t0-section-heading-row">
                    <h2 class="t0-section-heading">${t("signup.candidatesTitle", lang)}</h2>
                    ${this.#queryUsed
                      ? html`
                        <span class="text-xs text-muted-foreground">
                          ${t("signup.rankedForQuery", lang, { query: this.#queryUsed })}
                        </span>
                      `
                      : null}
                  </div>

                  <form class="t0-signup-search-form" @submit="${this.#onSearchSubmit}">
                    <label class="t0-sr-only" for="t0-signup-search">
                      ${t("signup.searchLabel", lang)}
                    </label>
                    <input
                      id="t0-signup-search"
                      type="search"
                      class="t0-input"
                      placeholder="${t("signup.searchPlaceholder", lang)}"
                      .value="${this.#searchQuery}"
                      @input="${(e: InputEvent) => {
                        this.#searchQuery = (e.target as HTMLInputElement).value;
                      }}"
                    />
                    <button type="submit" class="t0-btn-primary">
                      ${t0Icon("search", { style: "font-size: 0.95rem;" })}
                      <span>${t("signup.searchButton", lang)}</span>
                    </button>
                    ${this.#searchQuery.trim()
                      ? html`
                        <button
                          type="button"
                          class="t0-btn-secondary"
                          @click="${this.#onClearSearch}"
                        >
                          ${t("common.clear", lang)}
                        </button>
                      `
                      : null}
                  </form>

                  ${this.#candidatesLoading
                    ? html`<p class="text-sm text-muted-foreground">${t("signup.loadingCandidates", lang)}</p>`
                    : this.#candidatesError
                    ? html`<p class="t0-form-error" role="alert">${this.#candidatesError}</p>`
                    : this.#candidates.length > 0
                    ? html`
                      <div class="t0-signup-candidate-grid">
                        ${this.#candidates.map((c) => this.#renderCandidateCard(c, lang))}
                      </div>
                    `
                    : html`
                      <p class="text-sm text-muted-foreground">${t("signup.noCandidates", lang)}</p>
                    `}
                </section>
              </div>
            `}
        </main>
      </div>
    `;
  }
}
