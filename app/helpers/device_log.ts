export const MAX_DEVICE_LOG_BYTES = 25 * 1024 * 1024; // 25 MiB

const RAD_TO_DEG = 180 / Math.PI;
const JOULES_PER_KCAL = 4184;

export type DeviceLogErrorCode =
  | "empty"
  | "too_large"
  | "invalid_json"
  | "not_object"
  | "missing_device_log"
  | "missing_header"
  | "missing_samples"
  | "unusable_empty";

export class DeviceLogParseError extends Error {
  readonly code: DeviceLogErrorCode;
  readonly details?: Record<string, string | number>;

  constructor(
    code: DeviceLogErrorCode,
    details?: Record<string, string | number>,
  ) {
    super(code);
    this.name = "DeviceLogParseError";
    this.code = code;
    this.details = details;
  }
}

export type ActivityTypeKey =
  | "running"
  | "cycling"
  | "mountainBiking"
  | "swimming"
  | "skating"
  | "aerobics"
  | "yoga"
  | "trekking"
  | "walking"
  | "sailing"
  | "kayaking"
  | "rowing"
  | "climbing"
  | "indoorCycling"
  | "circuitTraining"
  | "triathlon"
  | "alpineSkiing"
  | "snowboarding"
  | "crossCountrySkiing"
  | "weightTraining"
  | "basketball"
  | "soccer"
  | "iceHockey"
  | "volleyball"
  | "tennis"
  | "badminton"
  | "baseball"
  | "floorball"
  | "rollerSkiing"
  | "trailRunning"
  | "hiking"
  | "openWaterSwimming"
  | "multisport"
  | "unspecified";

export const activityTypeKey = (
  code: number | null | undefined,
): ActivityTypeKey => {
  switch (code) {
    case 3:
      return "running";
    case 4:
      return "cycling";
    case 5:
      return "mountainBiking";
    case 6:
      return "swimming";
    case 7:
      return "skating";
    case 8:
      return "aerobics";
    case 9:
      return "yoga";
    case 12:
      return "trekking";
    case 13:
      return "walking";
    case 14:
      return "sailing";
    case 15:
      return "kayaking";
    case 16:
      return "rowing";
    case 17:
      return "climbing";
    case 18:
      return "indoorCycling";
    case 19:
      return "circuitTraining";
    case 20:
      return "alpineSkiing";
    case 21:
      return "snowboarding";
    case 22:
      return "crossCountrySkiing";
    case 23:
      return "weightTraining";
    case 24:
      return "basketball";
    case 25:
      return "soccer";
    case 26:
      return "iceHockey";
    case 27:
      return "volleyball";
    case 29:
      return "tennis";
    case 30:
      return "badminton";
    case 31:
      return "baseball";
    case 33:
      return "floorball";
    case 36:
      return "rollerSkiing";
    case 52:
      return "triathlon";
    case 82:
      return "trailRunning";
    case 83:
      return "hiking";
    case 90:
      return "openWaterSwimming";
    case 91:
      return "multisport";
    default:
      return "unspecified";
  }
};

export const radiansToDegrees = (rad: number): number => rad * RAD_TO_DEG;
export const msToKmh = (mps: number): number => mps * 3.6;
export const msToMinPerKm = (mps: number): number | null =>
  Number.isFinite(mps) && mps > 0.05 ? 1000 / (mps * 60) : null;
export const hzToBpm = (hz: number): number => hz * 60;
export const hzToSpm = (hz: number): number => hz * 60;
export const joulesToKj = (j: number): number => j / 1000;
export const joulesToKcal = (j: number): number => j / JOULES_PER_KCAL;

export const normalizeLiteralNullString = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") return String(value);
  const trimmed = value.trim();
  if (trimmed === "" || trimmed.toLowerCase() === "null") {
    return trimmed === "" ? "" : null;
  }
  return value;
};

const normalizeOptionalText = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") return String(value);
  if (value.trim().toLowerCase() === "null") return null;
  return value;
};

const asFiniteNumber = (value: unknown): number | null => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return null;
};

const asBooleanOrNull = (value: unknown): boolean | null => {
  if (typeof value === "boolean") return value;
  return null;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const parseTimestampMs = (
  iso: string | null | undefined,
): number | null => {
  if (!iso || typeof iso !== "string") return null;
  const cleaned = iso.trim().replace(/\[[^\]]+\]$/, "");
  if (!cleaned) return null;
  const ms = Date.parse(cleaned);
  return Number.isFinite(ms) ? ms : null;
};

const parseNsToEpochMs = (ns: string | undefined): number | null => {
  if (!ns) return null;
  try {
    const big = BigInt(ns);
    return Number(big / 1_000_000n) + Number(big % 1_000_000n) / 1_000_000;
  } catch {
    return null;
  }
};

export interface DeviceInfo {
  name: string | null;
  serialNumber: string | null;
  hw: string | null;
  sw: string | null;
  batteryDesignCapacity: number | null;
  batteryFullCapacity: number | null;
  batteryHealthPct: number | null;
}

export interface DeviceHrZone {
  zone: 1 | 2 | 3 | 4 | 5;
  durationSec: number;
  lowerLimitHz: number | null;
  lowerLimitBpm: number | null;
  upperLimitBpm: number | null;
}

export interface DeviceSpeedZone {
  zone: 1 | 2 | 3 | 4 | 5;
  durationSec: number;
  lowerLimitMps: number | null;
  lowerLimitKmh: number | null;
}

export interface DevicePowerZone {
  zone: 1 | 2 | 3 | 4 | 5;
  durationSec: number;
  lowerLimitW: number | null;
}

export interface DeviceTargets {
  distanceM: number | null;
  durationSec: number | null;
  heartRateZone: string | null;
  powerZone: string | null;
  speedZone: string | null;
}

export interface DeviceSettings {
  altiBaroProfile: string | null;
  autoLap: {
    enabled: boolean | null;
    distanceM: number | null;
    durationSec: number | null;
  };
  autoPauseEnabled: boolean | null;
  enabledNavigationSystems: string | null;
  fusedAltiUsed: boolean | null;
  hrUsed: boolean | null;
  bikePodUsed: boolean | null;
  footPodUsed: boolean | null;
  footPodAutoCalib: {
    used: boolean | null;
    coeff: number | null;
  };
  powerPodUsed: boolean | null;
  sgeeEpoTimestamp: string | null;
}

export interface DeviceDownhillHeader {
  count: number | null;
  descentM: number | null;
  distanceM: number | null;
  durationSec: number | null;
  gradeAvg: number | null;
  gradeMax: number | null;
  maxDescentM: number | null;
  maxLengthM: number | null;
  speedAvgMps: number | null;
  speedMaxMps: number | null;
  speedAvgKmh: number | null;
  speedMaxKmh: number | null;
}

export interface DevicePoolHeader {
  lengthM: number | null;
  lengths: number | null;
}

