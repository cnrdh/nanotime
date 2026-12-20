import "../helpers/temporal_polyfill.ts";
import { raceResolution, truncateNsToResolution } from "../../app/helpers/duration.ts";
import type { TimeSignal } from "../kv/time_signal.ts";
import type { Group, Race, Starter } from "../types.ts";
import { computeAthleteResult, computePlannedStartNs, isSignalWithinRaceDates } from "./engine.ts";
import { resolveLocalClockOrIsoNs } from "./ideal.ts";
import { reduceRaceState, type ReducedRaceState } from "./reduce_race.ts";
import { signalDevice, type TimeSignalEvent } from "./signal_event.ts";

const SECOND = 1_000_000_000n;
const START_GUARD = 3n * SECOND;
const norm = (s: string) => s.replace(/^emit:/, "").split(":")[0];
const cmp = (a: bigint, b: bigint) => a < b ? -1 : a > b ? 1 : 0;
const abs = (n: bigint) => n < 0n ? -n : n;
const median = (a: bigint[]) => [...a].sort(cmp)[Math.floor(a.length / 2)];
const min = (...a: bigint[]) => a.reduce((x, y) => x < y ? x : y);
const max = (...a: bigint[]) => a.reduce((x, y) => x > y ? x : y);
// Provisional links are not confirmed ownership or independent calibration evidence.
const tagsOf = (a: Starter) => {
  const guessed = new Set(a.tagGuesses?.filter(g => g.applied).map(g => g.tag) ?? []);
  return [...new Set([...(a.tags ?? []), a.tag1, a.tag2].filter(Boolean).map(String))].filter(tag => !guessed.has(tag));
};
const nameOf = (a: Starter) => `${a.gn} ${a.fn}`.trim();
// Keep persisted placeholder IDs stable across the command rename.
export const racingChipId = (raceId: string, tag: string) => `unknown-${raceId}-${tag}`;
export const elapsedClock = (ns: bigint | null) => {
  if (ns === null) return null;
  const ms = ns / 1_000_000n;
  return `${String(ms / 3_600_000n).padStart(2, "0")}:${String(ms / 60_000n % 60n).padStart(2, "0")}:${String(ms / 1000n % 60n).padStart(2, "0")}.${String(ms % 1000n).padStart(3, "0")}`;
};
const timestamp = (ns: bigint, race: Race) => Temporal.Instant.fromEpochNanoseconds(ns)
  .toZonedDateTimeISO(race.active.timeZone || "Europe/Oslo").toString({ timeZoneName: "never", fractionalSecondDigits: 3 });

export interface RacingChipOptions {
  /** Explicit operator class selection, never a restriction on collision checks. */
  className?: string;
  /** Maximum per-checkpoint difference for likely chips on one bearer (default 50 ms). */
  fingerprintMs?: number;
  /** Explicit operator start for exactly one tag. */
  start?: { tag: string; value: string };
}
export interface StartCollision {
  athleteId: string; bib: number | null; name: string;
  start: string; source: string; deltaMs: number;
}
export interface RacingChipHypothesis {
  className: string; classGender: string; group: string; peers: number;
  startNs: string; start: string; startFrom: string; startUntil: string;
  startSource: "gate+chip" | "gate-inferred" | "chip" | "estimated" | "operator";
  startEventId: string | null; startReceiver: string | null;
  finishNs: string; finish: string; elapsedNs: string; elapsed: string;
  classRange: { minimum: string; maximum: string };
  passes: { name: string; time: string; ns: string; receiver: string }[];
  collisions: StartCollision[];
  reasons: string[];
}
export interface CourseEvidence {
  tag: string;
  group: string;
  intermediateCount: number;
  checkpointCount: number;
  firstPass: string;
  finish: string;
  /** Observed first split to finish; this is NOT a claimed race elapsed time. */
  observedDuration: string;
  pace: "supported" | "unverified" | "outside-reference-range";
  plausibleClasses: string[];
  passes: RacingChipHypothesis["passes"];
}
export interface BearerMatch {
  athleteId: string; bib: number | null; name: string;
  source: "registered-fingerprint" | "start-proximity";
  supported: boolean;
  tag?: string;
}
export interface BearerEvidence {
  status: "unmatched" | "possible" | "matched" | "existing";
  searched: string[];
  matches: BearerMatch[];
}
export interface RacingChipCandidate {
  tag: string; tags: string[]; name: string; athleteId: string;
  fingerprint: { tag: string; maxCheckpointDiffMs: number; startDiffMs: number | null }[];
  racing: { detected: boolean; readCount: number; stationCount: number; courses: CourseEvidence[] };
  bearer: BearerEvidence;
  /** Admission status only; never used to decide whether a racing chip is listed. */
  status: "ready" | "review" | "excluded" | "existing";
  reasons: string[]; hypotheses: RacingChipHypothesis[];
  selected: RacingChipHypothesis | null;
  rank: number | null;
  otherTags: string[];
  knownBearerMatches: { athleteId: string; bib: number | null; name: string; tag: string; maxCheckpointDiffMs: number }[];
}
export interface RacingChipReport {
  raceId: string; raceName: string; timeZone: string;
  unassignedTags: number; profiles: number;
  candidates: RacingChipCandidate[];
}
interface Profile {
  cat: string; classGender: string; group: Group; peers: number;
  from: bigint; until: bigint;
  low: bigint; high: bigint;
  legs: { low: bigint; high: bigint; typical: bigint }[];
}
interface Anchor { ns: bigint; from: bigint; until: bigint; source: RacingChipHypothesis["startSource"]; event?: TimeSignalEvent; }

