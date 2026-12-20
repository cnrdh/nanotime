import type { Race, Starter } from "../types.ts";
import type { RaceResultRecord } from "../storage/types.ts";
import type { ReducedRaceState, ReduceRaceStateParams } from "./reduce_race.ts";
import type { SprintHeat, SprintRound } from "./sprint_types.ts";
import type { TimeSignalEvent } from "./signal_event.ts";
import { resolveGateChannel } from "./signal_event.ts";
import { resolveLocalClockOrIsoNs } from "./ideal.ts";
import { raceResolution, truncateNsToResolution } from "../../app/helpers/duration.ts";

export interface SprintRow {
  athlete: Starter;
  result: RaceResultRecord | null;
  place: number | null;
  status: string;
  qualification?: "Q" | "q";
  qualificationSource?: "automatic" | "operator";
}
export interface SprintHeatResult {
  heat: SprintHeat;
  gunNs: bigint | null;
  rows: SprintRow[];
  issues: string[];
  complete: boolean;
}
export interface SprintQualification {
  round: SprintRound | "prologue";
  ready: boolean;
  automatic: string[];
  luckyLosers: string[];
  issues: string[];
}
export interface SprintClassResult {
  cat: string;
  heats: SprintHeatResult[];
  qualifications: SprintQualification[];
}
export interface SprintState { classes: SprintClassResult[] }

type Reducer = (params: ReduceRaceStateParams) => ReducedRaceState;
const terminal = (row: SprintRow) => row.place !== null || ["DNS", "DNF", "DSQ", "LPD"].includes(row.status);
const timed = (row: SprintRow) => row.result?.status === "FIN" && row.result.usedNs !== null;

/** Rank at the race's published precision. A photo-finish order must be reviewed explicitly. */
export function rankSprintRows(rows: SprintRow[], race: Race, heat?: SprintHeat): void {
  const finished = rows.filter(r => timed(r) || heat?.entries.some(e => e.athleteId === r.athlete.id && e.place));
  const reviewed = heat?.entries.some(e => e.place !== undefined);
  if (reviewed) {
    for (const row of finished) row.place = heat!.entries.find(e => e.athleteId === row.athlete.id)?.place ?? null;
  } else {
    const resolution = raceResolution(race);
    finished.sort((a, b) => {
      const an = truncateNsToResolution(a.result!.usedNs!, resolution), bn = truncateNsToResolution(b.result!.usedNs!, resolution);
      return an < bn ? -1 : an > bn ? 1 : a.athlete.id.localeCompare(b.athlete.id);
    });
    let previous: bigint | undefined, place = 0;
    finished.forEach((row, i) => {
      const value = truncateNsToResolution(row.result!.usedNs!, resolution);
      if (value !== previous) place = i + 1;
      row.place = place; previous = value;
    });
  }
  rows.sort((a, b) => (a.place ?? 999) - (b.place ?? 999) || (a.athlete.bib ?? 0) - (b.athlete.bib ?? 0));
}

/**
 * NSF Langrenn 2025 §325.4.2.5, alternative 1 (timed heats), printed p. 103:
 * top two per heat plus the two fastest third/fourth places, in both rounds.
 * Both time qualifiers may come from the same heat. Alternative 2 (untimed)
 * has different advancement rules and is not implemented here.
 * No roster mutation: candidates are reviewed before populating the next round.
 */
