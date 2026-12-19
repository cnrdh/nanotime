import { countryName } from "./country.ts";
import type { Starter } from "t0/server/types.ts";

/**
 * Geo / affiliation filtering for race lists.
 *
 * Pure helpers (no DOM, no Lit) so they can be unit tested and shared by
 * `<t0-geo-select>` and the race list predicates.
 */

export const GEO_DIMENSIONS = [
  "country",
  "county",
  "municipality",
  "club",
  "team",
] as const;

export type GeoDimension = (typeof GEO_DIMENSIONS)[number];

/** Explicit missing-value selection; an empty string still means no filter. */
export const GEO_UNKNOWN = "__unknown__";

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

// Normalize common Norwegian club abbreviations without fuzzy name matching.
const clubAlias = (name: string): string => {
  const words = normalizeGeo(name).replace(/[.,]/g, "")
    .replace(/\bidrettslag(?:et)?\b/g, "il")
    .replace(/\bidrettsforening(?:en)?\b/g, "if")
    .replace(/\bskiklubb(?:en)?\b/g, "sk")
    .split(" ");
  if (["il", "if", "sk"].includes(words[0])) words.push(words.shift()!);
  return `alias:${words.join(" ")}`;
};

/** Maps normalized club (org) name -> county / municipality. */
export const buildGeoOrgIndex = (orgs: readonly GeoOrg[]): GeoOrgIndex => {
  const index = new Map<string, GeoPlace>();
  const aliases = new Map<string, GeoPlace | null>();
  for (const org of orgs) {
    const key = normalizeGeo(org.name);
    if (!key) continue;
    const place = {
      county: (org.adm1 ?? "").trim(),
      municipality: (org.adm2 ?? "").trim(),
    };
    index.set(key, place);
    const alias = clubAlias(org.name), previous = aliases.get(alias);
    aliases.set(alias, previous === null || (previous &&
      (previous.county !== place.county || previous.municipality !== place.municipality)) ? null : place);
  }
  for (const [key, place] of aliases) if (place) index.set(key, place);
  return index;
};

let clubPlaces: Promise<GeoOrgIndex> | undefined;
/** Local club geography loads separately from the initial application bundle. */
export const loadClubPlaceIndex = (): Promise<GeoOrgIndex> => clubPlaces ??=
  import("../data/club_places.json", { with: { type: "json" } }).then(({ default: rows }) =>
    buildGeoOrgIndex(rows.map(([name, adm1, adm2]) => ({ name, adm1, adm2 })))
  );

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
      const name = athlete.club ?? "";
      const place = index.get(normalizeGeo(name)) ?? index.get(clubAlias(name));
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
    const actual = geoValue(athlete, dim, index);
    if (wanted === GEO_UNKNOWN ? actual !== "" : actual !== wanted) return false;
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
): string => {
  if (value === GEO_UNKNOWN) {
    const norwegian = lang === "nb" || lang === "nn" || lang === "no";
    const labels: Record<GeoDimension, string> = norwegian
      ? { country: "Uten land", county: "Uten fylke", municipality: "Uten kommune", club: "Uten klubb", team: "Uten lag" }
      : { country: "No country", county: "No county", municipality: "No municipality", club: "No club", team: "No team" };
    return labels[dimension];
  }
  return dimension === "country" ? countryName(value, lang) : value;
};

/** Human-readable active selections, including explicit missing values. */
export const geoFilterLabels = (filter: GeoFilter, lang = "nb"): string[] =>
  GEO_DIMENSIONS.filter(d => Boolean(filter[d])).map(d => optionLabel(d, filter[d]!, lang));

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
      const v = geoValue(a, dim, index) || GEO_UNKNOWN;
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
