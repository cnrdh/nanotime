import type { Context } from "hono";
import {
  foldDiacritics,
  normalizeAthleteName,
  normalizeGender,
  rankCandidateAthletes,
} from "../helpers/athlete_similarity.ts";
import { genId } from "../helpers/id.ts";
import type {
  AppNotification,
  AthleteExternalBinding,
  AthleteRaceLink,
  ExternalBindingStatus,
  GlobalAthlete,
  StorageBackend,
} from "../storage/types.ts";
import {
  backfillAllRacesToRegistry,
  mergeGlobalAthletes,
  resolveCanonicalGlobalAthlete,
  splitAthleteRaceLink,
} from "../timing/athlete_registry.ts";
import type { Race, Starter } from "../types.ts";
import {
  assertSameOriginMutation,
  type AuthConfig,
  type AuthOrgSummary,
  type AuthUser,
  canOperateAthlete,
  canOperateRace,
  canViewRace,
  isRacePublic,
  matchesGoogleIdentity,
  readJsonBodyBounded,
  readSessionUser,
} from "./auth.ts";

const PROVIDER_RE = /^[a-z0-9_-]{1,32}$/;
const MAX_EXTERNAL_ID_LEN = 160;
const MAX_LABEL_LEN = 160;
const MAX_NOTE_LEN = 500;
const MAX_NAME_LEN = 160;
const CANDIDATE_LIMIT = 25;

interface CandidateRaceSummary {
  raceId: string;
  name: string;
  date?: string;
  orgName?: string;
  club?: string;
  bib?: number;
  cat?: string;
  group?: string;
  public: boolean;
}

interface GlobalAthleteRaceSummary {
  raceId: string;
  localAthleteId: string;
  raceName: string;
  name: string;
  date?: string;
  orgId?: string;
  orgName?: string;
  public: boolean;
  club?: string;
  bib?: number;
  cat?: string;
  group?: string;
}

const setPrivateNoStore = (c: Context): void => {
  c.header("Cache-Control", "private, no-store");
  c.header("Vary", "Cookie");
};

const raceDateString = (race: Race): string | undefined => {
  const raw = race.active?.from;
  if (!raw) return undefined;
  try {
    return Temporal.ZonedDateTime.from(String(raw)).toPlainDate().toString();
  } catch {
    const s = String(raw).slice(0, 10);
    return s || undefined;
  }
};

const extractRaceOrgs = (
  race: Race,
): Array<{ id?: string; name?: string }> => {
  if (!Array.isArray(race.orgs)) return [];
  const out: Array<{ id?: string; name?: string }> = [];
  for (const raw of race.orgs) {
    if (!raw || typeof raw !== "object") continue;
    const rec = raw as { id?: string; name?: string };
    const id = typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : undefined;
    const name = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : undefined;
    if (id || name) {
      out.push({ id, name });
    }
  }
  return out;
};

const racePrimaryOrg = (race: Race): { orgId?: string; orgName?: string } => {
  const orgs = extractRaceOrgs(race);
  const first = orgs[0];
  if (!first) return {};
  return {
    orgId: first.id ?? orgs.find((o) => o.id)?.id,
    orgName: first.name ?? orgs.find((o) => o.name)?.name,
  };
};

const raceHasOrgId = (race: Race, orgId: string): boolean =>
  extractRaceOrgs(race).some((o) => o.id === orgId);

const normalizeExternalIdForProvider = (
  provider: string,
  externalId: string,
): string => {
  const trimmed = externalId.trim();
  if (provider === "google" && trimmed.includes("@")) {
    return trimmed.toLowerCase();
  }
  return trimmed;
};

const sameExternalId = (provider: string, a: string, b: string): boolean => {
  const normA = a.trim();
  const normB = b.trim();
  if (provider === "google") {
    return normA.toLowerCase() === normB.toLowerCase();
  }
  return normA === normB;
};

const bindingRank = (status: ExternalBindingStatus): number => {
  switch (status) {
    case "approved":
      return 3;
    case "pending":
      return 2;
    case "rejected":
      return 1;
  }
};

class RequestLookupCache {
  readonly #storage: StorageBackend;
  readonly #races = new Map<string, Race | null>();
  readonly #starters = new Map<string, Starter | null>();
  readonly #canView = new Map<string, boolean>();
  readonly #canOperate = new Map<string, boolean>();
  readonly #canonical = new Map<string, GlobalAthlete | null>();

  constructor(storage: StorageBackend) {
    this.#storage = storage;
  }

  async getRace(raceId: string): Promise<Race | null> {
    if (this.#races.has(raceId)) {
      return this.#races.get(raceId) ?? null;
    }
    const race = await this.#storage.getRace(raceId);
    this.#races.set(raceId, race);
    return race;
  }

  async getStarter(raceId: string, localAthleteId: string): Promise<Starter | null> {
    const key = `${raceId}\0${localAthleteId}`;
    if (this.#starters.has(key)) {
      return this.#starters.get(key) ?? null;
    }
    const starter = await this.#storage.getRaceAthlete(raceId, localAthleteId);
    this.#starters.set(key, starter);
    return starter;
  }

