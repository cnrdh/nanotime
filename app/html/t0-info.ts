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
  localizeRaceDiscipline,
  localizeRaceSport,
} from "../helpers/race_classification.ts";
import {
  defaultRaceLinks,
  linkDisplaySub,
  safeExternalHref,
} from "../helpers/race_links.ts";
import { canEditRace } from "../helpers/race_auth.ts";
import { buildRaceSchedule } from "../helpers/race_schedule.ts";
import { splitCourseIntoRounds } from "../helpers/course_rounds.ts";
import { t0Icon } from "./icon.ts";
import type { Org, Race, RaceLink } from "t0/server/types.ts";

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
    this.#error = "";

    const links: RaceLink[] = [];
    for (const d of this.#drafts) {
      const safe = safeExternalHref(d.href);
      if (!safe) {
        this.#error = t("info.errLinkHref", lang);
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
        this.#error = data.error || t("info.errLinkSave", lang);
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
      this.#error = t("info.errLinkSave", lang);
    } finally {
      this.#saving = false;
    }
  };

  #openStartlistFor(groupKey: string, catKey: string) {
    this.dispatchEvent(
      new CustomEvent("t0-navigate-filter", {
        bubbles: true,
        composed: true,
        detail: {
          group: groupKey,
          cat: catKey,
          tab: "startlist",
        },
      }),
    );
  }

  #openRaceDetails = (e: MouseEvent) => {
    this.dispatchEvent(
      new CustomEvent("t0-open-race-sheet", {
        bubbles: true,
        composed: true,
        detail: {
          tab: "setup",
          opener: e.currentTarget as HTMLElement,
        },
      }),
    );
  };

  override render() {
    const { race } = this;
    const lang = this.context?.lang ?? "nb";
    if (!race?.id) return null;

    const canEdit = canEditRace(this.context?.auth?.user, race);
    const tz = race.active?.timeZone || "Europe/Oslo";
    const org = (race.orgs?.[0] as (Partial<Org> & { homepage?: string }) | undefined) ??
      {};
    const orgName = org.name?.trim() || "";
    const venue = race.where?.venue?.name?.trim() || "";
    const athletes = race.athletes ?? [];
    const groups = race.groups ?? [];
    const schedule = buildRaceSchedule(race, athletes, lang);

    const competitionText = (() => {
      switch (race.competition) {
        case "ideal":
          return t("info.competitionIdeal", lang);
        case "sprint":
          return t("race.discipline.sprint", lang);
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

    const sportText = localizeRaceSport(race.sport, lang, t);
    const disciplineText = localizeRaceDiscipline(race.discipline, lang, t);
    const classTotal = new Set(athletes.map((a) => a.cat).filter(Boolean)).size ||
      (race.categories?.length ?? 0);
    const metaItems = [
      sportText,
      disciplineText,
      competitionText &&
          competitionText.toLowerCase() !== disciplineText?.toLowerCase()
        ? competitionText
        : "",
      startTypeText,
      athletes.length > 0
        ? `${athletes.length} ${t(athletes.length === 1 ? "info.starterSingular" : "info.starterPlural", lang)}`
        : "",
      classTotal > 0
        ? `${classTotal} ${t(classTotal === 1 ? "info.classSingular" : "info.classPlural", lang)}`
        : "",
    ].filter((item): item is string => Boolean(item));

    const coursesWithSplits = groups.filter((g) => (g.timers?.length ?? 0) > 0);

    const resolvedLinks: RaceLink[] = Array.isArray(race.links)
      ? race.links
      : defaultRaceLinks(race, lang);
    const safeLinks = resolvedLinks.flatMap((link) => {
      const href = safeExternalHref(link.href);
      return href ? [{ ...link, href }] : [];
    });

    return html`
      <div class="t0-info-root">
        <!-- Essentials: Name, Venue, Time -->
        <section class="t0-info-hero">
          <div class="t0-info-hero-head">
            <div class="t0-info-hero-titles">
              <h2 class="t0-info-hero-title">${race.name}</h2>
              ${orgName
                ? html`<p class="t0-info-hero-org text-sm text-muted-foreground">${orgName}</p>`
                : null}
            </div>
            ${canEdit
              ? html`
                <button
                  type="button"
                  class="t0-btn-secondary"
                  aria-haspopup="dialog"
                  aria-controls="t0-race-sheet"
                  @click="${this.#openRaceDetails}"
                >
                  ${t0Icon("calendar-event")}
                  <span>${t("info.editDetails", lang)}</span>
                </button>
              `
              : null}
          </div>

          <div class="t0-info-essentials">
            <div class="t0-info-essential">
              <span class="t0-info-essential-icon" aria-hidden="true">${t0Icon("calendar-event")}</span>
              <div class="t0-info-essential-body">
                <span class="text-xs text-muted-foreground">${t("info.dateTime", lang)}</span>
                <span class="text-sm font-medium">${formatFullDate(race.active?.from, tz, lang)}</span>
              </div>
            </div>
            ${venue
              ? html`
                <div class="t0-info-essential">
                  <span class="t0-info-essential-icon" aria-hidden="true">${t0Icon("map-pin")}</span>
                  <div class="t0-info-essential-body">
                    <span class="text-xs text-muted-foreground">${t("info.venue", lang)}</span>
                    <span class="text-sm font-medium">${venue}</span>
                  </div>
                </div>
              `
              : null}
          </div>

          ${metaItems.length > 0
            ? html`
              <p class="t0-info-hero-meta text-xs text-muted-foreground">
                ${metaItems.map((item) => html`<span class="t0-info-meta-item">${item}</span>`)}
              </p>
            `
            : null}
        </section>

        <!-- Schedule (Tidsplan): Standard distances, Ideal runs, Sprint prologues & finals -->
        ${schedule.length > 0
          ? html`
            <section class="t0-info-section">
              <div class="t0-section-header">
                <t0-header heading="${t("info.scheduleTitle", lang)}" subheading=""></t0-header>
              </div>

              <div class="t0-schedule-list">
                ${schedule.map((ev) => {
                  const timeText = ev.firstStartClock || "—";
                  if (ev.rows.length === 0) {
                    return html`
                      <div class="t0-schedule-item t0-schedule-static">
                        <span class="t0-schedule-clock mono" title="${t("info.firstStart", lang)}">
                          ${timeText}
                        </span>
                        <span class="t0-schedule-meta">
                          <span class="t0-schedule-name">${ev.name}</span>
                          ${ev.subtitle
                            ? html`<span class="t0-schedule-sub text-xs text-muted-foreground">${ev.subtitle}</span>`
                            : null}
                          ${ev.detailLine
                            ? html`<span class="t0-schedule-sub text-xs text-muted-foreground" title="${ev.detailLine}">${ev.detailLine}</span>`
                            : null}
                        </span>
                        ${ev.trailingLabel
                          ? html`<span class="mono text-xs text-muted-foreground">${ev.trailingLabel}</span>`
                          : html`<span></span>`}
                      </div>
                    `;
                  }
                  return html`
                    <details class="t0-schedule-item" open>
                      <summary class="t0-schedule-trigger">
                        <span class="t0-schedule-clock mono" title="${t("info.firstStart", lang)}">
                          ${timeText}
                        </span>
                        <span class="t0-schedule-meta">
                          <span class="t0-schedule-name">${ev.name}</span>
                        </span>
                        <span class="t0-schedule-chevron" aria-hidden="true">
                          ${t0Icon("chevron-down")}
                        </span>
                      </summary>
                      <div class="t0-schedule-classes">
                        ${ev.rows.map((row) => {
                          if (row.action?.kind === "sprint-finals") {
                            const href = `/race/${encodeURIComponent(race.id!)}/results/finals${
                              row.action.catKey
                                ? `?cat=${encodeURIComponent(row.action.catKey)}`
                                : ""
                            }`;
                            return html`
                              <a class="t0-schedule-class-row" href="${href}">
                                <span class="t0-schedule-class-clock mono">
                                  ${row.clock || "—"}
                                </span>
                                <span class="t0-schedule-class-name">${row.label}</span>
                                <span class="t0-schedule-class-count mono text-xs text-muted-foreground">
                                  ${row.count !== undefined ? row.count : ""}
                                </span>
                              </a>
                            `;
                          }
                          if (row.action?.kind === "startlist") {
                            const { groupKey, catKey } = row.action;
                            return html`
                              <button
                                type="button"
                                class="t0-schedule-class-row"
                                title="${t("info.viewStartlist", lang)}"
                                @click="${() => this.#openStartlistFor(groupKey, catKey)}"
                              >
                                <span class="t0-schedule-class-clock mono">
                                  ${row.clock || "—"}
                                </span>
                                <span class="t0-schedule-class-name">${row.label}</span>
                                <span class="t0-schedule-class-count mono text-xs text-muted-foreground">
                                  ${row.count !== undefined ? row.count : ""}
                                </span>
                              </button>
                            `;
                          }
                          return html`
                            <div class="t0-schedule-class-row">
                              <span class="t0-schedule-class-clock mono">${row.clock || "—"}</span>
                              <span class="t0-schedule-class-name">${row.label}</span>
                              <span class="t0-schedule-class-count mono text-xs text-muted-foreground">
                                ${row.count !== undefined ? row.count : ""}
                              </span>
                            </div>
                          `;
                        })}
                      </div>
                    </details>
                  `;
                })}
              </div>
            </section>
          `
          : null}

        <!-- Courses / Splits -->
        ${coursesWithSplits.length > 0
          ? html`
            <section class="t0-info-section">
              <div class="t0-section-header">
                <t0-header heading="${t("info.courses", lang)}" subheading=""></t0-header>
              </div>
              <div class="t0-info-sublist">
                ${coursesWithSplits.map((g) => {
                  const rounds = splitCourseIntoRounds(g);
                  if (rounds.length >= 2) {
                    return html`
                      <div class="t0-info-course-block">
                        <strong class="mono text-xs">${g.name}</strong>
                        <div class="t0-info-round-cards">
                          ${rounds.map((r) => html`
                            <div class="t0-info-round-card">
                              <span class="t0-info-round-label text-xs">
                                ${t("info.roundNumber", lang, { n: r.round })}
                              </span>
                              <span class="t0-info-round-splits text-xs text-muted-foreground">
                                ${r.timers.map((pt) => pt.name).join(" → ")}
                              </span>
                            </div>
                          `)}
                        </div>
                      </div>
                    `;
                  }
                  const pts = (g.timers ?? []).map((pt) => pt.name).join(" → ");
                  return html`
                    <div class="t0-info-course-row text-sm">
                      <strong class="mono text-xs">${g.name}</strong>
                      <span class="text-xs text-muted-foreground">${pts}</span>
                    </div>
                  `;
                })}
              </div>
            </section>
          `
          : null}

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
                      ${t("info.editLinks", lang)}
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
                            const primary = d.label.trim() || d.title.trim() || d.href.trim() || t("info.linkHrefPlaceholder", lang);
                            const secondary = [d.href.trim(), d.hreflang.trim()]
                              .filter(Boolean)
                              .join(" ");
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
                                      ${t(isOpen ? "info.done" : "info.edit", lang)}
                                    </button>
                                    <button
                                      type="button"
                                      class="t0-info-btn-danger"
                                      @click="${() => this.#removeLink(d.uid)}"
                                    >
                                      ${t("info.remove", lang)}
                                    </button>
                                  </div>
                                </div>

                                ${isOpen
                                  ? html`
                                    <div class="t0-info-link-fields">
                                      <div class="t0-field">
                                        <label class="t0-label" for="t0-info-lnk-label-${idx}">
                                          ${t("info.linkLabel", lang)}
                                        </label>
                                        <input
                                          id="t0-info-lnk-label-${idx}"
                                          type="text"
                                          class="t0-input"
                                          placeholder="${t("info.linkLabelPlaceholder", lang)}"
                                          .value="${d.label}"
                                          @input="${(e: InputEvent) =>
                                            this.#updateLink(d.uid, {
                                              label: (e.target as HTMLInputElement).value,
                                            })}"
                                        />
                                      </div>

                                      <div class="t0-field">
                                        <label class="t0-label" for="t0-info-lnk-href-${idx}">
                                          ${t("info.linkHref", lang)}
                                        </label>
                                        <input
                                          id="t0-info-lnk-href-${idx}"
                                          type="url"
                                          class="t0-input mono"
                                          required
                                          placeholder="${t("info.linkHrefPlaceholder", lang)}"
                                          .value="${d.href}"
                                          @input="${(e: InputEvent) =>
                                            this.#updateLink(d.uid, {
                                              href: (e.target as HTMLInputElement).value,
                                            })}"
                                        />
                                      </div>

                                      <div class="t0-field">
                                        <label class="t0-label" for="t0-info-lnk-title-${idx}">
                                          ${t("info.linkTitle", lang)}
                                        </label>
                                        <input
                                          id="t0-info-lnk-title-${idx}"
                                          type="text"
                                          class="t0-input"
                                          placeholder="${t("info.linkTitlePlaceholder", lang)}"
                                          .value="${d.title}"
                                          @input="${(e: InputEvent) =>
                                            this.#updateLink(d.uid, {
                                              title: (e.target as HTMLInputElement).value,
                                            })}"
                                        />
                                      </div>

                                      <div class="t0-field">
                                        <label class="t0-label" for="t0-info-lnk-lang-${idx}">
                                          ${t("info.linkHreflang", lang)}
                                        </label>
                                        <input
                                          id="t0-info-lnk-lang-${idx}"
                                          type="text"
                                          class="t0-input mono"
                                          placeholder="${t("info.linkHreflangPlaceholder", lang)}"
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
                        <span>${t("info.addLink", lang)}</span>
                      </button>
                      <button
                        type="submit"
                        class="t0-btn-primary"
                        ?disabled="${this.#saving}"
                      >
                        ${t(this.#saving ? "info.saving" : "info.saveLinks", lang)}
                      </button>
                      <button
                        type="button"
                        class="t0-btn-secondary"
                        ?disabled="${this.#saving}"
                        @click="${this.#cancelEditLinks}"
                      >
                        ${t("info.cancel", lang)}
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
