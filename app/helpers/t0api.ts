const viteApiBase = (import.meta as ImportMeta & { env?: Record<string, string> })
  .env?.VITE_API_BASE;

export const T0ApiBase = viteApiBase ||
  (typeof globalThis.location !== "undefined"
    ? globalThis.location.origin
    : "http://localhost:8000");

export const T0R2Origin =
  (import.meta as ImportMeta & { env?: Record<string, string> }).env
    ?.VITE_R2_ORIGIN ||
  (typeof globalThis.location !== "undefined" &&
      globalThis.location.hostname === "nanotime.app"
    ? "https://r2.nanotime.app"
    : "");

import type { Org, Race, Starter } from "t0/server/types.ts";

const orgs: Map<string, Org> = new Map();
const knownPrivateRaceIds = new Set<string>();

export const setRacePrivacyHint = (id: string, isPublic: boolean): void => {
  if (!id) return;
  if (isPublic) knownPrivateRaceIds.delete(id);
  else knownPrivateRaceIds.add(id);
};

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

export const wsApiUrl = (path: string): string => {
  const base = viteApiBase ||
    (typeof window !== "undefined" && window.location?.origin
      ? window.location.origin
      : typeof globalThis.location !== "undefined" && globalThis.location?.origin
      ? globalThis.location.origin
      : T0ApiBase);
  const normalized = path.startsWith("/") ? path : `/${path}`;
  const prefixed = normalized === "/api" || normalized.startsWith("/api/")
    ? normalized
    : `/api${normalized}`;
  const url = new URL(prefixed, base);
  switch (url.protocol) {
    case "https:":
      url.protocol = "wss:";
      break;
    case "http:":
      url.protocol = "ws:";
      break;
    default:
      break;
  }
  return url.toString();
};

export const r2SnapshotUrl = (path: URL | string): URL | null => {
  if (!T0R2Origin) return null;
  const resolved = apiUrl(path);
  if (resolved.search) return null;
  const p = resolved.pathname;
  let m: RegExpMatchArray | null;
  if ((m = p.match(/^\/api\/race\/([^/]+)\/signal\/([\w.-]+)$/))) {
    if (knownPrivateRaceIds.has(m[1])) return null;
    return new URL(`/v0/race/${m[1]}/signal/${m[2]}`, T0R2Origin);
  }
  if ((m = p.match(/^\/api\/race\/([^/]+)\/raw\/emit\/([\w.-]+)$/))) {
    if (knownPrivateRaceIds.has(m[1])) return null;
    return new URL(`/v0/race/${m[1]}/raw/emit/${m[2]}`, T0R2Origin);
  }
  if ((m = p.match(/^\/api\/race\/([^/]+)$/)) && m[1] !== "list") {
    if (knownPrivateRaceIds.has(m[1])) return null;
    return new URL(`/v0/race/${m[1]}/meta.json`, T0R2Origin);
  }
  if ((m = p.match(/^\/api\/athletes\/([^/]+)$/))) {
    if (knownPrivateRaceIds.has(m[1])) return null;
    return new URL(`/v0/race/${m[1]}/startlist.ndjson`, T0R2Origin);
  }
  if ((m = p.match(/^\/api\/times\/([^/]+)$/))) {
    if (knownPrivateRaceIds.has(m[1])) return null;
    return new URL(`/v0/race/${m[1]}/times.ndjson`, T0R2Origin);
  }
  if ((m = p.match(/^\/api\/live\/([^/]+)\/snapshot$/))) {
    if (knownPrivateRaceIds.has(m[1])) return null;
    return new URL(`/v0/race/${m[1]}/live.ndjson`, T0R2Origin);
  }
  return null;
};

export const fetchT0 = async (path: URL | string, init?: RequestInit) => {
  const r2Url = r2SnapshotUrl(path);
  if (r2Url) {
    try {
      const res = await fetch(r2Url, init);
      if (res.ok || res.status === 304) return res;
    } catch {
      // Fall back to Worker API if R2 custom domain is unavailable
    }
  }
  return await fetch(apiUrl(path), init);
};

export const getX = async <T>(what: string, id?: string) => {
  const path = id ? [what, id].join("/") : [what].join("/");
  const r = await fetchT0(path);
  if (r?.ok) {
    const value = (await r.json())?.[what] as T;
    if (what === "race" && id && value && typeof value === "object") {
      setRacePrivacyHint(id, (value as unknown as Race).public !== false);
    }
    return value;
  }
};

