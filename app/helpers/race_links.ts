import type { Org, Race, RaceLink } from "t0/server/types.ts";
import { t } from "./language.ts";
import type { T0RaceContext } from "../html/context.ts";

export const safeExternalHref = (raw: string | undefined): string | null => {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol === "https:" || u.protocol === "http:") {
      return u.href;
    }
    return null;
  } catch {
    return null;
  }
};

export const linkDisplaySub = (link: RaceLink): string => {
  const title = link.title?.trim();
  const label = link.label?.trim();
  if (title && title !== label) return title;
  try {
    const u = new URL(link.href);
    const path = u.pathname === "/" ? "" : u.pathname;
    return `${u.host}${path}`;
  } catch {
    return link.href;
  }
};

export const defaultRaceLinks = (
  race: Pick<Race, "name" | "where" | "orgs" | "eqEventId"> | T0RaceContext,
  lang: string,
): RaceLink[] => {
  const org = (race.orgs?.[0] as (Partial<Org> & { homepage?: string }) | undefined) ??
    {};
  const orgName = org.name?.trim() || "";
  const venue = race.where?.venue?.name?.trim() || "";
  const eqEventId = race.eqEventId;
  const weatherQuery = venue || orgName || race.name || "";
  const links: RaceLink[] = [];

  if (weatherQuery) {
    links.push({
      label: t("info.weatherYr", lang),
      title: weatherQuery,
      href: `https://www.yr.no/nb/s%C3%B8k?q=${encodeURIComponent(weatherQuery)}`,
      hreflang: "nb",
    });
  }
  if (venue) {
    links.push({
      label: t("info.map", lang),
      title: venue,
      href: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(venue)}`,
    });
  }
  if (orgName) {
    const clubUrl = org.homepage ||
      (/kvaløysletta/i.test(orgName)
        ? "https://kskilag.no/"
        : `https://www.google.com/search?q=${encodeURIComponent(orgName)}`);
    links.push({
      label: t("info.club", lang),
      title: orgName,
      href: clubUrl,
    });
  }
  links.push({
    label: t("info.isonen", lang),
    title: "isonen.no",
    href: `https://isonen.no/event/?q=${encodeURIComponent(race.name ?? "")}`,
    hreflang: "nb",
  });
  if (eqEventId) {
    links.push({
      label: t("info.eqTiming", lang),
      title: `live.eqtiming.com/${eqEventId}`,
      href: `https://live.eqtiming.com/${eqEventId}`,
    });
  }
  return links;
};
