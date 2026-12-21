import {
  type DeviceWindow,
  type GpsSample,
  type ParsedDeviceLog,
  sampleAtTime,
} from "./device_log.ts";
import type { WatchRivalComparison } from "./watch_comparison.ts";

export type MapColorMode =
  | "speed"
  | "altitude"
  | "verticalSpeed"
  | "lap"
  | "delta";

export interface SeriesPoint {
  tSec: number;
  value: number | null;
}

export interface PlottedPoint {
  tSec: number;
  value: number;
  x: number;
  y: number;
}

export interface ProjectedGpsPoint {
  index: number;
  tSec: number;
  latDeg: number;
  lonDeg: number;
  gpsAltitudeM: number | null;
  x: number;
  y: number;
}

export interface MapScaleBar {
  meters: number;
  label: string;
  unit: "m" | "km";
  px: number;
}

export interface ProjectedGpsTrack {
  points: ProjectedGpsPoint[];
  polylinePoints: string;
  width: number;
  height: number;
  bounds: {
    minLatDeg: number;
    maxLatDeg: number;
    minLonDeg: number;
    maxLonDeg: number;
  };
  metersPerPx: number;
  scaleBar: MapScaleBar;
}

export interface ColoredGpsSegment {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  tSec: number;
  color: string;
  rawValue: number | null;
}

export interface ColoredGpsResult {
  segments: ColoredGpsSegment[];
  minValue: number | null;
  maxValue: number | null;
  unitKind: "kmh" | "m" | "mps" | "lap" | "delta";
}

export interface NumericDomain {
  min: number;
  max: number;
}

export interface TimeSeriesPathResult {
  linePath: string;
  areaPath: string;
  points: PlottedPoint[];
  domain: NumericDomain;
}

/**
 * Largest-Triangle-Three-Buckets downsampling for finite { tSec, value } points.
 * Preserves first and last points and key visual extrema.
 */
export const downsampleLttb = <T extends { tSec: number; value: number }>(
  data: readonly T[],
  threshold: number,
): T[] => {
  const n = data.length;
  if (threshold <= 2 || n <= threshold) return [...data];

  const sampled: T[] = [data[0]];
  const bucketSize = (n - 2) / (threshold - 2);
  let a = 0;

  for (let i = 0; i < threshold - 2; i++) {
    const avgRangeStart = Math.floor((i + 1) * bucketSize) + 1;
    const avgRangeEnd = Math.min(n, Math.floor((i + 2) * bucketSize) + 1);
    let avgX = 0;
    let avgY = 0;
    const avgRangeLength = Math.max(1, avgRangeEnd - avgRangeStart);
    for (let j = avgRangeStart; j < avgRangeEnd; j++) {
      avgX += data[j].tSec;
      avgY += data[j].value;
    }
    avgX /= avgRangeLength;
    avgY /= avgRangeLength;

    const rangeOffs = Math.floor(i * bucketSize) + 1;
    const rangeTo = Math.min(n - 1, Math.floor((i + 1) * bucketSize) + 1);

    const pointAX = data[a].tSec;
    const pointAY = data[a].value;

    let maxArea = -1;
    let nextA = rangeOffs;
    for (let j = rangeOffs; j < rangeTo; j++) {
      const area = Math.abs(
        (pointAX - avgX) * (data[j].value - pointAY) -
          (pointAX - data[j].tSec) * (avgY - pointAY),
      );
      if (area > maxArea) {
        maxArea = area;
        nextA = j;
      }
    }
    sampled.push(data[nextA]);
    a = nextA;
  }

  sampled.push(data[n - 1]);
  return sampled;
};

/**
 * Downsamples a nullable series while preserving null gaps as separate contiguous runs.
 */
