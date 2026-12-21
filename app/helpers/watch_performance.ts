import {
  type ActivityTypeKey,
  type MotionSample,
  type ParsedDeviceLog,
  msToKmh,
  msToMinPerKm,
} from "./device_log.ts";

export type EffortUnitMode = "pace" | "speed";

export type GradeBandKey =
  | "steepDescent"
  | "descent"
  | "flat"
  | "climb"
  | "steepClimb";

export type PerformanceCurveMetric = "speed" | "power" | "hr";

export interface GapMotionPoint {
  tSec: number;
  gradePct: number | null;
  actualSpeedKmh: number | null;
  actualPaceMinPerKm: number | null;
  gapSpeedMps: number | null;
  gapSpeedKmh: number | null;
  gapPaceMinPerKm: number | null;
  cycleLengthM: number | null;
  vamMph: number | null;
}

export interface PerformanceCurvePoint {
  windowSec: number;
  value: number;
  paceMinPerKm: number | null;
  startSec: number;
  endSec: number;
}

export interface PerformanceCurveSeries {
  metric: PerformanceCurveMetric;
  points: PerformanceCurvePoint[];
  peakShort: PerformanceCurvePoint | null;
  peakEndurance: PerformanceCurvePoint | null;
}

export interface GradeDistributionBin {
  key: GradeBandKey;
  minGradePct: number | null;
  maxGradePct: number | null;
  durationSec: number;
  distanceM: number;
  pctTime: number;
  avgSpeedKmh: number | null;
  avgPaceMinPerKm: number | null;
  avgGapSpeedKmh: number | null;
  avgGapPaceMinPerKm: number | null;
  avgCadenceSpm: number | null;
  avgHrBpm: number | null;
}

export interface HalfSplitSummary {
  firstHalfDurationSec: number;
  secondHalfDurationSec: number;
  firstHalfSpeedKmh: number | null;
  secondHalfSpeedKmh: number | null;
  firstHalfPaceMinPerKm: number | null;
  secondHalfPaceMinPerKm: number | null;
  firstHalfGapSpeedKmh: number | null;
  secondHalfGapSpeedKmh: number | null;
  firstHalfGapPaceMinPerKm: number | null;
  secondHalfGapPaceMinPerKm: number | null;
  /** Positive = 2nd half faster (% speed gain); negative = 2nd half slower */
  speedChangePct: number | null;
  gapChangePct: number | null;
}

export interface LapEfficiencyBar {
  windowIndex: number;
  labelIndex: number;
  startSec: number;
  endSec: number;
  durationSec: number;
  distanceM: number | null;
  ascentM: number | null;
  descentM: number | null;
  avgSpeedKmh: number | null;
  avgPaceMinPerKm: number | null;
  avgGapSpeedKmh: number | null;
  avgGapPaceMinPerKm: number | null;
  avgCadenceSpm: number | null;
  avgCycleLengthM: number | null;
  vamMph: number | null;
  avgHrBpm: number | null;
}

export interface AerobicDecouplingResult {
  available: boolean;
  basis: "gapSpeed" | "power" | "none";
  unitKind: "mPerBeat" | "wPerBeat" | "none";
  firstHalfEf: number | null;
  secondHalfEf: number | null;
  /** Positive = cardiac drift / efficiency drop in 2nd half */
  decouplingPct: number | null;
  avgHrBpm: number | null;
  points: { tSec: number; ef: number | null; hrBpm: number | null }[];
}

export interface DerivedHrZoneBin {
  zone: 1 | 2 | 3 | 4 | 5;
  lowerBpm: number | null;
  upperBpm: number | null;
  durationSec: number;
  pct: number;
}

export interface WatchPerformanceSummary {
  unitMode: EffortUnitMode;
  hasGapStream: boolean;
  hasCycleLength: boolean;
  hasVam: boolean;
  avgGapSpeedKmh: number | null;
  avgGapPaceMinPerKm: number | null;
  maxGradePct: number | null;
  minGradePct: number | null;
  peakVamMph: number | null;
  avgVamClimbingMph: number | null;
  avgCycleLengthM: number | null;
  gapStream: GapMotionPoint[];
  curves: {
    speed: PerformanceCurveSeries | null;
    power: PerformanceCurveSeries | null;
    hr: PerformanceCurveSeries | null;
  };
  gradeDistribution: GradeDistributionBin[];
  halfSplit: HalfSplitSummary | null;
  lapEfficiency: LapEfficiencyBar[];
  aerobicDecoupling: AerobicDecouplingResult;
  derivedHrZones: DerivedHrZoneBin[];
}

export interface SampledPerformance {
  gradePct: number | null;
  gapSpeedKmh: number | null;
  gapPaceMinPerKm: number | null;
  cycleLengthM: number | null;
  vamMph: number | null;
  ef: number | null;
}

const MAX_GRADE_SEARCH_SAMPLES = 12;
const GRADE_TARGET_DIST_M = 15;
const GRADE_MIN_DIST_M = 10;
const GRADE_CLAMP_PCT = 35;
const VAM_FALLBACK_MIN_DT_SEC = 4;
const VAM_MAX_MPH = 4000;
const MAX_DT_WEIGHT_SEC = 30;
const MAX_INTERP_GAP_SEC = 15;
const MAX_CURVE_GRID_SEC = 172_800;

const CURVE_DURATIONS_SEC = [
  5, 10, 15, 30, 45, 60, 120, 180, 300, 600, 900, 1200, 1800, 2700, 3600, 5400,
  7200,
] as const;