export function qualifySprintRound(heats: SprintHeatResult[], round: "quarterfinal" | "semifinal", race: Race): SprintQualification {
  const selected = heats.filter(h => h.heat.round === round);
  const issues: string[] = [];
  if (selected.length !== (round === "quarterfinal" ? 5 : 2)) issues.push("incomplete-round");
  if (selected.some(h => !h.complete)) issues.push("incomplete-heat");
  for (const h of selected) {
    const places = h.rows.flatMap(r => r.place === null ? [] : [r.place]);
    if (new Set(places).size !== places.length) issues.push(`finish-order:${h.heat.id}`);
  }
  // Recompute from scratch: late reads, voids and reviewed order can retract a qualifier.
  const overrides = new Map(selected.flatMap(h => h.heat.entries.map(e => [e.athleteId, e.qualification] as const)));
  const eligible = (row: SprintRow) => !["DNS", "DNF", "DSQ", "LPD"].includes(row.status);
  const rows = selected.flatMap(h => h.rows);
  for (const row of rows) {
    delete row.qualification;
    delete row.qualificationSource;
    const override = overrides.get(row.athlete.id);
    if (override !== undefined) {
      row.qualificationSource = "operator";
      if (override && eligible(row)) row.qualification = override;
    }
  }
  for (const h of selected) {
    const leaders = h.rows.filter(r => eligible(r) && (r.place === 1 || r.place === 2));
    for (const row of leaders) {
      // A tie crossing second place needs an operator; never break it by bib/array order.
      const tiedAtBoundary = leaders.filter(r => r.place! <= row.place!).length > 2;
      if (!tiedAtBoundary && overrides.get(row.athlete.id) === undefined) {
        row.qualification = "Q";
        row.qualificationSource = "automatic";
      }
    }
    const directCount = h.rows.filter(r => r.qualification === "Q").length;
    if (directCount !== 2) issues.push(`direct-count:${h.heat.id}`);
    if (directCount > 2) issues.push(`too-many-direct:${h.heat.id}`);
  }
  const candidates = rows.filter(r => eligible(r) && (r.place === 3 || r.place === 4) && overrides.get(r.athlete.id) === undefined);
  if (candidates.some(r => !timed(r))) issues.push("missing-lucky-loser-time");
  const resolution = raceResolution(race);
  const measured = candidates.filter(timed).sort((a, b) => {
    const an = a.result!.usedNs!, bn = b.result!.usedNs!;
    return an < bn ? -1 : an > bn ? 1 : a.athlete.id.localeCompare(b.athlete.id);
  });
  // Pinned time qualifiers occupy a slot. Excluded racers do not block the next candidate.
  const pinned = rows.filter(r => r.qualification === "q").length;
  const slots = Math.max(0, 2 - pinned);
  let available = slots;
  if (slots > 0 && measured.length > slots &&
    truncateNsToResolution(measured[slots - 1].result!.usedNs!, resolution) === truncateNsToResolution(measured[slots].result!.usedNs!, resolution)) {
    issues.push("lucky-loser-tie");
    const boundary = truncateNsToResolution(measured[slots - 1].result!.usedNs!, resolution);
    available = measured.findIndex(r => truncateNsToResolution(r.result!.usedNs!, resolution) === boundary);
  }
  for (const row of measured.slice(0, available)) {
    row.qualification = "q";
    row.qualificationSource = "automatic";
  }
  const automatic = rows.filter(r => r.qualification === "Q").map(r => r.athlete.id);
  const luckyLosers = rows.filter(r => r.qualification === "q").sort((a, b) => {
    const an = a.result?.usedNs, bn = b.result?.usedNs;
    return an == null ? bn == null ? 0 : 1 : bn == null ? -1 : an < bn ? -1 : an > bn ? 1 : 0;
  }).map(r => r.athlete.id);
  if (luckyLosers.length < 2) issues.push("missing-lucky-losers");
  if (pinned > 2) issues.push("too-many-lucky-losers");
  return { round, ready: issues.length === 0, automatic, luckyLosers, issues };
}

