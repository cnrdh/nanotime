import { html, LitElement, nothing } from "lit";
import { customElement, state } from "lit/decorators.js";
import { consume } from "@lit/context";
import {
  context,
  raceContext,
  type T0AppContext,
  type T0RaceContext,
} from "./context.ts";
import { t } from "../helpers/language.ts";
import {
  defaultRaceLinks,
  linkDisplaySub,
  safeExternalHref,
} from "../helpers/race_links.ts";
import { canEditRace } from "../helpers/race_auth.ts";
import { t0Icon } from "./icon.ts";
import type { EmitStation, Org, Race, RaceLink } from "t0/server/types.ts";

interface LinkDraft {
  uid: string;
  label: string;
  href: string;
  title: string;
  hreflang: string;
}

const formatFullDate = (raw: unknown, timeZone: string, lang: string): string => {
  if (!raw) return "—";
  try {
    const zdt = Temporal.ZonedDateTime.from(String(raw));
    const locale = lang === "nb" ? "nb-NO" : lang === "nn" ? "nn-NO" : lang || "en-GB";
    return new Intl.DateTimeFormat(locale, {
      weekday: "long",
      day: "numeric",
      month: "long",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      timeZone: timeZone || zdt.timeZoneId || "Europe/Oslo",
      timeZoneName: "short",
    }).format(new Date(zdt.epochMilliseconds));
  } catch {
    return String(raw);
  }
};

const copy = (lang: string) => {
  const isNo = lang === "nb" || lang === "nn" || lang === "no";
  return isNo
    ? {
      editLinks: "Rediger",
      addLink: "Legg til lenke",
      noLinks: "Ingen lenker lagt til ennå.",
      label: "Etikett (label)",
      labelPlaceholder: "f.eks. Værmelding (Yr)",
      href: "URL (href)",
      hrefPlaceholder: "https://…",
      title: "Tittel / beskrivelse (title)",
      titlePlaceholder: "Valgfri beskrivelse",
      hreflang: "Språk (hreflang)",
      hreflangPlaceholder: "f.eks. nb eller en",
      edit: "Rediger",
      done: "Ferdig",
      remove: "Fjern",
      save: "Lagre lenker",
      saving: "Lagrer…",
      cancel: "Avbryt",
      errHref: "Alle lenker må ha en gyldig http://- eller https://-adresse.",
      errSave: "Kunne ikke lagre lenker.",
    }
    : {
      editLinks: "Edit",
      addLink: "Add link",
      noLinks: "No links added yet.",
      label: "Label",
      labelPlaceholder: "e.g. Weather (Yr)",
      href: "URL (href)",
      hrefPlaceholder: "https://…",
      title: "Title / description",
      titlePlaceholder: "Optional description",
      hreflang: "Language (hreflang)",
      hreflangPlaceholder: "e.g. nb or en",
      edit: "Edit",
      done: "Done",
      remove: "Remove",
      save: "Save links",
      saving: "Saving…",
      cancel: "Cancel",
      errHref: "Every link requires a valid http:// or https:// URL.",
      errSave: "Could not save links.",
    };
};

@customElement("t0-info")
export class T0Info extends LitElement {
  @consume({ context: context, subscribe: true })
  @state()
  accessor context!: T0AppContext;

  @consume({ context: raceContext, subscribe: true })
  @state()
  accessor race!: T0RaceContext;

  @state()
  accessor #editingLinks = false;

  @state()
  accessor #drafts: LinkDraft[] = [];

  @state()
  accessor #activeUid: string | null = null;

  @state()
  accessor #saving = false;

  @state()
  accessor #error = "";

  #uidSeq = 0;

  override createRenderRoot() {
    return this;
  }

