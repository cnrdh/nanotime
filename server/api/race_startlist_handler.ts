import type { Context } from "hono";
import { genId } from "../helpers/id.ts";
import {
  findDuplicateBibConflicts,
  type NormalizedStarterFields,
  normalizeGender,
  normalizeStartPlanned,
  normalizeStarterInput,
  normalizeStarterStatus,
  normalizeTagList,
  parseBibValue,
  parseStartlistText,
  raceStarterImportDefaults,
  reconcileIncomingStarters,
  splitStarterName,
  type StarterInput,
} from "../helpers/startlist_import.ts";
import {
  publishRaceSnapshots,
  type R2BucketLike,
} from "../storage/r2_snapshots.ts";
import {
  appendLiveSignalChunk,
  buildRaceDualChunks,
  getRaceLifecycleStatus,
} from "../storage/signal_chunks.ts";
import {
  type RaceLiveNotifier,
  safeNotify,
} from "../durable_objects/nanotime_race.ts";
import type { StorageBackend } from "../storage/types.ts";
import {
  syncRaceToRegistry,
  syncStarterToRegistry,
} from "../timing/athlete_registry.ts";
import { getPairedIdealAthleteIds } from "../timing/ideal.ts";
import {
  reduceRaceState,
  reduceRaceStateFromStorage,
} from "../timing/reduce_race.ts";
import {
  serializeTimeSignal,
  SIGNAL_EVENT_VERSION,
  type TimeSignalTag,
} from "../timing/signal_event.ts";
import type { Race, SignalChunk, Starter } from "../types.ts";
import {
  assertSameOriginMutation,
  type AuthConfig,
  type AuthUser,
  canOperateRace,
  isRacePublic,
  isValidRaceId,
  readJsonBodyBounded,
  readSessionUser,
} from "./auth.ts";
import { invalidateDualChunkCache } from "./signal_chunks_handler.ts";

const MAX_POST_BODY_BYTES = 524_288;
const MAX_PATCH_BODY_BYTES = 32_768;

export const serializeStarter = (starter: Starter): Record<string, unknown> => {
  const out: Record<string, unknown> = {
    ...starter,
    tags: Array.isArray(starter.tags) ? [...starter.tags] : [],
  };
  if (starter.bib !== undefined && starter.bib !== null) {
    out.bib = starter.bib;
  }
  if (starter.start !== undefined && starter.start !== null) {
    out.start = starter.start.toString();
  }
  if (starter.finish !== undefined && starter.finish !== null) {
    out.finish = starter.finish.toString();
  }
  return out;
};

const authorizeRaceMutation = async (
  c: Context,
  storage: StorageBackend,
  authConfig: AuthConfig,
  requireJson: boolean,
): Promise<
  | { ok: true; raceId: string; race: Race; user: AuthUser }
  | { ok: false; response: Response }
> => {
  assertSameOriginMutation(c, { requireJson });

  const user = await readSessionUser(c, authConfig, storage);
  if (!user) {
    return {
      ok: false,
      response: c.json({ error: "Authentication required" }, 401),
    };
  }

  const raceId = c.req.param("id");
  if (!isValidRaceId(raceId)) {
    return {
      ok: false,
      response: c.json({ error: "Invalid race ID" }, 400),
    };
  }

  const race = await storage.getRace(raceId);
  if (!race) {
    return {
      ok: false,
      response: c.json({ error: "Race not found" }, 404),
    };
  }

  if (!(await canOperateRace(user, race, storage))) {
    return {
      ok: false,
      response: c.json(
        { error: "You do not have operator access to this race" },
        403,
      ),
    };
  }

  return { ok: true, raceId, race, user };
};

