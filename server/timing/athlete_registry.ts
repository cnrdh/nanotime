import {
  extractBirthYear,
  normalizeAthleteName,
  normalizeClub,
  normalizeGender,
  scoreAthleteNameSimilarity,
} from "../helpers/athlete_similarity.ts";
import { genId } from "../helpers/id.ts";
import type {
  AthleteMatchConfidence,
  AthleteRaceLink,
  GlobalAthlete,
  StorageBackend,
} from "../storage/types.ts";
import type { Race, Starter } from "../types.ts";

export interface SyncStarterResult {
  athlete: GlobalAthlete;
  link: AthleteRaceLink;
  createdAthlete: boolean;
  createdLink: boolean;
  updatedAthlete: boolean;
  updatedLink: boolean;
}

export interface SyncRaceStats {
  raceId: string;
  startersProcessed: number;
  athletesCreated: number;
  athletesUpdated: number;
  linksCreated: number;
  linksUpdated: number;
  skipped: number;
}

export interface BackfillStats {
  racesProcessed: number;
  startersProcessed: number;
  athletesCreated: number;
  athletesUpdated: number;
  linksCreated: number;
  linksUpdated: number;
  skipped: number;
}

export interface MergeAthletesResult {
  merged: boolean;
  source: GlobalAthlete;
  target: GlobalAthlete;
  linksReassigned: number;
  bindingsReassigned: number;
}

export interface SplitAthleteLinkResult {
  athlete: GlobalAthlete;
  link: AthleteRaceLink;
  createdNewAthlete: boolean;
}

const ULID_RE = /^[0-9a-hjkmnp-tv-z]{26}$/i;
const PERSONAL_TAG_RE = /^\d{5,}$/;

export function isExternalLocalId(localAthleteId: string): boolean {
  const trimmed = localAthleteId.trim();
  return trimmed.length > 0 && !ULID_RE.test(trimmed);
}