export const parseNdjsonStrict = <T>(text: string): T[] => {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const lines = trimmed.split("\n");
  const out: T[] = [];
  for (const line of lines) {
    const clean = line.trim();
    if (!clean) continue;
    out.push(JSON.parse(clean) as T);
  }
  return out;
};

export const getNdjsonStrict = async <T>(
  url: URL | string,
  fetchFn: typeof fetch = fetch,
): Promise<T[]> => {
  const r = fetchFn === fetch
    ? await fetchT0(url)
    : await fetchFn(apiUrl(url));
  if (!r.ok) {
    const status = `${r.status}${r.statusText ? ` ${r.statusText}` : ""}`;
    if (r.status >= 500) {
      throw new Error(`Could not reach data server (HTTP ${status})`);
    }
    throw new Error(`HTTP ${status}`);
  }
  const ct = r.headers.get("content-type")?.toLowerCase() ?? "";
  if (ct.includes("text/html")) {
    throw new Error(
      "Could not reach data server (received HTML instead of NDJSON)",
    );
  }
  const text = await r.text();
  try {
    return parseNdjsonStrict<T>(text);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid response from data server (${msg})`);
  }
};

export const getNdjson = async <T>(url: URL | string) => {
  const r = await fetchT0(url);
  try {
    if (r?.ok) {
      return parseNdjsonStrict<T>(await r.text());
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

export const getRaces = async (fetchFn: typeof fetch = fetch) => {
  const races = await getNdjsonStrict<Race>("race/list", fetchFn);
  for (const race of races) {
    setRacePrivacyHint(race.id, race.public !== false);
    if (false === "org" in race && race.orgs?.length) {
      (race as Race & { org?: unknown }).org = {
        ...race.orgs[0],
      };
    }
  }
  return races;
};

let raceListPrefetch: { promise: Promise<Race[]>; expiresAt: number } | null =
  null;

export const prefetchRaceList = () => {
  const now = Date.now();
  if (raceListPrefetch && raceListPrefetch.expiresAt > now) return;
  const promise = getRaces();
  // Avoid unhandled rejection if the user navigates away before consumption.
  void promise.catch(() => {});
  raceListPrefetch = { promise, expiresAt: now + 10_000 };
};

export const consumePrefetchedRaceList = (): Promise<Race[]> | undefined => {
  const entry = raceListPrefetch;
  raceListPrefetch = null;
  if (!entry || entry.expiresAt <= Date.now()) return undefined;
  return entry.promise;
};

export const getStartlist = async (id: string) => {
  const startlist = await getNdjson<Starter>(`/athletes/${id}`);
  return [...startlist].sort(
    (a, b) =>
      (a?.bib ?? 999_999) - (b?.bib ?? 999_999) ||
      (a?.startplanned || "99:99:99").localeCompare(b?.startplanned || "99:99:99"),
  );
};

interface RacePrefetchEntry {
  race?: Promise<Race | undefined>;
  startlist?: Promise<Starter[]>;
  times?: Promise<unknown[]>;
  expiresAt: number;
}

export type SignalChunkBody = Uint8Array | string;

export const readSignalChunkResponse = async (
  name: string,
  res: Response,
): Promise<SignalChunkBody | null> => {
  if (!res.ok) return null;
  if (/\.nt[a-z]\d$/.test(name)) {
    return new Uint8Array(await res.arrayBuffer());
  }
  return await res.text();
};

interface SignalChunkPrefetchEntry {
  chunks: Map<string, Promise<SignalChunkBody | null>>;
  expiresAt: number;
}

const racePrefetch = new Map<string, RacePrefetchEntry>();
const signalChunkPrefetch = new Map<string, SignalChunkPrefetchEntry>();

export const prefetchSignalChunks = (
  id: string,
  chunks: readonly { name: string }[] | undefined,
) => {
  if (!id || !chunks?.length) return;
  const now = Date.now();
  const existing = signalChunkPrefetch.get(id);
  const chunkEntry: SignalChunkPrefetchEntry =
    existing && existing.expiresAt > now
      ? existing
      : { chunks: new Map(), expiresAt: now + 10_000 };
  for (const chunk of chunks) {
    if (chunkEntry.chunks.has(chunk.name)) continue;
    chunkEntry.chunks.set(
      chunk.name,
      fetchT0(`/race/${id}/signal/${chunk.name}`)
        .then((res) => readSignalChunkResponse(chunk.name, res))
        .catch(() => null),
    );
  }
  signalChunkPrefetch.set(id, chunkEntry);
};

/**
 * Kick off parallel fetches for meta.json + startlist.ndjson, and immediately
 * start prefetching immutable `signal/*` chunks the instant `meta.json`
 * resolves (overlapping startlist, locale, and Lit mount instead of waterfalling).
 */
export const prefetchRaceData = (id: string, includeTimes = false) => {
  if (!id) return;
  const now = Date.now();
  const existing = racePrefetch.get(id);
  const entry: RacePrefetchEntry = existing && existing.expiresAt > now
    ? existing
    : { expiresAt: now + 10_000 };
  if (!entry.race) {
    entry.race = getX<Race>("race", id);
    void entry.race.then((race) => {
      prefetchSignalChunks(id, race?.signalChunks);
    }).catch(() => {});
  }
  if (!entry.startlist) {
    entry.startlist = getStartlist(id);
    // The page may still be downloading when a prefetched request fails.
    // Keep the rejection for its consumer without an unhandled-rejection event.
    void entry.startlist.catch(() => {});
  }
  if (includeTimes && !entry.times) entry.times = getNdjson(`/times/${id}`);
  racePrefetch.set(id, entry);
};

const consumePrefetchField = <K extends "race" | "startlist" | "times">(
  id: string,
  field: K,
): RacePrefetchEntry[K] | undefined => {
  const entry = racePrefetch.get(id);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    racePrefetch.delete(id);
    return undefined;
  }
  const val = entry[field];
  delete entry[field];
  if (!entry.race && !entry.startlist && !entry.times) {
    racePrefetch.delete(id);
  }
  return val;
};

export const consumePrefetchedRace = (id: string) =>
  consumePrefetchField(id, "race");

export const consumePrefetchedStartlist = (id: string) =>
  consumePrefetchField(id, "startlist");

export const consumePrefetchedTimes = <T = unknown>(id: string) =>
  consumePrefetchField(id, "times") as Promise<T[]> | undefined;

export const consumePrefetchedSignalChunk = (
  id: string,
  name: string,
): Promise<SignalChunkBody | null> | undefined => {
  const entry = signalChunkPrefetch.get(id);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    signalChunkPrefetch.delete(id);
    return undefined;
  }
  const val = entry.chunks.get(name);
  entry.chunks.delete(name);
  if (entry.chunks.size === 0) {
    signalChunkPrefetch.delete(id);
  }
  return val;
};

