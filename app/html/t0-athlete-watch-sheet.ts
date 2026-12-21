import "../css/watch-upload.css";
import "../css/watch-sheet.css";
import { html, LitElement, svg, type SVGTemplateResult } from "lit";
import { consume } from "@lit/context";
import { customElement, query, state } from "lit/decorators.js";
import type { Starter } from "t0/server/types.ts";
import { context, type T0AppContext, type T0RaceContext } from "./context.ts";
import { t0Icon } from "./icon.ts";
import { t, type MessageKey } from "../helpers/language.ts";
import {
  activityTypeKey,
  type AlignedRaceMarker,
  alignWatchToRace,
  type DeviceLogErrorCode,
  DeviceLogParseError,
  type DeviceWindow,
  type EventSample,
  MAX_DEVICE_LOG_BYTES,
  msToMinPerKm,
  type ParsedDeviceLog,
  parseDeviceLogJson,
  type RaceTimesInput,
  sampleAtTime,
  type SpeedHistogramBucketKey,
  type WatchRaceAlignment,
} from "../helpers/device_log.ts";
import {
  deleteWatchLog,
  getWatchLog,
  saveWatchLog,
  type WatchLogRecord,
} from "../helpers/device_log_store.ts";
import {
  buildGpsColoredSegments,
  buildTimeSeriesPaths,
  type ColoredGpsResult,
  computeMapScaleBar,
  computeNumericDomain,
  computeTicks,
  downsampleNullableSeries,
  filterWindowsByTab,
  findNearestGpsTimeAtPoint,
  formatClockSec,
  formatPaceMinPerKm,
  formatRecoveryTime,
  type MapColorMode,
  type NumericDomain,
  type ProjectedGpsTrack,
  projectGpsTrack,
  type TimeSeriesPathResult,
} from "../helpers/watch_charts.ts";
import {
  buildWatchComparisonCandidates,
  computeWatchRivalComparison,
  formatSignedDeltaSec,
  type RivalSegmentDelta,
  type SampledRivalState,
  sampleRivalAtTime,
  type SegmentTerrainKind,
  type WatchComparisonCandidate,
  type WatchComparisonCandidateSet,
  type WatchRivalComparison,
} from "../helpers/watch_comparison.ts";
import {
  computeWatchPerformance,
  type GradeBandKey,
  type PerformanceCurveMetric,
  type PerformanceCurvePoint,
  type PerformanceCurveSeries,
  prefersPaceUnit,
  samplePerformanceAtTime,
  type WatchPerformanceSummary,
} from "../helpers/watch_performance.ts";

export type { T0RaceContext };

export interface WatchSheetOpenOptions {
  hideUnpairedIdeal?: boolean;
}

export type WatchSheetTimesData = RaceTimesInput;

declare global {
  interface HTMLElementTagNameMap {
    "t0-athlete-watch-sheet": T0AthleteWatchSheet;
  }
}

type WindowTab = "Autolap" | "Lap" | "Summary";
type PlaybackRate = 1 | 2 | 5 | 10 | 25 | 50;

const PLAYBACK_RATES: readonly PlaybackRate[] = [1, 2, 5, 10, 25, 50];

const CHART_W = 760;
const CHART_H = 164;
const CHART_H_ELEV = 196;
const CHART_H_DELTA = 204;
const PAD_L = 48;
const PAD_R = 48;
const PAD_T = 12;
const PAD_B = 22;
const PLOT_W = CHART_W - PAD_L - PAD_R;

const MAP_W = 560;
const MAP_H = 360;
const MAP_PAD = 28;

interface DualAxisSeries {
  left: TimeSeriesPathResult;
  right: TimeSeriesPathResult | null;
  rightSecondary?: TimeSeriesPathResult | null;
  leftTicks: number[];
  rightTicks: number[];
}

interface PrecomputedGapChart {
  actual: TimeSeriesPathResult;
  adjusted: TimeSeriesPathResult;
  gapTicks: number[];
  gapDomain: NumericDomain;
  gradePos: TimeSeriesPathResult | null;
  gradeNeg: TimeSeriesPathResult | null;
  gradeLine: TimeSeriesPathResult | null;
  gradeTicks: number[];
  gradeDomain: NumericDomain;
}

interface PrecomputedDynamicsChart {
  cycleLength: TimeSeriesPathResult | null;
  cycleTicks: number[];
  vam: TimeSeriesPathResult | null;
  vamTicks: number[];
}

interface PrecomputedAerobicChart {
  ef: TimeSeriesPathResult;
  hr: TimeSeriesPathResult;
  efTicks: number[];
  hrTicks: number[];
}

interface PrecomputedCharts {
  performance: WatchPerformanceSummary;
  elevation: TimeSeriesPathResult;
  elevationTicks: number[];
  gpsElevation: TimeSeriesPathResult | null;
  vspeedPos: TimeSeriesPathResult | null;
  vspeedNeg: TimeSeriesPathResult | null;
  vspeedLine: TimeSeriesPathResult | null;
  vspeedDomain: NumericDomain;

  speed: TimeSeriesPathResult;
  speedElevation: TimeSeriesPathResult;
  speedTicks: number[];
  autolapStepsPath: string;

  gap: PrecomputedGapChart | null;
  dynamics: PrecomputedDynamicsChart | null;
  aerobic: PrecomputedAerobicChart | null;

  cadenceDistance: DualAxisSeries;
  gnssErrors: {
    ehpe: TimeSeriesPathResult;
    evpe: TimeSeriesPathResult;
    satellites: TimeSeriesPathResult;
    snr: TimeSeriesPathResult;
    errTicks: number[];
    satTicks: number[];
  } | null;
  battery: {
    charge: TimeSeriesPathResult;
    voltage: TimeSeriesPathResult;
    current: TimeSeriesPathResult;
    pctTicks: number[];
    voltTicks: number[];
  } | null;
  sensors: {
    hr: TimeSeriesPathResult | null;
    power: TimeSeriesPathResult | null;
    temp: TimeSeriesPathResult | null;
    absPressure: TimeSeriesPathResult | null;
    seaPressure: TimeSeriesPathResult | null;
    primaryTicks: number[];
    primaryDomain: NumericDomain;
    pressTicks: number[];
    pressDomain: NumericDomain;
  };
  projectedGps: ProjectedGpsTrack;
  gpsByColor: Record<Exclude<MapColorMode, "delta">, ColoredGpsResult>;
}

const mapWatchErrorMessage = (
  code: DeviceLogErrorCode,
  lang: string,
): string => {
  switch (code) {
    case "empty":
      return t("watch.errEmpty", lang);
    case "too_large":
      return t("watch.errTooLarge", lang, {
        maxMb: Math.round(MAX_DEVICE_LOG_BYTES / (1024 * 1024)),
      });
    case "invalid_json":
      return t("watch.errInvalidJson", lang);
    case "not_object":
      return t("watch.errNotObject", lang);
    case "missing_device_log":
      return t("watch.errMissingDeviceLog", lang);
    case "missing_header":
      return t("watch.errMissingHeader", lang);
    case "missing_samples":
      return t("watch.errMissingSamples", lang);
    case "unusable_empty":
      return t("watch.errUnusableEmpty", lang);
    default:
      return t("watch.errInvalidJson", lang);
  }
};

const speedBucketLabel = (
  key: SpeedHistogramBucketKey,
  lang: string,
): string => {
  switch (key) {
    case "lt15":
      return t("watch.bucketLt15", lang);
    case "15_20":
      return t("watch.bucket15_20", lang);
    case "20_25":
      return t("watch.bucket20_25", lang);
    case "25_30":
      return t("watch.bucket25_30", lang);
    case "30_40":
      return t("watch.bucket30_40", lang);
    case "gte40":
      return t("watch.bucketGte40", lang);
  }
};

const windowTypeLabel = (type: string, lang: string): string => {
  switch (type) {
    case "Autolap":
      return t("watch.winTypeAutolap", lang);
    case "Lap":
      return t("watch.winTypeLap", lang);
    case "Activity":
      return t("watch.winTypeActivity", lang);
    case "Move":
      return t("watch.winTypeMove", lang);
    default:
      return type;
  }
};

const eventLabel = (ev: EventSample, lang: string): string => {
  switch (ev.kind) {
    case "lap":
      switch (ev.lapType) {
        case "Start":
          return t("watch.eventLapStart", lang);
        case "Distance":
          return t("watch.eventLapDistance", lang);
        case "Manual":
          return t("watch.eventLapManual", lang);
        case "Stop":
          return t("watch.eventLapStop", lang);
        default:
          return t("watch.eventLap", lang);
      }
    case "activity":
      return t("watch.eventActivity", lang);
    case "pause":
      return ev.pauseState
        ? t("watch.eventPause", lang)
        : t("watch.eventResume", lang);
    case "other":
      return t("watch.eventOther", lang);
  }
};

const formatDateTimeReadable = (
  iso: string | null | undefined,
  lang: string,
): string => {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  try {
    return new Intl.DateTimeFormat(lang || "nb", {
      dateStyle: "medium",
      timeStyle: "medium",
    }).format(new Date(ms));
  } catch {
    return iso;
  }
};

const fitnessClassLabel = (
  val: string | null | undefined,
  lang: string,
): string => {
  if (!val) return "—";
  switch (val) {
    case "NotAvailable":
      return t("watch.fitnessClassNotAvailable", lang);
    case "Excellent":
      return t("watch.fitnessClassExcellent", lang);
    case "Good":
      return t("watch.fitnessClassGood", lang);
    case "Average":
      return t("watch.fitnessClassAverage", lang);
    case "Fair":
      return t("watch.fitnessClassFair", lang);
    case "Poor":
      return t("watch.fitnessClassPoor", lang);
    default:
      return val;
  }
};

const deviceLocationLabel = (
  val: string | null | undefined,
  lang: string,
): string => {
  if (!val) return t("watch.unspecified", lang);
  switch (val) {
    case "Unspecified":
      return t("watch.unspecified", lang);
    case "LeftWrist":
      return t("watch.locationLeftWrist", lang);
    case "RightWrist":
      return t("watch.locationRightWrist", lang);
    case "Pocket":
      return t("watch.locationPocket", lang);
    case "Bike":
      return t("watch.locationBike", lang);
    case "Chest":
      return t("watch.locationChest", lang);
    default:
      return val;
  }
};

const altiBaroProfileLabel = (
  val: string | null | undefined,
  lang: string,
): string => {
  if (!val) return t("watch.unspecified", lang);
  switch (val) {
    case "Altitude":
      return t("watch.altiProfileAltitude", lang);
    case "Barometer":
      return t("watch.altiProfileBarometer", lang);
    case "Automatic":
      return t("watch.altiProfileAutomatic", lang);
    default:
      return val;
  }
};

const navSystemsLabel = (
  val: string | null | undefined,
  lang: string,
): string => {
  if (!val) return t("watch.unspecified", lang);
  switch (val) {
    case "GPS":
      return t("watch.navGps", lang);
    case "GPS+GLONASS":
      return t("watch.navGpsGlonass", lang);
    case "GPS+Galileo":
      return t("watch.navGpsGalileo", lang);
    case "GPS+BEIDOU":
      return t("watch.navGpsBeidou", lang);
    case "All":
      return t("watch.navAll", lang);
    case "None":
      return t("watch.none", lang);
    default:
      return val;
  }
};

const targetZoneLabel = (
  val: string | null | undefined,
  lang: string,
): string => {
  if (!val || val === "None") return t("watch.none", lang);
  return val;
};

const xAtSec = (tSec: number, durationSec: number): number => {
  const dur = Math.max(1, Number.isFinite(durationSec) ? durationSec : 1);
  const safeT = Number.isFinite(tSec) ? tSec : 0;
  const clamped = Math.max(0, Math.min(dur, safeT));
  return PAD_L + (clamped / dur) * PLOT_W;
};

const clampNum = (value: number, min: number, max: number): number =>
  value < min ? min : value > max ? max : value;

const negatedPaceValue = (paceMinPerKm: number | null | undefined): number | null => {
  if (
    paceMinPerKm === null ||
    paceMinPerKm === undefined ||
    !Number.isFinite(paceMinPerKm) ||
    paceMinPerKm <= 0
  ) {
    return null;
  }
  return -clampNum(paceMinPerKm, 1.5, 25.0);
};

const computeNegatedPaceDomain = (
  negatedValues: readonly (number | null | undefined)[],
): NumericDomain => {
  const raw = computeNumericDomain(negatedValues, {
    padRatio: 0.08,
    minSpan: 0.5,
    fallbackMin: -10,
    fallbackMax: -3,
  });
  let min = clampNum(raw.min, -20.0, -1.5);
  let max = clampNum(raw.max, -20.0, -1.5);
  if (max - min < 0.5) {
    if (min <= -19.5) {
      max = min + 0.5;
    } else if (max >= -2.0) {
      min = max - 0.5;
    } else {
      min = clampNum(max - 0.5, -20.0, -1.5);
    }
  }
  if (!(max > min)) {
    return { min: -10, max: -3 };
  }
  return { min, max };
};

const clampSeriesToDomain = (
  points: readonly { tSec: number; value: number | null }[],
  domain: NumericDomain,
): { tSec: number; value: number | null }[] =>
  points.map((p) => ({
    tSec: p.tSec,
    value:
      p.value !== null && Number.isFinite(p.value)
        ? clampNum(p.value, domain.min, domain.max)
        : null,
  }));

const formatCurveDuration = (windowSec: number): string => {
  const s = Math.max(1, Math.round(windowSec));
  if (s < 60) return `${s}s`;
  if (s % 3600 === 0) return `${s / 3600}h`;
  if (s < 3600 && s % 60 === 0) return `${s / 60}m`;
  if (s >= 3600) {
    const h = Math.floor(s / 3600);
    const m = Math.round((s % 3600) / 60);
    return m > 0 ? `${h}h${m}m` : `${h}h`;
  }
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return rem > 0 ? `${m}m${rem}s` : `${m}m`;
};

const formatEffortValue = (
  unitMode: "pace" | "speed",
  speedKmh: number | null,
  paceMinPerKm: number | null,
  lang: string,
  withUnit = true,
): string => {
  switch (unitMode) {
    case "pace": {
      const txt = formatPaceMinPerKm(paceMinPerKm);
      if (txt === "—" || !withUnit) return txt;
      return `${txt} ${t("watch.unitPace", lang)}`;
    }
    case "speed": {
      if (speedKmh === null || !Number.isFinite(speedKmh)) return "—";
      const txt = speedKmh.toFixed(1);
      return withUnit ? `${txt} ${t("watch.unitKmh", lang)}` : txt;
    }
  }
};

const gradeBandLabel = (key: GradeBandKey, lang: string): string => {
  switch (key) {
    case "steepDescent":
      return t("watch.gradeSteepDescent", lang);
    case "descent":
      return t("watch.gradeDescent", lang);
    case "flat":
      return t("watch.gradeFlat", lang);
    case "climb":
      return t("watch.gradeClimb", lang);
    case "steepClimb":
      return t("watch.gradeSteepClimb", lang);
  }
};

const precomputeCharts = (parsed: ParsedDeviceLog): PrecomputedCharts => {
  const dur = Math.max(1, parsed.durationSec);
  const motion = parsed.samples.motion;
  const gps = parsed.samples.gps;
  const gnss = parsed.samples.gnss;
  const battery = parsed.samples.battery;
  const performance = computeWatchPerformance(parsed);
  const isPace = performance.unitMode === "pace";

  // 1. Elevation + GPS Altitude (upper band y: 12..126) + Vertical Speed (y: 136..172)
  const baroSeries = downsampleNullableSeries(
    motion.map((m) => ({ tSec: m.tSec, value: m.altitudeM })),
    420,
  );
  const gpsAltSeries = downsampleNullableSeries(
    gps.map((g) => ({ tSec: g.tSec, value: g.gpsAltitudeM })),
    320,
  );
  const elevDomain = computeNumericDomain(
    [
      ...baroSeries.map((p) => p.value),
      ...gpsAltSeries.map((p) => p.value),
      parsed.header.altitudeMinM,
      parsed.header.altitudeMaxM,
    ],
    { padRatio: 0.08, minSpan: 5, fallbackMin: 0, fallbackMax: 100 },
  );
  const elevOpts = {
    width: CHART_W,
    height: CHART_H_ELEV,
    padLeft: PAD_L,
    padRight: PAD_R,
    padTop: 12,
    padBottom: 70,
    durationSec: dur,
    domain: elevDomain,
  };
  const elevation = buildTimeSeriesPaths(baroSeries, elevOpts);
  const gpsElevation = gpsAltSeries.some((p) => p.value !== null)
    ? buildTimeSeriesPaths(gpsAltSeries, elevOpts)
    : null;
  const elevationTicks = computeTicks(elevDomain.min, elevDomain.max, 4);

  const vspeedSeries = downsampleNullableSeries(
    motion.map((m) => ({ tSec: m.tSec, value: m.verticalSpeedMps })),
    360,
  );
  const rawVspeedVals = vspeedSeries
    .map((p) => p.value)
    .filter((v): v is number => v !== null && Number.isFinite(v));
  const absVspeed =
    rawVspeedVals.length > 0
      ? Math.max(0.2, ...rawVspeedVals.map((v) => Math.abs(v)))
      : 1;
  const vspeedDomain: NumericDomain = { min: -absVspeed, max: absVspeed };
  const vspeedOpts = {
    width: CHART_W,
    height: CHART_H_ELEV,
    padLeft: PAD_L,
    padRight: PAD_R,
    padTop: 136,
    padBottom: PAD_B,
    durationSec: dur,
    domain: vspeedDomain,
    baselineValue: 0,
  };
  const vspeedLine = vspeedSeries.some((p) => p.value !== null)
    ? buildTimeSeriesPaths(vspeedSeries, vspeedOpts)
    : null;
  const vspeedPos = vspeedLine
    ? buildTimeSeriesPaths(
        vspeedSeries.map((p) => ({
          tSec: p.tSec,
          value: p.value !== null ? Math.max(0, p.value) : null,
        })),
        vspeedOpts,
      )
    : null;
  const vspeedNeg = vspeedLine
    ? buildTimeSeriesPaths(
        vspeedSeries.map((p) => ({
          tSec: p.tSec,
          value: p.value !== null ? Math.min(0, p.value) : null,
        })),
        vspeedOpts,
      )
    : null;

  // 2. Speed / Pace & Autolap step reference
  const autolapWindows = parsed.windows.filter((w) =>
    isPace
      ? w.speed.avgPaceMinPerKm !== null || w.speed.avgKmh !== null
      : w.speed.avgKmh !== null,
  );
  const rawSpeedPoints = isPace
    ? motion.map((m) => ({
        tSec: m.tSec,
        value: negatedPaceValue(
          m.paceMinPerKm ??
            (m.speedMps !== null ? msToMinPerKm(m.speedMps) : null),
        ),
      }))
    : motion.map((m) => ({ tSec: m.tSec, value: m.speedKmh }));

  const autolapNegPaces = isPace
    ? autolapWindows.map((w) =>
        negatedPaceValue(
          w.speed.avgPaceMinPerKm ??
            (w.speed.avgKmh !== null && w.speed.avgKmh > 0.18
              ? msToMinPerKm(w.speed.avgKmh / 3.6)
              : null),
        ),
      )
    : [];

  const speedDomain = isPace
    ? computeNegatedPaceDomain([
        ...rawSpeedPoints.map((p) => p.value),
        ...autolapNegPaces,
      ])
    : computeNumericDomain([0, ...rawSpeedPoints.map((p) => p.value)], {
        includeZero: true,
        padRatio: 0.08,
        minSpan: 5,
        fallbackMin: 0,
        fallbackMax: 30,
      });

  const speedSeries = downsampleNullableSeries(
    isPace ? clampSeriesToDomain(rawSpeedPoints, speedDomain) : rawSpeedPoints,
    420,
  );
  const speed = buildTimeSeriesPaths(speedSeries, {
    width: CHART_W,
    height: CHART_H,
    padLeft: PAD_L,
    padRight: PAD_R,
    padTop: PAD_T,
    padBottom: PAD_B,
    durationSec: dur,
    domain: speedDomain,
  });
  const speedElevation = buildTimeSeriesPaths(baroSeries, {
    width: CHART_W,
    height: CHART_H,
    padLeft: PAD_L,
    padRight: PAD_R,
    padTop: PAD_T,
    padBottom: PAD_B,
    durationSec: dur,
    domain: elevDomain,
  });
  const speedTicks = computeTicks(speedDomain.min, speedDomain.max, 4);

  const plotH = CHART_H - PAD_T - PAD_B;
  const speedSpan = Math.max(1e-6, speedDomain.max - speedDomain.min);
  const autolapStepsPath = autolapWindows
    .map((w) => {
      const rawVal = isPace
        ? negatedPaceValue(
            w.speed.avgPaceMinPerKm ??
              (w.speed.avgKmh !== null && w.speed.avgKmh > 0.18
                ? msToMinPerKm(w.speed.avgKmh / 3.6)
                : null),
          )
        : w.speed.avgKmh;
      if (rawVal === null || !Number.isFinite(rawVal)) return "";
      const val = isPace
        ? clampNum(rawVal, speedDomain.min, speedDomain.max)
        : rawVal;
      const x1 = xAtSec(w.startSec, dur);
      const x2 = xAtSec(w.endSec, dur);
      const y = PAD_T + plotH - ((val - speedDomain.min) / speedSpan) * plotH;
      if (!Number.isFinite(x1) || !Number.isFinite(x2) || !Number.isFinite(y)) {
        return "";
      }
      return `M ${x1.toFixed(2)} ${y.toFixed(2)} L ${x2.toFixed(2)} ${y.toFixed(2)}`;
    })
    .filter(Boolean)
    .join(" ");

  // 2b. GAP & Course Gradient
  let gapChart: PrecomputedGapChart | null = null;
  if (performance.hasGapStream) {
    const rawActual = isPace
      ? performance.gapStream.map((p) => ({
          tSec: p.tSec,
          value: negatedPaceValue(p.actualPaceMinPerKm),
        }))
      : performance.gapStream.map((p) => ({
          tSec: p.tSec,
          value: p.actualSpeedKmh,
        }));
    const rawAdjusted = isPace
      ? performance.gapStream.map((p) => ({
          tSec: p.tSec,
          value: negatedPaceValue(p.gapPaceMinPerKm),
        }))
      : performance.gapStream.map((p) => ({
          tSec: p.tSec,
          value: p.gapSpeedKmh,
        }));
    const gapDomain = isPace
      ? computeNegatedPaceDomain([
          ...rawActual.map((p) => p.value),
          ...rawAdjusted.map((p) => p.value),
        ])
      : computeNumericDomain(
          [
            0,
            ...rawActual.map((p) => p.value),
            ...rawAdjusted.map((p) => p.value),
          ],
          {
            includeZero: true,
            padRatio: 0.08,
            minSpan: 5,
            fallbackMin: 0,
            fallbackMax: 30,
          },
        );
    const actualSeries = downsampleNullableSeries(
      isPace ? clampSeriesToDomain(rawActual, gapDomain) : rawActual,
      380,
    );
    const adjustedSeries = downsampleNullableSeries(
      isPace ? clampSeriesToDomain(rawAdjusted, gapDomain) : rawAdjusted,
      380,
    );
    const gapOpts = {
      width: CHART_W,
      height: CHART_H_ELEV,
      padLeft: PAD_L,
      padRight: PAD_R,
      padTop: 12,
      padBottom: 70,
      durationSec: dur,
      domain: gapDomain,
    };

    const gradeSeries = downsampleNullableSeries(
      performance.gapStream.map((p) => ({ tSec: p.tSec, value: p.gradePct })),
      360,
    );
    const finiteGrades = gradeSeries
      .map((p) => p.value)
      .filter((v): v is number => v !== null && Number.isFinite(v));
    const absGrade =
      finiteGrades.length > 0
        ? Math.max(5, ...finiteGrades.map((v) => Math.abs(v)))
        : 10;
    const gradeDomain: NumericDomain = { min: -absGrade, max: absGrade };
    const gradeOpts = {
      width: CHART_W,
      height: CHART_H_ELEV,
      padLeft: PAD_L,
      padRight: PAD_R,
      padTop: 136,
      padBottom: PAD_B,
      durationSec: dur,
      domain: gradeDomain,
      baselineValue: 0,
    };
    const gradeLine =
      finiteGrades.length > 0
        ? buildTimeSeriesPaths(gradeSeries, gradeOpts)
        : null;
    const gradePos = gradeLine
      ? buildTimeSeriesPaths(
          gradeSeries.map((p) => ({
            tSec: p.tSec,
            value: p.value !== null ? Math.max(0, p.value) : null,
          })),
          gradeOpts,
        )
      : null;
    const gradeNeg = gradeLine
      ? buildTimeSeriesPaths(
          gradeSeries.map((p) => ({
            tSec: p.tSec,
            value: p.value !== null ? Math.min(0, p.value) : null,
          })),
          gradeOpts,
        )
      : null;

    gapChart = {
      actual: buildTimeSeriesPaths(actualSeries, gapOpts),
      adjusted: buildTimeSeriesPaths(adjustedSeries, gapOpts),
      gapTicks: computeTicks(gapDomain.min, gapDomain.max, 4),
      gapDomain,
      gradePos,
      gradeNeg,
      gradeLine,
      gradeTicks: computeTicks(gradeDomain.min, gradeDomain.max, 3),
      gradeDomain,
    };
  }

  // 2c. Cycle / Stride Length & Climb Rate (VAM)
  let dynamicsChart: PrecomputedDynamicsChart | null = null;
  if (performance.hasCycleLength || performance.hasVam) {
    const cycleSeries = downsampleNullableSeries(
      performance.gapStream.map((p) => ({
        tSec: p.tSec,
        value: p.cycleLengthM,
      })),
      360,
    );
    const vamSeries = downsampleNullableSeries(
      performance.gapStream.map((p) => ({
        tSec: p.tSec,
        value: p.vamMph,
      })),
      360,
    );
    const cycleDomain = computeNumericDomain(
      [0, ...cycleSeries.map((p) => p.value)],
      {
        includeZero: true,
        padRatio: 0.1,
        minSpan: 1,
        fallbackMin: 0,
        fallbackMax: 8,
      },
    );
    const vamDomain = computeNumericDomain(
      [0, ...vamSeries.map((p) => p.value)],
      {
        includeZero: true,
        padRatio: 0.1,
        minSpan: 100,
        fallbackMin: 0,
        fallbackMax: 1200,
      },
    );
    dynamicsChart = {
      cycleLength: performance.hasCycleLength
        ? buildTimeSeriesPaths(cycleSeries, {
            width: CHART_W,
            height: CHART_H,
            padLeft: PAD_L,
            padRight: PAD_R,
            padTop: PAD_T,
            padBottom: PAD_B,
            durationSec: dur,
            domain: cycleDomain,
          })
        : null,
      cycleTicks: computeTicks(cycleDomain.min, cycleDomain.max, 4),
      vam: performance.hasVam
        ? buildTimeSeriesPaths(vamSeries, {
            width: CHART_W,
            height: CHART_H,
            padLeft: PAD_L,
            padRight: PAD_R,
            padTop: PAD_T,
            padBottom: PAD_B,
            durationSec: dur,
            domain: vamDomain,
          })
        : null,
      vamTicks: computeTicks(vamDomain.min, vamDomain.max, 4),
    };
  }

  // 2d. Aerobic Efficiency & Cardiac Drift
  let aerobicChart: PrecomputedAerobicChart | null = null;
  if (performance.aerobicDecoupling.available) {
    const efSeries = downsampleNullableSeries(
      performance.aerobicDecoupling.points.map((p) => ({
        tSec: p.tSec,
        value: p.ef,
      })),
      360,
    );
    const hrAeSeries = downsampleNullableSeries(
      performance.aerobicDecoupling.points.map((p) => ({
        tSec: p.tSec,
        value: p.hrBpm,
      })),
      360,
    );
    const efDomain = computeNumericDomain(
      efSeries.map((p) => p.value),
      {
        padRatio: 0.12,
        minSpan: 0.2,
        fallbackMin: 0.5,
        fallbackMax: 2.5,
      },
    );
    const hrAeDomain = computeNumericDomain(
      hrAeSeries.map((p) => p.value),
      {
        padRatio: 0.08,
        minSpan: 20,
        fallbackMin: 90,
        fallbackMax: 190,
      },
    );
    aerobicChart = {
      ef: buildTimeSeriesPaths(efSeries, {
        width: CHART_W,
        height: CHART_H,
        padLeft: PAD_L,
        padRight: PAD_R,
        padTop: PAD_T,
        padBottom: PAD_B,
        durationSec: dur,
        domain: efDomain,
      }),
      hr: buildTimeSeriesPaths(hrAeSeries, {
        width: CHART_W,
        height: CHART_H,
        padLeft: PAD_L,
        padRight: PAD_R,
        padTop: PAD_T,
        padBottom: PAD_B,
        durationSec: dur,
        domain: hrAeDomain,
      }),
      efTicks: computeTicks(efDomain.min, efDomain.max, 4),
      hrTicks: computeTicks(hrAeDomain.min, hrAeDomain.max, 4),
    };
  }

  // 3. Cadence & Cumulative Distance
  const cadSeries = downsampleNullableSeries(
    motion.map((m) => ({ tSec: m.tSec, value: m.cadenceSpm })),
    380,
  );
  const distSeries = downsampleNullableSeries(
    motion.map((m) => ({ tSec: m.tSec, value: m.distanceKm })),
    300,
  );
  const cadDomain = computeNumericDomain(
    [0, ...cadSeries.map((p) => p.value)],
    { includeZero: true, padRatio: 0.08, minSpan: 20, fallbackMin: 0, fallbackMax: 120 },
  );
  const distDomain = computeNumericDomain(
    [0, ...distSeries.map((p) => p.value), parsed.header.distanceKm],
    { includeZero: true, padRatio: 0.05, minSpan: 0.5, fallbackMin: 0, fallbackMax: 10 },
  );
  const cadenceDistance: DualAxisSeries = {
    left: buildTimeSeriesPaths(cadSeries, {
      width: CHART_W,
      height: CHART_H,
      padLeft: PAD_L,
      padRight: PAD_R,
      padTop: PAD_T,
      padBottom: PAD_B,
      durationSec: dur,
      domain: cadDomain,
    }),
    right: buildTimeSeriesPaths(distSeries, {
      width: CHART_W,
      height: CHART_H,
      padLeft: PAD_L,
      padRight: PAD_R,
      padTop: PAD_T,
      padBottom: PAD_B,
      durationSec: dur,
      domain: distDomain,
    }),
    leftTicks: computeTicks(cadDomain.min, cadDomain.max, 4),
    rightTicks: computeTicks(distDomain.min, distDomain.max, 4),
  };

  // 4. GNSS quality
  let gnssErrors: PrecomputedCharts["gnssErrors"] = null;
  if (gnss.length > 0) {
    const ehpeS = downsampleNullableSeries(
      gnss.map((g) => ({ tSec: g.tSec, value: g.ehpeM })),
      340,
    );
    const evpeS = downsampleNullableSeries(
      gnss.map((g) => ({ tSec: g.tSec, value: g.evpeM })),
      340,
    );
    const satS = downsampleNullableSeries(
      gnss.map((g) => ({ tSec: g.tSec, value: g.satellites })),
      340,
    );
    const snrS = downsampleNullableSeries(
      gnss.map((g) => ({ tSec: g.tSec, value: g.snr5Best })),
      340,
    );
    const errDomain = computeNumericDomain(
      [0, ...ehpeS.map((p) => p.value), ...evpeS.map((p) => p.value)],
      { includeZero: true, padRatio: 0.08, minSpan: 5, fallbackMin: 0, fallbackMax: 30 },
    );
    const satDomain = computeNumericDomain(
      [0, ...satS.map((p) => p.value), ...snrS.map((p) => p.value)],
      { includeZero: true, padRatio: 0.08, minSpan: 10, fallbackMin: 0, fallbackMax: 40 },
    );
    const gnssOptsLeft = {
      width: CHART_W,
      height: CHART_H,
      padLeft: PAD_L,
      padRight: PAD_R,
      padTop: PAD_T,
      padBottom: PAD_B,
      durationSec: dur,
      domain: errDomain,
    };
    const gnssOptsRight = {
      ...gnssOptsLeft,
      domain: satDomain,
    };
    gnssErrors = {
      ehpe: buildTimeSeriesPaths(ehpeS, gnssOptsLeft),
      evpe: buildTimeSeriesPaths(evpeS, gnssOptsLeft),
      satellites: buildTimeSeriesPaths(satS, gnssOptsRight),
      snr: buildTimeSeriesPaths(snrS, gnssOptsRight),
      errTicks: computeTicks(errDomain.min, errDomain.max, 4),
      satTicks: computeTicks(satDomain.min, satDomain.max, 4),
    };
  }

  // 5. Battery
  let batteryCharts: PrecomputedCharts["battery"] = null;
  if (battery.length > 0) {
    const chargeS = downsampleNullableSeries(
      battery.map((b) => ({ tSec: b.tSec, value: b.chargePct })),
      300,
    );
    const voltS = downsampleNullableSeries(
      battery.map((b) => ({ tSec: b.tSec, value: b.voltageV })),
      300,
    );
    const currS = downsampleNullableSeries(
      battery.map((b) => ({ tSec: b.tSec, value: b.currentMa })),
      300,
    );
    const pctDomain = computeNumericDomain(
      [...chargeS.map((p) => p.value)],
      { padRatio: 0.15, minSpan: 4, fallbackMin: 0, fallbackMax: 100 },
    );
    const voltDomain = computeNumericDomain(
      [...voltS.map((p) => p.value)],
      { padRatio: 0.15, minSpan: 0.1, fallbackMin: 3.4, fallbackMax: 4.2 },
    );
    const currDomain = computeNumericDomain(
      [...currS.map((p) => p.value)],
      { padRatio: 0.15, minSpan: 10, fallbackMin: -80, fallbackMax: 0 },
    );
    batteryCharts = {
      charge: buildTimeSeriesPaths(chargeS, {
        width: CHART_W,
        height: CHART_H,
        padLeft: PAD_L,
        padRight: PAD_R,
        padTop: PAD_T,
        padBottom: PAD_B,
        durationSec: dur,
        domain: pctDomain,
      }),
      voltage: buildTimeSeriesPaths(voltS, {
        width: CHART_W,
        height: CHART_H,
        padLeft: PAD_L,
        padRight: PAD_R,
        padTop: PAD_T,
        padBottom: PAD_B,
        durationSec: dur,
        domain: voltDomain,
      }),
      current: buildTimeSeriesPaths(currS, {
        width: CHART_W,
        height: CHART_H,
        padLeft: PAD_L,
        padRight: PAD_R,
        padTop: PAD_T,
        padBottom: PAD_B,
        durationSec: dur,
        domain: currDomain,
      }),
      pctTicks: computeTicks(pctDomain.min, pctDomain.max, 4),
      voltTicks: computeTicks(voltDomain.min, voltDomain.max, 4),
    };
  }

  // 6. Optional sensor channels
  const av = parsed.channelAvailability;
  const hrS = av.hasHr
    ? downsampleNullableSeries(
        motion.map((m) => ({ tSec: m.tSec, value: m.hrBpm })),
        340,
      )
    : [];
  const pwrS = av.hasPower
    ? downsampleNullableSeries(
        motion.map((m) => ({ tSec: m.tSec, value: m.powerW })),
        340,
      )
    : [];
  const tmpS = av.hasTemperature
    ? downsampleNullableSeries(
        motion.map((m) => ({ tSec: m.tSec, value: m.temperature })),
        300,
      )
    : [];
  const absPS = av.hasAbsPressure
    ? downsampleNullableSeries(
        motion.map((m) => ({ tSec: m.tSec, value: m.absPressure })),
        300,
      )
    : [];
  const seaPS = av.hasSeaLevelPressure
    ? downsampleNullableSeries(
        motion.map((m) => ({ tSec: m.tSec, value: m.seaLevelPressure })),
        300,
      )
    : [];

  const primarySensorDomain = computeNumericDomain(
    [
      ...hrS.map((p) => p.value),
      ...pwrS.map((p) => p.value),
      ...tmpS.map((p) => p.value),
    ],
    { padRatio: 0.1, minSpan: 10, fallbackMin: 0, fallbackMax: 200 },
  );
  const sensorOpts = {
    width: CHART_W,
    height: CHART_H,
    padLeft: PAD_L,
    padRight: PAD_R,
    padTop: PAD_T,
    padBottom: PAD_B,
    durationSec: dur,
    domain: primarySensorDomain,
  };
  const pressDomain = computeNumericDomain(
    [...absPS.map((p) => p.value), ...seaPS.map((p) => p.value)],
    { padRatio: 0.1, minSpan: 5, fallbackMin: 950, fallbackMax: 1030 },
  );
  const pressOpts = {
    ...sensorOpts,
    domain: pressDomain,
  };

  // 7. Map projection & base 4 color modes (delta color mode is derived per selected rival)
  const projectedGps = projectGpsTrack(gps, MAP_W, MAP_H, MAP_PAD);
  const gpsByColor: Record<Exclude<MapColorMode, "delta">, ColoredGpsResult> = {
    speed: buildGpsColoredSegments(projectedGps, parsed, "speed"),
    altitude: buildGpsColoredSegments(projectedGps, parsed, "altitude"),
    verticalSpeed: buildGpsColoredSegments(
      projectedGps,
      parsed,
      "verticalSpeed",
    ),
    lap: buildGpsColoredSegments(projectedGps, parsed, "lap"),
  };

  return {
    performance,
    elevation,
    elevationTicks,
    gpsElevation,
    vspeedPos,
    vspeedNeg,
    vspeedLine,
    vspeedDomain,
    speed,
    speedElevation,
    speedTicks,
    autolapStepsPath,
    gap: gapChart,
    dynamics: dynamicsChart,
    aerobic: aerobicChart,
    cadenceDistance,
    gnssErrors,
    battery: batteryCharts,
    sensors: {
      hr: av.hasHr ? buildTimeSeriesPaths(hrS, sensorOpts) : null,
      power: av.hasPower ? buildTimeSeriesPaths(pwrS, sensorOpts) : null,
      temp: av.hasTemperature ? buildTimeSeriesPaths(tmpS, sensorOpts) : null,
      absPressure: av.hasAbsPressure
        ? buildTimeSeriesPaths(absPS, pressOpts)
        : null,
      seaPressure: av.hasSeaLevelPressure
        ? buildTimeSeriesPaths(seaPS, pressOpts)
        : null,
      primaryTicks: computeTicks(
        primarySensorDomain.min,
        primarySensorDomain.max,
        4,
      ),
      primaryDomain: primarySensorDomain,
      pressTicks: computeTicks(pressDomain.min, pressDomain.max, 4),
      pressDomain,
    },
    projectedGps,
    gpsByColor,
  };
};

