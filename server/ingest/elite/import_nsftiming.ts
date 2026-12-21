#!/usr/bin/env node
import "../../helpers/temporal_polyfill.ts";
import { resolve } from "node:path";
import { genId } from "../../helpers/id.ts";
import { SqliteStorage } from "../../storage/sqlite.ts";
import type {
  RaceResultPass,
  RaceResultRecord,
  StorageBackend,
} from "../../storage/types.ts";
import { syncRaceToRegistry } from "../../timing/athlete_registry.ts";
import {
  type Category,
  type Group,
  type GroupTimerSpec,
  normalizeRaceDiscipline,
  normalizeRaceSport,
  type Race,
  type Starter,
  type StarterStatusFlag,
  type Timer,
} from "../../types.ts";

const NSF_API_BASE = "https://live.api.nsftiming.no";

interface NsfIntermediate {
  ID: string;
  Ipos: number;
  Name: string;
  TVName?: string;
  IsStart?: boolean;
  IsFinnish?: boolean;
  IsVisible?: boolean;
  Distance?: number;
  StationID?: number;
}

interface NsfCourse {
  ID: string;
  Name: string;
  Intermediates?: NsfIntermediate[];
}

interface NsfLevel {
  ID: string;
  ClassID: string;
  CourseID?: string;
  StartTime?: string | null;
}

interface NsfClass {
  ID: string;
  ClassID: number;
  Name: string;
  SortOrder?: number;
  Gender?: string | null;
  FreeTextDistance?: string | null;
  AgeFrom?: number | null;
  AgeTo?: number | null;
  Level?: Record<string, NsfLevel>;
}

interface NsfRaceRaw {
  Id: string;
  Organizer: string;
  Name: string;
  Place: string;
  Nation: string;
  Federation?: string | null;
  Sport?: string | null;
  Discipline?: string | null;
  Technique?: string | null;
  FromDate: string;
  ToDate: string;
  Class?: Record<string, NsfClass>;
  Courses?: NsfCourse[] | Record<string, NsfCourse>;
  TimingStation?: { ID: string; Name: string; FysPosNr?: number }[];
}

interface NsfStartlistEntry {
  ID: string;
  ClassID: string;
  LevelID: string;
  AthleteID: string;
  Startno: number;
  StartTime?: string | null;
  UsedStartTime?: string | null;
  Status?: number;
  RaceStatus?: string | null;
  Athlete?: {
    ID: string;
    FirstName?: string;
    LastName?: string;
    Club?: string;
    Team?: string;
    Region?: string;
    Birth?: string | null;
    Nation?: string;
    Gender?: string;
    FisCode?: number | null;
    TaId?: string | null;
    Chipno?: string[];
  };
}

interface NsfTimeEntry {
  ID: string;
  ClassID: string;
  AthleteID: string;
  IntermediateID?: string;
  TimingStationId?: string;
  Ipos: number;
  Startno: number;
  Level: string;
  RunTime?: string;
  RealRuntime?: string;
  RunTimeMS?: number;
  PassTime?: string;
  TimeStatus?: string;
}

const guessTz = (nation?: string): string => {
  switch ((nation ?? "").toUpperCase()) {
    case "NO":
    case "NOR":
      return "Europe/Oslo";
    case "SE":
    case "SWE":
      return "Europe/Stockholm";
    case "FI":
    case "FIN":
      return "Europe/Helsinki";
    default:
      return "Europe/Oslo";
  }
};

const inferGender = (
  classGender: string | null | undefined,
  className: string,
  athleteGender?: string,
): string => {
  if (classGender === "1" || classGender === "M") return "m";
  if (classGender === "2" || classGender === "F" || classGender === "K") return "f";
  if (/^(k|j|kvinner|jenter|damer|women)\b/i.test(className.trim())) return "f";
  if (/^(m|g|menn|gutter|herrer|men)\b/i.test(className.trim())) return "m";
  const ag = (athleteGender ?? "").toUpperCase();
  if (ag === "M") return "m";
  if (ag === "F" || ag === "K") return "f";
  return "";
};