export const downsampleNullableSeries = (
  points: readonly SeriesPoint[],
  maxFinitePoints = 420,
): SeriesPoint[] => {
  const finiteCount = points.reduce(
    (acc, p) => (p.value !== null && Number.isFinite(p.value) ? acc + 1 : acc),
    0,
  );
  if (finiteCount <= maxFinitePoints) return [...points];

  const runs: { isNull: boolean; items: SeriesPoint[] }[] = [];
  for (const pt of points) {
    const isNull = pt.value === null || !Number.isFinite(pt.value);
    const last = runs.at(-1);
    if (!last || last.isNull !== isNull) {
      runs.push({ isNull, items: [pt] });
    } else {
      last.items.push(pt);
    }
  }

  const out: SeriesPoint[] = [];
  for (const run of runs) {
    if (run.isNull) {
      out.push(run.items[0]);
      if (run.items.length > 1) out.push(run.items[run.items.length - 1]);
    } else {
      const quota = Math.max(
        3,
        Math.round((run.items.length / finiteCount) * maxFinitePoints),
      );
      const valid = run.items.map((p) => ({
        tSec: p.tSec,
        value: p.value as number,
      }));
      out.push(...downsampleLttb(valid, quota));
    }
  }
  return out;
};

export const computeNumericDomain = (
  values: readonly (number | null | undefined)[],
  opts?: {
    includeZero?: boolean;
    padRatio?: number;
    minSpan?: number;
    fallbackMin?: number;
    fallbackMax?: number;
  },
): NumericDomain => {
  let min = Infinity;
  let max = -Infinity;
  for (const v of values) {
    if (typeof v === "number" && Number.isFinite(v)) {
      if (v < min) min = v;
      if (v > max) max = v;
    }
  }
  if (!Number.isFinite(min) || !Number.isFinite(max)) {
    return {
      min: opts?.fallbackMin ?? 0,
      max: opts?.fallbackMax ?? 1,
    };
  }
  if (opts?.includeZero) {
    if (min > 0) min = 0;
    if (max < 0) max = 0;
  }
  const minSpan = opts?.minSpan ?? 1e-3;
  let span = max - min;
  if (span < minSpan) {
    const center = (min + max) / 2;
    min = center - minSpan / 2;
    max = center + minSpan / 2;
    span = minSpan;
  }
  const padRatio = opts?.padRatio ?? 0.08;
  if (padRatio > 0) {
    const pad = span * padRatio;
    if (!opts?.includeZero || min < 0) min -= pad;
    if (!opts?.includeZero || max > 0) max += pad;
  }
  return { min, max };
};

export const computeTicks = (
  min: number,
  max: number,
  count = 4,
): number[] => {
  if (!Number.isFinite(min) || !Number.isFinite(max) || count < 2) {
    return [0, 1];
  }
  if (max <= min) return [min, min + 1];
  const step = (max - min) / (count - 1);
  const ticks: number[] = [];
  for (let i = 0; i < count; i++) {
    ticks.push(min + step * i);
  }
  return ticks;
};