const nativeGroupBy = (
  Map as unknown as {
    groupBy?: <T, K>(items: Iterable<T>, keyFn: (item: T) => K) => Map<K, T[]>;
  }
).groupBy;

const groupByMap = <T, K>(items: T[], keyFn: (item: T) => K): Map<K, T[]> => {
  if (typeof nativeGroupBy === "function") {
    return nativeGroupBy(items, keyFn);
  }
  const out = new Map<K, T[]>();
  for (const item of items) {
    const key = keyFn(item);
    const list = out.get(key);
    if (list) list.push(item);
    else out.set(key, [item]);
  }
  return out;
};

// FIXME change group to competition, and add startgroup (data model)
export const catGroup = (startlist: Starter[]) =>
  startlist.reduce((p, c) => {
    if (!p.has(c.cat)) {
      p.set(c.cat, c.group);
    }
    return p;
  }, new Map<string, string>());

export const byCat = (startlist: Starter[] = []) =>
  groupByMap(startlist, ({ cat }) => cat);

export const byGroup = (startlist: Starter[] = []) =>
  groupByMap(startlist, ({ group }) => group);

export const byGroupAndCat = (startlist: Starter[] = []) =>
  groupByMap(startlist, ({ group, cat }) => `${group} ${cat}`);

export const byGroupAndCatFastestFirst = <
  T extends Starter & { used?: Temporal.Duration | string | null },
>(
  startlist: T[] = [],
) => {
  const gc = groupByMap(startlist, ({ group, cat }) => `${group} ${cat}`);
  const ff = new Map<string, T[]>();
  for (const [k, arr] of gc) {
    ff.set(
      k,
      [...arr].sort((a, b) =>
        Temporal.Duration.compare(a.used ?? "PT24H", b.used ?? "PT24H")
      ),
    );
  }
  return ff;
};
