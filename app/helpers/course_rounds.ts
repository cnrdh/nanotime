import type { Group, GroupTimerSpec } from "../../server/types.ts";

export interface CourseRound {
  round: number;
  timers: GroupTimerSpec[];
}

const chunkByCount = (
  timers: readonly GroupTimerSpec[],
  count: number,
): CourseRound[] | null => {
  if (!Number.isInteger(count) || count < 2) return null;

  if (timers.length >= count * 2 && timers.length % count === 0) {
    const perRound = timers.length / count;
    const rounds: CourseRound[] = [];
    for (let i = 0; i < count; i++) {
      rounds.push({
        round: i + 1,
        timers: timers.slice(i * perRound, (i + 1) * perRound),
      });
    }
    return rounds;
  }

  const last = timers[timers.length - 1];
  const passCount = timers.length - 1;
  if (
    last?.role === "finish" &&
    passCount >= count * 2 &&
    passCount % count === 0
  ) {
    const perRound = passCount / count;
    const rounds: CourseRound[] = [];
    for (let i = 0; i < count; i++) {
      const slice = timers.slice(i * perRound, (i + 1) * perRound);
      if (i === count - 1) slice.push(last);
      rounds.push({ round: i + 1, timers: slice });
    }
    return rounds;
  }

  return null;
};

const parseMultiplierRounds = (name: string): number | null => {
  const m = name.match(/\b(\d+)\s*[x×]\s*\d/i);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isInteger(n) && n >= 2 && n <= 20 ? n : null;
};

const stationKey = (t: GroupTimerSpec): string => {
  if (!t.ids?.length || t.ids.length > 2) return "";
  return [...t.ids].sort().join("|");
};

const detectRepeatedStationCycle = (
  timers: readonly GroupTimerSpec[],
): CourseRound[] | null => {
  const firstKey = stationKey(timers[0]);
  if (!firstKey) return null;

  const starts: number[] = [];
  for (let i = 0; i < timers.length; i++) {
    if (stationKey(timers[i]) === firstKey) starts.push(i);
  }
  if (starts.length < 2 || starts[0] !== 0) return null;

  const cycleLen = starts[1] - starts[0];
  if (cycleLen < 2) return null;

  for (let i = 1; i < starts.length - 1; i++) {
    if (starts[i + 1] - starts[i] !== cycleLen) return null;
  }

  const lastStart = starts[starts.length - 1];
  const tailLen = timers.length - lastStart;
  const hasTrailingFinish = timers[timers.length - 1]?.role === "finish";
  if (
    tailLen !== cycleLen &&
    !(tailLen === cycleLen + 1 && hasTrailingFinish)
  ) {
    return null;
  }

  return starts.map((start, idx) => ({
    round: idx + 1,
    timers: timers.slice(start, idx + 1 < starts.length ? starts[idx + 1] : timers.length),
  }));
};

const detectPeriodicKmRounds = (
  timers: readonly GroupTimerSpec[],
): CourseRound[] | null => {
  if (timers.length < 6) return null;
  const kms: number[] = [];
  for (const t of timers) {
    if (typeof t.km !== "number" || !Number.isFinite(t.km) || t.km <= 0) {
      return null;
    }
    if (kms.length > 0 && t.km <= kms[kms.length - 1]) return null;
    kms.push(t.km);
  }

  const maxRounds = Math.floor(timers.length / 2);
  for (let n = 2; n <= maxRounds; n++) {
    if (timers.length % n !== 0) continue;
    const perRound = timers.length / n;
    if (perRound < 2) continue;

    let minDelta = Infinity;
    let maxDelta = -Infinity;
    let sumDelta = 0;
    let countDelta = 0;
    for (let r = 1; r < n; r++) {
      for (let j = 0; j < perRound; j++) {
        const delta = kms[r * perRound + j] - kms[(r - 1) * perRound + j];
        if (delta < minDelta) minDelta = delta;
        if (delta > maxDelta) maxDelta = delta;
        sumDelta += delta;
        countDelta += 1;
      }
    }
    const avgDelta = sumDelta / countDelta;
    if (avgDelta < 1) continue;
    const tolerance = Math.max(0.4, avgDelta * 0.12);
    if (maxDelta - minDelta <= tolerance) {
      return chunkByCount(timers, n);
    }
  }

  return null;
};

/**
 * Splits a multi-lap course's split points into per-round groups when each round
 * has multiple splits (e.g. `4x5km` with 4 splits per round). Courses with a
 * single lap or only 1 split per lap return a single round so they stay compact.
 */
export const splitCourseIntoRounds = (group: Group): CourseRound[] => {
  const timers = group.timers ?? [];
  if (timers.length === 0) return [];
  if (timers.length < 4) return [{ round: 1, timers: [...timers] }];

  if (typeof group.rounds === "number" && group.rounds >= 2) {
    const byExplicit = chunkByCount(timers, group.rounds);
    if (byExplicit) return byExplicit;
  }

  const fromName = parseMultiplierRounds(group.name ?? "");
  if (fromName !== null) {
    const byName = chunkByCount(timers, fromName);
    if (byName) return byName;
  }

  const byStation = detectRepeatedStationCycle(timers);
  if (byStation) return byStation;

  const byKm = detectPeriodicKmRounds(timers);
  if (byKm) return byKm;

  return [{ round: 1, timers: [...timers] }];
};