export const buildTimeSeriesPaths = (
  points: readonly SeriesPoint[],
  opts: {
    width: number;
    height: number;
    padLeft?: number;
    padRight?: number;
    padTop?: number;
    padBottom?: number;
    durationSec: number;
    domain?: NumericDomain;
    baselineValue?: number;
    includeZero?: boolean;
    padRatio?: number;
    minSpan?: number;
  },
): TimeSeriesPathResult => {
  const padLeft = opts.padLeft ?? 0;
  const padRight = opts.padRight ?? 0;
  const padTop = opts.padTop ?? 6;
  const padBottom = opts.padBottom ?? 6;
  const plotW = Math.max(1, opts.width - padLeft - padRight);
  const plotH = Math.max(1, opts.height - padTop - padBottom);
  const dur = Math.max(1e-6, opts.durationSec);

  const domain =
    opts.domain ??
    computeNumericDomain(
      points.map((p) => p.value),
      {
        includeZero: opts.includeZero,
        padRatio: opts.padRatio,
        minSpan: opts.minSpan,
      },
    );
  const span = Math.max(1e-9, domain.max - domain.min);
  const baseVal =
    opts.baselineValue !== undefined
      ? Math.max(domain.min, Math.min(domain.max, opts.baselineValue))
      : domain.min;
  const baseY = padTop + plotH - ((baseVal - domain.min) / span) * plotH;

  const lineParts: string[] = [];
  const areaParts: string[] = [];
  const plotted: PlottedPoint[] = [];

  let runPoints: PlottedPoint[] = [];

  const flushRun = () => {
    if (runPoints.length === 0) return;
    if (runPoints.length === 1) {
      const p = runPoints[0];
      lineParts.push(
        `M ${(p.x - 0.5).toFixed(2)} ${p.y.toFixed(2)} L ${(p.x + 0.5).toFixed(2)} ${p.y.toFixed(2)}`,
      );
    } else {
      lineParts.push(
        runPoints
          .map(
            (p, idx) =>
              `${idx === 0 ? "M" : "L"} ${p.x.toFixed(2)} ${p.y.toFixed(2)}`,
          )
          .join(" "),
      );
      const first = runPoints[0];
      const last = runPoints[runPoints.length - 1];
      areaParts.push(
        `M ${first.x.toFixed(2)} ${baseY.toFixed(2)} ` +
          runPoints
            .map((p) => `L ${p.x.toFixed(2)} ${p.y.toFixed(2)}`)
            .join(" ") +
          ` L ${last.x.toFixed(2)} ${baseY.toFixed(2)} Z`,
      );
    }
    runPoints = [];
  };

  for (const pt of points) {
    if (pt.value === null || !Number.isFinite(pt.value)) {
      flushRun();
      continue;
    }
    const clampedT = Math.max(0, Math.min(dur, pt.tSec));
    const x = padLeft + (clampedT / dur) * plotW;
    const y = padTop + plotH - ((pt.value - domain.min) / span) * plotH;
    const plottedPt: PlottedPoint = {
      tSec: clampedT,
      value: pt.value,
      x: Number.isFinite(x) ? x : padLeft,
      y: Number.isFinite(y) ? y : padTop + plotH,
    };
    plotted.push(plottedPt);
    runPoints.push(plottedPt);
  }
  flushRun();

  return {
    linePath: lineParts.join(" "),
    areaPath: areaParts.join(" "),
    points: plotted,
    domain,
  };
};

const NICE_SCALE_METERS = [
  10, 25, 50, 100, 200, 250, 500, 1000, 2000, 5000, 10000,
];

export const computeMapScaleBar = (
  baseMetersPerPx: number,
  zoom = 1,
  targetBarPx = 90,
): MapScaleBar => {
  const safeZoom = Math.max(0.1, Number.isFinite(zoom) ? zoom : 1);
  const effectiveMetersPerPx = Math.max(1e-6, baseMetersPerPx) / safeZoom;
  const clampedTargetPx = Math.max(36, Math.min(140, targetBarPx));
  const rawMeters = clampedTargetPx * effectiveMetersPerPx;

  let chosenMeters = NICE_SCALE_METERS[0];
  for (const cand of NICE_SCALE_METERS) {
    if (cand <= rawMeters * 1.25) {
      chosenMeters = cand;
    }
  }
  const barPx = Math.max(
    24,
    Math.min(180, chosenMeters / effectiveMetersPerPx),
  );
  return chosenMeters >= 1000
    ? {
        meters: chosenMeters,
        label: String(chosenMeters / 1000),
        unit: "km",
        px: barPx,
      }
    : {
        meters: chosenMeters,
        label: String(chosenMeters),
        unit: "m",
        px: barPx,
      };
};

const EARTH_RADIUS_M = 6_371_000;
const DEG_TO_RAD = Math.PI / 180;
const MIN_SPAN_DEG = 0.001; // ~111 m floor to guard against zero-span NaN/Infinity

/**
 * Projects GPS latitude/longitude degrees onto a 2D SVG canvas using
 * equirectangular cosine-corrected projection. Explicitly guarded against
 * 0 or 1 points and zero lat/lon bounding-box span.
 */
