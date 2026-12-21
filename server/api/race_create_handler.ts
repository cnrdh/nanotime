import type { Context } from "hono";
import { genId } from "../helpers/id.ts";
import {
  publishRaceSnapshots,
  type R2BucketLike,
} from "../storage/r2_snapshots.ts";
import type { StorageBackend } from "../storage/types.ts";
import type { Org, Race } from "../types.ts";
import {
  assertSameOriginMutation,
  type AuthConfig,
  type AuthUser,
  canOperateOrg,
  canOperateRace,
  isRacePublic,
  publicOrg,
  readJsonBodyBounded,
  readSessionUser,
} from "./auth.ts";
import {
  parseCompetitionUpdate,
  parseDisciplineUpdate,
  parseRunsUpdate,
  parseSportUpdate,
  parseStartTypeUpdate,
  ValidationError,
} from "./race_setup_handler.ts";

export interface PublicOrgListItem {
  id: string;
  name: string;
  country: string;
  adm1: string;
  adm2: string;
  venues: Org["venues"];
  /** True when the record exists in the `orgs` table (vs inferred from an imported race). */
  stored?: boolean;
  /** Included only for admins or operators of this organization. */
  operators?: string[];
}

const DEFAULT_TIME_ZONE = "Europe/Oslo";
const MAX_NAME_LEN = 160;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const collectCatalogOrgs = async (
  storage: StorageBackend,
  viewer?: AuthUser | null,
): Promise<PublicOrgListItem[]> => {
  const [storedOrgs, races] = await Promise.all([
    storage.listOrgs(),
    storage.listRaces({ limit: 500, reverse: true }),
  ]);

  const byId = new Map<string, PublicOrgListItem>();
  const seenNames = new Set<string>();

  for (const org of storedOrgs) {
    if (!org?.id || !org.name?.trim()) continue;
    const clean = publicOrg(org);
    const includeOps = Boolean(viewer && canOperateOrg(viewer, org));
    const operators = includeOps
      ? [...(org.operators ?? [])]
        .map((e) => e.trim().toLowerCase())
        .filter(Boolean)
        .sort()
      : undefined;
    byId.set(org.id, {
      ...clean,
      stored: true,
      ...(operators !== undefined ? { operators } : {}),
    });
    seenNames.add(org.name.trim().toLowerCase());
  }

  // Supplement catalog with organizers embedded on imported races so admins
  // can pick existing organizers even before they have standalone org records.
  const isAdmin = viewer?.role === "admin";
  for (const race of races) {
    if (!isRacePublic(race)) {
      if (!viewer || !(await canOperateRace(viewer, race, storage))) continue;
    }
    const rawOrgs = Array.isArray(race.orgs) ? race.orgs : [];
    for (const raw of rawOrgs) {
      const candidate = raw as Partial<Org> | undefined;
      const name = candidate?.name?.trim();
      if (!name) continue;
      const id = candidate?.id?.trim();
      if (id) {
        if (byId.has(id)) continue;
        byId.set(id, {
          id,
          name,
          country: candidate?.country?.trim() || "NO",
          adm1: candidate?.adm1?.trim() || "",
          adm2: candidate?.adm2?.trim() || "",
          venues: Array.isArray(candidate?.venues) ? candidate.venues : [],
          stored: false,
          ...(isAdmin ? { operators: [] } : {}),
        });
        seenNames.add(name.toLowerCase());
      } else if (!seenNames.has(name.toLowerCase())) {
        seenNames.add(name.toLowerCase());
        // Name-only orgs from legacy imports carry a synthetic prefix so the
        // client submits them as orgName (admin-only creation/promotion).
        byId.set(`name:${name.toLowerCase()}`, {
          id: "",
          name,
          country: candidate?.country?.trim() || "NO",
          adm1: candidate?.adm1?.trim() || "",
          adm2: candidate?.adm2?.trim() || "",
          venues: Array.isArray(candidate?.venues) ? candidate.venues : [],
          stored: false,
          ...(isAdmin ? { operators: [] } : {}),
        });
      }
    }
  }

  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
};

export const createOrgListHandler = (
  storage: StorageBackend,
  authConfig: AuthConfig = {},
) => {
  return async (c: Context) => {
    const viewer = await readSessionUser(c, authConfig, storage);
    const orgs = await collectCatalogOrgs(storage, viewer);
    return c.json({ orgs });
  };
};

interface CreateRaceBody {
  name?: unknown;
  sport?: unknown;
  discipline?: unknown;
  date?: unknown;
  orgId?: unknown;
  orgName?: unknown;
  country?: unknown;
  timeZone?: unknown;
  competition?: unknown;
  startType?: unknown;
  runs?: unknown;
}

const findRaceEmbeddedOrgById = async (
  storage: StorageBackend,
  orgId: string,
): Promise<Org | null> => {
  const races = await storage.listRaces({ limit: 500, reverse: true });
  for (const race of races) {
    for (const raw of race.orgs ?? []) {
      const candidate = raw as Partial<Org> | undefined;
      if (candidate?.id === orgId && candidate.name?.trim()) {
        return {
          id: orgId,
          name: candidate.name.trim(),
          country: candidate.country?.trim() || "NO",
          adm1: candidate.adm1?.trim() || "",
          adm2: candidate.adm2?.trim() || "",
          venues: Array.isArray(candidate.venues) ? candidate.venues : [],
        };
      }
    }
  }
  return null;
};