function profilesFor(race: Race, state: ReducedRaceState): Profile[] {
  const profiles: Profile[] = [];
  for (const group0 of race.groups ?? []) {
    const group = { ...group0, timers: group0.timers?.filter(t => t.role !== "start") };
    if (!group.timers || group.timers.length < 2 || group.timers.at(-1)?.role !== "finish" || !group.timers.some(t => t.role === "pass")) continue;
    for (const cat of new Set(state.athletes.filter(a => a.group === group.name && !a.unknownBib).map(a => a.cat))) {
      const starters = state.athletes.filter(a => a.cat === cat && a.group === group.name && !a.unknownBib);
      const starts = starters.map(a => computePlannedStartNs(race, a)).filter((n): n is bigint => n !== null).sort(cmp);
      if (!starts.length) continue;
      const peers = starters.filter(a => !a.tagGuesses?.some(g => g.applied)).map(a => state.resultsByAthleteId.get(a.id)!).filter(r =>
        r?.status === "FIN" && r.usedNs !== null && r.usedNs > 0n && r.startNs !== null &&
        r.passes.length === group.timers!.length && r.passes.every(p => p.ns !== undefined)
      );
      if (!peers.length) continue;
      const gaps = starts.slice(1).map((n, i) => n - starts[i]).filter(n => n > 0n);
      const padding = gaps.length ? min(60n * SECOND, max(10n * SECOND, median(gaps))) : 30n * SECOND;
      const legs = group.timers.map((_, i) => {
        const values = peers.map(r => r.passes[i].ns! - (i ? r.passes[i - 1].ns! : r.startNs!));
        return { low: min(...values) * 65n / 100n, high: max(...values) * 175n / 100n, typical: median(values) };
      });
      if (legs.some(l => l.low <= 0n)) continue;
      const classGenders = [...new Set(starters.map(a => a.gender).filter(Boolean))];
      const classGender = classGenders.length === 1 ? classGenders[0] : race.categories.find(c => c.name === cat)?.gender ?? "";
      profiles.push({ cat, classGender, group, peers: peers.length, from: starts[0] - padding, until: starts.at(-1)! + padding,
        low: min(...peers.map(r => r.usedNs!)) * 75n / 100n,
        high: max(...peers.map(r => r.usedNs!)) * 150n / 100n, legs });
    }
  }
  return profiles;
}