const GRADE_BAND_DEFS: {
  key: GradeBandKey;
  minGradePct: number | null;
  maxGradePct: number | null;
}[] = [
  { key: "steepDescent", minGradePct: null, maxGradePct: -6 },
  { key: "descent", minGradePct: -6, maxGradePct: -2 },
  { key: "flat", minGradePct: -2, maxGradePct: 2 },
  { key: "climb", minGradePct: 2, maxGradePct: 6 },
  { key: "steepClimb", minGradePct: 6, maxGradePct: null },
];

const clamp = (value: number, min: number, max: number): number =>
  value < min ? min : value > max ? max : value;

const finiteOrNull = (value: number | null | undefined): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

const speedKmhToPace = (kmh: number | null): number | null =>
  kmh !== null && Number.isFinite(kmh) && kmh > 0.18
    ? finiteOrNull(msToMinPerKm(kmh / 3.6))
    : null;

export const prefersPaceUnit = (activityKey: ActivityTypeKey): boolean => {
  switch (activityKey) {
    case "running":
    case "trailRunning":
    case "walking":
    case "hiking":
    case "trekking":
    case "swimming":
    case "openWaterSwimming":
      return true;
    default:
      return false;
  }
};

export const effortUnitMode = (activityKey: ActivityTypeKey): EffortUnitMode =>
  prefersPaceUnit(activityKey) ? "pace" : "speed";

export const computeGradeCostFactor = (gradePct: number): number => {
  if (!Number.isFinite(gradePct)) return 1;
  const g = clamp(gradePct, -GRADE_CLAMP_PCT, GRADE_CLAMP_PCT) / 100;
  return clamp(1 + 3.2 * g + 18 * g * g - 12 * g * g * g, 0.55, 3.5);
};

const sampleDt = (
  motion: readonly MotionSample[],
  index: number,
  maxDt = MAX_DT_WEIGHT_SEC,
): number => {
  const n = motion.length;
  if (n === 0) return 0;
  let dt = 1;
  if (index + 1 < n) {
    dt = Math.max(0, motion[index + 1].tSec - motion[index].tSec);
  } else if (index > 0) {
    dt = Math.max(0, motion[index].tSec - motion[index - 1].tSec);
  }
  if (!Number.isFinite(dt) || dt <= 0) dt = 1;
  return Math.min(maxDt, dt);
};

const hasCompleteAltDist = (s: MotionSample): boolean =>
  s.altitudeM !== null &&
  Number.isFinite(s.altitudeM) &&
  s.distanceM !== null &&
  Number.isFinite(s.distanceM);

const computeSmoothedGradeAt = (
  motion: readonly MotionSample[],
  index: number,
): number | null => {
  const n = motion.length;
  const minL = Math.max(0, index - MAX_GRADE_SEARCH_SAMPLES);
  const maxR = Math.min(n - 1, index + MAX_GRADE_SEARCH_SAMPLES);

  let left = -1;
  for (let k = index; k >= minL; k--) {
    if (hasCompleteAltDist(motion[k])) {
      left = k;
      break;
    }
  }
  if (left < 0) return null;

  let right = -1;
  for (let k = index; k <= maxR; k++) {
    if (hasCompleteAltDist(motion[k])) {
      right = k;
      break;
    }
  }
  if (right < 0) return null;

  while (
    left === right ||
    (motion[right].distanceM as number) - (motion[left].distanceM as number) <
      GRADE_TARGET_DIST_M
  ) {
    let nextL = -1;
    for (let k = left - 1; k >= minL; k--) {
      if (hasCompleteAltDist(motion[k])) {
        nextL = k;
        break;
      }
    }
    let nextR = -1;
    for (let k = right + 1; k <= maxR; k++) {
      if (hasCompleteAltDist(motion[k])) {
        nextR = k;
        break;
      }
    }

    if (nextL < 0 && nextR < 0) break;
    if (nextL >= 0 && nextR >= 0) {
      if (left === right) {
        left = nextL;
        right = nextR;
      } else if (index - nextL <= nextR - index) {
        left = nextL;
      } else {
        right = nextR;
      }
    } else if (nextL >= 0) {
      left = nextL;
    } else {
      right = nextR;
    }
  }

  if (left >= right) return null;
  const deltaD =
    (motion[right].distanceM as number) - (motion[left].distanceM as number);
  if (!Number.isFinite(deltaD) || deltaD < GRADE_MIN_DIST_M) return null;

  const deltaAlt =
    (motion[right].altitudeM as number) - (motion[left].altitudeM as number);
  if (!Number.isFinite(deltaAlt)) return null;

  return clamp((deltaAlt / deltaD) * 100, -GRADE_CLAMP_PCT, GRADE_CLAMP_PCT);
};

const computeFallbackVerticalSpeedAt = (
  motion: readonly MotionSample[],
  index: number,
): number | null => {
  const n = motion.length;
  const minL = Math.max(0, index - MAX_GRADE_SEARCH_SAMPLES);
  const maxR = Math.min(n - 1, index + MAX_GRADE_SEARCH_SAMPLES);

  const hasAlt = (s: MotionSample) =>
    s.altitudeM !== null && Number.isFinite(s.altitudeM);

  let left = -1;
  for (let k = index; k >= minL; k--) {
    if (hasAlt(motion[k])) {
      left = k;
      break;
    }
  }
  if (left < 0) return null;

  let right = -1;
  for (let k = index; k <= maxR; k++) {
    if (hasAlt(motion[k])) {
      right = k;
      break;
    }
  }
  if (right < 0) return null;

  while (
    left === right ||
    motion[right].tSec - motion[left].tSec < VAM_FALLBACK_MIN_DT_SEC
  ) {
    let nextL = -1;
    for (let k = left - 1; k >= minL; k--) {
      if (hasAlt(motion[k])) {
        nextL = k;
        break;
      }
    }
    let nextR = -1;
    for (let k = right + 1; k <= maxR; k++) {
      if (hasAlt(motion[k])) {
        nextR = k;
        break;
      }
    }
    if (nextL < 0 && nextR < 0) break;
    if (nextL >= 0 && nextR >= 0) {
      if (left === right) {
        left = nextL;
        right = nextR;
      } else if (index - nextL <= nextR - index) {
        left = nextL;
      } else {
        right = nextR;
      }
    } else if (nextL >= 0) {
      left = nextL;
    } else {
      right = nextR;
    }
  }

  if (left >= right) return null;
  const dt = motion[right].tSec - motion[left].tSec;
  if (!Number.isFinite(dt) || dt < VAM_FALLBACK_MIN_DT_SEC) return null;

  const dAlt =
    (motion[right].altitudeM as number) - (motion[left].altitudeM as number);
  return Number.isFinite(dAlt) ? dAlt / dt : null;
};