@customElement("t0-athlete-watch-sheet")
export class T0AthleteWatchSheet extends LitElement {
  @consume({ context, subscribe: true })
  @state()
  accessor context!: T0AppContext;

  @query("dialog")
  accessor #dialog!: HTMLDialogElement;

  @query("#t0-watch-sheet-file-input")
  accessor #fileInput!: HTMLInputElement;

  @state()
  accessor #race: T0RaceContext | null = null;

  @state()
  accessor #athlete: Starter | null = null;

  @state()
  accessor #lang = "nb";

  @state()
  accessor #timesData: WatchSheetTimesData | null = null;

  @state()
  accessor #hideUnpairedIdeal = false;

  @state()
  accessor #record: WatchLogRecord | null = null;

  @state()
  accessor #parsed: ParsedDeviceLog | null = null;

  @state()
  accessor #charts: PrecomputedCharts | null = null;

  @state()
  accessor #alignment: WatchRaceAlignment | null = null;

  @state()
  accessor #loading = false;

  @state()
  accessor #uploading = false;

  @state()
  accessor #dragOver = false;

  @state()
  accessor #replaceOpen = false;

  @state()
  accessor #error = "";

  // Playback & interaction state
  @state()
  accessor #currentSec = 0;

  @state()
  accessor #playing = false;

  @state()
  accessor #playbackRate: PlaybackRate = 5;

  @state()
  accessor #mapColorBy: MapColorMode = "speed";

  @state()
  accessor #mapZoom = 1;

  @state()
  accessor #mapPanX = 0;

  @state()
  accessor #mapPanY = 0;

  @state()
  accessor #mapPanning = false;

  @state()
  accessor #windowTab: WindowTab = "Autolap";

  @state()
  accessor #selectedWindowIdx: number | null = null;

  @state()
  accessor #isFullscreen = true;

  @state()
  accessor #candidateSet: WatchComparisonCandidateSet | null = null;

  @state()
  accessor #selectedRivalId: string | null = null;

  @state()
  accessor #comparison: WatchRivalComparison | null = null;

  @state()
  accessor #deltaGpsSegments: ColoredGpsResult | null = null;

  @state()
  accessor #selectedSegmentIdx: number | null = null;

  @state()
  accessor #rivalQuery = "";

  @state()
  accessor #rivalDropdownOpen = false;

  @state()
  accessor #perfCurveMetric: PerformanceCurveMetric = "speed";