/** Stage 1 uses the course trace, independently of scheduled starts or identity. */
function courseEvidence(race: Race, tag: string, reads: TimeSignal[], profiles: Profile[]): CourseEvidence[] {
  const evidence = new Map<string, CourseEvidence>();
  for (const original of race.groups ?? []) {
    const group = { ...original, timers: original.timers?.filter(t => t.role !== "start") };
    if (!group.timers || group.timers.length < 2 || group.timers.at(-1)?.role !== "finish" || !group.timers.some(t => t.role === "pass")) continue;
    const firstIds = new Set(group.timers[0].ids.map(norm));
    for (const first of reads.filter(r => firstIds.has(r.timer))) {
      const athlete: Starter = { id: "course-probe", gn: "", fn: "", gender: "", cat: "", group: group.name,
        tags: [tag], startplanned: "", start: first.ns - 1n };
      const result = computeAthleteResult({
        race: { ...race, groups: [group] },
        athlete,
        signals: reads,
        skipFinishSanity: true,
      });
      if (result.finishNs === null || result.passes.length !== group.timers.length || result.passes.some(p => p.ns === undefined)) continue;
      const references = profiles.filter(p => p.group.name === group.name);
      const fitting = references.filter(p => {
        if (result.passes.some((pass, i) => i > 0 && (pass.ns! - result.passes[i - 1].ns! < p.legs[i].low || pass.ns! - result.passes[i - 1].ns! > p.legs[i].high))) return false;
        // There must be some plausible elapsed/start, but it need not coincide
        // with any registered athlete's start block to establish a racing trace.
        return max(first.ns - p.legs[0].high, result.finishNs! - p.high) <= min(first.ns - p.legs[0].low, result.finishNs! - p.low);
      });
      const passes = result.passes.map(p => ({ name: p.name, time: timestamp(p.ns!, race), ns: p.ns!.toString(), receiver: p.timer! }));
      evidence.set(`${group.name}:${passes.map(p => p.ns).join(":")}`, {
        tag, group: group.name, intermediateCount: group.timers.filter(p => p.role === "pass").length,
        checkpointCount: passes.length, firstPass: passes[0].time, finish: timestamp(result.finishNs, race),
        observedDuration: elapsedClock(result.finishNs - BigInt(passes[0].ns))!,
        pace: fitting.length ? "supported" : references.length ? "outside-reference-range" : "unverified",
        plausibleClasses: [...new Set(fitting.map(p => p.cat))], passes,
      });
    }
  }
  const paceRank = { supported: 0, unverified: 1, "outside-reference-range": 2 };
  return [...evidence.values()].sort((a, b) => paceRank[a.pace] - paceRank[b.pace] || b.checkpointCount - a.checkpointCount || a.group.localeCompare(b.group) || a.firstPass.localeCompare(b.firstPass));
}

function identifyFromLocalEvidence(row: RacingChipCandidate): BearerEvidence {
  const matches: BearerMatch[] = row.knownBearerMatches.map(m => ({ athleteId: m.athleteId, bib: m.bib, name: m.name,
    tag: m.tag, source: "registered-fingerprint", supported: true }));
  const seen = new Set(matches.map(m => m.athleteId));
  for (const h of row.hypotheses) for (const c of h.collisions) {
    if (seen.has(c.athleteId)) continue;
    seen.add(c.athleteId);
    matches.push({ athleteId: c.athleteId, bib: c.bib, name: c.name, source: "start-proximity", supported: false });
  }
  return { status: new Set(matches.filter(m => m.supported).map(m => m.athleteId)).size === 1 ? "matched" : matches.length ? "possible" : "unmatched",
    searched: ["registered-fingerprints", "start-proximity"], matches };
}

export function placeholderFor(race: Race, row: RacingChipCandidate): Starter {
  const h = row.selected;
  if (!h) throw Error(`No selected course/start for tag ${row.tag}`);
  return { id: row.athleteId, type: "athlete", gn: row.name, fn: "", gender: h.classGender, cat: h.className, group: h.group,
    startplanned: h.start, start: BigInt(h.startNs), tags: [...row.tags],
    unknownBib: { tags: [...row.tags], source: "nt tag racing-chips", startSource: h.startSource } };
}
export function placeholderStart(row: RacingChipCandidate): TimeSignalEvent {
  const h = row.selected!;
  return { v: 0, op: "start", id: `unknown-bib-start:${row.athleteId}`, athleteId: row.athleteId,
    ns: BigInt(h.startNs), src: h.startSource === "operator" ? "operator" : "gate",
    ...(h.startReceiver ? { device: h.startReceiver } : {}), by: "nt tag racing-chips",
    note: `Reviewed unidentified racer ${row.name}; class ${h.className}; start ${h.startSource}${h.startEventId ? ` (${h.startEventId})` : ""}` };
}

