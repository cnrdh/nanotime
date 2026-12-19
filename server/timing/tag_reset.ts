import { MAX_EMIT_ELAPSED_NS } from "../ingest/emit/elapsed.ts";
import type { GroupTimerSpec } from "../types.ts";
import { signalDevice, type TimeSignalPass, type TimeSignalStart } from "./signal_event.ts";

export type ChipRead = TimeSignalPass | TimeSignalStart;
export const normalizeChipDevice = (s: string) => s.replace(/^emit:/, "").split(":")[0];
const abs = (n: bigint) => n < 0n ? -n : n;
const compare = (a: bigint, b: bigint) => a < b ? -1 : a > b ? 1 : 0;
/** Maximum span of reset estimates from independent checkpoints, not a gate matching window. */
const RESET_AGREEMENT_NS = 250_000_000n;

interface CounterRead { read: ChipRead; resetNs: bigint; }
export interface TagResetEvidence {
  resetNs: bigint;
  reads: ChipRead[];
}

/** No clock calibration: subtract the chip's counter from each receiver's absolute time. */
export function chipResetNs(read: ChipRead): bigint | undefined {
  if (typeof read.elapsedNs !== "bigint" || read.elapsedNs <= 0n || read.elapsedNs > MAX_EMIT_ELAPSED_NS) return;
  return read.ns - read.elapsedNs;
}

export function readAtCheckpoint(read: ChipRead, checkpoint: GroupTimerSpec): boolean {
  const device = normalizeChipDevice(signalDevice(read) ?? "");
  return !!device && (checkpoint.ids ?? []).some(id => normalizeChipDevice(id) === device);
}

/** Broad course sanity limits; distances are cumulative kilometres from the start. */
export function plausibleCourseRead(read: ChipRead, startNs: bigint, checkpoint: GroupTimerSpec): boolean {
  const km = checkpoint.km ?? 0;
  if (!Number.isFinite(km) || km < 0) return false;
  const minimum = BigInt(Math.round(Math.max(2, km * 60) * 1e9)); // at most 60 km/h
  const maximum = BigInt(Math.round((km > 0 ? km * 3600 : 7200) * 1e9));
  return read.ns >= startNs + minimum && read.ns <= startNs + maximum;
}

/**
 * Two receivers at the finish are one checkpoint, not two independent witnesses.
 * Return every corroborated reset cycle; the caller must reject competing bearers/cycles.
 */
export function corroborateTagResets(trace: readonly ChipRead[], course: readonly GroupTimerSpec[]): {
  hasCounterPair: boolean; evidence: TagResetEvidence[];
} {
  const splits = course.filter(c => c.role === "pass");
  const finishes = course.filter(c => c.role === "finish");
  const counters: CounterRead[] = trace.flatMap(read => {
    const resetNs = chipResetNs(read);
    return resetNs === undefined ? [] : [{ read, resetNs }];
  });
  const atSplit = (r: ChipRead) => splits.some(c => readAtCheckpoint(r, c));
  const atFinish = (r: ChipRead) => finishes.some(c => readAtCheckpoint(r, c));
  const relevant = counters.filter(r => atSplit(r.read) || atFinish(r.read));
  const hasCounterPair = relevant.some(r => atSplit(r.read)) && relevant.some(r => atFinish(r.read));
  if (!hasCounterPair) return { hasCounterPair, evidence: [] };
  relevant.sort((a, b) => compare(a.resetNs, b.resetNs) || a.read.id.localeCompare(b.read.id));

  // Split by gaps, then require the *whole* component to agree. A chain of nearly
  // adjacent values must not bridge two incompatible reset cycles.
  const clusters: CounterRead[][] = [];
  for (const item of relevant) {
    const previous = clusters.at(-1);
    if (!previous || item.resetNs - previous.at(-1)!.resetNs > RESET_AGREEMENT_NS) clusters.push([item]);
    else previous.push(item);
  }
  const evidence: TagResetEvidence[] = [];
  for (const cluster of clusters) {
    if (cluster.at(-1)!.resetNs - cluster[0].resetNs > RESET_AGREEMENT_NS) continue;
    const resetNs = cluster[Math.floor(cluster.length / 2)].resetNs;
    const reads = cluster.map(c => c.read).filter(r => course.some(c =>
      readAtCheckpoint(r, c) && plausibleCourseRead(r, resetNs, c)));
    const splitReads = reads.filter(atSplit);
    const finishReads = reads.filter(atFinish);
    // A reset after finishing, a reversed course or a shared receiver alone is insufficient.
    if (!splitReads.some(s => finishReads.some(f => s.ns < f.ns &&
      normalizeChipDevice(signalDevice(s) ?? "") !== normalizeChipDevice(signalDevice(f) ?? "")))) continue;
    reads.sort((a, b) => compare(a.ns, b.ns) || a.id.localeCompare(b.id));
    evidence.push({ resetNs, reads });
  }
  return { hasCounterPair, evidence };
}