export const createRaceCreateHandler = (
  storage: StorageBackend,
  authConfig: AuthConfig = {},
  _r2?: R2BucketLike,
  r2Private?: R2BucketLike,
) => {
  return async (c: Context) => {
    assertSameOriginMutation(c, { requireJson: true });

    const user = await readSessionUser(c, authConfig, storage);
    if (!user) {
      return c.json({ error: "Authentication required" }, 401);
    }

    const body = await readJsonBodyBounded<CreateRaceBody>(c, 8192);
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    const dateRaw = typeof body?.date === "string" ? body.date.trim() : "";
    const orgId = typeof body?.orgId === "string" ? body.orgId.trim() : "";
    const orgName = typeof body?.orgName === "string"
      ? body.orgName.trim()
      : "";
    const country = typeof body?.country === "string"
      ? body.country.trim().toUpperCase().slice(0, 2)
      : "";
    const timeZone = typeof body?.timeZone === "string" && body.timeZone.trim()
      ? body.timeZone.trim()
      : DEFAULT_TIME_ZONE;

    if (!name || name.length > MAX_NAME_LEN) {
      return c.json(
        { error: `Race name is required (1–${MAX_NAME_LEN} characters)` },
        400,
      );
    }

    if (!DATE_RE.test(dateRaw)) {
      return c.json({ error: "Race date must be in YYYY-MM-DD format" }, 400);
    }

    let plainDate: Temporal.PlainDate;
    let from: Temporal.ZonedDateTime;
    let until: Temporal.ZonedDateTime;
    try {
      plainDate = Temporal.PlainDate.from(dateRaw);
      from = plainDate.toZonedDateTime({ timeZone, plainTime: "09:00:00" });
      until = plainDate.toZonedDateTime({ timeZone, plainTime: "21:00:00" });
    } catch {
      return c.json({ error: "Invalid race date or time zone" }, 400);
    }

    let sport: string | undefined;
    let discipline: string | undefined;
    let competition: Race["competition"];
    let startType: Race["startType"];
    let runs: Race["runs"];
    try {
      if (body && "sport" in body && body.sport !== undefined) {
        sport = parseSportUpdate(body.sport);
      }
      if (body && "discipline" in body && body.discipline !== undefined) {
        discipline = parseDisciplineUpdate(body.discipline);
      }
      if (body && "competition" in body && body.competition !== undefined) {
        competition = parseCompetitionUpdate(body.competition);
      }
      if (body && "startType" in body && body.startType !== undefined) {
        startType = parseStartTypeUpdate(body.startType);
      }
      if (body && "runs" in body && body.runs !== undefined) {
        runs = parseRunsUpdate(body.runs, { from, until, timeZone });
      }
      if (competition === "sprint" && (startType === "mass" || runs?.length)) {
        throw new ValidationError("Sprint uses an individual prologue and separate heats");
      }
      if (competition === "ideal" && (!runs || runs.length < 2)) {
        throw new ValidationError(
          "Ideal-time races require at least 2 configured runs",
        );
      }
    } catch (err) {
      if (err instanceof ValidationError) {
        return c.json({ error: err.message }, 400);
      }
      throw err;
    }

    let targetOrg: Org | null = null;

    if (orgId) {
      targetOrg = await storage.getOrg(orgId);
      if (!targetOrg && user.role === "admin") {
        // Admins may select an org discovered from previously imported races
        // and materialize it as a first-class Org record.
        const embedded = await findRaceEmbeddedOrgById(storage, orgId);
        if (embedded) {
          await storage.saveOrg(embedded);
          targetOrg = embedded;
        }
      }
      if (!targetOrg) {
        return c.json({ error: "Organization not found" }, 404);
      }
      if (!canOperateOrg(user, targetOrg)) {
        return c.json(
          { error: "You do not have operator access to this organization" },
          403,
        );
      }
    } else if (orgName) {
      if (user.role !== "admin") {
        return c.json(
          { error: "Only administrators can create races for a new organization" },
          403,
        );
      }
      if (orgName.length > MAX_NAME_LEN) {
        return c.json(
          { error: `Organizer name must be at most ${MAX_NAME_LEN} characters` },
          400,
        );
      }
      const existing = (await storage.listOrgs()).find(
        (o) => o.name.trim().toLowerCase() === orgName.toLowerCase(),
      );
      if (existing) {
        targetOrg = existing;
      } else {
        targetOrg = {
          id: genId(),
          name: orgName,
          country: country || "NO",
          adm1: "",
          adm2: "",
          venues: [],
        };
        await storage.saveOrg(targetOrg);
      }
    } else {
      return c.json({ error: "Organizer is required" }, 400);
    }

    const raceOrg = publicOrg(targetOrg);
    const race: Race = {
      id: genId(),
      public: false,
      name,
      ...(sport !== undefined ? { sport } : {}),
      ...(discipline !== undefined ? { discipline } : {}),
      where: {
        venue: targetOrg.venues?.[0] ?? { name: "" },
      },
      orgs: [raceOrg],
      active: {
        from,
        until,
        timeZone,
      },
      ...(competition !== undefined ? { competition } : {}),
      ...(startType !== undefined ? { startType } : {}),
      ...(runs !== undefined ? { runs } : {}),
      timers: [],
      categories: [],
    };

    await storage.saveRace(race);

    if (r2Private) {
      await publishRaceSnapshots(race, storage, r2Private, {
        only: ["meta", "startlist", "times", "live"],
        persistManifest: false,
        visibility: "operator",
        private: true,
      });
    }

    // Newly created races start offline (public: false) and are NOT published
    // to public R2 until an operator explicitly publishes them.
    return c.json({ ok: true, race }, 201);
  };
};