const classifyGradeBand = (gradePct: number): GradeBandKey => {
  switch (true) {
    case gradePct < -6:
      return "steepDescent";
    case gradePct < -2:
      return "descent";
    case gradePct <= 2:
      return "flat";
    case gradePct <= 6:
      return "climb";
    default:
      return "steepClimb";
  }
};

const buildPerformanceCurve = (
  metric: PerformanceCurveMetric,
  motion: readonly MotionSample[],
  durationSec: number,
): PerformanceCurveSeries | null => {
  const valid: { tSec: number; value: number }[] = [];
  for (const m of motion) {
    if (!Number.isFinite(m.tSec) || m.tSec < 0) continue;
    let raw: number | null = null;
    switch (metric) {
      case "speed": {
        if (
          m.speedMps !== null &&
          Number.isFinite(m.speedMps) &&
          m.speedMps >= 0
        ) {
          raw = msToKmh(m.speedMps);
        }
        break;
      }
      case "power": {
        if (m.powerW !== null && Number.isFinite(m.powerW) && m.powerW >= 0) {
          raw = m.powerW;
        }
        break;
      }
      case "hr": {
        if (m.hrBpm !== null && Number.isFinite(m.hrBpm) && m.hrBpm >= 30) {
          raw = m.hrBpm;
        }
        break;
      }
    }
    if (raw !== null && Number.isFinite(raw)) {
      valid.push({ tSec: m.tSec, value: raw });
    }
  }

  if (valid.length < 2) return null;

  const minValidT = valid[0].tSec;
  const maxValidT = valid[valid.length - 1].tSec;
  const gridN = Math.min(MAX_CURVE_GRID_SEC, Math.floor(maxValidT) + 1);
  const maxEnd =
    durationSec >= 5 ? Math.min(gridN, Math.floor(durationSec)) : gridN;
  if (maxEnd < 5) return null;

  const values = new Float64Array(gridN);
  const invalid = new Uint8Array(gridN);
  invalid.fill(1);

  const minSlot = minValidT > 0 ? Math.ceil(minValidT) : 0;

  for (let j = 0; j < valid.length - 1; j++) {
    const p0 = valid[j];
    const p1 = valid[j + 1];
    const dt = p1.tSec - p0.tSec;
    if (!Number.isFinite(dt) || dt < 0 || dt > MAX_INTERP_GAP_SEC) continue;

    const tStart = Math.max(minSlot, Math.ceil(p0.tSec));
    const tEnd = Math.min(gridN - 1, Math.floor(p1.tSec));
    for (let t = tStart; t <= tEnd; t++) {
      const alpha = dt > 0 ? (t - p0.tSec) / dt : 0;
      const interp = p0.value + (p1.value - p0.value) * alpha;
      if (Number.isFinite(interp)) {
        values[t] = interp;
        invalid[t] = 0;
      }
    }
  }

  // Enforce leading [0, ceil(minValidT)) invalidation explicitly.
  for (let t = 0; t < Math.min(gridN, minSlot); t++) {
    invalid[t] = 1;
  }

  const prefixSum = new Float64Array(maxEnd + 1);
  const invalidCount = new Int32Array(maxEnd + 1);

  let maxContigRun = 0;
  let curRun = 0;
  for (let i = 0; i < maxEnd; i++) {
    const isInv = invalid[i] !== 0;
    prefixSum[i + 1] = prefixSum[i] + (isInv ? 0 : values[i]);
    invalidCount[i + 1] = invalidCount[i] + (isInv ? 1 : 0);
    if (isInv) {
      curRun = 0;
    } else {
      curRun++;
      if (curRun > maxContigRun) maxContigRun = curRun;
    }
  }

  if (maxContigRun < 5) return null;

  const candidateDurations: number[] = CURVE_DURATIONS_SEC.filter(
    (d) => d <= maxContigRun,
  );
  if (
    maxContigRun >= 5 &&
    !candidateDurations.includes(maxContigRun)
  ) {
    candidateDurations.push(maxContigRun);
  }
  candidateDurations.sort((a, b) => a - b);

  const points: PerformanceCurvePoint[] = [];
  for (const w of candidateDurations) {
    let bestVal = -Infinity;
    let bestStart = 0;
    for (let s = 0; s <= maxEnd - w; s++) {
      if (invalidCount[s + w] - invalidCount[s] === 0) {
        const avg = (prefixSum[s + w] - prefixSum[s]) / w;
        if (Number.isFinite(avg) && avg > bestVal) {
          bestVal = avg;
          bestStart = s;
        }
      }
    }
    if (Number.isFinite(bestVal) && bestVal > -Infinity) {
      points.push({
        windowSec: w,
        value: bestVal,
        paceMinPerKm: metric === "speed" ? speedKmhToPace(bestVal) : null,
        startSec: bestStart,
        endSec: bestStart + w,
      });
    }
  }

  if (points.length < 2) return null;

  // Enforce monotonic non-increasing envelope from longest to shortest duration.
  for (let i = points.length - 2; i >= 0; i--) {
    if (points[i].value < points[i + 1].value) {
      const clampedVal = points[i + 1].value;
      points[i] = {
        ...points[i],
        value: clampedVal,
        paceMinPerKm: metric === "speed" ? speedKmhToPace(clampedVal) : null,
      };
    }
  }

  const peakShort = points.find((p) => p.windowSec === 15) ?? points[0] ?? null;
  const peakEndurance =
    points.find((p) => p.windowSec === 1200) ??
    points.find((p) => p.windowSec === 600) ??
    points.at(-1) ??
    null;

  return {
    metric,
    points,
    peakShort,
    peakEndurance,
  };
};

