import { sprintFinishOrderSnapshot } from "./sprint_finish_order.ts";
import type { Race, Starter } from "../types.ts";
import type { SprintConfig, SprintHeat } from "./sprint_types.ts";
import { resolveLocalClockOrIsoNs } from "./ideal.ts";

const fail = (message: string): never => { throw new Error(`Sprint: ${message}`); };
const object = (v: unknown, label: string): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : fail(`${label} must be an object`);
const text = (v: unknown, label: string): string => typeof v === "string" && v.trim() && v.length <= 160 ? v.trim() : fail(`${label} is required`);
const integer = (v: unknown, max: number, label: string): number =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0 && v <= max ? v : fail(`invalid ${label}`);
const keys = (o: Record<string, unknown>, allowed: string[], label: string) => {
  for (const key of Object.keys(o)) if (!allowed.includes(key)) fail(`unknown ${label}.${key}`);
};

/** Shared API/CLI validation. No implicit athlete creation or name-based reassignment. */
export function parseSprintConfig(value: unknown, race: Race, athletes?: readonly Starter[]): SprintConfig {
  const root = object(value, "config");
  keys(root, ["classes"], "config");
  if (!Array.isArray(root.classes) || root.classes.length > 100) fail("classes must be an array (max 100)");
  const ids = new Set<string>(), cats = new Set<string>();
  const byId = athletes && new Map(athletes.map(a => [a.id, a]));
  const time = (v: unknown, label: string): [string, bigint] => {
    const s = text(v, label), ns = resolveLocalClockOrIsoNs(s, race);
    if (ns === null) fail(`invalid ${label}`);
    const from = Temporal.ZonedDateTime.from(String(race.active.from)).epochNanoseconds;
    const until = Temporal.ZonedDateTime.from(String(race.active.until)).epochNanoseconds;
    if (ns! < from || ns! > until) fail(`${label} outside race dates`);
    return [s, ns!];
  };
  const classes = (root.classes as unknown[]).map(raw => {
    const c = object(raw, "class"); keys(c, ["cat", "prologueEnd", "heats"], "class");
    const cat = text(c.cat, "class name");
    if (cats.has(cat)) fail(`duplicate class ${cat}`); cats.add(cat);
    if (byId && !athletes!.some(a => a.cat === cat)) fail(`unknown class ${cat}`);
    const [prologueEnd, cutoff] = time(c.prologueEnd, `${cat} prologue end`);
    if (!Array.isArray(c.heats) || c.heats.length > 8) fail(`${cat}: at most 8 heats`);
    const memberships = new Set<string>(), roundNumbers = new Set<string>();
    const heats = (c.heats as unknown[]).map(rawHeat => {
      const h = object(rawHeat, "heat");
      keys(h, ["id", "round", "number", "plannedStart", "end", "gun", "gunEstimated", "gunEventId", "entries"], "heat");
      const id = text(h.id, "heat id");
      if (ids.has(id)) fail(`duplicate heat id ${id}`); ids.add(id);
      if (h.round !== "quarterfinal" && h.round !== "semifinal" && h.round !== "final") fail(`invalid round in ${id}`);
      const round = h.round as SprintHeat["round"];
      const number = integer(h.number, round === "quarterfinal" ? 5 : round === "semifinal" ? 2 : 1, "heat number");
      const roundKey = `${round}:${number}`;
      if (roundNumbers.has(roundKey)) fail(`duplicate ${roundKey}`); roundNumbers.add(roundKey);
      const [plannedStart, planned] = time(h.plannedStart, `${id} scheduled start`);
      const [end, endNs] = time(h.end, `${id} end`);
      if (planned < cutoff || endNs <= planned) fail(`${id}: end must follow start, after prologue`);
      const gun = h.gun === undefined || h.gun === "" ? undefined : time(h.gun, `${id} gun`);
      if (gun && (gun[1] < cutoff || gun[1] >= endNs)) fail(`${id}: gun outside heat window`);
      if (h.gunEstimated !== undefined && typeof h.gunEstimated !== "boolean") fail(`${id}: invalid estimated-start flag`);
      if (h.gunEstimated && !gun) fail(`${id}: estimated start requires gun time`);
      if (h.gunEventId !== undefined && !gun) fail(`${id}: pulse reference requires gun time`);
      if (!Array.isArray(h.entries) || h.entries.length > 6) fail(`${id}: at most 6 entries`);
      const bibs = new Set<number>(), places = new Set<number>();
      const entries = (h.entries as unknown[]).map(rawEntry => {
        const e = object(rawEntry, "entry"); keys(e, ["athleteId", "bib", "place", "status", "qualification"], "entry");
        const athleteId = text(e.athleteId, "athlete id"), bib = integer(e.bib, 999999, "bib");
        if (byId && byId.get(athleteId)?.cat !== cat) fail(`${id}: athlete ${athleteId} does not belong to ${cat}`);
        const key = `${round}:${athleteId}`;
        if (memberships.has(key)) fail(`${id}: athlete ${athleteId} occurs twice in ${round}`); memberships.add(key);
        if (bibs.has(bib)) fail(`${id}: duplicate bib ${bib}`); bibs.add(bib);
        const place = e.place === undefined ? undefined : integer(e.place, 6, "place");
        if (place && places.has(place)) fail(`${id}: duplicate place ${place}`); if (place) places.add(place);
        if (e.status !== undefined && !["DNS", "DNF", "DSQ"].includes(String(e.status))) fail(`${id}: invalid status`);
        if (place && e.status) fail(`${id}: a non-finisher cannot have a place`);
        if (e.qualification !== undefined && e.qualification !== false && e.qualification !== "Q" && e.qualification !== "q") fail(`${id}: invalid qualification`);
        if (e.qualification !== undefined && round === "final") fail(`${id}: final has no next round`);
        if (e.qualification && e.status) fail(`${id}: a non-finisher cannot qualify`);
        return { athleteId, bib, ...(place ? { place } : {}), ...(e.status ? { status: e.status as "DNS" | "DNF" | "DSQ" } : {}),
          ...(e.qualification !== undefined ? { qualification: e.qualification as "Q" | "q" | false } : {}) };
      });
      return { id, round, number, plannedStart, end, entries,
        ...(gun ? { gun: gun[0] } : {}), ...(h.gunEstimated ? { gunEstimated: true } : {}), ...(h.gunEventId ? { gunEventId: text(h.gunEventId, "pulse id") } : {}) };
    });
    // An athlete cannot be racing two independent heats at once.
    for (let i = 0; i < heats.length; i++) for (const b of heats.slice(i + 1)) {
      const a = heats[i];
      if (!a.entries.some(e => b.entries.some(x => e.athleteId === x.athleteId))) continue;
      const aStart = resolveLocalClockOrIsoNs(a.gun ?? a.plannedStart, race)!;
      const bStart = resolveLocalClockOrIsoNs(b.gun ?? b.plannedStart, race)!;
      if (aStart < resolveLocalClockOrIsoNs(b.end, race)! && bStart < resolveLocalClockOrIsoNs(a.end, race)!) fail(`${a.id}/${b.id}: overlapping athlete windows`);
    }
    return { cat, prologueEnd, heats };
  });
  return { classes };
}

