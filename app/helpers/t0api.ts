export const T0ApiBase =
  (import.meta as ImportMeta & { env?: Record<string, string> }).env
    ?.VITE_API_BASE ||
  (typeof globalThis.location !== "undefined"
    ? globalThis.location.origin
    : "http://localhost:8000");
import type { Org, Race, Starter } from "t0/server/types.ts";

const orgs: Map<string, Org> = new Map();

export const apiUrl = (path: URL | string): URL => {
  if (path instanceof URL) {
    if (path.pathname === "/api" || path.pathname.startsWith("/api/")) {
      return path;
    }
    const prefixed = new URL(path.href);
    prefixed.pathname = `/api${
      path.pathname.startsWith("/") ? path.pathname : `/${path.pathname}`
    }`;
    return prefixed;
  }
  const normalized = path.startsWith("/") ? path : `/${path}`;
  const prefixed = normalized === "/api" || normalized.startsWith("/api/")
    ? normalized
    : `/api${normalized}`;
  return new URL(prefixed, T0ApiBase);
};

export const fetchT0 = async (path: URL | string) => {
  return await fetch(apiUrl(path));
};

export const getX = async <T>(what: string, id?: string) => {
  const path = id ? [what, id].join("/") : [what].join("/");
  const r = await fetchT0(path);
  if (r?.ok) {
    return (await r.json())?.[what] as T;
  }
};

export const getNdjson = async <T>(url: URL | string) => {
  const r = await fetchT0(url);
  try {
    if (r?.ok) {
      return (await r.text()).trim().split("\n").map((o) => JSON.parse(o) as T);
    }
  } catch (_) {
    //
  }
  return [] as T[];
};

export const getXNdjson = <T>(what: string, id?: string) => {
  const path = id ? [what, id].join("/") : [what].join("/");
  return getNdjson<T>(path);
};

//   //     const racedate = new Date(race.time.zdt.split("[").at(0));
// get race
// async #getSetStartlist(id: string) {
//     const startlist = await getNdjson(
//       new URL(`/race/${id}/startlist`, T0ApiBase),
//     );

//     if (startlist.length > 0) {
//       this.unfiltered = startlist;

//       const athletesBySubrace = Map.groupBy(
//         startlist,
//         (a) => `${a.cat} (${a.group})`,
//       );
//       this.athletesBySubrace = athletesBySubrace;

//       this.subraces = new Set(athletesBySubrace.keys());
//       for (const subrace of this.subraces) {
//         const groupAthletes = athletesBySubrace.get(subrace) ?? [];
//         const cats = new Set(groupAthletes.map(({ cat }) => cat ?? "unknown"));
//         this.subcategories.set(subrace, cats);
//       }
//     }
//   }

export const getRaces = async () => {
  const races = await getXNdjson<Race>("race/list");
  for (const race of races) {
    if (false === "org" in race && race.orgs?.length) {
      (race as Race & { org?: unknown }).org = {
        ...race.orgs[0],
      };
    }
  }
  return races;
};

export async function getStartlist(id: string) {
  const startlist = await getNdjson<Starter>(`/athletes/${id}`);
  return startlist.toSorted((a, b) => a?.bib - b?.bib);
}

// FIXME change group to competition, and add startgroup (data model)
export const catGroup = (startlist: Starter[]) =>
  startlist.reduce((p, c) => {
    if (!p.has(c.cat)) {
      p.set(c.cat, c.group);
    }
    return p;
  }, new Map<string, string>());

export const byCat = (startlist: Starter[] = []) =>
  Map.groupBy(startlist, ({ cat }) => cat);

export const byGroup = (startlist: Starter[] = []) =>
  Map.groupBy(startlist, ({ group }) => group);

export const byGroupAndCat = (startlist: Starter[] = []) =>
  Map.groupBy(startlist, ({ group, cat }) => `${group} ${cat}`);

export const byGroupAndCatFastestFirst = (startlist: Starter[] = []) => {
  const gc = byGroupAndCat(startlist);
  const ff = new Map<string, Starter[]>();
  for (const [k, arr] of gc) {
    ff.set(
      k,
      arr.toSorted((a, b) =>
        Temporal.Duration.compare(a.used ?? "P1D", b.used ?? "P1D")
      ),
    );
  }
  return ff;
};