  #nextUid(): string {
    this.#uidSeq += 1;
    return `lnk_${this.#uidSeq}`;
  }

  #startEditLinks(currentLinks: RaceLink[]) {
    this.#error = "";
    this.#drafts = currentLinks.map((l) => ({
      uid: this.#nextUid(),
      label: l.label ?? "",
      href: l.href ?? "",
      title: l.title ?? "",
      hreflang: l.hreflang ?? "",
    }));
    this.#activeUid = null;
    this.#editingLinks = true;
  }

  #cancelEditLinks = () => {
    this.#editingLinks = false;
    this.#activeUid = null;
    this.#error = "";
  };

  #addLink = () => {
    const uid = this.#nextUid();
    this.#drafts = [
      ...this.#drafts,
      { uid, label: "", href: "", title: "", hreflang: "" },
    ];
    this.#activeUid = uid;
    this.#error = "";
  };

  #updateLink(uid: string, patch: Partial<LinkDraft>) {
    this.#drafts = this.#drafts.map((d) =>
      d.uid === uid ? { ...d, ...patch } : d
    );
  }

  #removeLink(uid: string) {
    this.#drafts = this.#drafts.filter((d) => d.uid !== uid);
    if (this.#activeUid === uid) this.#activeUid = null;
  }

  #saveLinks = async (e: SubmitEvent) => {
    e.preventDefault();
    if (this.#saving || !this.race?.id) return;
    const lang = this.context?.lang ?? "nb";
    const msg = copy(lang);
    this.#error = "";

    const links: RaceLink[] = [];
    for (const d of this.#drafts) {
      const safe = safeExternalHref(d.href);
      if (!safe) {
        this.#error = msg.errHref;
        this.#activeUid = d.uid;
        return;
      }
      const label = d.label.trim();
      const title = d.title.trim();
      const hreflang = d.hreflang.trim();
      links.push({
        href: safe,
        ...(label ? { label } : {}),
        ...(title ? { title } : {}),
        ...(hreflang ? { hreflang } : {}),
      });
    }

    this.#saving = true;
    try {
      const res = await fetch(`/api/race/${encodeURIComponent(this.race.id)}`, {
        method: "PATCH",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ links }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        race?: Race;
      };
      if (!res.ok || !data.race) {
        this.#error = data.error || msg.errSave;
        return;
      }
      this.#editingLinks = false;
      this.#activeUid = null;
      this.dispatchEvent(
        new CustomEvent("t0-race-updated", {
          bubbles: true,
          composed: true,
          detail: { race: data.race },
        }),
      );
    } catch {
      this.#error = msg.errSave;
    } finally {
      this.#saving = false;
    }
  };

  override render() {
    const { race } = this;
    const lang = this.context?.lang ?? "nb";
    if (!race?.id) return null;

    const msg = copy(lang);
    const canEdit = canEditRace(this.context?.auth?.user, race);
    const tz = race.active?.timeZone || "Europe/Oslo";
    const org = (race.orgs?.[0] as (Partial<Org> & { homepage?: string }) | undefined) ??
      {};
    const orgName = org.name?.trim() || "";
    const venue = race.where?.venue?.name?.trim() || "";
    const athletes = race.athletes ?? [];
    const groups = race.groups ?? [];
    const runs = race.runs ?? [];
    const timers = (race.timers ?? []) as Partial<EmitStation>[];

    const competitionText = (() => {
      switch (race.competition) {
        case "ideal":
          return t("info.competitionIdeal", lang);
        case "standard":
          return t("info.competitionStandard", lang);
        default:
          return "";
      }
    })();

    const startTypeText = (() => {
      switch (race.startType) {
        case "mass":
          return t("info.startMass", lang);
        case "individual":
          return t("info.startIndividual", lang);
        default:
          return "";
      }
    })();

    const resolvedLinks: RaceLink[] = Array.isArray(race.links)
      ? race.links
      : defaultRaceLinks(race, lang);
    const safeLinks = resolvedLinks.flatMap((link) => {
      const href = safeExternalHref(link.href);
      return href ? [{ ...link, href }] : [];
    });

    return html`
      <div class="t0-info-root">
        <!-- Race Details -->
        <section class="t0-info-section">
          <div class="t0-section-header">
            <t0-header heading="${t("info.raceDetails", lang)}" subheading=""></t0-header>
          </div>

          <dl class="t0-info-dl">
            ${detailRow(
              t("info.dateTime", lang),
              `${formatFullDate(race.active?.from, tz, lang)} (${tz})`,
            )}
            ${venue ? detailRow(t("info.venue", lang), venue) : null}
            ${orgName ? detailRow(t("info.organizer", lang), orgName) : null}
            ${athletes.length > 0
              ? detailRow(t("info.starters", lang), String(athletes.length))
              : null}
            ${race.categories?.length
              ? detailRow(
                t("info.classes", lang),
                String(race.categories.length),
              )
              : null}
            ${competitionText
              ? detailRow(t("info.competition", lang), competitionText)
              : null}
            ${startTypeText
              ? detailRow(t("info.startType", lang), startTypeText)
              : null}
          </dl>

          ${runs.length > 0
            ? html`
              <div class="t0-info-sublist">
                <span class="text-xs text-muted-foreground font-medium">
                  ${t("info.runs", lang)}
                </span>
                ${runs.map((r) => {
                  const windowParts = [
                    r.start,
                    r.durationMinutes !== undefined
                      ? `${r.durationMinutes} min`
                      : r.end ?? "",
                  ]
                    .filter(Boolean)
                    .join(" · ");
                  return html`
                    <div class="t0-info-course-row text-sm">
                      <strong class="mono text-xs">${r.label || `Run ${r.run}`}</strong>
                      <span class="mono text-xs text-muted-foreground">${windowParts}</span>
                    </div>
                  `;
                })}
              </div>
            `
            : null}

          ${groups.length > 0
            ? html`
              <div class="t0-info-sublist">
                <span class="text-xs text-muted-foreground font-medium">
                  ${t("info.courses", lang)}
                </span>
                ${groups.map((g) => {
                  const pts = (g.timers ?? []).map((pt) => pt.name).join(" → ");
                  return html`
                    <div class="t0-info-course-row text-sm">
                      <strong class="mono text-xs">${g.name}</strong>
                      <span class="text-xs text-muted-foreground">${pts}</span>
                    </div>
                  `;
                })}
              </div>
            `
            : null}

          ${timers.length > 0
            ? html`
              <div class="t0-info-sublist">
                <span class="text-xs text-muted-foreground font-medium">
                  ${t("info.timingStations", lang)}
                </span>
                ${timers.map((tm) =>
                  html`
                    <div class="mono text-xs text-muted-foreground">
                      ${tm.name ?? tm.id} · serial ${tm.serial ?? tm.id}${tm.code
                        ? ` (code ${tm.code})`
                        : ""}
                    </div>
                  `
                )}
              </div>
            `
            : null}
        </section>

        <!-- Useful Links -->
        ${canEdit || safeLinks.length > 0
          ? html`
            <section class="t0-info-section">
              <div class="t0-info-links-head">
                <t0-header heading="${t("info.links", lang)}" subheading=""></t0-header>
                ${canEdit && !this.#editingLinks
                  ? html`
                    <button
                      type="button"
                      class="t0-btn-secondary"
                      @click="${() => this.#startEditLinks(safeLinks)}"
                    >
                      ${msg.editLinks}
                    </button>
                  `
                  : null}
              </div>

              ${this.#editingLinks
                ? html`
                  <form class="t0-info-link-editor" @submit="${this.#saveLinks}" novalidate>
                    ${this.#drafts.length > 0
                      ? html`
                        <div class="t0-info-link-drafts">
                          ${this.#drafts.map((d, idx) => {
                            const isOpen = this.#activeUid === d.uid;
                            const primary = d.label.trim() || d.title.trim() || d.href.trim() || msg.hrefPlaceholder;
                            const secondary = [d.href.trim(), d.hreflang.trim()]
                              .filter(Boolean)
                              .join(" · ");
                            return html`
                              <div class="t0-info-link-card">
                                <div class="t0-info-link-card-head">
                                  <div class="t0-info-link-card-meta">
                                    <strong>${primary}</strong>
                                    ${secondary
                                      ? html`<span class="mono text-xs text-muted-foreground">${secondary}</span>`
                                      : null}
                                  </div>
                                  <div class="t0-info-link-card-actions">
                                    <button
                                      type="button"
                                      class="t0-btn-secondary"
                                      @click="${() => {
                                        this.#activeUid = isOpen ? null : d.uid;
                                      }}"
                                    >
                                      ${isOpen ? msg.done : msg.edit}
                                    </button>
                                    <button
                                      type="button"
                                      class="t0-info-btn-danger"
                                      @click="${() => this.#removeLink(d.uid)}"
                                    >
                                      ${msg.remove}
                                    </button>
                                  </div>
                                </div>

                                ${isOpen
                                  ? html`
                                    <div class="t0-info-link-fields">
                                      <div class="t0-field">
                                        <label class="t0-label" for="t0-info-lnk-label-${idx}">
                                          ${msg.label}
                                        </label>
                                        <input
                                          id="t0-info-lnk-label-${idx}"
                                          type="text"
                                          class="t0-input"
                                          placeholder="${msg.labelPlaceholder}"
                                          .value="${d.label}"
                                          @input="${(e: InputEvent) =>
                                            this.#updateLink(d.uid, {
                                              label: (e.target as HTMLInputElement).value,
                                            })}"
                                        />
                                      </div>

                                      <div class="t0-field">
                                        <label class="t0-label" for="t0-info-lnk-href-${idx}">
                                          ${msg.href}
                                        </label>
                                        <input
                                          id="t0-info-lnk-href-${idx}"
                                          type="url"
                                          class="t0-input mono"
                                          required
                                          placeholder="${msg.hrefPlaceholder}"
                                          .value="${d.href}"
                                          @input="${(e: InputEvent) =>
                                            this.#updateLink(d.uid, {
                                              href: (e.target as HTMLInputElement).value,
                                            })}"
                                        />
                                      </div>

                                      <div class="t0-field">
                                        <label class="t0-label" for="t0-info-lnk-title-${idx}">
                                          ${msg.title}
                                        </label>
                                        <input
                                          id="t0-info-lnk-title-${idx}"
                                          type="text"
                                          class="t0-input"
                                          placeholder="${msg.titlePlaceholder}"
                                          .value="${d.title}"
                                          @input="${(e: InputEvent) =>
                                            this.#updateLink(d.uid, {
                                              title: (e.target as HTMLInputElement).value,
                                            })}"
                                        />
                                      </div>

                                      <div class="t0-field">
                                        <label class="t0-label" for="t0-info-lnk-lang-${idx}">
                                          ${msg.hreflang}
                                        </label>
                                        <input
                                          id="t0-info-lnk-lang-${idx}"
                                          type="text"
                                          class="t0-input mono"
                                          placeholder="${msg.hreflangPlaceholder}"
                                          .value="${d.hreflang}"
                                          @input="${(e: InputEvent) =>
                                            this.#updateLink(d.uid, {
                                              hreflang: (e.target as HTMLInputElement).value,
                                            })}"
                                        />
                                      </div>
                                    </div>
                                  `
                                  : null}
                              </div>
                            `;
                          })}
                        </div>
                      `
                      : null}

                    ${this.#error
                      ? html`<p class="t0-form-error" role="alert">${this.#error}</p>`
                      : null}

                    <div class="t0-info-link-bar">
                      <button
                        type="button"
                        class="t0-btn-secondary"
                        ?disabled="${this.#saving}"
                        @click="${this.#addLink}"
                      >
                        ${t0Icon("plus")}
                        <span>${msg.addLink}</span>
                      </button>
                      <button
                        type="submit"
                        class="t0-btn-primary"
                        ?disabled="${this.#saving}"
                      >
                        ${this.#saving ? msg.saving : msg.save}
                      </button>
                      <button
                        type="button"
                        class="t0-btn-secondary"
                        ?disabled="${this.#saving}"
                        @click="${this.#cancelEditLinks}"
                      >
                        ${msg.cancel}
                      </button>
                    </div>
                  </form>
                `
                : safeLinks.length > 0
                ? html`
                  <div class="t0-info-link-list">
                    ${safeLinks.map((link) => {
                      const primary = link.label || link.title || link.href;
                      const sub = linkDisplaySub(link);
                      return html`
                        <a
                          href="${link.href}"
                          title="${link.title ?? nothing}"
                          hreflang="${link.hreflang ?? nothing}"
                          target="_blank"
                          rel="noopener noreferrer"
                          class="t0-info-link-row hover:bg-secondary"
                        >
                          <span class="t0-info-link-text">
                            <span class="t0-info-link-label text-sm font-medium">
                              <span>${primary}</span>
                              ${link.hreflang
                                ? html`<span class="t0-info-hreflang mono">${link.hreflang}</span>`
                                : null}
                            </span>
                            <span class="text-xs text-muted-foreground">${sub}</span>
                          </span>
                          ${t0Icon("external-link", {
                            style: "color: var(--muted-foreground); font-size: 1rem;",
                          })}
                        </a>
                      `;
                    })}
                  </div>
                `
                : null}
            </section>
          `
          : null}
      </div>
    `;
  }
}

const detailRow = (label: string, value: string) =>
  html`
    <div class="t0-info-detail-row">
      <dt class="text-xs text-muted-foreground">${label}</dt>
      <dd class="text-sm" style="margin: 0;">${value}</dd>
    </div>
  `;