export interface DeviceHeader {
  dateTime: string | null;
  startEpochMs: number;
  activityType: number | null;
  activityTypeKey: ActivityTypeKey;
  activity: string | null;
  moveType: string | null;
  isSupervised: boolean | null;
  deviceLocation: string | null;
  notes: string;
  feeling: number | string | null;

  durationSec: number;
  pauseDurationSec: number;
  distanceM: number;
  distanceKm: number;
  altitudeMinM: number | null;
  altitudeMaxM: number | null;
  ascentM: number | null;
  descentM: number | null;
  verticalSpeedMps: number | null;
  avgSpeedMps: number | null;
  avgSpeedKmh: number | null;
  avgPaceMinPerKm: number | null;

  ascentTimeSec: number;
  descentTimeSec: number;
  pauseTimeSec: number;
  levelTimeSec: number;

  energyJ: number | null;
  energyKj: number | null;
  energyKcal: number | null;
  trainingLoadPeak: number | null;
  peakTrainingEffect: number | null;
  epoc: number | null;
  recoveryTimeSec: number | null;
  personalMaxHrHz: number | null;
  personalMaxHrBpm: number | null;
  maxVo2: number | null;
  fitnessAge: number | null;
  fitnessAgeClassification: string | null;
  stepCount: number | null;
  stepCountSupervised: number | null;

  hrZones: DeviceHrZone[];
  speedZones: DeviceSpeedZone[];
  powerZones: DevicePowerZone[];
  targets: DeviceTargets;
  settings: DeviceSettings;
  downhill: DeviceDownhillHeader;
  pool: DevicePoolHeader;
}

export interface WindowStatTriple {
  avg: number | null;
  max: number | null;
  min: number | null;
}

export interface DeviceWindow {
  index: number;
  type: string;
  activityId: number | null;
  endTimeISO8601: string | null;
  endEpochMs: number | null;
  startSec: number;
  endSec: number;
  durationSec: number;
  distanceM: number | null;
  distanceMaxM: number | null;
  ascentM: number | null;
  ascentTimeSec: number | null;
  descentM: number | null;
  descentMaxM: number | null;
  descentTimeSec: number | null;
  energyJ: number | null;
  energyKj: number | null;
  energyKcal: number | null;
  recoveryTimeSec: number | null;
  speed: {
    avgMps: number | null;
    maxMps: number | null;
    minMps: number | null;
    avgKmh: number | null;
    maxKmh: number | null;
    minKmh: number | null;
    avgPaceMinPerKm: number | null;
  };
  altitude: WindowStatTriple;
  verticalSpeed: WindowStatTriple;
  cadence: {
    avgHz: number | null;
    maxHz: number | null;
    minHz: number | null;
    avgSpm: number | null;
    maxSpm: number | null;
    minSpm: number | null;
  };
  hr: {
    avgHz: number | null;
    maxHz: number | null;
    minHz: number | null;
    avgBpm: number | null;
    maxBpm: number | null;
    minBpm: number | null;
  };
  power: WindowStatTriple;
  temperature: WindowStatTriple;
  downhillGrade: WindowStatTriple;
  strokeRate: WindowStatTriple;
  strokes: WindowStatTriple;
  swolf: WindowStatTriple;
  swimStyle: string | number | null;
}

export interface GpsSample {
  tSec: number;
  epochMs: number;
  timeISO8601: string;
  utcISO8601: string | null;
  latDeg: number;
  lonDeg: number;
  gpsAltitudeM: number | null;
}

export interface GnssSample {
  tSec: number;
  epochMs: number;
  timeISO8601: string;
  ehpeM: number | null;
  evpeM: number | null;
  satellites: number | null;
  snr5Best: number | null;
}

export interface MotionSample {
  tSec: number;
  epochMs: number;
  timeISO8601: string;
  altitudeM: number | null;
  speedMps: number | null;
  speedKmh: number | null;
  paceMinPerKm: number | null;
  distanceM: number | null;
  distanceKm: number | null;
  cadenceHz: number | null;
  cadenceSpm: number | null;
  verticalSpeedMps: number | null;
  absPressure: number | null;
  seaLevelPressure: number | null;
  powerW: number | null;
  temperature: number | null;
  hrHz: number | null;
  hrBpm: number | null;
}

export interface BatterySample {
  tSec: number;
  epochMs: number;
  timeISO8601: string;
  chargeRatio: number | null;
  chargePct: number | null;
  currentA: number | null;
  currentMa: number | null;
  voltageV: number | null;
}

export type WatchEventKind = "lap" | "activity" | "pause" | "other";

export interface EventSample {
  tSec: number;
  epochMs: number;
  timeISO8601: string;
  kind: WatchEventKind;
  lapType: string | null;
  activityType: number | null;
  customModeId: string | null;
  pauseState: boolean | null;
  rawEvents: Record<string, unknown>[];
}

export interface DeviceSampleStreams {
  gps: GpsSample[];
  gnss: GnssSample[];
  motion: MotionSample[];
  battery: BatterySample[];
  events: EventSample[];
}

export type SpeedHistogramBucketKey =
  | "lt15"
  | "15_20"
  | "20_25"
  | "25_30"
  | "30_40"
  | "gte40";

export interface SpeedHistogramBin {
  key: SpeedHistogramBucketKey;
  minKmh: number;
  maxKmh: number | null;
  durationSec: number;
  sampleCount: number;
  pct: number;
}

export interface ChannelAvailability {
  hasGps: boolean;
  hasGnss: boolean;
  hasMotion: boolean;
  hasBattery: boolean;
  hasEvents: boolean;
  hasHr: boolean;
  hasPower: boolean;
  hasTemperature: boolean;
  hasAbsPressure: boolean;
  hasSeaLevelPressure: boolean;
  totalSamples: number;
}

export interface ParsedDeviceLog {
  device: DeviceInfo;
  header: DeviceHeader;
  windows: DeviceWindow[];
  samples: DeviceSampleStreams;
  speedHistogram: SpeedHistogramBin[];
  channelAvailability: ChannelAvailability;
  durationSec: number;
}

const parseDeviceInfo = (
  rawDevice: unknown,
  fallbackDevice?: unknown,
): DeviceInfo => {
  const obj = isRecord(rawDevice)
    ? rawDevice
    : isRecord(fallbackDevice)
    ? fallbackDevice
    : {};
  const info = isRecord(obj.Info) ? obj.Info : {};
  const designCap = asFiniteNumber(info.BatteryDesignCapacity);
  const fullCap = asFiniteNumber(info.BatteryFullCapacity);
  const batteryHealthPct =
    designCap !== null && designCap > 0 && fullCap !== null
      ? (fullCap / designCap) * 100
      : null;

  return {
    name: normalizeOptionalText(obj.Name),
    serialNumber: normalizeOptionalText(obj.SerialNumber),
    hw: normalizeOptionalText(info.HW),
    sw: normalizeOptionalText(info.SW),
    batteryDesignCapacity: designCap,
    batteryFullCapacity: fullCap,
    batteryHealthPct,
  };
};