interface WeightedAccum {
  sum: number;
  weight: number;
}

const addWeighted = (
  acc: WeightedAccum,
  value: number | null,
  weight: number,
): void => {
  if (
    value !== null &&
    Number.isFinite(value) &&
    Number.isFinite(weight) &&
    weight > 0
  ) {
    acc.sum += value * weight;
    acc.weight += weight;
  }
};

const finishWeighted = (acc: WeightedAccum): number | null =>
  acc.weight > 0 ? finiteOrNull(acc.sum / acc.weight) : null;

const computeHalfSplit = (
  motion: readonly MotionSample[],
  gapStream: readonly GapMotionPoint[],
): HalfSplitSummary | null => {
  const validIndices: number[] = [];
  for (let i = 0; i < motion.length; i++) {
    const s = motion[i].speedMps;
    if (s !== null && Number.isFinite(s) && s >= 0) {
      validIndices.push(i);
    }
  }
  if (validIndices.length < 4) return null;

  const tMin = motion[validIndices[0]].tSec;
  const tMax = motion[validIndices[validIndices.length - 1]].tSec;
  if (!Number.isFinite(tMin) || !Number.isFinite(tMax) || tMax - tMin < 20) {
    return null;
  }
  const tMid = (tMin + tMax) / 2;

  let firstDur = 0;
  let secondDur = 0;
  const firstSpeed: WeightedAccum = { sum: 0, weight: 0 };
  const secondSpeed: WeightedAccum = { sum: 0, weight: 0 };
  const firstGap: WeightedAccum = { sum: 0, weight: 0 };
  const secondGap: WeightedAccum = { sum: 0, weight: 0 };

  for (const idx of validIndices) {
    const m = motion[idx];
    const g = gapStream[idx];
    const dt = sampleDt(motion, idx);
    if (m.tSec < tMid) {
      firstDur += dt;
      addWeighted(firstSpeed, m.speedKmh, dt);
      addWeighted(firstGap, g.gapSpeedKmh, dt);
    } else {
      secondDur += dt;
      addWeighted(secondSpeed, m.speedKmh, dt);
      addWeighted(secondGap, g.gapSpeedKmh, dt);
    }
  }

  const firstHalfSpeedKmh = finishWeighted(firstSpeed);
  const secondHalfSpeedKmh = finishWeighted(secondSpeed);
  const firstHalfGapSpeedKmh = finishWeighted(firstGap);
  const secondHalfGapSpeedKmh = finishWeighted(secondGap);

  const speedChangePct =
    firstHalfSpeedKmh !== null &&
    firstHalfSpeedKmh > 1e-6 &&
    secondHalfSpeedKmh !== null
      ? finiteOrNull(
          ((secondHalfSpeedKmh - firstHalfSpeedKmh) / firstHalfSpeedKmh) * 100,
        )
      : null;

  const gapChangePct =
    firstHalfGapSpeedKmh !== null &&
    firstHalfGapSpeedKmh > 1e-6 &&
    secondHalfGapSpeedKmh !== null
      ? finiteOrNull(
          ((secondHalfGapSpeedKmh - firstHalfGapSpeedKmh) /
            firstHalfGapSpeedKmh) *
            100,
        )
      : null;

  return {
    firstHalfDurationSec: firstDur,
    secondHalfDurationSec: secondDur,
    firstHalfSpeedKmh,
    secondHalfSpeedKmh,
    firstHalfPaceMinPerKm: speedKmhToPace(firstHalfSpeedKmh),
    secondHalfPaceMinPerKm: speedKmhToPace(secondHalfSpeedKmh),
    firstHalfGapSpeedKmh,
    secondHalfGapSpeedKmh,
    firstHalfGapPaceMinPerKm: speedKmhToPace(firstHalfGapSpeedKmh),
    secondHalfGapPaceMinPerKm: speedKmhToPace(secondHalfGapSpeedKmh),
    speedChangePct,
    gapChangePct,
  };
};

