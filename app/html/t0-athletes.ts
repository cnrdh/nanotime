import { html, LitElement } from "lit";
import { customElement, state } from "lit/decorators.js";
import { consume } from "@lit/context";
import {
  type AuthOrgSummary,
  context,
  type T0AppContext,
} from "./context.ts";
import { t } from "../helpers/language.ts";
import { flagIcon } from "./badge_svg.ts";
import { t0Icon } from "./icon.ts";

type BindingStatus = "pending" | "approved" | "rejected";
type StatusFilter = "all" | "pending" | "approved" | "rejected" | "unlinked";

interface GlobalAthleteRecord {
  ulid: string;
  canonicalName: string;
  gn?: string;
  fn?: string;
  birthYear?: number | null;
  gender?: string | null;
  club?: string | null;
  country?: string | null;
  mergedIntoUlid?: string | null;
}

interface AthleteBindingRecord {
  id: string;
  athleteUlid: string;
  provider: string;
  externalId: string;
  externalLabel?: string | null;
  status: BindingStatus;
  submittedByUserId?: string | null;
  submittedByEmail?: string | null;
  submittedByName?: string | null;
  note?: string | null;
  reviewedByEmail?: string | null;
  reviewedAt?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

interface AthleteLinkedRace {
  raceId: string;
  localAthleteId: string;
  raceName?: string;
  name?: string;
  date?: string;
  orgId?: string;
  orgName?: string;
  public?: boolean;
  club?: string;
  bib?: number;
  cat?: string;
  group?: string;
}

interface RawGlobalAthleteSummary {
  athlete?: GlobalAthleteRecord;
  ulid?: string;
  canonicalName?: string;
  gn?: string;
  fn?: string;
  birthYear?: number | null;
  gender?: string | null;
  club?: string | null;
  country?: string | null;
  mergedIntoUlid?: string | null;
  canManage?: boolean;
  bindings?: AthleteBindingRecord[];
  races?: AthleteLinkedRace[];
  privateRaceCount?: number;
}

interface NormalizedGlobalAthlete {
  athlete: GlobalAthleteRecord;
  canManage: boolean;
  bindings: AthleteBindingRecord[];
  races: AthleteLinkedRace[];
  privateRaceCount: number;
}

interface NotificationItem {
  id: string;
  audienceRole: string;
  eventType: string;
  actorEmail: string;
  actorName?: string | null;
  athleteUlid: string;
  bindingId?: string | null;
  provider?: string | null;
  externalId?: string | null;
  messageData: string | Record<string, unknown>;
  read: boolean;
  dismissed: boolean;
  createdAt: string;
}

interface ParsedMessageData {
  athleteName?: string;
  orgNames?: string[];
}

interface ProfileEditDraft {
  ulid: string;
  canonicalName: string;
  gn: string;
  fn: string;
  birthYear: string;
  gender: string;
  club: string;
  country: string;
}

interface BindingDraft {
  id?: string;
  athleteUlid: string;
  providerPreset: string;
  customProvider: string;
  externalId: string;
  externalLabel: string;
  status: BindingStatus;
  note: string;
}

const KNOWN_PROVIDERS = ["google", "fis", "strava", "eq", "nsf", "emit"] as const;

const googleLogoSvg = () =>
  html`<svg width="20" height="20" viewBox="0 0 48 48" aria-hidden="true">
    <path fill="#4285F4" d="M43.6 24.5c0-1.4-.1-2.8-.4-4.1H24v7.8h11a9.4 9.4 0 0 1-4.1 6.2v5.2h6.7c3.9-3.6 6-8.9 6-15.1Z"></path>
    <path fill="#34A853" d="M24 44c5.5 0 10.1-1.8 13.5-4.9l-6.7-5.2c-1.8 1.2-4.1 1.9-6.8 1.9-5.3 0-9.8-3.6-11.4-8.4H5.7v5.4A20.4 20.4 0 0 0 24 44Z"></path>
    <path fill="#FBBC05" d="M12.6 27.4a12.2 12.2 0 0 1 0-7.8v-5.4H5.7a20.3 20.3 0 0 0 0 18.6l6.9-5.4Z"></path>
    <path fill="#EA4335" d="M24 11.2c3 0 5.7 1 7.8 3l5.8-5.8A19.6 19.6 0 0 0 24 3a20.4 20.4 0 0 0-18.3 11.2l6.9 5.4c1.6-4.8 6.1-8.4 11.4-8.4Z"></path>
  </svg>`;

const normalizeAthleteEntry = (
  raw: RawGlobalAthleteSummary,
): NormalizedGlobalAthlete => {
  const a: GlobalAthleteRecord = raw.athlete ?? {
    ulid: raw.ulid ?? "",
    canonicalName: raw.canonicalName ?? "",
    gn: raw.gn,
    fn: raw.fn,
    birthYear: raw.birthYear,
    gender: raw.gender,
    club: raw.club,
    country: raw.country,
    mergedIntoUlid: raw.mergedIntoUlid,
  };
  return {
    athlete: a,
    canManage: Boolean(raw.canManage),
    bindings: Array.isArray(raw.bindings) ? raw.bindings : [],
    races: Array.isArray(raw.races) ? raw.races : [],
    privateRaceCount: typeof raw.privateRaceCount === "number" ? raw.privateRaceCount : 0,
  };
};

const statusLabel = (status: BindingStatus, lang: string): string => {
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

const statusPillClass = (status: BindingStatus): string => {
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

const providerLabel = (provider: string, lang: string): string => {
  switch (provider.trim().toLowerCase()) {
    case "google":
      return t("athletes.providerGoogle", lang);
    case "fis":
      return t("athletes.providerFis", lang);
    case "strava":
      return t("athletes.providerStrava", lang);
    case "eq":
      return t("athletes.providerEq", lang);
    case "nsf":
      return t("athletes.providerNsf", lang);
    case "emit":
      return t("athletes.providerEmit", lang);
    default:
      return provider.toUpperCase();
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

const parseNotificationData = (
  raw: string | Record<string, unknown>,
): ParsedMessageData => {
  if (!raw) return {};
  if (typeof raw === "object") {
    return {
      athleteName: typeof raw.athleteName === "string" ? raw.athleteName : undefined,
      orgNames: Array.isArray(raw.orgNames)
        ? raw.orgNames.filter((x): x is string => typeof x === "string")
        : undefined,
    };
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      athleteName: typeof parsed.athleteName === "string" ? parsed.athleteName : undefined,
      orgNames: Array.isArray(parsed.orgNames)
        ? parsed.orgNames.filter((x): x is string => typeof x === "string")
        : undefined,
    };
  } catch {
    return {};
  }
};

const notificationBadgeText = (eventType: string, lang: string): string => {
  switch (eventType) {
    case "claim_submitted":
      return t("notifications.badgeClaim", lang);
    case "operator_approved_binding":
      return t("notifications.badgeOperatorApproval", lang);
    default:
      return t("notifications.badgeEvent", lang);
  }
};

const formatShortTimestamp = (iso: string, lang: string): string => {
  if (!iso) return "";
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return new Intl.DateTimeFormat(lang === "nb" || lang === "nn" ? "nb-NO" : lang, {
      dateStyle: "short",
      timeStyle: "short",
    }).format(d);
  } catch {
    return iso;
  }
};

@customElement("t0-athletes")
export class T0Athletes extends LitElement {
  @consume({ context, subscribe: true })
  @state()
  accessor context!: T0AppContext;

  @state()
  accessor #athletes: NormalizedGlobalAthlete[] = [];

  @state()
  accessor #focusedAthlete: NormalizedGlobalAthlete | null = null;

  @state()
  accessor #orgs: AuthOrgSummary[] = [];

  @state()
  accessor #loading = false;

  @state()
  accessor #error = "";

  @state()
  accessor #searchQuery = "";

  @state()
  accessor #statusFilter: StatusFilter = "all";

  @state()
  accessor #orgFilter = "";

  @state()
  accessor #notifications: NotificationItem[] = [];

  @state()
  accessor #unreadCount = 0;

  @state()
  accessor #notificationsLoading = false;

  @state()
  accessor #notificationsError = "";

  @state()
  accessor #backfillBusy = false;

  @state()
  accessor #backfillFeedback: { message: string; isError: boolean } | null = null;

  @state()
  accessor #profileDraft: ProfileEditDraft | null = null;

  @state()
  accessor #profileSaving = false;

  @state()
  accessor #profileError = "";

  @state()
  accessor #bindingDraft: BindingDraft | null = null;

  @state()
  accessor #bindingSaving = false;

  @state()
  accessor #bindingActionBusyId = "";

  @state()
  accessor #bindingErrors: Record<string, string> = {};

  @state()
  accessor #mergeOpenUlid = "";

  @state()
  accessor #mergeTargetUlid = "";

  @state()
  accessor #mergeBusy = false;

  @state()
  accessor #mergeError = "";

  @state()
  accessor #splitBusyKey = "";

  @state()
  accessor #splitErrors: Record<string, string> = {};

  #prevTitle = "";
  #loadedForUserKey = "";

  protected override createRenderRoot() {
    return this;
  }

  override connectedCallback() {
    super.connectedCallback();
    this.#prevTitle = document.title;
    const lang = this.context?.lang ?? "nb";
    document.title = `${t("athletes.title", lang)} — nanotime`;
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    if (this.#prevTitle) {
      document.title = this.#prevTitle;
    }
  }

  override updated() {
    const user = this.context?.auth?.user;
    const canManagePage = user && (user.role === "admin" || user.role === "operator");
    const key = canManagePage ? `${user.sub}:${user.role}` : "";
    if (canManagePage && this.#loadedForUserKey !== key) {
      this.#loadedForUserKey = key;
      void this.#initializeData(user.role === "admin");
    } else if (!canManagePage && this.#loadedForUserKey) {
      this.#loadedForUserKey = "";
      this.#athletes = [];
      this.#focusedAthlete = null;
      this.#notifications = [];
      this.#orgs = [];
    }
  }

  async #initializeData(isAdmin: boolean) {
    const tasks: Promise<void>[] = [this.#loadAthletes()];
    if (isAdmin) {
      tasks.push(this.#loadNotifications(), this.#loadAdminOrgs());
    } else {
      this.#orgs = this.context?.auth?.user?.orgs ?? [];
    }
    await Promise.all(tasks);
  }

  async #loadAdminOrgs() {
    try {
      const res = await fetch("/api/org/list", { credentials: "same-origin" });
      if (!res.ok) return;
      const data = (await res.json()) as { orgs?: AuthOrgSummary[] };
      if (Array.isArray(data.orgs) && data.orgs.length > 0) {
        this.#orgs = data.orgs;
      }
    } catch {
      // Fallback to orgs returned by /api/global-athletes or user.orgs
    }
  }

  async #loadNotifications() {
    const lang = this.context?.lang ?? "nb";
    this.#notificationsLoading = true;
    this.#notificationsError = "";
    try {
      const res = await fetch("/api/notifications", {
        credentials: "same-origin",
      });
      if (!res.ok) {
        this.#notificationsError = t("notifications.loadError", lang);
        return;
      }
      const data = (await res.json()) as {
        notifications?: NotificationItem[];
        unreadCount?: number;
      };
      this.#notifications = Array.isArray(data.notifications)
        ? data.notifications
        : [];
      this.#unreadCount = typeof data.unreadCount === "number"
        ? data.unreadCount
        : this.#notifications.filter((n) => !n.read && !n.dismissed).length;
    } catch {
      this.#notificationsError = t("notifications.loadError", lang);
    } finally {
      this.#notificationsLoading = false;
    }
  }

  async #loadAthletes() {
    const lang = this.context?.lang ?? "nb";
    this.#loading = true;
    this.#error = "";
    try {
      const params = new URLSearchParams();
      if (this.#searchQuery.trim()) params.set("q", this.#searchQuery.trim());
      if (this.#statusFilter && this.#statusFilter !== "all") {
        params.set("status", this.#statusFilter);
      }
      if (this.#orgFilter) params.set("orgId", this.#orgFilter);
      const qs = params.toString();
      const res = await fetch(`/api/global-athletes${qs ? `?${qs}` : ""}`, {
        credentials: "same-origin",
      });
      if (!res.ok) {
        this.#error = t("athletes.loadError", lang);
        return;
      }
      const data = (await res.json()) as {
        athletes?: RawGlobalAthleteSummary[];
        orgs?: AuthOrgSummary[];
      };
      this.#athletes = Array.isArray(data.athletes)
        ? data.athletes.map(normalizeAthleteEntry)
        : [];
      if (Array.isArray(data.orgs) && data.orgs.length > 0) {
        this.#orgs = data.orgs;
      }
      if (this.#focusedAthlete) {
        const refreshed = this.#athletes.find(
          (a) => a.athlete.ulid === this.#focusedAthlete?.athlete.ulid,
        );
        if (refreshed) {
          this.#focusedAthlete = refreshed;
        }
      }
    } catch {
      this.#error = t("athletes.loadError", lang);
    } finally {
      this.#loading = false;
    }
  }

  async #refreshAfterMutation(athleteUlid?: string) {
    const isAdmin = this.context?.auth?.user?.role === "admin";
    const tasks: Promise<void>[] = [this.#loadAthletes()];
    if (isAdmin) {
      tasks.push(this.#loadNotifications());
    }
    if (athleteUlid && this.#focusedAthlete?.athlete.ulid === athleteUlid) {
      tasks.push(this.#fetchAndFocusAthlete(athleteUlid, false));
    }
    await Promise.all(tasks);
    this.dispatchEvent(
      new CustomEvent("t0-auth-refresh", { bubbles: true, composed: true }),
    );
  }

  async #fetchAndFocusAthlete(ulid: string, scrollIntoView = true) {
    const lang = this.context?.lang ?? "nb";
    try {
      const res = await fetch(
        `/api/global-athletes/${encodeURIComponent(ulid)}`,
        { credentials: "same-origin" },
      );
      if (!res.ok) {
        this.#error = t("athletes.loadError", lang);
        return;
      }
      const data = (await res.json()) as RawGlobalAthleteSummary;
      const normalized = normalizeAthleteEntry(data);
      this.#focusedAthlete = normalized;
      if (scrollIntoView) {
        await this.updateComplete;
        const target = this.querySelector<HTMLElement>(
          `#athlete-${CSS.escape(normalized.athlete.ulid)}`,
        );
        target?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }
    } catch {
      this.#error = t("athletes.loadError", lang);
    }
  }

  async #reviewFromNotification(n: NotificationItem) {
    if (!n.read) {
      void this.#markNotificationRead(n.id);
    }
    const existing = this.#athletes.find(
      (a) => a.athlete.ulid === n.athleteUlid,
    );
    if (existing) {
      this.#focusedAthlete = null;
      await this.updateComplete;
      const target = this.querySelector<HTMLElement>(
        `#athlete-${CSS.escape(existing.athlete.ulid)}`,
      );
      target?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      return;
    }
    await this.#fetchAndFocusAthlete(n.athleteUlid, true);
  }

  async #markNotificationRead(id: string) {
    const lang = this.context?.lang ?? "nb";
    try {
      const res = await fetch(
        `/api/notifications/${encodeURIComponent(id)}/read`,
        {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: "{}",
        },
      );
      if (!res.ok) {
        this.#notificationsError = t("notifications.actionError", lang);
        return;
      }
      await this.#loadNotifications();
      this.dispatchEvent(
        new CustomEvent("t0-auth-refresh", { bubbles: true, composed: true }),
      );
    } catch {
      this.#notificationsError = t("notifications.actionError", lang);
    }
  }

  async #dismissNotification(id: string) {
    const lang = this.context?.lang ?? "nb";
    try {
      const res = await fetch(
        `/api/notifications/${encodeURIComponent(id)}/dismiss`,
        {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: "{}",
        },
      );
      if (!res.ok) {
        this.#notificationsError = t("notifications.actionError", lang);
        return;
      }
      await this.#loadNotifications();
      this.dispatchEvent(
        new CustomEvent("t0-auth-refresh", { bubbles: true, composed: true }),
      );
    } catch {
      this.#notificationsError = t("notifications.actionError", lang);
    }
  }