export function findRacingChips(race: Race, state: ReducedRaceState, options: RacingChipOptions = {}): RacingChipReport {
  if (race.startType === "mass" || race.competition === "ideal" || (race.runs?.length ?? 0) > 1) {
    throw Error("racing-chips currently supports individual-start, single-run standard races only");
  }
  const fingerprintMs = options.fingerprintMs ?? 50;
  if (!Number.isInteger(fingerprintMs) || fingerprintMs < 0 || fingerprintMs > 250) throw Error("--fingerprint-ms must be an integer from 0 to 250");
  const profiles = profilesFor(race, state);
  if (options.className && !state.athletes.some(a => a.cat === options.className)) throw Error(`Unknown class: ${options.className}`);
  const events = state.signalLog.filter(e => !state.voidedTargets.has(e.id) && isSignalWithinRaceDates(race, e.ns));
  const reads = new Map<string, TimeSignal[]>();
  for (const e of events) {
    if (e.op !== "pass" || e.src !== "emit" || !e.tag || !/^\d+$/.test(e.tag) || BigInt(e.tag) === 0n) continue;
    const list = reads.get(e.tag) ?? [];
    list.push({ id: e.id, timer: norm(signalDevice(e) ?? ""), tag: e.tag, ns: e.ns, seq: BigInt(list.length) });
    reads.set(e.tag, list);
  }
  for (const [tag, list] of reads) {
    const unique = new Map(list.sort((a, b) => cmp(a.ns, b.ns) || a.id!.localeCompare(b.id!)).map(r => [`${r.timer}:${r.ns}`, r]));
    reads.set(tag, [...unique.values()].map((r, i) => ({ ...r, seq: BigInt(i) })));
  }
  const owned = new Set(state.athletes.flatMap(tagsOf));
  const startTimers = new Set(race.timers.filter(t => t.role === "start").flatMap(t => [norm(String(t.id)), String((t as { serial?: number }).serial ?? "")]).filter(Boolean));
  const policy = race.timing?.startGate?.receiverPriority.map(norm);
  const gates = events.filter(e => e.op === "start" && e.src === "gate" && !e.athleteId && e.bib === undefined && !e.tag && (!policy || policy.includes(norm(signalDevice(e) ?? ""))));
  const knownStarts: { a: Starter; ns: bigint; source: string }[] = [];
  for (const a of state.athletes) {
    const planned = computePlannedStartNs(race, a);
    if (planned !== null) knownStarts.push({ a, ns: planned, source: "planned" });
    if (a.start != null) knownStarts.push({ a, ns: BigInt(a.start), source: "actual" });
  }
  // Include attributed starts even when another receiver or an override won replay.
  for (const e of events) if (e.op === "start" && e.athleteId) {
    const a = state.athletesById.get(e.athleteId);
    if (a) knownStarts.push({ a, ns: e.ns, source: e.src });
  }
  const collisions = (anchor: Anchor): StartCollision[] => {
    const best = new Map<string, StartCollision>();
    for (const s of knownStarts) {
      if (s.ns < anchor.from - START_GUARD || s.ns > anchor.until + START_GUARD) continue;
      const deltaMs = Number(s.ns - anchor.ns) / 1e6;
      const prev = best.get(s.a.id);
      if (!prev || Math.abs(deltaMs) < Math.abs(prev.deltaMs)) best.set(s.a.id,
        { athleteId: s.a.id, bib: s.a.bib ?? null, name: nameOf(s.a), start: timestamp(s.ns, race), source: s.source, deltaMs });
    }
    return [...best.values()].sort((a, b) => Math.abs(a.deltaMs) - Math.abs(b.deltaMs));
  };
  const offsets = new Map<string, bigint[]>();
  for (const a of state.athletes.filter(a => !a.unknownBib)) {
    const start = a.start != null ? BigInt(a.start) : computePlannedStartNs(race, a);
    if (start === null) continue;
    for (const timer of startTimers) {
      const close = tagsOf(a).flatMap(t => reads.get(t) ?? []).filter(r => r.timer === timer && abs(r.ns - start) <= START_GUARD).sort((a, b) => cmp(abs(a.ns - start), abs(b.ns - start)));
      if (close.length) offsets.set(timer, [...(offsets.get(timer) ?? []), close[0].ns - start]);
    }
  }
  const candidates: RacingChipCandidate[] = [];
  for (const [tag, tagReads] of reads) {
    if (owned.has(tag)) continue;
    const hypotheses: RacingChipHypothesis[] = [];
    const knownBearerMatches = new Map<string, RacingChipCandidate["knownBearerMatches"][number]>();
    const courses = courseEvidence(race, tag, tagReads, profiles);
    // Identity matching uses the discovered trace, not its provisional start.
    for (const course of courses.filter(c => c.checkpointCount >= 3)) {
      const group = race.groups!.find(g => g.name === course.group)!;
      const checkpoints = group.timers!.filter(t => t.role !== "start");
      for (const known of state.athletes.filter(a => a.group === course.group)) for (const knownTag of tagsOf(known)) {
        const knownReads = reads.get(knownTag) ?? [];
        const differences = course.passes.map((p, i) => {
          const devices = new Set(checkpoints[i].ids.map(norm));
          const matching = knownReads.filter(r => devices.has(r.timer));
          return matching.length ? min(...matching.map(r => abs(r.ns - BigInt(p.ns)))) : null;
        });
        if (differences.some(n => n === null)) continue;
        const maxDiff = max(...differences as bigint[]);
        if (maxDiff <= BigInt(fingerprintMs) * 1_000_000n) knownBearerMatches.set(`${known.id}:${knownTag}`, {
          athleteId: known.id, bib: known.bib ?? null, name: nameOf(known), tag: knownTag, maxCheckpointDiffMs: Number(maxDiff) / 1e6,
        });
      }
    }
    for (const profile of profiles) {
      const ids = new Set(profile.group.timers![0].ids.map(norm));
      for (const first of tagReads.filter(r => ids.has(r.timer) && r.ns > profile.from && r.ns < profile.until + profile.high)) {
        const probe: Starter = { id: "probe", gn: "", fn: "", gender: "", cat: profile.cat, group: profile.group.name,
          tags: [tag], startplanned: "", start: first.ns - 1n };
        const trace = computeAthleteResult({
          race: { ...race, groups: [profile.group] },
          athlete: probe,
          signals: tagReads,
          skipFinishSanity: true,
        });
        if (trace.finishNs === null || trace.passes.length !== profile.legs.length || trace.passes.some(p => p.ns === undefined)) continue;
        const finish = trace.finishNs;
        if (trace.passes.some((p, i) => i > 0 && (p.ns! - trace.passes[i - 1].ns! < profile.legs[i].low || p.ns! - trace.passes[i - 1].ns! > profile.legs[i].high))) continue;
        const from = max(profile.from, first.ns - profile.legs[0].high, finish - profile.high);
        const until = min(profile.until, first.ns - profile.legs[0].low, finish - profile.low);
        if (from > until) continue;
        let anchors: Anchor[] = [];
        if (options.start?.tag === tag) {
          const ns = resolveLocalClockOrIsoNs(options.start.value, race);
          if (ns === null) throw Error(`Invalid --start: ${options.start.value}`);
          if (ns >= from && ns <= until) anchors = [{ ns, from: ns, until: ns, source: "operator" }];
        } else {
          const startReads = tagReads.filter(r => startTimers.has(r.timer) && r.ns >= from - START_GUARD && r.ns <= until + START_GUARD);
          for (const read of startReads) {
            const offset = offsets.has(read.timer) ? median(offsets.get(read.timer)!) : 0n;
            const estimated = read.ns - offset;
            if (estimated < from || estimated > until) continue;
            let nearby = gates.filter(g => abs(g.ns - estimated) <= START_GUARD && g.ns >= from && g.ns <= until);
            if (policy?.length && nearby.length) {
              const preferred = policy.find(id => nearby.some(g => norm(signalDevice(g) ?? "") === id));
              nearby = nearby.filter(g => norm(signalDevice(g) ?? "") === preferred);
            } else {
              const same = nearby.filter(g => norm(signalDevice(g) ?? "") === read.timer);
              if (same.length) nearby = same;
            }
            if (nearby.length) anchors.push(...nearby.map(event => ({ ns: event.ns, from: event.ns, until: event.ns, source: "gate+chip" as const, event })));
            else anchors.push({ ns: estimated, from: max(from, estimated - START_GUARD), until: min(until, estimated + START_GUARD), source: "chip" });
          }
          if (!anchors.length) {
            // Anonymous gates without a nearby start-chip read are hypotheses,
            // not proof of chip ownership. They remain review-only.
            const available = gates.filter(g => g.ns >= from && g.ns <= until && !collisions({ ns: g.ns, from: g.ns, until: g.ns, source: "gate-inferred" }).length);
            anchors = available.map(event => ({ ns: event.ns, from: event.ns, until: event.ns, source: "gate-inferred", event }));
            if (!anchors.length) anchors = [{ ns: (from + until) / 2n, from, until, source: "estimated" }];
          }
        }
        const unique = new Map(anchors.map(a => [`${a.ns}:${a.source}`, a]));
        for (const anchor of unique.values()) {
          const nearby = collisions(anchor);
          const reasons: string[] = [];
          if (profile.peers < 3) reasons.push(`Only ${profile.peers} complete class reference result(s); need 3 for automatic admission`);
          if (anchor.source !== "gate+chip" && anchor.source !== "operator") reasons.push("Start is inferred; confirm --start before admission");
          if (nearby.length) reasons.push(`Start or its uncertainty interval overlaps ${nearby.length} known starter(s) within ±3 seconds`);
          const elapsed = finish - anchor.ns;
          hypotheses.push({ className: profile.cat, classGender: profile.classGender, group: profile.group.name, peers: profile.peers,
            startNs: anchor.ns.toString(), start: timestamp(anchor.ns, race), startFrom: timestamp(anchor.from, race), startUntil: timestamp(anchor.until, race),
            startSource: anchor.source, startEventId: anchor.event?.id ?? null, startReceiver: anchor.event ? signalDevice(anchor.event) ?? null : null,
            finishNs: finish.toString(), finish: timestamp(finish, race), elapsedNs: elapsed.toString(), elapsed: elapsedClock(elapsed)!,
            classRange: { minimum: elapsedClock(profile.low)!, maximum: elapsedClock(profile.high)! },
            passes: trace.passes.map(p => ({ name: p.name, time: timestamp(p.ns!, race), ns: p.ns!.toString(), receiver: p.timer! })),
            collisions: nearby, reasons });
        }
      }
    }
    // Multiple start reads/parallel receivers must not inflate identical hypotheses.
    const unique = [...new Map(hypotheses.map(h => [`${h.className}\0${h.group}\0${h.startNs}\0${h.finishNs}`, h])).values()]
      .sort((a, b) => a.reasons.length - b.reasons.length || a.className.localeCompare(b.className) || cmp(BigInt(a.startNs), BigInt(b.startNs)));
    const considered = options.className ? unique.filter(h => h.className === options.className) : unique;
    const nonColliding = considered.filter(h => !h.collisions.length);
    const selected = nonColliding[0] ?? considered[0] ?? null;
    const reasons = selected ? [...selected.reasons] : [courses.some(c => c.pace !== "outside-reference-range")
      ? "Course trace found, but no supported start/class combination for a new result"
      : "No complete ordered course with plausible segment times"];
    if (nonColliding.length > 1) reasons.push(`${nonColliding.length} plausible class/start/course combinations; select class/start for review`);
    // A credible known-start match must not be hidden by selecting another class.
    const knownMatch = unique.some(h => h.collisions.length && ["gate+chip", "operator"].includes(h.startSource));
    if (knownBearerMatches.size) reasons.push("Full-course fingerprint matches a registered racer; review as an additional chip, not a new result");
    if (knownMatch) reasons.push("A measured start also fits an existing starter; use find-from-startgate instead");
    candidates.push({ tag, tags: [tag], fingerprint: [],
      racing: { detected: courses.some(c => c.pace !== "outside-reference-range"), readCount: tagReads.length, stationCount: new Set(tagReads.map(r => r.timer)).size, courses },
      bearer: { status: "unmatched", searched: [], matches: [] }, name: `EmiTag #${tag}`, athleteId: racingChipId(race.id, tag),
      status: !selected || knownMatch || knownBearerMatches.size > 0 ? "excluded" : reasons.length ? "review" : "ready",
      reasons: [...new Set(reasons)], hypotheses: unique, selected, rank: null, otherTags: [], knownBearerMatches: [...knownBearerMatches.values()] });
  }
  const grouped = groupRacingChips(candidates, fingerprintMs);
  for (const a of state.athletes.filter(a => a.unknownBib)) {
    const tags = tagsOf(a).sort((a, b) => cmp(BigInt(a), BigInt(b)));
    if (!tags.length) continue;
    const tagReads = tags.flatMap(t => reads.get(t) ?? []);
    const courses = tags.flatMap(t => courseEvidence(race, t, reads.get(t) ?? [], profiles));
    grouped.push({ tag: tags[0], tags, fingerprint: [],
      racing: { detected: courses.some(c => c.pace !== "outside-reference-range"), readCount: tagReads.length, stationCount: new Set(tagReads.map(r => r.timer)).size, courses },
      bearer: { status: "existing", searched: ["registered-chips"], matches: [] }, name: nameOf(a), athleteId: a.id,
      status: "existing", reasons: ["Already admitted; no duplicate will be created"], hypotheses: [], selected: null, rank: null, otherTags: [], knownBearerMatches: [] });
  }
  for (const row of grouped) {
    row.racing.stationCount = new Set(row.tags.flatMap(tag => (reads.get(tag) ?? []).map(r => r.timer))).size;
    if (row.status !== "existing") row.bearer = identifyFromLocalEvidence(row);
  }
  return { raceId: race.id, raceName: race.name, timeZone: race.active.timeZone || "Europe/Oslo",
    unassignedTags: [...reads.keys()].filter(t => !owned.has(t)).length, profiles: profiles.length,
    candidates: grouped.sort((a, b) => a.tag.localeCompare(b.tag, undefined, { numeric: true })) };
}