const extractIncomingStarters = (
  body: Record<string, unknown>,
):
  | { ok: true; starters: StarterInput[] }
  | { ok: false; error: string; errors?: string[] } => {
  if ("format" in body || "text" in body) {
    const fmt = body.format;
    if (fmt !== "csv" && fmt !== "json") {
      return { ok: false, error: 'format must be "csv" or "json"' };
    }
    if (typeof body.text !== "string") {
      return { ok: false, error: "text must be a string" };
    }
    const parsed = parseStartlistText(fmt, body.text);
    if (!parsed.ok) {
      return {
        ok: false,
        error: parsed.errors[0] ?? "Failed to parse import text",
        errors: parsed.errors,
      };
    }
    return { ok: true, starters: parsed.starters };
  }

  if ("athletes" in body) {
    if (!Array.isArray(body.athletes)) {
      return { ok: false, error: "athletes must be an array" };
    }
    return { ok: true, starters: body.athletes as StarterInput[] };
  }

  if ("starters" in body) {
    if (!Array.isArray(body.starters)) {
      return { ok: false, error: "starters must be an array" };
    }
    return { ok: true, starters: body.starters as StarterInput[] };
  }

  if ("starter" in body) {
    if (
      !body.starter ||
      typeof body.starter !== "object" ||
      Array.isArray(body.starter)
    ) {
      return { ok: false, error: "starter must be an object" };
    }
    return { ok: true, starters: [body.starter as StarterInput] };
  }

  if (Object.keys(body).length === 0) {
    return { ok: false, error: "At least one athlete is required" };
  }

  return { ok: true, starters: [body as StarterInput] };
};

export const createAddRaceAthletesHandler = (
  storage: StorageBackend,
  authConfig: AuthConfig = {},
  r2?: R2BucketLike,
  notifier?: RaceLiveNotifier,
  r2Private?: R2BucketLike,
) => {
  return async (c: Context) => {
    const auth = await authorizeRaceMutation(c, storage, authConfig, true);
    if ("response" in auth) return auth.response;
    const { raceId, race } = auth;

    const body = await readJsonBodyBounded<Record<string, unknown>>(
      c,
      MAX_POST_BODY_BYTES,
    );
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    const extracted = extractIncomingStarters(body);
    if ("error" in extracted) {
      return c.json(
        {
          error: extracted.error,
          ...(extracted.errors ? { errors: extracted.errors } : {}),
        },
        400,
      );
    }

    if (extracted.starters.length === 0) {
      return c.json({ error: "At least one athlete is required" }, 400);
    }

    const normalized: NormalizedStarterFields[] = [];
    const defaults = raceStarterImportDefaults(race);
    const multi = extracted.starters.length > 1;
    for (let i = 0; i < extracted.starters.length; i++) {
      const res = normalizeStarterInput(
        extracted.starters[i],
        multi ? i : undefined,
        defaults,
      );
      if ("error" in res) {
        return c.json({ error: res.error }, 400);
      }
      normalized.push(res.value);
    }

    const existing = await storage.listRaceAthletes(raceId);
    const reconciled = reconcileIncomingStarters(existing, normalized);
    if (reconciled.conflicts.length > 0) {
      return c.json(
        {
          error: "Duplicate bib conflict",
          code: "DUPLICATE_BIB",
          conflicts: reconciled.conflicts,
        },
        409,
      );
    }

    const created: Starter[] = reconciled.toInsert.map((n) => ({
      id: genId(),
      type: "athlete",
      ...n,
    }));

    if (created.length > 0) {
      await storage.saveRaceAthletes(raceId, created);
      await syncRaceToRegistry(race, created, storage);

      const racePublic = isRacePublic(race);
      const targetBucket = racePublic ? r2 : r2Private;
      if (targetBucket) {
        await publishRaceSnapshots(race, storage, targetBucket, {
          only: ["meta", "startlist", "times", "live"],
          persistManifest: false,
          ...(racePublic
            ? {}
            : { visibility: "operator" as const, private: true }),
        });
      }

      await safeNotify(notifier, {
        type: "meta",
        raceId,
        audience: racePublic ? "public" : "operator",
        status: getRaceLifecycleStatus(race),
        public: racePublic,
        reason: "startlist",
      });
    }

    return c.json(
      {
        ok: true,
        added: created.length,
        unchanged: reconciled.unchanged.length,
        athletes: created.map(serializeStarter),
      },
      created.length > 0 ? 201 : 200,
    );
  };
};

const trimOptionalStr = (val: unknown): string => {
  if (typeof val === "string") return val.trim();
  if (typeof val === "number" && Number.isFinite(val)) return String(val);
  return "";
};