const extractFirstStatTriple = (raw: unknown): WindowStatTriple => {
  if (Array.isArray(raw) && raw.length > 0 && isRecord(raw[0])) {
    const first = raw[0];
    return {
      avg: asFiniteNumber(first.Avg),
      max: asFiniteNumber(first.Max),
      min: asFiniteNumber(first.Min),
    };
  }
  if (isRecord(raw)) {
    return {
      avg: asFiniteNumber(raw.Avg),
      max: asFiniteNumber(raw.Max),
      min: asFiniteNumber(raw.Min),
    };
  }
  return { avg: null, max: null, min: null };
};

const parseHeader = (
  rawHeader: Record<string, unknown>,
  startEpochMs: number,
): DeviceHeader => {
  const dateTime = normalizeOptionalText(rawHeader.DateTime);
  const activityType = asFiniteNumber(rawHeader.ActivityType);
  const altObj = isRecord(rawHeader.Altitude) ? rawHeader.Altitude : {};
  const durationSec = asFiniteNumber(rawHeader.Duration) ?? 0;
  const pauseDurationSec = asFiniteNumber(rawHeader.PauseDuration) ?? 0;
  const distanceM = asFiniteNumber(rawHeader.Distance) ?? 0;
  const distanceKm = distanceM / 1000;
  const ascentTimeSec = asFiniteNumber(rawHeader.AscentTime) ?? 0;
  const descentTimeSec = asFiniteNumber(rawHeader.DescentTime) ?? 0;
  const levelTimeSec = Math.max(
    0,
    durationSec - pauseDurationSec - ascentTimeSec - descentTimeSec,
  );
  const avgSpeedMps =
    durationSec > 0 && distanceM > 0 ? distanceM / durationSec : null;

  const energyJ = asFiniteNumber(rawHeader.Energy);
  const personalObj = isRecord(rawHeader.Personal) ? rawHeader.Personal : {};
  const maxHrHz = asFiniteNumber(personalObj.MaxHR);

  const hrZonesRaw = isRecord(rawHeader.HrZones) ? rawHeader.HrZones : {};
  const hrLowerLimitsHz: (number | null)[] = [
    null,
    asFiniteNumber(hrZonesRaw.Zone2LowerLimit),
    asFiniteNumber(hrZonesRaw.Zone3LowerLimit),
    asFiniteNumber(hrZonesRaw.Zone4LowerLimit),
    asFiniteNumber(hrZonesRaw.Zone5LowerLimit),
  ];
  const hrLowerLimitsBpm = hrLowerLimitsHz.map((hz) =>
    hz !== null ? hzToBpm(hz) : null
  );
  const hrZones: DeviceHrZone[] = ([1, 2, 3, 4, 5] as const).map((zone, i) => ({
    zone,
    durationSec: asFiniteNumber(hrZonesRaw[`Zone${zone}Duration`]) ?? 0,
    lowerLimitHz: hrLowerLimitsHz[i],
    lowerLimitBpm: hrLowerLimitsBpm[i],
    upperLimitBpm: i < 4 ? hrLowerLimitsBpm[i + 1] : null,
  }));

  const speedZonesRaw = isRecord(rawHeader.SpeedZones)
    ? rawHeader.SpeedZones
    : {};
  const speedZones: DeviceSpeedZone[] = ([1, 2, 3, 4, 5] as const).map(
    (zone) => {
      const lim = zone === 1
        ? null
        : asFiniteNumber(speedZonesRaw[`Zone${zone}LowerLimit`]);
      return {
        zone,
        durationSec: asFiniteNumber(speedZonesRaw[`Zone${zone}Duration`]) ?? 0,
        lowerLimitMps: lim,
        lowerLimitKmh: lim !== null ? msToKmh(lim) : null,
      };
    },
  );

  const powerZonesRaw = isRecord(rawHeader.PowerZones)
    ? rawHeader.PowerZones
    : {};
  const powerZones: DevicePowerZone[] = ([1, 2, 3, 4, 5] as const).map(
    (zone) => ({
      zone,
      durationSec: asFiniteNumber(powerZonesRaw[`Zone${zone}Duration`]) ?? 0,
      lowerLimitW: zone === 1
        ? null
        : asFiniteNumber(powerZonesRaw[`Zone${zone}LowerLimit`]),
    }),
  );

  const targetsRaw = isRecord(rawHeader.Targets) ? rawHeader.Targets : {};
  const settingsRaw = isRecord(rawHeader.Settings) ? rawHeader.Settings : {};
  const autoLapRaw = isRecord(settingsRaw.AutoLap) ? settingsRaw.AutoLap : {};
  const autoPauseRaw = isRecord(settingsRaw.AutoPause)
    ? settingsRaw.AutoPause
    : {};
  const footCalibRaw = isRecord(settingsRaw.FootPodAutoCalib)
    ? settingsRaw.FootPodAutoCalib
    : {};
  const dhGrade = isRecord(rawHeader.DownhillGrade)
    ? rawHeader.DownhillGrade
    : {};
  const dhSpeed = isRecord(rawHeader.DownhillSpeed)
    ? rawHeader.DownhillSpeed
    : {};
  const dhSpeedAvg = asFiniteNumber(dhSpeed.Avg);
  const dhSpeedMax = asFiniteNumber(dhSpeed.Max);

  const feelingRaw = rawHeader.Feeling;
  const feeling = typeof feelingRaw === "number" && Number.isFinite(feelingRaw)
    ? feelingRaw
    : normalizeOptionalText(feelingRaw);

  return {
    dateTime,
    startEpochMs,
    activityType,
    activityTypeKey: activityTypeKey(activityType),
    activity: normalizeOptionalText(rawHeader.Activity),
    moveType: normalizeOptionalText(rawHeader.MoveType),
    isSupervised: asBooleanOrNull(rawHeader.IsSupervised),
    deviceLocation: normalizeOptionalText(rawHeader.DeviceLocation),
    notes: normalizeOptionalText(rawHeader.Notes) ?? "",
    feeling,

    durationSec,
    pauseDurationSec,
    distanceM,
    distanceKm,
    altitudeMinM: asFiniteNumber(altObj.Min),
    altitudeMaxM: asFiniteNumber(altObj.Max),
    ascentM: asFiniteNumber(rawHeader.Ascent),
    descentM: asFiniteNumber(rawHeader.Descent),
    verticalSpeedMps: asFiniteNumber(rawHeader.VerticalSpeed),
    avgSpeedMps,
    avgSpeedKmh: avgSpeedMps !== null ? msToKmh(avgSpeedMps) : null,
    avgPaceMinPerKm: avgSpeedMps !== null ? msToMinPerKm(avgSpeedMps) : null,

    ascentTimeSec,
    descentTimeSec,
    pauseTimeSec: pauseDurationSec,
    levelTimeSec,

    energyJ,
    energyKj: energyJ !== null ? joulesToKj(energyJ) : null,
    energyKcal: energyJ !== null ? joulesToKcal(energyJ) : null,
    trainingLoadPeak:
      asFiniteNumber(rawHeader.TraingingLoadPeak) ??
      asFiniteNumber(rawHeader.TrainingLoadPeak),
    peakTrainingEffect: asFiniteNumber(rawHeader.PeakTrainingEffect),
    epoc: asFiniteNumber(rawHeader.EPOC),
    recoveryTimeSec: asFiniteNumber(rawHeader.RecoveryTime),
    personalMaxHrHz: maxHrHz,
    personalMaxHrBpm: maxHrHz !== null ? hzToBpm(maxHrHz) : null,
    maxVo2: asFiniteNumber(rawHeader.MAXVO2),
    fitnessAge: asFiniteNumber(rawHeader.FitnessAge),
    fitnessAgeClassification: normalizeOptionalText(
      rawHeader.FitnessAgeClassification,
    ),
    stepCount: asFiniteNumber(rawHeader.StepCount),
    stepCountSupervised: asFiniteNumber(rawHeader.StepCountSupervised),

    hrZones,
    speedZones,
    powerZones,
    targets: {
      distanceM: asFiniteNumber(targetsRaw.Distance),
      durationSec: asFiniteNumber(targetsRaw.Duration),
      heartRateZone: normalizeOptionalText(targetsRaw.HeartRateZone),
      powerZone: normalizeOptionalText(targetsRaw.PowerZone),
      speedZone: normalizeOptionalText(targetsRaw.SpeedZone),
    },
    settings: {
      altiBaroProfile: normalizeOptionalText(settingsRaw.AltiBaroProfile),
      autoLap: {
        enabled: asBooleanOrNull(autoLapRaw.Enabled),
        distanceM: asFiniteNumber(autoLapRaw.Distance),
        durationSec: asFiniteNumber(autoLapRaw.Duration),
      },
      autoPauseEnabled: asBooleanOrNull(autoPauseRaw.Enabled),
      enabledNavigationSystems: normalizeOptionalText(
        settingsRaw.EnabledNavigationSystems,
      ),
      fusedAltiUsed: asBooleanOrNull(settingsRaw.FusedAltiUsed),
      hrUsed: asBooleanOrNull(settingsRaw.HrUsed),
      bikePodUsed: asBooleanOrNull(settingsRaw.BikePodUsed),
      footPodUsed: asBooleanOrNull(settingsRaw.FootPodUsed),
      footPodAutoCalib: {
        used: asBooleanOrNull(footCalibRaw.Used),
        coeff: asFiniteNumber(footCalibRaw.Coeff),
      },
      powerPodUsed: asBooleanOrNull(settingsRaw.PowerPodUsed),
      sgeeEpoTimestamp: normalizeOptionalText(settingsRaw.SgeeEpoTimestamp),
    },
    downhill: {
      count: asFiniteNumber(rawHeader.DownhillCount),
      descentM: asFiniteNumber(rawHeader.DownhillDescent),
      distanceM: asFiniteNumber(rawHeader.DownhillDistance),
      durationSec: asFiniteNumber(rawHeader.DownhillDuration),
      gradeAvg: asFiniteNumber(dhGrade.Avg),
      gradeMax: asFiniteNumber(dhGrade.Max),
      maxDescentM: asFiniteNumber(rawHeader.DownhillMaxDescent),
      maxLengthM: asFiniteNumber(rawHeader.DownhillMaxLength),
      speedAvgMps: dhSpeedAvg,
      speedMaxMps: dhSpeedMax,
      speedAvgKmh: dhSpeedAvg !== null ? msToKmh(dhSpeedAvg) : null,
      speedMaxKmh: dhSpeedMax !== null ? msToKmh(dhSpeedMax) : null,
    },
    pool: {
      lengthM: asFiniteNumber(rawHeader.PoolLength),
      lengths: asFiniteNumber(rawHeader.PoolLengths),
    },
  };
};

