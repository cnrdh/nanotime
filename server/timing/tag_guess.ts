import type { Race, Starter, TagGuess } from "../types.ts";
import { signalDevice, type TimeSignalEvent } from "./signal_event.ts";
import {
  corroborateTagResets,
  normalizeChipDevice as norm,
  readAtCheckpoint,
  type ChipRead,
  type TagResetEvidence,
} from "./tag_reset.ts";

export interface GuessStart { ns: bigint; eventId?: string; receiver?: string | null; }
const abs = (n: bigint) => n < 0n ? -n : n;
const cmp = (a: bigint, b: bigint) => a < b ? -1 : a > b ? 1 : 0;
// Inclusive tag-to-gate residual after receiver calibration; not the early/late start rule.
const START_MATCH_WINDOW = 3_000_000_000n;
const CALIBRATION_WINDOW = 3_000_000_000n;
const FINGERPRINT_WINDOW = 250_000_000n;
const tagsOf = (a: Starter) => [...new Set([...a.tags, a.tag1, a.tag2].filter((t): t is string => typeof t === "string" && !!t.trim()).map(t => t.trim()))];

export function supportsStartGateTagGuessing(race: Pick<Race, "startType" | "competition" | "runs">): boolean {
  return race.startType !== "mass" && race.competition !== "ideal" && (race.runs?.length ?? 0) <= 1;
}

/** Enabled unless explicitly disabled; unsupported race formats remain excluded. */
export function isStartGateTagGuessingEnabled(race: Race): boolean {
  return supportsStartGateTagGuessing(race) && race.timing?.guessTagsFromStartGate !== false;
}

