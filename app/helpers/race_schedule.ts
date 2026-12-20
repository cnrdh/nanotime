import type { Race, Starter } from "../../server/types.ts";
import type { SprintRound } from "../../server/timing/sprint_types.ts";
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

export type RaceScheduleRowAction =
  | { kind: "startlist"; groupKey: string; catKey: string }
  | { kind: "sprint-finals"; catKey: string; heatId?: string };

export interface RaceScheduleSubRow {
  clock: string;
  label: string;
  count?: number;
  action?: RaceScheduleRowAction;
}

export interface RaceScheduleEvent {
  name: string;
  groupKey: string;
  firstStartNs: bigint | null;
  lastStartNs: bigint | null;
  firstStartClock: string;
  lastStartClock: string;
  starterCount: number;
  /** Secondary line directly under title (e.g. "16 deltagere" or "10 heat"). */
  subtitle: string;
  /** Optional third line on a newline (e.g. comma-separated class names or course name). */
  detailLine?: string;
  /** Optional right-side badge for flat (non-accordion) rows, e.g. "15 min". */
  trailingLabel?: string;
  classes: RaceScheduleClass[];
  /** Child rows rendered when the accordion is expanded; empty renders a flat row. */
  rows: RaceScheduleSubRow[];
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
    return `${hh}:${mm}`;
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

const isNorwegian = (lang: string): boolean =>
  lang === "nb" || lang === "nn" || lang === "no";

const formatStarterCount = (count: number, lang: string): string => {
  if (isNorwegian(lang)) {
    return `${count} ${count === 1 ? "deltager" : "deltagere"}`;
  }
  return `${count} ${count === 1 ? "starter" : "starters"}`;
};

const formatHeatCount = (count: number, lang: string): string => {
  if (isNorwegian(lang)) return `${count} heat`;
  return `${count} ${count === 1 ? "heat" : "heats"}`;
};

const sprintRoundTitle = (round: SprintRound, lang: string): string => {
  const no = isNorwegian(lang);
  switch (round) {
    case "quarterfinal":
      return no ? "Kvartfinaler" : "Quarterfinals";
    case "semifinal":
      return no ? "Semifinaler" : "Semifinals";
    case "final":
      return no ? "Finale" : "Final";
    default:
      return round;
  }
};

const sprintHeatLabel = (
  round: SprintRound,
  num: number,
  lang: string,
): string => {
  const no = isNorwegian(lang);
  switch (round) {
    case "quarterfinal":
      return `${no ? "Kvartfinale" : "Quarterfinal"} ${num}`;
    case "semifinal":
      return `${no ? "Semifinale" : "Semifinal"} ${num}`;
    case "final":
      return no ? "Finale" : "Final";
    default:
      return `${round} ${num}`;
  }
};

const SPRINT_ROUND_RANK: Record<SprintRound, number> = {
  quarterfinal: 1,
  semifinal: 2,
  final: 3,
};

const buildStandardEvents = (
  race: Partial<Race>,
  athletes: readonly Starter[],
  lang: string,
  opts: { prefixPrologue?: boolean } = {},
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

  const prologueWord = isNorwegian(lang) ? "Prolog" : "Prologue";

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

    const classNames = classes
      .map((c) => c.name)
      .filter((n) => n && n !== "—")
      .join(", ");

    const title = opts.prefixPrologue
      ? (ev.groupKey ? `${prologueWord} — ${ev.name}` : prologueWord)
      : ev.name;

    return {
      name: title,
      groupKey: ev.groupKey,
      firstStartNs: ev.firstStartNs,
      lastStartNs: ev.lastStartNs,
      firstStartClock: formatScheduleClock(ev.firstStartNs, tz),
      lastStartClock: formatScheduleClock(ev.lastStartNs, tz),
      starterCount: ev.starterCount,
      subtitle: formatStarterCount(ev.starterCount, lang),
      ...(classNames ? { detailLine: classNames } : {}),
      classes,
      rows: classes.map((cls) => ({
        clock: cls.firstStartClock,
        label: cls.name,
        count: cls.starterCount,
        action: { kind: "startlist", groupKey: ev.groupKey, catKey: cls.catKey },
      })),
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

const formatRunLabel = (
  runNum: number,
  rawLabel: string | undefined,
  lang: string,
): string => {
  const trimmed = rawLabel?.trim() ?? "";
  const isGenericEnglish = /^Run\s+\d+$/i.test(trimmed);
  if (trimmed && (!isGenericEnglish || !isNorwegian(lang))) {
    return trimmed;
  }
  return isNorwegian(lang) ? `Omgang ${runNum}` : `Run ${runNum}`;
};

const buildIdealSchedule = (
  race: Partial<Race>,
  athletes: readonly Starter[],
  lang: string,
): RaceScheduleEvent[] => {
  const runs = race.runs ?? [];
  if (runs.length === 0) {
    return buildStandardEvents(race, athletes, lang);
  }

  const tz = race.active?.timeZone || "Europe/Oslo";
  const distinctGroups = [...new Set(
    athletes.map((a) => a.group?.trim()).filter((g): g is string => Boolean(g)),
  )];
  const courseFallback = distinctGroups.length > 0
    ? distinctGroups.join(", ")
    : (race.groups ?? []).map((g) => g.name).filter(Boolean).join(", ");

  // Aggregate classes across athletes (if multiple classes exist, runs become expandable accordions).
  const byCat = new Map<string, { name: string; catKey: string; groupKey: string; count: number }>();
  for (const a of athletes) {
    const rawCat = a.cat?.trim() ?? "";
    if (!rawCat) continue;
    const existing = byCat.get(rawCat);
    if (existing) {
      existing.count += 1;
    } else {
      byCat.set(rawCat, {
        name: rawCat,
        catKey: rawCat,
        groupKey: a.group?.trim() ?? "",
        count: 1,
      });
    }
  }
  const classList = [...byCat.values()].sort((a, b) => compareClassName(a.name, b.name));
  const hasMultipleClasses = classList.length > 1;
  const classNames = classList.map((c) => c.name).join(", ");

  const sortedRuns = [...runs]
    .map((r) => {
      const startNs = r.start ? resolveLocalClockOrIsoNs(r.start, race as Race) : null;
      return { r, startNs };
    })
    .sort((a, b) => {
      if (a.startNs !== b.startNs) {
        if (a.startNs === null) return 1;
        if (b.startNs === null) return -1;
        return a.startNs < b.startNs ? -1 : 1;
      }
      return a.r.run - b.r.run;
    });

  return sortedRuns.map(({ r, startNs }) => {
    const clock = formatScheduleClock(startNs, tz) || r.start?.trim().slice(0, 5) || "";
    const durationLabel = r.durationMinutes !== undefined
      ? `${r.durationMinutes} min`
      : r.end
      ? `–${r.end.trim().slice(0, 5)}`
      : undefined;

    const subtitle = athletes.length > 0
      ? formatStarterCount(athletes.length, lang)
      : courseFallback;

    const detailLine = hasMultipleClasses
      ? classNames
      : (athletes.length > 0 ? courseFallback : undefined);

    const classes: RaceScheduleClass[] = classList.map((c) => ({
      name: c.name,
      catKey: c.catKey,
      firstStartNs: startNs,
      lastStartNs: startNs,
      firstStartClock: clock,
      lastStartClock: clock,
      starterCount: c.count,
    }));

    return {
      name: formatRunLabel(r.run, r.label, lang),
      groupKey: distinctGroups[0] ?? "",
      firstStartNs: startNs,
      lastStartNs: startNs,
      firstStartClock: clock,
      lastStartClock: clock,
      starterCount: athletes.length,
      subtitle,
      ...(detailLine ? { detailLine } : {}),
      ...(durationLabel ? { trailingLabel: durationLabel } : {}),
      classes,
      rows: hasMultipleClasses
        ? classList.map((c) => ({
          clock,
          label: c.name,
          count: c.count,
          action: { kind: "startlist", groupKey: c.groupKey, catKey: c.catKey },
        }))
        : [],
    };
  });
};

const buildSprintSchedule = (
  race: Partial<Race>,
  athletes: readonly Starter[],
  lang: string,
): RaceScheduleEvent[] => {
  const tz = race.active?.timeZone || "Europe/Oslo";
  const prologueEvents = buildStandardEvents(race, athletes, lang, {
    prefixPrologue: true,
  });

  const sprintClasses = race.sprint?.classes ?? [];
  if (sprintClasses.length === 0) {
    return prologueEvents;
  }

  // Map each class name to its distance/group so senior & junior finals stay in their own blocks.
  const catGroupCounts = new Map<string, Map<string, number>>();
  for (const a of athletes) {
    const cat = a.cat?.trim();
    const grp = a.group?.trim();
    if (!cat || !grp) continue;
    let counts = catGroupCounts.get(cat);
    if (!counts) {
      counts = new Map();
      catGroupCounts.set(cat, counts);
    }
    counts.set(grp, (counts.get(grp) ?? 0) + 1);
  }
  const groupForCat = (cat: string): string => {
    const counts = catGroupCounts.get(cat);
    if (!counts) return "";
    let best = "";
    let bestN = -1;
    for (const [grp, n] of counts) {
      if (n > bestN) {
        best = grp;
        bestN = n;
      }
    }
    return best;
  };

  interface HeatRowAcc {
    cat: string;
    classIndex: number;
    round: SprintRound;
    heatId: string;
    heatNumber: number;
    startNs: bigint | null;
    clock: string;
    entryCount: number;
  }
  interface RoundBlockAcc {
    groupKey: string;
    round: SprintRound;
    firstStartNs: bigint | null;
    lastStartNs: bigint | null;
    heats: HeatRowAcc[];
  }

  const blocks = new Map<string, RoundBlockAcc>();
  sprintClasses.forEach((sc, classIndex) => {
    const cat = sc.cat?.trim() || "—";
    const groupKey = groupForCat(cat);
    for (const heat of sc.heats ?? []) {
      const rawStart = heat.plannedStart?.trim() || heat.gun?.trim() || "";
      const startNs = rawStart ? resolveLocalClockOrIsoNs(rawStart, race as Race) : null;
      const clock = formatScheduleClock(startNs, tz) || rawStart.slice(0, 5);
      const blockKey = `${groupKey}\0${heat.round}`;
      let block = blocks.get(blockKey);
      if (!block) {
        block = {
          groupKey,
          round: heat.round,
          firstStartNs: null,
          lastStartNs: null,
          heats: [],
        };
        blocks.set(blockKey, block);
      }
      if (startNs !== null) {
        if (block.firstStartNs === null || startNs < block.firstStartNs) {
          block.firstStartNs = startNs;
        }
        if (block.lastStartNs === null || startNs > block.lastStartNs) {
          block.lastStartNs = startNs;
        }
      }
      block.heats.push({
        cat,
        classIndex,
        round: heat.round,
        heatId: heat.id,
        heatNumber: heat.number,
        startNs,
        clock,
        entryCount: heat.entries?.length ?? 0,
      });
    }
  });

  const roundEvents: Array<{ event: RaceScheduleEvent; orderRank: number }> = [];

  for (const block of blocks.values()) {
    block.heats.sort((a, b) => {
      if (a.startNs !== b.startNs) {
        if (a.startNs === null) return 1;
        if (b.startNs === null) return -1;
        return a.startNs < b.startNs ? -1 : 1;
      }
      if (a.classIndex !== b.classIndex) return a.classIndex - b.classIndex;
      return a.heatNumber - b.heatNumber;
    });

    const orderedCats: string[] = [];
    const seenCats = new Set<string>();
    for (const h of block.heats) {
      if (!seenCats.has(h.cat)) {
        seenCats.add(h.cat);
        orderedCats.push(h.cat);
      }
    }
    const multiClass = orderedCats.length > 1;
    const roundTitle = sprintRoundTitle(block.round, lang);
    const title = block.groupKey ? `${roundTitle} — ${block.groupKey}` : roundTitle;

    const firstClock = formatScheduleClock(block.firstStartNs, tz) ||
      block.heats[0]?.clock || "";
    const lastClock = formatScheduleClock(block.lastStartNs, tz) ||
      block.heats[block.heats.length - 1]?.clock || "";

    const rows: RaceScheduleSubRow[] = block.heats.map((h) => {
      const hName = sprintHeatLabel(h.round, h.heatNumber, lang);
      return {
        clock: h.clock,
        label: multiClass ? `${h.cat} — ${hName}` : hName,
        ...(h.entryCount > 0 ? { count: h.entryCount } : {}),
        action: { kind: "sprint-finals", catKey: h.cat, heatId: h.heatId },
      };
    });

    roundEvents.push({
      orderRank: SPRINT_ROUND_RANK[block.round] ?? 9,
      event: {
        name: title,
        groupKey: block.groupKey,
        firstStartNs: block.firstStartNs,
        lastStartNs: block.lastStartNs,
        firstStartClock: firstClock,
        lastStartClock: lastClock,
        starterCount: block.heats.length,
        subtitle: formatHeatCount(block.heats.length, lang),
        ...(orderedCats.length > 0 ? { detailLine: orderedCats.join(", ") } : {}),
        classes: [],
        rows,
      },
    });
  }

  const combined = [
    ...prologueEvents.map((event) => ({ event, orderRank: 0 })),
    ...roundEvents,
  ];
  combined.sort((a, b) => {
    const an = a.event.firstStartNs;
    const bn = b.event.firstStartNs;
    if (an !== bn) {
      if (an === null) return 1;
      if (bn === null) return -1;
      return an < bn ? -1 : 1;
    }
    if (a.orderRank !== b.orderRank) return a.orderRank - b.orderRank;
    return compareDistanceName(a.event.name, b.event.name);
  });

  return combined.map((x) => x.event);
};

/**
 * Builds a chronological schedule ("Tidsplan") adapted to the race competition type:
 * - `standard`: grouped by øvelse/distance (`group`), expanding to first start per class (`cat`)
 * - `ideal`: chronological runs (`Omgang 1`, `Omgang 2`, …), expanding to classes when >1 class
 * - `sprint`: chronological Prologue blocks + Quarterfinals / Semifinals / Final heat blocks
 */
export const buildRaceSchedule = (
  race: Partial<Race>,
  athletes: readonly Starter[],
  lang = "nb",
): RaceScheduleEvent[] => {
  switch (race.competition) {
    case "ideal":
      return buildIdealSchedule(race, athletes, lang);
    case "sprint":
      return buildSprintSchedule(race, athletes, lang);
    default: {
      const standard = buildStandardEvents(race, athletes, lang);
      if (standard.length > 0) return standard;
      if ((race.runs?.length ?? 0) > 0) {
        return buildIdealSchedule(race, athletes, lang);
      }
      return [];
    }
  }
};