const parseRuntimeToMs = (entry: NsfTimeEntry): number | null => {
  const raw = entry.RealRuntime || entry.RunTime;
  if (raw) {
    const m = raw.trim().match(/^(\d+):(\d{2}):(\d{2})(?:\.(\d+))?$/);
    if (m) {
      const h = Number(m[1]);
      const min = Number(m[2]);
      const sec = Number(m[3]);
      const fracMs = m[4] ? Number(m[4].slice(0, 3).padEnd(3, "0")) : 0;
      const total = ((h * 3600 + min * 60 + sec) * 1000) + fracMs;
      if (total > 0) return total;
    }
  }
  if (typeof entry.RunTimeMS === "number" && entry.RunTimeMS > 0) {
    return entry.RunTimeMS;
  }
  return null;
};

const msToIsoDuration = (ms: number): string => {
  const totalSec = Math.floor(ms / 1000);
  const remMs = ms % 1000;
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const secPart = remMs > 0
    ? `${s}.${String(remMs).padStart(3, "0").replace(/0+$/, "")}`
    : String(s);
  return `PT${h > 0 ? `${h}H` : ""}${m > 0 ? `${m}M` : ""}${secPart}S`;
};

const mapNsfStatus = (
  raceStatus?: string | null,
  statusNum?: number,
): StarterStatusFlag | undefined => {
  const s = (raceStatus ?? "").trim().toUpperCase();
  if (s === "LAP") return "LPD";
  if (s === "COM") return "FIN";
  if (s === "DNS" || s === "DNF" || s === "DSQ" || s === "LPD" || s === "FIN") {
    return s;
  }
  switch (statusNum) {
    case 51:
      return "LPD";
    case 101:
      return "DNF";
    case 102:
      return "DNS";
    case 103:
      return "DSQ";
    default:
      return undefined;
  }
};

const mapNsfDisciplineToken = (raw: string | null | undefined): string | null => {
  const token = (raw ?? "").trim().toLowerCase();
  if (!token) return null;
  switch (token) {
    case "c":
    case "cl":
    case "kl":
    case "classic":
    case "classical":
    case "klassisk":
      return "Classical";
    case "f":
    case "ft":
    case "free":
    case "freestyle":
    case "fristil":
    case "friteknikk":
    case "skate":
    case "skøyting":
      return "Freestyle";
    case "p":
    case "skiathlon":
    case "duathlon":
    case "skibytte":
    case "pursuit":
      return "Skiathlon";
    case "sp":
    case "sprint":
      return "Sprint";
    case "relay":
    case "stafett":
      return "Relay";
    default:
      return null;
  }
};

const matchNsfDisciplineHint = (raw: string | null | undefined): string | null => {
  const text = (raw ?? "").trim().toLowerCase();
  if (!text) return null;
  switch (true) {
    case text.includes("skiathlon") || text.includes("skibytte") || text.includes("duathlon"):
      return "Skiathlon";
    case text.includes("stafett") || text.includes("relay") || text.includes("lagsprint") || text.includes("team sprint"):
      return "Relay";
    case text.includes("sprint"):
      return "Sprint";
    case text.includes("fristil") || text.includes("freestyle") || text.includes("friteknikk") || text.includes("skøyting") || text.includes("skate") || /\((?:f|ft)\)/.test(text):
      return "Freestyle";
    case text.includes("klassisk") || text.includes("classical") || text.includes("classic") || /\((?:c|k|cl|kl)\)/.test(text):
      return "Classical";
    default:
      return null;
  }
};

export const resolveNsfDiscipline = (
  rawRace: Pick<NsfRaceRaw, "Name" | "Discipline" | "Technique">,
  courses: Pick<NsfCourse, "Name">[] = [],
): string | undefined => {
  for (const hint of [rawRace.Technique, rawRace.Discipline]) {
    const mapped = mapNsfDisciplineToken(hint);
    if (mapped) return mapped;
  }
  for (const hint of [
    rawRace.Discipline,
    rawRace.Name,
    ...courses.map((c) => c.Name),
  ]) {
    const matched = matchNsfDisciplineHint(hint);
    if (matched) return matched;
  }
  return undefined;
};