export const projectGpsTrack = (
  samples: readonly GpsSample[],
  width = 560,
  height = 380,
  padding = 28,
): ProjectedGpsTrack => {
  const safeW = Math.max(40, width);
  const safeH = Math.max(40, height);
  const safePad = Math.max(0, Math.min(padding, Math.min(safeW, safeH) / 3));

  const valid = samples.filter(
    (s) => Number.isFinite(s.latDeg) && Number.isFinite(s.lonDeg),
  );

  if (valid.length === 0) {
    return {
      points: [],
      polylinePoints: "",
      width: safeW,
      height: safeH,
      bounds: {
        minLatDeg: 0,
        maxLatDeg: 0,
        minLonDeg: 0,
        maxLonDeg: 0,
      },
      metersPerPx: 1,
      scaleBar: { meters: 100, label: "100", unit: "m", px: 60 },
    };
  }

  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLon = Infinity;
  let maxLon = -Infinity;

  for (const s of valid) {
    if (s.latDeg < minLat) minLat = s.latDeg;
    if (s.latDeg > maxLat) maxLat = s.latDeg;
    if (s.lonDeg < minLon) minLon = s.lonDeg;
    if (s.lonDeg > maxLon) maxLon = s.lonDeg;
  }

  const meanLatDeg = (minLat + maxLat) / 2;
  const cosLat = Math.max(0.05, Math.abs(Math.cos(meanLatDeg * DEG_TO_RAD)));

  let latSpan = maxLat - minLat;
  let lonSpan = maxLon - minLon;
  if (latSpan < MIN_SPAN_DEG) {
    const padLat = (MIN_SPAN_DEG - latSpan) / 2;
    minLat -= padLat;
    maxLat += padLat;
    latSpan = maxLat - minLat;
  }
  if (lonSpan < MIN_SPAN_DEG) {
    const padLon = (MIN_SPAN_DEG - lonSpan) / 2;
    minLon -= padLon;
    maxLon += padLon;
    lonSpan = maxLon - minLon;
  }

  const geoW = Math.max(1e-6, lonSpan * cosLat);
  const geoH = Math.max(1e-6, latSpan);

  const availW = Math.max(1, safeW - 2 * safePad);
  const availH = Math.max(1, safeH - 2 * safePad);
  const scale = Math.min(availW / geoW, availH / geoH);

  const drawnW = geoW * scale;
  const drawnH = geoH * scale;
  const offsetX = safePad + (availW - drawnW) / 2;
  const offsetY = safePad + (availH - drawnH) / 2;

  const points: ProjectedGpsPoint[] = valid.map((s, index) => {
    const x = offsetX + (s.lonDeg - minLon) * cosLat * scale;
    const y = offsetY + (maxLat - s.latDeg) * scale;
    return {
      index,
      tSec: s.tSec,
      latDeg: s.latDeg,
      lonDeg: s.lonDeg,
      gpsAltitudeM: s.gpsAltitudeM,
      x: Number.isFinite(x) ? x : safeW / 2,
      y: Number.isFinite(y) ? y : safeH / 2,
    };
  });

  const metersPerDegLat = EARTH_RADIUS_M * DEG_TO_RAD;
  const metersPerPx = metersPerDegLat / Math.max(1e-9, scale);
  const targetBarPx = Math.min(120, Math.max(48, safeW * 0.18));
  const scaleBar = computeMapScaleBar(metersPerPx, 1, targetBarPx);

  return {
    points,
    polylinePoints: points
      .map((p) => `${p.x.toFixed(2)},${p.y.toFixed(2)}`)
      .join(" "),
    width: safeW,
    height: safeH,
    bounds: {
      minLatDeg: minLat,
      maxLatDeg: maxLat,
      minLonDeg: minLon,
      maxLonDeg: maxLon,
    },
    metersPerPx,
    scaleBar,
  };
};

const interpolateRampColor = (tInput: number): string => {
  const t = Math.max(0, Math.min(1, Number.isFinite(tInput) ? tInput : 0.5));
  // Teal/blue (210deg) -> emerald (155deg) -> amber (42deg) -> red (8deg)
  let hue: number;
  let sat: number;
  let light: number;
  if (t < 0.35) {
    const k = t / 0.35;
    hue = 210 + (155 - 210) * k;
    sat = 78;
    light = 48;
  } else if (t < 0.7) {
    const k = (t - 0.35) / 0.35;
    hue = 155 + (42 - 155) * k;
    sat = 84;
    light = 48;
  } else {
    const k = (t - 0.7) / 0.3;
    hue = 42 + (8 - 42) * k;
    sat = 88;
    light = 50;
  }
  return `hsl(${Math.round(hue)} ${sat}% ${light}%)`;
};