export function extractStarterTags(starter: Starter): string[] {
  const raw = [
    ...(Array.isArray(starter.tags) ? starter.tags : []),
    starter.tag1 ?? "",
    starter.tag2 ?? "",
  ];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const trimmed = String(item ?? "").trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function extractPersonalTags(tags?: string[]): Set<string> {
  const out = new Set<string>();
  if (!tags) return out;
  for (const tag of tags) {
    const trimmed = tag.trim();
    if (PERSONAL_TAG_RE.test(trimmed)) {
      out.add(trimmed);
    }
  }
  return out;
}

function areNamesCompatibleForExternalId(
  normA: string,
  normB: string,
): boolean {
  if (!normA || !normB) return false;
  if (normA === normB) return true;
  return scoreAthleteNameSimilarity(normA, normB) >= 0.85;
}

function resolveCanonicalFromMap(
  byUlid: Map<string, GlobalAthlete>,
  ulid: string,
  maxDepth = 8,
): GlobalAthlete | null {
  let current = byUlid.get(ulid) ?? null;
  if (!current) return null;
  const visited = new Set<string>([current.ulid]);
  for (let depth = 0; depth < maxDepth; depth++) {
    const nextUlid = current.mergedIntoUlid;
    if (!nextUlid) return current;
    if (visited.has(nextUlid)) return current;
    visited.add(nextUlid);
    const next = byUlid.get(nextUlid);
    if (!next) return current;
    current = next;
  }
  return current;
}

export async function resolveCanonicalGlobalAthlete(
  storage: StorageBackend,
  ulid: string,
  maxDepth = 8,
): Promise<GlobalAthlete | null> {
  let current = await storage.getGlobalAthlete(ulid);
  if (!current) return null;
  const visited = new Set<string>([current.ulid]);
  for (let depth = 0; depth < maxDepth; depth++) {
    const nextUlid = current.mergedIntoUlid;
    if (!nextUlid) return current;
    if (visited.has(nextUlid)) return current;
    visited.add(nextUlid);
    const next = await storage.getGlobalAthlete(nextUlid);
    if (!next) return current;
    current = next;
  }
  return current;
}

interface NormalizedStarterMeta {
  gn: string;
  fn: string;
  canonicalName: string;
  normalizedName: string;
  birthYear?: number;
  gender?: "f" | "m";
  clubRaw?: string;
  clubNorm: string;
  country?: string;
  tags: string[];
  personalTags: Set<string>;
}

function extractStarterMeta(starter: Starter): NormalizedStarterMeta | null {
  if (starter.unknownBib) return null;
  const gn = (starter.gn ?? "").trim();
  const fn = (starter.fn ?? "").trim();
  const normalizedName = normalizeAthleteName(gn, fn);
  if (!normalizedName) return null;

  const canonicalName = [gn, fn].filter(Boolean).join(" ").trim();
  const birthYear = extractBirthYear(starter);
  const gender = normalizeGender(starter.gender);
  const clubRaw = starter.club?.trim() || undefined;
  const clubNorm = normalizeClub(clubRaw);
  const country = starter.country?.trim() || undefined;
  const tags = extractStarterTags(starter);
  const personalTags = extractPersonalTags(tags);

  return {
    gn,
    fn,
    canonicalName,
    normalizedName,
    birthYear,
    gender,
    clubRaw,
    clubNorm,
    country,
    tags,
    personalTags,
  };
}

function hasHardConflict(
  meta: NormalizedStarterMeta,
  candidate: GlobalAthlete,
): boolean {
  if (
    meta.birthYear !== undefined &&
    candidate.birthYear !== undefined &&
    meta.birthYear !== candidate.birthYear
  ) {
    return true;
  }
  const candGender = normalizeGender(candidate.gender);
  if (
    meta.gender !== undefined &&
    candGender !== undefined &&
    meta.gender !== candGender
  ) {
    return true;
  }
  return false;
}

function hasClubConflict(
  meta: NormalizedStarterMeta,
  candidate: GlobalAthlete,
): boolean {
  if (!meta.clubNorm) return false;
  const candClub = normalizeClub(candidate.club);
  if (!candClub) return false;
  return meta.clubNorm !== candClub;
}

function enrichGlobalAthlete(
  athlete: GlobalAthlete,
  meta: {
    birthYear?: number;
    gender?: string;
    club?: string;
    country?: string;
  },
  now: string,
): { athlete: GlobalAthlete; changed: boolean } {
  let changed = false;
  const updated: GlobalAthlete = { ...athlete };

  if (updated.birthYear === undefined && meta.birthYear !== undefined) {
    updated.birthYear = meta.birthYear;
    changed = true;
  }
  if (!normalizeGender(updated.gender) && normalizeGender(meta.gender)) {
    updated.gender = normalizeGender(meta.gender);
    changed = true;
  }
  if (!updated.club?.trim() && meta.club?.trim()) {
    updated.club = meta.club.trim();
    changed = true;
  }
  if (!updated.country?.trim() && meta.country?.trim()) {
    updated.country = meta.country.trim();
    changed = true;
  }
  if (changed) {
    updated.updatedAt = now;
  }
  return { athlete: updated, changed };
}

function sameStringArray(a?: string[], b?: string[]): boolean {
  const left = a ?? [];
  const right = b ?? [];
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function buildUpdatedLink(
  existing: AthleteRaceLink,
  athleteUlid: string,
  meta: NormalizedStarterMeta,
  now: string,
): { link: AthleteRaceLink; changed: boolean } {
  const nextTags = meta.tags.length > 0 ? meta.tags : undefined;
  const changed =
    existing.athleteUlid !== athleteUlid ||
    existing.gn !== meta.gn ||
    existing.fn !== meta.fn ||
    existing.club !== meta.clubRaw ||
    existing.birthYear !== meta.birthYear ||
    existing.gender !== meta.gender ||
    existing.country !== meta.country ||
    !sameStringArray(existing.tags, nextTags);

  if (!changed) {
    return { link: existing, changed: false };
  }

  const next: AthleteRaceLink = {
    raceId: existing.raceId,
    localAthleteId: existing.localAthleteId,
    athleteUlid,
    source: existing.source,
    matchConfidence: existing.matchConfidence,
    gn: meta.gn,
    fn: meta.fn,
    createdAt: existing.createdAt,
    updatedAt: now,
  };
  if (meta.clubRaw !== undefined) next.club = meta.clubRaw;
  if (meta.birthYear !== undefined) next.birthYear = meta.birthYear;
  if (meta.gender !== undefined) next.gender = meta.gender;
  if (meta.country !== undefined) next.country = meta.country;
  if (nextTags !== undefined) next.tags = nextTags;
  return { link: next, changed: true };
}

function buildNewLink(
  raceId: string,
  localAthleteId: string,
  athleteUlid: string,
  confidence: AthleteMatchConfidence,
  meta: NormalizedStarterMeta,
  now: string,
): AthleteRaceLink {
  const link: AthleteRaceLink = {
    raceId,
    localAthleteId,
    athleteUlid,
    source: "auto",
    matchConfidence: confidence,
    gn: meta.gn,
    fn: meta.fn,
    createdAt: now,
    updatedAt: now,
  };
  if (meta.clubRaw !== undefined) link.club = meta.clubRaw;
  if (meta.birthYear !== undefined) link.birthYear = meta.birthYear;
  if (meta.gender !== undefined) link.gender = meta.gender;
  if (meta.country !== undefined) link.country = meta.country;
  if (meta.tags.length > 0) link.tags = meta.tags;
  return link;
}

function buildNewAthlete(
  meta: NormalizedStarterMeta,
  now: string,
): GlobalAthlete {
  const athlete: GlobalAthlete = {
    ulid: genId(),
    canonicalName: meta.canonicalName,
    gn: meta.gn,
    fn: meta.fn,
    normalizedName: meta.normalizedName,
    createdAt: now,
    updatedAt: now,
  };
  if (meta.birthYear !== undefined) athlete.birthYear = meta.birthYear;
  if (meta.gender !== undefined) athlete.gender = meta.gender;
  if (meta.clubRaw !== undefined) athlete.club = meta.clubRaw;
  if (meta.country !== undefined) athlete.country = meta.country;
  return athlete;
}

function selectMatchCandidate(params: {
  starterId: string;
  meta: NormalizedStarterMeta;
  nameCandidates: GlobalAthlete[];
  extCandidates: GlobalAthlete[];
  linksByUlid: Map<string, AthleteRaceLink[]>;
}): { athlete: GlobalAthlete; confidence: AthleteMatchConfidence } | null {
  const { starterId, meta, nameCandidates, extCandidates, linksByUlid } =
    params;

  // Rule A: Same external source ID + compatible name + no hard conflict
  if (isExternalLocalId(starterId) && extCandidates.length > 0) {
    const validExt = extCandidates.filter(
      (c) =>
        !c.mergedIntoUlid &&
        !hasHardConflict(meta, c) &&
        areNamesCompatibleForExternalId(meta.normalizedName, c.normalizedName),
    );
    if (validExt.length === 1) {
      return { athlete: validExt[0], confidence: "external_id" };
    }
    if (validExt.length > 1) {
      const clubCompatible = validExt.filter((c) => !hasClubConflict(meta, c));
      const pool = clubCompatible.length > 0 ? clubCompatible : validExt;
      pool.sort((a, b) => {
        const scoreDiff =
          scoreAthleteNameSimilarity(meta.normalizedName, b.normalizedName) -
          scoreAthleteNameSimilarity(meta.normalizedName, a.normalizedName);
        if (scoreDiff !== 0) return scoreDiff;
        return a.ulid.localeCompare(b.ulid);
      });
      return { athlete: pool[0], confidence: "external_id" };
    }
  }

  const nonConflicting = nameCandidates.filter(
    (c) => !c.mergedIntoUlid && !hasHardConflict(meta, c),
  );
  if (nonConflicting.length === 0) return null;

  // Rule B: Personal transponder tag (>= 5 digits) + same normalized name + no hard conflict
  if (meta.personalTags.size > 0) {
    const tagMatches = nonConflicting.filter((c) => {
      const cLinks = linksByUlid.get(c.ulid) ?? [];
      for (const link of cLinks) {
        const cPersonal = extractPersonalTags(link.tags);
        for (const t of meta.personalTags) {
          if (cPersonal.has(t)) return true;
        }
      }
      return false;
    });
    if (tagMatches.length === 1) {
      return { athlete: tagMatches[0], confidence: "tag" };
    }
    if (tagMatches.length > 1) {
      const clubCompat = tagMatches.filter((c) => !hasClubConflict(meta, c));
      if (clubCompat.length === 1) {
        return { athlete: clubCompat[0], confidence: "tag" };
      }
    }
  }

  // Rule C: Exact club + compatible metadata
  if (meta.clubNorm) {
    const exactClubMatches = nonConflicting.filter((c) => {
      const cClub = normalizeClub(c.club);
      return cClub !== "" && cClub === meta.clubNorm;
    });
    if (exactClubMatches.length === 1) {
      return { athlete: exactClubMatches[0], confidence: "exact_meta" };
    }
    if (exactClubMatches.length > 1 && meta.birthYear !== undefined) {
      const exactYearMatches = exactClubMatches.filter(
        (c) => c.birthYear === meta.birthYear,
      );
      if (exactYearMatches.length === 1) {
        return { athlete: exactYearMatches[0], confidence: "exact_meta" };
      }
    }
    // Multiple ambiguous candidates in the same club -> do not auto-merge
    if (exactClubMatches.length > 1) {
      return null;
    }
  }

  // Rule D: Unique unambiguous name without conflicting clubs
  const clubCompatible = nonConflicting.filter((c) => !hasClubConflict(meta, c));
  if (clubCompatible.length === 1) {
    return { athlete: clubCompatible[0], confidence: "unique_name" };
  }

  return null;
}

export async function syncStarterToRegistry(
  registryStorage: StorageBackend,
  raceId: string,
  starter: Starter,
): Promise<SyncStarterResult | null> {
  const meta = extractStarterMeta(starter);
  if (!meta) return null;

  const now = Temporal.Now.instant().toString();
  const existingLink = await registryStorage.getAthleteRaceLink(
    raceId,
    starter.id,
  );
  if (existingLink) {
    const canonical = await resolveCanonicalGlobalAthlete(
      registryStorage,
      existingLink.athleteUlid,
    );
    if (canonical) {
      const enriched = enrichGlobalAthlete(
        canonical,
        {
          birthYear: meta.birthYear,
          gender: meta.gender,
          club: meta.clubRaw,
          country: meta.country,
        },
        now,
      );
      if (enriched.changed) {
        await registryStorage.saveGlobalAthlete(enriched.athlete);
      }
      const nextLink = buildUpdatedLink(
        existingLink,
        canonical.ulid,
        meta,
        now,
      );
      if (nextLink.changed) {
        await registryStorage.saveAthleteRaceLink(nextLink.link);
      }
      return {
        athlete: enriched.athlete,
        link: nextLink.link,
        createdAthlete: false,
        createdLink: false,
        updatedAthlete: enriched.changed,
        updatedLink: nextLink.changed,
      };
    }
  }

  const nameCandidates =
    await registryStorage.findGlobalAthletesByNormalizedName(
      meta.normalizedName,
    );

  const extCandidates: GlobalAthlete[] = [];
  if (isExternalLocalId(starter.id)) {
    const extLinks = await registryStorage.listAthleteRaceLinksByLocalId(
      starter.id,
    );
    const seenExt = new Set<string>();
    for (const l of extLinks) {
      const canonical = await resolveCanonicalGlobalAthlete(
        registryStorage,
        l.athleteUlid,
      );
      if (canonical && !seenExt.has(canonical.ulid)) {
        seenExt.add(canonical.ulid);
        extCandidates.push(canonical);
      }
    }
  }

  const linksByUlid = new Map<string, AthleteRaceLink[]>();
  if (meta.personalTags.size > 0 && nameCandidates.length > 0) {
    const candUlids = nameCandidates.map((c) => c.ulid);
    const loadedLinks = registryStorage.listAthleteRaceLinksByUlids
      ? await registryStorage.listAthleteRaceLinksByUlids(candUlids)
      : (
        await Promise.all(
          candUlids.map((u) => registryStorage.listAthleteRaceLinksByUlid(u)),
        )
      ).flat();
    for (const l of loadedLinks) {
      const arr = linksByUlid.get(l.athleteUlid) ?? [];
      arr.push(l);
      linksByUlid.set(l.athleteUlid, arr);
    }
  }

  const matched = selectMatchCandidate({
    starterId: starter.id,
    meta,
    nameCandidates,
    extCandidates,
    linksByUlid,
  });

  if (matched) {
    const enriched = enrichGlobalAthlete(
      matched.athlete,
      {
        birthYear: meta.birthYear,
        gender: meta.gender,
        club: meta.clubRaw,
        country: meta.country,
      },
      now,
    );
    if (enriched.changed) {
      await registryStorage.saveGlobalAthlete(enriched.athlete);
    }
    const link = buildNewLink(
      raceId,
      starter.id,
      enriched.athlete.ulid,
      matched.confidence,
      meta,
      now,
    );
    await registryStorage.saveAthleteRaceLink(link);
    return {
      athlete: enriched.athlete,
      link,
      createdAthlete: false,
      createdLink: true,
      updatedAthlete: enriched.changed,
      updatedLink: false,
    };
  }

  const athlete = buildNewAthlete(meta, now);
  const link = buildNewLink(
    raceId,
    starter.id,
    athlete.ulid,
    "new",
    meta,
    now,
  );
  await registryStorage.saveGlobalAthlete(athlete);
  await registryStorage.saveAthleteRaceLink(link);
  return {
    athlete,
    link,
    createdAthlete: true,
    createdLink: true,
    updatedAthlete: false,
    updatedLink: false,
  };
}

export async function syncRaceToRegistry(
  race: Race,
  starters: Starter[],
  registryStorage: StorageBackend,
): Promise<SyncRaceStats> {
  const stats: SyncRaceStats = {
    raceId: race.id,
    startersProcessed: starters.length,
    athletesCreated: 0,
    athletesUpdated: 0,
    linksCreated: 0,
    linksUpdated: 0,
    skipped: 0,
  };
  if (starters.length === 0) return stats;

  const [existingRaceLinks, allAthletes] = await Promise.all([
    registryStorage.listAthleteRaceLinksByRace(race.id),
    registryStorage.listGlobalAthletes({ includeMerged: true }),
  ]);

  const raceLinkByLocalId = new Map<string, AthleteRaceLink>();
  for (const l of existingRaceLinks) {
    raceLinkByLocalId.set(l.localAthleteId, l);
  }

  const athleteByUlid = new Map<string, GlobalAthlete>();
  const activeByNormName = new Map<string, GlobalAthlete[]>();
  for (const a of allAthletes) {
    athleteByUlid.set(a.ulid, a);
    if (!a.mergedIntoUlid) {
      const list = activeByNormName.get(a.normalizedName) ?? [];
      list.push(a);
      activeByNormName.set(a.normalizedName, list);
    }
  }

  // Determine which unlinked starters need external local_id or personal-tag lookups
  const neededLocalIds = new Set<string>();
  const neededCandUlids = new Set<string>();
  const parsedStarters: Array<{
    starter: Starter;
    meta: NormalizedStarterMeta | null;
  }> = [];

  for (const starter of starters) {
    const meta = extractStarterMeta(starter);
    parsedStarters.push({ starter, meta });
    if (!meta) continue;

    const existingLink = raceLinkByLocalId.get(starter.id);
    if (
      existingLink &&
      resolveCanonicalFromMap(athleteByUlid, existingLink.athleteUlid)
    ) {
      continue;
    }

    if (isExternalLocalId(starter.id)) {
      neededLocalIds.add(starter.id);
    }
    if (meta.personalTags.size > 0) {
      const cands = activeByNormName.get(meta.normalizedName);
      if (cands) {
        for (const c of cands) neededCandUlids.add(c.ulid);
      }
    }
  }

  const linksByLocalId = new Map<string, AthleteRaceLink[]>();
  if (neededLocalIds.size > 0) {
    const ids = [...neededLocalIds];
    const extLinks = registryStorage.listAthleteRaceLinksByLocalIds
      ? await registryStorage.listAthleteRaceLinksByLocalIds(ids)
      : (
        await Promise.all(
          ids.map((id) => registryStorage.listAthleteRaceLinksByLocalId(id)),
        )
      ).flat();
    for (const l of extLinks) {
      const list = linksByLocalId.get(l.localAthleteId) ?? [];
      list.push(l);
      linksByLocalId.set(l.localAthleteId, list);
    }
  }

  const linksByUlid = new Map<string, AthleteRaceLink[]>();
  if (neededCandUlids.size > 0) {
    const ulids = [...neededCandUlids];
    const candLinks = registryStorage.listAthleteRaceLinksByUlids
      ? await registryStorage.listAthleteRaceLinksByUlids(ulids)
      : (
        await Promise.all(
          ulids.map((u) => registryStorage.listAthleteRaceLinksByUlid(u)),
        )
      ).flat();
    for (const l of candLinks) {
      const list = linksByUlid.get(l.athleteUlid) ?? [];
      list.push(l);
      linksByUlid.set(l.athleteUlid, list);
    }
  }

  const dirtyAthletes = new Map<string, GlobalAthlete>();
  const createdAthleteUlids = new Set<string>();
  const updatedAthleteUlids = new Set<string>();
  const dirtyLinks: AthleteRaceLink[] = [];
  const now = Temporal.Now.instant().toString();

  for (const { starter, meta } of parsedStarters) {
    if (!meta) {
      stats.skipped++;
      continue;
    }

    const existingLink = raceLinkByLocalId.get(starter.id);
    if (existingLink) {
      const canonical = resolveCanonicalFromMap(
        athleteByUlid,
        existingLink.athleteUlid,
      );
      if (canonical) {
        const enriched = enrichGlobalAthlete(
          canonical,
          {
            birthYear: meta.birthYear,
            gender: meta.gender,
            club: meta.clubRaw,
            country: meta.country,
          },
          now,
        );
        if (enriched.changed) {
          athleteByUlid.set(enriched.athlete.ulid, enriched.athlete);
          const list = activeByNormName.get(enriched.athlete.normalizedName);
          if (list) {
            const idx = list.findIndex((x) => x.ulid === enriched.athlete.ulid);
            if (idx >= 0) list[idx] = enriched.athlete;
          }
          dirtyAthletes.set(enriched.athlete.ulid, enriched.athlete);
          if (!createdAthleteUlids.has(enriched.athlete.ulid)) {
            updatedAthleteUlids.add(enriched.athlete.ulid);
          }
        }
        const nextLink = buildUpdatedLink(
          existingLink,
          canonical.ulid,
          meta,
          now,
        );
        if (nextLink.changed) {
          raceLinkByLocalId.set(starter.id, nextLink.link);
          const uLinks = linksByUlid.get(canonical.ulid);
          if (uLinks) {
            const idx = uLinks.findIndex(
              (l) =>
                l.raceId === nextLink.link.raceId &&
                l.localAthleteId === nextLink.link.localAthleteId,
            );
            if (idx >= 0) {
              uLinks[idx] = nextLink.link;
            } else {
              uLinks.push(nextLink.link);
            }
          }
          dirtyLinks.push(nextLink.link);
          stats.linksUpdated++;
        }
        continue;
      }
    }

    const nameCandidates = activeByNormName.get(meta.normalizedName) ?? [];
    const extCandidates: GlobalAthlete[] = [];
    if (isExternalLocalId(starter.id)) {
      const extLinks = linksByLocalId.get(starter.id) ?? [];
      const seenExt = new Set<string>();
      for (const l of extLinks) {
        const canonical = resolveCanonicalFromMap(athleteByUlid, l.athleteUlid);
        if (canonical && !seenExt.has(canonical.ulid)) {
          seenExt.add(canonical.ulid);
          extCandidates.push(canonical);
        }
      }
    }

    const matched = selectMatchCandidate({
      starterId: starter.id,
      meta,
      nameCandidates,
      extCandidates,
      linksByUlid,
    });

    if (matched) {
      const enriched = enrichGlobalAthlete(
        matched.athlete,
        {
          birthYear: meta.birthYear,
          gender: meta.gender,
          club: meta.clubRaw,
          country: meta.country,
        },
        now,
      );
      if (enriched.changed) {
        athleteByUlid.set(enriched.athlete.ulid, enriched.athlete);
        // Also update the object inside activeByNormName
        const list = activeByNormName.get(enriched.athlete.normalizedName);
        if (list) {
          const idx = list.findIndex((x) => x.ulid === enriched.athlete.ulid);
          if (idx >= 0) list[idx] = enriched.athlete;
        }
        dirtyAthletes.set(enriched.athlete.ulid, enriched.athlete);
        if (!createdAthleteUlids.has(enriched.athlete.ulid)) {
          updatedAthleteUlids.add(enriched.athlete.ulid);
        }
      }
      const link = buildNewLink(
        race.id,
        starter.id,
        enriched.athlete.ulid,
        matched.confidence,
        meta,
        now,
      );
      raceLinkByLocalId.set(starter.id, link);
      const uList = linksByUlid.get(enriched.athlete.ulid) ?? [];
      uList.push(link);
      linksByUlid.set(enriched.athlete.ulid, uList);
      if (isExternalLocalId(starter.id)) {
        const lList = linksByLocalId.get(starter.id) ?? [];
        lList.push(link);
        linksByLocalId.set(starter.id, lList);
      }
      dirtyLinks.push(link);
      stats.linksCreated++;
    } else {
      const athlete = buildNewAthlete(meta, now);
      athleteByUlid.set(athlete.ulid, athlete);
      const list = activeByNormName.get(athlete.normalizedName) ?? [];
      list.push(athlete);
      activeByNormName.set(athlete.normalizedName, list);
      dirtyAthletes.set(athlete.ulid, athlete);
      createdAthleteUlids.add(athlete.ulid);

      const link = buildNewLink(
        race.id,
        starter.id,
        athlete.ulid,
        "new",
        meta,
        now,
      );
      raceLinkByLocalId.set(starter.id, link);
      linksByUlid.set(athlete.ulid, [link]);
      if (isExternalLocalId(starter.id)) {
        const lList = linksByLocalId.get(starter.id) ?? [];
        lList.push(link);
        linksByLocalId.set(starter.id, lList);
      }
      dirtyLinks.push(link);
      stats.linksCreated++;
    }
  }

  stats.athletesCreated = createdAthleteUlids.size;
  stats.athletesUpdated = updatedAthleteUlids.size;

  const athletesToSave = [...dirtyAthletes.values()];
  if (athletesToSave.length > 0) {
    if (registryStorage.saveGlobalAthletes) {
      await registryStorage.saveGlobalAthletes(athletesToSave);
    } else {
      for (const a of athletesToSave) {
        await registryStorage.saveGlobalAthlete(a);
      }
    }
  }
  if (dirtyLinks.length > 0) {
    await registryStorage.saveAthleteRaceLinks(dirtyLinks);
  }

  return stats;
}

export async function backfillStorageToRegistry(
  sourceStorage: StorageBackend,
  registryStorage: StorageBackend,
): Promise<BackfillStats> {
  const races = await sourceStorage.listRaces({ reverse: false });
  const totals: BackfillStats = {
    racesProcessed: 0,
    startersProcessed: 0,
    athletesCreated: 0,
    athletesUpdated: 0,
    linksCreated: 0,
    linksUpdated: 0,
    skipped: 0,
  };

  for (const race of races) {
    const starters = await sourceStorage.listRaceAthletes(race.id);
    const raceStats = await syncRaceToRegistry(race, starters, registryStorage);
    totals.racesProcessed++;
    totals.startersProcessed += raceStats.startersProcessed;
    totals.athletesCreated += raceStats.athletesCreated;
    totals.athletesUpdated += raceStats.athletesUpdated;
    totals.linksCreated += raceStats.linksCreated;
    totals.linksUpdated += raceStats.linksUpdated;
    totals.skipped += raceStats.skipped;
  }

  return totals;
}

export async function backfillAllRacesToRegistry(
  storage: StorageBackend,
): Promise<BackfillStats> {
  return backfillStorageToRegistry(storage, storage);
}

export async function mergeGlobalAthletes(
  storage: StorageBackend,
  sourceUlid: string,
  targetUlid: string,
): Promise<MergeAthletesResult> {
  const [source, target] = await Promise.all([
    resolveCanonicalGlobalAthlete(storage, sourceUlid),
    resolveCanonicalGlobalAthlete(storage, targetUlid),
  ]);
  if (!source) {
    throw new Error(`Source global athlete not found: ${sourceUlid}`);
  }
  if (!target) {
    throw new Error(`Target global athlete not found: ${targetUlid}`);
  }
  if (source.ulid === target.ulid) {
    return {
      merged: false,
      source,
      target,
      linksReassigned: 0,
      bindingsReassigned: 0,
    };
  }

  const now = Temporal.Now.instant().toString();
  const [linksReassigned, bindingsReassigned] = await Promise.all([
    storage.reassignAthleteRaceLinks(source.ulid, target.ulid),
    storage.reassignExternalBindings(source.ulid, target.ulid),
  ]);

  const enriched = enrichGlobalAthlete(
    target,
    {
      birthYear: source.birthYear,
      gender: source.gender,
      club: source.club,
      country: source.country,
    },
    now,
  );
  const updatedTarget: GlobalAthlete = {
    ...enriched.athlete,
    updatedAt: now,
  };
  const updatedSource: GlobalAthlete = {
    ...source,
    mergedIntoUlid: target.ulid,
    updatedAt: now,
  };

  if (storage.saveGlobalAthletes) {
    await storage.saveGlobalAthletes([updatedTarget, updatedSource]);
  } else {
    await storage.saveGlobalAthlete(updatedTarget);
    await storage.saveGlobalAthlete(updatedSource);
  }

  return {
    merged: true,
    source: updatedSource,
    target: updatedTarget,
    linksReassigned,
    bindingsReassigned,
  };
}

export async function splitAthleteRaceLink(
  storage: StorageBackend,
  opts: {
    ulid: string;
    raceId: string;
    localAthleteId: string;
    targetUlid?: string;
  },
): Promise<SplitAthleteLinkResult> {
  const source = await resolveCanonicalGlobalAthlete(storage, opts.ulid);
  if (!source) {
    throw new Error(`Global athlete not found: ${opts.ulid}`);
  }
  const link = await storage.getAthleteRaceLink(
    opts.raceId,
    opts.localAthleteId,
  );
  if (!link) {
    throw new Error(
      `Athlete race link not found: ${opts.raceId}/${opts.localAthleteId}`,
    );
  }
  const linkOwner = await resolveCanonicalGlobalAthlete(
    storage,
    link.athleteUlid,
  );
  if (!linkOwner || linkOwner.ulid !== source.ulid) {
    throw new Error(
      `Athlete race link ${opts.raceId}/${opts.localAthleteId} does not belong to ${source.ulid}`,
    );
  }

  const now = Temporal.Now.instant().toString();
  let dest: GlobalAthlete;
  let createdNewAthlete = false;

  if (opts.targetUlid) {
    const resolvedDest = await resolveCanonicalGlobalAthlete(
      storage,
      opts.targetUlid,
    );
    if (!resolvedDest) {
      throw new Error(`Target global athlete not found: ${opts.targetUlid}`);
    }
    if (resolvedDest.ulid === source.ulid) {
      throw new Error("Target global athlete must differ from source athlete");
    }
    dest = resolvedDest;
  } else {
    const canonicalName = [link.gn, link.fn].filter(Boolean).join(" ").trim();
    const gender = normalizeGender(link.gender);
    dest = {
      ulid: genId(),
      canonicalName,
      gn: link.gn,
      fn: link.fn,
      normalizedName: normalizeAthleteName(link.gn, link.fn),
      createdAt: now,
      updatedAt: now,
    };
    if (link.birthYear !== undefined) dest.birthYear = link.birthYear;
    if (gender !== undefined) dest.gender = gender;
    if (link.club !== undefined) dest.club = link.club;
    if (link.country !== undefined) dest.country = link.country;
    await storage.saveGlobalAthlete(dest);
    createdNewAthlete = true;
  }

  const updatedLink: AthleteRaceLink = {
    ...link,
    athleteUlid: dest.ulid,
    source: "split",
    matchConfidence: "manual",
    updatedAt: now,
  };
  await storage.saveAthleteRaceLink(updatedLink);

  return {
    athlete: dest,
    link: updatedLink,
    createdNewAthlete,
  };
}