  @state()
  accessor #selectedPerfWindow: {
    startSec: number;
    endSec: number;
    windowSec: number;
  } | null = null;

  #userPickedMapColor = false;
  #unsubscribeMachine: (() => void) | null = null;
  #loadSeq = 0;
  #rafId: number | null = null;
  #lastFrameMs = 0;
  #scrubbingChart = false;
  #mapDragStart: {
    clientX: number;
    clientY: number;
    panX: number;
    panY: number;
    moved: boolean;
  } | null = null;

  override createRenderRoot() {
    return this;
  }

  override connectedCallback(): void {
    super.connectedCallback();
    document.addEventListener("fullscreenchange", this.#handleFullscreenChange);
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    this.#stopPlayback();
    this.#unsubscribeMachine?.();
    this.#unsubscribeMachine = null;
    document.removeEventListener(
      "fullscreenchange",
      this.#handleFullscreenChange,
    );
    this.#exitNativeFullscreenSafely();
  }

  #handleFullscreenChange = () => {
    const dlg = this.#dialog;
    if (!dlg) return;
    const active = document.fullscreenElement === dlg;
    if (active !== this.#isFullscreen && (document.fullscreenElement !== null || !this.#isFullscreen)) {
      this.#isFullscreen = active;
    } else if (document.fullscreenElement === null && active === false) {
      // Only clear if native fullscreen was exited (do not clobber CSS fallback unless native was active)
      if (dlg.classList.contains("t0-watch-sheet-fullscreen") && this.#nativeFsActive) {
        this.#nativeFsActive = false;
        this.#isFullscreen = false;
      }
    }
  };

  #nativeFsActive = false;

  async #toggleFullscreen() {
    const dlg = this.#dialog;
    if (!dlg) return;

    if (this.#isFullscreen) {
      if (document.fullscreenElement === dlg) {
        await document.exitFullscreen().catch(() => {});
      }
      this.#nativeFsActive = false;
      this.#isFullscreen = false;
      return;
    }

    if (typeof dlg.requestFullscreen === "function") {
      try {
        await dlg.requestFullscreen();
        this.#nativeFsActive = true;
        this.#isFullscreen = true;
        return;
      } catch {
        // Fallback to CSS fullscreen class cleanly.
      }
    }
    this.#nativeFsActive = false;
    this.#isFullscreen = true;
  }

  #exitNativeFullscreenSafely() {
    const dlg = this.#dialog;
    if (dlg && document.fullscreenElement === dlg) {
      void document.exitFullscreen().catch(() => {});
    }
    this.#nativeFsActive = false;
    this.#isFullscreen = false;
  }

  async open(
    race: T0RaceContext,
    athlete: Starter,
    lang = "nb",
    timesData?: WatchSheetTimesData | null,
    opts?: WatchSheetOpenOptions,
  ): Promise<void> {
    const seq = ++this.#loadSeq;
    this.#stopPlayback();
    this.#unsubscribeMachine?.();
    this.#unsubscribeMachine = null;
    this.#race = race;
    this.#athlete = athlete;
    this.#lang = lang;
    this.#timesData =
      timesData ?? race.machine?.getResults().get(athlete.id) ?? null;
    this.#hideUnpairedIdeal = Boolean(opts?.hideUnpairedIdeal);
    this.#record = null;
    this.#parsed = null;
    this.#charts = null;
    this.#alignment = null;
    this.#candidateSet = null;
    this.#selectedRivalId = null;
    this.#comparison = null;
    this.#deltaGpsSegments = null;
    this.#selectedSegmentIdx = null;
    this.#rivalQuery = "";
    this.#rivalDropdownOpen = false;
    this.#userPickedMapColor = false;
    this.#mapColorBy = "speed";
    this.#isFullscreen = true;
    this.#nativeFsActive = false;
    this.#error = "";
    this.#loading = true;
    this.#uploading = false;
    this.#dragOver = false;
    this.#replaceOpen = false;
    this.#currentSec = 0;
    this.#selectedWindowIdx = null;
    this.#perfCurveMetric = "speed";
    this.#selectedPerfWindow = null;
    this.#mapZoom = 1;
    this.#mapPanX = 0;
    this.#mapPanY = 0;

    if (race.machine) {
      this.#unsubscribeMachine = race.machine.subscribe(() => {
        if (!this.#athlete || !this.#parsed) return;
        const latest = race.machine?.getResults().get(this.#athlete.id);
        if (latest) {
          this.#timesData = latest;
          this.#alignment = alignWatchToRace(this.#parsed, this.#timesData, {
            hideUnpairedIdeal: this.#hideUnpairedIdeal,
          });
        }
        this.#recomputeComparison();
      });
    }

    await this.updateComplete;
    if (this.#dialog && !this.#dialog.open) {
      this.#dialog.showModal();
    }

    const raceId = race.id ?? "";
    const athleteId = athlete.id ?? "";
    if (!raceId || !athleteId) {
      if (seq === this.#loadSeq) this.#loading = false;
      return;
    }

    try {
      const stored = await getWatchLog(raceId, athleteId);
      if (seq !== this.#loadSeq) return;
      if (stored) {
        const parsed = parseDeviceLogJson(stored.rawText);
        this.#applyParsed(stored, parsed);
      }
    } catch (err) {
      if (seq !== this.#loadSeq) return;
      this.#error =
        err instanceof DeviceLogParseError
          ? mapWatchErrorMessage(err.code, this.context?.lang || lang)
          : t("watch.errReadFailed", this.context?.lang || lang);
    } finally {
      if (seq === this.#loadSeq) {
        this.#loading = false;
      }
    }
  }

  #applyParsed(record: WatchLogRecord, parsed: ParsedDeviceLog) {
    this.#record = record;
    this.#parsed = parsed;
    this.#charts = precomputeCharts(parsed);
    this.#alignment = alignWatchToRace(parsed, this.#timesData, {
      hideUnpairedIdeal: this.#hideUnpairedIdeal,
    });
    this.#currentSec = 0;
    this.#selectedWindowIdx = null;
    this.#selectedPerfWindow = null;
    this.#replaceOpen = false;
    this.#mapZoom = 1;
    this.#mapPanX = 0;
    this.#mapPanY = 0;

    const perf = this.#charts?.performance;
    if (
      (this.#perfCurveMetric === "power" && !perf?.curves.power) ||
      (this.#perfCurveMetric === "hr" && !perf?.curves.hr)
    ) {
      this.#perfCurveMetric = "speed";
    }

    if (parsed.windows.some((w) => w.type === "Autolap")) {
      this.#windowTab = "Autolap";
    } else if (parsed.windows.some((w) => w.type === "Lap")) {
      this.#windowTab = "Lap";
    } else {
      this.#windowTab = "Summary";
    }

    this.#recomputeComparison();
  }

  #recomputeComparison() {
    const race = this.#race;
    const ath = this.#athlete;
    const parsed = this.#parsed;
    const charts = this.#charts;
    if (!race || !ath || !parsed || !charts) {
      this.#candidateSet = null;
      this.#comparison = null;
      this.#deltaGpsSegments = null;
      return;
    }

    const machine = race.machine;
    const athletes = machine ? [...machine.getAthletes()] : (race.athletes ?? []);
    const results: ReadonlyMap<string, WatchSheetTimesData> = machine
      ? machine.getResults()
      : new Map();
    const targetTimes = this.#timesData ?? results.get(ath.id) ?? null;

    const candidateSet = buildWatchComparisonCandidates(
      athletes,
      results,
      ath,
      { hideUnpairedIdeal: this.#hideUnpairedIdeal },
    );
    this.#candidateSet = candidateSet;

    if (
      !this.#selectedRivalId ||
      !candidateSet.candidates.some((c) => c.id === this.#selectedRivalId)
    ) {
      this.#selectedRivalId = candidateSet.defaultRivalId;
    }

    const rival =
      candidateSet.candidates.find((c) => c.id === this.#selectedRivalId) ??
      null;
    if (!rival) {
      this.#comparison = null;
      this.#deltaGpsSegments = null;
      if (this.#mapColorBy === "delta") this.#mapColorBy = "speed";
      return;
    }

    const rivalTimes = results.get(rival.id) ?? null;
    const targetCat = (ath.cat ?? "").trim();
    const classPeerTimes: WatchSheetTimesData[] = [];
    if (targetCat) {
      for (const peer of athletes) {
        if ((peer.cat ?? "").trim() !== targetCat) continue;
        const pt = results.get(peer.id);
        if (pt) classPeerTimes.push(pt);
      }
    }

    const comparison = computeWatchRivalComparison({
      parsed,
      alignment: this.#alignment,
      targetTimes,
      rival,
      rivalTimes,
      classPeerTimes,
    });
    this.#comparison = comparison;
    this.#deltaGpsSegments = comparison
      ? buildGpsColoredSegments(charts.projectedGps, parsed, "delta", comparison)
      : null;

    if (comparison && !this.#userPickedMapColor) {
      this.#mapColorBy = "delta";
    } else if (!comparison && this.#mapColorBy === "delta") {
      this.#mapColorBy = "speed";
    }
  }

  #selectRival(rivalId: string) {
    if (this.#selectedRivalId === rivalId) {
      this.#rivalDropdownOpen = false;
      this.#rivalQuery = "";
      return;
    }
    this.#selectedRivalId = rivalId;
    this.#selectedSegmentIdx = null;
    this.#rivalDropdownOpen = false;
    this.#rivalQuery = "";
    this.#recomputeComparison();
  }

  #selectSegment(seg: RivalSegmentDelta) {
    if (this.#selectedSegmentIdx === seg.index) {
      this.#selectedSegmentIdx = null;
      return;
    }
    this.#selectedSegmentIdx = seg.index;
    this.#seekTo(seg.startWatchSec);
  }

  close(): void {
    this.#stopPlayback();
    this.#unsubscribeMachine?.();
    this.#unsubscribeMachine = null;
    this.#exitNativeFullscreenSafely();
    if (this.#dialog?.open) {
      this.#dialog.close();
    }
  }

  #handleBackdropClick(e: MouseEvent) {
    const rect = this.#dialog?.getBoundingClientRect();
    if (
      e.target === this.#dialog &&
      rect &&
      (e.clientX < rect.left ||
        e.clientX > rect.right ||
        e.clientY < rect.top ||
        e.clientY > rect.bottom)
    ) {
      this.close();
    }
  }

  async #handleFile(file: File | undefined) {
    const raceId = this.#race?.id ?? "";
    const athleteId = this.#athlete?.id ?? "";
    const lang = this.context?.lang || this.#lang;
    if (!file || !raceId || !athleteId || this.#uploading) return;

    this.#uploading = true;
    this.#error = "";
    try {
      if (file.size === 0) {
        this.#error = mapWatchErrorMessage("empty", lang);
        return;
      }
      if (file.size > MAX_DEVICE_LOG_BYTES) {
        this.#error = mapWatchErrorMessage("too_large", lang);
        return;
      }
      const rawText = await file.text();
      const parsed = parseDeviceLogJson(rawText);
      const saved = await saveWatchLog({
        raceId,
        athleteId,
        fileName: file.name,
        byteLength: file.size,
        rawText,
      });
      this.#stopPlayback();
      this.#applyParsed(saved, parsed);
    } catch (err) {
      if (err instanceof DeviceLogParseError) {
        this.#error = mapWatchErrorMessage(err.code, lang);
      } else {
        this.#error = t("watch.errSaveFailed", lang);
      }
    } finally {
      this.#uploading = false;
      if (this.#fileInput) this.#fileInput.value = "";
    }
  }

  async #removeLog() {
    const raceId = this.#race?.id ?? "";
    const athleteId = this.#athlete?.id ?? "";
    if (!raceId || !athleteId) return;
    this.#stopPlayback();
    await deleteWatchLog(raceId, athleteId);
    this.#record = null;
    this.#parsed = null;
    this.#charts = null;
    this.#alignment = null;
    this.#candidateSet = null;
    this.#selectedRivalId = null;
    this.#comparison = null;
    this.#deltaGpsSegments = null;
    this.#selectedSegmentIdx = null;
    this.#perfCurveMetric = "speed";
    this.#selectedPerfWindow = null;
    this.#error = "";
    this.#replaceOpen = false;
  }

  #startPlayback() {
    if (!this.#parsed || this.#playing) return;
    if (this.#currentSec >= this.#parsed.durationSec) {
      this.#currentSec = 0;
    }
    this.#playing = true;
    this.#lastFrameMs = performance.now();
    this.#rafId = requestAnimationFrame(this.#tickPlayback);
  }

  #stopPlayback() {
    this.#playing = false;
    if (this.#rafId !== null) {
      cancelAnimationFrame(this.#rafId);
      this.#rafId = null;
    }
  }

  #togglePlayback() {
    if (this.#playing) {
      this.#stopPlayback();
    } else {
      this.#startPlayback();
    }
  }

  #tickPlayback = (nowMs: number) => {
    if (!this.#playing || !this.#parsed) {
      this.#rafId = null;
      return;
    }
    const dtSec = Math.min(0.25, Math.max(0, (nowMs - this.#lastFrameMs) / 1000));
    this.#lastFrameMs = nowMs;
    const nextSec = this.#currentSec + dtSec * this.#playbackRate;
    if (nextSec >= this.#parsed.durationSec) {
      this.#currentSec = this.#parsed.durationSec;
      this.#stopPlayback();
      return;
    }
    this.#currentSec = nextSec;
    this.#rafId = requestAnimationFrame(this.#tickPlayback);
  };

  #seekTo(sec: number) {
    if (!this.#parsed) return;
    this.#currentSec = Math.max(0, Math.min(this.#parsed.durationSec, sec));
  }

  #seekFromChartPointer(e: PointerEvent) {
    if (!this.#parsed) return;
    const svgEl = e.currentTarget as SVGSVGElement;
    const rect = svgEl.getBoundingClientRect();
    if (rect.width <= 0) return;
    const dur = Math.max(1, this.#parsed.durationSec);
    const svgX = ((e.clientX - rect.left) / rect.width) * CHART_W;
    const frac = Math.max(0, Math.min(1, (svgX - PAD_L) / PLOT_W));
    this.#seekTo(Math.min(this.#parsed.durationSec, frac * dur));
  }

  #zoomMap(factor: number) {
    const nextZoom = Math.max(1, Math.min(12, this.#mapZoom * factor));
    if (nextZoom === 1) {
      this.#mapPanX = 0;
      this.#mapPanY = 0;
    }
    this.#mapZoom = nextZoom;
  }

  #resetMapView() {
    this.#mapZoom = 1;
    this.#mapPanX = 0;
    this.#mapPanY = 0;
  }

  #handleMapWheel(e: WheelEvent) {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.25 : 0.8;
    this.#zoomMap(factor);
  }

  #handleMapPointerDown(e: PointerEvent) {
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture?.(e.pointerId);
    this.#mapPanning = true;
    this.#mapDragStart = {
      clientX: e.clientX,
      clientY: e.clientY,
      panX: this.#mapPanX,
      panY: this.#mapPanY,
      moved: false,
    };
  }

  #handleMapPointerMove(e: PointerEvent) {
    const drag = this.#mapDragStart;
    if (!drag) return;
    const dx = e.clientX - drag.clientX;
    const dy = e.clientY - drag.clientY;
    if (Math.hypot(dx, dy) > 4) drag.moved = true;
    const el = e.currentTarget as HTMLElement;
    const rect = el.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      const scaleX = MAP_W / rect.width;
      const scaleY = MAP_H / rect.height;
      this.#mapPanX = drag.panX + (dx * scaleX) / this.#mapZoom;
      this.#mapPanY = drag.panY + (dy * scaleY) / this.#mapZoom;
    }
  }

  #handleMapPointerUp(e: PointerEvent) {
    const drag = this.#mapDragStart;
    this.#mapDragStart = null;
    this.#mapPanning = false;
    if (!drag || drag.moved || !this.#charts) return;

    const el = e.currentTarget as HTMLElement;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const viewX = ((e.clientX - rect.left) / rect.width) * MAP_W;
    const viewY = ((e.clientY - rect.top) / rect.height) * MAP_H;
    // Invert transform: translate(cx, cy) scale(z) translate(-cx + panX, -cy + panY)
    const cx = MAP_W / 2;
    const cy = MAP_H / 2;
    const projX = (viewX - cx) / this.#mapZoom + cx - this.#mapPanX;
    const projY = (viewY - cy) / this.#mapZoom + cy - this.#mapPanY;

    const hitT = findNearestGpsTimeAtPoint(
      this.#charts.projectedGps,
      projX,
      projY,
    );
    if (hitT !== null) {
      this.#seekTo(hitT);
    }
  }

  #selectWindow(win: DeviceWindow) {
    if (this.#selectedWindowIdx === win.index) {
      this.#selectedWindowIdx = null;
      return;
    }
    this.#selectedWindowIdx = win.index;
    this.#seekTo(win.startSec);
  }

  #renderDropzone(lang: string) {
    return html`
      <div
        class="t0-watch-dropzone"
        data-dragover="${this.#dragOver}"
        @dragover="${(e: DragEvent) => {
          e.preventDefault();
          this.#dragOver = true;
        }}"
        @dragleave="${() => {
          this.#dragOver = false;
        }}"
        @drop="${(e: DragEvent) => {
          e.preventDefault();
          this.#dragOver = false;
          void this.#handleFile(e.dataTransfer?.files?.[0]);
        }}"
        @click="${() => this.#fileInput?.click()}"
      >
        <span class="t0-watch-dropzone-icon">${t0Icon("upload")}</span>
        <p class="t0-watch-dropzone-hint">
          ${this.#uploading ? t("watch.uploading", lang) : t("watch.dropHint", lang)}
        </p>
        <button
          type="button"
          class="t0-btn-secondary"
          ?disabled="${this.#uploading}"
          @click="${(e: Event) => {
            e.stopPropagation();
            this.#fileInput?.click();
          }}"
        >
          ${t0Icon("upload")}
          <span>${t("watch.chooseFile", lang)}</span>
        </button>
        <input
          id="t0-watch-sheet-file-input"
          class="t0-watch-file-input"
          type="file"
          accept=".json,application/json"
          @change="${(e: Event) => {
            const input = e.currentTarget as HTMLInputElement;
            void this.#handleFile(input.files?.[0]);
          }}"
        />
      </div>
      ${this.#error ? html`<p class="t0-watch-error" role="alert">${this.#error}</p>` : null}
    `;
  }

  #renderChartGridAndCursor(
    height: number,
    yTicks: readonly number[],
    domain: NumericDomain,
    padTop: number,
    padBottom: number,
    formatLeftTick: (v: number) => string,
    rightTicks?: readonly number[],
    rightDomain?: NumericDomain,
    formatRightTick?: (v: number) => string,
    hideLeftLabels = false,
  ): SVGTemplateResult {
    const parsed = this.#parsed!;
    const dur = Math.max(1, parsed.durationSec);
    const plotH = Math.max(1, height - padTop - padBottom);
    const span = Math.max(1e-9, domain.max - domain.min);
    const cursorX = xAtSec(this.#currentSec, dur);
    const selectedWin =
      this.#selectedWindowIdx !== null
        ? parsed.windows.find((w) => w.index === this.#selectedWindowIdx) ?? null
        : null;
    const selectedSeg =
      this.#selectedSegmentIdx !== null
        ? this.#comparison?.segments[this.#selectedSegmentIdx] ?? null
        : null;
    const selectedPerf = this.#selectedPerfWindow;

    const timeTicks = computeTicks(0, dur, 5);

    return svg`
      ${selectedPerf
        ? svg`<rect
            x="${xAtSec(selectedPerf.startSec, dur).toFixed(2)}"
            y="${padTop}"
            width="${Math.max(2, xAtSec(selectedPerf.endSec, dur) - xAtSec(selectedPerf.startSec, dur)).toFixed(2)}"
            height="${plotH}"
            fill="#f59e0b"
            opacity="0.14"
          />`
        : null}

      ${selectedSeg
        ? svg`<rect
            x="${xAtSec(selectedSeg.startWatchSec, dur).toFixed(2)}"
            y="${padTop}"
            width="${Math.max(2, xAtSec(selectedSeg.endWatchSec, dur) - xAtSec(selectedSeg.startWatchSec, dur)).toFixed(2)}"
            height="${plotH}"
            fill="${selectedSeg.deltaSec < 0 ? "#10b981" : "#f43f5e"}"
            opacity="0.12"
          />`
        : null}

      ${selectedWin
        ? svg`<rect
            x="${xAtSec(selectedWin.startSec, dur).toFixed(2)}"
            y="${padTop}"
            width="${Math.max(2, xAtSec(selectedWin.endSec, dur) - xAtSec(selectedWin.startSec, dur)).toFixed(2)}"
            height="${plotH}"
            fill="var(--primary)"
            opacity="0.12"
          />`
        : null}

      ${yTicks.map((tick) => {
        const y = padTop + plotH - ((tick - domain.min) / span) * plotH;
        return svg`
          <line
            x1="${PAD_L}"
            y1="${y.toFixed(2)}"
            x2="${CHART_W - PAD_R}"
            y2="${y.toFixed(2)}"
            stroke="var(--border)"
            stroke-dasharray="3 3"
          />
          ${hideLeftLabels
            ? null
            : svg`<text
                x="${PAD_L - 6}"
                y="${(y + 3).toFixed(2)}"
                text-anchor="end"
                font-size="10"
                fill="var(--muted-foreground)"
                class="mono"
              >${formatLeftTick(tick)}</text>`}
        `;
      })}

      ${rightTicks && rightDomain && formatRightTick
        ? rightTicks.map((tick) => {
            const rSpan = Math.max(1e-9, rightDomain.max - rightDomain.min);
            const y =
              padTop + plotH - ((tick - rightDomain.min) / rSpan) * plotH;
            return svg`
              <text
                x="${CHART_W - PAD_R + 6}"
                y="${(y + 3).toFixed(2)}"
                text-anchor="start"
                font-size="10"
                fill="var(--muted-foreground)"
                class="mono"
              >${formatRightTick(tick)}</text>
            `;
          })
        : null}

      ${timeTicks.map((tVal) => {
        const tx = xAtSec(tVal, dur);
        return svg`
          <text
            x="${tx.toFixed(2)}"
            y="${height - 5}"
            text-anchor="middle"
            font-size="10"
            fill="var(--muted-foreground)"
            class="mono"
          >${formatClockSec(tVal)}</text>
        `;
      })}

      <line
        x1="${cursorX.toFixed(2)}"
        y1="${padTop}"
        x2="${cursorX.toFixed(2)}"
        y2="${padTop + plotH}"
        stroke="var(--foreground)"
        stroke-width="1.5"
        opacity="0.85"
      />
    `;
  }

  #renderSplitOverlays(
    markers: readonly AlignedRaceMarker[],
    durationSec: number,
    yTop: number,
    yBottom: number,
  ): SVGTemplateResult[] {
    return markers.map((m) => {
      const mx = xAtSec(m.tSec, durationSec);
      return svg`
        <g>
          <line
            x1="${mx.toFixed(2)}"
            y1="${yTop}"
            x2="${mx.toFixed(2)}"
            y2="${yBottom}"
            stroke="#f59e0b"
            stroke-width="1.4"
            stroke-dasharray="4 3"
          />
          <text
            x="${(mx + 3).toFixed(2)}"
            y="${yTop + 11}"
            font-size="9.5"
            font-weight="600"
            fill="#d97706"
          >${m.label}</text>
        </g>
      `;
    });
  }

  #renderPlaybackBar(
    lang: string,
    sampled: ReturnType<typeof sampleAtTime>,
    sampledRival: SampledRivalState,
  ) {
    const parsed = this.#parsed!;
    const dur = Math.max(1, parsed.durationSec);
    const alignment = this.#alignment;
    const comparison = this.#comparison;
    const perf = this.#charts?.performance ?? null;
    const sampledPerf = perf
      ? samplePerformanceAtTime(perf, this.#currentSec)
      : null;
    const activeLap = sampled.activeWindows.find((w) => w.type === "Autolap") ??
      sampled.activeWindows.find((w) => w.type === "Lap") ??
      null;

    return html`
      <section class="t0-watch-playback-bar" aria-label="${t("watch.liveReadout", lang)}">
        <div class="t0-watch-playback-controls">
          <button
            type="button"
            class="t0-watch-play-btn"
            aria-label="${this.#playing ? t("watch.pause", lang) : t("watch.play", lang)}"
            @click="${() => this.#togglePlayback()}"
          >
            ${this.#playing ? t0Icon("pause") : t0Icon("play")}
            <span>${this.#playing ? t("watch.pause", lang) : t("watch.play", lang)}</span>
          </button>

          <div class="t0-watch-clock mono">
            <span>${formatClockSec(this.#currentSec)}</span>
            <span class="t0-watch-clock-total">/ ${formatClockSec(parsed.durationSec)}</span>
          </div>

          <div class="t0-watch-scrubber-wrap">
            <input
              type="range"
              class="t0-watch-scrubber"
              min="0"
              max="${parsed.durationSec}"
              step="0.5"
              .value="${String(this.#currentSec)}"
              aria-label="${t("watch.seekTimeline", lang)}"
              @input="${(e: Event) => {
                const val = Number((e.currentTarget as HTMLInputElement).value);
                this.#seekTo(val);
              }}"
            />
            <div class="t0-watch-scrubber-marks" aria-hidden="true">
              ${parsed.samples.events.map((ev) => html`
                <span
                  class="t0-watch-scrubber-mark"
                  data-kind="${ev.kind === "lap" ? "lap" : "event"}"
                  style="left: ${((ev.tSec / dur) * 100).toFixed(2)}%"
                ></span>
              `)}
              ${(alignment?.markers ?? []).map((m) => html`
                <span
                  class="t0-watch-scrubber-mark"
                  data-kind="split"
                  style="left: ${((m.tSec / dur) * 100).toFixed(2)}%"
                ></span>
              `)}
            </div>
          </div>

          <div class="t0-watch-rate-group" role="group" aria-label="${t("watch.playbackSpeed", lang)}">
            ${PLAYBACK_RATES.map((rate) => html`
              <button
                type="button"
                class="t0-watch-rate-btn mono"
                aria-pressed="${this.#playbackRate === rate}"
                @click="${() => {
                  this.#playbackRate = rate;
                }}"
              >
                ${rate}×
              </button>
            `)}
          </div>
        </div>

        <div class="t0-watch-live-strip">
          <div class="t0-watch-live-cell">
            <span class="t0-watch-live-label">${t("watch.distance", lang)}</span>
            <span class="t0-watch-live-val mono">${sampled.motion.distanceKm !== null
              ? `${sampled.motion.distanceKm.toFixed(2)} ${t("watch.unitKm", lang)}`
              : "—"}</span>
          </div>
          <div class="t0-watch-live-cell">
            <span class="t0-watch-live-label">${t("watch.speed", lang)}</span>
            <span class="t0-watch-live-val mono">${sampled.motion.speedKmh !== null
              ? `${sampled.motion.speedKmh.toFixed(1)} ${t("watch.unitKmh", lang)}`
              : "—"}</span>
          </div>
          <div class="t0-watch-live-cell">
            <span class="t0-watch-live-label">${t("watch.pace", lang)}</span>
            <span class="t0-watch-live-val mono">${sampled.motion.paceMinPerKm !== null
              ? `${formatPaceMinPerKm(sampled.motion.paceMinPerKm)} ${t("watch.unitPace", lang)}`
              : "—"}</span>
          </div>
          <div class="t0-watch-live-cell">
            <span class="t0-watch-live-label">${t("watch.altitude", lang)}</span>
            <span class="t0-watch-live-val mono">${sampled.motion.altitudeM !== null
              ? `${sampled.motion.altitudeM.toFixed(1)} ${t("watch.unitM", lang)}`
              : "—"}</span>
          </div>
          <div class="t0-watch-live-cell">
            <span class="t0-watch-live-label">${t("watch.verticalSpeed", lang)}</span>
            <span class="t0-watch-live-val mono">${sampled.motion.verticalSpeedMps !== null
              ? `${sampled.motion.verticalSpeedMps >= 0 ? "+" : ""}${sampled.motion.verticalSpeedMps.toFixed(2)} ${t("watch.unitMps", lang)}`
              : "—"}</span>
          </div>
          <div class="t0-watch-live-cell">
            <span class="t0-watch-live-label">${t("watch.cadence", lang)}</span>
            <span class="t0-watch-live-val mono">${sampled.motion.cadenceSpm !== null
              ? `${Math.round(sampled.motion.cadenceSpm)} ${t("watch.unitSpm", lang)}`
              : "—"}</span>
          </div>
          <div class="t0-watch-live-cell">
            <span class="t0-watch-live-label">${t("watch.satellites", lang)}</span>
            <span class="t0-watch-live-val mono">${sampled.gnss.satellites !== null
              ? `${sampled.gnss.satellites}`
              : "—"}</span>
          </div>
          <div class="t0-watch-live-cell">
            <span class="t0-watch-live-label">${t("watch.battery", lang)}</span>
            <span class="t0-watch-live-val mono">${sampled.battery.chargePct !== null
              ? `${Math.round(sampled.battery.chargePct)}${t("watch.unitPct", lang)}`
              : "—"}</span>
          </div>
          ${parsed.channelAvailability.hasHr
            ? html`<div class="t0-watch-live-cell">
                <span class="t0-watch-live-label">${t("watch.hr", lang)}</span>
                <span class="t0-watch-live-val mono">${sampled.motion.hrBpm !== null
                  ? `${Math.round(sampled.motion.hrBpm)} ${t("watch.unitBpm", lang)}`
                  : "—"}</span>
              </div>`
            : null}
          ${perf?.hasGapStream && sampledPerf
            ? html`
              <div class="t0-watch-live-cell">
                <span class="t0-watch-live-label">${t("watch.gapLabel", lang)}</span>
                <span class="t0-watch-live-val mono">${formatEffortValue(
                  perf.unitMode,
                  sampledPerf.gapSpeedKmh,
                  sampledPerf.gapPaceMinPerKm,
                  lang,
                )}</span>
              </div>
              <div class="t0-watch-live-cell">
                <span class="t0-watch-live-label">${t("watch.grade", lang)}</span>
                <span class="t0-watch-live-val mono">${sampledPerf.gradePct !== null
                  ? `${sampledPerf.gradePct >= 0 ? "+" : ""}${sampledPerf.gradePct.toFixed(1)}${t("watch.unitPct", lang)}`
                  : "—"}</span>
              </div>
            `
            : null}
          ${perf?.hasCycleLength && sampledPerf
            ? html`<div class="t0-watch-live-cell">
                <span class="t0-watch-live-label">${t("watch.cycleLength", lang)}</span>
                <span class="t0-watch-live-val mono">${sampledPerf.cycleLengthM !== null
                  ? `${sampledPerf.cycleLengthM.toFixed(2)} ${t("watch.unitM", lang)}`
                  : "—"}</span>
              </div>`
            : perf?.hasVam && sampledPerf
            ? html`<div class="t0-watch-live-cell">
                <span class="t0-watch-live-label">${t("watch.vam", lang)}</span>
                <span class="t0-watch-live-val mono">${sampledPerf.vamMph !== null
                  ? `${Math.round(sampledPerf.vamMph)} ${t("watch.unitMPerHour", lang)}`
                  : "—"}</span>
              </div>`
            : null}
          ${activeLap
            ? html`<div class="t0-watch-live-cell">
                <span class="t0-watch-live-label">${t("watch.activeWindow", lang)}</span>
                <span class="t0-watch-live-val mono">${windowTypeLabel(activeLap.type, lang)} ${activeLap.index + 1}</span>
              </div>`
            : null}
          ${comparison && sampledRival.cumDeltaSec !== null
            ? html`<div class="t0-watch-live-cell">
                <span class="t0-watch-live-label">${t("watch.rivalLiveGap", lang)}</span>
                <span
                  class="t0-watch-live-val mono t0-watch-delta-text"
                  data-tone="${sampledRival.cumDeltaSec < -0.05 ? "gain" : sampledRival.cumDeltaSec > 0.05 ? "loss" : "even"}"
                >${formatSignedDeltaSec(sampledRival.cumDeltaSec)}</span>
              </div>`
            : null}
          ${comparison && sampledRival.activeSegment
            ? html`<div class="t0-watch-live-cell">
                <span class="t0-watch-live-label">${sampledRival.activeSegment.fromLabel} → ${sampledRival.activeSegment.toLabel}</span>
                <span
                  class="t0-watch-live-val mono t0-watch-delta-text"
                  data-tone="${sampledRival.activeSegment.deltaSec < -0.05 ? "gain" : sampledRival.activeSegment.deltaSec > 0.05 ? "loss" : "even"}"
                >${formatSignedDeltaSec(sampledRival.activeSegment.deltaSec)}${sampledRival.activeSegment.legRank !== null ? ` (#${sampledRival.activeSegment.legRank}/${sampledRival.activeSegment.legTotal})` : ""}</span>
              </div>`
            : null}
        </div>
      </section>
    `;
  }

  #terrainKindLabel(kind: SegmentTerrainKind, lang: string): string {
    switch (kind) {
      case "climb":
        return t("watch.rivalTerrainClimb", lang);
      case "descent":
        return t("watch.rivalTerrainDescent", lang);
      case "rolling":
        return t("watch.rivalTerrainRolling", lang);
    }
  }

  #renderRivalComparisonBar(lang: string) {
    const cset = this.#candidateSet;
    if (!cset || cset.candidates.length === 0) return null;
    const comp = this.#comparison;
    const activeRival =
      comp?.rival ??
      cset.candidates.find((c) => c.id === this.#selectedRivalId) ??
      null;

    const q = this.#rivalQuery.trim().toLowerCase();
    const filteredCandidates = q
      ? cset.candidates.filter((c) => {
          const hay = [
            c.name,
            c.club,
            c.cat,
            c.bib !== null ? String(c.bib) : "",
            c.classRank !== null ? `#${c.classRank}` : "",
          ]
            .join(" ")
            .toLowerCase();
          return hay.includes(q);
        })
      : cset.candidates;

    const quickChip = (
      cand: WatchComparisonCandidate | null,
      prefixLabel: string,
    ) => {
      if (!cand) return null;
      const selected = this.#selectedRivalId === cand.id;
      return html`
        <button
          type="button"
          class="t0-watch-rival-chip"
          aria-pressed="${selected}"
          @click="${() => this.#selectRival(cand.id)}"
        >
          <span class="t0-watch-rival-chip-tag">${prefixLabel}</span>
          <span class="t0-watch-rival-chip-name">${cand.classRank !== null ? `#${cand.classRank} ` : ""}${cand.name}</span>
          ${cand.totalDeltaSec !== null
            ? html`<span
                class="mono t0-watch-delta-text"
                data-tone="${cand.totalDeltaSec < -0.05 ? "gain" : cand.totalDeltaSec > 0.05 ? "loss" : "even"}"
              >${formatSignedDeltaSec(cand.totalDeltaSec)}</span>`
            : null}
        </button>
      `;
    };

    return html`
      <section class="t0-watch-rival-bar" aria-label="${t("watch.rivalCompareTitle", lang)}">
        <div class="t0-watch-rival-picker-row">
          <div class="t0-watch-rival-quick-group">
            <span class="t0-watch-rival-heading">${t("watch.rivalCompareWith", lang)}</span>
            ${quickChip(
              cset.classWinner,
              cset.classWinner?.isClassWinner
                ? t("watch.rivalClassWinner", lang)
                : t("watch.rivalRunnerUp", lang),
            )}
            ${cset.justAhead && cset.justAhead.id !== cset.classWinner?.id
              ? quickChip(cset.justAhead, t("watch.rivalJustAhead", lang))
              : null}
            ${cset.justBehind && cset.justBehind.id !== cset.classWinner?.id
              ? quickChip(cset.justBehind, t("watch.rivalJustBehind", lang))
              : null}
          </div>

          <div class="t0-watch-rival-search-wrap">
            <div class="t0-watch-rival-input-box">
              ${t0Icon("search")}
              <input
                type="search"
                class="t0-watch-rival-input"
                .value="${this.#rivalQuery}"
                placeholder="${activeRival
                  ? `${activeRival.classRank !== null ? `#${activeRival.classRank} ` : ""}${activeRival.name}`
                  : t("watch.rivalSearchPlaceholder", lang)}"
                aria-label="${t("watch.rivalSearchPlaceholder", lang)}"
                aria-expanded="${this.#rivalDropdownOpen}"
                @focus="${() => {
                  this.#rivalDropdownOpen = true;
                }}"
                @input="${(e: Event) => {
                  this.#rivalQuery = (e.currentTarget as HTMLInputElement).value;
                  this.#rivalDropdownOpen = true;
                }}"
                @keydown="${(e: KeyboardEvent) => {
                  if (e.key === "Escape") {
                    this.#rivalDropdownOpen = false;
                    this.#rivalQuery = "";
                  } else if (e.key === "Enter" && filteredCandidates.length > 0) {
                    e.preventDefault();
                    this.#selectRival(filteredCandidates[0].id);
                  }
                }}"
              />
              <button
                type="button"
                class="t0-watch-rival-toggle"
                aria-label="${t("watch.rivalSelectAthlete", lang)}"
                @click="${() => {
                  this.#rivalDropdownOpen = !this.#rivalDropdownOpen;
                }}"
              >
                ${t0Icon("chevron-down")}
              </button>
            </div>

            ${this.#rivalDropdownOpen
              ? html`
                <div class="t0-watch-rival-dropdown" role="listbox" aria-label="${t("watch.rivalSelectAthlete", lang)}">
                  ${filteredCandidates.length === 0
                    ? html`<p class="t0-watch-rival-empty">${t("watch.rivalNoMatch", lang)}</p>`
                    : filteredCandidates.slice(0, 60).map((cand) => html`
                      <button
                        type="button"
                        role="option"
                        class="t0-watch-rival-option"
                        aria-selected="${this.#selectedRivalId === cand.id}"
                        @click="${() => this.#selectRival(cand.id)}"
                      >
                        <span class="t0-watch-rival-opt-rank mono">
                          ${cand.classRank !== null
                            ? `#${cand.classRank}`
                            : cand.courseRank !== null
                            ? `#${cand.courseRank}`
                            : "—"}
                        </span>
                        <span class="t0-watch-rival-opt-main">
                          <span class="t0-watch-rival-opt-name">
                            ${cand.bib !== null ? html`<span class="t0-bib-badge mono">${cand.bib}</span>` : null}
                            <span>${cand.name}</span>
                            ${cand.isClassWinner
                              ? html`<span class="t0-watch-pill" data-tone="active">${t("watch.rivalClassWinner", lang)}</span>`
                              : !cand.isSameClass && cand.cat
                              ? html`<span class="t0-watch-pill" data-tone="muted">${cand.cat}</span>`
                              : null}
                          </span>
                          ${cand.club
                            ? html`<span class="t0-watch-rival-opt-club">${cand.club}</span>`
                            : null}
                        </span>
                        <span class="t0-watch-rival-opt-time mono">
                          ${cand.usedSec !== null ? formatClockSec(cand.usedSec) : "—"}
                        </span>
                        <span
                          class="t0-watch-rival-opt-delta mono t0-watch-delta-text"
                          data-tone="${cand.totalDeltaSec !== null && cand.totalDeltaSec < -0.05 ? "gain" : cand.totalDeltaSec !== null && cand.totalDeltaSec > 0.05 ? "loss" : "even"}"
                        >
                          ${formatSignedDeltaSec(cand.totalDeltaSec)}
                        </span>
                      </button>
                    `)}
                </div>
              `
              : null}
          </div>
        </div>

        ${comp
          ? html`
            <div class="t0-watch-rival-kpi-grid">
              <div class="t0-watch-rival-kpi">
                <span class="t0-watch-kpi-label">${t("watch.rivalTotalGap", lang)}</span>
                <span
                  class="t0-watch-kpi-val mono t0-watch-delta-text"
                  data-tone="${comp.totalDeltaSec !== null && comp.totalDeltaSec < -0.05 ? "gain" : comp.totalDeltaSec !== null && comp.totalDeltaSec > 0.05 ? "loss" : "even"}"
                >${formatSignedDeltaSec(comp.totalDeltaSec)}</span>
                <span class="t0-watch-kpi-label mono">
                  ${comp.rival.usedSec !== null ? `${t("watch.rivalFinish", lang)} ${formatClockSec(comp.rival.usedSec)}` : ""}
                </span>
              </div>

              <div class="t0-watch-rival-kpi">
                <span class="t0-watch-kpi-label">${t("watch.rivalGainLossSum", lang)}</span>
                <div class="t0-watch-rival-gl-pair mono">
                  <span class="t0-watch-delta-text" data-tone="gain">${comp.gainedSec > 0 ? formatSignedDeltaSec(-comp.gainedSec) : "0.0 s"}</span>
                  <span class="t0-watch-delta-text" data-tone="loss">${comp.lostSec > 0 ? formatSignedDeltaSec(comp.lostSec) : "0.0 s"}</span>
                </div>
                <span class="t0-watch-kpi-label">
                  ${t("watch.rivalMatchedSplits", lang, { count: comp.segments.length })}
                </span>
              </div>

              ${comp.bestSegment
                ? html`
                  <button
                    type="button"
                    class="t0-watch-rival-kpi t0-watch-rival-kpi-btn"
                    @click="${() => this.#selectSegment(comp.bestSegment!)}"
                  >
                    <span class="t0-watch-kpi-label">${t("watch.rivalStrongestLeg", lang)}</span>
                    <span class="t0-watch-rival-leg-title">${comp.bestSegment.fromLabel} → ${comp.bestSegment.toLabel}</span>
                    <span
                      class="t0-watch-kpi-label mono t0-watch-delta-text"
                      data-tone="${comp.bestSegment.deltaSec < -0.05 ? "gain" : comp.bestSegment.deltaSec > 0.05 ? "loss" : "even"}"
                    >
                      ${formatSignedDeltaSec(comp.bestSegment.deltaSec)}${comp.bestSegment.deltaSecPerKm !== null ? ` (${formatSignedDeltaSec(comp.bestSegment.deltaSecPerKm)}/${t("watch.unitKm", lang)})` : ""}
                    </span>
                  </button>
                `
                : null}

              ${comp.worstSegment
                ? html`
                  <button
                    type="button"
                    class="t0-watch-rival-kpi t0-watch-rival-kpi-btn"
                    @click="${() => this.#selectSegment(comp.worstSegment!)}"
                  >
                    <span class="t0-watch-kpi-label">${t("watch.rivalWeakestLeg", lang)}</span>
                    <span class="t0-watch-rival-leg-title">${comp.worstSegment.fromLabel} → ${comp.worstSegment.toLabel}</span>
                    <span
                      class="t0-watch-kpi-label mono t0-watch-delta-text"
                      data-tone="${comp.worstSegment.deltaSec < -0.05 ? "gain" : comp.worstSegment.deltaSec > 0.05 ? "loss" : "even"}"
                    >
                      ${formatSignedDeltaSec(comp.worstSegment.deltaSec)}${comp.worstSegment.deltaSecPerKm !== null ? ` (${formatSignedDeltaSec(comp.worstSegment.deltaSecPerKm)}/${t("watch.unitKm", lang)})` : ""}
                    </span>
                  </button>
                `
                : null}

              <div class="t0-watch-rival-kpi">
                <span class="t0-watch-kpi-label">${t("watch.rivalTerrainSplit", lang)}</span>
                <div class="t0-watch-rival-terrain-list">
                  ${(["climb", "rolling", "descent"] as const).map((kind) => {
                    const b = comp.terrainSummary[kind];
                    if (b.count === 0) return null;
                    return html`
                      <span class="t0-watch-rival-terrain-item">
                        <span>${this.#terrainKindLabel(kind, lang)}</span>
                        <span
                          class="mono t0-watch-delta-text"
                          data-tone="${b.deltaSec < -0.05 ? "gain" : b.deltaSec > 0.05 ? "loss" : "even"}"
                        >${formatSignedDeltaSec(b.deltaSec)}</span>
                      </span>
                    `;
                  })}
                </div>
              </div>
            </div>
          `
          : html`<p class="t0-watch-card-sub">${t("watch.rivalNoSharedSplits", lang)}</p>`}
      </section>
    `;
  }

  #renderMapCard(
    lang: string,
    sampled: ReturnType<typeof sampleAtTime>,
    sampledRival: SampledRivalState,
  ) {
    const parsed = this.#parsed!;
    const charts = this.#charts!;
    const proj = charts.projectedGps;
    const comparison = this.#comparison;
    const colored: ColoredGpsResult =
      this.#mapColorBy === "delta" && this.#deltaGpsSegments
        ? this.#deltaGpsSegments
        : charts.gpsByColor[
            this.#mapColorBy === "delta" ? "speed" : this.#mapColorBy
          ];
    const alignment = this.#alignment;

    const cursorIdx = sampled.gps.sampleIndex;
    const cursorPt =
      cursorIdx !== null && proj.points[cursorIdx]
        ? proj.points[cursorIdx]
        : null;

    const ghostPt =
      comparison && sampledRival.ghostWatchSec !== null
        ? (() => {
            const gSampled = sampleAtTime(parsed, sampledRival.ghostWatchSec);
            return gSampled.gps.sampleIndex !== null
              ? proj.points[gSampled.gps.sampleIndex] ?? null
              : null;
          })()
        : null;

    const traversedPts =
      cursorIdx !== null && proj.points.length > 0
        ? proj.points
            .slice(0, cursorIdx + 1)
            .map((p) => `${p.x.toFixed(2)},${p.y.toFixed(2)}`)
            .join(" ")
        : "";

    const startPt = proj.points[0] ?? null;
    const finishPt = proj.points.at(-1) ?? null;

    const lapEvents = parsed.samples.events.filter(
      (ev) => ev.kind === "lap" && (ev.lapType === "Manual" || ev.lapType === "Distance"),
    );

    const cx = MAP_W / 2;
    const cy = MAP_H / 2;
    const mapTransform = `translate(${cx} ${cy}) scale(${this.#mapZoom.toFixed(3)}) translate(${(-cx + this.#mapPanX).toFixed(2)} ${(-cy + this.#mapPanY).toFixed(2)})`;
    const activeScaleBar = computeMapScaleBar(
      proj.metersPerPx,
      this.#mapZoom,
      Math.min(120, Math.max(48, MAP_W * 0.18)),
    );

    const isPace = prefersPaceUnit(parsed.header.activityTypeKey);
    const colorLegendMin = (() => {
      if (colored.minValue === null) return "—";
      switch (this.#mapColorBy) {
        case "speed":
          return isPace
            ? `${formatPaceMinPerKm(msToMinPerKm(colored.minValue / 3.6))} ${t("watch.unitPace", lang)}`
            : `${colored.minValue.toFixed(1)} ${t("watch.unitKmh", lang)}`;
        case "altitude":
          return `${Math.round(colored.minValue)} ${t("watch.unitM", lang)}`;
        case "verticalSpeed":
          return `${colored.minValue.toFixed(2)} ${t("watch.unitMps", lang)}`;
        case "lap":
          return `${t("watch.mapLapMarker", lang)} 1`;
        case "delta":
          return `${formatSignedDeltaSec(colored.minValue)}/${t("watch.unitKm", lang)}`;
      }
    })();

    const colorLegendMax = (() => {
      if (colored.maxValue === null) return "—";
      switch (this.#mapColorBy) {
        case "speed":
          return isPace
            ? `${formatPaceMinPerKm(msToMinPerKm(colored.maxValue / 3.6))} ${t("watch.unitPace", lang)}`
            : `${colored.maxValue.toFixed(1)} ${t("watch.unitKmh", lang)}`;
        case "altitude":
          return `${Math.round(colored.maxValue)} ${t("watch.unitM", lang)}`;
        case "verticalSpeed":
          return `+${colored.maxValue.toFixed(2)} ${t("watch.unitMps", lang)}`;
        case "lap":
          return `${t("watch.mapLapMarker", lang)} ${Math.round(colored.maxValue)}`;
        case "delta":
          return `${formatSignedDeltaSec(colored.maxValue)}/${t("watch.unitKm", lang)}`;
      }
    })();

    const colorModes: { id: MapColorMode; label: string }[] = [
      ...(comparison && this.#deltaGpsSegments
        ? [{ id: "delta" as const, label: t("watch.mapColorDelta", lang) }]
        : []),
      {
        id: "speed",
        label: isPace ? t("watch.mapColorPace", lang) : t("watch.mapColorSpeed", lang),
      },
      { id: "altitude", label: t("watch.mapColorAltitude", lang) },
      { id: "verticalSpeed", label: t("watch.mapColorVerticalSpeed", lang) },
      { id: "lap", label: t("watch.mapColorLap", lang) },
    ];

    return html`
      <article class="t0-watch-card">
        <div class="t0-watch-card-head">
          <div>
            <h3>${t("watch.mapTitle", lang)}</h3>
            <p class="t0-watch-card-sub">${t("watch.mapClickHint", lang)}</p>
          </div>
        </div>

        <div class="t0-watch-map-controls">
          <div class="t0-watch-seg-tabs" role="group" aria-label="${t("watch.mapColorBy", lang)}">
            ${colorModes.map((mode) => html`
              <button
                type="button"
                class="t0-watch-seg-tab"
                aria-pressed="${this.#mapColorBy === mode.id}"
                @click="${() => {
                  this.#userPickedMapColor = true;
                  this.#mapColorBy = mode.id;
                }}"
              >
                ${mode.label}
              </button>
            `)}
          </div>

          <div class="t0-watch-zoom-controls">
            <button
              type="button"
              class="t0-watch-zoom-btn"
              aria-label="${t("watch.mapZoomIn", lang)}"
              @click="${() => this.#zoomMap(1.35)}"
            >+</button>
            <button
              type="button"
              class="t0-watch-zoom-btn"
              aria-label="${t("watch.mapZoomOut", lang)}"
              @click="${() => this.#zoomMap(1 / 1.35)}"
            >-</button>
            <button
              type="button"
              class="t0-watch-zoom-btn"
              aria-label="${t("watch.mapZoomReset", lang)}"
              @click="${() => this.#resetMapView()}"
            >1:1</button>
          </div>
        </div>

        ${proj.points.length === 0
          ? html`<p class="t0-watch-card-sub">${t("watch.mapEmpty", lang)}</p>`
          : html`
            <div
              class="t0-watch-map-viewport"
              data-panning="${this.#mapPanning}"
              @wheel="${this.#handleMapWheel}"
              @pointerdown="${this.#handleMapPointerDown}"
              @pointermove="${this.#handleMapPointerMove}"
              @pointerup="${this.#handleMapPointerUp}"
              @pointercancel="${() => {
                this.#mapDragStart = null;
                this.#mapPanning = false;
              }}"
            >
              <svg
                class="t0-watch-map-svg"
                viewBox="0 0 ${MAP_W} ${MAP_H}"
                role="img"
                aria-label="${t("watch.mapTitle", lang)}"
              >
                <g transform="${mapTransform}">
                  <!-- Subtle base track casing -->
                  <polyline
                    points="${proj.polylinePoints}"
                    fill="none"
                    stroke="var(--border)"
                    stroke-width="${(6 / this.#mapZoom).toFixed(2)}"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    opacity="0.65"
                  />

                  <!-- Color-coded GPS segments -->
                  ${colored.segments.map(
                    (seg) => svg`
                      <line
                        x1="${seg.x1.toFixed(2)}"
                        y1="${seg.y1.toFixed(2)}"
                        x2="${seg.x2.toFixed(2)}"
                        y2="${seg.y2.toFixed(2)}"
                        stroke="${seg.color}"
                        stroke-width="${(3.2 / Math.sqrt(this.#mapZoom)).toFixed(2)}"
                        stroke-linecap="round"
                      />
                    `,
                  )}

                  <!-- Traversed highlight trail -->
                  ${traversedPts
                    ? svg`<polyline
                        points="${traversedPts}"
                        fill="none"
                        stroke="var(--foreground)"
                        stroke-width="${(1.4 / Math.sqrt(this.#mapZoom)).toFixed(2)}"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                        opacity="0.7"
                      />`
                    : null}

                  <!-- Lap / Autolap event pins -->
                  ${lapEvents.map((ev) => {
                    const s = sampleAtTime(parsed, ev.tSec);
                    const pt =
                      s.gps.sampleIndex !== null
                        ? proj.points[s.gps.sampleIndex]
                        : null;
                    if (!pt) return null;
                    const isManual = ev.lapType === "Manual";
                    return svg`
                      <circle
                        cx="${pt.x.toFixed(2)}"
                        cy="${pt.y.toFixed(2)}"
                        r="${((isManual ? 4.8 : 3.1) / Math.sqrt(this.#mapZoom)).toFixed(2)}"
                        fill="${isManual ? "#7c3aed" : "#0ea5e9"}"
                        stroke="var(--card)"
                        stroke-width="${(1.2 / Math.sqrt(this.#mapZoom)).toFixed(2)}"
                      />
                    `;
                  })}

                  <!-- Official nanotime split markers -->
                  ${(alignment?.markers ?? []).map((m) => {
                    if (m.latDeg === null || m.lonDeg === null) return null;
                    const s = sampleAtTime(parsed, m.tSec);
                    const pt =
                      s.gps.sampleIndex !== null
                        ? proj.points[s.gps.sampleIndex]
                        : null;
                    if (!pt) return null;
                    return svg`
                      <g>
                        <circle
                          cx="${pt.x.toFixed(2)}"
                          cy="${pt.y.toFixed(2)}"
                          r="${(5.2 / Math.sqrt(this.#mapZoom)).toFixed(2)}"
                          fill="#f59e0b"
                          stroke="#111827"
                          stroke-width="${(1.2 / Math.sqrt(this.#mapZoom)).toFixed(2)}"
                        />
                      </g>
                    `;
                  })}

                  <!-- Start & Finish pins -->
                  ${startPt
                    ? svg`<circle
                        cx="${startPt.x.toFixed(2)}"
                        cy="${startPt.y.toFixed(2)}"
                        r="${(5.5 / Math.sqrt(this.#mapZoom)).toFixed(2)}"
                        fill="#10b981"
                        stroke="var(--card)"
                        stroke-width="${(1.6 / Math.sqrt(this.#mapZoom)).toFixed(2)}"
                      />`
                    : null}
                  ${finishPt && proj.points.length > 1
                    ? svg`<rect
                        x="${(finishPt.x - 4.5 / Math.sqrt(this.#mapZoom)).toFixed(2)}"
                        y="${(finishPt.y - 4.5 / Math.sqrt(this.#mapZoom)).toFixed(2)}"
                        width="${(9 / Math.sqrt(this.#mapZoom)).toFixed(2)}"
                        height="${(9 / Math.sqrt(this.#mapZoom)).toFixed(2)}"
                        rx="2"
                        fill="#ef4444"
                        stroke="var(--card)"
                        stroke-width="${(1.6 / Math.sqrt(this.#mapZoom)).toFixed(2)}"
                      />`
                    : null}

                  <!-- Rival ghost cursor (at same race elapsed time) -->
                  ${ghostPt && comparison
                    ? svg`
                      <g>
                        <circle
                          cx="${ghostPt.x.toFixed(2)}"
                          cy="${ghostPt.y.toFixed(2)}"
                          r="${(9 / Math.sqrt(this.#mapZoom)).toFixed(2)}"
                          fill="#f59e0b"
                          opacity="0.28"
                        />
                        <circle
                          cx="${ghostPt.x.toFixed(2)}"
                          cy="${ghostPt.y.toFixed(2)}"
                          r="${(4.8 / Math.sqrt(this.#mapZoom)).toFixed(2)}"
                          fill="#f59e0b"
                          stroke="#111827"
                          stroke-width="${(1.6 / Math.sqrt(this.#mapZoom)).toFixed(2)}"
                        />
                        <text
                          x="${(ghostPt.x + 8 / Math.sqrt(this.#mapZoom)).toFixed(2)}"
                          y="${(ghostPt.y + 3 / Math.sqrt(this.#mapZoom)).toFixed(2)}"
                          font-size="${(9.5 / Math.sqrt(this.#mapZoom)).toFixed(2)}"
                          font-weight="700"
                          fill="#f59e0b"
                          stroke="var(--card)"
                          stroke-width="${(2.5 / Math.sqrt(this.#mapZoom)).toFixed(2)}"
                          paint-order="stroke"
                          class="mono"
                        >${comparison.rival.classRank !== null ? `#${comparison.rival.classRank}` : comparison.rival.bib !== null ? `#${comparison.rival.bib}` : ""}</text>
                      </g>
                    `
                    : null}

                  <!-- Synchronized live cursor -->
                  ${cursorPt
                    ? svg`
                      <g>
                        <circle
                          cx="${cursorPt.x.toFixed(2)}"
                          cy="${cursorPt.y.toFixed(2)}"
                          r="${(9 / Math.sqrt(this.#mapZoom)).toFixed(2)}"
                          fill="var(--primary)"
                          opacity="0.25"
                        />
                        <circle
                          cx="${cursorPt.x.toFixed(2)}"
                          cy="${cursorPt.y.toFixed(2)}"
                          r="${(5 / Math.sqrt(this.#mapZoom)).toFixed(2)}"
                          fill="var(--primary)"
                          stroke="var(--card)"
                          stroke-width="${(2 / Math.sqrt(this.#mapZoom)).toFixed(2)}"
                        />
                      </g>
                    `
                    : null}
                </g>

                <!-- North Arrow (top-right) -->
                <g transform="translate(${MAP_W - 28} 26)">
                  <circle cx="0" cy="0" r="14" fill="var(--card)" stroke="var(--border)" opacity="0.9" />
                  <polygon points="0,-10 3.5,2 0,-1 -3.5,2" fill="var(--foreground)" />
                  <text x="0" y="10" text-anchor="middle" font-size="8.5" font-weight="700" fill="var(--muted-foreground)">${t("watch.mapNorth", lang)}</text>
                </g>

                <!-- Scale Bar (bottom-left) -->
                <g transform="translate(16 ${MAP_H - 18})">
                  <rect x="-4" y="-14" width="${(activeScaleBar.px + 12).toFixed(1)}" height="20" rx="4" fill="var(--card)" opacity="0.86" />
                  <line
                    x1="0"
                    y1="0"
                    x2="${activeScaleBar.px.toFixed(1)}"
                    y2="0"
                    stroke="var(--foreground)"
                    stroke-width="2"
                  />
                  <line x1="0" y1="-4" x2="0" y2="2" stroke="var(--foreground)" stroke-width="1.5" />
                  <line
                    x1="${activeScaleBar.px.toFixed(1)}"
                    y1="-4"
                    x2="${activeScaleBar.px.toFixed(1)}"
                    y2="2"
                    stroke="var(--foreground)"
                    stroke-width="1.5"
                  />
                  <text x="2" y="-5" font-size="9.5" font-weight="600" fill="var(--foreground)" class="mono">
                    ${activeScaleBar.label} ${activeScaleBar.unit === "km" ? t("watch.unitKm", lang) : t("watch.unitM", lang)}
                  </text>
                </g>
              </svg>
            </div>

            <div class="t0-watch-map-legend">
              <span class="mono">${colorLegendMin}</span>
              <div class="t0-watch-ramp-bar" data-mode="${this.#mapColorBy}"></div>
              <span class="mono">${colorLegendMax}</span>
            </div>
          `}
      </article>
    `;
  }

  #renderKpiAndTerrain(lang: string) {
    const h = this.#parsed!.header;
    const totalDur = Math.max(1e-6, h.durationSec);
    const ascentPct = (h.ascentTimeSec / totalDur) * 100;
    const descentPct = (h.descentTimeSec / totalDur) * 100;
    const levelPct = (h.levelTimeSec / totalDur) * 100;
    const pausePct = (h.pauseTimeSec / totalDur) * 100;

    return html`
      <div class="t0-watch-right-stack">
        <article class="t0-watch-card">
          <div class="t0-watch-card-head">
            <h3>${t("watch.kpiTitle", lang)}</h3>
          </div>
          <div class="t0-watch-kpi-grid">
            <div class="t0-watch-kpi-box">
              <span class="t0-watch-kpi-label">${t("watch.distance", lang)}</span>
              <span class="t0-watch-kpi-val mono">${h.distanceKm.toFixed(2)} ${t("watch.unitKm", lang)}</span>
            </div>
            <div class="t0-watch-kpi-box">
              <span class="t0-watch-kpi-label">${t("watch.duration", lang)}</span>
              <span class="t0-watch-kpi-val mono">${formatClockSec(h.durationSec)}</span>
              <span class="t0-watch-kpi-label mono">${t("watch.kpiPaused", lang)} ${h.pauseDurationSec.toFixed(1)} ${t("watch.unitSec", lang)}</span>
            </div>
            <div class="t0-watch-kpi-box">
              <span class="t0-watch-kpi-label">${t("watch.kpiAvgSpeed", lang)}</span>
              <span class="t0-watch-kpi-val mono">${h.avgSpeedKmh !== null ? `${h.avgSpeedKmh.toFixed(1)} ${t("watch.unitKmh", lang)}` : "—"}</span>
              <span class="t0-watch-kpi-label mono">${t("watch.kpiAvgPace", lang)} ${formatPaceMinPerKm(h.avgPaceMinPerKm)}</span>
            </div>
            <div class="t0-watch-kpi-box">
              <span class="t0-watch-kpi-label">${t("watch.kpiAscent", lang)}</span>
              <span class="t0-watch-kpi-val mono">${h.ascentM !== null ? `${h.ascentM.toFixed(1)} ${t("watch.unitM", lang)}` : "—"}</span>
              <span class="t0-watch-kpi-label mono">${t("watch.kpiDescent", lang)} ${h.descentM !== null ? `${h.descentM.toFixed(1)} ${t("watch.unitM", lang)}` : "—"}</span>
            </div>
            <div class="t0-watch-kpi-box">
              <span class="t0-watch-kpi-label">${t("watch.kpiElevRange", lang)}</span>
              <span class="t0-watch-kpi-val mono">${h.altitudeMinM !== null && h.altitudeMaxM !== null
                ? `${Math.round(h.altitudeMinM)} - ${Math.round(h.altitudeMaxM)} ${t("watch.unitM", lang)}`
                : "—"}</span>
              <span class="t0-watch-kpi-label mono">${t("watch.kpiAvgVspeed", lang)} ${h.verticalSpeedMps !== null ? `${h.verticalSpeedMps.toFixed(3)} ${t("watch.unitMps", lang)}` : "—"}</span>
            </div>
          </div>
        </article>

        <article class="t0-watch-card">
          <div class="t0-watch-card-head">
            <h3>${t("watch.terrainTitle", lang)}</h3>
          </div>
          <div
            class="t0-watch-stacked-bar"
            style="grid-template-columns: ${Math.max(0.5, ascentPct).toFixed(2)}fr ${Math.max(0.5, descentPct).toFixed(2)}fr ${Math.max(0.5, levelPct).toFixed(2)}fr ${Math.max(0.1, pausePct).toFixed(2)}fr;"
          >
            <div style="background: #f59e0b;" title="${t("watch.terrainAscent", lang)}"></div>
            <div style="background: #0284c7;" title="${t("watch.terrainDescent", lang)}"></div>
            <div style="background: #10b981;" title="${t("watch.terrainLevel", lang)}"></div>
            <div style="background: var(--muted-foreground);" title="${t("watch.terrainPaused", lang)}"></div>
          </div>
          <div class="t0-watch-terrain-legend">
            <div class="t0-watch-legend-item">
              <span class="t0-watch-swatch" style="background: #f59e0b;"></span>
              <span>${t("watch.terrainAscent", lang)}</span>
              <span class="mono">${formatClockSec(h.ascentTimeSec)} (${ascentPct.toFixed(0)}${t("watch.unitPct", lang)})</span>
            </div>
            <div class="t0-watch-legend-item">
              <span class="t0-watch-swatch" style="background: #0284c7;"></span>
              <span>${t("watch.terrainDescent", lang)}</span>
              <span class="mono">${formatClockSec(h.descentTimeSec)} (${descentPct.toFixed(0)}${t("watch.unitPct", lang)})</span>
            </div>
            <div class="t0-watch-legend-item">
              <span class="t0-watch-swatch" style="background: #10b981;"></span>
              <span>${t("watch.terrainLevel", lang)}</span>
              <span class="mono">${formatClockSec(h.levelTimeSec)} (${levelPct.toFixed(0)}${t("watch.unitPct", lang)})</span>
            </div>
            <div class="t0-watch-legend-item">
              <span class="t0-watch-swatch" style="background: var(--muted-foreground);"></span>
              <span>${t("watch.terrainPaused", lang)}</span>
              <span class="mono">${h.pauseTimeSec.toFixed(1)} ${t("watch.unitSec", lang)}</span>
            </div>
          </div>
        </article>
      </div>
    `;
  }

  #renderRivalDeltaCard(
    lang: string,
    bindScrubEvents: (
      e: PointerEvent,
      kind: "down" | "move" | "up" | "cancel",
    ) => void,
    sampledRival: SampledRivalState,
  ) {
    const comp = this.#comparison;
    const parsed = this.#parsed;
    const charts = this.#charts;
    if (!comp || !parsed || !charts || comp.segments.length === 0) return null;

    const dur = Math.max(1, parsed.durationSec);
    const isPace = prefersPaceUnit(parsed.header.activityTypeKey);
    const padTop = 16;
    const padBottom = 24;
    const plotH = CHART_H_DELTA - padTop - padBottom;

    // Left Y-axis: per-segment gain/loss (green UP = gained time < 0, red DOWN = lost time > 0)
    const maxAbsLeg = Math.max(
      2,
      ...comp.segments.map((s) => Math.abs(s.deltaSec)),
    );
    const legDomain: NumericDomain = { min: -maxAbsLeg, max: maxAbsLeg };
    const zeroY = padTop + plotH / 2;
    const yForSignedGainUp = (deltaSec: number): number => {
      // Negative deltaSec (gaining) maps above zeroY; positive deltaSec (losing) maps below zeroY
      const norm = -deltaSec / maxAbsLeg;
      return zeroY - norm * (plotH / 2);
    };

    // Right Y-axis: cumulative delta curve
    const cumVals = comp.checkpoints.map((cp) => cp.cumDeltaSec);
    const cumDomain = computeNumericDomain([0, ...cumVals], {
      includeZero: true,
      padRatio: 0.12,
      minSpan: 5,
      fallbackMin: -10,
      fallbackMax: 10,
    });
    const cumSpan = Math.max(1e-6, cumDomain.max - cumDomain.min);
    const yForCum = (cumSec: number): number => {
      // Inverted so gaining (negative cumSec) rises up and losing (positive cumSec) drops down
      const norm = (cumDomain.max - cumSec) / cumSpan;
      return padTop + (1 - norm) * plotH;
    };
    const cumLinePath = comp.checkpoints
      .map((cp, idx) => {
        const x = xAtSec(cp.watchSec, dur);
        const y = yForCum(cp.cumDeltaSec);
        return `${idx === 0 ? "M" : "L"} ${x.toFixed(2)} ${y.toFixed(2)}`;
      })
      .join(" ");

    // Subtle elevation silhouette mapped into the delta chart height
    const elevMin = charts.elevation.domain.min;
    const elevSpan = Math.max(1e-6, charts.elevation.domain.max - elevMin);
    const elevBgPath = (() => {
      const pts = charts.elevation.points;
      if (pts.length < 2) return "";
      const coords = pts.map((p) => {
        const x = xAtSec(p.tSec, dur);
        const norm = (p.value - elevMin) / elevSpan;
        const y = padTop + plotH - norm * plotH;
        return `${x.toFixed(2)} ${y.toFixed(2)}`;
      });
      const firstX = xAtSec(pts[0].tSec, dur).toFixed(2);
      const lastX = xAtSec(pts[pts.length - 1].tSec, dur).toFixed(2);
      const baseY = (padTop + plotH).toFixed(2);
      return `M ${firstX} ${baseY} L ${coords.join(" L ")} L ${lastX} ${baseY} Z`;
    })();

    const leftTickVals = [-maxAbsLeg, 0, maxAbsLeg];
    const rightTickVals = computeTicks(cumDomain.min, cumDomain.max, 3);
    const cursorX = xAtSec(this.#currentSec, dur);
    const timeTicks = computeTicks(0, dur, 5);
    const activeSegIdx =
      this.#selectedSegmentIdx ?? sampledRival.activeSegment?.index ?? null;

    return html`
      <article class="t0-watch-chart-card">
        <div class="t0-watch-card-head">
          <div>
            <h3>${t("watch.rivalChartTitle", lang, { name: comp.rival.name })}</h3>
            <p class="t0-watch-card-sub">${t("watch.rivalChartSub", lang)}</p>
          </div>
          <div class="t0-watch-chart-legend">
            <span class="t0-watch-chart-legend-item">
              <span class="t0-watch-swatch" style="background: #10b981;"></span>
              <span>${t("watch.rivalGained", lang)}</span>
            </span>
            <span class="t0-watch-chart-legend-item">
              <span class="t0-watch-swatch" style="background: #f43f5e;"></span>
              <span>${t("watch.rivalLost", lang)}</span>
            </span>
            <span class="t0-watch-chart-legend-item">
              <span class="t0-watch-swatch" style="background: #f59e0b;"></span>
              <span>${t("watch.rivalCumGap", lang)}</span>
            </span>
          </div>
        </div>

        <div class="t0-watch-chart-svg-wrap">
          <svg
            class="t0-watch-chart-svg"
            viewBox="0 0 ${CHART_W} ${CHART_H_DELTA}"
            @pointerdown="${(e: PointerEvent) => bindScrubEvents(e, "down")}"
            @pointermove="${(e: PointerEvent) => bindScrubEvents(e, "move")}"
            @pointerup="${(e: PointerEvent) => bindScrubEvents(e, "up")}"
            @pointercancel="${(e: PointerEvent) => bindScrubEvents(e, "cancel")}"
          >
            <!-- Subtle elevation silhouette for instant terrain correlation -->
            ${elevBgPath
              ? svg`<path d="${elevBgPath}" fill="var(--muted-foreground)" opacity="0.09" />`
              : null}

            <!-- Horizontal grid lines + left ticks (gain up / loss down) -->
            ${leftTickVals.map((val) => {
              const y = yForSignedGainUp(val);
              const isZero = val === 0;
              return svg`
                <line
                  x1="${PAD_L}"
                  y1="${y.toFixed(2)}"
                  x2="${CHART_W - PAD_R}"
                  y2="${y.toFixed(2)}"
                  stroke="${isZero ? "var(--muted-foreground)" : "var(--border)"}"
                  stroke-dasharray="${isZero ? "none" : "3 3"}"
                  opacity="${isZero ? "0.65" : "0.9"}"
                />
                <text
                  x="${PAD_L - 6}"
                  y="${(y + 3).toFixed(2)}"
                  text-anchor="end"
                  font-size="10"
                  fill="var(--muted-foreground)"
                  class="mono"
                >${val === 0 ? "0s" : `${val < 0 ? "-" : "+"}${Math.round(Math.abs(val))}s`}</text>
              `;
            })}

            <!-- Right ticks (cumulative gap) -->
            ${rightTickVals.map((val) => {
              const y = yForCum(val);
              return svg`
                <text
                  x="${CHART_W - PAD_R + 6}"
                  y="${(y + 3).toFixed(2)}"
                  text-anchor="start"
                  font-size="10"
                  fill="#d97706"
                  class="mono"
                >${formatSignedDeltaSec(val, 0)}</text>
              `;
            })}

            <!-- Per-segment gain/loss bars -->
            ${comp.segments.map((seg) => {
              const x1 = xAtSec(seg.startWatchSec, dur);
              const x2 = xAtSec(seg.endWatchSec, dur);
              const barW = Math.max(4, x2 - x1 - 2);
              const barX = x1 + 1;
              const tipY = yForSignedGainUp(seg.deltaSec);
              const yTop = Math.min(zeroY, tipY);
              const barH = Math.max(2, Math.abs(tipY - zeroY));
              const isGain = seg.deltaSec < 0;
              const isSelected = activeSegIdx === seg.index;
              const color = isGain ? "#10b981" : "#f43f5e";
              return svg`
                <g
                  style="cursor: pointer;"
                  @click="${(e: Event) => {
                    e.stopPropagation();
                    this.#selectSegment(seg);
                  }}"
                >
                  <rect
                    x="${barX.toFixed(2)}"
                    y="${yTop.toFixed(2)}"
                    width="${barW.toFixed(2)}"
                    height="${barH.toFixed(2)}"
                    rx="2"
                    fill="${color}"
                    opacity="${isSelected ? "0.92" : "0.62"}"
                    stroke="${isSelected ? "var(--foreground)" : "none"}"
                    stroke-width="${isSelected ? "1.3" : "0"}"
                  >
                    <title>${seg.fromLabel} → ${seg.toLabel}: ${formatSignedDeltaSec(seg.deltaSec)}</title>
                  </rect>
                  ${barW >= 34
                    ? svg`<text
                        x="${(barX + barW / 2).toFixed(2)}"
                        y="${(isGain ? yTop - 3 : yTop + barH + 10).toFixed(2)}"
                        text-anchor="middle"
                        font-size="9"
                        font-weight="600"
                        fill="${color}"
                        class="mono"
                      >${formatSignedDeltaSec(seg.deltaSec, 1).replace(" s", "s")}</text>`
                    : null}
                </g>
              `;
            })}

            <!-- Cumulative gap curve -->
            ${cumLinePath
              ? svg`<path
                  d="${cumLinePath}"
                  fill="none"
                  stroke="#f59e0b"
                  stroke-width="2"
                  stroke-linejoin="round"
                />`
              : null}
            ${comp.checkpoints.map((cp, idx) => {
              const x = xAtSec(cp.watchSec, dur);
              const y = yForCum(cp.cumDeltaSec);
              return svg`
                <circle
                  cx="${x.toFixed(2)}"
                  cy="${y.toFixed(2)}"
                  r="${idx === 0 || idx === comp.checkpoints.length - 1 ? "3.6" : "2.8"}"
                  fill="#f59e0b"
                  stroke="var(--card)"
                  stroke-width="1.2"
                  style="cursor: pointer;"
                  @click="${(e: Event) => {
                    e.stopPropagation();
                    this.#seekTo(cp.watchSec);
                  }}"
                >
                  <title>${cp.label}: ${formatSignedDeltaSec(cp.cumDeltaSec)}</title>
                </circle>
              `;
            })}

            <!-- Time ticks -->
            ${timeTicks.map((tVal) => {
              const tx = xAtSec(tVal, dur);
              return svg`
                <text
                  x="${tx.toFixed(2)}"
                  y="${CHART_H_DELTA - 5}"
                  text-anchor="middle"
                  font-size="10"
                  fill="var(--muted-foreground)"
                  class="mono"
                >${formatClockSec(tVal)}</text>
              `;
            })}

            <!-- Live cursor -->
            <line
              x1="${cursorX.toFixed(2)}"
              y1="${padTop}"
              x2="${cursorX.toFixed(2)}"
              y2="${padTop + plotH}"
              stroke="var(--foreground)"
              stroke-width="1.5"
              opacity="0.85"
            />
          </svg>
        </div>

        <!-- Clickable per-segment breakdown matrix -->
        <div class="t0-watch-rival-table-wrap">
          <div class="t0-watch-rival-table" role="table" aria-label="${t("watch.rivalSegmentTable", lang)}">
            <div class="t0-watch-rival-thead" role="row">
              <span role="columnheader">${t("watch.rivalColSegment", lang)}</span>
              <span role="columnheader">${t("watch.rivalColTerrain", lang)}</span>
              <span role="columnheader">${t("watch.rivalColAthleteLeg", lang)}</span>
              <span role="columnheader">${t("watch.rivalColRivalLeg", lang)}</span>
              <span role="columnheader">${t("watch.rivalColDelta", lang)}</span>
              <span role="columnheader">${t("watch.rivalColDeltaPerKm", lang)}</span>
              <span role="columnheader">${t("watch.rivalColCumDelta", lang)}</span>
              <span role="columnheader">${t("watch.rivalColLegRank", lang)}</span>
              <span role="columnheader">${isPace ? t("watch.pace", lang) : t("watch.speed", lang)}</span>
            </div>
            ${comp.segments.map((seg) => {
              const isActive = activeSegIdx === seg.index;
              const tone =
                seg.deltaSec < -0.05
                  ? "gain"
                  : seg.deltaSec > 0.05
                  ? "loss"
                  : "even";
              const cumTone =
                seg.cumDeltaSec < -0.05
                  ? "gain"
                  : seg.cumDeltaSec > 0.05
                  ? "loss"
                  : "even";
              return html`
                <button
                  type="button"
                  role="row"
                  class="t0-watch-rival-trow"
                  data-active="${isActive}"
                  @click="${() => this.#selectSegment(seg)}"
                >
                  <span class="t0-watch-rival-seg-name" role="cell">
                    <span>${seg.fromLabel} → ${seg.toLabel}</span>
                    ${seg.legKm !== null
                      ? html`<span class="t0-watch-rival-seg-km mono">${seg.legKm.toFixed(2)} ${t("watch.unitKm", lang)}</span>`
                      : null}
                  </span>
                  <span class="t0-watch-rival-terrain-pill" data-terrain="${seg.terrain}" role="cell">
                    <span>${this.#terrainKindLabel(seg.terrain, lang)}</span>
                    ${seg.ascentM >= 1 || seg.descentM >= 1
                      ? html`<span class="mono">+${Math.round(seg.ascentM)}/-${Math.round(seg.descentM)}${t("watch.unitM", lang)}</span>`
                      : null}
                  </span>
                  <span class="mono" role="cell">${formatClockSec(seg.targetLegSec)}</span>
                  <span class="mono text-muted-foreground" role="cell">${formatClockSec(seg.rivalLegSec)}</span>
                  <span class="mono t0-watch-delta-text font-semibold" data-tone="${tone}" role="cell">${formatSignedDeltaSec(seg.deltaSec)}</span>
                  <span class="mono t0-watch-delta-text" data-tone="${tone}" role="cell">${seg.deltaSecPerKm !== null ? `${formatSignedDeltaSec(seg.deltaSecPerKm)}/${t("watch.unitKm", lang)}` : "—"}</span>
                  <span class="mono t0-watch-delta-text" data-tone="${cumTone}" role="cell">${formatSignedDeltaSec(seg.cumDeltaSec)}</span>
                  <span class="mono" role="cell">${seg.legRank !== null ? `#${seg.legRank}/${seg.legTotal}` : "—"}</span>
                  <span class="mono" role="cell">${seg.avgSpeedKmh !== null
                    ? isPace
                      ? formatPaceMinPerKm(msToMinPerKm(seg.avgSpeedKmh / 3.6))
                      : `${seg.avgSpeedKmh.toFixed(1)}`
                    : "—"}</span>
                </button>
              `;
            })}
          </div>
        </div>
      </article>
    `;
  }

  #renderSynchronizedCharts(lang: string, sampledRival: SampledRivalState) {
    const parsed = this.#parsed!;
    const charts = this.#charts!;
    const perf = charts.performance;
    const isPace = perf.unitMode === "pace";
    const alignment = this.#alignment;
    const dur = Math.max(1, parsed.durationSec);

    const bindScrubEvents = (
      e: PointerEvent,
      kind: "down" | "move" | "up" | "cancel",
    ) => {
      switch (kind) {
        case "down":
          this.#scrubbingChart = true;
          (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
          this.#seekFromChartPointer(e);
          break;
        case "move":
          if (
            this.#scrubbingChart ||
            (!this.#playing && e.buttons === 0 && e.pointerType === "mouse")
          ) {
            this.#seekFromChartPointer(e);
          }
          break;
        case "up":
        case "cancel":
          this.#scrubbingChart = false;
          break;
      }
    };

    const vsZeroY = 136 + (196 - 136 - PAD_B) / 2;
    const av = parsed.channelAvailability;
    const hasPrimarySensor = av.hasHr || av.hasPower || av.hasTemperature;
    const hasPressureSensor = av.hasAbsPressure || av.hasSeaLevelPressure;
    const hasAnyOptionalSensor = hasPrimarySensor || hasPressureSensor;

    return html`
      <section class="t0-watch-charts-stack" aria-label="${t("watch.chartsTitle", lang)}">
        ${alignment?.hidden
          ? html`<div class="t0-watch-pill" data-tone="muted">${t("watch.raceHiddenNotice", lang)}</div>`
          : null}

        <!-- 1. Speed, Autolap Pace & Integrated Terrain Profile -->
        <article class="t0-watch-chart-card">
          <div class="t0-watch-card-head">
            <div>
              <h3>${t("watch.chartSpeedTitle", lang)}</h3>
              <p class="t0-watch-card-sub">${isPace ? t("watch.chartSpeedPaceSub", lang) : t("watch.chartSpeedSub", lang)}</p>
            </div>
            <div class="t0-watch-chart-legend">
              <span class="t0-watch-chart-legend-item">
                <span class="t0-watch-swatch" style="background: #059669;"></span>
                <span>${isPace ? t("watch.seriesPace", lang) : t("watch.seriesSpeed", lang)} (${isPace ? t("watch.unitPace", lang) : t("watch.unitKmh", lang)})</span>
              </span>
              ${charts.autolapStepsPath
                ? html`<span class="t0-watch-chart-legend-item">
                    <span class="t0-watch-swatch" style="background: #d97706;"></span>
                    <span>${t("watch.seriesAutolapAvg", lang)}</span>
                  </span>`
                : null}
              ${charts.speedElevation.linePath
                ? html`<span class="t0-watch-chart-legend-item">
                    <span class="t0-watch-swatch" style="background: #0284c7;"></span>
                    <span>${t("watch.seriesBaroAlt", lang)} (${t("watch.unitM", lang)})</span>
                  </span>`
                : null}
              ${(alignment?.markers.length ?? 0) > 0
                ? html`<span class="t0-watch-chart-legend-item">
                    <span class="t0-watch-swatch" style="background: #f59e0b;"></span>
                    <span>${t("watch.officialSplit", lang)}</span>
                  </span>`
                : null}
            </div>
          </div>
          <div class="t0-watch-chart-svg-wrap">
            <svg
              class="t0-watch-chart-svg"
              viewBox="0 0 ${CHART_W} ${CHART_H}"
              @pointerdown="${(e: PointerEvent) => bindScrubEvents(e, "down")}"
              @pointermove="${(e: PointerEvent) => bindScrubEvents(e, "move")}"
              @pointerup="${(e: PointerEvent) => bindScrubEvents(e, "up")}"
              @pointercancel="${(e: PointerEvent) => bindScrubEvents(e, "cancel")}"
            >
              ${this.#renderChartGridAndCursor(
                CHART_H,
                charts.speedTicks,
                charts.speed.domain,
                PAD_T,
                PAD_B,
                isPace ? (v) => formatPaceMinPerKm(-v) : (v) => `${v.toFixed(0)}`,
                charts.speedElevation.linePath ? charts.elevationTicks : undefined,
                charts.speedElevation.linePath ? charts.speedElevation.domain : undefined,
                charts.speedElevation.linePath
                  ? (v) => `${Math.round(v)}${t("watch.unitM", lang)}`
                  : undefined,
              )}
              ${charts.speedElevation.areaPath
                ? svg`<path d="${charts.speedElevation.areaPath}" fill="#0284c7" opacity="0.14" />`
                : null}
              ${charts.speedElevation.linePath
                ? svg`<path d="${charts.speedElevation.linePath}" fill="none" stroke="#0284c7" stroke-width="1.2" opacity="0.55" />`
                : null}
              ${charts.speed.areaPath
                ? svg`<path d="${charts.speed.areaPath}" fill="#059669" opacity="0.12" />`
                : null}
              ${charts.speed.linePath
                ? svg`<path d="${charts.speed.linePath}" fill="none" stroke="#059669" stroke-width="1.8" />`
                : null}
              ${charts.autolapStepsPath
                ? svg`<path d="${charts.autolapStepsPath}" fill="none" stroke="#d97706" stroke-width="2" />`
                : null}
              ${this.#renderSplitOverlays(alignment?.markers ?? [], dur, PAD_T, CHART_H - PAD_B)}
            </svg>
          </div>
        </article>

        <!-- 2. Elevation & Vertical Speed -->
        <article class="t0-watch-chart-card">
          <div class="t0-watch-card-head">
            <div>
              <h3>${t("watch.chartElevationTitle", lang)}</h3>
              <p class="t0-watch-card-sub">${t("watch.chartElevationSub", lang)}</p>
            </div>
            <div class="t0-watch-chart-legend">
              <span class="t0-watch-chart-legend-item">
                <span class="t0-watch-swatch" style="background: #0284c7;"></span>
                <span>${t("watch.seriesBaroAlt", lang)}</span>
              </span>
              ${charts.gpsElevation
                ? html`<span class="t0-watch-chart-legend-item">
                    <span class="t0-watch-swatch" style="background: #64748b;"></span>
                    <span>${t("watch.seriesGpsAlt", lang)}</span>
                  </span>`
                : null}
              <span class="t0-watch-chart-legend-item">
                <span class="t0-watch-swatch" style="background: #10b981;"></span>
                <span>${t("watch.seriesVspeed", lang)}</span>
              </span>
              ${(alignment?.markers.length ?? 0) > 0
                ? html`<span class="t0-watch-chart-legend-item">
                    <span class="t0-watch-swatch" style="background: #f59e0b;"></span>
                    <span>${t("watch.officialSplit", lang)}</span>
                  </span>`
                : null}
            </div>
          </div>

          <div class="t0-watch-chart-svg-wrap">
            <svg
              class="t0-watch-chart-svg"
              viewBox="0 0 ${CHART_W} ${CHART_H_ELEV}"
              @pointerdown="${(e: PointerEvent) => bindScrubEvents(e, "down")}"
              @pointermove="${(e: PointerEvent) => bindScrubEvents(e, "move")}"
              @pointerup="${(e: PointerEvent) => bindScrubEvents(e, "up")}"
              @pointercancel="${(e: PointerEvent) => bindScrubEvents(e, "cancel")}"
            >
              ${this.#renderChartGridAndCursor(
                CHART_H_ELEV,
                charts.elevationTicks,
                charts.elevation.domain,
                12,
                70,
                (v) => `${Math.round(v)}${t("watch.unitM", lang)}`,
              )}
              ${charts.elevation.areaPath
                ? svg`<path d="${charts.elevation.areaPath}" fill="#0284c7" opacity="0.18" />`
                : null}
              ${charts.elevation.linePath
                ? svg`<path d="${charts.elevation.linePath}" fill="none" stroke="#0284c7" stroke-width="2" />`
                : null}
              ${charts.gpsElevation?.linePath
                ? svg`<path d="${charts.gpsElevation.linePath}" fill="none" stroke="#64748b" stroke-width="1.4" stroke-dasharray="4 3" />`
                : null}
              <line x1="${PAD_L}" y1="${vsZeroY}" x2="${CHART_W - PAD_R}" y2="${vsZeroY}" stroke="var(--border)" />
              <text x="${PAD_L - 6}" y="${vsZeroY + 3}" text-anchor="end" font-size="9" fill="var(--muted-foreground)" class="mono">0</text>
              ${charts.vspeedPos?.areaPath
                ? svg`<path d="${charts.vspeedPos.areaPath}" fill="#10b981" opacity="0.35" />`
                : null}
              ${charts.vspeedNeg?.areaPath
                ? svg`<path d="${charts.vspeedNeg.areaPath}" fill="#3b82f6" opacity="0.35" />`
                : null}
              ${charts.vspeedLine?.linePath
                ? svg`<path d="${charts.vspeedLine.linePath}" fill="none" stroke="#0f766e" stroke-width="1.2" />`
                : null}
              ${this.#renderSplitOverlays(alignment?.markers ?? [], dur, 12, CHART_H_ELEV - PAD_B)}
            </svg>
          </div>
        </article>

        <!-- 2b. Grade-Adjusted Effort (GAP) & Course Gradient -->
        ${charts.gap
          ? html`
            <article class="t0-watch-chart-card">
              <div class="t0-watch-card-head">
                <div>
                  <h3>${t("watch.chartGapTitle", lang)}</h3>
                  <p class="t0-watch-card-sub">${t("watch.chartGapSub", lang)}</p>
                </div>
                <div class="t0-watch-chart-legend">
                  <span class="t0-watch-chart-legend-item">
                    <span class="t0-watch-swatch" style="background: #059669;"></span>
                    <span>${isPace ? t("watch.seriesActualPace", lang) : t("watch.seriesActualSpeed", lang)} (${isPace ? t("watch.unitPace", lang) : t("watch.unitKmh", lang)})</span>
                  </span>
                  <span class="t0-watch-chart-legend-item">
                    <span class="t0-watch-swatch" style="background: #f59e0b;"></span>
                    <span>${isPace ? t("watch.seriesGapPace", lang) : t("watch.seriesGapSpeed", lang)}</span>
                  </span>
                  <span class="t0-watch-chart-legend-item">
                    <span class="t0-watch-swatch" style="background: #3b82f6;"></span>
                    <span>${t("watch.seriesGrade", lang)} (${t("watch.unitPct", lang)})</span>
                  </span>
                </div>
              </div>
              <div class="t0-watch-chart-svg-wrap">
                <svg
                  class="t0-watch-chart-svg"
                  viewBox="0 0 ${CHART_W} ${CHART_H_ELEV}"
                  @pointerdown="${(e: PointerEvent) => bindScrubEvents(e, "down")}"
                  @pointermove="${(e: PointerEvent) => bindScrubEvents(e, "move")}"
                  @pointerup="${(e: PointerEvent) => bindScrubEvents(e, "up")}"
                  @pointercancel="${(e: PointerEvent) => bindScrubEvents(e, "cancel")}"
                >
                  ${this.#renderChartGridAndCursor(
                    CHART_H_ELEV,
                    charts.gap.gapTicks,
                    charts.gap.gapDomain,
                    12,
                    70,
                    isPace ? (v) => formatPaceMinPerKm(-v) : (v) => `${v.toFixed(0)}`,
                  )}
                  ${charts.gap.actual.linePath
                    ? svg`<path d="${charts.gap.actual.linePath}" fill="none" stroke="#059669" stroke-width="1.4" opacity="0.7" />`
                    : null}
                  ${charts.gap.adjusted.linePath
                    ? svg`<path d="${charts.gap.adjusted.linePath}" fill="none" stroke="#f59e0b" stroke-width="2" />`
                    : null}
                  <line x1="${PAD_L}" y1="${vsZeroY}" x2="${CHART_W - PAD_R}" y2="${vsZeroY}" stroke="var(--border)" />
                  <text x="${PAD_L - 6}" y="${vsZeroY + 3}" text-anchor="end" font-size="9" fill="var(--muted-foreground)" class="mono">0%</text>
                  <text x="${CHART_W - PAD_R + 6}" y="${136 + 8}" text-anchor="start" font-size="9" fill="var(--muted-foreground)" class="mono">+${Math.round(charts.gap.gradeDomain.max)}%</text>
                  <text x="${CHART_W - PAD_R + 6}" y="${CHART_H_ELEV - PAD_B}" text-anchor="start" font-size="9" fill="var(--muted-foreground)" class="mono">${Math.round(charts.gap.gradeDomain.min)}%</text>
                  ${charts.gap.gradePos?.areaPath
                    ? svg`<path d="${charts.gap.gradePos.areaPath}" fill="#f59e0b" opacity="0.32" />`
                    : null}
                  ${charts.gap.gradeNeg?.areaPath
                    ? svg`<path d="${charts.gap.gradeNeg.areaPath}" fill="#3b82f6" opacity="0.32" />`
                    : null}
                  ${charts.gap.gradeLine?.linePath
                    ? svg`<path d="${charts.gap.gradeLine.linePath}" fill="none" stroke="#475569" stroke-width="1.1" />`
                    : null}
                  ${this.#renderSplitOverlays(alignment?.markers ?? [], dur, 12, CHART_H_ELEV - PAD_B)}
                </svg>
              </div>
            </article>
          `
          : null}

        <!-- 3. Rival Gain / Loss per Split Segment -->
        ${this.#renderRivalDeltaCard(lang, bindScrubEvents, sampledRival)}

        <!-- 3b. Cycle / Stride Length & Climb Rate (VAM) -->
        ${charts.dynamics
          ? (() => {
              const dyn = charts.dynamics!;
              const hasCycle = Boolean(dyn.cycleLength?.linePath);
              const hasVam = Boolean(dyn.vam?.linePath);
              const leftTicks = hasCycle ? dyn.cycleTicks : dyn.vamTicks;
              const leftDomain = hasCycle
                ? dyn.cycleLength!.domain
                : dyn.vam!.domain;
              const leftFmt = hasCycle
                ? (v: number) => `${v.toFixed(1)}${t("watch.unitM", lang)}`
                : (v: number) => `${Math.round(v)}`;
              return html`
                <article class="t0-watch-chart-card">
                  <div class="t0-watch-card-head">
                    <div>
                      <h3>${t("watch.chartDynamicsTitle", lang)}</h3>
                      <p class="t0-watch-card-sub">${t("watch.chartDynamicsSub", lang)}</p>
                    </div>
                    <div class="t0-watch-chart-legend">
                      ${hasCycle
                        ? html`<span class="t0-watch-chart-legend-item">
                            <span class="t0-watch-swatch" style="background: #8b5cf6;"></span>
                            <span>${t("watch.seriesCycleLength", lang)} (${t("watch.unitM", lang)})</span>
                          </span>`
                        : null}
                      ${hasVam
                        ? html`<span class="t0-watch-chart-legend-item">
                            <span class="t0-watch-swatch" style="background: #f59e0b;"></span>
                            <span>${t("watch.seriesVam", lang)} (${t("watch.unitMPerHour", lang)})</span>
                          </span>`
                        : null}
                    </div>
                  </div>
                  <div class="t0-watch-chart-svg-wrap">
                    <svg
                      class="t0-watch-chart-svg"
                      viewBox="0 0 ${CHART_W} ${CHART_H}"
                      @pointerdown="${(e: PointerEvent) => bindScrubEvents(e, "down")}"
                      @pointermove="${(e: PointerEvent) => bindScrubEvents(e, "move")}"
                      @pointerup="${(e: PointerEvent) => bindScrubEvents(e, "up")}"
                      @pointercancel="${(e: PointerEvent) => bindScrubEvents(e, "cancel")}"
                    >
                      ${this.#renderChartGridAndCursor(
                        CHART_H,
                        leftTicks,
                        leftDomain,
                        PAD_T,
                        PAD_B,
                        leftFmt,
                        hasCycle && hasVam ? dyn.vamTicks : undefined,
                        hasCycle && hasVam ? dyn.vam!.domain : undefined,
                        hasCycle && hasVam
                          ? (v) => `${Math.round(v)} ${t("watch.unitMPerHour", lang)}`
                          : undefined,
                      )}
                      ${dyn.cycleLength?.areaPath
                        ? svg`<path d="${dyn.cycleLength.areaPath}" fill="#8b5cf6" opacity="0.12" />`
                        : null}
                      ${dyn.cycleLength?.linePath
                        ? svg`<path d="${dyn.cycleLength.linePath}" fill="none" stroke="#8b5cf6" stroke-width="1.6" />`
                        : null}
                      ${dyn.vam?.linePath
                        ? svg`<path d="${dyn.vam.linePath}" fill="none" stroke="#f59e0b" stroke-width="1.5" />`
                        : null}
                      ${this.#renderSplitOverlays(alignment?.markers ?? [], dur, PAD_T, CHART_H - PAD_B)}
                    </svg>
                  </div>
                </article>
              `;
            })()
          : null}

        <!-- 3c. Aerobic Efficiency & Cardiac Drift -->
        <article class="t0-watch-chart-card">
          <div class="t0-watch-card-head">
            <div>
              <h3>${t("watch.decouplingTitle", lang)}</h3>
              <p class="t0-watch-card-sub">${t("watch.decouplingSub", lang)}</p>
            </div>
            ${perf.aerobicDecoupling.available && charts.aerobic
              ? html`<div class="t0-watch-chart-legend">
                  <span
                    class="t0-watch-decoupling-badge mono"
                    data-tone="${perf.aerobicDecoupling.decouplingPct !== null && Math.abs(perf.aerobicDecoupling.decouplingPct) <= 5 ? "steady" : "drift"}"
                  >
                    ${t("watch.decouplingIndex", lang)}:
                    ${perf.aerobicDecoupling.decouplingPct !== null
                      ? `${perf.aerobicDecoupling.decouplingPct >= 0 ? "+" : ""}${perf.aerobicDecoupling.decouplingPct.toFixed(1)}${t("watch.unitPct", lang)}`
                      : "—"}
                  </span>
                  <span class="t0-watch-chart-legend-item">
                    <span class="t0-watch-swatch" style="background: #10b981;"></span>
                    <span>${t("watch.seriesEf", lang)} (${perf.aerobicDecoupling.unitKind === "wPerBeat" ? t("watch.unitWPerBeat", lang) : t("watch.unitMPerBeat", lang)})</span>
                  </span>
                  <span class="t0-watch-chart-legend-item">
                    <span class="t0-watch-swatch" style="background: #ef4444;"></span>
                    <span>${t("watch.seriesHr", lang)} (${t("watch.unitBpm", lang)})</span>
                  </span>
                </div>`
              : null}
          </div>
          ${perf.aerobicDecoupling.available && charts.aerobic
            ? html`
              <div class="t0-watch-decoupling-summary">
                <div class="t0-watch-kpi-box">
                  <span class="t0-watch-kpi-label">${t("watch.decouplingEfFirst", lang)}</span>
                  <span class="t0-watch-kpi-val mono">${perf.aerobicDecoupling.firstHalfEf !== null
                    ? `${perf.aerobicDecoupling.firstHalfEf.toFixed(2)} ${perf.aerobicDecoupling.unitKind === "wPerBeat" ? t("watch.unitWPerBeat", lang) : t("watch.unitMPerBeat", lang)}`
                    : "—"}</span>
                </div>
                <div class="t0-watch-kpi-box">
                  <span class="t0-watch-kpi-label">${t("watch.decouplingEfSecond", lang)}</span>
                  <span class="t0-watch-kpi-val mono">${perf.aerobicDecoupling.secondHalfEf !== null
                    ? `${perf.aerobicDecoupling.secondHalfEf.toFixed(2)} ${perf.aerobicDecoupling.unitKind === "wPerBeat" ? t("watch.unitWPerBeat", lang) : t("watch.unitMPerBeat", lang)}`
                    : "—"}</span>
                </div>
                <div class="t0-watch-kpi-box">
                  <span class="t0-watch-kpi-label">${t("watch.decouplingIndex", lang)}</span>
                  <span class="t0-watch-kpi-val mono">${perf.aerobicDecoupling.decouplingPct !== null
                    ? `${perf.aerobicDecoupling.decouplingPct >= 0 ? "+" : ""}${perf.aerobicDecoupling.decouplingPct.toFixed(1)}${t("watch.unitPct", lang)}`
                    : "—"}</span>
                  <span class="t0-watch-kpi-label">${perf.aerobicDecoupling.basis === "power"
                    ? t("watch.decouplingBasisPower", lang)
                    : t("watch.decouplingBasisGap", lang)}</span>
                </div>
              </div>
              <div class="t0-watch-chart-svg-wrap">
                <svg
                  class="t0-watch-chart-svg"
                  viewBox="0 0 ${CHART_W} ${CHART_H}"
                  @pointerdown="${(e: PointerEvent) => bindScrubEvents(e, "down")}"
                  @pointermove="${(e: PointerEvent) => bindScrubEvents(e, "move")}"
                  @pointerup="${(e: PointerEvent) => bindScrubEvents(e, "up")}"
                  @pointercancel="${(e: PointerEvent) => bindScrubEvents(e, "cancel")}"
                >
                  ${this.#renderChartGridAndCursor(
                    CHART_H,
                    charts.aerobic.efTicks,
                    charts.aerobic.ef.domain,
                    PAD_T,
                    PAD_B,
                    (v) => v.toFixed(2),
                    charts.aerobic.hrTicks,
                    charts.aerobic.hr.domain,
                    (v) => `${Math.round(v)}`,
                  )}
                  ${charts.aerobic.ef.areaPath
                    ? svg`<path d="${charts.aerobic.ef.areaPath}" fill="#10b981" opacity="0.12" />`
                    : null}
                  ${charts.aerobic.ef.linePath
                    ? svg`<path d="${charts.aerobic.ef.linePath}" fill="none" stroke="#10b981" stroke-width="1.8" />`
                    : null}
                  ${charts.aerobic.hr.linePath
                    ? svg`<path d="${charts.aerobic.hr.linePath}" fill="none" stroke="#ef4444" stroke-width="1.4" opacity="0.8" />`
                    : null}
                  ${this.#renderSplitOverlays(alignment?.markers ?? [], dur, PAD_T, CHART_H - PAD_B)}
                </svg>
              </div>
            `
            : html`
              <div class="t0-watch-absent-state">
                <span>${t0Icon("activity")}</span>
                <span>${t("watch.decouplingHrAbsent", lang)}</span>
              </div>
            `}
        </article>

        <!-- 3. Cadence & Cumulative Distance -->
        <article class="t0-watch-chart-card">
          <div class="t0-watch-card-head">
            <div>
              <h3>${t("watch.chartCadenceTitle", lang)}</h3>
              <p class="t0-watch-card-sub">${t("watch.chartCadenceSub", lang)}</p>
            </div>
            <div class="t0-watch-chart-legend">
              <span class="t0-watch-chart-legend-item">
                <span class="t0-watch-swatch" style="background: #7c3aed;"></span>
                <span>${t("watch.seriesCadence", lang)} (${t("watch.unitSpm", lang)})</span>
              </span>
              <span class="t0-watch-chart-legend-item">
                <span class="t0-watch-swatch" style="background: #64748b;"></span>
                <span>${t("watch.seriesDistance", lang)} (${t("watch.unitKm", lang)})</span>
              </span>
            </div>
          </div>
          <div class="t0-watch-chart-svg-wrap">
            <svg
              class="t0-watch-chart-svg"
              viewBox="0 0 ${CHART_W} ${CHART_H}"
              @pointerdown="${(e: PointerEvent) => bindScrubEvents(e, "down")}"
              @pointermove="${(e: PointerEvent) => bindScrubEvents(e, "move")}"
              @pointerup="${(e: PointerEvent) => bindScrubEvents(e, "up")}"
              @pointercancel="${(e: PointerEvent) => bindScrubEvents(e, "cancel")}"
            >
              ${this.#renderChartGridAndCursor(
                CHART_H,
                charts.cadenceDistance.leftTicks,
                charts.cadenceDistance.left.domain,
                PAD_T,
                PAD_B,
                (v) => `${Math.round(v)}`,
                charts.cadenceDistance.rightTicks,
                charts.cadenceDistance.right?.domain,
                (v) => `${v.toFixed(1)}${t("watch.unitKm", lang)}`,
              )}
              ${charts.cadenceDistance.left.areaPath
                ? svg`<path d="${charts.cadenceDistance.left.areaPath}" fill="#7c3aed" opacity="0.14" />`
                : null}
              ${charts.cadenceDistance.left.linePath
                ? svg`<path d="${charts.cadenceDistance.left.linePath}" fill="none" stroke="#7c3aed" stroke-width="1.6" />`
                : null}
              ${charts.cadenceDistance.right?.linePath
                ? svg`<path d="${charts.cadenceDistance.right.linePath}" fill="none" stroke="#64748b" stroke-width="1.6" stroke-dasharray="5 3" />`
                : null}
            </svg>
          </div>
        </article>

        <!-- 4. GNSS Reception Quality -->
        ${charts.gnssErrors
          ? html`
            <article class="t0-watch-chart-card">
              <div class="t0-watch-card-head">
                <div>
                  <h3>${t("watch.chartGnssTitle", lang)}</h3>
                  <p class="t0-watch-card-sub">${t("watch.chartGnssSub", lang)}</p>
                </div>
                <div class="t0-watch-chart-legend">
                  <span class="t0-watch-chart-legend-item">
                    <span class="t0-watch-swatch" style="background: #ef4444;"></span>
                    <span>${t("watch.seriesEhpe", lang)} (${t("watch.unitM", lang)})</span>
                  </span>
                  <span class="t0-watch-chart-legend-item">
                    <span class="t0-watch-swatch" style="background: #f97316;"></span>
                    <span>${t("watch.seriesEvpe", lang)} (${t("watch.unitM", lang)})</span>
                  </span>
                  <span class="t0-watch-chart-legend-item">
                    <span class="t0-watch-swatch" style="background: #0ea5e9;"></span>
                    <span>${t("watch.seriesSatellites", lang)}</span>
                  </span>
                  <span class="t0-watch-chart-legend-item">
                    <span class="t0-watch-swatch" style="background: #10b981;"></span>
                    <span>${t("watch.seriesSnr", lang)} (${t("watch.unitDbHz", lang)})</span>
                  </span>
                </div>
              </div>
              <div class="t0-watch-chart-svg-wrap">
                <svg
                  class="t0-watch-chart-svg"
                  viewBox="0 0 ${CHART_W} ${CHART_H}"
                  @pointerdown="${(e: PointerEvent) => bindScrubEvents(e, "down")}"
                  @pointermove="${(e: PointerEvent) => bindScrubEvents(e, "move")}"
                  @pointerup="${(e: PointerEvent) => bindScrubEvents(e, "up")}"
                  @pointercancel="${(e: PointerEvent) => bindScrubEvents(e, "cancel")}"
                >
                  ${this.#renderChartGridAndCursor(
                    CHART_H,
                    charts.gnssErrors.errTicks,
                    charts.gnssErrors.ehpe.domain,
                    PAD_T,
                    PAD_B,
                    (v) => `${Math.round(v)}${t("watch.unitM", lang)}`,
                    charts.gnssErrors.satTicks,
                    charts.gnssErrors.snr.domain,
                    (v) => `${Math.round(v)}`,
                  )}
                  <path d="${charts.gnssErrors.ehpe.linePath}" fill="none" stroke="#ef4444" stroke-width="1.5" />
                  <path d="${charts.gnssErrors.evpe.linePath}" fill="none" stroke="#f97316" stroke-width="1.3" stroke-dasharray="3 2" />
                  <path d="${charts.gnssErrors.satellites.linePath}" fill="none" stroke="#0ea5e9" stroke-width="1.6" />
                  <path d="${charts.gnssErrors.snr.linePath}" fill="none" stroke="#10b981" stroke-width="1.5" />
                </svg>
              </div>
            </article>
          `
          : null}

        <!-- 5. Battery Telemetry -->
        ${charts.battery
          ? html`
            <article class="t0-watch-chart-card">
              <div class="t0-watch-card-head">
                <div>
                  <h3>${t("watch.chartBatteryTitle", lang)}</h3>
                  <p class="t0-watch-card-sub">${t("watch.chartBatterySub", lang)}</p>
                </div>
                <div class="t0-watch-chart-legend">
                  <span class="t0-watch-chart-legend-item">
                    <span class="t0-watch-swatch" style="background: #10b981;"></span>
                    <span>${t("watch.seriesBatteryCharge", lang)} (${t("watch.unitPct", lang)})</span>
                  </span>
                  <span class="t0-watch-chart-legend-item">
                    <span class="t0-watch-swatch" style="background: #3b82f6;"></span>
                    <span>${t("watch.seriesBatteryVoltage", lang)} (${t("watch.unitV", lang)})</span>
                  </span>
                  <span class="t0-watch-chart-legend-item">
                    <span class="t0-watch-swatch" style="background: #a855f7;"></span>
                    <span>${t("watch.seriesBatteryCurrent", lang)} (${t("watch.unitMa", lang)})</span>
                  </span>
                </div>
              </div>
              <div class="t0-watch-chart-svg-wrap">
                <svg
                  class="t0-watch-chart-svg"
                  viewBox="0 0 ${CHART_W} ${CHART_H}"
                  @pointerdown="${(e: PointerEvent) => bindScrubEvents(e, "down")}"
                  @pointermove="${(e: PointerEvent) => bindScrubEvents(e, "move")}"
                  @pointerup="${(e: PointerEvent) => bindScrubEvents(e, "up")}"
                  @pointercancel="${(e: PointerEvent) => bindScrubEvents(e, "cancel")}"
                >
                  ${this.#renderChartGridAndCursor(
                    CHART_H,
                    charts.battery.pctTicks,
                    charts.battery.charge.domain,
                    PAD_T,
                    PAD_B,
                    (v) => `${v.toFixed(0)}${t("watch.unitPct", lang)}`,
                    charts.battery.voltTicks,
                    charts.battery.voltage.domain,
                    (v) => `${v.toFixed(2)}${t("watch.unitV", lang)}`,
                  )}
                  <path d="${charts.battery.charge.areaPath}" fill="#10b981" opacity="0.14" />
                  <path d="${charts.battery.charge.linePath}" fill="none" stroke="#10b981" stroke-width="1.8" />
                  <path d="${charts.battery.voltage.linePath}" fill="none" stroke="#3b82f6" stroke-width="1.5" />
                  <path d="${charts.battery.current.linePath}" fill="none" stroke="#a855f7" stroke-width="1.2" stroke-dasharray="3 2" opacity="0.8" />
                </svg>
              </div>
            </article>
          `
          : null}

        <!-- 6. Optional Sensor Channels (HR, Power, Temp, Pressure) -->
        <article class="t0-watch-chart-card">
          <div class="t0-watch-card-head">
            <div>
              <h3>${t("watch.chartSensorsTitle", lang)}</h3>
              <p class="t0-watch-card-sub">${t("watch.chartSensorsSub", lang)}</p>
            </div>
            ${hasAnyOptionalSensor
              ? html`<div class="t0-watch-chart-legend">
                  ${av.hasHr
                    ? html`<span class="t0-watch-chart-legend-item">
                        <span class="t0-watch-swatch" style="background: #ef4444;"></span>
                        <span>${t("watch.seriesHr", lang)} (${t("watch.unitBpm", lang)})</span>
                      </span>`
                    : null}
                  ${av.hasPower
                    ? html`<span class="t0-watch-chart-legend-item">
                        <span class="t0-watch-swatch" style="background: #f59e0b;"></span>
                        <span>${t("watch.seriesPower", lang)} (${t("watch.unitW", lang)})</span>
                      </span>`
                    : null}
                  ${av.hasTemperature
                    ? html`<span class="t0-watch-chart-legend-item">
                        <span class="t0-watch-swatch" style="background: #06b6d4;"></span>
                        <span>${t("watch.seriesTemp", lang)} (${t("watch.unitC", lang)})</span>
                      </span>`
                    : null}
                  ${av.hasAbsPressure
                    ? html`<span class="t0-watch-chart-legend-item">
                        <span class="t0-watch-swatch" style="background: #6366f1;"></span>
                        <span>${t("watch.seriesAbsPressure", lang)} (${t("watch.unitHpa", lang)})</span>
                      </span>`
                    : null}
                  ${av.hasSeaLevelPressure
                    ? html`<span class="t0-watch-chart-legend-item">
                        <span class="t0-watch-swatch" style="background: #8b5cf6;"></span>
                        <span>${t("watch.seriesSeaPressure", lang)} (${t("watch.unitHpa", lang)})</span>
                      </span>`
                    : null}
                </div>`
              : null}
          </div>
          <div class="t0-watch-matrix-grid">
            ${(
              [
                { label: t("watch.seriesHr", lang), active: av.hasHr, unit: t("watch.unitBpm", lang) },
                { label: t("watch.seriesPower", lang), active: av.hasPower, unit: t("watch.unitW", lang) },
                { label: t("watch.seriesTemp", lang), active: av.hasTemperature, unit: t("watch.unitC", lang) },
                { label: t("watch.seriesAbsPressure", lang), active: av.hasAbsPressure, unit: t("watch.unitHpa", lang) },
                { label: t("watch.seriesSeaPressure", lang), active: av.hasSeaLevelPressure, unit: t("watch.unitHpa", lang) },
              ] as const
            ).map(
              (s) => html`
                <div class="t0-watch-matrix-cell" data-state="${s.active ? "on" : "off"}">
                  <span class="t0-watch-matrix-key">${s.label} (${s.unit})</span>
                  <span class="t0-watch-matrix-val">${s.active ? t("watch.sensorPresent", lang) : t("watch.sensorUnavailable", lang)}</span>
                </div>
              `,
            )}
          </div>
          ${hasAnyOptionalSensor
            ? html`
              <div class="t0-watch-chart-svg-wrap">
                <svg
                  class="t0-watch-chart-svg"
                  viewBox="0 0 ${CHART_W} ${CHART_H}"
                  @pointerdown="${(e: PointerEvent) => bindScrubEvents(e, "down")}"
                  @pointermove="${(e: PointerEvent) => bindScrubEvents(e, "move")}"
                  @pointerup="${(e: PointerEvent) => bindScrubEvents(e, "up")}"
                  @pointercancel="${(e: PointerEvent) => bindScrubEvents(e, "cancel")}"
                >
                  ${this.#renderChartGridAndCursor(
                    CHART_H,
                    hasPrimarySensor
                      ? charts.sensors.primaryTicks
                      : charts.sensors.pressTicks,
                    hasPrimarySensor
                      ? charts.sensors.primaryDomain
                      : charts.sensors.pressDomain,
                    PAD_T,
                    PAD_B,
                    (v) => `${Math.round(v)}`,
                    hasPressureSensor ? charts.sensors.pressTicks : undefined,
                    hasPressureSensor ? charts.sensors.pressDomain : undefined,
                    hasPressureSensor
                      ? (v) => `${Math.round(v)} ${t("watch.unitHpa", lang)}`
                      : undefined,
                    !hasPrimarySensor,
                  )}
                  ${charts.sensors.hr?.linePath
                    ? svg`<path d="${charts.sensors.hr.linePath}" fill="none" stroke="#ef4444" stroke-width="1.8" />`
                    : null}
                  ${charts.sensors.power?.linePath
                    ? svg`<path d="${charts.sensors.power.linePath}" fill="none" stroke="#f59e0b" stroke-width="1.6" />`
                    : null}
                  ${charts.sensors.temp?.linePath
                    ? svg`<path d="${charts.sensors.temp.linePath}" fill="none" stroke="#06b6d4" stroke-width="1.5" />`
                    : null}
                  ${charts.sensors.absPressure?.linePath
                    ? svg`<path d="${charts.sensors.absPressure.linePath}" fill="none" stroke="#6366f1" stroke-width="1.4" />`
                    : null}
                  ${charts.sensors.seaPressure?.linePath
                    ? svg`<path d="${charts.sensors.seaPressure.linePath}" fill="none" stroke="#8b5cf6" stroke-width="1.4" stroke-dasharray="4 3" />`
                    : null}
                </svg>
              </div>
            `
            : null}
        </article>

        <!-- 7. Recorded Events -->
        <article class="t0-watch-chart-card">
          <div class="t0-watch-card-head">
            <div>
              <h3>${t("watch.chartEventsTitle", lang)}</h3>
              <p class="t0-watch-card-sub">${t("watch.chartEventsSub", lang)}</p>
            </div>
            <span class="t0-watch-pill mono">${parsed.samples.events.length}</span>
          </div>
          ${parsed.samples.events.length === 0
            ? html`<p class="t0-watch-card-sub">${t("watch.noEvents", lang)}</p>`
            : html`
              <div class="t0-watch-events-list">
                ${parsed.samples.events.map((ev) => {
                  const active = Math.abs(ev.tSec - this.#currentSec) < 2;
                  return html`
                    <button
                      type="button"
                      class="t0-watch-event-btn"
                      data-active="${active}"
                      @click="${() => this.#seekTo(ev.tSec)}"
                    >
                      <span class="mono">${formatClockSec(ev.tSec)}</span>
                      <span>${eventLabel(ev, lang)}</span>
                    </button>
                  `;
                })}
              </div>
            `}
        </article>
      </section>
    `;
  }

  #renderPerformanceAnalysisGrid(lang: string) {
    const parsed = this.#parsed!;
    const charts = this.#charts!;
    const perf = charts.performance;
    const isPace = perf.unitMode === "pace";
    const hasHr = parsed.channelAvailability.hasHr;

    const availableMetrics: { id: PerformanceCurveMetric; label: string }[] = [
      {
        id: "speed",
        label: isPace
          ? t("watch.perfCurvePaceTab", lang)
          : t("watch.perfCurveSpeedTab", lang),
      },
      ...(perf.curves.power
        ? [{ id: "power" as const, label: t("watch.perfCurvePowerTab", lang) }]
        : []),
      ...(perf.curves.hr
        ? [{ id: "hr" as const, label: t("watch.perfCurveHrTab", lang) }]
        : []),
    ];

    const activeMetric: PerformanceCurveMetric = perf.curves[this.#perfCurveMetric]
      ? this.#perfCurveMetric
      : "speed";
    const curve: PerformanceCurveSeries | null = perf.curves[activeMetric];

    const formatCurvePointValue = (
      metric: PerformanceCurveMetric,
      pt: PerformanceCurvePoint,
      withUnit = true,
    ): string => {
      switch (metric) {
        case "speed":
          return formatEffortValue(
            perf.unitMode,
            pt.value,
            pt.paceMinPerKm,
            lang,
            withUnit,
          );
        case "power":
          return withUnit
            ? `${Math.round(pt.value)} ${t("watch.unitW", lang)}`
            : `${Math.round(pt.value)}`;
        case "hr":
          return withUnit
            ? `${Math.round(pt.value)} ${t("watch.unitBpm", lang)}`
            : `${Math.round(pt.value)}`;
      }
    };

    const renderCurveSvg = (series: PerformanceCurveSeries) => {
      const w = CHART_W;
      const h = 192;
      const padL = 56;
      const padR = 24;
      const padT = 16;
      const padB = 26;
      const plotW = w - padL - padR;
      const plotH = h - padT - padB;

      const pts = series.points;
      const minW = Math.max(1, pts[0].windowSec);
      const maxW = Math.max(minW + 1, pts[pts.length - 1].windowSec);
      const logMin = Math.log(minW);
      const logMax = Math.log(maxW);
      const logSpan = Math.max(1e-6, logMax - logMin);

      const xForW = (sec: number) => {
        const x = padL + ((Math.log(Math.max(1, sec)) - logMin) / logSpan) * plotW;
        return Number.isFinite(x) ? x : padL;
      };

      const usePaceAxis = series.metric === "speed" && isPace;
      const rawYVals = pts.map((p) =>
        usePaceAxis ? negatedPaceValue(p.paceMinPerKm) : p.value,
      );
      const yDomain = usePaceAxis
        ? computeNegatedPaceDomain(rawYVals)
        : computeNumericDomain(rawYVals, {
            padRatio: 0.12,
            minSpan: series.metric === "power" ? 20 : 5,
            fallbackMin: 0,
            fallbackMax: 100,
          });
      const ySpan = Math.max(1e-6, yDomain.max - yDomain.min);
      const yForVal = (rawVal: number | null) => {
        const safe =
          rawVal !== null && Number.isFinite(rawVal)
            ? clampNum(rawVal, yDomain.min, yDomain.max)
            : yDomain.min;
        const y = padT + plotH - ((safe - yDomain.min) / ySpan) * plotH;
        return Number.isFinite(y) ? y : padT + plotH;
      };

      const plotted = pts.map((pt, idx) => ({
        pt,
        x: xForW(pt.windowSec),
        y: yForVal(rawYVals[idx]),
      }));

      const linePath = plotted
        .map((p, idx) => `${idx === 0 ? "M" : "L"} ${p.x.toFixed(2)} ${p.y.toFixed(2)}`)
        .join(" ");
      const baseY = (padT + plotH).toFixed(2);
      const areaPath =
        plotted.length >= 2
          ? `M ${plotted[0].x.toFixed(2)} ${baseY} ` +
            plotted.map((p) => `L ${p.x.toFixed(2)} ${p.y.toFixed(2)}`).join(" ") +
            ` L ${plotted[plotted.length - 1].x.toFixed(2)} ${baseY} Z`
          : "";

      const yTicks = computeTicks(yDomain.min, yDomain.max, 4);
      const formatYTick = (tick: number): string => {
        if (usePaceAxis) return formatPaceMinPerKm(-tick);
        switch (series.metric) {
          case "speed":
            return tick.toFixed(1);
          case "power":
          case "hr":
            return String(Math.round(tick));
        }
      };

      const xLabels: { x: number; label: string }[] = [];
      let lastLabelX = -Infinity;
      for (const p of plotted) {
        if (p.x - lastLabelX >= 46 || p === plotted[plotted.length - 1]) {
          if (p === plotted[plotted.length - 1] && p.x - lastLabelX < 34 && xLabels.length > 0) {
            xLabels.pop();
          }
          xLabels.push({ x: p.x, label: formatCurveDuration(p.pt.windowSec) });
          lastLabelX = p.x;
        }
      }

      const strokeColor = (() => {
        switch (series.metric) {
          case "speed":
            return "#059669";
          case "power":
            return "#f59e0b";
          case "hr":
            return "#ef4444";
        }
      })();

      return svg`
        <svg
          class="t0-watch-curve-svg"
          viewBox="0 0 ${w} ${h}"
          role="img"
          aria-label="${t("watch.perfCurveTitle", lang)}"
        >
          ${yTicks.map((tick) => {
            const y = yForVal(tick);
            return svg`
              <line
                x1="${padL}"
                y1="${y.toFixed(2)}"
                x2="${w - padR}"
                y2="${y.toFixed(2)}"
                stroke="var(--border)"
                stroke-dasharray="3 3"
              />
              <text
                x="${padL - 8}"
                y="${(y + 3).toFixed(2)}"
                text-anchor="end"
                font-size="10"
                fill="var(--muted-foreground)"
                class="mono"
              >${formatYTick(tick)}</text>
            `;
          })}

          ${xLabels.map(
            (xl) => svg`
              <line
                x1="${xl.x.toFixed(2)}"
                y1="${padT}"
                x2="${xl.x.toFixed(2)}"
                y2="${padT + plotH}"
                stroke="var(--border)"
                opacity="0.45"
              />
              <text
                x="${xl.x.toFixed(2)}"
                y="${h - 6}"
                text-anchor="middle"
                font-size="10"
                fill="var(--muted-foreground)"
                class="mono"
              >${xl.label}</text>
            `,
          )}

          ${areaPath
            ? svg`<path d="${areaPath}" fill="${strokeColor}" opacity="0.14" />`
            : null}
          ${linePath
            ? svg`<path d="${linePath}" fill="none" stroke="${strokeColor}" stroke-width="2" />`
            : null}

          ${plotted.map(({ pt, x, y }) => {
            const isSelected =
              this.#selectedPerfWindow?.windowSec === pt.windowSec;
            return svg`
              <circle
                class="t0-watch-curve-node"
                cx="${x.toFixed(2)}"
                cy="${y.toFixed(2)}"
                r="${isSelected ? "6" : "4.3"}"
                fill="${isSelected ? "#f59e0b" : strokeColor}"
                stroke="var(--card)"
                stroke-width="${isSelected ? "2" : "1.5"}"
                data-active="${isSelected}"
                aria-pressed="${isSelected}"
                @click="${() => {
                  if (this.#selectedPerfWindow?.windowSec === pt.windowSec) {
                    this.#selectedPerfWindow = null;
                    return;
                  }
                  this.#selectedPerfWindow = {
                    startSec: pt.startSec,
                    endSec: pt.endSec,
                    windowSec: pt.windowSec,
                  };
                  this.#seekTo(pt.startSec);
                }}"
              >
                <title>${formatCurveDuration(pt.windowSec)}: ${formatCurvePointValue(series.metric, pt)} (${formatClockSec(pt.startSec)} - ${formatClockSec(pt.endSec)})</title>
              </circle>
            `;
          })}
        </svg>
      `;
    };

    const maxLapBarSpeed = Math.max(
      1,
      ...perf.lapEfficiency.map((b) =>
        Math.max(b.avgSpeedKmh ?? 0, b.avgGapSpeedKmh ?? 0),
      ),
    );

    const split = perf.halfSplit;
    const splitChangePct = split?.speedChangePct ?? null;
    const splitTone =
      splitChangePct === null
        ? "even"
        : splitChangePct > 0.5
          ? "negative"
          : splitChangePct < -0.5
            ? "positive"
            : "even";
    const splitLabel =
      splitTone === "negative"
        ? t("watch.pacingNegativeSplit", lang)
        : splitTone === "positive"
          ? t("watch.pacingPositiveSplit", lang)
          : t("watch.pacingEvenSplit", lang);

    return html`
      <section class="t0-watch-perf-grid" aria-label="${t("watch.perfCurveTitle", lang)}">
        <!-- Card 1: Single-Activity Performance Curve -->
        <article class="t0-watch-card t0-watch-perf-card-wide">
          <div class="t0-watch-card-head">
            <div>
              <h3>${t("watch.perfCurveTitle", lang)}</h3>
              <p class="t0-watch-card-sub">${t("watch.perfCurveSub", lang)}</p>
            </div>
            <div class="t0-watch-seg-tabs" role="tablist">
              ${availableMetrics.map((m) => html`
                <button
                  type="button"
                  role="tab"
                  class="t0-watch-seg-tab"
                  aria-selected="${activeMetric === m.id}"
                  @click="${() => {
                    this.#perfCurveMetric = m.id;
                  }}"
                >
                  ${m.label}
                </button>
              `)}
            </div>
          </div>

          ${!curve || curve.points.length < 2
            ? html`<div class="t0-watch-absent-state">
                <span>${t0Icon("activity")}</span>
                <span>${t("watch.perfCurveNoData", lang)}</span>
              </div>`
            : html`
              <div class="t0-watch-curve-meta">
                <div class="t0-watch-kpi-box">
                  <span class="t0-watch-kpi-label">${t("watch.perfCurvePeakShort", lang)}</span>
                  <span class="t0-watch-kpi-val mono">${curve.peakShort
                    ? formatCurvePointValue(curve.metric, curve.peakShort)
                    : "—"}</span>
                  <span class="t0-watch-kpi-label mono">${curve.peakShort
                    ? formatCurveDuration(curve.peakShort.windowSec)
                    : "—"}</span>
                </div>
                <div class="t0-watch-kpi-box">
                  <span class="t0-watch-kpi-label">${t("watch.perfCurvePeakLong", lang)}</span>
                  <span class="t0-watch-kpi-val mono">${curve.peakEndurance
                    ? formatCurvePointValue(curve.metric, curve.peakEndurance)
                    : "—"}</span>
                  <span class="t0-watch-kpi-label mono">${curve.peakEndurance
                    ? formatCurveDuration(curve.peakEndurance.windowSec)
                    : "—"}</span>
                </div>
                ${perf.hasCycleLength && perf.avgCycleLengthM !== null
                  ? html`<div class="t0-watch-kpi-box">
                      <span class="t0-watch-kpi-label">${t("watch.dynamicsAvgCycle", lang)}</span>
                      <span class="t0-watch-kpi-val mono">${perf.avgCycleLengthM.toFixed(2)} ${t("watch.unitM", lang)}</span>
                    </div>`
                  : null}
                ${perf.peakVamMph !== null
                  ? html`<div class="t0-watch-kpi-box">
                      <span class="t0-watch-kpi-label">${t("watch.dynamicsPeakVam", lang)}</span>
                      <span class="t0-watch-kpi-val mono">${Math.round(perf.peakVamMph)} ${t("watch.unitMPerHour", lang)}</span>
                    </div>`
                  : null}
              </div>

              ${this.#selectedPerfWindow
                ? html`<div class="t0-watch-curve-selected">
                    <span class="mono">
                      ${t("watch.perfCurveSelectedSpan", lang)} (${formatCurveDuration(this.#selectedPerfWindow.windowSec)}):
                      ${formatClockSec(this.#selectedPerfWindow.startSec)} - ${formatClockSec(this.#selectedPerfWindow.endSec)}
                    </span>
                    <button
                      type="button"
                      class="t0-watch-rate-btn"
                      @click="${() => {
                        this.#selectedPerfWindow = null;
                      }}"
                    >${t("watch.perfCurveClear", lang)}</button>
                  </div>`
                : null}

              <div class="t0-watch-curve-svg-wrap">
                ${renderCurveSvg(curve)}
              </div>
            `}
        </article>

        <!-- Card 2: Terrain Gradient Distribution -->
        <article class="t0-watch-card">
          <div class="t0-watch-card-head">
            <div>
              <h3>${t("watch.gradeDistTitle", lang)}</h3>
              <p class="t0-watch-card-sub">${t("watch.gradeDistSub", lang)}</p>
            </div>
          </div>

          ${!perf.hasGapStream
            ? html`<div class="t0-watch-absent-state">
                <span>${t0Icon("activity")}</span>
                <span>${t("watch.gradeNoData", lang)}</span>
              </div>`
            : html`
              <div class="t0-watch-grade-kpis">
                <div class="t0-watch-kpi-box">
                  <span class="t0-watch-kpi-label">${t("watch.gradeMaxClimb", lang)}</span>
                  <span class="t0-watch-kpi-val mono">${perf.maxGradePct !== null ? `+${perf.maxGradePct.toFixed(1)}${t("watch.unitPct", lang)}` : "—"}</span>
                </div>
                <div class="t0-watch-kpi-box">
                  <span class="t0-watch-kpi-label">${t("watch.gradeMaxDescent", lang)}</span>
                  <span class="t0-watch-kpi-val mono">${perf.minGradePct !== null ? `${perf.minGradePct.toFixed(1)}${t("watch.unitPct", lang)}` : "—"}</span>
                </div>
                <div class="t0-watch-kpi-box">
                  <span class="t0-watch-kpi-label">${t("watch.gradeAvgVamClimb", lang)}</span>
                  <span class="t0-watch-kpi-val mono">${perf.avgVamClimbingMph !== null ? `${Math.round(perf.avgVamClimbingMph)} ${t("watch.unitMPerHour", lang)}` : "—"}</span>
                </div>
              </div>

              <div class="t0-watch-grade-table-wrap">
                <div class="t0-watch-grade-rows" role="table" aria-label="${t("watch.gradeDistTitle", lang)}">
                  <div class="t0-watch-grade-head" data-has-hr="${hasHr}" role="row">
                    <span role="columnheader">${t("watch.gradeColBand", lang)}</span>
                    <span role="columnheader">${t("watch.gradeColTime", lang)}</span>
                    <span role="columnheader">${t("watch.gradeColDist", lang)}</span>
                    <span role="columnheader">${t("watch.gradeColActual", lang)}</span>
                    <span role="columnheader">${t("watch.gradeColGap", lang)}</span>
                    <span role="columnheader">${t("watch.gradeColCadence", lang)}</span>
                    ${hasHr ? html`<span role="columnheader">${t("watch.gradeColHr", lang)}</span>` : null}
                  </div>
                  ${perf.gradeDistribution.map((bin) => html`
                    <div class="t0-watch-grade-row" data-has-hr="${hasHr}" role="row">
                      <span class="t0-watch-grade-band-cell" role="cell">
                        <span>${gradeBandLabel(bin.key, lang)}</span>
                      </span>
                      <span role="cell">
                        <div class="t0-watch-grade-bar-track" title="${formatClockSec(bin.durationSec)} (${bin.pctTime.toFixed(0)}${t("watch.unitPct", lang)})">
                          <div
                            class="t0-watch-grade-bar-fill"
                            data-band="${bin.key}"
                            style="width: ${Math.max(bin.durationSec > 0 ? 2 : 0, Math.min(100, bin.pctTime)).toFixed(1)}%;"
                          ></div>
                        </div>
                      </span>
                      <span class="mono" role="cell">${(bin.distanceM / 1000).toFixed(2)} ${t("watch.unitKm", lang)}</span>
                      <span class="mono" role="cell">${formatEffortValue(perf.unitMode, bin.avgSpeedKmh, bin.avgPaceMinPerKm, lang, false)}</span>
                      <span class="mono" role="cell">${formatEffortValue(perf.unitMode, bin.avgGapSpeedKmh, bin.avgGapPaceMinPerKm, lang, false)}</span>
                      <span class="mono" role="cell">${bin.avgCadenceSpm !== null ? `${Math.round(bin.avgCadenceSpm)}` : "—"}</span>
                      ${hasHr
                        ? html`<span class="mono" role="cell">${bin.avgHrBpm !== null ? `${Math.round(bin.avgHrBpm)}` : "—"}</span>`
                        : null}
                    </div>
                  `)}
                </div>
              </div>
            `}
        </article>

        <!-- Card 3: Pacing Split & Lap Efficiency -->
        <article class="t0-watch-card">
          <div class="t0-watch-card-head">
            <div>
              <h3>${t("watch.pacingTitle", lang)}</h3>
              <p class="t0-watch-card-sub">${t("watch.pacingSub", lang)}</p>
            </div>
            ${perf.lapEfficiency.length > 0
              ? html`<div class="t0-watch-chart-legend">
                  <span class="t0-watch-chart-legend-item">
                    <span class="t0-watch-swatch" style="background: #059669;"></span>
                    <span>${t("watch.pacingLapActual", lang)}</span>
                  </span>
                  <span class="t0-watch-chart-legend-item">
                    <span class="t0-watch-swatch" style="background: #f59e0b;"></span>
                    <span>${t("watch.pacingLapGap", lang)}</span>
                  </span>
                </div>`
              : null}
          </div>

          ${!split && perf.lapEfficiency.length === 0
            ? html`<div class="t0-watch-absent-state">
                <span>${t0Icon("activity")}</span>
                <span>${t("watch.pacingNoData", lang)}</span>
              </div>`
            : html`
              ${split
                ? html`
                  <div class="t0-watch-split-compare">
                    <div class="t0-watch-split-half">
                      <span class="t0-watch-kpi-label">${t("watch.pacingFirstHalf", lang)}</span>
                      <span class="t0-watch-kpi-val mono">${formatEffortValue(
                        perf.unitMode,
                        split.firstHalfSpeedKmh,
                        split.firstHalfPaceMinPerKm,
                        lang,
                      )}</span>
                      <span class="t0-watch-kpi-label mono">
                        ${t("watch.gapLabel", lang)}: ${formatEffortValue(
                          perf.unitMode,
                          split.firstHalfGapSpeedKmh,
                          split.firstHalfGapPaceMinPerKm,
                          lang,
                        )}
                      </span>
                    </div>

                    <div class="t0-watch-split-half">
                      <span class="t0-watch-kpi-label">${t("watch.pacingSecondHalf", lang)}</span>
                      <span class="t0-watch-kpi-val mono">${formatEffortValue(
                        perf.unitMode,
                        split.secondHalfSpeedKmh,
                        split.secondHalfPaceMinPerKm,
                        lang,
                      )}</span>
                      <span class="t0-watch-kpi-label mono">
                        ${t("watch.gapLabel", lang)}: ${formatEffortValue(
                          perf.unitMode,
                          split.secondHalfGapSpeedKmh,
                          split.secondHalfGapPaceMinPerKm,
                          lang,
                        )}
                      </span>
                    </div>

                    <div class="t0-watch-split-half">
                      <span class="t0-watch-kpi-label">${t("watch.pacingSplitChange", lang)}</span>
                      <span class="t0-watch-split-delta-badge" data-tone="${splitTone}">
                        ${splitLabel}
                      </span>
                      <span class="t0-watch-kpi-label mono">
                        ${splitChangePct !== null
                          ? `${splitChangePct >= 0 ? "+" : ""}${splitChangePct.toFixed(1)}${t("watch.unitPct", lang)}`
                          : "—"}
                        ${split.gapChangePct !== null
                          ? ` (${t("watch.gapLabel", lang)} ${split.gapChangePct >= 0 ? "+" : ""}${split.gapChangePct.toFixed(1)}${t("watch.unitPct", lang)})`
                          : ""}
                      </span>
                    </div>
                  </div>
                `
                : null}

              ${perf.lapEfficiency.length > 0
                ? html`
                  <div class="t0-watch-lap-eff-bars" role="group" aria-label="${t("watch.pacingLapComparisonTitle", lang)}">
                    ${perf.lapEfficiency.map((bar) => {
                      const actH = bar.avgSpeedKmh !== null
                        ? Math.max(4, (bar.avgSpeedKmh / maxLapBarSpeed) * 100)
                        : 0;
                      const gapH = bar.avgGapSpeedKmh !== null
                        ? Math.max(4, (bar.avgGapSpeedKmh / maxLapBarSpeed) * 100)
                        : 0;
                      const isActive = this.#selectedWindowIdx === bar.windowIndex;
                      return html`
                        <button
                          type="button"
                          class="t0-watch-lap-eff-col"
                          aria-pressed="${isActive}"
                          data-active="${isActive}"
                          @click="${() => {
                            if (this.#selectedWindowIdx === bar.windowIndex) {
                              this.#selectedWindowIdx = null;
                              return;
                            }
                            this.#selectedWindowIdx = bar.windowIndex;
                            this.#seekTo(bar.startSec);
                          }}"
                        >
                          <div class="t0-watch-lap-eff-pair">
                            <div
                              class="t0-watch-lap-eff-bar"
                              data-kind="actual"
                              style="height: ${actH.toFixed(1)}%;"
                            ></div>
                            <div
                              class="t0-watch-lap-eff-bar"
                              data-kind="gap"
                              style="height: ${gapH.toFixed(1)}%;"
                            ></div>
                          </div>
                          <div class="t0-watch-lap-eff-meta mono">
                            <span>${formatEffortValue(perf.unitMode, bar.avgSpeedKmh, bar.avgPaceMinPerKm, lang, false)}</span>
                            <span style="color: #d97706;">${formatEffortValue(perf.unitMode, bar.avgGapSpeedKmh, bar.avgGapPaceMinPerKm, lang, false)}</span>
                            <span class="t0-watch-kpi-label">#${bar.labelIndex}</span>
                          </div>
                        </button>
                      `;
                    })}
                  </div>
                `
                : null}
            `}
        </article>
      </section>
    `;
  }

  #renderWindowsCard(lang: string) {
    const parsed = this.#parsed!;
    const isPace = prefersPaceUnit(parsed.header.activityTypeKey);
    const filtered = filterWindowsByTab(parsed.windows, this.#windowTab);
    const maxSpeed = Math.max(
      1,
      ...filtered.map((w) => w.speed.maxKmh ?? w.speed.avgKmh ?? 0),
    );
    const selectedWin =
      this.#selectedWindowIdx !== null
        ? parsed.windows.find((w) => w.index === this.#selectedWindowIdx) ?? null
        : null;

    const tabs: { id: WindowTab; label: string }[] = [
      { id: "Autolap", label: t("watch.tabAutolap", lang) },
      { id: "Lap", label: t("watch.tabLap", lang) },
      { id: "Summary", label: t("watch.tabSummary", lang) },
    ];

    return html`
      <article class="t0-watch-card">
        <div class="t0-watch-card-head">
          <div>
            <h3>${t("watch.windowsTitle", lang)}</h3>
            <p class="t0-watch-card-sub">${t("watch.windowsSub", lang)}</p>
          </div>

          <div class="t0-watch-seg-tabs" role="tablist">
            ${tabs.map((tab) => html`
              <button
                type="button"
                role="tab"
                class="t0-watch-seg-tab"
                aria-selected="${this.#windowTab === tab.id}"
                @click="${() => {
                  this.#windowTab = tab.id;
                }}"
              >
                ${tab.label}
              </button>
            `)}
          </div>
        </div>

        ${filtered.length === 0
          ? html`<p class="t0-watch-card-sub">${t("watch.noWindows", lang)}</p>`
          : html`
            <div class="t0-watch-windows-bars">
              ${filtered.map((w, idx) => {
                const avg = w.speed.avgKmh ?? 0;
                const min = w.speed.minKmh ?? avg;
                const max = w.speed.maxKmh ?? avg;
                const barH = Math.max(4, (avg / maxSpeed) * 100);
                const wBottom = (min / maxSpeed) * 100;
                const wTop = (max / maxSpeed) * 100;
                return html`
                  <button
                    type="button"
                    class="t0-watch-win-col"
                    aria-pressed="${this.#selectedWindowIdx === w.index}"
                    @click="${() => this.#selectWindow(w)}"
                  >
                    <div class="t0-watch-win-bar-area">
                      <div
                        class="t0-watch-win-bar"
                        style="height: ${barH.toFixed(1)}%;"
                      ></div>
                      <div
                        class="t0-watch-win-whisker"
                        style="bottom: ${wBottom.toFixed(1)}%; height: ${Math.max(2, wTop - wBottom).toFixed(1)}%;"
                      ></div>
                    </div>
                    <span class="mono" style="font-size: 0.72rem; font-weight: 650;">
                      ${isPace
                        ? formatPaceMinPerKm(
                            w.speed.avgPaceMinPerKm ??
                              (w.speed.avgKmh !== null && w.speed.avgKmh > 0.18
                                ? msToMinPerKm(w.speed.avgKmh / 3.6)
                                : null),
                          )
                        : w.speed.avgKmh !== null
                          ? `${w.speed.avgKmh.toFixed(1)}`
                          : "—"}
                    </span>
                    <span class="t0-watch-kpi-label mono">
                      ${windowTypeLabel(w.type, lang)} ${idx + 1}
                    </span>
                  </button>
                `;
              })}
            </div>
          `}

        ${selectedWin
          ? (() => {
              const hasTriple = (tr: {
                avg: number | null;
                min: number | null;
                max: number | null;
              }) => tr.avg !== null || tr.min !== null || tr.max !== null;
              const fmtTriple = (
                tr: { avg: number | null; min: number | null; max: number | null },
                digits = 1,
                unit = "",
              ) => {
                const suffix = unit ? ` ${unit}` : "";
                const avgTxt =
                  tr.avg !== null ? `${tr.avg.toFixed(digits)}${suffix}` : "—";
                const rangeTxt =
                  tr.min !== null || tr.max !== null
                    ? `${tr.min !== null ? tr.min.toFixed(digits) : "—"} / ${tr.max !== null ? tr.max.toFixed(digits) : "—"}`
                    : "—";
                return { avgTxt, rangeTxt };
              };
              const vsTxt = fmtTriple(
                selectedWin.verticalSpeed,
                2,
                t("watch.unitMps", lang),
              );
              const winSport =
                selectedWin.activityId !== null
                  ? `${t(`watch.activityTypes.${activityTypeKey(selectedWin.activityId)}` as MessageKey, lang)} (${selectedWin.activityId})`
                  : null;
              return html`
                <div class="t0-watch-win-detail">
                  <div class="t0-watch-kpi-box">
                    <span class="t0-watch-kpi-label">${t("watch.winSelected", lang)}</span>
                    <span class="t0-watch-kpi-val">${windowTypeLabel(selectedWin.type, lang)}</span>
                    <button
                      type="button"
                      class="t0-watch-rate-btn"
                      @click="${() => {
                        this.#selectedWindowIdx = null;
                      }}"
                    >${t("watch.winClearSelection", lang)}</button>
                  </div>
                  ${winSport
                    ? html`<div class="t0-watch-kpi-box">
                        <span class="t0-watch-kpi-label">${t("watch.winActivityId", lang)}</span>
                        <span class="t0-watch-kpi-val">${winSport}</span>
                      </div>`
                    : null}
                  <div class="t0-watch-kpi-box">
                    <span class="t0-watch-kpi-label">${t("watch.winDuration", lang)}</span>
                    <span class="t0-watch-kpi-val mono">${formatClockSec(selectedWin.durationSec)}</span>
                    ${selectedWin.ascentTimeSec !== null || selectedWin.descentTimeSec !== null
                      ? html`<span class="t0-watch-kpi-label mono">
                          ${t("watch.winAscentTime", lang)} ${selectedWin.ascentTimeSec !== null ? formatClockSec(selectedWin.ascentTimeSec) : "—"} / ${t("watch.winDescentTime", lang)} ${selectedWin.descentTimeSec !== null ? formatClockSec(selectedWin.descentTimeSec) : "—"}
                        </span>`
                      : null}
                  </div>
                  <div class="t0-watch-kpi-box">
                    <span class="t0-watch-kpi-label">${t("watch.winDistance", lang)}</span>
                    <span class="t0-watch-kpi-val mono">${selectedWin.distanceM !== null ? `${Math.round(selectedWin.distanceM)} ${t("watch.unitM", lang)}` : "—"}</span>
                    ${selectedWin.distanceMaxM !== null
                      ? html`<span class="t0-watch-kpi-label mono">${t("watch.winDistanceMax", lang)} ${Math.round(selectedWin.distanceMaxM)} ${t("watch.unitM", lang)}</span>`
                      : null}
                  </div>
                  <div class="t0-watch-kpi-box">
                    <span class="t0-watch-kpi-label">${isPace ? t("watch.pace", lang) : t("watch.winSpeedAvg", lang)}</span>
                    <span class="t0-watch-kpi-val mono">${isPace
                      ? `${formatPaceMinPerKm(
                          selectedWin.speed.avgPaceMinPerKm ??
                            (selectedWin.speed.avgKmh !== null && selectedWin.speed.avgKmh > 0.18
                              ? msToMinPerKm(selectedWin.speed.avgKmh / 3.6)
                              : null),
                        )} ${t("watch.unitPace", lang)}`
                      : selectedWin.speed.avgKmh !== null
                        ? `${selectedWin.speed.avgKmh.toFixed(1)} ${t("watch.unitKmh", lang)}`
                        : "—"}</span>
                    <span class="t0-watch-kpi-label mono">${isPace
                      ? selectedWin.speed.maxKmh !== null && selectedWin.speed.minKmh !== null
                        ? `${formatPaceMinPerKm(msToMinPerKm(selectedWin.speed.maxKmh / 3.6))} / ${formatPaceMinPerKm(msToMinPerKm(selectedWin.speed.minKmh / 3.6))} ${t("watch.unitPace", lang)}`
                        : "—"
                      : selectedWin.speed.minKmh !== null && selectedWin.speed.maxKmh !== null
                        ? `${selectedWin.speed.minKmh.toFixed(1)} / ${selectedWin.speed.maxKmh.toFixed(1)} ${t("watch.unitKmh", lang)}`
                        : "—"}</span>
                  </div>
                  <div class="t0-watch-kpi-box">
                    <span class="t0-watch-kpi-label">${t("watch.winAltRange", lang)}</span>
                    <span class="t0-watch-kpi-val mono">${selectedWin.altitude.avg !== null ? `${Math.round(selectedWin.altitude.avg)} ${t("watch.unitM", lang)}` : "—"}</span>
                    <span class="t0-watch-kpi-label mono">${selectedWin.altitude.min !== null && selectedWin.altitude.max !== null
                      ? `${Math.round(selectedWin.altitude.min)} - ${Math.round(selectedWin.altitude.max)} ${t("watch.unitM", lang)}`
                      : "—"}</span>
                  </div>
                  <div class="t0-watch-kpi-box">
                    <span class="t0-watch-kpi-label">${t("watch.winAscent", lang)} / ${t("watch.winDescent", lang)}</span>
                    <span class="t0-watch-kpi-val mono">+${selectedWin.ascentM !== null ? selectedWin.ascentM.toFixed(1) : "0"} / -${selectedWin.descentM !== null ? selectedWin.descentM.toFixed(1) : "0"} ${t("watch.unitM", lang)}</span>
                    ${selectedWin.descentMaxM !== null
                      ? html`<span class="t0-watch-kpi-label mono">${t("watch.winDescentMax", lang)} ${selectedWin.descentMaxM.toFixed(1)} ${t("watch.unitM", lang)}</span>`
                      : null}
                  </div>
                  ${hasTriple(selectedWin.verticalSpeed)
                    ? html`<div class="t0-watch-kpi-box">
                        <span class="t0-watch-kpi-label">${t("watch.winVerticalSpeed", lang)}</span>
                        <span class="t0-watch-kpi-val mono">${vsTxt.avgTxt}</span>
                        <span class="t0-watch-kpi-label mono">${vsTxt.rangeTxt}</span>
                      </div>`
                    : null}
                  <div class="t0-watch-kpi-box">
                    <span class="t0-watch-kpi-label">${t("watch.winCadenceAvg", lang)}</span>
                    <span class="t0-watch-kpi-val mono">${selectedWin.cadence.avgSpm !== null ? `${Math.round(selectedWin.cadence.avgSpm)} ${t("watch.unitSpm", lang)}` : "—"}</span>
                    ${selectedWin.cadence.minSpm !== null || selectedWin.cadence.maxSpm !== null
                      ? html`<span class="t0-watch-kpi-label mono">${selectedWin.cadence.minSpm !== null ? Math.round(selectedWin.cadence.minSpm) : "—"} / ${selectedWin.cadence.maxSpm !== null ? Math.round(selectedWin.cadence.maxSpm) : "—"} ${t("watch.unitSpm", lang)}</span>`
                      : null}
                  </div>
                  <div class="t0-watch-kpi-box">
                    <span class="t0-watch-kpi-label">${t("watch.winEnergy", lang)} / ${t("watch.winRecovery", lang)}</span>
                    <span class="t0-watch-kpi-val mono">${selectedWin.energyKj !== null ? `${selectedWin.energyKj.toFixed(0)} ${t("watch.unitKj", lang)}` : "—"} / ${formatRecoveryTime(selectedWin.recoveryTimeSec)}</span>
                  </div>
                  ${selectedWin.hr.avgBpm !== null || selectedWin.hr.minBpm !== null || selectedWin.hr.maxBpm !== null
                    ? html`<div class="t0-watch-kpi-box">
                        <span class="t0-watch-kpi-label">${t("watch.winHr", lang)}</span>
                        <span class="t0-watch-kpi-val mono">${selectedWin.hr.avgBpm !== null ? `${Math.round(selectedWin.hr.avgBpm)} ${t("watch.unitBpm", lang)}` : "—"}</span>
                        <span class="t0-watch-kpi-label mono">${selectedWin.hr.minBpm !== null ? Math.round(selectedWin.hr.minBpm) : "—"} / ${selectedWin.hr.maxBpm !== null ? Math.round(selectedWin.hr.maxBpm) : "—"}</span>
                      </div>`
                    : null}
                  ${hasTriple(selectedWin.power)
                    ? (() => {
                        const pt = fmtTriple(selectedWin.power, 0, t("watch.unitW", lang));
                        return html`<div class="t0-watch-kpi-box">
                          <span class="t0-watch-kpi-label">${t("watch.winPower", lang)}</span>
                          <span class="t0-watch-kpi-val mono">${pt.avgTxt}</span>
                          <span class="t0-watch-kpi-label mono">${pt.rangeTxt}</span>
                        </div>`;
                      })()
                    : null}
                  ${hasTriple(selectedWin.temperature)
                    ? (() => {
                        const tt = fmtTriple(selectedWin.temperature, 1, t("watch.unitC", lang));
                        return html`<div class="t0-watch-kpi-box">
                          <span class="t0-watch-kpi-label">${t("watch.winTemperature", lang)}</span>
                          <span class="t0-watch-kpi-val mono">${tt.avgTxt}</span>
                          <span class="t0-watch-kpi-label mono">${tt.rangeTxt}</span>
                        </div>`;
                      })()
                    : null}
                  ${hasTriple(selectedWin.downhillGrade)
                    ? (() => {
                        const gt = fmtTriple(selectedWin.downhillGrade, 1, t("watch.unitPct", lang));
                        return html`<div class="t0-watch-kpi-box">
                          <span class="t0-watch-kpi-label">${t("watch.winDownhillGrade", lang)}</span>
                          <span class="t0-watch-kpi-val mono">${gt.avgTxt}</span>
                          <span class="t0-watch-kpi-label mono">${gt.rangeTxt}</span>
                        </div>`;
                      })()
                    : null}
                  ${hasTriple(selectedWin.strokeRate)
                    ? (() => {
                        const st = fmtTriple(selectedWin.strokeRate, 1);
                        return html`<div class="t0-watch-kpi-box">
                          <span class="t0-watch-kpi-label">${t("watch.winStrokeRate", lang)}</span>
                          <span class="t0-watch-kpi-val mono">${st.avgTxt}</span>
                          <span class="t0-watch-kpi-label mono">${st.rangeTxt}</span>
                        </div>`;
                      })()
                    : null}
                  ${hasTriple(selectedWin.strokes)
                    ? (() => {
                        const sk = fmtTriple(selectedWin.strokes, 0);
                        return html`<div class="t0-watch-kpi-box">
                          <span class="t0-watch-kpi-label">${t("watch.winStrokes", lang)}</span>
                          <span class="t0-watch-kpi-val mono">${sk.avgTxt}</span>
                          <span class="t0-watch-kpi-label mono">${sk.rangeTxt}</span>
                        </div>`;
                      })()
                    : null}
                  ${hasTriple(selectedWin.swolf)
                    ? (() => {
                        const sw = fmtTriple(selectedWin.swolf, 0);
                        return html`<div class="t0-watch-kpi-box">
                          <span class="t0-watch-kpi-label">${t("watch.winSwolf", lang)}</span>
                          <span class="t0-watch-kpi-val mono">${sw.avgTxt}</span>
                          <span class="t0-watch-kpi-label mono">${sw.rangeTxt}</span>
                        </div>`;
                      })()
                    : null}
                  ${selectedWin.swimStyle !== null
                    ? html`<div class="t0-watch-kpi-box">
                        <span class="t0-watch-kpi-label">${t("watch.winSwimStyle", lang)}</span>
                        <span class="t0-watch-kpi-val mono">${selectedWin.swimStyle}</span>
                      </div>`
                    : null}
                </div>
              `;
            })()
          : null}
      </article>
    `;
  }

  #renderZonesAndSpeedHistogram(lang: string) {
    const parsed = this.#parsed!;
    const h = parsed.header;
    const maxPct = Math.max(1, ...parsed.speedHistogram.map((b) => b.pct));
    const hasHrDuration = h.hrZones.some((z) => z.durationSec > 0);
    const derivedHrZones = this.#charts?.performance.derivedHrZones ?? [];
    const usingDerivedHrZones =
      !hasHrDuration && derivedHrZones.some((z) => z.durationSec > 0);
    const hrZoneRows = usingDerivedHrZones
      ? derivedHrZones.map((dz) => ({
          zone: dz.zone,
          lowerLimitBpm: dz.lowerBpm,
          upperLimitBpm: dz.upperBpm,
          durationSec: dz.durationSec,
        }))
      : h.hrZones;
    const effectiveHasHrDuration = hasHrDuration || usingDerivedHrZones;
    const maxHrDur = Math.max(1, ...hrZoneRows.map((z) => z.durationSec));
    const maxSpeedDur = Math.max(1, ...h.speedZones.map((z) => z.durationSec));
    const hasSpeedDuration = h.speedZones.some((z) => z.durationSec > 0);
    const maxPowerDur = Math.max(1, ...h.powerZones.map((z) => z.durationSec));
    const hasPowerDuration = h.powerZones.some((z) => z.durationSec > 0);

    return html`
      <div class="t0-watch-analytics-grid">
        <article class="t0-watch-card">
          <div class="t0-watch-card-head">
            <div>
              <h3>${t("watch.speedHistTitle", lang)}</h3>
              <p class="t0-watch-card-sub">${t("watch.speedHistSub", lang)}</p>
            </div>
          </div>
          <div class="t0-watch-hist-rows">
            ${parsed.speedHistogram.map((bin) => html`
              <div class="t0-watch-hist-row">
                <span class="mono">${speedBucketLabel(bin.key, lang)}</span>
                <div class="t0-watch-hist-track">
                  <div
                    class="t0-watch-hist-fill"
                    style="width: ${((bin.pct / maxPct) * 100).toFixed(1)}%;"
                  ></div>
                </div>
                <span class="mono" style="text-align: right;">${formatClockSec(bin.durationSec)} (${bin.pct.toFixed(0)}${t("watch.unitPct", lang)})</span>
              </div>
            `)}
          </div>
        </article>

        <article class="t0-watch-card">
          <div class="t0-watch-card-head">
            <div>
              <h3>${t("watch.hrZonesTitle", lang)}</h3>
              <p class="t0-watch-card-sub">${t("watch.hrZonesSub", lang)}</p>
            </div>
            ${usingDerivedHrZones
              ? html`<span class="t0-watch-pill" data-tone="info">${t("watch.zonesComputedFromSamples", lang)}</span>`
              : !hasHrDuration
                ? html`<span class="t0-watch-pill" data-tone="muted">${t("watch.zonesNoTimeRecorded", lang)}</span>`
                : null}
          </div>

          <div class="t0-watch-zone-rows">
            ${hrZoneRows.map((z) => {
              const rangeText =
                z.lowerLimitBpm !== null && z.upperLimitBpm !== null
                  ? `${Math.round(z.lowerLimitBpm)}-${Math.round(z.upperLimitBpm)} ${t("watch.unitBpm", lang)}`
                  : z.lowerLimitBpm !== null
                  ? `${Math.round(z.lowerLimitBpm)}+ ${t("watch.unitBpm", lang)}`
                  : z.upperLimitBpm !== null
                  ? `< ${Math.round(z.upperLimitBpm)} ${t("watch.unitBpm", lang)}`
                  : "—";
              return html`
                <div class="t0-watch-zone-row">
                  <span>${t("watch.zoneLabel", lang, { n: z.zone })}</span>
                  <span class="mono" style="color: var(--muted-foreground);">${rangeText}</span>
                  <div class="t0-watch-hist-track">
                    <div
                      class="t0-watch-hist-fill"
                      style="width: ${(effectiveHasHrDuration ? (z.durationSec / maxHrDur) * 100 : 0).toFixed(1)}%; background: #ef4444;"
                    ></div>
                  </div>
                  <span class="mono" style="text-align: right;">${formatClockSec(z.durationSec)}</span>
                </div>
              `;
            })}
          </div>
        </article>

        <article class="t0-watch-card">
          <div class="t0-watch-card-head">
            <h3>${t("watch.speedZonesTitle", lang)}</h3>
            ${!hasSpeedDuration
              ? html`<span class="t0-watch-pill" data-tone="muted">${t("watch.zonesNoTimeRecorded", lang)}</span>`
              : null}
          </div>
          <div class="t0-watch-zone-rows">
            ${h.speedZones.map((z, idx) => {
              const upperKmh =
                idx < h.speedZones.length - 1
                  ? h.speedZones[idx + 1].lowerLimitKmh
                  : null;
              const rangeText =
                z.lowerLimitKmh !== null && upperKmh !== null
                  ? `${z.lowerLimitKmh.toFixed(1)}-${upperKmh.toFixed(1)} ${t("watch.unitKmh", lang)}`
                  : z.lowerLimitKmh !== null
                  ? `${z.lowerLimitKmh.toFixed(1)}+ ${t("watch.unitKmh", lang)}`
                  : upperKmh !== null
                  ? `< ${upperKmh.toFixed(1)} ${t("watch.unitKmh", lang)}`
                  : "—";
              return html`
                <div class="t0-watch-zone-row">
                  <span>${t("watch.zoneLabel", lang, { n: z.zone })}</span>
                  <span class="mono" style="color: var(--muted-foreground);">${rangeText}</span>
                  <div class="t0-watch-hist-track">
                    <div
                      class="t0-watch-hist-fill"
                      style="width: ${(hasSpeedDuration ? (z.durationSec / maxSpeedDur) * 100 : 0).toFixed(1)}%; background: #059669;"
                    ></div>
                  </div>
                  <span class="mono" style="text-align: right;">${formatClockSec(z.durationSec)}</span>
                </div>
              `;
            })}
          </div>
        </article>

        <article class="t0-watch-card">
          <div class="t0-watch-card-head">
            <h3>${t("watch.powerZonesTitle", lang)}</h3>
            ${!hasPowerDuration
              ? html`<span class="t0-watch-pill" data-tone="muted">${t("watch.zonesNoTimeRecorded", lang)}</span>`
              : null}
          </div>
          <div class="t0-watch-zone-rows">
            ${h.powerZones.map((z, idx) => {
              const upperW =
                idx < h.powerZones.length - 1
                  ? h.powerZones[idx + 1].lowerLimitW
                  : null;
              const rangeText =
                z.lowerLimitW !== null && upperW !== null
                  ? `${Math.round(z.lowerLimitW)}-${Math.round(upperW)} ${t("watch.unitW", lang)}`
                  : z.lowerLimitW !== null
                  ? `${Math.round(z.lowerLimitW)}+ ${t("watch.unitW", lang)}`
                  : upperW !== null
                  ? `< ${Math.round(upperW)} ${t("watch.unitW", lang)}`
                  : "—";
              return html`
                <div class="t0-watch-zone-row">
                  <span>${t("watch.zoneLabel", lang, { n: z.zone })}</span>
                  <span class="mono" style="color: var(--muted-foreground);">${rangeText}</span>
                  <div class="t0-watch-hist-track">
                    <div
                      class="t0-watch-hist-fill"
                      style="width: ${(hasPowerDuration ? (z.durationSec / maxPowerDur) * 100 : 0).toFixed(1)}%; background: #f59e0b;"
                    ></div>
                  </div>
                  <span class="mono" style="text-align: right;">${formatClockSec(z.durationSec)}</span>
                </div>
              `;
            })}
          </div>
        </article>
      </div>
    `;
  }

  #renderPhysiologyAndDevice(lang: string) {
    const parsed = this.#parsed!;
    const h = parsed.header;
    const d = parsed.device;
    const ptePct =
      h.peakTrainingEffect !== null
        ? Math.max(0, Math.min(100, (h.peakTrainingEffect / 5) * 100))
        : 0;
    const healthPct =
      d.batteryHealthPct !== null
        ? Math.max(0, Math.min(100, d.batteryHealthPct))
        : 0;

    return html`
      <div class="t0-watch-analytics-grid">
        <article class="t0-watch-card">
          <div class="t0-watch-card-head">
            <h3>${t("watch.physiologyTitle", lang)}</h3>
          </div>
          <div class="t0-watch-kpi-grid">
            <div class="t0-watch-kpi-box">
              <span class="t0-watch-kpi-label">${t("watch.energy", lang)}</span>
              <span class="t0-watch-kpi-val mono">${h.energyKj !== null ? `${h.energyKj.toFixed(1)} ${t("watch.unitKj", lang)}` : "—"}</span>
              <span class="t0-watch-kpi-label mono">${h.energyKcal !== null ? `${Math.round(h.energyKcal)} ${t("watch.unitKcal", lang)}` : "—"}</span>
            </div>
            <div class="t0-watch-kpi-box">
              <span class="t0-watch-kpi-label">${t("watch.trainingLoadPeak", lang)}</span>
              <span class="t0-watch-kpi-val mono">${h.trainingLoadPeak !== null ? h.trainingLoadPeak.toFixed(1) : "—"}</span>
              <div class="t0-watch-bar-track">
                <div class="t0-watch-bar-fill" style="width: ${Math.min(100, (h.trainingLoadPeak ?? 0)).toFixed(1)}%;"></div>
              </div>
            </div>
            <div class="t0-watch-kpi-box">
              <span class="t0-watch-kpi-label">${t("watch.peakTrainingEffect", lang)}</span>
              <span class="t0-watch-kpi-val mono">${h.peakTrainingEffect !== null ? `${h.peakTrainingEffect.toFixed(1)} / 5.0` : "—"}</span>
              <div class="t0-watch-bar-track">
                <div class="t0-watch-bar-fill" style="width: ${ptePct.toFixed(1)}%; background: #10b981;"></div>
              </div>
            </div>
            <div class="t0-watch-kpi-box">
              <span class="t0-watch-kpi-label">${t("watch.epoc", lang)}</span>
              <span class="t0-watch-kpi-val mono">${h.epoc !== null ? h.epoc.toFixed(1) : "—"}</span>
            </div>
            <div class="t0-watch-kpi-box">
              <span class="t0-watch-kpi-label">${t("watch.recoveryTime", lang)}</span>
              <span class="t0-watch-kpi-val mono">${formatRecoveryTime(h.recoveryTimeSec)}</span>
            </div>
            <div class="t0-watch-kpi-box">
              <span class="t0-watch-kpi-label">${t("watch.personalMaxHr", lang)}</span>
              <span class="t0-watch-kpi-val mono">${h.personalMaxHrBpm !== null ? `${Math.round(h.personalMaxHrBpm)} ${t("watch.unitBpm", lang)}` : "—"}</span>
            </div>
            <div class="t0-watch-kpi-box">
              <span class="t0-watch-kpi-label">${t("watch.maxVo2", lang)}</span>
              <span class="t0-watch-kpi-val mono">${h.maxVo2 !== null ? h.maxVo2 : t("watch.notAvailable", lang)}</span>
            </div>
            <div class="t0-watch-kpi-box">
              <span class="t0-watch-kpi-label">${t("watch.fitnessAge", lang)}</span>
              <span class="t0-watch-kpi-val">${h.fitnessAge !== null ? h.fitnessAge : t("watch.notAvailable", lang)}</span>
              <span class="t0-watch-kpi-label">${fitnessClassLabel(h.fitnessAgeClassification, lang)}</span>
            </div>
            <div class="t0-watch-kpi-box">
              <span class="t0-watch-kpi-label">${t("watch.stepCount", lang)}</span>
              <span class="t0-watch-kpi-val mono">${h.stepCount !== null ? h.stepCount : "—"}</span>
              <span class="t0-watch-kpi-label mono">${t("watch.stepCountSupervised", lang)}: ${h.stepCountSupervised ?? "—"}</span>
            </div>
          </div>
        </article>

        <article class="t0-watch-card">
          <div class="t0-watch-card-head">
            <h3>${t("watch.deviceTitle", lang)}</h3>
          </div>
          <div class="t0-watch-kpi-box">
            <span class="t0-watch-kpi-label">${t("watch.batteryHealth", lang)}</span>
            <span class="t0-watch-kpi-val mono">${d.batteryHealthPct !== null ? `${d.batteryHealthPct.toFixed(1)}${t("watch.unitPct", lang)}` : "—"}</span>
            <div class="t0-watch-bar-track">
              <div class="t0-watch-bar-fill" style="width: ${healthPct.toFixed(1)}%; background: #10b981;"></div>
            </div>
            <span class="t0-watch-kpi-label mono">
              ${t("watch.batteryFullCap", lang)} ${d.batteryFullCapacity ?? "—"} / ${t("watch.batteryDesignCap", lang)} ${d.batteryDesignCapacity ?? "—"}
            </span>
          </div>
          <div class="t0-watch-matrix-grid">
            <div class="t0-watch-matrix-cell">
              <span class="t0-watch-matrix-key">${t("watch.device", lang)}</span>
              <span class="t0-watch-matrix-val">${d.name ?? "—"}</span>
            </div>
            <div class="t0-watch-matrix-cell">
              <span class="t0-watch-matrix-key">${t("watch.serialNumber", lang)}</span>
              <span class="t0-watch-matrix-val mono">${d.serialNumber ?? "—"}</span>
            </div>
            <div class="t0-watch-matrix-cell">
              <span class="t0-watch-matrix-key">${t("watch.hardware", lang)}</span>
              <span class="t0-watch-matrix-val mono">${d.hw ?? "—"}</span>
            </div>
            <div class="t0-watch-matrix-cell">
              <span class="t0-watch-matrix-key">${t("watch.software", lang)}</span>
              <span class="t0-watch-matrix-val mono">${d.sw ?? "—"}</span>
            </div>
          </div>
        </article>
      </div>
    `;
  }

  #renderSettingsTargetsAndAuxiliary(lang: string) {
    const h = this.#parsed!.header;
    const s = h.settings;
    const tgt = h.targets;
    const dh = h.downhill;
    const pool = h.pool;
    const activityName = t(
      `watch.activityTypes.${h.activityTypeKey}` as MessageKey,
      lang,
    );

    const dhActive =
      (dh.count ?? 0) > 0 || (dh.distanceM ?? 0) > 0 || (dh.descentM ?? 0) > 0;
    const poolActive = (pool.lengths ?? 0) > 0;

    return html`
      <div class="t0-watch-analytics-grid">
        <article class="t0-watch-card">
          <div class="t0-watch-card-head">
            <h3>${t("watch.settingsTitle", lang)}</h3>
          </div>
          <div class="t0-watch-matrix-grid">
            <div class="t0-watch-matrix-cell">
              <span class="t0-watch-matrix-key">${t("watch.settingAltiBaro", lang)}</span>
              <span class="t0-watch-matrix-val">${altiBaroProfileLabel(s.altiBaroProfile, lang)}</span>
            </div>
            <div class="t0-watch-matrix-cell">
              <span class="t0-watch-matrix-key">${t("watch.settingNavSystems", lang)}</span>
              <span class="t0-watch-matrix-val">${navSystemsLabel(s.enabledNavigationSystems, lang)}</span>
            </div>
            <div class="t0-watch-matrix-cell" data-state="${s.autoLap.enabled ? "on" : "off"}">
              <span class="t0-watch-matrix-key">${t("watch.settingAutoLap", lang)}</span>
              <span class="t0-watch-matrix-val mono">${s.autoLap.enabled
                ? `${t("watch.enabled", lang)} (${s.autoLap.distanceM !== null ? `${s.autoLap.distanceM}${t("watch.unitM", lang)}` : s.autoLap.durationSec !== null ? `${s.autoLap.durationSec}${t("watch.unitSec", lang)}` : ""})`
                : t("watch.disabled", lang)}</span>
            </div>
            <div class="t0-watch-matrix-cell" data-state="${s.autoPauseEnabled ? "on" : "off"}">
              <span class="t0-watch-matrix-key">${t("watch.settingAutoPause", lang)}</span>
              <span class="t0-watch-matrix-val">${s.autoPauseEnabled ? t("watch.enabled", lang) : t("watch.disabled", lang)}</span>
            </div>
            <div class="t0-watch-matrix-cell" data-state="${s.fusedAltiUsed ? "on" : "off"}">
              <span class="t0-watch-matrix-key">${t("watch.settingFusedAlti", lang)}</span>
              <span class="t0-watch-matrix-val">${s.fusedAltiUsed ? t("watch.enabled", lang) : t("watch.disabled", lang)}</span>
            </div>
            <div class="t0-watch-matrix-cell" data-state="${s.hrUsed ? "on" : "off"}">
              <span class="t0-watch-matrix-key">${t("watch.settingHrUsed", lang)}</span>
              <span class="t0-watch-matrix-val">${s.hrUsed ? t("watch.enabled", lang) : t("watch.disabled", lang)}</span>
            </div>
            <div class="t0-watch-matrix-cell" data-state="${s.bikePodUsed ? "on" : "off"}">
              <span class="t0-watch-matrix-key">${t("watch.settingBikePod", lang)}</span>
              <span class="t0-watch-matrix-val">${s.bikePodUsed ? t("watch.enabled", lang) : t("watch.disabled", lang)}</span>
            </div>
            <div class="t0-watch-matrix-cell" data-state="${s.footPodUsed ? "on" : "off"}">
              <span class="t0-watch-matrix-key">${t("watch.settingFootPod", lang)}</span>
              <span class="t0-watch-matrix-val">${s.footPodUsed ? t("watch.enabled", lang) : t("watch.disabled", lang)}</span>
            </div>
            <div class="t0-watch-matrix-cell" data-state="${s.footPodAutoCalib.used ? "on" : "off"}">
              <span class="t0-watch-matrix-key">${t("watch.settingFootCalib", lang)}</span>
              <span class="t0-watch-matrix-val mono">${s.footPodAutoCalib.used ? t("watch.enabled", lang) : t("watch.disabled", lang)} (${t("watch.coeff", lang)} ${s.footPodAutoCalib.coeff ?? "—"})</span>
            </div>
            <div class="t0-watch-matrix-cell" data-state="${s.powerPodUsed ? "on" : "off"}">
              <span class="t0-watch-matrix-key">${t("watch.settingPowerPod", lang)}</span>
              <span class="t0-watch-matrix-val">${s.powerPodUsed ? t("watch.enabled", lang) : t("watch.disabled", lang)}</span>
            </div>
            <div class="t0-watch-matrix-cell">
              <span class="t0-watch-matrix-key">${t("watch.settingSgeeEpo", lang)}</span>
              <span class="t0-watch-matrix-val mono">${formatDateTimeReadable(s.sgeeEpoTimestamp, lang)}</span>
            </div>
          </div>
        </article>

        <article class="t0-watch-card">
          <div class="t0-watch-card-head">
            <h3>${t("watch.metadataTitle", lang)}</h3>
          </div>
          <div class="t0-watch-matrix-grid">
            <div class="t0-watch-matrix-cell">
              <span class="t0-watch-matrix-key">${t("watch.activityType", lang)}</span>
              <span class="t0-watch-matrix-val">${activityName} (${h.activityType ?? "—"})</span>
            </div>
            <div class="t0-watch-matrix-cell">
              <span class="t0-watch-matrix-key">${t("watch.activityLabel", lang)}</span>
              <span class="t0-watch-matrix-val">${h.activity ?? t("watch.none", lang)}</span>
            </div>
            <div class="t0-watch-matrix-cell">
              <span class="t0-watch-matrix-key">${t("watch.moveType", lang)}</span>
              <span class="t0-watch-matrix-val">${h.moveType ?? t("watch.none", lang)}</span>
            </div>
            <div class="t0-watch-matrix-cell">
              <span class="t0-watch-matrix-key">${t("watch.supervised", lang)}</span>
              <span class="t0-watch-matrix-val">${h.isSupervised ? t("watch.yes", lang) : t("watch.no", lang)}</span>
            </div>
            <div class="t0-watch-matrix-cell">
              <span class="t0-watch-matrix-key">${t("watch.deviceLocation", lang)}</span>
              <span class="t0-watch-matrix-val">${deviceLocationLabel(h.deviceLocation, lang)}</span>
            </div>
            <div class="t0-watch-matrix-cell">
              <span class="t0-watch-matrix-key">${t("watch.feeling", lang)}</span>
              <span class="t0-watch-matrix-val">${h.feeling ?? t("watch.none", lang)}</span>
            </div>
            <div class="t0-watch-matrix-cell">
              <span class="t0-watch-matrix-key">${t("watch.notes", lang)}</span>
              <span class="t0-watch-matrix-val">${h.notes || t("watch.none", lang)}</span>
            </div>
          </div>

          <div class="t0-watch-card-head" style="margin-top: 0.25rem;">
            <h3>${t("watch.targetsTitle", lang)}</h3>
          </div>
          <div class="t0-watch-matrix-grid">
            <div class="t0-watch-matrix-cell">
              <span class="t0-watch-matrix-key">${t("watch.targetDistance", lang)}</span>
              <span class="t0-watch-matrix-val mono">${tgt.distanceM !== null ? `${tgt.distanceM} ${t("watch.unitM", lang)}` : t("watch.none", lang)}</span>
            </div>
            <div class="t0-watch-matrix-cell">
              <span class="t0-watch-matrix-key">${t("watch.targetDuration", lang)}</span>
              <span class="t0-watch-matrix-val mono">${tgt.durationSec !== null ? formatClockSec(tgt.durationSec) : t("watch.none", lang)}</span>
            </div>
            <div class="t0-watch-matrix-cell">
              <span class="t0-watch-matrix-key">${t("watch.targetHrZone", lang)}</span>
              <span class="t0-watch-matrix-val">${targetZoneLabel(tgt.heartRateZone, lang)}</span>
            </div>
            <div class="t0-watch-matrix-cell">
              <span class="t0-watch-matrix-key">${t("watch.targetPowerZone", lang)}</span>
              <span class="t0-watch-matrix-val">${targetZoneLabel(tgt.powerZone, lang)}</span>
            </div>
            <div class="t0-watch-matrix-cell">
              <span class="t0-watch-matrix-key">${t("watch.targetSpeedZone", lang)}</span>
              <span class="t0-watch-matrix-val">${targetZoneLabel(tgt.speedZone, lang)}</span>
            </div>
          </div>
        </article>
      </div>

      <!-- Auxiliary Alpine Downhill & Pool Disciplines -->
      <article class="t0-watch-card">
        <div class="t0-watch-card-head">
          <h3>${t("watch.auxiliaryTitle", lang)}</h3>
          ${!dhActive && !poolActive
            ? html`<span class="t0-watch-pill" data-tone="muted">${t("watch.disciplineInactive", lang)}</span>`
            : null}
        </div>
        <div class="t0-watch-matrix-grid">
          <div class="t0-watch-matrix-cell" data-state="${dhActive ? "on" : "off"}">
            <span class="t0-watch-matrix-key">${t("watch.downhillTitle", lang)} (${t("watch.downhillCount", lang)})</span>
            <span class="t0-watch-matrix-val mono">${dh.count ?? 0}</span>
          </div>
          <div class="t0-watch-matrix-cell" data-state="${dhActive ? "on" : "off"}">
            <span class="t0-watch-matrix-key">${t("watch.downhillDescent", lang)}</span>
            <span class="t0-watch-matrix-val mono">${dh.descentM !== null ? `${dh.descentM} ${t("watch.unitM", lang)}` : "—"}</span>
          </div>
          <div class="t0-watch-matrix-cell" data-state="${dhActive ? "on" : "off"}">
            <span class="t0-watch-matrix-key">${t("watch.downhillDistance", lang)}</span>
            <span class="t0-watch-matrix-val mono">${dh.distanceM !== null ? `${dh.distanceM} ${t("watch.unitM", lang)}` : "—"}</span>
          </div>
          <div class="t0-watch-matrix-cell" data-state="${dhActive ? "on" : "off"}">
            <span class="t0-watch-matrix-key">${t("watch.downhillDuration", lang)}</span>
            <span class="t0-watch-matrix-val mono">${dh.durationSec !== null ? formatClockSec(dh.durationSec) : "—"}</span>
          </div>
          <div class="t0-watch-matrix-cell" data-state="${dhActive ? "on" : "off"}">
            <span class="t0-watch-matrix-key">${t("watch.downhillGrade", lang)}</span>
            <span class="t0-watch-matrix-val mono">${dh.gradeAvg !== null || dh.gradeMax !== null ? `${dh.gradeAvg ?? "—"} / ${dh.gradeMax ?? "—"}` : "—"}</span>
          </div>
          <div class="t0-watch-matrix-cell" data-state="${dhActive ? "on" : "off"}">
            <span class="t0-watch-matrix-key">${t("watch.downhillMaxDescent", lang)}</span>
            <span class="t0-watch-matrix-val mono">${dh.maxDescentM !== null ? `${dh.maxDescentM} ${t("watch.unitM", lang)}` : "—"}</span>
          </div>
          <div class="t0-watch-matrix-cell" data-state="${dhActive ? "on" : "off"}">
            <span class="t0-watch-matrix-key">${t("watch.downhillMaxLength", lang)}</span>
            <span class="t0-watch-matrix-val mono">${dh.maxLengthM !== null ? `${dh.maxLengthM} ${t("watch.unitM", lang)}` : "—"}</span>
          </div>
          <div class="t0-watch-matrix-cell" data-state="${dhActive ? "on" : "off"}">
            <span class="t0-watch-matrix-key">${t("watch.downhillSpeed", lang)}</span>
            <span class="t0-watch-matrix-val mono">${dh.speedAvgKmh !== null || dh.speedMaxKmh !== null
              ? `${dh.speedAvgKmh?.toFixed(1) ?? "—"} / ${dh.speedMaxKmh?.toFixed(1) ?? "—"} ${t("watch.unitKmh", lang)}`
              : "—"}</span>
          </div>
          <div class="t0-watch-matrix-cell" data-state="${poolActive ? "on" : "off"}">
            <span class="t0-watch-matrix-key">${t("watch.poolTitle", lang)} (${t("watch.poolLength", lang)})</span>
            <span class="t0-watch-matrix-val mono">${pool.lengthM !== null ? `${pool.lengthM} ${t("watch.unitM", lang)}` : "—"}</span>
          </div>
          <div class="t0-watch-matrix-cell" data-state="${poolActive ? "on" : "off"}">
            <span class="t0-watch-matrix-key">${t("watch.poolLengths", lang)}</span>
            <span class="t0-watch-matrix-val mono">${pool.lengths ?? 0}</span>
          </div>
        </div>
      </article>
    `;
  }

  override render() {
    const ath = this.#athlete;
    const lang = this.context?.lang || this.#lang;
    const athleteName = ath ? `${ath.gn} ${ath.fn}`.trim() : "";
    const parsed = this.#parsed;
    const record = this.#record;
    const sampled = parsed ? sampleAtTime(parsed, this.#currentSec) : null;
    const sampledRival = parsed
      ? sampleRivalAtTime(this.#comparison, this.#currentSec)
      : {
          cumDeltaSec: null,
          activeSegment: null,
          ghostWatchSec: null,
          ghostStatus: "unavailable" as const,
        };
    const activityLabel = parsed
      ? t(`watch.activityTypes.${parsed.header.activityTypeKey}` as MessageKey, lang)
      : "";

    return html`
      <dialog
        class="t0-dialog t0-watch-sheet ${this.#isFullscreen ? "t0-watch-sheet-fullscreen" : ""}"
        aria-label="${athleteName
          ? `${athleteName} — ${t("watch.sheetTitle", lang)}`
          : t("watch.sheetTitle", lang)}"
        @click="${this.#handleBackdropClick}"
        @cancel="${() => {
          this.#stopPlayback();
          this.#exitNativeFullscreenSafely();
        }}"
        @close="${() => {
          this.#stopPlayback();
          this.#exitNativeFullscreenSafely();
          this.dispatchEvent(
            new CustomEvent("t0-close-watch-sheet", {
              bubbles: true,
              composed: true,
            }),
          );
        }}"
      >
        <div class="t0-watch-sheet-inner">
          <header class="t0-watch-sheet-header">
            <div class="t0-watch-sheet-title-wrap">
              <div class="t0-watch-sheet-title-row">
                <h2>
                  ${ath
                    ? html`${ath.gn} <span class="font-bold">${ath.fn}</span>`
                    : t("watch.sheetTitle", lang)}
                </h2>
                ${ath?.bib
                  ? html`<span class="t0-bib-badge mono">${ath.bib}</span>`
                  : null}
              </div>
              <div class="t0-watch-sheet-subrow">
                <span>${t("watch.sheetTitle", lang)}</span>
                ${parsed
                  ? html`
                    <span class="t0-watch-pill" data-tone="active">${activityLabel}</span>
                    <span class="t0-watch-pill">${parsed.device.name ?? "—"}</span>
                    <span class="t0-watch-pill mono">${formatDateTimeReadable(parsed.header.dateTime, lang)}</span>
                    ${record
                      ? html`<span class="t0-watch-pill mono">${record.fileName}</span>`
                      : null}
                  `
                  : null}
              </div>
            </div>

            <div class="t0-watch-header-controls">
              ${parsed
                ? html`
                  <button
                    type="button"
                    class="t0-watch-icon-btn"
                    data-active="${this.#replaceOpen}"
                    @click="${() => {
                      this.#replaceOpen = !this.#replaceOpen;
                    }}"
                  >
                    ${t0Icon("pencil")}
                    <span>${t("watch.replaceLog", lang)}</span>
                  </button>
                  <button
                    type="button"
                    class="t0-watch-icon-btn"
                    data-danger="true"
                    aria-label="${t("watch.removeLog", lang)}"
                    @click="${() => void this.#removeLog()}"
                  >
                    ${t0Icon("trash")}
                  </button>
                `
                : null}
              <button
                type="button"
                class="t0-watch-icon-btn"
                aria-label="${this.#isFullscreen
                  ? t("watch.fullscreenExit", lang)
                  : t("watch.fullscreenEnter", lang)}"
                @click="${() => void this.#toggleFullscreen()}"
              >
                ${this.#isFullscreen ? t0Icon("minimize") : t0Icon("maximize")}
              </button>
              <button
                type="button"
                class="t0-clear-btn"
                aria-label="${t("watch.close", lang)}"
                @click="${() => this.close()}"
              >
                ×
              </button>
            </div>
          </header>

          ${this.#replaceOpen && parsed
            ? html`
              <section class="t0-watch-replace-panel">
                ${this.#renderDropzone(lang)}
              </section>
            `
            : null}

          ${this.#loading
            ? html`<p class="text-sm text-muted-foreground">${t("watch.uploading", lang)}</p>`
            : parsed && record && sampled && this.#charts
            ? html`
              ${this.#renderPlaybackBar(lang, sampled, sampledRival)}
              ${this.#renderRivalComparisonBar(lang)}

              <section class="t0-watch-hero-grid">
                ${this.#renderMapCard(lang, sampled, sampledRival)}
                ${this.#renderKpiAndTerrain(lang)}
              </section>

              ${this.#renderSynchronizedCharts(lang, sampledRival)}
              ${this.#renderPerformanceAnalysisGrid(lang)}
              ${this.#renderWindowsCard(lang)}
              ${this.#renderZonesAndSpeedHistogram(lang)}
              ${this.#renderPhysiologyAndDevice(lang)}
              ${this.#renderSettingsTargetsAndAuxiliary(lang)}
            `
            : html`
              <section class="t0-watch-empty-sheet">
                <h3>${t("watch.emptySheetTitle", lang)}</h3>
                <p>${t("watch.emptySheetHint", lang, { name: athleteName || "—" })}</p>
                ${this.#renderDropzone(lang)}
              </section>
            `}
        </div>
      </dialog>
    `;
  }
}