const interpolateDivergingColor = (tInput: number): string => {
  const t = Math.max(0, Math.min(1, Number.isFinite(tInput) ? tInput : 0.5));
  if (t < 0.5) {
    const k = t / 0.5; // 0 = strong descent (blue), 0.5 = flat (slate/emerald)
    const hue = 215 - (215 - 170) * k;
    return `hsl(${Math.round(hue)} ${Math.round(80 - 30 * k)}% ${Math.round(52 - 4 * k)}%)`;
  }
  const k = (t - 0.5) / 0.5; // 0.5 = flat, 1 = strong climb (amber/red)
  const hue = 48 - (48 - 10) * k;
  return `hsl(${Math.round(hue)} ${Math.round(65 + 25 * k)}% ${Math.round(52 - 2 * k)}%)`;
};

const LAP_PALETTE = [
  "#0284c7",
  "#059669",
  "#d97706",
  "#7c3aed",
  "#db2777",
  "#0d9488",
  "#ea580c",
  "#4f46e5",
];

const interpolateDeltaColor = (
  val: number,
  absMax: number,
): string => {
  const safeMax = Math.max(0.5, absMax);
  const ratio = Math.max(-1, Math.min(1, val / safeMax));
  if (ratio < 0) {
    // Gaining time (< 0): neutral slate -> vivid emerald green
    const k = -ratio;
    const hue = 152;
    const sat = Math.round(25 + 55 * k);
    const light = Math.round(54 - 12 * k);
    return `hsl(${hue} ${sat}% ${light}%)`;
  }
  // Losing time (> 0): warm amber -> deep crimson red
  const k = ratio;
  const hue = Math.round(42 - 38 * k);
  const sat = Math.round(30 + 56 * k);
  const light = Math.round(55 - 7 * k);
  return `hsl(${hue} ${sat}% ${light}%)`;
};

