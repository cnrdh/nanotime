import type { Starter } from "t0/server/types.ts";

export const publicOrigin = (): string => {
  const origin = globalThis.location?.origin;
  if (origin && origin.startsWith("http")) return origin;
  return "https://nanotime.app";
};

export const racePublicHref = (raceId: string, tab?: string): string => {
  const base = `${publicOrigin()}/race/${encodeURIComponent(raceId)}`;
  return tab ? `${base}/${encodeURIComponent(tab)}` : base;
};

/**
 * Deep link to an athlete's timing & splits inside a specific race:
 * `/race/:id/:athlete` (absolute URL so exported PDFs have clickable links).
 */
export const raceAthleteHref = (
  raceId: string | undefined,
  athlete: Pick<Starter, "id" | "bib">,
): string => {
  if (!raceId) return "#";
  const key = athlete.id ||
    (athlete.bib !== undefined ? String(athlete.bib) : "");
  if (!key) return racePublicHref(raceId);
  return `${publicOrigin()}/race/${encodeURIComponent(raceId)}/${
    encodeURIComponent(key)
  }`;
};

/**
 * Encode an athlete full name for `/athlete/name/:name` URLs:
 * lowercase, spaces encoded as `+`, each token URI-encoded.
 * Example: `"Ronja Riley-Rake"` -> `"ronja+riley-rake"`.
 */
export const encodeAthleteNameSlug = (name: string): string =>
  name
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .map((part) => encodeURIComponent(part))
    .join("+");

export const decodeAthleteNameSlug = (slug: string): string =>
  decodeURIComponent(slug.replace(/\+/g, " "));

/**
 * Athlete profile URL:
 * - `/athlete/:id` when a validated global athlete ID is present
 * - `/athlete/name/:name` when no validated athlete ID exists yet
 */
export const athleteProfileHref = (
  athlete: Pick<Starter, "gn" | "fn"> & {
    validatedId?: string;
    fisId?: string;
  },
): string => {
  const validated = (athlete.validatedId || athlete.fisId || "").trim();
  if (validated) {
    return `${publicOrigin()}/athlete/${encodeURIComponent(validated)}`;
  }
  const slug = encodeAthleteNameSlug(`${athlete.gn ?? ""} ${athlete.fn ?? ""}`);
  if (!slug) return `${publicOrigin()}/`;
  return `${publicOrigin()}/athlete/name/${slug}`;
};