const computeLapEfficiency = (
  parsed: ParsedDeviceLog,
  gapStream: readonly GapMotionPoint[],
): LapEfficiencyBar[] => {
  const autolaps = parsed.windows.filter((w) => w.type === "Autolap");
  const targetWindows =
    autolaps.length > 0
      ? autolaps
      : parsed.windows.filter((w) => w.type === "Lap");

  const motion = parsed.samples.motion;
  const bars: LapEfficiencyBar[] = [];

  for (let wIdx = 0; wIdx < targetWindows.length; wIdx++) {
    const w = targetWindows[wIdx];
    const speedAcc: WeightedAccum = { sum: 0, weight: 0 };
    const gapAcc: WeightedAccum = { sum: 0, weight: 0 };
    const cadAcc: WeightedAccum = { sum: 0, weight: 0 };
    const cycleAcc: WeightedAccum = { sum: 0, weight: 0 };
    const vamAcc: WeightedAccum = { sum: 0, weight: 0 };
    const hrAcc: WeightedAccum = { sum: 0, weight: 0 };

    for (let i = 0; i < motion.length; i++) {
      const m = motion[i];
      if (m.tSec < w.startSec || m.tSec > w.endSec) continue;
      const g = gapStream[i];
      const dt = sampleDt(motion, i);

      if (m.speedKmh !== null && m.speedMps !== null && m.speedMps >= 0) {
        addWeighted(speedAcc, m.speedKmh, dt);
      }
      addWeighted(gapAcc, g.gapSpeedKmh, dt);
      addWeighted(cadAcc, m.cadenceSpm, dt);
      addWeighted(cycleAcc, g.cycleLengthM, dt);
      if (g.vamMph !== null && g.vamMph > 0) {
        addWeighted(vamAcc, g.vamMph, dt);
      }
      addWeighted(hrAcc, m.hrBpm, dt);
    }

    const avgSpeedKmh = finishWeighted(speedAcc) ?? finiteOrNull(w.speed.avgKmh);
    const avgGapSpeedKmh = finishWeighted(gapAcc);
    const avgCadenceSpm =
      finishWeighted(cadAcc) ?? finiteOrNull(w.cadence.avgSpm);
    const avgCycleLengthM = finishWeighted(cycleAcc);
    const avgHrBpm = finishWeighted(hrAcc) ?? finiteOrNull(w.hr.avgBpm);

    let vamMph = finishWeighted(vamAcc);
    if (
      vamMph === null &&
      w.ascentM !== null &&
      Number.isFinite(w.ascentM) &&
      w.durationSec > 0
    ) {
      const climbT =
        w.ascentTimeSec !== null && w.ascentTimeSec > 0
          ? w.ascentTimeSec
          : w.durationSec;
      vamMph = clamp((w.ascentM / climbT) * 3600, 0, VAM_MAX_MPH);
    }

    bars.push({
      windowIndex: w.index,
      labelIndex: wIdx + 1,
      startSec: w.startSec,
      endSec: w.endSec,
      durationSec: w.durationSec,
      distanceM: finiteOrNull(w.distanceM),
      ascentM: finiteOrNull(w.ascentM),
      descentM: finiteOrNull(w.descentM),
      avgSpeedKmh,
      avgPaceMinPerKm: speedKmhToPace(avgSpeedKmh),
      avgGapSpeedKmh,
      avgGapPaceMinPerKm: speedKmhToPace(avgGapSpeedKmh),
      avgCadenceSpm,
      avgCycleLengthM,
      vamMph,
      avgHrBpm,
    });
  }

  return bars;
};

const EMPTY_DECOUPLING: AerobicDecouplingResult = {
  available: false,
  basis: "none",
  unitKind: "none",
  firstHalfEf: null,
  secondHalfEf: null,
  decouplingPct: null,
  avgHrBpm: null,
  points: [],
};

const computeAerobicDecoupling = (
  parsed: ParsedDeviceLog,
  gapStream: readonly GapMotionPoint[],
): AerobicDecouplingResult => {
  if (!parsed.channelAvailability.hasHr) return EMPTY_DECOUPLING;

  const motion = parsed.samples.motion;
  const powerEligible: { idx: number; tSec: number; ef: number; hrBpm: number }[] =
    [];
  const speedEligible: { idx: number; tSec: number; ef: number; hrBpm: number }[] =
    [];

  for (let i = 0; i < motion.length; i++) {
    const m = motion[i];
    const g = gapStream[i];
    if (m.hrBpm === null || !Number.isFinite(m.hrBpm) || m.hrBpm < 40) {
      continue;
    }

    if (
      parsed.channelAvailability.hasPower &&
      m.powerW !== null &&
      Number.isFinite(m.powerW) &&
      m.powerW > 0
    ) {
      const ef = m.powerW / m.hrBpm;
      if (Number.isFinite(ef)) {
        powerEligible.push({ idx: i, tSec: m.tSec, ef, hrBpm: m.hrBpm });
      }
    }

    const effSpeedMps =
      g.gapSpeedMps !== null && Number.isFinite(g.gapSpeedMps)
        ? g.gapSpeedMps
        : m.speedMps !== null && Number.isFinite(m.speedMps)
          ? m.speedMps
          : null;
    if (effSpeedMps !== null && effSpeedMps > 0.3) {
      const ef = (effSpeedMps * 60) / m.hrBpm;
      if (Number.isFinite(ef)) {
        speedEligible.push({ idx: i, tSec: m.tSec, ef, hrBpm: m.hrBpm });
      }
    }
  }

  let basis: "power" | "gapSpeed" | "none" = "none";
  let eligible: { idx: number; tSec: number; ef: number; hrBpm: number }[] = [];

  if (
    powerEligible.length >= 4 &&
    powerEligible[powerEligible.length - 1].tSec - powerEligible[0].tSec >= 60
  ) {
    basis = "power";
    eligible = powerEligible;
  } else if (
    speedEligible.length >= 4 &&
    speedEligible[speedEligible.length - 1].tSec - speedEligible[0].tSec >= 60
  ) {
    basis = "gapSpeed";
    eligible = speedEligible;
  } else {
    return EMPTY_DECOUPLING;
  }

  const tMin = eligible[0].tSec;
  const tMax = eligible[eligible.length - 1].tSec;
  const tMid = (tMin + tMax) / 2;

  const firstAcc: WeightedAccum = { sum: 0, weight: 0 };
  const secondAcc: WeightedAccum = { sum: 0, weight: 0 };
  const hrAcc: WeightedAccum = { sum: 0, weight: 0 };
  const efByIdx = new Map<number, number>();

  for (const item of eligible) {
    const dt = sampleDt(motion, item.idx);
    efByIdx.set(item.idx, item.ef);
    addWeighted(hrAcc, item.hrBpm, dt);
    if (item.tSec < tMid) {
      addWeighted(firstAcc, item.ef, dt);
    } else {
      addWeighted(secondAcc, item.ef, dt);
    }
  }

  const firstHalfEf = finishWeighted(firstAcc);
  const secondHalfEf = finishWeighted(secondAcc);
  const avgHrBpm = finishWeighted(hrAcc);
  const decouplingPct =
    firstHalfEf !== null && firstHalfEf > 1e-6 && secondHalfEf !== null
      ? finiteOrNull(((firstHalfEf - secondHalfEf) / firstHalfEf) * 100)
      : null;

  const points = motion.map((m, i) => ({
    tSec: m.tSec,
    ef: efByIdx.get(i) ?? null,
    hrBpm:
      m.hrBpm !== null && Number.isFinite(m.hrBpm) && m.hrBpm >= 30
        ? m.hrBpm
        : null,
  }));

  return {
    available: true,
    basis,
    unitKind: basis === "power" ? "wPerBeat" : "mPerBeat",
    firstHalfEf,
    secondHalfEf,
    decouplingPct,
    avgHrBpm,
    points,
  };
};