  async canView(user: AuthUser, race: Race): Promise<boolean> {
    if (isRacePublic(race)) return true;
    const cached = this.#canView.get(race.id);
    if (cached !== undefined) return cached;
    const ok = await canViewRace(user, race, this.#storage);
    this.#canView.set(race.id, ok);
    return ok;
  }

  async canOperate(user: AuthUser, race: Race): Promise<boolean> {
    const cached = this.#canOperate.get(race.id);
    if (cached !== undefined) return cached;
    const ok = await canOperateRace(user, race, this.#storage);
    this.#canOperate.set(race.id, ok);
    return ok;
  }

  async resolveCanonical(ulid: string): Promise<GlobalAthlete | null> {
    if (this.#canonical.has(ulid)) {
      return this.#canonical.get(ulid) ?? null;
    }
    const resolved = await resolveCanonicalGlobalAthlete(this.#storage, ulid);
    this.#canonical.set(ulid, resolved);
    if (resolved) {
      this.#canonical.set(resolved.ulid, resolved);
    }
    return resolved;
  }
}

const loadLinksForUlids = async (
  storage: StorageBackend,
  ulids: string[],
): Promise<Map<string, AthleteRaceLink[]>> => {
  const byUlid = new Map<string, AthleteRaceLink[]>();
  if (ulids.length === 0) return byUlid;
  if (storage.listAthleteRaceLinksByUlids) {
    const chunkSize = 150;
    for (let i = 0; i < ulids.length; i += chunkSize) {
      const slice = ulids.slice(i, i + chunkSize);
      const links = await storage.listAthleteRaceLinksByUlids(slice);
      for (const l of links) {
        const arr = byUlid.get(l.athleteUlid) ?? [];
        arr.push(l);
        byUlid.set(l.athleteUlid, arr);
      }
    }
  } else {
    const batches = await Promise.all(
      ulids.map((u) => storage.listAthleteRaceLinksByUlid(u)),
    );
    for (let i = 0; i < ulids.length; i++) {
      if (batches[i].length > 0) {
        byUlid.set(ulids[i], batches[i]);
      }
    }
  }
  return byUlid;
};

const requireStaffUser = async (
  c: Context,
  storage: StorageBackend,
  authConfig: AuthConfig,
): Promise<{ ok: true; user: AuthUser } | { ok: false; response: Response }> => {
  setPrivateNoStore(c);
  const user = await readSessionUser(c, authConfig, storage);
  if (!user) {
    return { ok: false, response: c.json({ error: "Authentication required" }, 401) };
  }
  if (user.role !== "admin" && user.role !== "operator") {
    return { ok: false, response: c.json({ error: "Operator or admin access required" }, 403) };
  }
  return { ok: true, user };
};

const requireAdminUser = async (
  c: Context,
  storage: StorageBackend,
  authConfig: AuthConfig,
): Promise<{ ok: true; user: AuthUser } | { ok: false; response: Response }> => {
  setPrivateNoStore(c);
  const user = await readSessionUser(c, authConfig, storage);
  if (!user) {
    return { ok: false, response: c.json({ error: "Authentication required" }, 401) };
  }
  if (user.role !== "admin") {
    return { ok: false, response: c.json({ error: "Administrator access required" }, 403) };
  }
  return { ok: true, user };
};

const checkApprovedBindingUniqueness = async (
  storage: StorageBackend,
  cache: RequestLookupCache,
  opts: {
    bindingId?: string;
    athleteUlid: string;
    provider: string;
    externalId: string;
  },
): Promise<string | null> => {
  const sameExt = opts.provider === "google"
    ? (
      await storage.listExternalBindings({
        provider: "google",
        status: "approved",
      })
    ).filter((b) => sameExternalId("google", b.externalId, opts.externalId))
    : await storage.listExternalBindings({
      provider: opts.provider,
      externalId: opts.externalId,
      status: "approved",
    });
  for (const existing of sameExt) {
    if (opts.bindingId && existing.id === opts.bindingId) continue;
    const existingCanonical = await cache.resolveCanonical(existing.athleteUlid);
    const existingUlid = existingCanonical?.ulid ?? existing.athleteUlid;
    if (existingUlid !== opts.athleteUlid) {
      return "This external ID is already approved for another athlete";
    }
  }

  if (opts.provider === "google") {
    const sameAthleteGoogle = await storage.listExternalBindings({
      athleteUlid: opts.athleteUlid,
      provider: "google",
      status: "approved",
    });
    for (const existing of sameAthleteGoogle) {
      if (opts.bindingId && existing.id === opts.bindingId) continue;
      if (!sameExternalId("google", existing.externalId, opts.externalId)) {
        return "This athlete already has an approved Google account binding";
      }
    }
  }

  return null;
};

const collectOperatorOrgNames = async (
  user: AuthUser,
  athleteUlid: string,
  storage: StorageBackend,
  cache: RequestLookupCache,
): Promise<string[]> => {
  const links = await storage.listAthleteRaceLinksByUlid(athleteUlid);
  const names = new Set<string>();
  const seenRaces = new Set<string>();
  for (const link of links) {
    if (seenRaces.has(link.raceId)) continue;
    seenRaces.add(link.raceId);
    const race = await cache.getRace(link.raceId);
    if (!race) continue;
    if (!(await cache.canOperate(user, race))) continue;
    for (const rawOrg of race.orgs ?? []) {
      const org = rawOrg as { name?: string };
      if (typeof org?.name === "string" && org.name.trim()) {
        names.add(org.name.trim());
      }
    }
  }
  return [...names].sort((a, b) => a.localeCompare(b));
};

const buildGlobalAthleteSummary = async (
  athlete: GlobalAthlete,
  bindings: AthleteExternalBinding[],
  links: AthleteRaceLink[],
  user: AuthUser,
  cache: RequestLookupCache,
) => {
  let canManage = user.role === "admin";
  let privateRaceCount = 0;
  const races: GlobalAthleteRaceSummary[] = [];

  for (const link of links) {
    const race = await cache.getRace(link.raceId);
    if (!race) continue;
    const canOp = await cache.canOperate(user, race);
    if (canOp) {
      canManage = true;
    }
    const pub = isRacePublic(race);
    if (!pub && !canOp) {
      privateRaceCount++;
      continue;
    }
    const starter = await cache.getStarter(race.id, link.localAthleteId);
    const { orgId, orgName } = racePrimaryOrg(race);
    races.push({
      raceId: race.id,
      localAthleteId: link.localAthleteId,
      raceName: race.name,
      name: race.name,
      ...(raceDateString(race) ? { date: raceDateString(race) } : {}),
      ...(orgId ? { orgId } : {}),
      ...(orgName ? { orgName } : {}),
      public: pub,
      ...(link.club ?? starter?.club ? { club: link.club ?? starter?.club } : {}),
      ...(starter?.bib !== undefined ? { bib: starter.bib } : {}),
      ...(starter?.cat ? { cat: starter.cat } : {}),
      ...(starter?.group ? { group: starter.group } : {}),
    });
  }

  return {
    athlete,
    canManage,
    bindings,
    races,
    privateRaceCount,
  };
};

/**
 * GET /api/athlete-claims/candidates?q=...
 */
export const createClaimCandidatesHandler = (
  storage: StorageBackend,
  authConfig: AuthConfig = {},
) => {
  return async (c: Context) => {
    setPrivateNoStore(c);
    const user = await readSessionUser(c, authConfig, storage);
    if (!user) {
      return c.json({ error: "Authentication required" }, 401);
    }

    const q = c.req.query("q")?.trim() ?? "";
    const queryUsed = q || user.name || user.email;

    const allActive = await storage.listGlobalAthletes({ includeMerged: false });
    const ranked = rankCandidateAthletes(
      queryUsed,
      allActive,
      CANDIDATE_LIMIT,
    ).filter((item) => item.score > 0);

    const cache = new RequestLookupCache(storage);
    const topUlids = ranked.map((r) => r.ulid);
    const [linksByUlid, googleBindings] = await Promise.all([
      loadLinksForUlids(storage, topUlids),
      storage.listExternalBindings({ provider: "google" }),
    ]);

    const myBindingByUlid = new Map<string, AthleteExternalBinding>();
    for (const b of googleBindings) {
      if (!matchesGoogleIdentity(b, user)) continue;
      const canonical = await cache.resolveCanonical(b.athleteUlid);
      const targetUlid = canonical?.ulid ?? b.athleteUlid;
      const prev = myBindingByUlid.get(targetUlid);
      if (!prev || bindingRank(b.status) > bindingRank(prev.status)) {
        myBindingByUlid.set(targetUlid, b);
      }
    }

    const candidates = [];
    for (const cand of ranked) {
      const links = linksByUlid.get(cand.ulid) ?? [];
      const races: CandidateRaceSummary[] = [];
      let privateRaceCount = 0;

      for (const link of links) {
        const race = await cache.getRace(link.raceId);
        if (!race) continue;
        const canView = await cache.canView(user, race);
        if (!canView) {
          privateRaceCount++;
          continue;
        }
        const starter = await cache.getStarter(race.id, link.localAthleteId);
        const { orgName } = racePrimaryOrg(race);
        races.push({
          raceId: race.id,
          name: race.name,
          ...(raceDateString(race) ? { date: raceDateString(race) } : {}),
          ...(orgName ? { orgName } : {}),
          ...(link.club ?? starter?.club ? { club: link.club ?? starter?.club } : {}),
          ...(starter?.bib !== undefined ? { bib: starter.bib } : {}),
          ...(starter?.cat ? { cat: starter.cat } : {}),
          ...(starter?.group ? { group: starter.group } : {}),
          public: isRacePublic(race),
        });
      }

      const myBinding = myBindingByUlid.get(cand.ulid);
      candidates.push({
        ulid: cand.ulid,
        canonicalName: cand.canonicalName,
        gn: cand.gn,
        fn: cand.fn,
        birthYear: cand.birthYear ?? null,
        gender: cand.gender ?? null,
        club: cand.club ?? null,
        country: cand.country ?? null,
        score: cand.score,
        raceCount: races.length + privateRaceCount,
        privateRaceCount,
        races,
        myBindingStatus: myBinding?.status ?? null,
        myBindingId: myBinding?.id ?? null,
      });
    }

    return c.json({ candidates, queryUsed });
  };
};

/**
 * GET /api/athlete-claims
 */
export const createListMyClaimsHandler = (
  storage: StorageBackend,
  authConfig: AuthConfig = {},
) => {
  return async (c: Context) => {
    setPrivateNoStore(c);
    const user = await readSessionUser(c, authConfig, storage);
    if (!user) {
      return c.json({ error: "Authentication required" }, 401);
    }

    const googleBindings = await storage.listExternalBindings({
      provider: "google",
    });
    const myBindings = googleBindings.filter(
      (b) =>
        matchesGoogleIdentity(b, user) ||
        (b.submittedByUserId !== undefined && b.submittedByUserId === user.sub),
    );

    const cache = new RequestLookupCache(storage);
    const canonicalAthletes = await Promise.all(
      myBindings.map((b) => cache.resolveCanonical(b.athleteUlid)),
    );
    const targetUlids = [
      ...new Set(
        canonicalAthletes
          .filter((a): a is GlobalAthlete => a !== null)
          .map((a) => a.ulid),
      ),
    ];
    const linksByUlid = await loadLinksForUlids(storage, targetUlids);

    const claims = [];
    for (let i = 0; i < myBindings.length; i++) {
      const binding = myBindings[i];
      const athlete = canonicalAthletes[i];
      const links = athlete ? (linksByUlid.get(athlete.ulid) ?? []) : [];
      const races: CandidateRaceSummary[] = [];

      for (const link of links) {
        const race = await cache.getRace(link.raceId);
        if (!race) continue;
        const pub = isRacePublic(race);
        const allowed = pub || (await cache.canView(user, race));
        if (!allowed) continue;

        const starter = await cache.getStarter(race.id, link.localAthleteId);
        const { orgName } = racePrimaryOrg(race);
        races.push({
          raceId: race.id,
          name: race.name,
          ...(raceDateString(race) ? { date: raceDateString(race) } : {}),
          ...(orgName ? { orgName } : {}),
          ...(link.club ?? starter?.club ? { club: link.club ?? starter?.club } : {}),
          ...(starter?.bib !== undefined ? { bib: starter.bib } : {}),
          ...(starter?.cat ? { cat: starter.cat } : {}),
          ...(starter?.group ? { group: starter.group } : {}),
          public: pub,
        });
      }

      claims.push({
        binding,
        athlete,
        races,
      });
    }

    return c.json({ claims });
  };
};

/**
 * POST /api/athlete-claims
 */
export const createSubmitClaimHandler = (
  storage: StorageBackend,
  authConfig: AuthConfig = {},
) => {
  return async (c: Context) => {
    assertSameOriginMutation(c, { requireJson: true });
    setPrivateNoStore(c);

    const user = await readSessionUser(c, authConfig, storage);
    if (!user) {
      return c.json({ error: "Authentication required" }, 401);
    }

    const body = await readJsonBodyBounded<Record<string, unknown>>(c, 8192);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    const rawUlid = typeof body.athleteUlid === "string" ? body.athleteUlid.trim() : "";
    if (!rawUlid) {
      return c.json({ error: "athleteUlid is required" }, 400);
    }

    const athlete = await resolveCanonicalGlobalAthlete(storage, rawUlid);
    if (!athlete) {
      return c.json({ error: "Global athlete not found" }, 404);
    }

    const note = typeof body.note === "string"
      ? body.note.trim().slice(0, MAX_NOTE_LEN)
      : "";

    const existingBindings = await storage.listExternalBindings({
      athleteUlid: athlete.ulid,
      provider: "google",
    });
    const existing = existingBindings.find(
      (b) => b.externalId === user.sub || matchesGoogleIdentity(b, user),
    );
    if (existing) {
      switch (existing.status) {
        case "approved":
          return c.json(
            { ok: true, alreadyApproved: true, binding: existing },
            200,
          );
        case "pending":
          return c.json({ ok: true, binding: existing }, 200);
        case "rejected":
          return c.json(
            {
              error:
                "This claim was previously rejected by an administrator or operator",
            },
            409,
          );
      }
    }

    const now = Temporal.Now.instant().toString();
    const binding: AthleteExternalBinding = {
      id: genId(),
      athleteUlid: athlete.ulid,
      provider: "google",
      externalId: user.sub,
      externalLabel: user.email,
      status: "pending",
      submittedByUserId: user.sub,
      submittedByEmail: user.email,
      submittedByName: user.name,
      ...(note ? { note } : {}),
      createdAt: now,
      updatedAt: now,
    };
    await storage.saveExternalBinding(binding);

    const notification: AppNotification = {
      id: genId(),
      audienceRole: "admin",
      eventType: "claim_submitted",
      actorEmail: user.email,
      ...(user.name ? { actorName: user.name } : {}),
      athleteUlid: athlete.ulid,
      bindingId: binding.id,
      provider: "google",
      externalId: user.sub,
      messageData: {
        athleteName: athlete.canonicalName,
      },
      readBy: [],
      dismissedBy: [],
      createdAt: now,
    };
    await storage.saveNotification(notification);

    return c.json({ ok: true, binding }, 201);
  };
};

/**
 * GET /api/global-athletes?q=...&status=...&orgId=...
 */
export const createListGlobalAthletesHandler = (
  storage: StorageBackend,
  authConfig: AuthConfig = {},
) => {
  return async (c: Context) => {
    const auth = await requireStaffUser(c, storage, authConfig);
    if (!auth.ok) return auth.response;
    const { user } = auth;

    const qRaw = c.req.query("q")?.trim() ?? "";
    const qLower = qRaw.toLowerCase();
    const qFolded = foldDiacritics(qLower);
    const statusParam = (c.req.query("status")?.trim().toLowerCase() || "all");
    const orgIdFilter = c.req.query("orgId")?.trim() ?? "";

    switch (statusParam) {
      case "all":
      case "pending":
      case "approved":
      case "rejected":
      case "unlinked":
        break;
      default:
        return c.json({ error: `Invalid status filter "${statusParam}"` }, 400);
    }

    const [allActive, allBindings, storedOrgs] = await Promise.all([
      storage.listGlobalAthletes({ includeMerged: false }),
      storage.listExternalBindings(),
      user.role === "admin" ? storage.listOrgs() : Promise.resolve([]),
    ]);

    const cache = new RequestLookupCache(storage);
    const bindingsByUlid = new Map<string, AthleteExternalBinding[]>();
    for (const b of allBindings) {
      const list = bindingsByUlid.get(b.athleteUlid) ?? [];
      list.push(b);
      bindingsByUlid.set(b.athleteUlid, list);
    }

    const linksByUlid = await loadLinksForUlids(
      storage,
      allActive.map((a) => a.ulid),
    );

    const athletes = [];
    for (const athlete of allActive) {
      const bindings = bindingsByUlid.get(athlete.ulid) ?? [];
      let matchesStatus = true;
      switch (statusParam) {
        case "pending":
          matchesStatus = bindings.some((b) => b.status === "pending");
          break;
        case "approved":
          matchesStatus = bindings.some((b) => b.status === "approved");
          break;
        case "rejected":
          matchesStatus = bindings.some((b) => b.status === "rejected");
          break;
        case "unlinked":
          matchesStatus = bindings.length === 0;
          break;
        case "all":
        default:
          matchesStatus = true;
          break;
      }
      if (!matchesStatus) continue;

      const links = linksByUlid.get(athlete.ulid) ?? [];
      const summary = await buildGlobalAthleteSummary(
        athlete,
        bindings,
        links,
        user,
        cache,
      );

      if (orgIdFilter) {
        let hasOrg = false;
        for (const r of summary.races) {
          const raceObj = await cache.getRace(r.raceId);
          if (raceObj && raceHasOrgId(raceObj, orgIdFilter)) {
            hasOrg = true;
            break;
          }
        }
        if (!hasOrg) continue;
      }

      if (qLower) {
        const textParts = [
          athlete.canonicalName,
          athlete.normalizedName,
          athlete.ulid,
          athlete.club ?? "",
          athlete.country ?? "",
          ...bindings.flatMap((b) => [
            b.provider,
            b.externalId,
            b.externalLabel ?? "",
            b.submittedByEmail ?? "",
            b.submittedByName ?? "",
          ]),
          ...summary.races.map((r) => r.localAthleteId),
        ];
        const hay = textParts.join("\n").toLowerCase();
        const hayFolded = foldDiacritics(hay);
        if (!hay.includes(qLower) && !hayFolded.includes(qFolded)) {
          continue;
        }
      }

      athletes.push(summary);
    }

    const orgs: AuthOrgSummary[] = user.role === "admin"
      ? storedOrgs
        .map((o): AuthOrgSummary => ({
          id: o.id,
          name: o.name,
          ...(o.country ? { country: o.country } : {}),
        }))
        .sort((a, b) => a.name.localeCompare(b.name))
      : user.orgs.map((o) => ({
        id: o.id,
        name: o.name,
        ...(o.country ? { country: o.country } : {}),
      }));

    return c.json({ athletes, orgs });
  };
};

/**
 * POST /api/global-athletes/backfill
 */
export const createBackfillGlobalAthletesHandler = (
  storage: StorageBackend,
  authConfig: AuthConfig = {},
) => {
  return async (c: Context) => {
    assertSameOriginMutation(c, { requireJson: false });
    const auth = await requireAdminUser(c, storage, authConfig);
    if (!auth.ok) return auth.response;

    const stats = await backfillAllRacesToRegistry(storage);
    return c.json({ ok: true, ...stats });
  };
};

/**
 * GET /api/global-athletes/:ulid
 */
export const createGetGlobalAthleteHandler = (
  storage: StorageBackend,
  authConfig: AuthConfig = {},
) => {
  return async (c: Context) => {
    const auth = await requireStaffUser(c, storage, authConfig);
    if (!auth.ok) return auth.response;
    const { user } = auth;

    const rawUlid = c.req.param("ulid")?.trim() ?? "";
    if (!rawUlid) {
      return c.json({ error: "Invalid athlete ULID" }, 400);
    }

    const athlete = await resolveCanonicalGlobalAthlete(storage, rawUlid);
    if (!athlete) {
      return c.json({ error: "Global athlete not found" }, 404);
    }

    const [bindings, links] = await Promise.all([
      storage.listExternalBindings({ athleteUlid: athlete.ulid }),
      storage.listAthleteRaceLinksByUlid(athlete.ulid),
    ]);
    const cache = new RequestLookupCache(storage);
    const summary = await buildGlobalAthleteSummary(
      athlete,
      bindings,
      links,
      user,
      cache,
    );

    return c.json(summary);
  };
};

/**
 * PATCH /api/global-athletes/:ulid
 */
export const createPatchGlobalAthleteHandler = (
  storage: StorageBackend,
  authConfig: AuthConfig = {},
) => {
  return async (c: Context) => {
    assertSameOriginMutation(c, { requireJson: true });
    const auth = await requireStaffUser(c, storage, authConfig);
    if (!auth.ok) return auth.response;
    const { user } = auth;

    const rawUlid = c.req.param("ulid")?.trim() ?? "";
    if (!rawUlid) {
      return c.json({ error: "Invalid athlete ULID" }, 400);
    }

    const athlete = await resolveCanonicalGlobalAthlete(storage, rawUlid);
    if (!athlete) {
      return c.json({ error: "Global athlete not found" }, 404);
    }

    if (!(await canOperateAthlete(user, athlete.ulid, storage))) {
      return c.json(
        { error: "You do not have operator access to this athlete" },
        403,
      );
    }

    const body = await readJsonBodyBounded<Record<string, unknown>>(c, 8192);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    const updated: GlobalAthlete = { ...athlete };

    const hasGn = "gn" in body;
    const hasFn = "fn" in body;
    const hasCanonical = "canonicalName" in body;

    if (hasGn) {
      if (typeof body.gn !== "string") {
        return c.json({ error: "gn must be a string" }, 400);
      }
      updated.gn = body.gn.trim().slice(0, MAX_NAME_LEN);
    }
    if (hasFn) {
      if (typeof body.fn !== "string") {
        return c.json({ error: "fn must be a string" }, 400);
      }
      updated.fn = body.fn.trim().slice(0, MAX_NAME_LEN);
    }
    if (hasCanonical) {
      if (typeof body.canonicalName !== "string") {
        return c.json({ error: "canonicalName must be a string" }, 400);
      }
      const trimmedName = body.canonicalName.trim().slice(0, MAX_NAME_LEN);
      if (!trimmedName) {
        return c.json({ error: "canonicalName cannot be empty" }, 400);
      }
      updated.canonicalName = trimmedName;
      if (!hasGn && !hasFn) {
        const parts = trimmedName.split(/\s+/).filter(Boolean);
        if (parts.length <= 1) {
          updated.gn = parts[0] ?? "";
          updated.fn = "";
        } else {
          updated.fn = parts[parts.length - 1];
          updated.gn = parts.slice(0, -1).join(" ");
        }
      }
    } else if (hasGn || hasFn) {
      const joined = [updated.gn, updated.fn].filter(Boolean).join(" ").trim();
      if (!joined) {
        return c.json({ error: "Athlete name cannot be empty" }, 400);
      }
      updated.canonicalName = joined;
    }

    updated.normalizedName = normalizeAthleteName(updated.canonicalName);

    if ("birthYear" in body) {
      if (body.birthYear === null || body.birthYear === "") {
        delete updated.birthYear;
      } else {
        const parsed = Number(body.birthYear);
        if (!Number.isInteger(parsed) || parsed < 1850 || parsed > 2100) {
          return c.json({ error: "Invalid birthYear (expected 1850..2100)" }, 400);
        }
        updated.birthYear = parsed;
      }
    }

    if ("gender" in body) {
      if (body.gender === null || body.gender === "") {
        delete updated.gender;
      } else if (typeof body.gender === "string") {
        const norm = normalizeGender(body.gender);
        if (!norm) {
          return c.json({ error: 'Invalid gender (expected "f" or "m")' }, 400);
        }
        updated.gender = norm;
      } else {
        return c.json({ error: "Invalid gender" }, 400);
      }
    }

    if ("club" in body) {
      if (body.club === null || body.club === "") {
        delete updated.club;
      } else if (typeof body.club === "string") {
        const trimmed = body.club.trim().slice(0, MAX_NAME_LEN);
        if (trimmed) updated.club = trimmed;
        else delete updated.club;
      } else {
        return c.json({ error: "club must be a string or null" }, 400);
      }
    }

    if ("country" in body) {
      if (body.country === null || body.country === "") {
        delete updated.country;
      } else if (typeof body.country === "string") {
        const trimmed = body.country.trim().toUpperCase().slice(0, 16);
        if (trimmed) updated.country = trimmed;
        else delete updated.country;
      } else {
        return c.json({ error: "country must be a string or null" }, 400);
      }
    }

    updated.updatedAt = Temporal.Now.instant().toString();
    await storage.saveGlobalAthlete(updated);

    return c.json({ ok: true, athlete: updated });
  };
};

/**
 * POST /api/global-athletes/:ulid/merge
 */
export const createMergeGlobalAthletesHandler = (
  storage: StorageBackend,
  authConfig: AuthConfig = {},
) => {
  return async (c: Context) => {
    assertSameOriginMutation(c, { requireJson: true });
    const auth = await requireStaffUser(c, storage, authConfig);
    if (!auth.ok) return auth.response;
    const { user } = auth;

    const rawSourceUlid = c.req.param("ulid")?.trim() ?? "";
    const body = await readJsonBodyBounded<Record<string, unknown>>(c, 4096);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    const rawTargetUlid = typeof body.targetUlid === "string" ? body.targetUlid.trim() : "";
    if (!rawSourceUlid || !rawTargetUlid) {
      return c.json({ error: "source and targetUlid are required" }, 400);
    }

    const [source, target] = await Promise.all([
      resolveCanonicalGlobalAthlete(storage, rawSourceUlid),
      resolveCanonicalGlobalAthlete(storage, rawTargetUlid),
    ]);
    if (!source) {
      return c.json({ error: "Source global athlete not found" }, 404);
    }
    if (!target) {
      return c.json({ error: "Target global athlete not found" }, 404);
    }
    if (source.ulid === target.ulid) {
      return c.json({ error: "Source and target athletes must differ" }, 400);
    }

    if (user.role !== "admin") {
      const [sourceLinks, targetLinks] = await Promise.all([
        storage.listAthleteRaceLinksByUlid(source.ulid),
        storage.listAthleteRaceLinksByUlid(target.ulid),
      ]);
      if (sourceLinks.length === 0 || targetLinks.length === 0) {
        return c.json(
          {
            error:
              "Operators may only merge athletes that both appear in races managed by the operator",
          },
          403,
        );
      }
      const cache = new RequestLookupCache(storage);
      for (const link of [...sourceLinks, ...targetLinks]) {
        const race = await cache.getRace(link.raceId);
        if (!race || !(await cache.canOperate(user, race))) {
          return c.json(
            {
              error:
                "You must manage all linked races for both athletes to merge them",
            },
            403,
          );
        }
      }
    }

    // Prevent creating conflicting approved Google identities on the target ULID
    const [sourceGoogle, targetGoogle] = await Promise.all([
      storage.listExternalBindings({
        athleteUlid: source.ulid,
        provider: "google",
        status: "approved",
      }),
      storage.listExternalBindings({
        athleteUlid: target.ulid,
        provider: "google",
        status: "approved",
      }),
    ]);
    if (
      sourceGoogle.length > 0 &&
      targetGoogle.length > 0 &&
      sourceGoogle.some((sg) =>
        targetGoogle.some((tg) => !sameExternalId("google", tg.externalId, sg.externalId))
      )
    ) {
      return c.json(
        {
          error:
            "Both athletes already have different approved Google bindings; resolve the bindings before merging",
        },
        409,
      );
    }

    const result = await mergeGlobalAthletes(storage, source.ulid, target.ulid);
    return c.json({ ok: true, ...result });
  };
};

/**
 * POST /api/global-athletes/:ulid/split
 */
export const createSplitAthleteLinkHandler = (
  storage: StorageBackend,
  authConfig: AuthConfig = {},
) => {
  return async (c: Context) => {
    assertSameOriginMutation(c, { requireJson: true });
    const auth = await requireStaffUser(c, storage, authConfig);
    if (!auth.ok) return auth.response;
    const { user } = auth;

    const rawUlid = c.req.param("ulid")?.trim() ?? "";
    const body = await readJsonBodyBounded<Record<string, unknown>>(c, 4096);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    const raceId = typeof body.raceId === "string" ? body.raceId.trim() : "";
    const localAthleteId =
      typeof body.localAthleteId === "string" ? body.localAthleteId.trim() : "";
    const rawTargetUlid =
      typeof body.targetUlid === "string" && body.targetUlid.trim()
        ? body.targetUlid.trim()
        : undefined;

    if (!rawUlid || !raceId || !localAthleteId) {
      return c.json(
        { error: "ulid, raceId, and localAthleteId are required" },
        400,
      );
    }

    const source = await resolveCanonicalGlobalAthlete(storage, rawUlid);
    if (!source) {
      return c.json({ error: "Global athlete not found" }, 404);
    }

    if (!(await canOperateAthlete(user, source.ulid, storage))) {
      return c.json(
        { error: "You do not have operator access to this athlete" },
        403,
      );
    }

    let resolvedTargetUlid: string | undefined;
    if (rawTargetUlid) {
      const target = await resolveCanonicalGlobalAthlete(storage, rawTargetUlid);
      if (!target) {
        return c.json({ error: "Target global athlete not found" }, 404);
      }
      if (target.ulid === source.ulid) {
        return c.json(
          { error: "Target global athlete must differ from source athlete" },
          400,
        );
      }
      if (!(await canOperateAthlete(user, target.ulid, storage))) {
        return c.json(
          { error: "You do not have operator access to the target athlete" },
          403,
        );
      }
      resolvedTargetUlid = target.ulid;
    }

    const link = await storage.getAthleteRaceLink(raceId, localAthleteId);
    if (!link) {
      return c.json({ error: "Athlete race link not found" }, 404);
    }
    const linkOwner = await resolveCanonicalGlobalAthlete(
      storage,
      link.athleteUlid,
    );
    if (!linkOwner || linkOwner.ulid !== source.ulid) {
      return c.json(
        { error: "Athlete race link does not belong to this athlete" },
        400,
      );
    }

    const result = await splitAthleteRaceLink(storage, {
      ulid: source.ulid,
      raceId,
      localAthleteId,
      ...(resolvedTargetUlid ? { targetUlid: resolvedTargetUlid } : {}),
    });

    return c.json({ ok: true, ...result });
  };
};

/**
 * POST /api/global-athletes/:ulid/bindings
 */
export const createAddAthleteBindingHandler = (
  storage: StorageBackend,
  authConfig: AuthConfig = {},
) => {
  return async (c: Context) => {
    assertSameOriginMutation(c, { requireJson: true });
    const auth = await requireStaffUser(c, storage, authConfig);
    if (!auth.ok) return auth.response;
    const { user } = auth;

    const rawUlid = c.req.param("ulid")?.trim() ?? "";
    const athlete = await resolveCanonicalGlobalAthlete(storage, rawUlid);
    if (!athlete) {
      return c.json({ error: "Global athlete not found" }, 404);
    }

    if (!(await canOperateAthlete(user, athlete.ulid, storage))) {
      return c.json(
        { error: "You do not have operator access to this athlete" },
        403,
      );
    }

    const body = await readJsonBodyBounded<Record<string, unknown>>(c, 8192);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    const provider = typeof body.provider === "string"
      ? body.provider.trim().toLowerCase()
      : "";
    if (!PROVIDER_RE.test(provider)) {
      return c.json(
        { error: "Invalid provider (expected 1-32 chars [a-z0-9_-])" },
        400,
      );
    }

    const rawExternalId = typeof body.externalId === "string"
      ? body.externalId.trim()
      : "";
    const externalId = normalizeExternalIdForProvider(provider, rawExternalId);
    if (!externalId || externalId.length > MAX_EXTERNAL_ID_LEN) {
      return c.json(
        { error: `externalId is required (1-${MAX_EXTERNAL_ID_LEN} chars)` },
        400,
      );
    }

    let status: ExternalBindingStatus = "approved";
    if (body.status !== undefined) {
      switch (body.status) {
        case "pending":
        case "approved":
        case "rejected":
          status = body.status;
          break;
        default:
          return c.json({ error: "Invalid binding status" }, 400);
      }
    }

    const externalLabel = typeof body.externalLabel === "string"
      ? body.externalLabel.trim().slice(0, MAX_LABEL_LEN)
      : "";
    const note = typeof body.note === "string"
      ? body.note.trim().slice(0, MAX_NOTE_LEN)
      : "";

    const existingForAthlete = await storage.listExternalBindings({
      athleteUlid: athlete.ulid,
      provider,
    });
    if (existingForAthlete.some((b) => sameExternalId(provider, b.externalId, externalId))) {
      return c.json(
        { error: "This binding already exists for this athlete" },
        409,
      );
    }

    const cache = new RequestLookupCache(storage);
    if (status === "approved") {
      const conflict = await checkApprovedBindingUniqueness(storage, cache, {
        athleteUlid: athlete.ulid,
        provider,
        externalId,
      });
      if (conflict) {
        return c.json({ error: conflict }, 409);
      }
    }

    const now = Temporal.Now.instant().toString();
    const binding: AthleteExternalBinding = {
      id: genId(),
      athleteUlid: athlete.ulid,
      provider,
      externalId,
      ...(externalLabel ? { externalLabel } : {}),
      status,
      submittedByUserId: user.sub,
      submittedByEmail: user.email,
      submittedByName: user.name,
      ...(note ? { note } : {}),
      ...(status !== "pending"
        ? { reviewedByEmail: user.email, reviewedAt: now }
        : {}),
      createdAt: now,
      updatedAt: now,
    };
    await storage.saveExternalBinding(binding);

    if (user.role !== "admin" && status === "approved") {
      const orgNames = await collectOperatorOrgNames(
        user,
        athlete.ulid,
        storage,
        cache,
      );
      await storage.saveNotification({
        id: genId(),
        audienceRole: "admin",
        eventType: "operator_approved_binding",
        actorEmail: user.email,
        ...(user.name ? { actorName: user.name } : {}),
        athleteUlid: athlete.ulid,
        bindingId: binding.id,
        provider,
        externalId,
        messageData: {
          athleteName: athlete.canonicalName,
          orgNames,
        },
        readBy: [],
        dismissedBy: [],
        createdAt: now,
      });
    }

    return c.json({ ok: true, binding }, 201);
  };
};

const handleBindingReviewOrPatch = async (
  c: Context,
  storage: StorageBackend,
  authConfig: AuthConfig,
  mode: "approve" | "reject" | "patch",
): Promise<Response> => {
  assertSameOriginMutation(c, { requireJson: mode === "patch" });
  const auth = await requireStaffUser(c, storage, authConfig);
  if (!auth.ok) return auth.response;
  const { user } = auth;

  const bindingId = c.req.param("id")?.trim() ?? "";
  if (!bindingId) {
    return c.json({ error: "Invalid binding ID" }, 400);
  }

  const binding = await storage.getExternalBinding(bindingId);
  if (!binding) {
    return c.json({ error: "Binding not found" }, 404);
  }

  const cache = new RequestLookupCache(storage);
  const athlete = await cache.resolveCanonical(binding.athleteUlid);
  const targetUlid = athlete?.ulid ?? binding.athleteUlid;

  if (!(await canOperateAthlete(user, targetUlid, storage))) {
    return c.json(
      { error: "You do not have operator access to this athlete" },
      403,
    );
  }

  let nextProvider = binding.provider;
  let nextExternalId = binding.externalId;
  let nextExternalLabel = binding.externalLabel;
  let nextStatus: ExternalBindingStatus = binding.status;
  let nextNote = binding.note;

  switch (mode) {
    case "approve":
      nextStatus = "approved";
      break;
    case "reject":
      nextStatus = "rejected";
      break;
    case "patch": {
      const body = await readJsonBodyBounded<Record<string, unknown>>(c, 8192);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return c.json({ error: "Invalid JSON body" }, 400);
      }
      if ("provider" in body) {
        if (typeof body.provider !== "string") {
          return c.json({ error: "provider must be a string" }, 400);
        }
        const p = body.provider.trim().toLowerCase();
        if (!PROVIDER_RE.test(p)) {
          return c.json(
            { error: "Invalid provider (expected 1-32 chars [a-z0-9_-])" },
            400,
          );
        }
        nextProvider = p;
      }
      if ("externalId" in body) {
        if (typeof body.externalId !== "string") {
          return c.json({ error: "externalId must be a string" }, 400);
        }
        const eid = normalizeExternalIdForProvider(nextProvider, body.externalId);
        if (!eid || eid.length > MAX_EXTERNAL_ID_LEN) {
          return c.json(
            { error: `externalId is required (1-${MAX_EXTERNAL_ID_LEN} chars)` },
            400,
          );
        }
        nextExternalId = eid;
      }
      if ("externalLabel" in body) {
        if (body.externalLabel === null || body.externalLabel === "") {
          nextExternalLabel = undefined;
        } else if (typeof body.externalLabel === "string") {
          const trimmed = body.externalLabel.trim().slice(0, MAX_LABEL_LEN);
          nextExternalLabel = trimmed || undefined;
        } else {
          return c.json({ error: "externalLabel must be a string or null" }, 400);
        }
      }
      if ("note" in body) {
        if (body.note === null || body.note === "") {
          nextNote = undefined;
        } else if (typeof body.note === "string") {
          const trimmed = body.note.trim().slice(0, MAX_NOTE_LEN);
          nextNote = trimmed || undefined;
        } else {
          return c.json({ error: "note must be a string or null" }, 400);
        }
      }
      if ("status" in body) {
        switch (body.status) {
          case "pending":
          case "approved":
          case "rejected":
            nextStatus = body.status;
            break;
          default:
            return c.json({ error: "Invalid binding status" }, 400);
        }
      }
      break;
    }
  }

  nextExternalId = normalizeExternalIdForProvider(nextProvider, nextExternalId);

  if (
    nextProvider !== binding.provider ||
    !sameExternalId(nextProvider, nextExternalId, binding.externalId)
  ) {
    const dupes = await storage.listExternalBindings({
      athleteUlid: binding.athleteUlid,
      provider: nextProvider,
    });
    if (
      dupes.some(
        (d) =>
          d.id !== binding.id &&
          sameExternalId(nextProvider, d.externalId, nextExternalId),
      )
    ) {
      return c.json(
        { error: "Another binding with this provider and external ID already exists for this athlete" },
        409,
      );
    }
  }

  if (nextStatus === "approved") {
    const conflict = await checkApprovedBindingUniqueness(storage, cache, {
      bindingId: binding.id,
      athleteUlid: targetUlid,
      provider: nextProvider,
      externalId: nextExternalId,
    });
    if (conflict) {
      return c.json({ error: conflict }, 409);
    }
  }

  const now = Temporal.Now.instant().toString();
  const statusChanged = nextStatus !== binding.status;
  const updated: AthleteExternalBinding = {
    id: binding.id,
    athleteUlid: binding.athleteUlid,
    provider: nextProvider,
    externalId: nextExternalId,
    ...(nextExternalLabel ? { externalLabel: nextExternalLabel } : {}),
    status: nextStatus,
    ...(binding.submittedByUserId
      ? { submittedByUserId: binding.submittedByUserId }
      : {}),
    ...(binding.submittedByEmail
      ? { submittedByEmail: binding.submittedByEmail }
      : {}),
    ...(binding.submittedByName
      ? { submittedByName: binding.submittedByName }
      : {}),
    ...(nextNote ? { note: nextNote } : {}),
    ...(nextStatus !== "pending"
      ? { reviewedByEmail: user.email, reviewedAt: now }
      : statusChanged
      ? {}
      : binding.reviewedByEmail
      ? { reviewedByEmail: binding.reviewedByEmail, reviewedAt: binding.reviewedAt }
      : {}),
    createdAt: binding.createdAt,
    updatedAt: now,
  };
  await storage.saveExternalBinding(updated);

  const newlyApproved =
    nextStatus === "approved" &&
    (binding.status !== "approved" ||
      nextProvider !== binding.provider ||
      nextExternalId !== binding.externalId);
  if (user.role !== "admin" && newlyApproved) {
    const orgNames = await collectOperatorOrgNames(
      user,
      targetUlid,
      storage,
      cache,
    );
    await storage.saveNotification({
      id: genId(),
      audienceRole: "admin",
      eventType: "operator_approved_binding",
      actorEmail: user.email,
      ...(user.name ? { actorName: user.name } : {}),
      athleteUlid: targetUlid,
      bindingId: updated.id,
      provider: nextProvider,
      externalId: nextExternalId,
      messageData: {
        athleteName: athlete?.canonicalName ?? targetUlid,
        orgNames,
      },
      readBy: [],
      dismissedBy: [],
      createdAt: now,
    });
  }

  return c.json({ ok: true, binding: updated });
};

export const createApproveBindingHandler = (
  storage: StorageBackend,
  authConfig: AuthConfig = {},
) => (c: Context) => handleBindingReviewOrPatch(c, storage, authConfig, "approve");

export const createRejectBindingHandler = (
  storage: StorageBackend,
  authConfig: AuthConfig = {},
) => (c: Context) => handleBindingReviewOrPatch(c, storage, authConfig, "reject");

export const createPatchBindingHandler = (
  storage: StorageBackend,
  authConfig: AuthConfig = {},
) => (c: Context) => handleBindingReviewOrPatch(c, storage, authConfig, "patch");

/**
 * DELETE /api/athlete-bindings/:id
 */
export const createDeleteBindingHandler = (
  storage: StorageBackend,
  authConfig: AuthConfig = {},
) => {
  return async (c: Context) => {
    assertSameOriginMutation(c, { requireJson: false });
    const auth = await requireStaffUser(c, storage, authConfig);
    if (!auth.ok) return auth.response;
    const { user } = auth;

    const bindingId = c.req.param("id")?.trim() ?? "";
    if (!bindingId) {
      return c.json({ error: "Invalid binding ID" }, 400);
    }

    const binding = await storage.getExternalBinding(bindingId);
    if (!binding) {
      return c.json({ error: "Binding not found" }, 404);
    }

    const canonical = await resolveCanonicalGlobalAthlete(
      storage,
      binding.athleteUlid,
    );
    const targetUlid = canonical?.ulid ?? binding.athleteUlid;
    if (!(await canOperateAthlete(user, targetUlid, storage))) {
      return c.json(
        { error: "You do not have operator access to this athlete" },
        403,
      );
    }

    await storage.deleteExternalBinding(binding.id);
    return c.json({ ok: true, deletedId: binding.id });
  };
};

const hasEmail = (list: string[], emailLower: string): boolean =>
  list.some((e) => e.trim().toLowerCase() === emailLower);

/**
 * GET /api/notifications
 */
export const createListNotificationsHandler = (
  storage: StorageBackend,
  authConfig: AuthConfig = {},
) => {
  return async (c: Context) => {
    const auth = await requireAdminUser(c, storage, authConfig);
    if (!auth.ok) return auth.response;
    const { user } = auth;

    const includeDismissed =
      c.req.query("includeDismissed") === "1" ||
      c.req.query("includeDismissed") === "true";
    const userEmail = user.email.trim().toLowerCase();

    const raw = await storage.listNotifications({
      audienceRole: "admin",
      limit: 200,
    });

    const mapped = raw.map((n) => ({
      id: n.id,
      audienceRole: n.audienceRole,
      eventType: n.eventType,
      actorEmail: n.actorEmail,
      actorName: n.actorName ?? null,
      athleteUlid: n.athleteUlid,
      bindingId: n.bindingId ?? null,
      provider: n.provider ?? null,
      externalId: n.externalId ?? null,
      messageData: n.messageData,
      read: hasEmail(n.readBy, userEmail),
      dismissed: hasEmail(n.dismissedBy, userEmail),
      createdAt: n.createdAt,
    }));

    const unreadCount = mapped.filter((n) => !n.dismissed && !n.read).length;
    const notifications = includeDismissed
      ? mapped
      : mapped.filter((n) => !n.dismissed);

    return c.json({ notifications, unreadCount });
  };
};

/**
 * POST /api/notifications/:id/read
 */
export const createMarkNotificationReadHandler = (
  storage: StorageBackend,
  authConfig: AuthConfig = {},
) => {
  return async (c: Context) => {
    assertSameOriginMutation(c, { requireJson: false });
    const auth = await requireAdminUser(c, storage, authConfig);
    if (!auth.ok) return auth.response;
    const { user } = auth;

    const id = c.req.param("id")?.trim() ?? "";
    if (!id) {
      return c.json({ error: "Invalid notification ID" }, 400);
    }

    const notification = await storage.getNotification(id);
    if (!notification) {
      return c.json({ error: "Notification not found" }, 404);
    }

    const userEmail = user.email.trim().toLowerCase();
    if (!hasEmail(notification.readBy, userEmail)) {
      await storage.saveNotification({
        ...notification,
        readBy: [...notification.readBy, userEmail],
      });
    }

    return c.json({ ok: true });
  };
};

/**
 * POST /api/notifications/:id/dismiss
 */
export const createDismissNotificationHandler = (
  storage: StorageBackend,
  authConfig: AuthConfig = {},
) => {
  return async (c: Context) => {
    assertSameOriginMutation(c, { requireJson: false });
    const auth = await requireAdminUser(c, storage, authConfig);
    if (!auth.ok) return auth.response;
    const { user } = auth;

    const id = c.req.param("id")?.trim() ?? "";
    if (!id) {
      return c.json({ error: "Invalid notification ID" }, 400);
    }

    const notification = await storage.getNotification(id);
    if (!notification) {
      return c.json({ error: "Notification not found" }, 404);
    }

    const userEmail = user.email.trim().toLowerCase();
    const readBy = hasEmail(notification.readBy, userEmail)
      ? notification.readBy
      : [...notification.readBy, userEmail];
    const dismissedBy = hasEmail(notification.dismissedBy, userEmail)
      ? notification.dismissedBy
      : [...notification.dismissedBy, userEmail];

    await storage.saveNotification({
      ...notification,
      readBy,
      dismissedBy,
    });

    return c.json({ ok: true });
  };
};

/**
 * POST /api/notifications/read-all
 */
export const createMarkAllNotificationsReadHandler = (
  storage: StorageBackend,
  authConfig: AuthConfig = {},
) => {
  return async (c: Context) => {
    assertSameOriginMutation(c, { requireJson: false });
    const auth = await requireAdminUser(c, storage, authConfig);
    if (!auth.ok) return auth.response;
    const { user } = auth;

    const userEmail = user.email.trim().toLowerCase();
    const notifications = await storage.listNotifications({
      audienceRole: "admin",
      limit: 200,
    });

    for (const n of notifications) {
      if (hasEmail(n.dismissedBy, userEmail)) continue;
      if (hasEmail(n.readBy, userEmail)) continue;
      await storage.saveNotification({
        ...n,
        readBy: [...n.readBy, userEmail],
      });
    }

    return c.json({ ok: true });
  };
};
