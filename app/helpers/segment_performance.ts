import type { Starter } from "../../server/types.ts";
import { durationToNs, truncateNsToResolution } from "./duration.ts";

export type SegmentScope = "class" | "gender" | "group";
export interface SegmentPass {
  id?: string;
  name: string;
  role?: string;
  elapsed?: string | null;
  pass?: { ns: string };
}
export interface SegmentResult {
  id: string;
  status?: string | null;
  start?: string | null;
  used?: string | null;
  passes?: SegmentPass[];
}
export interface SegmentPerformance {
  index: number;
  from: string | null;
  to: string;
  durationNs: bigint | null;
  percentile: number | null;
  rank: number | null;
  total: number;
  tied: number;
}

function matchingPass(row: SegmentResult, reference: SegmentPass[], index: number): SegmentPass | undefined {
  const expected = reference[index];
  if (expected.id) {
    const matches = row.passes?.filter(p => p.id === expected.id) ?? [];
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) return undefined;
  }
  // Legacy responses without checkpoint IDs: preserve the index as well as
  // the name so repeated lap labels cannot resolve to the first lap's reading.
  const atIndex = row.passes?.[index];
  return atIndex?.name === expected.name && atIndex.role === expected.role &&
      !(expected.id && atIndex.id && expected.id !== atIndex.id)
    ? atIndex : undefined;
}

/** Only adjacent endpoints qualify. Missing checkpoints never create longer legs. */
export function segmentDurationNs(row: SegmentResult, reference: SegmentPass[], index: number): bigint | null {
  if (!reference[index]) return null;
  const end = matchingPass(row, reference, index);
  const previous = index > 0 ? matchingPass(row, reference, index - 1) : undefined;
  if (!end || (index > 0 && !previous)) return null;
  try {
    let elapsed: bigint;
    if (end.pass?.ns !== undefined && (index === 0 ? row.start : previous?.pass?.ns !== undefined)) {
      const start = index === 0
        ? Temporal.Instant.from(row.start!).epochNanoseconds
        : BigInt(previous!.pass!.ns);
      elapsed = BigInt(end.pass.ns) - start;
    } else {
      if (!end.elapsed || (index > 0 && !previous?.elapsed)) return null;
      elapsed = durationToNs(end.elapsed) - (index === 0 ? 0n : durationToNs(previous!.elapsed!));
    }
    return elapsed > 0n ? elapsed : null;
  } catch {
    return null;
  }
}

const eligible = (status: string | null | undefined) => status !== "DNS" && status !== "DSQ";

const performancePercentile = (slower: number, tied: number, total: number): number | null =>
  tied > 0 && total > 1 ? 100 * (slower + (tied - 1) / 2) / (total - 1) : null;

export interface FinishPerformance {
  rank: number;
  total: number;
  percentile: number | null;
}

/** Rank total race durations, excluding non-finishers and invalid times. */
export function buildFinishPerformance(rows: SegmentResult[], targetId: string, resolution: number): FinishPerformance | null {
  const samples = [...new Map(rows.map(row => [row.id, row])).values()].flatMap(row => {
    if (!row.used || ["DNS", "DNF", "DSQ", "LPD"].includes(row.status ?? "")) return [];
    try {
      const ns = durationToNs(row.used);
      return ns > 0n ? [{ id: row.id, ns: truncateNsToResolution(ns, resolution) }] : [];
    } catch { return []; }
  });
  const own = samples.find(s => s.id === targetId);
  if (!own) return null;
  const faster = samples.filter(s => s.ns < own.ns).length;
  const tied = samples.filter(s => s.ns === own.ns).length;
  const slower = samples.length - faster - tied;
  return { rank: faster + 1, total: samples.length, percentile: performancePercentile(slower, tied, samples.length) };
}


/** 0..100 performance percentile, with equal credit for ties against other racers. */
export function buildSegmentPerformance(options: {
  athlete: Starter;
  athletes: Starter[];
  results: SegmentResult[];
  target: SegmentResult;
  scope: SegmentScope;
  resolution: number;
}): SegmentPerformance[] {
  const { athlete, athletes, results, target, scope, resolution } = options;
  const reference = target.passes ?? [];
  const byId = new Map(results.map(r => [r.id, r]));
  byId.set(target.id, target);
  const peers = [...new Map(athletes.map(a => [a.id, a])).values()].filter(a =>
    (a.group ?? "") === (athlete.group ?? "") && eligible(a.status) &&
    (scope !== "class" || (a.cat ?? "") === (athlete.cat ?? "")) &&
    (scope !== "gender" || a.gender === athlete.gender)
  ).flatMap(a => {
    const row = byId.get(a.id);
    return row && eligible(row.status) ? [row] : [];
  });
  return reference.map((point, index) => {
    const durationNs = segmentDurationNs(target, reference, index);
    const samples = peers.flatMap(row => {
      const ns = segmentDurationNs(row, reference, index);
      return ns === null ? [] : [{ id: row.id, ns: truncateNsToResolution(ns, resolution) }];
    });
    const own = samples.find(r => r.id === athlete.id);
    const faster = own ? samples.filter(r => r.ns < own.ns).length : 0;
    const tied = own ? samples.filter(r => r.ns === own.ns).length : 0;
    const slower = own ? samples.filter(r => r.ns > own.ns).length : 0;
    return {
      index, from: index === 0 ? null : reference[index - 1].name, to: point.name,
      durationNs, total: samples.length, rank: own ? faster + 1 : null, tied,
      // Exclude self; all tied => 50, unique fastest => 100, slowest => 0.
      percentile: performancePercentile(slower, tied, samples.length),
    };
  });
}

/** Human-readable review time; all arithmetic stays in BigInt. */
export function formatSegmentTime(ns: bigint | null): string {
  if (ns === null) return "—";
  const ms = ns / 1_000_000n;
  return `${(ms / 3_600_000n).toString().padStart(2, "0")}:${(ms / 60_000n % 60n).toString().padStart(2, "0")}:${(ms / 1000n % 60n).toString().padStart(2, "0")}.${(ms % 1000n).toString().padStart(3, "0")}`;
}
