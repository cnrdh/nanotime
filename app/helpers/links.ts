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
  const fullName = `${athlete.gn ?? ""} ${athlete.fn ?? ""}`.trim();
  if (!fullName) return `${publicOrigin()}/`;
  return `${publicOrigin()}/athlete/name/${encodeURIComponent(fullName)}`;
};