const computeDerivedHrZones = (
  parsed: ParsedDeviceLog,
): DerivedHrZoneBin[] => {
  if (!parsed.channelAvailability.hasHr) return [];
  if (parsed.header.hrZones.some((z) => z.durationSec > 0)) return [];

  const zLimits = parsed.header.hrZones.slice(1, 5).map((z) => z.lowerLimitBpm);
  let thresholds: [number, number, number, number] | null = null;

  if (
    zLimits.length === 4 &&
    zLimits.every((v): v is number => v !== null && Number.isFinite(v) && v > 0) &&
    zLimits[0] < zLimits[1] &&
    zLimits[1] < zLimits[2] &&
    zLimits[2] < zLimits[3]
  ) {
    thresholds = [zLimits[0], zLimits[1], zLimits[2], zLimits[3]];
  } else if (
    parsed.header.personalMaxHrBpm !== null &&
    Number.isFinite(parsed.header.personalMaxHrBpm) &&
    parsed.header.personalMaxHrBpm >= 100
  ) {
    const maxHr = parsed.header.personalMaxHrBpm;
    thresholds = [0.6 * maxHr, 0.7 * maxHr, 0.8 * maxHr, 0.9 * maxHr];
  }

  if (!thresholds) return [];

  const [z2, z3, z4, z5] = thresholds;
  const durations = [0, 0, 0, 0, 0];
  let totalDur = 0;

  const motion = parsed.samples.motion;
  for (let i = 0; i < motion.length; i++) {
    const hr = motion[i].hrBpm;
    if (hr === null || !Number.isFinite(hr) || hr < 30) continue;
    const dt = sampleDt(motion, i);
    let zoneIdx: number;
    switch (true) {
      case hr < z2:
        zoneIdx = 0;
        break;
      case hr < z3:
        zoneIdx = 1;
        break;
      case hr < z4:
        zoneIdx = 2;
        break;
      case hr < z5:
        zoneIdx = 3;
        break;
      default:
        zoneIdx = 4;
        break;
    }
    durations[zoneIdx] += dt;
    totalDur += dt;
  }

  if (totalDur <= 0) return [];

  const zoneNumbers: (1 | 2 | 3 | 4 | 5)[] = [1, 2, 3, 4, 5];
  return zoneNumbers.map((zone, idx) => ({
    zone,
    lowerBpm: idx === 0 ? null : thresholds[idx - 1],
    upperBpm: idx < 4 ? thresholds[idx] : null,
    durationSec: durations[idx],
    pct: (durations[idx] / totalDur) * 100,
  }));
};