export const buildGpsColoredSegments = (
  projected: ProjectedGpsTrack,
  parsed: ParsedDeviceLog,
  colorBy: MapColorMode,
  comparison?: WatchRivalComparison | null,
): ColoredGpsResult => {
  const pts = projected.points;
  const autolaps = parsed.windows.filter((w) => w.type === "Autolap");
  const laps = autolaps.length > 0
    ? autolaps
    : parsed.windows.filter((w) => w.type === "Lap");

  const getUnitKind = (): ColoredGpsResult["unitKind"] => {
    switch (colorBy) {
      case "speed":
        return "kmh";
      case "altitude":
        return "m";
      case "verticalSpeed":
        return "mps";
      case "lap":
        return "lap";
      case "delta":
        return "delta";
    }
  };

  if (pts.length < 2) {
    return {
      segments: [],
      minValue: null,
      maxValue: null,
      unitKind: getUnitKind(),
    };
  }

  const rawValues: (number | null)[] = pts.map((pt) => {
    switch (colorBy) {
      case "speed":
        return sampleAtTime(parsed, pt.tSec).motion.speedKmh;
      case "altitude": {
        const sampled = sampleAtTime(parsed, pt.tSec);
        return sampled.motion.altitudeM ?? pt.gpsAltitudeM;
      }
      case "verticalSpeed":
        return sampleAtTime(parsed, pt.tSec).motion.verticalSpeedMps;
      case "lap": {
        const idx = laps.findIndex(
          (w) => pt.tSec >= w.startSec && pt.tSec <= w.endSec,
        );
        return idx >= 0 ? idx + 1 : 1;
      }
      case "delta": {
        if (!comparison) return null;
        const seg = comparison.segments.find(
          (s) => pt.tSec >= s.startWatchSec && pt.tSec <= s.endWatchSec,
        );
        if (!seg) return null;
        return seg.deltaSecPerKm ?? seg.deltaSec;
      }
    }
  });

  const finiteVals = rawValues.filter(
    (v): v is number => v !== null && Number.isFinite(v),
  );
  const minVal = finiteVals.length > 0 ? Math.min(...finiteVals) : null;
  const maxVal = finiteVals.length > 0 ? Math.max(...finiteVals) : null;

  const span =
    minVal !== null && maxVal !== null ? Math.max(1e-6, maxVal - minVal) : 1;

  const absMaxVspeed =
    colorBy === "verticalSpeed" && finiteVals.length > 0
      ? Math.max(0.05, ...finiteVals.map((v) => Math.abs(v)))
      : 1;

  const absMaxDelta =
    colorBy === "delta" && finiteVals.length > 0
      ? Math.max(1, ...finiteVals.map((v) => Math.abs(v)))
      : 1;

  const segments: ColoredGpsSegment[] = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const val = rawValues[i] ?? rawValues[i + 1] ?? null;

    let color: string;
    switch (colorBy) {
      case "lap": {
        const lapNum = Math.max(1, Math.round(val ?? 1));
        color = LAP_PALETTE[(lapNum - 1) % LAP_PALETTE.length];
        break;
      }
      case "verticalSpeed": {
        if (val === null) {
          color = "var(--muted-foreground)";
        } else {
          const norm = 0.5 + val / (2 * absMaxVspeed);
          color = interpolateDivergingColor(norm);
        }
        break;
      }
      case "delta": {
        color =
          val === null
            ? "var(--muted-foreground)"
            : interpolateDeltaColor(val, absMaxDelta);
        break;
      }
      case "speed":
      case "altitude": {
        if (val === null || minVal === null || maxVal === null) {
          color = "var(--primary)";
        } else {
          const norm = (val - minVal) / span;
          color = interpolateRampColor(norm);
        }
        break;
      }
    }

    segments.push({
      x1: p1.x,
      y1: p1.y,
      x2: p2.x,
      y2: p2.y,
      tSec: p1.tSec,
      color,
      rawValue: val,
    });
  }

  return {
    segments,
    minValue: minVal,
    maxValue: maxVal,
    unitKind: getUnitKind(),
  };
};

export const findNearestGpsTimeAtPoint = (
  projected: ProjectedGpsTrack,
  svgX: number,
  svgY: number,
): number | null => {
  if (projected.points.length === 0) return null;
  let bestDistSq = Infinity;
  let bestT: number | null = null;
  for (const pt of projected.points) {
    const dx = pt.x - svgX;
    const dy = pt.y - svgY;
    const d2 = dx * dx + dy * dy;
    if (d2 < bestDistSq) {
      bestDistSq = d2;
      bestT = pt.tSec;
    }
  }
  return bestT;
};

export const formatClockSec = (totalSec: number): string => {
  const safe = Math.max(0, Math.round(Number.isFinite(totalSec) ? totalSec : 0));
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
};

export const formatPaceMinPerKm = (paceMinPerKm: number | null): string => {
  if (
    paceMinPerKm === null ||
    !Number.isFinite(paceMinPerKm) ||
    paceMinPerKm <= 0 ||
    paceMinPerKm > 60
  ) {
    return "—";
  }
  const totalSec = Math.round(paceMinPerKm * 60);
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${min}:${String(sec).padStart(2, "0")}`;
};

export const formatRecoveryTime = (sec: number | null): string => {
  if (sec === null || !Number.isFinite(sec)) return "—";
  if (sec <= 0) return "0 h";
  const hours = sec / 3600;
  if (hours < 1) return `${Math.round(sec / 60)} min`;
  return `${hours.toFixed(1)} h`;
};

export const filterWindowsByTab = (
  windows: readonly DeviceWindow[],
  tab: "Autolap" | "Lap" | "Summary",
): DeviceWindow[] => {
  switch (tab) {
    case "Autolap":
      return windows.filter((w) => w.type === "Autolap");
    case "Lap":
      return windows.filter((w) => w.type === "Lap");
    case "Summary":
      return windows.filter((w) => w.type !== "Autolap" && w.type !== "Lap");
  }
};