const parseWindows = (
  rawWindows: unknown,
  startEpochMs: number,
): DeviceWindow[] => {
  if (!Array.isArray(rawWindows)) return [];
  const out: DeviceWindow[] = [];
  for (let i = 0; i < rawWindows.length; i++) {
    const entry = rawWindows[i];
    if (!isRecord(entry) || !isRecord(entry.Window)) continue;
    const w = entry.Window;
    const endIso = normalizeOptionalText(entry.TimeISO8601);
    const endEpochMs = parseTimestampMs(endIso);
    const durationSec = asFiniteNumber(w.Duration) ?? 0;
    const endSec =
      endEpochMs !== null && Number.isFinite(startEpochMs)
        ? Math.max(0, (endEpochMs - startEpochMs) / 1000)
        : durationSec;
    const startSec = Math.max(0, endSec - durationSec);
    const speed = extractFirstStatTriple(w.Speed);
    const cadence = extractFirstStatTriple(w.Cadence);
    const hr = extractFirstStatTriple(w.HR);
    const energyJ = asFiniteNumber(w.Energy);
    const swimStyleRaw = w.SwimStyle;
    const swimStyle =
      typeof swimStyleRaw === "number" && Number.isFinite(swimStyleRaw)
        ? swimStyleRaw
        : normalizeOptionalText(swimStyleRaw);

    out.push({
      index: out.length,
      type: normalizeOptionalText(w.Type) ?? "Window",
      activityId: asFiniteNumber(w.ActivityId),
      endTimeISO8601: endIso,
      endEpochMs,
      startSec,
      endSec,
      durationSec,
      distanceM: asFiniteNumber(w.Distance),
      distanceMaxM: asFiniteNumber(w.DistanceMax),
      ascentM: asFiniteNumber(w.Ascent),
      ascentTimeSec: asFiniteNumber(w.AscentTime),
      descentM: asFiniteNumber(w.Descent),
      descentMaxM: asFiniteNumber(w.DescentMax),
      descentTimeSec: asFiniteNumber(w.DescentTime),
      energyJ,
      energyKj: energyJ !== null ? joulesToKj(energyJ) : null,
      energyKcal: energyJ !== null ? joulesToKcal(energyJ) : null,
      recoveryTimeSec: asFiniteNumber(w.RecoveryTime),
      speed: {
        avgMps: speed.avg,
        maxMps: speed.max,
        minMps: speed.min,
        avgKmh: speed.avg !== null ? msToKmh(speed.avg) : null,
        maxKmh: speed.max !== null ? msToKmh(speed.max) : null,
        minKmh: speed.min !== null ? msToKmh(speed.min) : null,
        avgPaceMinPerKm: speed.avg !== null ? msToMinPerKm(speed.avg) : null,
      },
      altitude: extractFirstStatTriple(w.Altitude),
      verticalSpeed: extractFirstStatTriple(w.VerticalSpeed),
      cadence: {
        avgHz: cadence.avg,
        maxHz: cadence.max,
        minHz: cadence.min,
        avgSpm: cadence.avg !== null ? hzToSpm(cadence.avg) : null,
        maxSpm: cadence.max !== null ? hzToSpm(cadence.max) : null,
        minSpm: cadence.min !== null ? hzToSpm(cadence.min) : null,
      },
      hr: {
        avgHz: hr.avg,
        maxHz: hr.max,
        minHz: hr.min,
        avgBpm: hr.avg !== null ? hzToBpm(hr.avg) : null,
        maxBpm: hr.max !== null ? hzToBpm(hr.max) : null,
        minBpm: hr.min !== null ? hzToBpm(hr.min) : null,
      },
      power: extractFirstStatTriple(w.Power),
      temperature: extractFirstStatTriple(w.Temperature),
      downhillGrade: extractFirstStatTriple(w.DownhillGrade),
      strokeRate: extractFirstStatTriple(w.StrokeRate),
      strokes: extractFirstStatTriple(w.Strokes),
      swolf: extractFirstStatTriple(w.Swolf),
      swimStyle,
    });
  }
  return out;
};