export const computeWatchPerformance = (
  parsed: ParsedDeviceLog,
): WatchPerformanceSummary => {
  const unitMode = effortUnitMode(parsed.header.activityTypeKey);
  const motion = parsed.samples.motion;
  const hasAnyVerticalSpeed = motion.some(
    (m) => m.verticalSpeedMps !== null && Number.isFinite(m.verticalSpeedMps),
  );

  const gapStream: GapMotionPoint[] = [];

  let validGradeCount = 0;
  let validCycleCount = 0;
  let validVamCount = 0;
  let maxGradePct: number | null = null;
  let minGradePct: number | null = null;
  let peakVamMph: number | null = null;

  const avgGapAcc: WeightedAccum = { sum: 0, weight: 0 };
  const avgCycleAcc: WeightedAccum = { sum: 0, weight: 0 };
  const avgVamClimbAcc: WeightedAccum = { sum: 0, weight: 0 };

  for (let i = 0; i < motion.length; i++) {
    const m = motion[i];
    const dt = sampleDt(motion, i);

    const gradePct = computeSmoothedGradeAt(motion, i);
    if (gradePct !== null) {
      validGradeCount++;
      if (maxGradePct === null || gradePct > maxGradePct) {
        maxGradePct = gradePct;
      }
      if (minGradePct === null || gradePct < minGradePct) {
        minGradePct = gradePct;
      }
    }

    const speedMps =
      m.speedMps !== null && Number.isFinite(m.speedMps) ? m.speedMps : null;
    const actualSpeedKmh =
      speedMps !== null && speedMps >= 0 ? finiteOrNull(msToKmh(speedMps)) : null;
    const actualPaceMinPerKm =
      speedMps !== null && speedMps > 0.05
        ? finiteOrNull(msToMinPerKm(speedMps))
        : null;

    const gapSpeedMps =
      speedMps !== null && speedMps > 0.05 && gradePct !== null
        ? finiteOrNull(speedMps * computeGradeCostFactor(gradePct))
        : null;
    const gapSpeedKmh =
      gapSpeedMps !== null ? finiteOrNull(msToKmh(gapSpeedMps)) : null;
    const gapPaceMinPerKm =
      gapSpeedMps !== null ? finiteOrNull(msToMinPerKm(gapSpeedMps)) : null;

    addWeighted(avgGapAcc, gapSpeedKmh, dt);

    const cadenceHz =
      m.cadenceHz !== null && Number.isFinite(m.cadenceHz) ? m.cadenceHz : null;
    const cycleLengthM =
      cadenceHz !== null &&
      cadenceHz >= 0.4 &&
      speedMps !== null &&
      speedMps >= 0.3
        ? clamp(speedMps / cadenceHz, 0.2, 25)
        : null;
    if (cycleLengthM !== null) {
      validCycleCount++;
      addWeighted(avgCycleAcc, cycleLengthM, dt);
    }

    const vsMps = hasAnyVerticalSpeed
      ? m.verticalSpeedMps !== null && Number.isFinite(m.verticalSpeedMps)
        ? m.verticalSpeedMps
        : null
      : computeFallbackVerticalSpeedAt(motion, i);

    const vamMph =
      vsMps !== null
        ? clamp(vsMps > 0 ? vsMps * 3600 : 0, 0, VAM_MAX_MPH)
        : null;
    if (vamMph !== null) {
      validVamCount++;
      if (peakVamMph === null || vamMph > peakVamMph) {
        peakVamMph = vamMph;
      }
      if (
        (vsMps !== null && vsMps > 0.05) ||
        (gradePct !== null && gradePct >= 2)
      ) {
        addWeighted(avgVamClimbAcc, vamMph, dt);
      }
    }

    gapStream.push({
      tSec: m.tSec,
      gradePct,
      actualSpeedKmh,
      actualPaceMinPerKm,
      gapSpeedMps,
      gapSpeedKmh,
      gapPaceMinPerKm,
      cycleLengthM,
      vamMph,
    });
  }

  // Grade distribution across 5 bands.
  const bandAccum = new Map<
    GradeBandKey,
    {
      durationSec: number;
      distanceM: number;
      speed: WeightedAccum;
      gap: WeightedAccum;
      cadence: WeightedAccum;
      hr: WeightedAccum;
    }
  >();
  for (const def of GRADE_BAND_DEFS) {
    bandAccum.set(def.key, {
      durationSec: 0,
      distanceM: 0,
      speed: { sum: 0, weight: 0 },
      gap: { sum: 0, weight: 0 },
      cadence: { sum: 0, weight: 0 },
      hr: { sum: 0, weight: 0 },
    });
  }

  let totalBandDur = 0;
  for (let i = 0; i < motion.length; i++) {
    const g = gapStream[i];
    if (g.gradePct === null) continue;
    const m = motion[i];
    const dt = sampleDt(motion, i);
    const bandKey = classifyGradeBand(g.gradePct);
    const acc = bandAccum.get(bandKey)!;

    acc.durationSec += dt;
    totalBandDur += dt;

    let segDist = 0;
    if (
      i + 1 < motion.length &&
      m.distanceM !== null &&
      motion[i + 1].distanceM !== null &&
      (motion[i + 1].distanceM as number) >= m.distanceM &&
      motion[i + 1].tSec - m.tSec <= MAX_DT_WEIGHT_SEC
    ) {
      segDist = (motion[i + 1].distanceM as number) - m.distanceM;
    } else if (m.speedMps !== null && Number.isFinite(m.speedMps) && m.speedMps >= 0) {
      segDist = m.speedMps * dt;
    }
    if (Number.isFinite(segDist) && segDist > 0) {
      acc.distanceM += segDist;
    }

    addWeighted(acc.speed, g.actualSpeedKmh, dt);
    addWeighted(acc.gap, g.gapSpeedKmh, dt);
    addWeighted(acc.cadence, m.cadenceSpm, dt);
    addWeighted(acc.hr, m.hrBpm, dt);
  }

  const gradeDistribution: GradeDistributionBin[] = GRADE_BAND_DEFS.map(
    (def) => {
      const acc = bandAccum.get(def.key)!;
      const avgSpeedKmh = finishWeighted(acc.speed);
      const avgGapSpeedKmh = finishWeighted(acc.gap);
      return {
        key: def.key,
        minGradePct: def.minGradePct,
        maxGradePct: def.maxGradePct,
        durationSec: acc.durationSec,
        distanceM: acc.distanceM,
        pctTime: totalBandDur > 0 ? (acc.durationSec / totalBandDur) * 100 : 0,
        avgSpeedKmh,
        avgPaceMinPerKm: speedKmhToPace(avgSpeedKmh),
        avgGapSpeedKmh,
        avgGapPaceMinPerKm: speedKmhToPace(avgGapSpeedKmh),
        avgCadenceSpm: finishWeighted(acc.cadence),
        avgHrBpm: finishWeighted(acc.hr),
      };
    },
  );

  const avgGapSpeedKmh = finishWeighted(avgGapAcc);
  const speedCurve = buildPerformanceCurve("speed", motion, parsed.durationSec);
  const powerCurve = parsed.channelAvailability.hasPower
    ? buildPerformanceCurve("power", motion, parsed.durationSec)
    : null;
  const hrCurve = parsed.channelAvailability.hasHr
    ? buildPerformanceCurve("hr", motion, parsed.durationSec)
    : null;

  const halfSplit = computeHalfSplit(motion, gapStream);
  const lapEfficiency = computeLapEfficiency(parsed, gapStream);
  const aerobicDecoupling = computeAerobicDecoupling(parsed, gapStream);
  const derivedHrZones = computeDerivedHrZones(parsed);

  return {
    unitMode,
    hasGapStream: validGradeCount >= 2,
    hasCycleLength: validCycleCount >= 2,
    hasVam: validVamCount >= 2,
    avgGapSpeedKmh,
    avgGapPaceMinPerKm: speedKmhToPace(avgGapSpeedKmh),
    maxGradePct,
    minGradePct,
    peakVamMph,
    avgVamClimbingMph: finishWeighted(avgVamClimbAcc),
    avgCycleLengthM: finishWeighted(avgCycleAcc),
    gapStream,
    curves: {
      speed: speedCurve,
      power: powerCurve,
      hr: hrCurve,
    },
    gradeDistribution,
    halfSplit,
    lapEfficiency,
    aerobicDecoupling,
    derivedHrZones,
  };
};

