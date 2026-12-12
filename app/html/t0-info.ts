import { html, LitElement } from "lit";
import { customElement, state } from "lit/decorators.js";
import { consume } from "@lit/context";
import {
  context,
  raceContext,
  type T0AppContext,
  type T0RaceContext,
} from "./context.ts";
import { t } from "../helpers/language.ts";
import type { EmitStation, Org } from "t0/server/types.ts";

const formatFullDate = (raw: unknown, timeZone: string, lang: string): string => {
  if (!raw) return "—";
  try {
    const zdt = Temporal.ZonedDateTime.from(String(raw));
    const locale = lang === "nb" ? "nb-NO" : "en-GB";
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

  override createRenderRoot() {
    return this;
  }

  override render() {
    const { race } = this;
    const lang = this.context?.lang ?? "nb";
    if (!race?.id) return null;

    const tz = race.active?.timeZone || "Europe/Oslo";
    const org = (race.orgs?.[0] as (Partial<Org> & { homepage?: string }) | undefined) ??
      {};
    const orgName = org.name?.trim() || "";
    const venue = race.where?.venue?.name?.trim() || "";
    const athletes = race.athletes ?? [];
    const groups = race.groups ?? [];
    const timers = (race.timers ?? []) as Partial<EmitStation>[];
    const eqEventId = race.eqEventId;

    const weatherQuery = venue || orgName || race.name || "";
    const links: { label: string; href: string; sub: string }[] = [];

    if (weatherQuery) {
      links.push({
        label: t("info.weatherYr", lang),
        href: `https://www.yr.no/nb/s%C3%B8k?q=${encodeURIComponent(weatherQuery)}`,
        sub: weatherQuery,
      });
    }
    if (venue) {
      links.push({
        label: t("info.map", lang),
        href: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(venue)}`,
        sub: venue,
      });
    }
    if (orgName) {
      const clubUrl = org.homepage ||
        (/kvaløysletta/i.test(orgName)
          ? "https://kskilag.no/"
          : `https://www.google.com/search?q=${encodeURIComponent(orgName)}`);
      links.push({
        label: t("info.club", lang),
        href: clubUrl,
        sub: orgName,
      });
    }
    links.push({
      label: t("info.isonen", lang),
      href: `https://isonen.no/event/?q=${encodeURIComponent(race.name ?? "")}`,
      sub: "isonen.no",
    });
    if (eqEventId) {
      links.push({
        label: t("info.eqTiming", lang),
        href: `https://live.eqtiming.com/${eqEventId}`,
        sub: `live.eqtiming.com/${eqEventId}`,
      });
    }

    return html`
      <div
        style="display: grid; grid-template-columns: 1fr; gap: 1.5rem; align-items: start;"
      >
        <!-- Race Details -->
        <section style="display: grid; gap: 0.75rem;">
          <div class="t0-section-header">
            <t0-header heading="${t("info.raceDetails", lang)}" subheading=""></t0-header>
          </div>

          <dl style="display: grid; gap: 0.6rem; margin: 0; padding-inline: 0.5rem;">
            ${detailRow(
              t("info.dateTime", lang),
              `${formatFullDate(race.active?.from, tz, lang)} (${tz})`,
            )}
            ${venue ? detailRow(t("info.venue", lang), venue) : null}
            ${orgName ? detailRow(t("info.organizer", lang), orgName) : null}
            ${detailRow(t("info.starters", lang), String(athletes.length))}
            ${race.categories?.length
              ? detailRow(
                t("info.classes", lang),
                String(race.categories.length),
              )
              : null}
          </dl>

          ${groups.length > 0
            ? html`
              <div style="display: grid; gap: 0.4rem; padding: 0.35rem 0.5rem 0;">
                <span class="text-xs text-muted-foreground font-medium">
                  ${t("info.courses", lang)}
                </span>
                ${groups.map((g) => {
                  const pts = (g.timers ?? []).map((pt) => pt.name).join(" → ");
                  return html`
                    <div
                      class="text-sm"
                      style="display: grid; grid-template-columns: auto 1fr; gap: 0.5rem; align-items: baseline;"
                    >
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
              <div style="display: grid; gap: 0.35rem; padding: 0.35rem 0.5rem 0;">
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
        <section style="display: grid; gap: 0.5rem;">
          <div class="t0-section-header">
            <t0-header heading="${t("info.links", lang)}" subheading=""></t0-header>
          </div>

          <div style="display: grid; gap: 0.15rem;">
            ${links.map(({ label, href, sub }) =>
              html`
                <a
                  href="${href}"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="hover:bg-secondary"
                  style="display: grid; grid-template-columns: 1fr auto; align-items: center; gap: 0.5rem; padding: 0.6rem 0.65rem; border-radius: var(--radius); color: var(--foreground); text-decoration: none; transition: background-color 140ms ease;"
                >
                  <span style="display: grid; gap: 0.1rem;">
                    <span class="text-sm font-medium">${label}</span>
                    <span class="text-xs text-muted-foreground">${sub}</span>
                  </span>
                  <quiet-icon
                    name="external-link"
                    style="color: var(--muted-foreground); font-size: 1rem;"
                  ></quiet-icon>
                </a>
              `
            )}
          </div>
        </section>
      </div>
    `;
  }
}

const detailRow = (label: string, value: string) =>
  html`
    <div style="display: grid; grid-template-columns: 9rem 1fr; gap: 0.5rem; align-items: baseline;">
      <dt class="text-xs text-muted-foreground">${label}</dt>
      <dd class="text-sm" style="margin: 0;">${value}</dd>
    </div>
  `;