const formatDistanceKm = (meters?: number): number | undefined => {
  if (!meters || meters <= 0) return undefined;
  return meters > 100 ? Math.round((meters / 1000) * 10) / 10 : meters;
};

export interface ImportNsfRaceParams {
  nsfId: number;
  apiKey: string;
  storage: StorageBackend;
  raceId?: string;
  baseUrl?: string;
  fetchFn?: typeof fetch;
}

const normalizeAthleteName = (gn?: string, fn?: string): string =>
  `${gn ?? ""} ${fn ?? ""}`
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");

const mergeTags = (incoming: string[], existing?: string[]): string[] => {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const t of [...incoming, ...(existing ?? [])]) {
    const clean = String(t ?? "").trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
};

export const importNsfTimingRace = async ({
  nsfId,
  apiKey,
  storage,
  raceId = genId(),
  baseUrl = NSF_API_BASE,
  fetchFn = fetch,
}: ImportNsfRaceParams) => {
  const headers = { "X-Api-Key": apiKey };
  const fetchJson = async <T>(path: string): Promise<T> => {
    const res = await fetchFn(`${baseUrl}${path}`, { headers });
    if (!res.ok) {
      throw new Error(`NSF Timing HTTP ${res.status} for ${path}`);
    }
    return (await res.json()) as T;
  };

  const [existingRace, existingAthletes] = await Promise.all([
    storage.getRace(raceId),
    storage.listRaceAthletes(raceId),
  ]);
  const existingTagsById = new Map<string, string[]>();
  const existingNameCounts = new Map<string, number>();
  const existingTagsByName = new Map<string, string[]>();
  for (const ath of existingAthletes) {
    const tags = (Array.isArray(ath.tags) ? ath.tags : [])
      .map((t) => String(t ?? "").trim())
      .filter(Boolean);
    if (tags.length === 0) continue;
    existingTagsById.set(ath.id, tags);
    const key = normalizeAthleteName(ath.gn, ath.fn);
    if (key) {
      existingNameCounts.set(key, (existingNameCounts.get(key) ?? 0) + 1);
      existingTagsByName.set(key, tags);
    }
  }

  const rawRace = await fetchJson<NsfRaceRaw>(`/api/livePG/GetRace/${nsfId}`);
  const timeZone = guessTz(rawRace.Nation);

  // Fetch all athletes (complete list, no pagination cap) + startlist + times
  const rawAthletes = await fetchJson<NonNullable<NsfStartlistEntry["Athlete"]>[]>(
    `/api/livePG/GetAthletes/${nsfId}`,
  );
  // Fetch all athlete-level startlist entries (unpaginated via GetAthleteLevels; fall back to GetStartlist)
  const startlistEntries: NsfStartlistEntry[] = [];
  const startlistByAthId = new Map<string, NsfStartlistEntry>();
  try {
    const levelsRaw = await fetchJson<
      NsfStartlistEntry[] | Record<string, NsfStartlistEntry>
    >(`/api/livePG/GetAthleteLevels/${nsfId}`);
    const rows = Array.isArray(levelsRaw)
      ? levelsRaw
      : Object.values(levelsRaw ?? {});
    for (const e of rows) {
      if (e?.AthleteID && !startlistByAthId.has(e.AthleteID)) {
        startlistByAthId.set(e.AthleteID, e);
        startlistEntries.push(e);
      }
    }
  } catch {
    // Fall back to GetStartlist below
  }

  if (startlistEntries.length === 0) {
    try {
      let page = 1;
      let totalCount = Infinity;
      const maxPages = 100;
      while (startlistEntries.length < totalCount && page <= maxPages) {
        const sep = page === 1 ? "" : `?page=${page}`;
        const startlistPage = await fetchJson<{
          TotalCount?: number;
          PageSize?: number;
          Data?: NsfStartlistEntry[];
        }>(`/api/livePG/GetStartlist/${nsfId}${sep}`);
        const rows = startlistPage.Data ?? [];
        if (typeof startlistPage.TotalCount === "number") {
          totalCount = startlistPage.TotalCount;
        } else {
          totalCount = rows.length;
        }
        if (rows.length === 0) break;
        let addedOnPage = 0;
        for (const e of rows) {
          if (!startlistByAthId.has(e.AthleteID)) {
            startlistByAthId.set(e.AthleteID, e);
            startlistEntries.push(e);
            addedOnPage++;
          }
        }
        if (addedOnPage === 0) break;
        page++;
      }
    } catch {
      // Future race without startlist yet
    }
  }

  // Fetch all times (best-effort; future races may return empty object)
  let timesByLevel: Record<string, Record<string, NsfTimeEntry[]>> = {};
  try {
    timesByLevel = await fetchJson<
      Record<string, Record<string, NsfTimeEntry[]>>
    >(`/api/livePG/GetTimes/${nsfId}`);
  } catch {
    // Future race without times
  }

  // Pre-group times by NSF AthleteID so we also know ClassID & Startno for every athlete
  const timesByAthleteId = new Map<string, NsfTimeEntry[]>();
  for (const byIpos of Object.values(timesByLevel ?? {})) {
    for (const list of Object.values(byIpos ?? {})) {
      for (const entry of list ?? []) {
        const arr = timesByAthleteId.get(entry.AthleteID) ?? [];
        arr.push(entry);
        timesByAthleteId.set(entry.AthleteID, arr);
      }
    }
  }

  // Index courses & intermediates
  const coursesArr: NsfCourse[] = Array.isArray(rawRace.Courses)
    ? rawRace.Courses
    : Object.values(rawRace.Courses ?? {});
  const courseById = new Map(coursesArr.map((c) => [c.ID, c]));
  const intermediateById = new Map<string, NsfIntermediate>();
  for (const c of coursesArr) {
    for (const inter of c.Intermediates ?? []) {
      intermediateById.set(inter.ID, inter);
    }
  }

  // Map classes & courses -> categories & groups
  const classesMap = rawRace.Class ?? {};
  const categories: Category[] = [];
  const groupTimersByName = new Map<string, GroupTimerSpec[]>();
  const classToGroupName = new Map<string, string>();
  const classToFinishIpos = new Map<string, number>();

  for (const cls of Object.values(classesMap)) {
    const gender = inferGender(cls.Gender, cls.Name);
    categories.push({
      id: cls.ID,
      name: cls.Name,
      ...(gender ? { gender } : {}),
      ...(cls.AgeFrom ? { minage: cls.AgeFrom } : {}),
      ...(cls.AgeTo ? { maxage: cls.AgeTo } : {}),
    });

    const firstLevel = Object.values(cls.Level ?? {})[0];
    const course = firstLevel?.CourseID
      ? courseById.get(firstLevel.CourseID)
      : undefined;
    const visibleInters = (course?.Intermediates ?? [])
      .filter((i) => !i.IsStart && i.IsVisible !== false)
      .sort((a, b) => a.Ipos - b.Ipos);

    const finishInter = visibleInters.find((i) => i.IsFinnish) ??
      visibleInters.at(-1);
    if (finishInter) {
      classToFinishIpos.set(cls.ID, finishInter.Ipos);
    }

    const groupName = cls.FreeTextDistance?.trim() ||
      course?.Name?.trim() ||
      "Standard";
    classToGroupName.set(cls.ID, groupName);

    if (!groupTimersByName.has(groupName) && visibleInters.length > 0) {
      groupTimersByName.set(
        groupName,
        visibleInters.map((inter) => ({
          id: inter.ID,
          name: inter.Name || inter.TVName || `Split ${inter.Ipos}`,
          role: inter.IsFinnish ? "finish" : "pass",
          ids: [inter.ID],
          ...(formatDistanceKm(inter.Distance) !== undefined
            ? { km: formatDistanceKm(inter.Distance) }
            : {}),
        })),
      );
    }
  }

  // Build race timers from all intermediates seen
  const timers: Timer[] = [];
  const seenTimerIds = new Set<string>();
  for (const specs of groupTimersByName.values()) {
    for (const sp of specs) {
      if (!sp.id || seenTimerIds.has(sp.id)) continue;
      seenTimerIds.add(sp.id);
      timers.push({
        id: sp.id,
        type: "nsftiming",
        name: sp.name,
        role: sp.role === "finish" ? "finish" : "pass",
        via: baseUrl,
      });
    }
  }

  const groups: Group[] = [...groupTimersByName.entries()].map(
    ([name, gTimers]) => ({ name, timers: gTimers }),
  );

  // Find earliest and latest start times for race active window
  const raceDateStr = (rawRace.FromDate || "2026-01-01").slice(0, 10);
  const startTimes = startlistEntries
    .map((e) => e.StartTime)
    .filter((s): s is string => Boolean(s && !s.startsWith("0001-")))
    .sort();
  const firstStartStr = startTimes[0] ?? `${raceDateStr}T10:00:00`;
  const lastStartStr = startTimes.at(-1) ?? firstStartStr;
  const fromZdt = Temporal.PlainDateTime.from(firstStartStr).toZonedDateTime(
    timeZone,
  );
  const lastStartPlus4h = Temporal.PlainDateTime.from(lastStartStr)
    .toZonedDateTime(timeZone)
    .add({ hours: 4 });
  const minUntilZdt = fromZdt.add({ hours: 6 });
  let untilZdt = Temporal.ZonedDateTime.compare(lastStartPlus4h, minUntilZdt) > 0
    ? lastStartPlus4h
    : minUntilZdt;
  if (rawRace.ToDate && !rawRace.ToDate.startsWith("0001-")) {
    try {
      const toEnd = Temporal.PlainDate.from(rawRace.ToDate.slice(0, 10))
        .toZonedDateTime({ timeZone, plainTime: "23:59:59" });
      if (Temporal.ZonedDateTime.compare(toEnd, untilZdt) > 0) {
        untilZdt = toEnd;
      }
    } catch {
      // ignore unparseable ToDate
    }
  }

  // Preserve any manually added non-NSF timers (e.g. Emit stations) on re-import
  for (const prev of existingRace?.timers ?? []) {
    if (prev.type !== "nsftiming" && prev.id && !seenTimerIds.has(prev.id)) {
      seenTimerIds.add(prev.id);
      timers.push(prev);
    }
  }

  const resolvedSport = normalizeRaceSport(existingRace?.sport) ??
    (typeof rawRace.Sport === "string" &&
        rawRace.Sport.trim() &&
        !/^\d+$/.test(rawRace.Sport.trim())
      ? rawRace.Sport.trim()
      : undefined);
  const resolvedDiscipline = normalizeRaceDiscipline(existingRace?.discipline) ??
    resolveNsfDiscipline(rawRace, coursesArr);

  const race: Race = {
    id: raceId,
    ...(existingRace?.public !== undefined ? { public: existingRace.public } : {}),
    name: rawRace.Name,
    ...(resolvedSport !== undefined ? { sport: resolvedSport } : {}),
    ...(resolvedDiscipline !== undefined ? { discipline: resolvedDiscipline } : {}),
    where: { venue: { name: rawRace.Place || "" } },
    orgs: [{ name: rawRace.Organizer || "NSF Timing", country: rawRace.Nation || "NOR" }],
    active: {
      from: fromZdt.toString(),
      until: untilZdt.toString(),
      timeZone,
    },
    timers,
    groups,
    categories,
    ...(existingRace?.timing ? { timing: existingRace.timing } : {}),
  };

  await storage.saveRace(race);

  // Build starters from complete GetAthletes list enriched by GetStartlist & GetTimes
  const starters: Starter[] = [];
  const starterByNsfAthleteId = new Map<string, Starter>();
  for (const a of rawAthletes ?? []) {
    const sl = startlistByAthId.get(a.ID);
    const athTimes = timesByAthleteId.get(a.ID) ?? [];
    const firstTime = athTimes[0];
    const classId = sl?.ClassID ?? firstTime?.ClassID ?? "";
    const cls = classId ? classesMap[classId] : undefined;
    const catName = cls?.Name || "Unknown";
    const groupName = (classId && classToGroupName.get(classId)) || "Standard";
    const gender = inferGender(cls?.Gender, catName, a.Gender);
    const startno = sl?.Startno || firstTime?.Startno || 0;
    const startplanned = sl?.StartTime && !sl.StartTime.startsWith("0001-")
      ? sl.StartTime.slice(11, 19)
      : "";
    const usedStart = sl?.UsedStartTime &&
        !sl.UsedStartTime.startsWith("0001-")
      ? Temporal.PlainDateTime.from(sl.UsedStartTime)
        .toZonedDateTime(timeZone)
        .epochNanoseconds
      : undefined;
    const year = a.Birth && !a.Birth.startsWith("0001-")
      ? Number(a.Birth.slice(0, 4))
      : undefined;
    const status = mapNsfStatus(sl?.RaceStatus, sl?.Status);

    const starterId = a.TaId || a.ID;
    const gn = a.FirstName?.trim() || "";
    const fn = a.LastName?.trim() || "";
    const nameKey = normalizeAthleteName(gn, fn);
    const preservedTags =
      existingTagsById.get(starterId) ??
      (nameKey && existingNameCounts.get(nameKey) === 1
        ? existingTagsByName.get(nameKey)
        : undefined);
    const mergedTags = mergeTags((a.Chipno ?? []).map(String), preservedTags);

    const starter: Starter = {
      id: starterId,
      bib: startno > 0 ? startno : undefined,
      gn,
      fn,
      club: a.Club?.trim() || "",
      ...(a.Team?.trim() ? { team: a.Team.trim() } : {}),
      ...(a.Region?.trim() ? { region: a.Region.trim() } : {}),
      ...(year && Number.isFinite(year) ? { year } : {}),
      gender,
      country: a.Nation || "NOR",
      startplanned,
      ...(usedStart !== undefined ? { start: usedStart } : {}),
      ...(status ? { status } : {}),
      cat: catName,
      group: groupName,
      tags: mergedTags,
    };
    starters.push(starter);
    starterByNsfAthleteId.set(a.ID, starter);
  }

  await storage.saveRaceAthletes(race.id, starters);
  await syncRaceToRegistry(race, starters, storage);

  // Build RaceResultRecords from GetTimes
  let savedResults = 0;
  let savedPasses = 0;

  for (const [nsfAthId, entries] of timesByAthleteId.entries()) {
    const starter = starterByNsfAthleteId.get(nsfAthId);
    if (!starter) continue;

    entries.sort((a, b) => a.Ipos - b.Ipos);
    const clsId = entries[0]?.ClassID;
    const expectedFinishIpos = classToFinishIpos.get(clsId);

    const startNs = starter.start ??
      (starter.startplanned
        ? Temporal.PlainDateTime.from(`${raceDateStr}T${starter.startplanned}`)
          .toZonedDateTime(timeZone)
          .epochNanoseconds
        : null);

    const passes: RaceResultPass[] = [];
    let finishNs: bigint | null = null;
    let usedNs: bigint | null = null;
    let usedDurationIso: string | null = null;

    for (const te of entries) {
      const ms = parseRuntimeToMs(te);
      if (ms === null) continue;
      const inter = te.IntermediateID
        ? intermediateById.get(te.IntermediateID)
        : undefined;
      const isFin = Boolean(
        inter?.IsFinnish ||
          (expectedFinishIpos !== undefined && te.Ipos === expectedFinishIpos),
      );
      const elapsedIso = msToIsoDuration(ms);
      const passNs = startNs !== null
        ? startNs + BigInt(ms) * 1_000_000n
        : (te.PassTime && !te.PassTime.startsWith("0001-")
          ? Temporal.PlainDateTime.from(te.PassTime)
            .toZonedDateTime(timeZone)
            .epochNanoseconds
          : undefined);

      const pass: RaceResultPass = {
        id: te.IntermediateID ?? String(te.Ipos),
        name: inter?.Name || inter?.TVName || (isFin ? "Mål" : `Split ${te.Ipos}`),
        role: isFin ? "finish" : "pass",
        ...(formatDistanceKm(inter?.Distance) !== undefined
          ? { km: formatDistanceKm(inter?.Distance) }
          : {}),
        ...(passNs !== undefined ? { ns: passNs } : {}),
        timer: te.IntermediateID ?? String(te.TimingStationId ?? te.Ipos),
        tag: starter.tags[0] ?? starter.id,
        elapsedNs: BigInt(ms) * 1_000_000n,
        elapsedIso,
      };
      passes.push(pass);
      savedPasses++;

      if (isFin) {
        finishNs = passNs ?? null;
        usedNs = BigInt(ms) * 1_000_000n;
        usedDurationIso = elapsedIso;
      }
    }

    const isDisqualifiedOrDnf = starter.status === "DNS" ||
      starter.status === "DNF" ||
      starter.status === "DSQ";
    const record: RaceResultRecord = {
      raceId: race.id,
      athleteId: starter.id,
      bib: starter.bib,
      status: starter.status ?? (usedNs !== null ? "FIN" : "STARTED"),
      startSource: starter.start !== undefined ? "gate" : "planned",
      startNs,
      finishNs: isDisqualifiedOrDnf ? null : finishNs,
      usedNs: isDisqualifiedOrDnf ? null : usedNs,
      usedDurationIso: isDisqualifiedOrDnf ? null : usedDurationIso,
      passes,
      updatedAt: Temporal.Now.instant().toString(),
    };
    await storage.saveRaceResult(record);
    savedResults++;
  }

  const withBib = starters.filter((s) => s.bib !== undefined).length;
  const withStart = starters.filter((s) => Boolean(s.startplanned)).length;
  const withTags = starters.filter((s) => s.tags.length > 0).length;

  return {
    raceId: race.id,
    name: race.name,
    classes: categories.length,
    groups: groups.length,
    starters: starters.length,
    withBib,
    withStart,
    withTags,
    results: savedResults,
    passes: savedPasses,
  };
};

