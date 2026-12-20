import type { Race, Starter } from "../../server/types.ts";
import { resolveLocalClockOrIsoNs } from "../../server/timing/ideal.ts";

const parseClassAge = (label: string): number | null => {
  const m = label.match(/\b(\d{1,2})\b/);
  return m ? Number(m[1]) : null;
};

const compareClassName = (a: string, b: string): number => {
  const aa = parseClassAge(a);
  const ba = parseClassAge(b);
  if (aa !== null && ba !== null && aa !== ba) return aa - ba;
  return a.localeCompare(b, "nb", { numeric: true });
};

const parseDistanceMeters = (label: string): number | null => {
  const m = label.match(/(\d+(?:[.,]\d+)?)\s*(km|m)\b/i);
  if (!m) return null;
  const val = Number(m[1].replace(",", "."));
  if (!Number.isFinite(val)) return null;
  return m[2].toLowerCase() === "km" ? val * 1000 : val;
};

const compareDistanceName = (a: string, b: string): number => {
  const am = parseDistanceMeters(a);
  const bm = parseDistanceMeters(b);
  if (am !== null && bm !== null && am !== bm) return am - bm;
  return a.localeCompare(b, "nb", { numeric: true });
};

export interface RaceScheduleClass {
  name: string;
  catKey: string;
  firstStartNs: bigint | null;
  lastStartNs: bigint | null;
  firstStartClock: string;
  lastStartClock: string;
  starterCount: number;
}

export interface RaceScheduleEvent {
  name: string;
  groupKey: string;
  firstStartNs: bigint | null;
  lastStartNs: bigint | null;
  firstStartClock: string;
  lastStartClock: string;
  starterCount: number;
  classes: RaceScheduleClass[];
}

export const formatScheduleClock = (
  ns: bigint | null,
  timeZone: string,
): string => {
  if (ns === null) return "";
  try {
    const zdt = Temporal.Instant.fromEpochNanoseconds(ns).toZonedDateTimeISO(
      timeZone || "Europe/Oslo",
    );
    const hh = String(zdt.hour).padStart(2, "0");
    const mm = String(zdt.minute).padStart(2, "0");
    if (zdt.second === 0) return `${hh}:${mm}`;
    const ss = String(zdt.second).padStart(2, "0");
    return `${hh}:${mm}:${ss}`;
  } catch {
    return "";
  }
};

const resolveStarterScheduleNs = (
  starter: Starter,
  race: Partial<Race>,
  cache: Map<string, bigint | null>,
): bigint | null => {
  const raw = starter.startplanned?.trim() ?? "";
  if (raw) {
    if (!cache.has(raw)) {
      cache.set(raw, resolveLocalClockOrIsoNs(raw, race as Race));
    }
    const resolved = cache.get(raw) ?? null;
    if (resolved !== null) return resolved;
  }
  if (typeof starter.start === "bigint") {
    return starter.start;
  }
  return null;
};

/**
 * Builds a chronological schedule ("Tidsplan") grouped by race event/distance
 * (`group`) with nested classes (`cat`), each showing its earliest planned start.
 */