  async #markAllNotificationsRead() {
    const lang = this.context?.lang ?? "nb";
    try {
      const res = await fetch("/api/notifications/read-all", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      if (!res.ok) {
        this.#notificationsError = t("notifications.actionError", lang);
        return;
      }
      await this.#loadNotifications();
      this.dispatchEvent(
        new CustomEvent("t0-auth-refresh", { bubbles: true, composed: true }),
      );
    } catch {
      this.#notificationsError = t("notifications.actionError", lang);
    }
  }

  async #runBackfill() {
    if (this.#backfillBusy) return;
    const lang = this.context?.lang ?? "nb";
    this.#backfillBusy = true;
    this.#backfillFeedback = null;
    try {
      const res = await fetch("/api/global-athletes/backfill", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        racesProcessed?: number;
        athletesCreated?: number;
        linksCreated?: number;
        linksUpdated?: number;
      };
      if (!res.ok) {
        this.#backfillFeedback = {
          message: data.error || t("athletes.backfillError", lang),
          isError: true,
        };
        return;
      }
      const linksTotal = (data.linksCreated ?? 0) + (data.linksUpdated ?? 0);
      this.#backfillFeedback = {
        message: t("athletes.backfillDone", lang, {
          races: data.racesProcessed ?? 0,
          athletes: data.athletesCreated ?? 0,
          links: linksTotal,
        }),
        isError: false,
      };
      await this.#loadAthletes();
    } catch {
      this.#backfillFeedback = {
        message: t("athletes.backfillError", lang),
        isError: true,
      };
    } finally {
      this.#backfillBusy = false;
    }
  }

  #startEditProfile(entry: NormalizedGlobalAthlete) {
    const a = entry.athlete;
    this.#profileError = "";
    this.#profileDraft = {
      ulid: a.ulid,
      canonicalName: a.canonicalName ?? "",
      gn: a.gn ?? "",
      fn: a.fn ?? "",
      birthYear: a.birthYear ? String(a.birthYear) : "",
      gender: a.gender ?? "",
      club: a.club ?? "",
      country: a.country ?? "",
    };
  }

  async #saveProfile(e: SubmitEvent) {
    e.preventDefault();
    const draft = this.#profileDraft;
    if (!draft || this.#profileSaving) return;
    const lang = this.context?.lang ?? "nb";
    this.#profileSaving = true;
    this.#profileError = "";
    const parsedYear = draft.birthYear.trim() ? Number(draft.birthYear.trim()) : null;
    try {
      const res = await fetch(
        `/api/global-athletes/${encodeURIComponent(draft.ulid)}`,
        {
          method: "PATCH",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            canonicalName: draft.canonicalName.trim(),
            gn: draft.gn.trim(),
            fn: draft.fn.trim(),
            birthYear: Number.isFinite(parsedYear) ? parsedYear : null,
            gender: draft.gender || null,
            club: draft.club.trim() || null,
            country: draft.country.trim().toUpperCase() || null,
          }),
        },
      );
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        this.#profileError = data.error || t("athletes.profileSaveError", lang);
        return;
      }
      const ulid = draft.ulid;
      this.#profileDraft = null;
      await this.#refreshAfterMutation(ulid);
    } catch {
      this.#profileError = t("athletes.profileSaveError", lang);
    } finally {
      this.#profileSaving = false;
    }
  }

  #startAddBinding(athleteUlid: string) {
    this.#bindingErrors = { ...this.#bindingErrors, [athleteUlid]: "" };
    this.#bindingDraft = {
      athleteUlid,
      providerPreset: "fis",
      customProvider: "",
      externalId: "",
      externalLabel: "",
      status: "approved",
      note: "",
    };
  }

  #startEditBinding(athleteUlid: string, b: AthleteBindingRecord) {
    const lower = b.provider.trim().toLowerCase();
    const isKnown = (KNOWN_PROVIDERS as readonly string[]).includes(lower);
    this.#bindingErrors = { ...this.#bindingErrors, [athleteUlid]: "" };
    this.#bindingDraft = {
      id: b.id,
      athleteUlid,
      providerPreset: isKnown ? lower : "__custom__",
      customProvider: isKnown ? "" : b.provider,
      externalId: b.externalId,
      externalLabel: b.externalLabel ?? "",
      status: b.status,
      note: b.note ?? "",
    };
  }

  async #saveBindingDraft(e: SubmitEvent) {
    e.preventDefault();
    const draft = this.#bindingDraft;
    if (!draft || this.#bindingSaving) return;
    const lang = this.context?.lang ?? "nb";
    const provider = draft.providerPreset === "__custom__"
      ? draft.customProvider.trim().toLowerCase()
      : draft.providerPreset;
    const externalId = draft.externalId.trim();
    if (!provider || !externalId) {
      this.#bindingErrors = {
        ...this.#bindingErrors,
        [draft.athleteUlid]: t("athletes.bindingActionError", lang),
      };
      return;
    }
    this.#bindingSaving = true;
    this.#bindingErrors = { ...this.#bindingErrors, [draft.athleteUlid]: "" };
    try {
      const url = draft.id
        ? `/api/athlete-bindings/${encodeURIComponent(draft.id)}`
        : `/api/global-athletes/${encodeURIComponent(draft.athleteUlid)}/bindings`;
      const method = draft.id ? "PATCH" : "POST";
      const res = await fetch(url, {
        method,
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          provider,
          externalId,
          externalLabel: draft.externalLabel.trim() || null,
          status: draft.status,
          note: draft.note.trim() || null,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        this.#bindingErrors = {
          ...this.#bindingErrors,
          [draft.athleteUlid]: data.error || t("athletes.bindingActionError", lang),
        };
        return;
      }
      const ulid = draft.athleteUlid;
      this.#bindingDraft = null;
      await this.#refreshAfterMutation(ulid);
    } catch {
      this.#bindingErrors = {
        ...this.#bindingErrors,
        [draft.athleteUlid]: t("athletes.bindingActionError", lang),
      };
    } finally {
      this.#bindingSaving = false;
    }
  }

  async #bindingAction(
    athleteUlid: string,
    bindingId: string,
    action: "approve" | "reject" | "delete",
  ) {
    if (this.#bindingActionBusyId) return;
    const lang = this.context?.lang ?? "nb";
    this.#bindingActionBusyId = bindingId;
    this.#bindingErrors = { ...this.#bindingErrors, [athleteUlid]: "" };
    try {
      let url = "";
      let method: "POST" | "DELETE" = "POST";
      switch (action) {
        case "approve":
          url = `/api/athlete-bindings/${encodeURIComponent(bindingId)}/approve`;
          method = "POST";
          break;
        case "reject":
          url = `/api/athlete-bindings/${encodeURIComponent(bindingId)}/reject`;
          method = "POST";
          break;
        case "delete":
          url = `/api/athlete-bindings/${encodeURIComponent(bindingId)}`;
          method = "DELETE";
          break;
      }
      const res = await fetch(url, {
        method,
        credentials: "same-origin",
        ...(method === "POST"
          ? {
            headers: { "content-type": "application/json" },
            body: "{}",
          }
          : {}),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        this.#bindingErrors = {
          ...this.#bindingErrors,
          [athleteUlid]: data.error || t("athletes.bindingActionError", lang),
        };
        return;
      }
      await this.#refreshAfterMutation(athleteUlid);
    } catch {
      this.#bindingErrors = {
        ...this.#bindingErrors,
        [athleteUlid]: t("athletes.bindingActionError", lang),
      };
    } finally {
      this.#bindingActionBusyId = "";
    }
  }

  async #splitRaceLink(athleteUlid: string, raceId: string, localAthleteId: string) {
    const key = `${athleteUlid}:${raceId}:${localAthleteId}`;
    if (this.#splitBusyKey) return;
    const lang = this.context?.lang ?? "nb";
    this.#splitBusyKey = key;
    this.#splitErrors = { ...this.#splitErrors, [athleteUlid]: "" };
    try {
      const res = await fetch(
        `/api/global-athletes/${encodeURIComponent(athleteUlid)}/split`,
        {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ raceId, localAthleteId }),
        },
      );
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        this.#splitErrors = {
          ...this.#splitErrors,
          [athleteUlid]: data.error || t("athletes.splitError", lang),
        };
        return;
      }
      await this.#refreshAfterMutation(athleteUlid);
    } catch {
      this.#splitErrors = {
        ...this.#splitErrors,
        [athleteUlid]: t("athletes.splitError", lang),
      };
    } finally {
      this.#splitBusyKey = "";
    }
  }

  async #mergeAthlete(e: SubmitEvent, sourceUlid: string) {
    e.preventDefault();
    const targetUlid = this.#mergeTargetUlid.trim();
    if (!targetUlid || this.#mergeBusy) return;
    const lang = this.context?.lang ?? "nb";
    this.#mergeBusy = true;
    this.#mergeError = "";
    try {
      const res = await fetch(
        `/api/global-athletes/${encodeURIComponent(sourceUlid)}/merge`,
        {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ targetUlid }),
        },
      );
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        this.#mergeError = data.error || t("athletes.mergeError", lang);
        return;
      }
      this.#mergeOpenUlid = "";
      this.#mergeTargetUlid = "";
      this.#focusedAthlete = null;
      await this.#refreshAfterMutation();
    } catch {
      this.#mergeError = t("athletes.mergeError", lang);
    } finally {
      this.#mergeBusy = false;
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
      `/api/auth/google?popup=1&returnTo=${encodeURIComponent("/athletes")}`,
      "nanotime-auth",
      `popup=yes,width=${width},height=${height},left=${left},top=${top}`,
    );
    if (popup) {
      e.preventDefault();
      popup.focus();
    }
  };

  #onFilterSubmit = (e: SubmitEvent) => {
    e.preventDefault();
    void this.#loadAthletes();
  };

  #onResetFilters = () => {
    this.#searchQuery = "";
    this.#statusFilter = "all";
    this.#orgFilter = "";
    this.#focusedAthlete = null;
    void this.#loadAthletes();
  };

  #renderNotificationMessage(n: NotificationItem, lang: string): string {
    const data = parseNotificationData(n.messageData);
    const actor = n.actorName || n.actorEmail;
    const athlete = data.athleteName || n.athleteUlid;
    const provider = n.provider ? providerLabel(n.provider, lang) : "";
    const externalId = n.externalId ?? "";

    switch (n.eventType) {
      case "claim_submitted":
        return t("notifications.claimSubmittedMsg", lang, {
          actor,
          athlete,
          provider,
          externalId,
        });
      case "operator_approved_binding":
        return t("notifications.operatorApprovedMsg", lang, {
          actor,
          athlete,
          provider,
          externalId,
        });
      default:
        return t("notifications.genericMsg", lang, { actor, athlete });
    }
  }

  #renderNotificationsPanel(lang: string) {
    return html`
      <section class="t0-surface-card t0-notifications-panel">
        <div class="t0-section-heading-row">
          <div class="t0-notifications-title-group">
            <h2 class="t0-section-heading">${t("notifications.title", lang)}</h2>
            ${this.#unreadCount > 0
              ? html`
                <span class="t0-unread-badge mono">
                  ${t("notifications.unreadCount", lang, { count: this.#unreadCount })}
                </span>
              `
              : null}
          </div>
          ${this.#notifications.some((n) => !n.read)
            ? html`
              <button
                type="button"
                class="t0-btn-secondary"
                @click="${() => this.#markAllNotificationsRead()}"
              >
                ${t("notifications.markAllRead", lang)}
              </button>
            `
            : null}
        </div>

        ${this.#notificationsLoading
          ? html`<p class="text-sm text-muted-foreground">${t("account.loading", lang)}</p>`
          : this.#notificationsError
          ? html`<p class="t0-form-error" role="alert">${this.#notificationsError}</p>`
          : this.#notifications.length === 0
          ? html`<p class="text-sm text-muted-foreground">${t("notifications.empty", lang)}</p>`
          : html`
            <ul class="t0-notification-list">
              ${this.#notifications.map((n) => {
                const parsed = parseNotificationData(n.messageData);
                return html`
                  <li class="t0-notification-item${n.read ? "" : " t0-notification-unread"}">
                    <div class="t0-notification-body">
                      <div class="t0-notification-meta">
                        <span class="t0-role-pill mono">
                          ${notificationBadgeText(n.eventType, lang)}
                        </span>
                        <span class="text-xs text-muted-foreground mono">
                          ${formatShortTimestamp(n.createdAt, lang)}
                        </span>
                      </div>
                      <p class="t0-notification-text">
                        ${this.#renderNotificationMessage(n, lang)}
                      </p>
                      ${parsed.orgNames && parsed.orgNames.length > 0
                        ? html`
                          <p class="text-xs text-muted-foreground">
                            ${t("notifications.operatorApprovedOrgs", lang, {
                              orgs: parsed.orgNames.join(", "),
                            })}
                          </p>
                        `
                        : null}
                    </div>
                    <div class="t0-notification-actions">
                      <button
                        type="button"
                        class="t0-btn-primary"
                        @click="${() => this.#reviewFromNotification(n)}"
                      >
                        ${t("notifications.review", lang)}
                      </button>
                      ${!n.read
                        ? html`
                          <button
                            type="button"
                            class="t0-btn-secondary"
                            @click="${() => this.#markNotificationRead(n.id)}"
                          >
                            ${t("notifications.markRead", lang)}
                          </button>
                        `
                        : null}
                      <button
                        type="button"
                        class="t0-btn-secondary"
                        @click="${() => this.#dismissNotification(n.id)}"
                      >
                        ${t("notifications.dismiss", lang)}
                      </button>
                    </div>
                  </li>
                `;
              })}
            </ul>
          `}
      </section>
    `;
  }

  #renderProfileEditor(draft: ProfileEditDraft, lang: string) {
    return html`
      <form class="t0-athlete-inline-form" @submit="${this.#saveProfile}">
        <div class="t0-athlete-form-grid">
          <div class="t0-field">
            <label class="t0-label" for="t0-edit-name">${t("athletes.canonicalName", lang)}</label>
            <input
              id="t0-edit-name"
              type="text"
              class="t0-input"
              required
              .value="${draft.canonicalName}"
              @input="${(e: InputEvent) => {
                this.#profileDraft = {
                  ...draft,
                  canonicalName: (e.target as HTMLInputElement).value,
                };
              }}"
            />
          </div>
          <div class="t0-field">
            <label class="t0-label" for="t0-edit-gn">${t("athletes.firstName", lang)}</label>
            <input
              id="t0-edit-gn"
              type="text"
              class="t0-input"
              .value="${draft.gn}"
              @input="${(e: InputEvent) => {
                this.#profileDraft = {
                  ...draft,
                  gn: (e.target as HTMLInputElement).value,
                };
              }}"
            />
          </div>
          <div class="t0-field">
            <label class="t0-label" for="t0-edit-fn">${t("athletes.lastName", lang)}</label>
            <input
              id="t0-edit-fn"
              type="text"
              class="t0-input"
              .value="${draft.fn}"
              @input="${(e: InputEvent) => {
                this.#profileDraft = {
                  ...draft,
                  fn: (e.target as HTMLInputElement).value,
                };
              }}"
            />
          </div>
          <div class="t0-field">
            <label class="t0-label" for="t0-edit-year">${t("athletes.birthYear", lang)}</label>
            <input
              id="t0-edit-year"
              type="number"
              min="1850"
              max="2100"
              class="t0-input"
              .value="${draft.birthYear}"
              @input="${(e: InputEvent) => {
                this.#profileDraft = {
                  ...draft,
                  birthYear: (e.target as HTMLInputElement).value,
                };
              }}"
            />
          </div>
          <div class="t0-field">
            <label class="t0-label" for="t0-edit-gender">${t("athletes.gender", lang)}</label>
            <select
              id="t0-edit-gender"
              class="t0-input"
              .value="${draft.gender}"
              @change="${(e: Event) => {
                this.#profileDraft = {
                  ...draft,
                  gender: (e.target as HTMLSelectElement).value,
                };
              }}"
            >
              <option value="">${t("athletes.genderUnset", lang)}</option>
              <option value="f">${t("common.women", lang)}</option>
              <option value="m">${t("common.men", lang)}</option>
            </select>
          </div>
          <div class="t0-field">
            <label class="t0-label" for="t0-edit-club">${t("athletes.club", lang)}</label>
            <input
              id="t0-edit-club"
              type="text"
              class="t0-input"
              .value="${draft.club}"
              @input="${(e: InputEvent) => {
                this.#profileDraft = {
                  ...draft,
                  club: (e.target as HTMLInputElement).value,
                };
              }}"
            />
          </div>
          <div class="t0-field">
            <label class="t0-label" for="t0-edit-country">${t("athletes.country", lang)}</label>
            <input
              id="t0-edit-country"
              type="text"
              maxlength="3"
              class="t0-input mono"
              .value="${draft.country}"
              @input="${(e: InputEvent) => {
                this.#profileDraft = {
                  ...draft,
                  country: (e.target as HTMLInputElement).value,
                };
              }}"
            />
          </div>
        </div>

        ${this.#profileError
          ? html`<p class="t0-form-error" role="alert">${this.#profileError}</p>`
          : null}

        <div class="t0-form-actions">
          <button type="submit" class="t0-btn-primary" ?disabled="${this.#profileSaving}">
            ${this.#profileSaving ? t("athletes.saving", lang) : t("athletes.saveProfile", lang)}
          </button>
          <button
            type="button"
            class="t0-btn-secondary"
            @click="${() => {
              this.#profileDraft = null;
              this.#profileError = "";
            }}"
          >
            ${t("athletes.cancel", lang)}
          </button>
        </div>
      </form>
    `;
  }

  #renderBindingForm(draft: BindingDraft, lang: string) {
    return html`
      <form class="t0-athlete-inline-form" @submit="${this.#saveBindingDraft}">
        <div class="t0-athlete-form-grid">
          <div class="t0-field">
            <label class="t0-label" for="t0-bind-provider">${t("athletes.provider", lang)}</label>
            <select
              id="t0-bind-provider"
              class="t0-input"
              .value="${draft.providerPreset}"
              @change="${(e: Event) => {
                this.#bindingDraft = {
                  ...draft,
                  providerPreset: (e.target as HTMLSelectElement).value,
                };
              }}"
            >
              ${KNOWN_PROVIDERS.map((p) =>
                html`<option value="${p}">${providerLabel(p, lang)}</option>`
              )}
              <option value="__custom__">${t("athletes.providerCustom", lang)}</option>
            </select>
          </div>
          ${draft.providerPreset === "__custom__"
            ? html`
              <div class="t0-field">
                <label class="t0-label" for="t0-bind-custom">${t("athletes.providerCustom", lang)}</label>
                <input
                  id="t0-bind-custom"
                  type="text"
                  required
                  class="t0-input mono"
                  placeholder="${t("athletes.providerPlaceholder", lang)}"
                  .value="${draft.customProvider}"
                  @input="${(e: InputEvent) => {
                    this.#bindingDraft = {
                      ...draft,
                      customProvider: (e.target as HTMLInputElement).value,
                    };
                  }}"
                />
              </div>
            `
            : null}
          <div class="t0-field">
            <label class="t0-label" for="t0-bind-ext-id">${t("athletes.externalId", lang)}</label>
            <input
              id="t0-bind-ext-id"
              type="text"
              required
              class="t0-input mono"
              placeholder="${t("athletes.externalIdPlaceholder", lang)}"
              .value="${draft.externalId}"
              @input="${(e: InputEvent) => {
                this.#bindingDraft = {
                  ...draft,
                  externalId: (e.target as HTMLInputElement).value,
                };
              }}"
            />
          </div>
          <div class="t0-field">
            <label class="t0-label" for="t0-bind-label">${t("athletes.externalLabel", lang)}</label>
            <input
              id="t0-bind-label"
              type="text"
              class="t0-input"
              placeholder="${t("athletes.externalLabelPlaceholder", lang)}"
              .value="${draft.externalLabel}"
              @input="${(e: InputEvent) => {
                this.#bindingDraft = {
                  ...draft,
                  externalLabel: (e.target as HTMLInputElement).value,
                };
              }}"
            />
          </div>
          <div class="t0-field">
            <label class="t0-label" for="t0-bind-status">${t("athletes.bindingStatus", lang)}</label>
            <select
              id="t0-bind-status"
              class="t0-input"
              .value="${draft.status}"
              @change="${(e: Event) => {
                this.#bindingDraft = {
                  ...draft,
                  status: (e.target as HTMLSelectElement).value as BindingStatus,
                };
              }}"
            >
              <option value="approved">${t("signup.statusApproved", lang)}</option>
              <option value="pending">${t("signup.statusPending", lang)}</option>
              <option value="rejected">${t("signup.statusRejected", lang)}</option>
            </select>
          </div>
          <div class="t0-field">
            <label class="t0-label" for="t0-bind-note">${t("athletes.bindingNote", lang)}</label>
            <input
              id="t0-bind-note"
              type="text"
              class="t0-input"
              .value="${draft.note}"
              @input="${(e: InputEvent) => {
                this.#bindingDraft = {
                  ...draft,
                  note: (e.target as HTMLInputElement).value,
                };
              }}"
            />
          </div>
        </div>
        <div class="t0-form-actions">
          <button type="submit" class="t0-btn-primary" ?disabled="${this.#bindingSaving}">
            ${this.#bindingSaving ? t("athletes.saving", lang) : t("athletes.saveBinding", lang)}
          </button>
          <button
            type="button"
            class="t0-btn-secondary"
            @click="${() => {
              this.#bindingDraft = null;
            }}"
          >
            ${t("athletes.cancel", lang)}
          </button>
        </div>
      </form>
    `;
  }

  #renderAthleteCard(
    entry: NormalizedGlobalAthlete,
    lang: string,
    isFocused = false,
  ) {
    const a = entry.athlete;
    const isEditingProfile = this.#profileDraft?.ulid === a.ulid;
    const activeBindingDraft = this.#bindingDraft?.athleteUlid === a.ulid
      ? this.#bindingDraft
      : null;
    const bindingError = this.#bindingErrors[a.ulid] ?? "";
    const splitError = this.#splitErrors[a.ulid] ?? "";
    const genderText = genderLabel(a.gender, lang);
    const totalRaces = entry.races.length + entry.privateRaceCount;
    const mergeOpen = this.#mergeOpenUlid === a.ulid;

    return html`
      <article
        id="athlete-${a.ulid}"
        class="t0-surface-card t0-athlete-card${isFocused ? " t0-athlete-card-focused" : ""}"
      >
        <div class="t0-athlete-card-head">
          <div class="t0-athlete-card-title">
            <div class="t0-athlete-name-line">
              <h3 class="t0-athlete-card-name">${a.canonicalName}</h3>
              ${isFocused
                ? html`<span class="t0-role-pill mono">${t("athletes.focusedAthlete", lang)}</span>`
                : null}
            </div>
            <span class="t0-signup-ulid mono">${a.ulid}</span>
          </div>

          <div class="t0-athlete-card-head-actions">
            ${entry.canManage
              ? html`
                <button
                  type="button"
                  class="t0-btn-secondary"
                  aria-label="${t("athletes.editProfile", lang)}"
                  title="${t("athletes.editProfile", lang)}"
                  @click="${() => this.#startEditProfile(entry)}"
                >
                  ${t0Icon("pencil", { style: "font-size: 0.95rem;" })}
                  <span>${t("info.edit", lang)}</span>
                </button>
              `
              : html`
                <span class="t0-readonly-pill">${t("athletes.readOnlyScope", lang)}</span>
              `}
          </div>
        </div>

        <div class="t0-signup-meta-grid">
          ${a.club ? html`<span class="t0-signup-meta-chip">${a.club}</span>` : null}
          ${a.birthYear
            ? html`<span class="t0-signup-meta-chip mono">${t("signup.bornYear", lang, { year: a.birthYear })}</span>`
            : null}
          ${genderText ? html`<span class="t0-signup-meta-chip">${genderText}</span>` : null}
          ${a.country
            ? html`
              <span class="t0-signup-meta-chip t0-signup-country-chip">
                ${flagIcon(a.country)}
                <span class="mono">${a.country}</span>
              </span>
            `
            : null}
          ${totalRaces > 0
            ? html`<span class="t0-signup-meta-chip">${t("signup.raceCount", lang, { count: totalRaces })}</span>`
            : null}
          ${entry.privateRaceCount > 0
            ? html`
              <span class="t0-signup-meta-chip t0-signup-private-chip">
                ${t0Icon("lock", { style: "font-size: 0.8rem;" })}
                <span>${t("signup.privateRaceCount", lang, { count: entry.privateRaceCount })}</span>
              </span>
            `
            : null}
        </div>

        ${isEditingProfile && this.#profileDraft
          ? this.#renderProfileEditor(this.#profileDraft, lang)
          : null}

        <div class="t0-athlete-subsection">
          <div class="t0-section-heading-row">
            <h4 class="t0-athlete-subheading">${t("athletes.bindingsTitle", lang)}</h4>
            ${entry.canManage
              ? html`
                <button
                  type="button"
                  class="t0-btn-secondary"
                  @click="${() => this.#startAddBinding(a.ulid)}"
                >
                  ${t0Icon("plus", { style: "font-size: 0.9rem;" })}
                  <span>${t("athletes.addBinding", lang)}</span>
                </button>
              `
              : null}
          </div>

          ${bindingError
            ? html`<p class="t0-form-error" role="alert">${bindingError}</p>`
            : null}

          ${activeBindingDraft && !activeBindingDraft.id
            ? this.#renderBindingForm(activeBindingDraft, lang)
            : null}

          ${entry.bindings.length === 0
            ? html`<p class="text-xs text-muted-foreground">${t("athletes.noBindings", lang)}</p>`
            : html`
              <ul class="t0-binding-list">
                ${entry.bindings.map((b) => {
                  const isEditingThis = activeBindingDraft?.id === b.id;
                  const busy = this.#bindingActionBusyId === b.id;
                  const submitter = b.submittedByName || b.submittedByEmail || "";
                  return html`
                    <li class="t0-binding-item">
                      <div class="t0-binding-row">
                        <div class="t0-binding-info">
                          <div class="t0-binding-badges">
                            <span class="t0-provider-pill mono">
                              ${providerLabel(b.provider, lang)}
                            </span>
                            <span class="t0-binding-extid mono">${b.externalId}</span>
                            ${b.externalLabel
                              ? html`<span class="text-xs text-muted-foreground">${b.externalLabel}</span>`
                              : null}
                            <span class="${statusPillClass(b.status)}">
                              ${statusLabel(b.status, lang)}
                            </span>
                          </div>
                          ${submitter || b.reviewedByEmail || b.note
                            ? html`
                              <div class="t0-binding-audit text-xs text-muted-foreground">
                                ${submitter
                                  ? html`<span>${t("athletes.submittedBy", lang, { who: submitter })}</span>`
                                  : null}
                                ${b.reviewedByEmail
                                  ? html`<span>${t("athletes.reviewedBy", lang, { who: b.reviewedByEmail })}</span>`
                                  : null}
                                ${b.note ? html`<span>${b.note}</span>` : null}
                              </div>
                            `
                            : null}
                        </div>

                        ${entry.canManage
                          ? html`
                            <div class="t0-binding-actions">
                              ${b.status !== "approved"
                                ? html`
                                  <button
                                    type="button"
                                    class="t0-btn-primary"
                                    ?disabled="${busy}"
                                    @click="${() => this.#bindingAction(a.ulid, b.id, "approve")}"
                                  >
                                    ${t("athletes.approve", lang)}
                                  </button>
                                `
                                : null}
                              ${b.status !== "rejected"
                                ? html`
                                  <button
                                    type="button"
                                    class="t0-btn-secondary"
                                    ?disabled="${busy}"
                                    @click="${() => this.#bindingAction(a.ulid, b.id, "reject")}"
                                  >
                                    ${t("athletes.reject", lang)}
                                  </button>
                                `
                                : null}
                              <button
                                type="button"
                                class="t0-btn-secondary"
                                aria-label="${t("athletes.editBinding", lang)}"
                                title="${t("athletes.editBinding", lang)}"
                                ?disabled="${busy}"
                                @click="${() => this.#startEditBinding(a.ulid, b)}"
                              >
                                ${t0Icon("pencil", { style: "font-size: 0.9rem;" })}
                              </button>
                              <button
                                type="button"
                                class="t0-info-btn-danger"
                                aria-label="${t("athletes.deleteBinding", lang)}"
                                title="${t("athletes.deleteBinding", lang)}"
                                ?disabled="${busy}"
                                @click="${() => this.#bindingAction(a.ulid, b.id, "delete")}"
                              >
                                ${t0Icon("trash", { style: "font-size: 0.9rem;" })}
                              </button>
                            </div>
                          `
                          : null}
                      </div>
                      ${isEditingThis && activeBindingDraft
                        ? this.#renderBindingForm(activeBindingDraft, lang)
                        : null}
                    </li>
                  `;
                })}
              </ul>
            `}
        </div>

        <div class="t0-athlete-subsection">
          <h4 class="t0-athlete-subheading">${t("athletes.racesTitle", lang)}</h4>
          ${splitError
            ? html`<p class="t0-form-error" role="alert">${splitError}</p>`
            : null}
          ${entry.races.length === 0
            ? html`<p class="text-xs text-muted-foreground">${t("athletes.noRaces", lang)}</p>`
            : html`
              <ul class="t0-athlete-race-list">
                ${entry.races.map((r) => {
                  const splitKey = `${a.ulid}:${r.raceId}:${r.localAthleteId}`;
                  const splitting = this.#splitBusyKey === splitKey;
                  return html`
                    <li class="t0-athlete-race-item">
                      <div class="t0-athlete-race-meta">
                        <a href="/race/${encodeURIComponent(r.raceId)}" class="t0-signup-race-link">
                          ${r.public === false ? t0Icon("lock", { style: "font-size: 0.85rem;" }) : null}
                          <span>${r.raceName || r.name || r.raceId}</span>
                        </a>
                        ${r.date ? html`<span class="t0-signup-meta-chip mono">${r.date}</span>` : null}
                        ${r.orgName ? html`<span class="t0-signup-meta-chip">${r.orgName}</span>` : null}
                        ${r.cat ? html`<span class="t0-signup-meta-chip">${r.cat}</span>` : null}
                        ${r.bib !== undefined && r.bib !== null
                          ? html`<span class="t0-signup-meta-chip mono">${t("signup.bibNumber", lang, { bib: r.bib })}</span>`
                          : null}
                        <span class="t0-signup-meta-chip mono">
                          ${t("athletes.localIdLabel", lang, { id: r.localAthleteId })}
                        </span>
                      </div>
                      ${entry.canManage && entry.races.length > 1
                        ? html`
                          <button
                            type="button"
                            class="t0-btn-secondary"
                            ?disabled="${Boolean(this.#splitBusyKey)}"
                            @click="${() => this.#splitRaceLink(a.ulid, r.raceId, r.localAthleteId)}"
                          >
                            ${splitting ? t("athletes.splitting", lang) : t("athletes.splitAction", lang)}
                          </button>
                        `
                        : null}
                    </li>
                  `;
                })}
              </ul>
            `}
        </div>

        ${entry.canManage
          ? html`
            <div class="t0-athlete-subsection">
              <div class="t0-section-heading-row">
                <h4 class="t0-athlete-subheading">${t("athletes.mergeTitle", lang)}</h4>
                <button
                  type="button"
                  class="t0-btn-secondary"
                  @click="${() => {
                    this.#mergeOpenUlid = mergeOpen ? "" : a.ulid;
                    this.#mergeTargetUlid = "";
                    this.#mergeError = "";
                  }}"
                >
                  ${mergeOpen ? t("athletes.cancel", lang) : t("athletes.mergeConfirm", lang)}
                </button>
              </div>
              ${mergeOpen
                ? html`
                  <form
                    class="t0-athlete-merge-form"
                    @submit="${(e: SubmitEvent) => this.#mergeAthlete(e, a.ulid)}"
                  >
                    <label class="t0-sr-only" for="t0-merge-${a.ulid}">
                      ${t("athletes.mergeTargetLabel", lang)}
                    </label>
                    <input
                      id="t0-merge-${a.ulid}"
                      type="text"
                      required
                      class="t0-input mono"
                      placeholder="${t("athletes.mergeTargetPlaceholder", lang)}"
                      .value="${this.#mergeTargetUlid}"
                      @input="${(e: InputEvent) => {
                        this.#mergeTargetUlid = (e.target as HTMLInputElement).value;
                      }}"
                    />
                    <button
                      type="submit"
                      class="t0-btn-primary"
                      ?disabled="${this.#mergeBusy}"
                    >
                      ${this.#mergeBusy ? t("athletes.merging", lang) : t("athletes.mergeConfirm", lang)}
                    </button>
                  </form>
                  ${this.#mergeError
                    ? html`<p class="t0-form-error" role="alert">${this.#mergeError}</p>`
                    : null}
                `
                : null}
            </div>
          `
          : null}
      </article>
    `;
  }

  override render() {
    const lang = this.context?.lang ??
      document.querySelector("n0-app")?.getAttribute("lang") ??
      "nb";
    const auth = this.context?.auth;
    const user = auth?.user ?? null;
    const isAdmin = user?.role === "admin";
    const isAuthorized = Boolean(
      user && (user.role === "admin" || user.role === "operator"),
    );

    const focusedUlid = this.#focusedAthlete?.athlete.ulid ?? "";
    const showDedicatedFocus = Boolean(
      this.#focusedAthlete &&
        !this.#athletes.some((a) => a.athlete.ulid === focusedUlid),
    );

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
                <h1 class="t0-page-title">${t("athletes.title", lang)}</h1>
                <p class="text-sm text-muted-foreground">${t("athletes.signInBody", lang)}</p>
                <div class="t0-page-actions">
                  <a
                    href="/api/auth/google?returnTo=%2Fathletes"
                    class="t0-signin-provider"
                    @click="${this.#onGoogleSignIn}"
                  >
                    ${googleLogoSvg()}
                    <span>${t("auth.signInWithGoogle", lang)}</span>
                  </a>
                </div>
              </section>
            `
            : !isAuthorized
            ? html`
              <section class="t0-surface-card t0-account-signed-out">
                <h1 class="t0-page-title">${t("athletes.noAccessTitle", lang)}</h1>
                <p class="text-sm text-muted-foreground">${t("athletes.noAccessBody", lang)}</p>
                <div class="t0-page-actions">
                  <a href="/signup" class="t0-btn-primary">
                    ${t0Icon("tag", { style: "font-size: 0.95rem;" })}
                    <span>${t("auth.claimAthlete", lang)}</span>
                  </a>
                  <a href="/account" class="t0-btn-secondary">
                    ${t0Icon("user", { style: "font-size: 0.95rem;" })}
                    <span>${t("auth.account", lang)}</span>
                  </a>
                </div>
              </section>
            `
            : html`
              <div class="t0-account-layout">
                <section class="t0-surface-card t0-athletes-header">
                  <div class="t0-athletes-title-block">
                    <h1 class="t0-page-title">${t("athletes.title", lang)}</h1>
                    <p class="text-sm text-muted-foreground">${t("athletes.subtitle", lang)}</p>
                  </div>
                  ${isAdmin
                    ? html`
                      <div class="t0-athletes-header-actions">
                        <button
                          type="button"
                          class="t0-btn-secondary"
                          ?disabled="${this.#backfillBusy}"
                          @click="${() => this.#runBackfill()}"
                        >
                          ${this.#backfillBusy
                            ? t("athletes.backfillRunning", lang)
                            : t("athletes.backfillButton", lang)}
                        </button>
                      </div>
                    `
                    : null}
                  ${this.#backfillFeedback
                    ? html`
                      <p
                        class="${this.#backfillFeedback.isError ? "t0-form-error" : "t0-form-success"} t0-athletes-feedback"
                        role="${this.#backfillFeedback.isError ? "alert" : "status"}"
                      >
                        ${this.#backfillFeedback.message}
                      </p>
                    `
                    : null}
                </section>

                ${isAdmin ? this.#renderNotificationsPanel(lang) : null}

                <section class="t0-surface-card t0-athletes-filters-card">
                  <form class="t0-athletes-filter-bar" @submit="${this.#onFilterSubmit}">
                    <div class="t0-field">
                      <label class="t0-label" for="t0-athletes-q">
                        ${t("athletes.searchLabel", lang)}
                      </label>
                      <input
                        id="t0-athletes-q"
                        type="search"
                        class="t0-input"
                        placeholder="${t("athletes.searchPlaceholder", lang)}"
                        .value="${this.#searchQuery}"
                        @input="${(e: InputEvent) => {
                          this.#searchQuery = (e.target as HTMLInputElement).value;
                        }}"
                      />
                    </div>

                    <div class="t0-field">
                      <label class="t0-label" for="t0-athletes-status">
                        ${t("athletes.statusFilterLabel", lang)}
                      </label>
                      <select
                        id="t0-athletes-status"
                        class="t0-input"
                        .value="${this.#statusFilter}"
                        @change="${(e: Event) => {
                          this.#statusFilter = (e.target as HTMLSelectElement).value as StatusFilter;
                          void this.#loadAthletes();
                        }}"
                      >
                        <option value="all">${t("athletes.statusAll", lang)}</option>
                        <option value="pending">${t("athletes.statusPending", lang)}</option>
                        <option value="approved">${t("athletes.statusApproved", lang)}</option>
                        <option value="rejected">${t("athletes.statusRejected", lang)}</option>
                        <option value="unlinked">${t("athletes.statusUnlinked", lang)}</option>
                      </select>
                    </div>

                    <div class="t0-field">
                      <label class="t0-label" for="t0-athletes-org">
                        ${t("athletes.orgFilterLabel", lang)}
                      </label>
                      <select
                        id="t0-athletes-org"
                        class="t0-input"
                        .value="${this.#orgFilter}"
                        @change="${(e: Event) => {
                          this.#orgFilter = (e.target as HTMLSelectElement).value;
                          void this.#loadAthletes();
                        }}"
                      >
                        <option value="">${t("athletes.orgAll", lang)}</option>
                        ${this.#orgs.map((org) =>
                          html`<option value="${org.id}">${org.name}</option>`
                        )}
                      </select>
                    </div>

                    <div class="t0-athletes-filter-actions">
                      <button type="submit" class="t0-btn-primary">
                        ${t0Icon("search", { style: "font-size: 0.95rem;" })}
                        <span>${t("signup.searchButton", lang)}</span>
                      </button>
                      <button
                        type="button"
                        class="t0-btn-secondary"
                        @click="${this.#onResetFilters}"
                      >
                        ${t("common.reset", lang)}
                      </button>
                    </div>
                  </form>
                </section>

                ${showDedicatedFocus && this.#focusedAthlete
                  ? html`
                    <div class="t0-focused-wrap">
                      <div class="t0-section-heading-row">
                        <span class="text-xs font-semibold">${t("athletes.focusedAthlete", lang)}</span>
                        <button
                          type="button"
                          class="t0-btn-secondary"
                          @click="${() => {
                            this.#focusedAthlete = null;
                          }}"
                        >
                          ${t("athletes.clearFocus", lang)}
                        </button>
                      </div>
                      ${this.#renderAthleteCard(this.#focusedAthlete, lang, true)}
                    </div>
                  `
                  : null}

                ${this.#loading
                  ? html`
                    <section class="t0-surface-card">
                      <p class="text-sm text-muted-foreground">${t("athletes.loadingList", lang)}</p>
                    </section>
                  `
                  : this.#error
                  ? html`
                    <section class="t0-surface-card">
                      <p class="t0-form-error" role="alert">${this.#error}</p>
                    </section>
                  `
                  : this.#athletes.length === 0
                  ? html`
                    <section class="t0-surface-card">
                      <p class="text-sm text-muted-foreground">${t("athletes.emptyList", lang)}</p>
                    </section>
                  `
                  : html`
                    <div class="t0-athletes-list">
                      ${this.#athletes.map((entry) =>
                        this.#renderAthleteCard(entry, lang, entry.athlete.ulid === focusedUlid)
                      )}
                    </div>
                  `}
              </div>
            `}
        </main>
      </div>
    `;
  }
}