const applyOptionalStringPatch = (
  target: Starter,
  key: "club" | "team" | "group" | "country" | "born",
  rawVal: unknown,
) => {
  const trimmed = trimOptionalStr(rawVal);
  if (trimmed) {
    target[key] = trimmed;
  } else {
    delete target[key];
  }
};

export const createPatchRaceAthleteHandler = (
  storage: StorageBackend,
  authConfig: AuthConfig = {},
  r2?: R2BucketLike,
  notifier?: RaceLiveNotifier,
  r2Private?: R2BucketLike,
) => {
  return async (c: Context) => {
    const auth = await authorizeRaceMutation(c, storage, authConfig, true);
    if ("response" in auth) return auth.response;
    const { raceId, race, user } = auth;

    const athleteId = c.req.param("athleteId")?.trim();
    if (!athleteId) {
      return c.json({ error: "Invalid athlete ID" }, 400);
    }

    const starter = await storage.getRaceAthlete(raceId, athleteId);
    if (!starter) {
      return c.json({ error: "Athlete not found" }, 404);
    }

    const body = await readJsonBodyBounded<Record<string, unknown>>(
      c,
      MAX_PATCH_BODY_BYTES,
    );
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    const patch = (
      body.starter &&
        typeof body.starter === "object" &&
        !Array.isArray(body.starter)
        ? body.starter
        : body
    ) as StarterInput & Record<string, unknown>;

    const updated: Starter = {
      ...starter,
      tags: Array.isArray(starter.tags) ? [...starter.tags] : [],
    };

    const hasGn = "gn" in patch || "firstName" in patch;
    const hasFn = "fn" in patch || "lastName" in patch;
    const hasName = "name" in patch;
    if (hasGn || hasFn || hasName) {
      const useFullName = !hasGn && !hasFn && hasName;
      const gnRaw = useFullName
        ? undefined
        : hasGn
        ? (patch.gn ?? patch.firstName)
        : starter.gn;
      const fnRaw = useFullName
        ? undefined
        : hasFn
        ? (patch.fn ?? patch.lastName)
        : starter.fn;
      const nameRes = splitStarterName(
        gnRaw,
        fnRaw,
        useFullName ? patch.name : undefined,
      );
      if ("error" in nameRes) {
        return c.json({ error: nameRes.error }, 400);
      }
      updated.gn = nameRes.gn;
      updated.fn = nameRes.fn;
    }

    if ("bib" in patch) {
      const bibRes = parseBibValue(patch.bib);
      if ("error" in bibRes) {
        return c.json({ error: bibRes.error }, 400);
      }
      if (bibRes.bib === undefined) {
        delete updated.bib;
      } else {
        updated.bib = bibRes.bib;
      }
    }

    if ("startplanned" in patch || "startTime" in patch || "start" in patch) {
      const startCand = "startplanned" in patch
        ? patch.startplanned
        : "startTime" in patch
        ? patch.startTime
        : typeof patch.start === "string"
        ? patch.start
        : undefined;
      if (startCand !== undefined) {
        const startRes = normalizeStartPlanned(startCand);
        if ("error" in startRes) {
          return c.json({ error: startRes.error }, 400);
        }
        updated.startplanned = startRes.startplanned;
      }
    }

    if ("cat" in patch || "class" in patch) {
      const rawCat = "cat" in patch ? patch.cat : patch.class;
      updated.cat = trimOptionalStr(rawCat);
    }

    if ("club" in patch) {
      applyOptionalStringPatch(updated, "club", patch.club);
    }
    if ("team" in patch) {
      applyOptionalStringPatch(updated, "team", patch.team);
    }
    if ("group" in patch || "course" in patch) {
      const rawGroup = "group" in patch ? patch.group : patch.course;
      applyOptionalStringPatch(updated, "group", rawGroup);
    }
    if ("country" in patch) {
      applyOptionalStringPatch(updated, "country", patch.country);
    }
    if ("born" in patch) {
      applyOptionalStringPatch(updated, "born", patch.born);
    }

    if ("gender" in patch) {
      const genderRes = normalizeGender(patch.gender);
      if ("error" in genderRes) {
        return c.json({ error: genderRes.error }, 400);
      }
      updated.gender = genderRes.gender;
    }

    if ("year" in patch) {
      const yearStr = trimOptionalStr(patch.year);
      if (yearStr === "") {
        delete updated.year;
      } else {
        if (!/^\d+$/.test(yearStr)) {
          return c.json({ error: `Invalid birth year "${yearStr}"` }, 400);
        }
        const parsedYear = Number(yearStr);
        if (
          !Number.isSafeInteger(parsedYear) ||
          parsedYear < 1850 ||
          parsedYear > 2100
        ) {
          return c.json(
            { error: `Birth year out of range "${yearStr}"` },
            400,
          );
        }
        updated.year = parsedYear;
      }
    }

    if ("status" in patch) {
      const statusRes = normalizeStarterStatus(patch.status);
      if ("error" in statusRes) {
        return c.json({ error: statusRes.error }, 400);
      }
      if (statusRes.status === undefined) {
        delete updated.status;
      } else {
        updated.status = statusRes.status;
      }
    }

    const hasTags = "tags" in patch;
    const hasPrimaryTag =
      "emiTag" in patch || "emitag" in patch || "tag" in patch || "tag1" in patch;
    const hasTag2 = "tag2" in patch;

    let existingEvents: Awaited<ReturnType<StorageBackend["listRaceEvents"]>> = [];
    let effectiveTags: string[] = Array.isArray(starter.tags) ? [...starter.tags] : [];
    let newTags = updated.tags;

    if (hasTags || hasPrimaryTag || hasTag2) {
      existingEvents = await storage.listRaceEvents(raceId);
      const reduced = reduceRaceState({
        race,
        initialStarters: [starter],
        events: existingEvents,
        includeLiveEvents: false,
      });
      effectiveTags =
        reduced.athletesById.get(athleteId)?.tags ?? starter.tags ?? [];

      if (hasTags) {
        newTags = normalizeTagList(patch);
      } else {
        const primaryRaw = hasPrimaryTag
          ? (patch.emiTag ?? patch.emitag ?? patch.tag ?? patch.tag1)
          : (effectiveTags[0] ?? starter.tag1 ?? starter.tags?.[0]);
        const primary = trimOptionalStr(primaryRaw);
        if (hasPrimaryTag && !hasTag2) {
          newTags = primary
            ? normalizeTagList({ tag1: primary, tags: effectiveTags.slice(1) })
            : [];
        } else {
          const secondaryRaw = hasTag2
            ? patch.tag2
            : primary
            ? (effectiveTags[1] ?? starter.tag2 ?? starter.tags?.[1])
            : undefined;
          const secondary = trimOptionalStr(secondaryRaw);
          const extraTags = !hasTag2 && primary ? effectiveTags.slice(2) : [];
          newTags = normalizeTagList({
            tag1: primary,
            tag2: secondary,
            tags: extraTags,
          });
        }
      }

      const effectiveSet = new Set(effectiveTags);
      const newSet = new Set(newTags);
      const added = newTags.filter((t) => !effectiveSet.has(t));
      const removed = effectiveTags.filter((t) => !newSet.has(t));

      if (added.length > 0 || removed.length > 0 || newTags.length === 0) {
        updated.tags = newTags;
      }
      if (updated.tags.length > 0) {
        updated.tag1 = updated.tags[0];
      } else {
        delete updated.tag1;
      }
      if (updated.tags.length > 1) {
        updated.tag2 = updated.tags[1];
      } else {
        delete updated.tag2;
      }
    }

    if (updated.bib !== undefined && updated.bib !== null) {
      const existingStarters = await storage.listRaceAthletes(raceId);
      const conflicts = findDuplicateBibConflicts(
        existingStarters,
        [updated],
        athleteId,
      );
      if (conflicts.length > 0) {
        return c.json(
          {
            error: "Duplicate bib conflict",
            code: "DUPLICATE_BIB",
            conflicts,
          },
          409,
        );
      }
    }

    let pairedBefore: Set<string> | null = null;
    if (
      (r2 || notifier) &&
      isRacePublic(race) &&
      race.competition === "ideal" &&
      (hasTags || hasPrimaryTag || hasTag2)
    ) {
      const reducedBefore = await reduceRaceStateFromStorage(race, storage, {
        includeGates: true,
        includeFinishPhotocells: true,
        includeLiveEvents: false,
      });
      pairedBefore = getPairedIdealAthleteIds(race, reducedBefore);
    }

    await storage.saveRaceAthlete(raceId, updated);
    await syncStarterToRegistry(storage, raceId, updated);

    let tagEvent: TimeSignalTag | undefined;
    let appendedTagChunk: SignalChunk | null = null;
    let rebuildIdealSignalChunks = false;
    if (hasTags || hasPrimaryTag || hasTag2) {
      const effectiveSet = new Set(effectiveTags);
      const newSet = new Set(newTags);
      const added = newTags.filter((t) => !effectiveSet.has(t));
      const removed = effectiveTags.filter((t) => !newSet.has(t));

      if (
        (added.length > 0 || removed.length > 0) &&
        (getRaceLifecycleStatus(race) !== "upcoming" ||
          existingEvents.length > 0)
      ) {
        tagEvent = {
          v: SIGNAL_EVENT_VERSION,
          op: "tag",
          id: genId(),
          ns: Temporal.Now.instant().epochNanoseconds,
          src: "operator",
          by: user.email,
          athleteId,
          ...(added.length > 0 ? { add: added } : {}),
          ...(removed.length > 0 ? { remove: removed } : {}),
        };
        await storage.saveRaceEvent(raceId, tagEvent);
        invalidateDualChunkCache(storage, raceId);
        const racePublic = isRacePublic(race);
        if (racePublic) {
          if ((r2 || notifier)) {
            if (race.competition === "ideal") {
              const reducedAfter = await reduceRaceStateFromStorage(
                race,
                storage,
                {
                  includeGates: true,
                  includeFinishPhotocells: true,
                  includeLiveEvents: false,
                },
              );
              const pairedAfter = getPairedIdealAthleteIds(race, reducedAfter);
              const beforeSet = pairedBefore ?? new Set<string>();
              const pairedChanged =
                beforeSet.size !== pairedAfter.size ||
                [...beforeSet].some((id) => !pairedAfter.has(id));
              if (
                pairedChanged ||
                beforeSet.has(athleteId) ||
                pairedAfter.has(athleteId)
              ) {
                rebuildIdealSignalChunks = true;
              }
            } else if (r2) {
              appendedTagChunk = await appendLiveSignalChunk(
                race,
                { events: [tagEvent] },
                storage,
                r2,
              );
            }
          }
        } else if (r2Private) {
          appendedTagChunk = await appendLiveSignalChunk(
            race,
            { events: [tagEvent] },
            storage,
            r2Private,
            { private: true },
          );
        }
      }
    }

    const racePublic = isRacePublic(race);
    const targetBucket = racePublic ? r2 : r2Private;
    let publishedSignalChunks: SignalChunk[] | undefined;
    if (targetBucket) {
      const snap = await publishRaceSnapshots(race, storage, targetBucket, {
        only: racePublic && rebuildIdealSignalChunks
          ? ["signal", "meta", "startlist", "times", "live"]
          : ["meta", "startlist", "times", "live"],
        persistManifest: racePublic && rebuildIdealSignalChunks,
        ...(racePublic
          ? {}
          : { visibility: "operator" as const, private: true }),
      });
      publishedSignalChunks = snap.signalChunks;
    }

    if (notifier) {
      const status = getRaceLifecycleStatus(race);
      if (tagEvent) {
        if (!racePublic && r2Private) {
          if (appendedTagChunk) {
            await safeNotify(notifier, {
              type: "chunks",
              raceId,
              audience: "operator",
              chunks: [appendedTagChunk],
              latestSeq: appendedTagChunk.seq,
              status,
              public: false,
            });
          }
        } else if (race.competition === "ideal") {
          if (racePublic && rebuildIdealSignalChunks) {
            let pubChunks = publishedSignalChunks ?? [];
            if (!r2) {
              const builtPub = await buildRaceDualChunks(
                race,
                storage,
                undefined,
                "nte0",
                "public",
              );
              pubChunks = builtPub.map((b) => ({
                seq: b.seq,
                name: b.signalName,
                lines: b.lines,
                ...(b.fromNs ? { fromNs: b.fromNs } : {}),
                ...(b.untilNs ? { untilNs: b.untilNs } : {}),
                ...(b.rawName ? { raw: b.rawName } : {}),
              }));
            }
            if (pubChunks.length > 0) {
              await safeNotify(notifier, {
                type: "chunks",
                raceId,
                audience: "public",
                chunks: pubChunks,
                latestSeq: pubChunks[pubChunks.length - 1].seq,
                status,
                public: true,
              });
            }
          }
          const builtOp = await buildRaceDualChunks(
            race,
            storage,
            undefined,
            "nte0",
            "operator",
          );
          const opChunks: SignalChunk[] = builtOp.map((b) => ({
            seq: b.seq,
            name: b.signalName,
            lines: b.lines,
            ...(b.fromNs ? { fromNs: b.fromNs } : {}),
            ...(b.untilNs ? { untilNs: b.untilNs } : {}),
            ...(b.rawName ? { raw: b.rawName } : {}),
          }));
          if (opChunks.length > 0) {
            await safeNotify(notifier, {
              type: "chunks",
              raceId,
              audience: "operator",
              chunks: opChunks,
              latestSeq: opChunks[opChunks.length - 1].seq,
              status,
              public: racePublic,
            });
          }
        } else if (racePublic && appendedTagChunk) {
          await safeNotify(notifier, {
            type: "chunks",
            raceId,
            audience: "public",
            chunks: [appendedTagChunk],
            latestSeq: appendedTagChunk.seq,
            status,
            public: true,
          });
        } else if (!r2 || !racePublic) {
          const built = await buildRaceDualChunks(
            race,
            storage,
            undefined,
            "nte0",
            "public",
          );
          const chunks: SignalChunk[] = built.map((b) => ({
            seq: b.seq,
            name: b.signalName,
            lines: b.lines,
            ...(b.fromNs ? { fromNs: b.fromNs } : {}),
            ...(b.untilNs ? { untilNs: b.untilNs } : {}),
            ...(b.rawName ? { raw: b.rawName } : {}),
          }));
          if (chunks.length > 0) {
            await safeNotify(notifier, {
              type: "chunks",
              raceId,
              audience: racePublic ? "public" : "operator",
              chunks,
              latestSeq: chunks[chunks.length - 1].seq,
              status,
              public: racePublic,
            });
          }
        }
      }

      await safeNotify(notifier, {
        type: "meta",
        raceId,
        audience: racePublic ? "public" : "operator",
        status,
        public: racePublic,
        reason: "startlist",
      });
    }

    return c.json({
      ok: true,
      starter: serializeStarter(updated),
      ...(tagEvent ? { tagEvent: serializeTimeSignal(tagEvent) } : {}),
    });
  };
};