export function validateSprintRace(race: Race, athletes?: readonly Starter[]): void {
  if (race.competition !== "sprint") return;
  if (race.startType === "mass" || race.runs?.length) fail("use individual prologue and sprint heats, not summed runs");
  if (race.sprint) race.sprint = parseSprintConfig(race.sprint, race, athletes);
}

/** Patch one clock, preserving the capture-window length through delays/restarts. */
export function updateSprintHeatStart(race: Race, value: unknown): SprintConfig {
  const request = object(value, "heat start");
  keys(request, ["heatId", "gun", "expectedGun"], "heat start");
  if (race.competition !== "sprint" || !race.sprint) fail("sprint heat start required");
  const config = structuredClone(race.sprint!);
  const heat = config.classes.flatMap(c => c.heats).find(h => h.id === request.heatId);
  if (!heat) fail("heat not found");
  const current = heat!.gun ?? null;
  if (current !== request.expectedGun && current !== request.gun) fail("start time changed; reload before correcting it");
  if (request.gun !== null && (typeof request.gun !== "string" || !request.gun.trim())) fail("enter a shared start time or null to clear it");
  const gun = request.gun as string | null;
  delete heat!.gunEstimated;
  if (gun === current) return parseSprintConfig(config, race);
  const oldStart = resolveLocalClockOrIsoNs(current ?? heat!.plannedStart, race);
  const nextStart = resolveLocalClockOrIsoNs(gun ?? heat!.plannedStart, race);
  const oldEnd = resolveLocalClockOrIsoNs(heat!.end, race);
  if (oldStart === null || nextStart === null || oldEnd === null) fail("invalid heat time");
  const end = Temporal.Instant.fromEpochNanoseconds(oldEnd! + nextStart! - oldStart!).toZonedDateTimeISO(race.active.timeZone || "Europe/Oslo");
  const date = Temporal.ZonedDateTime.from(String(race.active.from)).toPlainDate().toString();
  heat!.end = end.toPlainDate().toString() === date ? end.toPlainTime().toString() : end.toString();
  if (gun === null) delete heat!.gun;
  else heat!.gun = gun;
  delete heat!.gunEventId;
  return parseSprintConfig(config, race);
}