export const buildRaceSchedule = (
  race: Partial<Race>,
  athletes: readonly Starter[],
): RaceScheduleEvent[] => {
  if (!athletes.length) return [];

  const tz = race.active?.timeZone || "Europe/Oslo";
  const fallbackEventName = race.name?.trim() || "—";
  const nsCache = new Map<string, bigint | null>();

  const configuredGroupOrder = new Map<string, number>();
  (race.groups ?? []).forEach((g, idx) => {
    if (g?.name) configuredGroupOrder.set(g.name, idx);
  });
  const configuredCatOrder = new Map<string, number>();
  (race.categories ?? []).forEach((c, idx) => {
    if (c?.name) configuredCatOrder.set(c.name, idx);
  });

  interface ClassAcc {
    name: string;
    catKey: string;
    firstStartNs: bigint | null;
    lastStartNs: bigint | null;
    starterCount: number;
  }
  interface EventAcc {
    name: string;
    groupKey: string;
    firstStartNs: bigint | null;
    lastStartNs: bigint | null;
    starterCount: number;
    classes: Map<string, ClassAcc>;
  }

  const byEvent = new Map<string, EventAcc>();

  for (const starter of athletes) {
    const rawGroup = starter.group?.trim() ?? "";
    const eventKey = rawGroup || "__default__";
    const eventName = rawGroup || fallbackEventName;

    let ev = byEvent.get(eventKey);
    if (!ev) {
      ev = {
        name: eventName,
        groupKey: rawGroup,
        firstStartNs: null,
        lastStartNs: null,
        starterCount: 0,
        classes: new Map(),
      };
      byEvent.set(eventKey, ev);
    }

    const rawCat = starter.cat?.trim() ?? "";
    const catKey = rawCat || "__default__";
    const catName = rawCat || "—";

    let cls = ev.classes.get(catKey);
    if (!cls) {
      cls = {
        name: catName,
        catKey: rawCat,
        firstStartNs: null,
        lastStartNs: null,
        starterCount: 0,
      };
      ev.classes.set(catKey, cls);
    }

    const ns = resolveStarterScheduleNs(starter, race, nsCache);
    ev.starterCount += 1;
    cls.starterCount += 1;

    if (ns !== null) {
      if (ev.firstStartNs === null || ns < ev.firstStartNs) ev.firstStartNs = ns;
      if (ev.lastStartNs === null || ns > ev.lastStartNs) ev.lastStartNs = ns;
      if (cls.firstStartNs === null || ns < cls.firstStartNs) cls.firstStartNs = ns;
      if (cls.lastStartNs === null || ns > cls.lastStartNs) cls.lastStartNs = ns;
    }
  }

  const events: RaceScheduleEvent[] = [...byEvent.values()].map((ev) => {
    const classes: RaceScheduleClass[] = [...ev.classes.values()]
      .sort((a, b) => {
        if (a.firstStartNs !== b.firstStartNs) {
          if (a.firstStartNs === null) return 1;
          if (b.firstStartNs === null) return -1;
          return a.firstStartNs < b.firstStartNs ? -1 : 1;
        }
        const ia = configuredCatOrder.get(a.catKey) ?? Number.MAX_SAFE_INTEGER;
        const ib = configuredCatOrder.get(b.catKey) ?? Number.MAX_SAFE_INTEGER;
        if (ia !== ib) return ia - ib;
        return compareClassName(a.name, b.name);
      })
      .map((cls) => ({
        name: cls.name,
        catKey: cls.catKey,
        firstStartNs: cls.firstStartNs,
        lastStartNs: cls.lastStartNs,
        firstStartClock: formatScheduleClock(cls.firstStartNs, tz),
        lastStartClock: formatScheduleClock(cls.lastStartNs, tz),
        starterCount: cls.starterCount,
      }));

    return {
      name: ev.name,
      groupKey: ev.groupKey,
      firstStartNs: ev.firstStartNs,
      lastStartNs: ev.lastStartNs,
      firstStartClock: formatScheduleClock(ev.firstStartNs, tz),
      lastStartClock: formatScheduleClock(ev.lastStartNs, tz),
      starterCount: ev.starterCount,
      classes,
    };
  });

  events.sort((a, b) => {
    if (a.firstStartNs !== b.firstStartNs) {
      if (a.firstStartNs === null) return 1;
      if (b.firstStartNs === null) return -1;
      return a.firstStartNs < b.firstStartNs ? -1 : 1;
    }
    const ia = configuredGroupOrder.get(a.groupKey) ?? Number.MAX_SAFE_INTEGER;
    const ib = configuredGroupOrder.get(b.groupKey) ?? Number.MAX_SAFE_INTEGER;
    if (ia !== ib) return ia - ib;
    return compareDistanceName(a.name, b.name);
  });

  return events;
};