const classifyEvent = (
  rawEvents: Record<string, unknown>[],
): {
  kind: WatchEventKind;
  lapType: string | null;
  activityType: number | null;
  customModeId: string | null;
  pauseState: boolean | null;
} => {
  let kind: WatchEventKind = "other";
  let lapType: string | null = null;
  let activityType: number | null = null;
  let customModeId: string | null = null;
  let pauseState: boolean | null = null;

  for (const ev of rawEvents) {
    if (isRecord(ev.Lap)) {
      kind = "lap";
      lapType = normalizeOptionalText(ev.Lap.Type);
    } else if (isRecord(ev.Activity)) {
      if (kind === "other") kind = "activity";
      activityType = asFiniteNumber(ev.Activity.ActivityType);
      customModeId = normalizeOptionalText(ev.Activity.CustomModeId);
    } else if (isRecord(ev.Pause)) {
      if (kind === "other") kind = "pause";
      pauseState = asBooleanOrNull(ev.Pause.State);
    }
  }

  return { kind, lapType, activityType, customModeId, pauseState };
};

const speedBucketForKmh = (kmh: number): SpeedHistogramBucketKey => {
  if (kmh < 15) return "lt15";
  if (kmh < 20) return "15_20";
  if (kmh < 25) return "20_25";
  if (kmh < 30) return "25_30";
  if (kmh < 40) return "30_40";
  return "gte40";
};

const buildSpeedHistogram = (motion: MotionSample[]): SpeedHistogramBin[] => {
  const defs: {
    key: SpeedHistogramBucketKey;
    minKmh: number;
    maxKmh: number | null;
  }[] = [
    { key: "lt15", minKmh: 0, maxKmh: 15 },
    { key: "15_20", minKmh: 15, maxKmh: 20 },
    { key: "20_25", minKmh: 20, maxKmh: 25 },
    { key: "25_30", minKmh: 25, maxKmh: 30 },
    { key: "30_40", minKmh: 30, maxKmh: 40 },
    { key: "gte40", minKmh: 40, maxKmh: null },
  ];

  const durations = new Map<SpeedHistogramBucketKey, number>();
  const counts = new Map<SpeedHistogramBucketKey, number>();
  for (const d of defs) {
    durations.set(d.key, 0);
    counts.set(d.key, 0);
  }

  let totalDuration = 0;
  for (let i = 0; i < motion.length; i++) {
    const sample = motion[i];
    if (sample.speedKmh === null || !Number.isFinite(sample.speedKmh)) continue;
    const key = speedBucketForKmh(sample.speedKmh);
    counts.set(key, (counts.get(key) ?? 0) + 1);

    let dt = 0;
    if (i + 1 < motion.length) {
      dt = Math.max(0, motion[i + 1].tSec - sample.tSec);
    } else if (i > 0) {
      dt = Math.max(0, sample.tSec - motion[i - 1].tSec);
    } else {
      dt = 1;
    }
    if (dt === 0) dt = 1;
    durations.set(key, (durations.get(key) ?? 0) + dt);
    totalDuration += dt;
  }

  return defs.map((d) => {
    const durationSec = durations.get(d.key) ?? 0;
    return {
      key: d.key,
      minKmh: d.minKmh,
      maxKmh: d.maxKmh,
      durationSec,
      sampleCount: counts.get(d.key) ?? 0,
      pct: totalDuration > 0 ? (durationSec / totalDuration) * 100 : 0,
    };
  });
};

const utf8ByteLength = (text: string): number =>
  new TextEncoder().encode(text).byteLength;