/** Patch only this athlete's override. Null restores live automatic qualification. */
export function updateSprintQualification(race: Race, value: unknown): SprintConfig {
  const request = object(value, "qualification");
  keys(request, ["heatId", "athleteId", "qualification", "expectedQualification"], "qualification");
  if (race.competition !== "sprint" || !race.sprint) fail("race is not configured for sprint");
  const heatId = text(request.heatId, "heat id"), athleteId = text(request.athleteId, "athlete id");
  for (const key of ["qualification", "expectedQualification"]) {
    if (![null, false, "Q", "q"].includes(request[key] as null | false | string)) fail(`invalid ${key}`);
  }
  const config = structuredClone(race.sprint!);
  const heat = config.classes.flatMap(c => c.heats).find(h => h.id === heatId);
  if (!heat || heat.round === "final") fail("select a quarterfinal or semifinal");
  const entry = heat!.entries.find(e => e.athleteId === athleteId);
  if (!entry) fail("athlete is not in this heat");
  const current = entry!.qualification ?? null;
  if (current !== request.expectedQualification && current !== request.qualification) fail("qualification changed; reload before correcting it");
  if (request.qualification === null) delete entry!.qualification;
  else entry!.qualification = request.qualification as "Q" | "q" | false;
  return parseSprintConfig(config, race);
}

/** Save a whole reviewed order, or restore automatic ranking with places: null.
 * Only places are changed. A retry is safe; an intervening roster/status/order edit is rejected.
 */