/** Pure, conservative inference. Timing links never become evidence for their own inference. */
export function guessTagsFromStartGate({ race, athletes, events, gateStarts, allStarts, rejected }: {
  race: Race; athletes: Starter[]; events: readonly TimeSignalEvent[];
  gateStarts: Map<string, GuessStart>; allStarts: Map<string, GuessStart>;
  rejected: Map<string, Set<string>>;
}): Map<string, TagGuess[]> {
  const out = new Map<string, TagGuess[]>();
  // Simultaneous starts and repeated starts per athlete need different identity evidence.
  // Course laps (Group.rounds) do not change the number of starts.
  if (!supportsStartGateTagGuessing(race) || !gateStarts.size) return out;
  const owners = new Set(athletes.flatMap(tagsOf));
  const reads = new Map<string, ChipRead[]>();
  for (const e of events) {
    if ((e.op !== "pass" && e.op !== "start") || !e.tag || e.athleteId || e.bib !== undefined || !["emit", "rfid", "ble"].includes(e.src)) continue;
    const list = reads.get(e.tag) ?? [];
    list.push(e); reads.set(e.tag, list);
  }
  for (const list of reads.values()) list.sort((a, b) => cmp(a.ns, b.ns) || a.id.localeCompare(b.id));
  const device = (e: ChipRead) => norm(signalDevice(e) ?? "");
  const startDevices = (a: Starter): Set<string> => {
    const group = race.groups?.find(g => g.name === a.group);
    const configured = group?.timers?.filter(t => t.role === "start").flatMap(t => t.ids ?? []) ?? [];
    return new Set((configured.length ? configured : (race.timers ?? []).filter(t => t.role === "start").map(t => t.id)).map(norm));
  };
  const startsByAthlete = new Map(athletes.map(a => [a.id, startDevices(a)]));
  const offsets = new Map<string, bigint[]>();
  const calibrationKey = (start: GuessStart, receiver: string) => `${start.receiver ?? ""}/${receiver}`;
  for (const a of athletes) {
    const gate = gateStarts.get(a.id);
    if (!gate) continue;
    const best = new Map<string, bigint>();
    for (const t of tagsOf(a)) for (const e of reads.get(t) ?? []) {
      const d = device(e), delta = e.ns - gate.ns;
      if (!startsByAthlete.get(a.id)!.has(d) || abs(delta) > CALIBRATION_WINDOW) continue;
      if (!best.has(d) || abs(delta) < abs(best.get(d)!)) best.set(d, delta);
    }
    for (const [d, delta] of best) {
      const key = calibrationKey(gate, d), list = offsets.get(key) ?? [];
      list.push(delta); offsets.set(key, list);
    }
  }
  const calibrated = new Map<string, bigint>();
  for (const [key, list] of offsets) {
    if (list.length < 3) continue;
    list.sort(cmp); const median = list[Math.floor(list.length / 2)];
    const deviations = list.map(x => abs(x - median)).sort(cmp);
    if (deviations[Math.floor(deviations.length / 2)] <= 500_000_000n) calibrated.set(key, median);
  }
  const offset = (start: GuessStart, d: string) => calibrated.get(calibrationKey(start, d)) ?? 0n;
  const courseFor = (a: Starter) => race.groups?.find(g => g.name === a.group)?.timers?.filter(t => t.role !== "start") ?? [];
  const fingerprint = (a: string, b: string, athlete: Starter, courseOnly = false): boolean => {
    const matched = new Set<string>();
    const checkpoints = courseFor(athlete);
    for (const e of reads.get(a) ?? []) {
      const d = device(e);
      if (d && (reads.get(b) ?? []).some(f => device(f) === d && abs(f.ns - e.ns) <= FINGERPRINT_WINDOW)) {
        if (!courseOnly && startsByAthlete.get(athlete.id)!.has(d)) matched.add("start");
        // Redundant receivers at one checkpoint do not prove a shared bearer.
        for (const [index, checkpoint] of checkpoints.entries()) {
          if (readAtCheckpoint(e, checkpoint)) matched.add(String(index));
        }
      }
    }
    return matched.size >= 2;
  };
  for (const [tag, trace] of reads) {
    if (owners.has(tag)) continue;
    type Match = { athlete: Starter; gate: GuessStart; read: ChipRead; offset: bigint; reset?: TagResetEvidence };
    let selected: Match | undefined;
    let hasCounterPair = false;
    const resetMatches: Match[] = [];
    // Cache each course once per chip; identity is still checked against every starter.
    const byGroup = new Map<string, ReturnType<typeof corroborateTagResets>>();
    for (const a of athletes) {
      let resets = byGroup.get(a.group);
      if (!resets) {
        resets = corroborateTagResets(trace, courseFor(a));
        byGroup.set(a.group, resets);
      }
      hasCounterPair ||= resets.hasCounterPair;
      const gate = gateStarts.get(a.id);
      if (!gate?.eventId) continue;
      for (const reset of resets.evidence) {
        if (abs(reset.resetNs - gate.ns) <= START_MATCH_WINDOW) {
          resetMatches.push({ athlete: a, gate, read: reset.reads[0], offset: 0n, reset });
        }
      }
    }
    if (hasCounterPair) {
      // Complete counter evidence supersedes waiting-area reads. Contradictory
      // counters or multiple matching reset cycles must not fall back to proximity.
      if (resetMatches.length !== 1) continue;
      selected = resetMatches[0];
      const { athlete, reset } = selected;
      if ([...allStarts].some(([id, start]) => id !== athlete.id &&
        abs(reset!.resetNs - start.ns) <= START_MATCH_WINDOW)) continue;
    } else {
      const matches: { athlete: Starter; gate: GuessStart; read: ChipRead; offset: bigint }[] = [];
      for (const a of athletes) {
        const gate = gateStarts.get(a.id);
        if (!gate?.eventId || a.status === "DNS" || a.status === "DSQ") continue;
        const options = trace.filter(e => startsByAthlete.get(a.id)!.has(device(e)) && abs(e.ns - gate.ns - offset(gate, device(e))) <= START_MATCH_WINDOW);
        options.sort((a, b) => cmp(abs(a.ns - gate.ns - offset(gate, device(a))), abs(b.ns - gate.ns - offset(gate, device(b)))) || a.id.localeCompare(b.id));
        if (options[0]) matches.push({ athlete: a, gate, read: options[0], offset: offset(gate, device(options[0])) });
      }
      // Evaluate all athletes, including registered-chip bearers and manually rejected candidates.
      if (matches.length !== 1) continue;
      selected = matches[0];
      const { athlete, read } = selected;
      if (rejected.get(athlete.id)?.has(tag)) continue;
      if ([...allStarts].some(([id, start]) => id !== athlete.id && abs(read.ns - start.ns - offset(start, device(read))) <= START_MATCH_WINDOW)) continue;
    }
    const { athlete, gate, read, offset: off, reset } = selected;
    if (athlete.status === "DNS" || athlete.status === "DSQ" || rejected.get(athlete.id)?.has(tag)) continue;
    const course = courseFor(athlete);
    const first = course[0];
    const checkpoint = new Set((first?.ids ?? []).map(norm));
    const minLegNs = BigInt(Math.round(Math.max(2, (first?.km ?? 0) * 60) * 1e9)); // at most 60 km/h
    const maxLegNs = BigInt(Math.round((first?.km ? first.km * 3600 : 7200) * 1e9));
    const courseSupport = !!reset || trace.some(e => e.ns >= gate.ns + minLegNs && e.ns <= gate.ns + maxLegNs && device(e) !== device(read) && checkpoint.has(device(e)));
    const knownWithReads = tagsOf(athlete).filter(t => reads.has(t));
    const supported = courseSupport && (!knownWithReads.length || knownWithReads.some(t => fingerprint(tag, t, athlete, !!reset)));
    const guess: TagGuess = { tag, reason: "startgate", diffMs: Number((reset?.resetNs ?? read.ns) - gate.ns) / 1e6,
      offsetMs: Number(off) / 1e6, gateEventId: gate.eventId!, readEventId: read.id, receiver: device(read), supported, applied: false,
      ...(reset ? { evidence: "elapsed-counter" as const, resetNs: reset.resetNs.toString(), supportEventIds: reset.reads.map(r => r.id) } : {}),
    };
    const list = out.get(athlete.id) ?? []; list.push(guess); out.set(athlete.id, list);
  }
  const byId = new Map(athletes.map(a => [a.id, a]));
  for (const [athleteId, guesses] of out) {
    // Multiple tags are accepted together only when their independent course traces agree.
    if (guesses.some(a => guesses.some(b => a.tag !== b.tag && !fingerprint(a.tag, b.tag, byId.get(athleteId)!, a.evidence === "elapsed-counter" || b.evidence === "elapsed-counter")))) {
      for (const g of guesses) g.supported = false;
    }
    guesses.sort((a, b) => a.tag.localeCompare(b.tag));
    for (const g of guesses) g.applied = isStartGateTagGuessingEnabled(race) && g.supported;
  }
  return out;
}
