import { countryName } from "./country.ts";
import type { Starter } from "t0/server/types.ts";

/**
 * Geo / affiliation filtering for Live and Results.
 *
 * Pure helpers (no DOM, no Lit) so they can be unit tested and shared by
 * `<t0-geo-select>`. Nothing in the existing app imports this module yet.
 */

export const GEO_DIMENSIONS = [
  "country",
  "county",
  "municipality",
  "club",
  "team",
] as const;

export type GeoDimension = (typeof GEO_DIMENSIONS)[number];

/** Selected value per dimension (raw value, e.g. `NOR`, `Troms`, `Tromsø IL`). */
export type GeoFilter = Partial<Record<GeoDimension, string>>;

/** Minimal Org shape needed to resolve county / municipality from a club name. */
export interface GeoOrg {
  name: string;
  adm1?: string;
  adm2?: string;
}

export interface GeoPlace {
  county: string;
  municipality: string;
}

export type GeoOrgIndex = ReadonlyMap<string, GeoPlace>;

export interface GeoOption {
  dimension: GeoDimension;
  value: string;
  label: string;
  count: number;
}

export const normalizeGeo = (s: string): string =>
  s
    .toLocaleLowerCase()
    .replace(/ø/g, "o")
    .replace(/æ/g, "ae")
    .replace(/ß/g, "ss")
    .replace(/[đð]/g, "d")
    .replace(/ł/g, "l")
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .replace(/\s+/g, " ")
    .trim();

/** Maps normalized club (org) name -> county / municipality. */
export const buildGeoOrgIndex = (orgs: readonly GeoOrg[]): GeoOrgIndex => {
  const index = new Map<string, GeoPlace>();
  for (const org of orgs) {
    const key = normalizeGeo(org.name);
    if (!key) continue;
    index.set(key, {
      county: (org.adm1 ?? "").trim(),
      municipality: (org.adm2 ?? "").trim(),
    });
  }
  return index;
};

/** Raw geo value of an athlete for one dimension ("" when unknown). */
export const geoValue = (
  athlete: Starter,
  dimension: GeoDimension,
  index: GeoOrgIndex = new Map(),
): string => {
  switch (dimension) {
    case "country":
      return (athlete.country ?? "").trim().toUpperCase();
    case "club":
      return (athlete.club ?? "").trim();
    case "team":
      return (athlete.team ?? "").trim();
    case "county":
    case "municipality": {
      const place = index.get(normalizeGeo(athlete.club ?? ""));
      return place?.[dimension] ?? "";
    }
  }
};

const matches = (
  athlete: Starter,
  filter: GeoFilter,
  index: GeoOrgIndex,
  skip?: GeoDimension,
): boolean => {
  for (const dim of GEO_DIMENSIONS) {
    if (dim === skip) continue;
    const wanted = filter[dim];
    if (!wanted) continue;
    if (geoValue(athlete, dim, index) !== wanted) return false;
  }
  return true;
};

export const hasGeoFilter = (filter: GeoFilter): boolean =>
  GEO_DIMENSIONS.some((d) => Boolean(filter[d]));

/** Row predicate for pages that filter lists inline (always true for an empty filter). */
export const geoPredicate = (
  filter: GeoFilter | undefined,
  index: GeoOrgIndex = new Map(),
): (athlete: Starter) => boolean =>
  filter && hasGeoFilter(filter)
    ? (athlete) => matches(athlete, filter, index)
    : () => true;

export const applyGeoFilter = <T extends Starter>(
  athletes: readonly T[],
  filter: GeoFilter,
  index: GeoOrgIndex = new Map(),
): T[] =>
  hasGeoFilter(filter)
    ? athletes.filter((a) => matches(a, filter, index))
    : [...athletes];

const optionLabel = (
  dimension: GeoDimension,
  value: string,
  lang: string,
): string => dimension === "country" ? countryName(value, lang) : value;

/**
 * Faceted options: counts for a dimension respect the selections in all
 * *other* dimensions (but not its own), so the user can always switch value.
 * Options are sorted by count (desc), then label.
 */
export const buildGeoOptions = (
  athletes: readonly Starter[],
  filter: GeoFilter,
  index: GeoOrgIndex = new Map(),
  lang = "nb",
): Record<GeoDimension, GeoOption[]> => {
  const out = {} as Record<GeoDimension, GeoOption[]>;
  for (const dim of GEO_DIMENSIONS) {
    const counts = new Map<string, number>();
    for (const a of athletes) {
      if (!matches(a, filter, index, dim)) continue;
      const v = geoValue(a, dim, index);
      if (!v) continue;
      counts.set(v, (counts.get(v) ?? 0) + 1);
    }
    out[dim] = [...counts.entries()]
      .map(([value, count]) => ({
        dimension: dim,
        value,
        label: optionLabel(dim, value, lang),
        count,
      }))
      .sort((a, b) =>
        b.count - a.count || a.label.localeCompare(b.label, lang)
      );
  }
  return out;
};

/**
 * Accent / case-insensitive search. Prefix matches (of the label or any word
 * in it) rank before substring matches. Empty query returns all options.
 */
export const searchGeoOptions = (
  options: readonly GeoOption[],
  query: string,
): GeoOption[] => {
  const q = normalizeGeo(query);
  if (!q) return [...options];
  const scored: Array<{ o: GeoOption; score: number; i: number }> = [];
  options.forEach((o, i) => {
    const label = normalizeGeo(o.label);
    const raw = normalizeGeo(o.value);
    let score = -1;
    if (label.startsWith(q) || raw.startsWith(q)) score = 0;
    else if (label.split(" ").some((w) => w.startsWith(q))) score = 1;
    else if (label.includes(q) || raw.includes(q)) score = 2;
    if (score >= 0) scored.push({ o, score, i });
  });
  return scored
    .sort((a, b) => a.score - b.score || a.i - b.i)
    .map((s) => s.o);
};

/** Parse / serialize for URL query params (`geo=country:NOR,club:Tromsø IL`). */
export const serializeGeoFilter = (filter: GeoFilter): string =>
  GEO_DIMENSIONS
    .filter((d) => filter[d])
    .map((d) => `${d}:${encodeURIComponent(filter[d] as string)}`)
    .join(",");

export const parseGeoFilter = (raw: string | null | undefined): GeoFilter => {
  const out: GeoFilter = {};
  for (const part of (raw ?? "").split(",")) {
    const sep = part.indexOf(":");
    if (sep < 1) continue;
    const dim = part.slice(0, sep) as GeoDimension;
    if (!GEO_DIMENSIONS.includes(dim)) continue;
    try {
      const value = decodeURIComponent(part.slice(sep + 1));
      if (value) out[dim] = value;
    } catch {
      // ignore malformed segment
    }
  }
  return out;
};