/** Complete-link fingerprints prevent A≈B≈C from silently merging A≠C. */
export function groupRacingChips(rows: RacingChipCandidate[], fingerprintMs = 50): RacingChipCandidate[] {
  const tolerance = BigInt(fingerprintMs) * 1_000_000n;
  const pairs = new Map<string, { checkpoint: bigint; start: bigint | null }>();
  const ordered = [...rows].sort((a, b) => cmp(BigInt(a.tag), BigInt(b.tag)));
  const key = (a: RacingChipCandidate, b: RacingChipCandidate) => [a.tag, b.tag].sort().join(":");
  for (let i = 0; i < ordered.length; i++) for (let j = i + 1; j < ordered.length; j++) {
    const a = ordered[i], b = ordered[j];
    for (const x of a.racing.courses.slice(0, 1)) for (const y of b.racing.courses.slice(0, 1)) {
      if (x.group !== y.group || x.passes.length < 2 || x.passes.length !== y.passes.length) continue;
      const checkpoint = max(...x.passes.map((p, k) => abs(BigInt(p.ns) - BigInt(y.passes[k].ns))));
      const start = a.selected && b.selected ? abs(BigInt(a.selected.startNs) - BigInt(b.selected.startNs)) : null;
      if (checkpoint <= tolerance && !pairs.has(key(a, b))) pairs.set(key(a, b), { checkpoint, start });
    }
  }
  const result: RacingChipCandidate[] = [], seen = new Set<string>();
  for (const seed of ordered) {
    if (seen.has(seed.tag)) continue;
    const component = [seed]; seen.add(seed.tag);
    for (let i = 0; i < component.length; i++) for (const other of ordered) {
      if (!seen.has(other.tag) && pairs.has(key(component[i], other))) { component.push(other); seen.add(other.tag); }
    }
    if (component.length === 1) { result.push(seed); continue; }
    if (component.some(a => component.some(b => a !== b && !pairs.has(key(a, b))))) {
      for (const row of component) {
        row.otherTags = component.filter(b => b !== row).map(b => b.tag);
        row.reasons.push("Overlapping chip fingerprints do not all agree; bearer grouping needs review");
        if (row.status === "ready") row.status = "review";
        result.push(row);
      }
      continue;
    }
    const tags = component.map(r => r.tag).sort((a, b) => cmp(BigInt(a), BigInt(b)));
    const primary = [...component].sort((a, b) => (a.status === "ready" ? 0 : 1) - (b.status === "ready" ? 0 : 1) || a.reasons.length - b.reasons.length)[0];
    const grouped = { ...primary, tag: tags[0], tags, name: tags.map(t => `#${t}`).join(" / "), athleteId: seed.athleteId,
      fingerprint: component.filter(r => r !== primary).map(r => ({ tag: r.tag,
        maxCheckpointDiffMs: Number(pairs.get(key(primary, r))!.checkpoint) / 1e6,
        startDiffMs: pairs.get(key(primary, r))!.start === null ? null : Number(pairs.get(key(primary, r))!.start) / 1e6 })),
      racing: { detected: component.some(r => r.racing.detected), readCount: component.reduce((n, r) => n + r.racing.readCount, 0),
        stationCount: Math.max(...component.map(r => r.racing.stationCount)), courses: [primary, ...component.filter(r => r !== primary)].flatMap(r => r.racing.courses) },
      hypotheses: component.flatMap(r => r.hypotheses), knownBearerMatches: component.flatMap(r => r.knownBearerMatches), reasons: [...primary.reasons], otherTags: [] };
    grouped.name = `EmiTag ${grouped.name}`;
    // Never let one chip's clean hypothesis hide a known-starter collision on its partner.
    if (component.some(r => r.status === "excluded")) {
      grouped.status = "excluded";
      grouped.reasons.push(...component.filter(r => r.status === "excluded").flatMap(r => r.reasons));
      grouped.reasons = [...new Set(grouped.reasons)];
    }
    const preciseStarts = component.flatMap(r => r.selected && ["gate+chip", "operator"].includes(r.selected.startSource) ? [BigInt(r.selected.startNs)] : []);
    const classes = new Set(component.flatMap(r => r.selected ? [`${r.selected.className}:${r.selected.group}`] : []));
    if (grouped.status === "ready" && (classes.size > 1 || (preciseStarts.length > 1 && max(...preciseStarts) - min(...preciseStarts) > tolerance))) {
      grouped.status = "review";
      grouped.reasons.push("Chips share a course trace but proposed classes or measured starts disagree");
    }
    result.push(grouped);
  }
  return result;
}