interface Bracket<T> {
  prev: T;
  next: T;
  alpha: number;
  nearer: T;
  gapSec: number;
}

const findPerfBracket = <T extends { tSec: number }>(
  arr: readonly T[],
  tSec: number,
): Bracket<T> | null => {
  const n = arr.length;
  if (n === 0) return null;
  if (tSec <= arr[0].tSec) {
    return {
      prev: arr[0],
      next: arr[0],
      alpha: 0,
      nearer: arr[0],
      gapSec: 0,
    };
  }
  if (tSec >= arr[n - 1].tSec) {
    const last = arr[n - 1];
    return {
      prev: last,
      next: last,
      alpha: 0,
      nearer: last,
      gapSec: 0,
    };
  }

  let lo = 0;
  let hi = n - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid].tSec <= tSec) {
      lo = mid;
    } else {
      hi = mid;
    }
  }

  const prev = arr[lo];
  const next = arr[hi];
  const gapSec = next.tSec - prev.tSec;
  const alpha = gapSec > 0 ? (tSec - prev.tSec) / gapSec : 0;
  const nearer =
    Math.abs(tSec - prev.tSec) <= Math.abs(next.tSec - tSec) ? prev : next;

  return { prev, next, alpha, nearer, gapSec };
};

const lerpNullable = (
  a: number | null,
  b: number | null,
  alpha: number,
): number | null => {
  const fa = finiteOrNull(a);
  const fb = finiteOrNull(b);
  if (fa !== null && fb !== null) {
    return finiteOrNull(fa + (fb - fa) * alpha);
  }
  return alpha < 0.5 ? (fa ?? fb) : (fb ?? fa);
};

const sampleBracketField = <T extends { tSec: number }>(
  bracket: Bracket<T>,
  tSec: number,
  pick: (item: T) => number | null,
): number | null => {
  if (bracket.gapSec > MAX_INTERP_GAP_SEC) {
    return Math.abs(tSec - bracket.nearer.tSec) <= MAX_INTERP_GAP_SEC / 2
      ? finiteOrNull(pick(bracket.nearer))
      : null;
  }
  return lerpNullable(pick(bracket.prev), pick(bracket.next), bracket.alpha);
};

export const samplePerformanceAtTime = (
  perf: WatchPerformanceSummary,
  tSecInput: number,
): SampledPerformance => {
  if (perf.gapStream.length === 0 || !Number.isFinite(tSecInput)) {
    return {
      gradePct: null,
      gapSpeedKmh: null,
      gapPaceMinPerKm: null,
      cycleLengthM: null,
      vamMph: null,
      ef: null,
    };
  }

  const lastStreamT = perf.gapStream[perf.gapStream.length - 1].tSec;
  const lastEfT =
    perf.aerobicDecoupling.points.length > 0
      ? perf.aerobicDecoupling.points[perf.aerobicDecoupling.points.length - 1]
          .tSec
      : 0;
  const maxT = Math.max(0, lastStreamT, lastEfT);
  const tSec = clamp(tSecInput, 0, maxT);

  const streamBracket = findPerfBracket(perf.gapStream, tSec);
  const gradePct = streamBracket
    ? sampleBracketField(streamBracket, tSec, (p) => p.gradePct)
    : null;
  const gapSpeedMps = streamBracket
    ? sampleBracketField(streamBracket, tSec, (p) => p.gapSpeedMps)
    : null;
  const gapSpeedKmh =
    gapSpeedMps !== null
      ? finiteOrNull(msToKmh(gapSpeedMps))
      : streamBracket
        ? sampleBracketField(streamBracket, tSec, (p) => p.gapSpeedKmh)
        : null;
  const gapPaceMinPerKm =
    gapSpeedMps !== null
      ? finiteOrNull(msToMinPerKm(gapSpeedMps))
      : speedKmhToPace(gapSpeedKmh);
  const cycleLengthM = streamBracket
    ? sampleBracketField(streamBracket, tSec, (p) => p.cycleLengthM)
    : null;
  const vamMph = streamBracket
    ? sampleBracketField(streamBracket, tSec, (p) => p.vamMph)
    : null;

  let ef: number | null = null;
  if (
    perf.aerobicDecoupling.available &&
    perf.aerobicDecoupling.points.length > 0
  ) {
    const efBracket = findPerfBracket(perf.aerobicDecoupling.points, tSec);
    if (efBracket) {
      ef = sampleBracketField(efBracket, tSec, (p) => p.ef);
    }
  }

  return {
    gradePct,
    gapSpeedKmh,
    gapPaceMinPerKm,
    cycleLengthM,
    vamMph,
    ef,
  };
};