/** Keep the existing map as prologue results. Heat results are a separate namespace. */
export function reduceSprintRace(params: ReduceRaceStateParams, reduce: Reducer): ReducedRaceState {
  const { race, initialStarters, events } = params;
  const standard: Race = { ...race, competition: "standard", startType: "individual", runs: undefined };
  const base = reduce({ ...params, race: standard });
  const classes: SprintClassResult[] = [];
  for (const config of race.sprint?.classes ?? []) {
    const cutoff = resolveLocalClockOrIsoNs(config.prologueEnd, race)!;
    // Tag/flag decisions and their voids remain global; all competitors remain visible to ambiguity checks.
    const prologue = reduce({ ...params, race: standard, events: events.filter(e => e.op === "tag" || e.op === "flag" || e.op === "void" || e.ns < cutoff) });
    const classAthletes = prologue.athletes.filter(a => a.cat === config.cat);
    const ids = new Set(classAthletes.map(a => a.id));
    for (const key of ["athletesById", "resultsByAthleteId", "auditSignalsByAthleteId", "activeSignalCountByAthleteId", "startSignalByAthleteId"] as const) {
      for (const id of ids) {
        // All maps share the athlete key; each value keeps its original map type.
        base[key].delete(id);
        const value = prologue[key].get(id);
        if (value !== undefined) (base[key] as Map<string, unknown>).set(id, value);
      }
    }
    base.liveEvents = base.liveEvents.filter(e => !ids.has(e.athlete.id));
    base.liveEvents.push(...prologue.liveEvents.filter(e => ids.has(e.athlete.id)));
    for (const id of ids) {
      base.touchedAthleteIds.delete(id);
      if (prologue.touchedAthleteIds.has(id)) base.touchedAthleteIds.add(id);
    }
    for (const [eventId, id] of base.matchedPhotocellByEventId) if (ids.has(id)) base.matchedPhotocellByEventId.delete(eventId);
    for (const [eventId, id] of prologue.matchedPhotocellByEventId) if (ids.has(id)) base.matchedPhotocellByEventId.set(eventId, id);
    const prologueRows: SprintRow[] = classAthletes.map(athlete => ({ athlete, result: prologue.resultsByAthleteId.get(athlete.id) ?? null, place: null, status: prologue.resultsByAthleteId.get(athlete.id)?.status ?? "UNKNOWN" }));
    rankSprintRows(prologueRows, race);
    const prologueIssues: string[] = [];
    if (prologueRows.some(r => !terminal(r))) prologueIssues.push("incomplete-prologue");
    const finishers = prologueRows.filter(timed);
    if (finishers.length > 30 && finishers[29].place === finishers[30].place) prologueIssues.push("prologue-cutoff-tie");
    const qualifications: SprintQualification[] = [{ round: "prologue", ready: prologueIssues.length === 0,
      automatic: prologueIssues.length ? [] : finishers.slice(0, 30).map(r => r.athlete.id), luckyLosers: [], issues: prologueIssues }];
    const heats: SprintHeatResult[] = config.heats.map(heat => {
      const issues: string[] = [];
      let gunNs = heat.gun ? resolveLocalClockOrIsoNs(heat.gun, race) : null;
      const pulse = heat.gunEventId ? base.signalLog.find(e => e.id === heat.gunEventId) : undefined;
      if (heat.gunEventId && (!pulse || base.voidedTargets.has(heat.gunEventId) || pulse.ns !== gunNs ||
        !(pulse.op === "start" && !pulse.tag && !pulse.athleteId && pulse.bib === undefined || pulse.op === "gate" && resolveGateChannel(pulse).gate === "start" && ["trigger", "closed"].includes(resolveGateChannel(pulse).state ?? "")))) {
        issues.push("invalid-gun-pulse"); gunNs = null;
      }
      if (gunNs === null) issues.push("missing-gun");
      if (heat.gunEstimated) issues.push("estimated-gun");
      if (heat.entries.length !== 6) issues.push("incomplete-roster");
      const roster = heat.entries.flatMap(entry => {
        const original = classAthletes.find(a => a.id === entry.athleteId);
        if (!original) { issues.push(`unknown-athlete:${entry.athleteId}`); return []; }
        // Prologue guesses are carried by identity, but are not re-guessed from a simultaneous start.
        return [{ ...original, bib: entry.bib, start: undefined, finish: undefined, status: entry.status, tagGuesses: undefined, startplanned: "" }];
      });
      const end = resolveLocalClockOrIsoNs(heat.end, race)!;
      const heatEvents: TimeSignalEvent[] = gunNs === null ? [] : events.filter(e =>
        e.op === "void" || (e.ns >= gunNs! && e.ns < end && (e.op === "pass" || e.op === "gate")));
      if (gunNs !== null) for (const a of roster) heatEvents.push({ v: 0, op: "start", id: `sprint:${heat.id}:${a.id}`, ns: gunNs,
        src: pulse ? "gate" : "operator", ...(pulse?.device ? { device: pulse.device } : {}), athleteId: a.id });
      const heatState = gunNs === null ? null : reduce({ ...params, initialStarters: roster, events: heatEvents,
        race: { ...standard, startType: "mass", timing: { ...race.timing, guessTagsFromStartGate: false },
          runs: [{ run: 1, start: heat.gun!, end: heat.end }] }, gateOptions: { ...params.gateOptions, stationSerials: [] } });
      const rows: SprintRow[] = roster.map(athlete => {
        const result = heatState?.resultsByAthleteId.get(athlete.id) ?? null;
        const original = classAthletes.find(a => a.id === athlete.id)!;
        return { athlete: { ...athlete, tagGuesses: original.tagGuesses }, result, place: null,
          status: athlete.status ?? result?.status ?? "UNKNOWN" };
      });
      rankSprintRows(rows, race, heat);
      const hasManualOrder = heat.entries.some(e => e.place !== undefined);
      if (hasManualOrder && rows.some(r => timed(r) && r.place === null)) issues.push("incomplete-finish-order");
      const places = rows.flatMap(r => r.place === null ? [] : [r.place]);
      if (new Set(places).size === places.length && places.some((p, i) => p !== i + 1)) issues.push("finish-order-gap");
      if (!hasManualOrder && heat.round === "final" && new Set(places).size !== places.length) issues.push("photo-finish-tie");
      // Stage-labelled feed, while the normal result map continues to expose the prologue.
      if (heatState) base.liveEvents.push(...heatState.liveEvents.map(e => ({ ...e, eventId: `${heat.id}:${e.eventId}`,
        station: { ...e.station, name: `${heat.round} ${heat.number} · ${e.station.name}` } })));
      return { heat, gunNs, rows, issues, complete: !issues.length && rows.every(terminal) };
    });
    qualifications.push(qualifySprintRound(heats, "quarterfinal", race), qualifySprintRound(heats, "semifinal", race));
    classes.push({ cat: config.cat, heats, qualifications });
  }
  base.athletes = initialStarters.flatMap(a => base.athletesById.get(a.id) ?? []).sort((a, b) => (a.bib ?? 0) - (b.bib ?? 0));
  base.liveEvents.sort((a, b) => BigInt(a.ns) < BigInt(b.ns) ? -1 : BigInt(a.ns) > BigInt(b.ns) ? 1 : a.eventId.localeCompare(b.eventId));
  return { ...base, sprint: { classes } };
}