export const parseDeviceLogJson = (rawText: string): ParsedDeviceLog => {
  if (typeof rawText !== "string" || rawText.trim().length === 0) {
    throw new DeviceLogParseError("empty");
  }
  const byteLength = utf8ByteLength(rawText);
  if (byteLength > MAX_DEVICE_LOG_BYTES) {
    throw new DeviceLogParseError("too_large", {
      byteLength,
      maxBytes: MAX_DEVICE_LOG_BYTES,
    });
  }

  let root: unknown;
  try {
    root = JSON.parse(rawText);
  } catch {
    throw new DeviceLogParseError("invalid_json");
  }

  if (!isRecord(root)) {
    throw new DeviceLogParseError("not_object");
  }

  const deviceLog = root.DeviceLog;
  if (!isRecord(deviceLog)) {
    throw new DeviceLogParseError("missing_device_log");
  }

  const rawHeader = deviceLog.Header;
  if (!isRecord(rawHeader)) {
    throw new DeviceLogParseError("missing_header");
  }

  const rawSamples = deviceLog.Samples;
  if (!Array.isArray(rawSamples)) {
    throw new DeviceLogParseError("missing_samples");
  }

  // Determine start epoch ms from Header.DateTime, falling back to earliest sample timestamp.
  let startEpochMs = parseTimestampMs(normalizeOptionalText(rawHeader.DateTime));
  if (startEpochMs === null) {
    let minMs = Infinity;
    for (const s of rawSamples) {
      if (!isRecord(s)) continue;
      const ms = parseTimestampMs(normalizeOptionalText(s.TimeISO8601));
      if (ms !== null && ms < minMs) minMs = ms;
    }
    startEpochMs = Number.isFinite(minMs) ? minMs : 0;
  }

  const device = parseDeviceInfo(deviceLog.Device, rawHeader.Device);
  const header = parseHeader(rawHeader, startEpochMs);
  const windows = parseWindows(deviceLog.Windows, startEpochMs);

  const gps: GpsSample[] = [];
  const gnss: GnssSample[] = [];
  const motion: MotionSample[] = [];
  const battery: BatterySample[] = [];
  const events: EventSample[] = [];

  for (const raw of rawSamples) {
    if (!isRecord(raw)) continue;
    const timeISO8601 = normalizeOptionalText(raw.TimeISO8601);
    if (!timeISO8601) continue;
    const epochMs = parseTimestampMs(timeISO8601);
    if (epochMs === null) continue;
    const tSec = Math.max(0, (epochMs - startEpochMs) / 1000);

    if (Array.isArray(raw.Events)) {
      const rawEvents = raw.Events.filter(isRecord);
      const info = classifyEvent(rawEvents);
      events.push({
        tSec,
        epochMs,
        timeISO8601,
        kind: info.kind,
        lapType: info.lapType,
        activityType: info.activityType,
        customModeId: info.customModeId,
        pauseState: info.pauseState,
        rawEvents,
      });
    }

    const latRad = asFiniteNumber(raw.Latitude);
    const lonRad = asFiniteNumber(raw.Longitude);
    if (latRad !== null && lonRad !== null) {
      gps.push({
        tSec,
        epochMs,
        timeISO8601,
        utcISO8601: normalizeOptionalText(raw.UTC),
        latDeg: radiansToDegrees(latRad),
        lonDeg: radiansToDegrees(lonRad),
        gpsAltitudeM: asFiniteNumber(raw.GPSAltitude),
      });
    }

    if (
      "EHPE" in raw ||
      "EVPE" in raw ||
      "NumberOfSatellites" in raw ||
      "Satellite5BestSNR" in raw
    ) {
      gnss.push({
        tSec,
        epochMs,
        timeISO8601,
        ehpeM: asFiniteNumber(raw.EHPE),
        evpeM: asFiniteNumber(raw.EVPE),
        satellites: asFiniteNumber(raw.NumberOfSatellites),
        snr5Best: asFiniteNumber(raw.Satellite5BestSNR),
      });
    }

    if (
      "Altitude" in raw ||
      "Speed" in raw ||
      "Distance" in raw ||
      "Cadence" in raw ||
      "VerticalSpeed" in raw ||
      "HR" in raw ||
      "Power" in raw ||
      "Temperature" in raw ||
      "AbsPressure" in raw ||
      "SeaLevelPressure" in raw
    ) {
      const speedMps = asFiniteNumber(raw.Speed);
      const distanceM = asFiniteNumber(raw.Distance);
      const cadenceHz = asFiniteNumber(raw.Cadence);
      const hrHz = asFiniteNumber(raw.HR);
      motion.push({
        tSec,
        epochMs,
        timeISO8601,
        altitudeM: asFiniteNumber(raw.Altitude),
        speedMps,
        speedKmh: speedMps !== null ? msToKmh(speedMps) : null,
        paceMinPerKm: speedMps !== null ? msToMinPerKm(speedMps) : null,
        distanceM,
        distanceKm: distanceM !== null ? distanceM / 1000 : null,
        cadenceHz,
        cadenceSpm: cadenceHz !== null ? hzToSpm(cadenceHz) : null,
        verticalSpeedMps: asFiniteNumber(raw.VerticalSpeed),
        absPressure: asFiniteNumber(raw.AbsPressure),
        seaLevelPressure: asFiniteNumber(raw.SeaLevelPressure),
        powerW: asFiniteNumber(raw.Power),
        temperature: asFiniteNumber(raw.Temperature),
        hrHz,
        hrBpm: hrHz !== null ? hzToBpm(hrHz) : null,
      });
    }

    if (
      "BatteryCharge" in raw ||
      "BatteryCurrent" in raw ||
      "BatteryVoltage" in raw
    ) {
      const chargeRatio = asFiniteNumber(raw.BatteryCharge);
      const currentA = asFiniteNumber(raw.BatteryCurrent);
      battery.push({
        tSec,
        epochMs,
        timeISO8601,
        chargeRatio,
        chargePct: chargeRatio !== null ? chargeRatio * 100 : null,
        currentA,
        currentMa: currentA !== null ? currentA * 1000 : null,
        voltageV: asFiniteNumber(raw.BatteryVoltage),
      });
    }
  }

  const byTime = (a: { epochMs: number }, b: { epochMs: number }) =>
    a.epochMs - b.epochMs;
  gps.sort(byTime);
  gnss.sort(byTime);
  motion.sort(byTime);
  battery.sort(byTime);
  events.sort(byTime);

  const totalSamples =
    gps.length + gnss.length + motion.length + battery.length + events.length;

  if (
    totalSamples === 0 &&
    header.durationSec <= 0 &&
    header.distanceM <= 0
  ) {
    throw new DeviceLogParseError("unusable_empty");
  }

  const maxSampleSec = Math.max(
    gps.at(-1)?.tSec ?? 0,
    gnss.at(-1)?.tSec ?? 0,
    motion.at(-1)?.tSec ?? 0,
    battery.at(-1)?.tSec ?? 0,
    events.at(-1)?.tSec ?? 0,
    windows.reduce((m, w) => Math.max(m, w.endSec), 0),
  );
  const durationSec = Math.max(header.durationSec, maxSampleSec);

  const channelAvailability: ChannelAvailability = {
    hasGps: gps.length > 0,
    hasGnss: gnss.length > 0,
    hasMotion: motion.length > 0,
    hasBattery: battery.length > 0,
    hasEvents: events.length > 0,
    hasHr: motion.some((m) => m.hrHz !== null),
    hasPower: motion.some((m) => m.powerW !== null),
    hasTemperature: motion.some((m) => m.temperature !== null),
    hasAbsPressure: motion.some((m) => m.absPressure !== null),
    hasSeaLevelPressure: motion.some((m) => m.seaLevelPressure !== null),
    totalSamples,
  };

  return {
    device,
    header,
    windows,
    samples: { gps, gnss, motion, battery, events },
    speedHistogram: buildSpeedHistogram(motion),
    channelAvailability,
    durationSec,
  };
};

export type ParseDeviceLogResult =
  | { ok: true; data: ParsedDeviceLog }
  | { ok: false; error: DeviceLogParseError };

export const tryParseDeviceLogJson = (
  rawText: string,
): ParseDeviceLogResult => {
  try {
    return { ok: true, data: parseDeviceLogJson(rawText) };
  } catch (err) {
    if (err instanceof DeviceLogParseError) {
      return { ok: false, error: err };
    }
    return { ok: false, error: new DeviceLogParseError("invalid_json") };
  }
};

export interface SampledTelemetry {
  tSec: number;
  gps: {
    latDeg: number | null;
    lonDeg: number | null;
    gpsAltitudeM: number | null;
    sampleIndex: number | null;
  };
  gnss: {
    ehpeM: number | null;
    evpeM: number | null;
    satellites: number | null;
    snr5Best: number | null;
    sampleIndex: number | null;
  };
  motion: {
    altitudeM: number | null;
    speedMps: number | null;
    speedKmh: number | null;
    paceMinPerKm: number | null;
    distanceM: number | null;
    distanceKm: number | null;
    cadenceHz: number | null;
    cadenceSpm: number | null;
    verticalSpeedMps: number | null;
    hrHz: number | null;
    hrBpm: number | null;
    powerW: number | null;
    temperature: number | null;
    absPressure: number | null;
    seaLevelPressure: number | null;
    sampleIndex: number | null;
  };
  battery: {
    chargeRatio: number | null;
    chargePct: number | null;
    currentA: number | null;
    currentMa: number | null;
    voltageV: number | null;
    sampleIndex: number | null;
  };
  events: {
    latest: EventSample | null;
    nearest: EventSample | null;
    recent: EventSample[];
  };
  activeWindows: DeviceWindow[];
}