export const createDeleteRaceAthleteHandler = (
  storage: StorageBackend,
  authConfig: AuthConfig = {},
  r2?: R2BucketLike,
  notifier?: RaceLiveNotifier,
  r2Private?: R2BucketLike,
) => {
  return async (c: Context) => {
    const auth = await authorizeRaceMutation(c, storage, authConfig, false);
    if ("response" in auth) return auth.response;
    const { raceId, race } = auth;

    const athleteId = c.req.param("athleteId")?.trim();
    if (!athleteId) {
      return c.json({ error: "Invalid athlete ID" }, 400);
    }

    const deleted = await storage.deleteRaceAthlete(raceId, athleteId);
    if (!deleted) {
      return c.json({ error: "Athlete not found" }, 404);
    }
    await storage.deleteAthleteRaceLink(raceId, athleteId);

    const racePublic = isRacePublic(race);
    const targetBucket = racePublic ? r2 : r2Private;
    if (targetBucket) {
      await publishRaceSnapshots(race, storage, targetBucket, {
        only: ["startlist", "times", "live"],
        persistManifest: false,
        ...(racePublic
          ? {}
          : { visibility: "operator" as const, private: true }),
      });
    }

    await safeNotify(notifier, {
      type: "meta",
      raceId,
      audience: racePublic ? "public" : "operator",
      status: getRaceLifecycleStatus(race),
      public: racePublic,
      reason: "startlist",
    });

    return c.json({ ok: true, deletedId: athleteId });
  };
};