/** Replay all eligible placeholders together, so they cannot independently steal one finish pulse. */
export function projectRacingChips(
  race: Race,
  state: ReducedRaceState,
  rows: RacingChipCandidate[],
  initialStarters?: readonly Starter[],
): ReducedRaceState {
  const eligible = rows.filter(r => r.status === "ready");
  if (!eligible.length) return state;
  const baseStarters = initialStarters ?? state.athletes;
  const projected = reduceRaceState({ race, initialStarters: [...baseStarters, ...eligible.map(r => placeholderFor(race, r))],
    events: [...state.signalLog, ...eligible.map(placeholderStart)], includeLiveEvents: false });
  const changed = state.athletes.filter(a => {
    const before = state.resultsByAthleteId.get(a.id)!, after = projected.resultsByAthleteId.get(a.id)!;
    return before.startNs !== after.startNs || before.finishNs !== after.finishNs || before.usedNs !== after.usedNs || before.status !== after.status;
  });
  if (changed.length) {
    for (const row of eligible) { row.status = "review"; row.reasons.push(`Admission changes existing timing for ${changed.map(a => a.bib ?? a.id).join(", ")}; review finish allocation`); }
    return state;
  }
  for (const row of eligible) {
    const r = projected.resultsByAthleteId.get(row.athleteId)!;
    if (r.status !== "FIN" || r.usedNs === null || r.startNs?.toString() !== row.selected!.startNs) {
      row.status = "review"; row.reasons.push("Full race replay did not preserve the proposed start and finish"); continue;
    }
    const h = row.selected!;
    h.finishNs = r.finishNs!.toString(); h.finish = timestamp(r.finishNs!, race);
    h.elapsedNs = r.usedNs.toString(); h.elapsed = elapsedClock(r.usedNs)!;
    const ticks = truncateNsToResolution(r.usedNs, raceResolution(race));
    row.rank = 1 + projected.athletes.filter(a => a.cat === h.className && a.group === h.group).filter(a => {
      const other = projected.resultsByAthleteId.get(a.id)!;
      return other.status === "FIN" && other.usedNs !== null && truncateNsToResolution(other.usedNs, raceResolution(race)) < ticks;
    }).length;
  }
  if (eligible.some(row => row.status !== "ready")) {
    for (const row of eligible) {
      row.status = "review"; row.rank = null;
      row.reasons.push("One candidate failed shared replay; review the admission set together");
    }
    return state;
  }
  return projected;
}