interface BracketResult<T> {
  prevIdx: number;
  nextIdx: number;
  prev: T;
  next: T;
  alpha: number;
  nearestIdx: number;
}

const findBracket = <T extends { tSec: number }>(
  arr: readonly T[],
  tSec: number,
): BracketResult<T> | null => {
  const n = arr.length;
  if (n === 0) return null;
  if (tSec <= arr[0].tSec) {
    return {
      prevIdx: 0,
      nextIdx: 0,
      prev: arr[0],
      next: arr[0],
      alpha: 0,
      nearestIdx: 0,
    };
  }
  if (tSec >= arr[n - 1].tSec) {
    const last = n - 1;
    return {
      prevIdx: last,
      nextIdx: last,
      prev: arr[last],
      next: arr[last],
      alpha: 0,
      nearestIdx: last,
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
  const span = next.tSec - prev.tSec;
  const alpha = span > 0 ? (tSec - prev.tSec) / span : 0;
  const nearestIdx =
    Math.abs(tSec - prev.tSec) <= Math.abs(next.tSec - tSec) ? lo : hi;

  return { prevIdx: lo, nextIdx: hi, prev, next, alpha, nearestIdx };
};

const lerpNullable = (
  a: number | null,
  b: number | null,
  alpha: number,
): number | null => {
  if (a !== null && b !== null) return a + (b - a) * alpha;
  if (alpha < 0.5) return a ?? b;
  return b ?? a;
};

export const sampleAtTime = (
  parsed: ParsedDeviceLog,
  tSecInput: number,
): SampledTelemetry => {
  const tSec = Math.max(
    0,
    Math.min(
      parsed.durationSec,
      Number.isFinite(tSecInput) ? tSecInput : 0,
    ),
  );

  const gpsBracket = findBracket(parsed.samples.gps, tSec);
  const gnssBracket = findBracket(parsed.samples.gnss, tSec);
  const motionBracket = findBracket(parsed.samples.motion, tSec);
  const batteryBracket = findBracket(parsed.samples.battery, tSec);

  const eventsArr = parsed.samples.events;
  const eventBracket = findBracket(eventsArr, tSec);
  let latestEvent: EventSample | null = null;
  let recentEvents: EventSample[] = [];
  if (eventBracket !== null) {
    // Advance past any identical-timestamp events at prevIdx.
    let endIdx = eventBracket.prevIdx;
    if (eventsArr[0].tSec <= tSec) {
      while (
        endIdx + 1 < eventsArr.length &&
        eventsArr[endIdx + 1].tSec <= tSec
      ) {
        endIdx++;
      }
      latestEvent = eventsArr[endIdx];
      recentEvents = eventsArr.slice(Math.max(0, endIdx - 4), endIdx + 1);
    }
  }

  const gps = gpsBracket
    ? {
        latDeg: lerpNullable(
          gpsBracket.prev.latDeg,
          gpsBracket.next.latDeg,
          gpsBracket.alpha,
        ),
        lonDeg: lerpNullable(
          gpsBracket.prev.lonDeg,
          gpsBracket.next.lonDeg,
          gpsBracket.alpha,
        ),
        gpsAltitudeM: lerpNullable(
          gpsBracket.prev.gpsAltitudeM,
          gpsBracket.next.gpsAltitudeM,
          gpsBracket.alpha,
        ),
        sampleIndex: gpsBracket.nearestIdx,
      }
    : { latDeg: null, lonDeg: null, gpsAltitudeM: null, sampleIndex: null };

  const gnss = gnssBracket
    ? {
        ehpeM: lerpNullable(
          gnssBracket.prev.ehpeM,
          gnssBracket.next.ehpeM,
          gnssBracket.alpha,
        ),
        evpeM: lerpNullable(
          gnssBracket.prev.evpeM,
          gnssBracket.next.evpeM,
          gnssBracket.alpha,
        ),
        satellites: (() => {
          const v = lerpNullable(
            gnssBracket.prev.satellites,
            gnssBracket.next.satellites,
            gnssBracket.alpha,
          );
          return v !== null ? Math.round(v) : null;
        })(),
        snr5Best: lerpNullable(
          gnssBracket.prev.snr5Best,
          gnssBracket.next.snr5Best,
          gnssBracket.alpha,
        ),
        sampleIndex: gnssBracket.nearestIdx,
      }
    : {
        ehpeM: null,
        evpeM: null,
        satellites: null,
        snr5Best: null,
        sampleIndex: null,
      };

  const motion = motionBracket
    ? (() => {
        const speedMps = lerpNullable(
          motionBracket.prev.speedMps,
          motionBracket.next.speedMps,
          motionBracket.alpha,
        );
        const distanceM = lerpNullable(
          motionBracket.prev.distanceM,
          motionBracket.next.distanceM,
          motionBracket.alpha,
        );
        const cadenceHz = lerpNullable(
          motionBracket.prev.cadenceHz,
          motionBracket.next.cadenceHz,
          motionBracket.alpha,
        );
        const hrHz = lerpNullable(
          motionBracket.prev.hrHz,
          motionBracket.next.hrHz,
          motionBracket.alpha,
        );
        return {
          altitudeM: lerpNullable(
            motionBracket.prev.altitudeM,
            motionBracket.next.altitudeM,
            motionBracket.alpha,
          ),
          speedMps,
          speedKmh: speedMps !== null ? msToKmh(speedMps) : null,
          paceMinPerKm: speedMps !== null ? msToMinPerKm(speedMps) : null,
          distanceM,
          distanceKm: distanceM !== null ? distanceM / 1000 : null,
          cadenceHz,
          cadenceSpm: cadenceHz !== null ? hzToSpm(cadenceHz) : null,
          verticalSpeedMps: lerpNullable(
            motionBracket.prev.verticalSpeedMps,
            motionBracket.next.verticalSpeedMps,
            motionBracket.alpha,
          ),
          hrHz,
          hrBpm: hrHz !== null ? hzToBpm(hrHz) : null,
          powerW: lerpNullable(
            motionBracket.prev.powerW,
            motionBracket.next.powerW,
            motionBracket.alpha,
          ),
          temperature: lerpNullable(
            motionBracket.prev.temperature,
            motionBracket.next.temperature,
            motionBracket.alpha,
          ),
          absPressure: lerpNullable(
            motionBracket.prev.absPressure,
            motionBracket.next.absPressure,
            motionBracket.alpha,
          ),
          seaLevelPressure: lerpNullable(
            motionBracket.prev.seaLevelPressure,
            motionBracket.next.seaLevelPressure,
            motionBracket.alpha,
          ),
          sampleIndex: motionBracket.nearestIdx,
        };
      })()
    : {
        altitudeM: null,
        speedMps: null,
        speedKmh: null,
        paceMinPerKm: null,
        distanceM: null,
        distanceKm: null,
        cadenceHz: null,
        cadenceSpm: null,
        verticalSpeedMps: null,
        hrHz: null,
        hrBpm: null,
        powerW: null,
        temperature: null,
        absPressure: null,
        seaLevelPressure: null,
        sampleIndex: null,
      };

  const battery = batteryBracket
    ? (() => {
        const chargeRatio = lerpNullable(
          batteryBracket.prev.chargeRatio,
          batteryBracket.next.chargeRatio,
          batteryBracket.alpha,
        );
        const currentA = lerpNullable(
          batteryBracket.prev.currentA,
          batteryBracket.next.currentA,
          batteryBracket.alpha,
        );
        return {
          chargeRatio,
          chargePct: chargeRatio !== null ? chargeRatio * 100 : null,
          currentA,
          currentMa: currentA !== null ? currentA * 1000 : null,
          voltageV: lerpNullable(
            batteryBracket.prev.voltageV,
            batteryBracket.next.voltageV,
            batteryBracket.alpha,
          ),
          sampleIndex: batteryBracket.nearestIdx,
        };
      })()
    : {
        chargeRatio: null,
        chargePct: null,
        currentA: null,
        currentMa: null,
        voltageV: null,
        sampleIndex: null,
      };

  const activeWindows = parsed.windows.filter(
    (w) => tSec >= w.startSec && tSec <= w.endSec,
  );

  return {
    tSec,
    gps,
    gnss,
    motion,
    battery,
    events: {
      latest: latestEvent,
      nearest: eventBracket ? eventsArr[eventBracket.nearestIdx] : null,
      recent: recentEvents,
    },
    activeWindows,
  };
};

export interface RacePassInput {
  id?: string;
  name: string;
  role?: string;
  km?: number;
  elapsed?: string | null;
  pass?: {
    timer?: string;
    tag?: string;
    ns?: string;
    z?: string;
  };
}

export interface RaceTimesInput {
  status?: string | null;
  start?: string | null;
  finish?: string | null;
  used?: string | null;
  passes?: RacePassInput[];
}

export interface AlignWatchOptions {
  hideUnpairedIdeal?: boolean;
  hideRaceClocks?: boolean;
}

export interface AlignedRaceMarker {
  kind: "start" | "pass" | "finish";
  label: string;
  tSec: number;
  epochMs: number;
  iso: string | null;
  km: number | null;
  elapsed: string | null;
  latDeg: number | null;
  lonDeg: number | null;
}

export interface WatchRaceAlignment {
  hidden: boolean;
  overlaps: boolean;
  watchStartEpochMs: number;
  watchEndEpochMs: number;
  offsetFromOfficialStartSec: number | null;
  startMarker: AlignedRaceMarker | null;
  finishMarker: AlignedRaceMarker | null;
  passMarkers: AlignedRaceMarker[];
  markers: AlignedRaceMarker[];
}

export const alignWatchToRace = (
  parsed: ParsedDeviceLog,
  raceTimes: RaceTimesInput | null | undefined,
  opts?: AlignWatchOptions,
): WatchRaceAlignment => {
  const watchStartEpochMs = parsed.header.startEpochMs;
  const watchEndEpochMs = watchStartEpochMs + parsed.durationSec * 1000;

  if (
    !raceTimes ||
    opts?.hideUnpairedIdeal === true ||
    opts?.hideRaceClocks === true ||
    raceTimes.status === "DNS"
  ) {
    return {
      hidden: Boolean(opts?.hideUnpairedIdeal || opts?.hideRaceClocks),
      overlaps: false,
      watchStartEpochMs,
      watchEndEpochMs,
      offsetFromOfficialStartSec: null,
      startMarker: null,
      finishMarker: null,
      passMarkers: [],
      markers: [],
    };
  }

  const buildMarker = (
    kind: "start" | "pass" | "finish",
    label: string,
    epochMs: number | null,
    iso: string | null,
    km: number | null,
    elapsed: string | null,
  ): AlignedRaceMarker | null => {
    if (epochMs === null) return null;
    const tSec = (epochMs - watchStartEpochMs) / 1000;
    if (tSec < 0 || tSec > parsed.durationSec) return null;
    const sampled = parsed.channelAvailability.hasGps
      ? sampleAtTime(parsed, tSec)
      : null;
    return {
      kind,
      label,
      tSec,
      epochMs,
      iso,
      km,
      elapsed,
      latDeg: sampled?.gps.latDeg ?? null,
      lonDeg: sampled?.gps.lonDeg ?? null,
    };
  };

  const officialStartMs = parseTimestampMs(raceTimes.start);
  const officialFinishMs = parseTimestampMs(raceTimes.finish);
  const offsetFromOfficialStartSec =
    officialStartMs !== null ? (watchStartEpochMs - officialStartMs) / 1000 : null;

  const startMarker = buildMarker(
    "start",
    "Start",
    officialStartMs,
    raceTimes.start ?? null,
    0,
    "PT0S",
  );

  const finishMarker = buildMarker(
    "finish",
    "Finish",
    officialFinishMs,
    raceTimes.finish ?? null,
    null,
    raceTimes.used ?? null,
  );

  const passMarkers: AlignedRaceMarker[] = [];
  let hasFinishPass = false;
  for (const p of raceTimes.passes ?? []) {
    const passEpochMs =
      parseNsToEpochMs(p.pass?.ns) ?? parseTimestampMs(p.pass?.z);
    const marker = buildMarker(
      "pass",
      p.name,
      passEpochMs,
      p.pass?.z ?? null,
      typeof p.km === "number" ? p.km : null,
      p.elapsed ?? null,
    );
    if (marker) {
      passMarkers.push(marker);
      if (
        p.role === "finish" ||
        (finishMarker !== null &&
          Math.abs(marker.tSec - finishMarker.tSec) <= 0.05)
      ) {
        hasFinishPass = true;
      }
    }
  }

  const markers: AlignedRaceMarker[] = [
    ...(startMarker ? [startMarker] : []),
    ...passMarkers,
    ...(finishMarker && !hasFinishPass ? [finishMarker] : []),
  ].sort((a, b) => a.tSec - b.tSec);

  const raceSpanOverlaps =
    officialStartMs !== null &&
    officialFinishMs !== null &&
    officialStartMs <= watchEndEpochMs &&
    officialFinishMs >= watchStartEpochMs;

  return {
    hidden: false,
    overlaps: markers.length > 0 || raceSpanOverlaps,
    watchStartEpochMs,
    watchEndEpochMs,
    offsetFromOfficialStartSec,
    startMarker,
    finishMarker,
    passMarkers,
    markers,
  };
};