export function updateSprintFinishOrder(race: Race, value: unknown): SprintConfig {
  const request = object(value, "finish order");
  keys(request, ["heatId", "places", "expectedEntries"], "finish order");
  if (race.competition !== "sprint" || !race.sprint) fail("race is not configured for sprint");
  const heatId = text(request.heatId, "heat id");
  const config = structuredClone(race.sprint!);
  const heat = config.classes.flatMap(c => c.heats).find(h => h.id === heatId);
  if (!heat) fail("heat not found");
  const current = sprintFinishOrderSnapshot(heat!);
  if (!Array.isArray(request.expectedEntries) || request.expectedEntries.length !== current.length) fail("heat roster changed; reload before correcting it");
  const expected = (request.expectedEntries as unknown[]).map(raw => {
    const e = object(raw, "expected entry");
    keys(e, ["athleteId", "bib", "status", "place"], "expected entry");
    if (e.status !== null && !["DNS", "DNF", "DSQ"].includes(String(e.status))) fail("invalid expected status");
    return { athleteId: text(e.athleteId, "athlete id"), bib: integer(e.bib, 999999, "bib"),
      status: e.status, place: e.place === null ? null : integer(e.place, 6, "expected place") };
  }).sort((a, b) => a.athleteId.localeCompare(b.athleteId));
  if (expected.some((e, i) => e.athleteId !== current[i].athleteId || e.bib !== current[i].bib || e.status !== current[i].status)) fail("heat roster or status changed; reload before correcting it");

  const places = new Map<string, number | null>();
  if (request.places === null) {
    for (const entry of current) places.set(entry.athleteId, null);
  } else {
    if (!Array.isArray(request.places) || request.places.length !== current.length) fail("include every athlete in the heat");
    for (const raw of request.places as unknown[]) {
      const e = object(raw, "finish place");
      keys(e, ["athleteId", "place"], "finish place");
      const athleteId = text(e.athleteId, "athlete id"), entry = current.find(e => e.athleteId === athleteId);
      if (!entry || places.has(athleteId)) fail("unknown or duplicate athlete in finish order");
      const place = e.place === null ? null : integer(e.place, current.length, "place");
      if (entry!.status && place !== null) fail("a non-finisher cannot have a place");
      if (!entry!.status && place === null) fail("enter a place for every finisher");
      places.set(athleteId, place);
    }
    const ordered = [...places.values()].filter((p): p is number => p !== null).sort((a, b) => a - b);
    if (!ordered.length || ordered.some((p, i) => p !== i + 1)) fail("finish places must be unique and consecutive from 1");
  }
  const unchanged = current.every((e, i) => e.place === expected[i].place);
  const alreadySaved = current.every(e => e.place === places.get(e.athleteId));
  if (!unchanged && !alreadySaved) fail("finish order changed; reload before correcting it");
  for (const entry of heat!.entries) {
    const place = places.get(entry.athleteId)!;
    if (place === null) delete entry.place;
    else entry.place = place;
  }
  return parseSprintConfig(config, race);
}

/** Move a planned start. An unstarted heat keeps its capture-window duration;
 * a heat with a recorded gun keeps its actual clock and finish window unchanged.
 */
export function updateSprintHeatSchedule(race: Race, value: unknown): SprintConfig {
  const request = object(value, "heat schedule");
  keys(request, ["heatId", "plannedStart", "expectedPlannedStart"], "heat schedule");
  if (race.competition !== "sprint" || !race.sprint) fail("race is not configured for sprint");
  const heatId = text(request.heatId, "heat id");
  const plannedStart = text(request.plannedStart, "planned start");
  const expected = text(request.expectedPlannedStart, "expected planned start");
  const config = structuredClone(race.sprint!);
  const heat = config.classes.flatMap(c => c.heats).find(h => h.id === heatId);
  if (!heat) fail("heat not found");
  if (heat!.plannedStart !== expected && heat!.plannedStart !== plannedStart) fail("planned start changed; reload before correcting it");
  if (heat!.plannedStart === plannedStart) return parseSprintConfig(config, race);
  if (!heat!.gun) {
    const oldStart = resolveLocalClockOrIsoNs(heat!.plannedStart, race);
    const nextStart = resolveLocalClockOrIsoNs(plannedStart, race);
    const oldEnd = resolveLocalClockOrIsoNs(heat!.end, race);
    if (oldStart === null || nextStart === null || oldEnd === null) fail("invalid planned start");
    const end = Temporal.Instant.fromEpochNanoseconds(oldEnd! + nextStart! - oldStart!).toZonedDateTimeISO(race.active.timeZone || "Europe/Oslo");
    const date = Temporal.ZonedDateTime.from(String(race.active.from)).toPlainDate().toString();
    heat!.end = end.toPlainDate().toString() === date ? end.toPlainTime().toString() : end.toString();
  }
  heat!.plannedStart = plannedStart;
  return parseSprintConfig(config, race);
}