if (import.meta.main) {
  const argv = process.argv.slice(2);
  let nsfId: number | null = null;
  let sqlitePath = "server/t0.db";
  let raceId: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") {
      console.log(
        `Usage: nt nsf import <nsfId> [--sqlite <path>] [--race-id <id>]\n\nRequires NSFTIMING_API_KEY in environment or .env.`,
      );
      process.exit(0);
    } else if (a === "--sqlite") {
      sqlitePath = argv[++i];
    } else if (a === "--race-id" || a === "--race") {
      raceId = argv[++i];
    } else if (/^\d+$/.test(a)) {
      nsfId = Number(a);
    } else {
      console.error(`Unknown argument: ${a}`);
      process.exit(1);
    }
  }

  if (!nsfId) {
    console.error("Missing NSF Timing race ID. Example: nt nsf import 2876");
    process.exit(1);
  }

  const apiKey = process.env.NSFTIMING_API_KEY?.trim();
  if (!apiKey) {
    console.error("Missing NSFTIMING_API_KEY environment variable.");
    process.exit(1);
  }

  const storage = new SqliteStorage(resolve(sqlitePath));
  try {
    const summary = await importNsfTimingRace({
      nsfId,
      apiKey,
      storage,
      raceId,
    });
    console.log(JSON.stringify(summary));
  } finally {
    await storage.close();
  }
}
