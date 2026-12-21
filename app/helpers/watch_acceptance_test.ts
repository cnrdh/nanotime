import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { routes } from "../routing/routes.ts";
import {
  alignWatchToRace,
  msToMinPerKm,
  parseDeviceLogJson,
  sampleAtTime,
} from "./device_log.ts";
import {
  clearFallbackWatchLogs,
  deleteWatchLog,
  getWatchLog,
  hasWatchLog,
  saveWatchLog,
} from "./device_log_store.ts";
import {
  buildGpsColoredSegments,
  buildTimeSeriesPaths,
  computeNumericDomain,
  computeTicks,
  downsampleNullableSeries,
  filterWindowsByTab,
  findNearestGpsTimeAtPoint,
  projectGpsTrack,
} from "./watch_charts.ts";
import {
  computeWatchPerformance,
  type PerformanceCurveSeries,
  prefersPaceUnit,
  samplePerformanceAtTime,
} from "./watch_performance.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const sampleJsonPath = resolve(repoRoot, "_tmp/6b25c198ea36ca56db84d80b.json");

const matchRoute = (pathname: string) => {
  const url = new URL(`https://nanotime.app${pathname}`);
  for (const spec of routes) {
    const match = spec.matcher.exec(url);
    if (match) {
      return { element: spec.element, groups: match.pathname.groups };
    }
  }
  return null;
};

const makeFullAcceptanceFixture = (): string =>
  JSON.stringify({
    DeviceLog: {
      Device: {
        Name: "Lima",
        SerialNumber: "204210003935",
        Info: {
          HW: "K26NC",
          SW: "2.20.30",
          BatteryDesignCapacity: 1090.8,
          BatteryFullCapacity: 957.6,
        },
      },
      Header: {
        Activity: "null",
        ActivityType: 22,
        Altitude: { Min: 176.4, Max: 257.1 },
        Ascent: 159.1,
        AscentTime: 958,
        DateTime: "2026-12-18T15:00:51.336+01:00",
        Descent: 160.1,
        DescentTime: 464,
        DeviceLocation: "Unspecified",
        Distance: 10063,
        DownhillCount: null,
        DownhillDescent: null,
        DownhillDistance: null,
        DownhillDuration: null,
        DownhillGrade: { Avg: null, Max: null },
        DownhillMaxDescent: null,
        DownhillMaxLength: null,
        DownhillSpeed: { Avg: null, Max: null },
        Duration: 1571.824,
        EPOC: 0,
        Energy: 139420.4,
        Feeling: null,
        FitnessAge: null,
        FitnessAgeClassification: "NotAvailable",
        HrZones: {
          Zone1Duration: 0,
          Zone2Duration: 0,
          Zone2LowerLimit: 2.601,
          Zone3Duration: 0,
          Zone3LowerLimit: 2.884,
          Zone4Duration: 0,
          Zone4LowerLimit: 3.051,
          Zone5Duration: 0,
          Zone5LowerLimit: 3.217,
        },
        IsSupervised: false,
        MAXVO2: null,
        MoveType: null,
        Notes: "",
        PauseDuration: 0.13,
        PeakTrainingEffect: 1,
        Personal: { MaxHR: 3.467 },
        PoolLength: 25,
        PoolLengths: 0,
        PowerZones: {
          Zone1Duration: 0,
          Zone2Duration: 0,
          Zone2LowerLimit: null,
          Zone3Duration: 0,
          Zone3LowerLimit: null,
          Zone4Duration: 0,
          Zone4LowerLimit: null,
          Zone5Duration: 0,
          Zone5LowerLimit: null,
        },
        RecoveryTime: 0,
        Settings: {
          AltiBaroProfile: "Altitude",
          AutoLap: { Distance: 1000, Duration: null, Enabled: true },
          AutoPause: { Enabled: false },
          BikePodUsed: false,
          EnabledNavigationSystems: "GPS",
          FootPodAutoCalib: { Coeff: 1, Used: false },
          FootPodUsed: false,
          FusedAltiUsed: true,
          HrUsed: true,
          PowerPodUsed: false,
          SgeeEpoTimestamp: "2026-12-18T00:00:00.000+00:00",
        },
        SpeedZones: {
          Zone1Duration: 0,
          Zone2Duration: 0,
          Zone2LowerLimit: null,
          Zone3Duration: 0,
          Zone3LowerLimit: null,
          Zone4Duration: 0,
          Zone4LowerLimit: null,
          Zone5Duration: 0,
          Zone5LowerLimit: null,
        },
        StepCount: 2,
        StepCountSupervised: null,
        Targets: {
          Distance: null,
          Duration: null,
          HeartRateZone: null,
          PowerZone: null,
          SpeedZone: null,
        },
        TraingingLoadPeak: 31.4,
        VerticalSpeed: -0.001,
      },
      Windows: [
        {
          TimeISO8601: "2026-12-18T15:03:20.000+01:00",
          Window: {
            ActivityId: 1,
            Type: "Autolap",
            Duration: 148.664,
            Distance: 1000,
            DistanceMax: 1000,
            Ascent: 30,
            AscentTime: 90,
            Descent: 10,
            DescentMax: 10,
            DescentTime: 40,
            Energy: 15000,
            RecoveryTime: 0,
            Speed: [{ Avg: 6.7, Max: 9.5, Min: 4.1 }],
            Altitude: [{ Avg: 210, Max: 235, Min: 185 }],
            VerticalSpeed: [{ Avg: 0.12, Max: 0.38, Min: -0.4 }],
            Cadence: [{ Avg: 2.2, Max: 3.1, Min: 0 }],
            HR: [{ Avg: null, Max: null, Min: null }],
            Power: [{ Avg: null, Max: null, Min: null }],
            Temperature: [{ Avg: null, Max: null, Min: null }],
            DownhillGrade: [{ Avg: null, Max: null, Min: null }],
            StrokeRate: [{ Avg: null, Max: null, Min: null }],
            Strokes: [{ Avg: null, Max: null, Min: null }],
            Swolf: [{ Avg: null, Max: null, Min: null }],
            SwimStyle: null,
          },
        },
        {
          TimeISO8601: "2026-12-18T15:14:00.000+01:00",
          Window: {
            ActivityId: 1,
            Type: "Lap",
            Duration: 788.664,
            Distance: 5001,
            Ascent: 80,
            Descent: 80,
            Speed: [{ Avg: 6.34, Max: 11.2, Min: 3.2 }],
            Altitude: [{ Avg: 215, Max: 257, Min: 177 }],
          },
        },
        {
          TimeISO8601: "2026-12-18T15:27:03.160+01:00",
          Window: {
            ActivityId: 1,
            Type: "Activity",
            Duration: 1571.824,
            Distance: 10063,
          },
        },
      ],
      Samples: [
        {
          TimeISO8601: "2026-12-18T15:00:51.336+01:00",
          Events: [
            { ArrayBegin: 0, Activity: { ActivityType: 22, CustomModeId: "1" } },
          ],
        },
        {
          TimeISO8601: "2026-12-18T15:00:52.000+01:00",
          UTC: "2026-12-18T14:00:52.000+00:00",
          Latitude: 1.10615,
          Longitude: 0.17996,
          GPSAltitude: 192.4,
        },
        {
          TimeISO8601: "2026-12-18T15:00:52.000+01:00",
          EHPE: 8.5,
          EVPE: 12.1,
          NumberOfSatellites: 10,
          Satellite5BestSNR: 29.4,
        },
        {
          TimeISO8601: "2026-12-18T15:00:52.000+01:00",
          Altitude: 191.8,
          Speed: 5.5,
          Distance: 12,
          Cadence: 2.1,
          VerticalSpeed: 0.15,
          HR: 2.8,
          Power: 260,
          Temperature: -2.4,
          AbsPressure: 988.2,
          SeaLevelPressure: 1012.4,
        },
        {
          TimeISO8601: "2026-12-18T15:00:52.000+01:00",
          BatteryCharge: 0.5,
          BatteryCurrent: -0.028,
          BatteryVoltage: 3.79,
        },
        {
          TimeISO8601: "2026-12-18T15:14:00.000+01:00",
          Events: [{ ArrayBegin: 0, Lap: { Type: "Manual" } }],
        },
        {
          TimeISO8601: "2026-12-18T15:14:00.000+01:00",
          UTC: "2026-12-18T14:14:00.000+00:00",
          Latitude: 1.10655,
          Longitude: 0.18065,
          GPSAltitude: 242.1,
        },
        {
          TimeISO8601: "2026-12-18T15:14:00.000+01:00",
          EHPE: 6.2,
          EVPE: 9.8,
          NumberOfSatellites: 11,
          Satellite5BestSNR: 32.1,
        },
        {
          TimeISO8601: "2026-12-18T15:14:00.000+01:00",
          Altitude: 241.5,
          Speed: 7.4,
          Distance: 5001,
          Cadence: 2.5,
          VerticalSpeed: -0.2,
          HR: 3.05,
          Power: 295,
          Temperature: -2.1,
          AbsPressure: 982.4,
          SeaLevelPressure: 1012.6,
        },
        {
          TimeISO8601: "2026-12-18T15:27:03.160+01:00",
          UTC: "2026-12-18T14:27:03.160+00:00",
          Latitude: 1.10622,
          Longitude: 0.18005,
          GPSAltitude: 194.2,
        },
        {
          TimeISO8601: "2026-12-18T15:27:03.160+01:00",
          Altitude: 193.6,
          Speed: 6.9,
          Distance: 10063,
          Cadence: 2.4,
          VerticalSpeed: 0.0,
        },
        {
          TimeISO8601: "2026-12-18T15:27:03.160+01:00",
          BatteryCharge: 0.47,
          BatteryCurrent: -0.022,
          BatteryVoltage: 3.74,
        },
        {
          TimeISO8601: "2026-12-18T15:27:03.160+01:00",
          Events: [{ ArrayBegin: 0, Lap: { Type: "Stop" } }],
        },
      ],
    },
  });

const makeFullRunningPaceFixture = (): string => {
  const baseMs = Date.parse("2026-12-19T09:00:00.000Z");
  const dur = 180;
  const step = 2;
  const samples: Record<string, unknown>[] = [];
  let dist = 0;

  for (let t = 0; t <= dur; t += step) {
    const iso = new Date(baseMs + t * 1000).toISOString();
    // Include an ultra-slow walk/stop spike at t=90..94 (0.2 m/s -> 83.3 min/km)
    // and fast downhill/flat running at t=20..30 (4.8 m/s -> 3:28 min/km)
    let speedMps = 3.6;
    if (t >= 20 && t <= 30) speedMps = 4.8;
    else if (t >= 90 && t <= 94) speedMps = 0.2;
    else if (t >= 120 && t <= 140) speedMps = 2.8;
    if (t > 0) dist += speedMps * step;

    const alt = 120 + 18 * Math.sin((t / dur) * Math.PI * 2);
    const prevAlt =
      t === 0 ? alt : 120 + 18 * Math.sin(((t - step) / dur) * Math.PI * 2);
    const vs = (alt - prevAlt) / step;
    const hrHz = (t < dur / 2 ? 148 : 168) / 60;

    samples.push({
      TimeISO8601: iso,
      Altitude: alt,
      Speed: speedMps,
      Distance: dist,
      Cadence: speedMps > 0.5 ? 1.5 : 0.2,
      VerticalSpeed: vs,
      HR: hrHz,
      Power: 290,
      Temperature: 4.5,
      AbsPressure: 1002.1,
      SeaLevelPressure: 1014.2,
    });
    if (t % 10 === 0) {
      samples.push({
        TimeISO8601: iso,
        Latitude: (59.9 + t * 2e-5) * (Math.PI / 180),
        Longitude: (10.7 + t * 2e-5) * (Math.PI / 180),
        GPSAltitude: alt + 0.5,
      });
    }
  }

  return JSON.stringify({
    DeviceLog: {
      Device: {
        Name: "Lima",
        SerialNumber: "204210009999",
        Info: { HW: "K26NC", SW: "2.20.30" },
      },
      Header: {
        Activity: "Running",
        ActivityType: 3,
        Altitude: { Min: 102, Max: 138 },
        Ascent: 36,
        Descent: 36,
        DateTime: new Date(baseMs).toISOString(),
        Distance: dist,
        Duration: dur,
        HrZones: {
          Zone1Duration: 0,
          Zone2Duration: 0,
          Zone2LowerLimit: 2.3,
          Zone3Duration: 0,
          Zone3LowerLimit: 2.5,
          Zone4Duration: 0,
          Zone4LowerLimit: 2.7,
          Zone5Duration: 0,
          Zone5LowerLimit: 2.9,
        },
        Personal: { MaxHR: 3.25 },
        Settings: {
          AutoLap: { Distance: 300, Duration: null, Enabled: true },
          HrUsed: true,
          PowerPodUsed: true,
        },
      },
      Windows: [
        {
          TimeISO8601: new Date(baseMs + 90_000).toISOString(),
          Window: {
            ActivityId: 1,
            Type: "Autolap",
            Duration: 90,
            Distance: dist / 2,
            Ascent: 18,
            Descent: 0,
            Speed: [{ Avg: 3.8, Max: 4.8, Min: 0.2 }],
          },
        },
        {
          TimeISO8601: new Date(baseMs + 180_000).toISOString(),
          Window: {
            ActivityId: 1,
            Type: "Autolap",
            Duration: 90,
            Distance: dist / 2,
            Ascent: 18,
            Descent: 36,
            Speed: [{ Avg: 3.2, Max: 3.6, Min: 0.2 }],
          },
        },
        {
          TimeISO8601: new Date(baseMs + 180_000).toISOString(),
          Window: {
            ActivityId: 1,
            Type: "Lap",
            Duration: 180,
            Distance: dist,
          },
        },
        {
          TimeISO8601: new Date(baseMs + 180_000).toISOString(),
          Window: {
            ActivityId: 1,
            Type: "Activity",
            Duration: 180,
            Distance: dist,
          },
        },
      ],
      Samples: samples,
    },
  });
};

const clampNum = (value: number, min: number, max: number): number =>
  value < min ? min : value > max ? max : value;

const negatedPaceValue = (
  paceMinPerKm: number | null | undefined,
): number | null => {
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
) => {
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

const assertFiniteSvgPath = (path: string, label: string): void => {
  assert.ok(path.length > 0, `${label} SVG path must be non-empty`);
  assert.equal(/\b(?:NaN|Infinity|-Infinity)\b/.test(path), false, `${label} SVG path must not contain NaN or Infinity`);
  assert.ok(path.startsWith("M "), `${label} SVG path must start with M`);
};

const assertPointsInsidePlotArea = (
  points: readonly { x: number; y: number }[],
  padTop: number,
  plotH: number,
  label: string,
): void => {
  assert.ok(points.length > 0, `${label} must have plotted points`);
  for (const pt of points) {
    assert.ok(
      Number.isFinite(pt.x) && Number.isFinite(pt.y),
      `${label} coordinates must be finite`,
    );
    assert.ok(
      pt.y >= padTop - 1e-6 && pt.y <= padTop + plotH + 1e-6,
      `${label} y=${pt.y} escaped plot bounds [${padTop}, ${padTop + plotH}]`,
    );
  }
};

const buildPerformanceCurveSvgPath = (
  series: PerformanceCurveSeries,
  usePaceAxis: boolean,
): string => {
  const w = 760;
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

  const plotted = pts.map((pt, idx) => {
    const x =
      padL + ((Math.log(Math.max(1, pt.windowSec)) - logMin) / logSpan) * plotW;
    const raw = rawYVals[idx];
    const safe =
      raw !== null && Number.isFinite(raw)
        ? clampNum(raw, yDomain.min, yDomain.max)
        : yDomain.min;
    const y = padT + plotH - ((safe - yDomain.min) / ySpan) * plotH;
    return { x, y };
  });
  assertPointsInsidePlotArea(plotted, padT, plotH, `curve-${series.metric}`);
  return plotted
    .map((p, idx) => `${idx === 0 ? "M" : "L"} ${p.x.toFixed(2)} ${p.y.toFixed(2)}`)
    .join(" ");
};

const flattenKeys = (obj: Record<string, unknown>, prefix = ""): string[] => {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const full = prefix ? `${prefix}.${k}` : k;
    if (typeof v === "object" && v !== null && !Array.isArray(v)) {
      keys.push(...flattenKeys(v as Record<string, unknown>, full));
    } else {
      keys.push(full);
    }
  }
  return keys;
};

const flattenStringValues = (
  obj: Record<string, unknown>,
  prefix = "",
): { key: string; value: string }[] => {
  const out: { key: string; value: string }[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${k}` : k;
    if (typeof v === "string") {
      out.push({ key: full, value: v });
    } else if (typeof v === "object" && v !== null && !Array.isArray(v)) {
      out.push(...flattenStringValues(v as Record<string, unknown>, full));
    }
  }
  return out;
};

describe("Watch black-box acceptance: routing", () => {
  it("routes /race/:id/:athlete/watch before /race/:id/:athlete without shadowing tabs", () => {
    const watchRoute = matchRoute(
      "/race/01m9zqa0b2t4059d5ynjw670w1/8466964/watch",
    );
    assert.equal(watchRoute?.element, "t0-race");
    assert.equal(watchRoute?.groups.id, "01m9zqa0b2t4059d5ynjw670w1");
    assert.equal(watchRoute?.groups.athlete, "8466964");
    assert.equal(watchRoute?.groups.watch, "1");
    assert.equal(watchRoute?.groups.tab, undefined);

    const watchSlash = matchRoute(
      "/race/01m9zqa0b2t4059d5ynjw670w1/8466964/watch/",
    );
    assert.equal(watchSlash?.groups.watch, "1");
    assert.equal(watchSlash?.groups.athlete, "8466964");

    const athleteRoute = matchRoute(
      "/race/01m9zqa0b2t4059d5ynjw670w1/8466964",
    );
    assert.equal(athleteRoute?.element, "t0-race");
    assert.equal(athleteRoute?.groups.id, "01m9zqa0b2t4059d5ynjw670w1");
    assert.equal(athleteRoute?.groups.athlete, "8466964");
    assert.equal(athleteRoute?.groups.watch, undefined);

    for (const tab of [
      "results",
      "live",
      "startlist",
      "info",
      "setup",
      "timing",
      "debug",
    ]) {
      const tabRoute = matchRoute(
        `/race/01m9zqa0b2t4059d5ynjw670w1/${tab}`,
      );
      assert.equal(tabRoute?.element, "t0-race");
      assert.equal(tabRoute?.groups.tab, tab);
      assert.equal(tabRoute?.groups.athlete, undefined);
      assert.equal(tabRoute?.groups.watch, undefined);
    }
  });
});

describe("Watch black-box acceptance: end-to-end pipeline", () => {
  const runPipelineForLog = async (
    rawText: string,
    fileName: string,
    opts: { expectedMinSamples: number },
  ) => {
    clearFallbackWatchLogs();
    const raceId = "01m9zqa0b2t4059d5ynjw670w1";
    const athleteId = "8466964";

    const saved = await saveWatchLog({
      raceId,
      athleteId,
      fileName,
      rawText,
    });
    assert.equal(saved.id, `${raceId}:${athleteId}`);
    assert.equal(await hasWatchLog(raceId, athleteId), true);

    const loaded = await getWatchLog(raceId, athleteId);
    assert.ok(loaded !== null);
    const parsed = parseDeviceLogJson(loaded.rawText);

    assert.ok(parsed.channelAvailability.totalSamples >= opts.expectedMinSamples);
    assert.ok(parsed.durationSec > 0);
    assert.ok(parsed.header.distanceM > 0);

    // Sweep sampleAtTime across start, middle, and end
    for (const tSec of [
      0,
      parsed.durationSec * 0.25,
      parsed.durationSec * 0.5,
      parsed.durationSec * 0.75,
      parsed.durationSec,
    ]) {
      const s = sampleAtTime(parsed, tSec);
      assert.ok(Number.isFinite(s.tSec));
      if (parsed.channelAvailability.hasGps) {
        assert.ok(s.gps.latDeg !== null && Number.isFinite(s.gps.latDeg));
        assert.ok(s.gps.lonDeg !== null && Number.isFinite(s.gps.lonDeg));
      }
      if (parsed.channelAvailability.hasMotion) {
        assert.ok(
          s.motion.altitudeM !== null && Number.isFinite(s.motion.altitudeM),
        );
      }
    }

    // Align with official race start/splits/finish and verify Ideal privacy guard
    const startMs = parsed.header.startEpochMs + 10_000;
    const midMs = startMs + Math.round((parsed.durationSec * 500));
    const finMs = parsed.header.startEpochMs + Math.round(parsed.durationSec * 1000) - 5_000;
    const raceTimes = {
      status: "FIN",
      start: new Date(startMs).toISOString(),
      finish: new Date(finMs).toISOString(),
      used: "PT25M00S",
      passes: [
        {
          name: "5 km",
          km: 5,
          elapsed: "PT12M30S",
          pass: {
            ns: String(BigInt(midMs) * 1_000_000n),
            z: new Date(midMs).toISOString(),
          },
        },
      ],
    };

    const aligned = alignWatchToRace(parsed, raceTimes);
    assert.equal(aligned.hidden, false);
    assert.equal(aligned.overlaps, true);
    assert.ok(aligned.markers.length >= 2);

    const hiddenAligned = alignWatchToRace(parsed, raceTimes, {
      hideUnpairedIdeal: true,
    });
    assert.equal(hiddenAligned.hidden, true);
    assert.equal(hiddenAligned.markers.length, 0);
    assert.equal(hiddenAligned.offsetFromOfficialStartSec, null);

    // Chart & map projection pipeline
    const proj = projectGpsTrack(parsed.samples.gps, 560, 360, 28);
    assert.equal(proj.points.length, parsed.samples.gps.length);
    assert.ok(proj.scaleBar.meters > 0);
    assert.ok(Number.isFinite(proj.scaleBar.px));

    for (const mode of [
      "speed",
      "altitude",
      "verticalSpeed",
      "lap",
    ] as const) {
      const colored = buildGpsColoredSegments(proj, parsed, mode);
      assert.equal(
        colored.segments.length,
        Math.max(0, proj.points.length - 1),
      );
      for (const seg of colored.segments) {
        assert.ok(
          Number.isFinite(seg.x1) &&
            Number.isFinite(seg.y1) &&
            Number.isFinite(seg.x2) &&
            Number.isFinite(seg.y2),
        );
      }
    }

    if (proj.points.length > 0) {
      const hitT = findNearestGpsTimeAtPoint(
        proj,
        proj.points[0].x,
        proj.points[0].y,
      );
      assert.equal(hitT, proj.points[0].tSec);
    }

    const elevSeries = downsampleNullableSeries(
      parsed.samples.motion.map((m) => ({ tSec: m.tSec, value: m.altitudeM })),
      420,
    );
    const elevDomain = computeNumericDomain(
      elevSeries.map((p) => p.value),
      { padRatio: 0.08, minSpan: 5 },
    );
    const elevTicks = computeTicks(elevDomain.min, elevDomain.max, 4);
    assert.equal(elevTicks.length, 4);
    const elevPaths = buildTimeSeriesPaths(elevSeries, {
      width: 760,
      height: 196,
      padLeft: 48,
      padRight: 48,
      padTop: 12,
      padBottom: 70,
      durationSec: parsed.durationSec,
      domain: elevDomain,
    });
    assert.ok(elevPaths.linePath.startsWith("M "));
    assert.ok(elevPaths.areaPath.endsWith(" Z"));

    // Performance analytics + SVG path generation pipeline
    const dur = Math.max(1, parsed.durationSec);
    const perf = computeWatchPerformance(parsed);
    const isPace = prefersPaceUnit(parsed.header.activityTypeKey);
    assert.equal(perf.unitMode, isPace ? "pace" : "speed");

    for (const tSec of [0, dur * 0.25, dur * 0.5, dur * 0.75, dur]) {
      const sp = samplePerformanceAtTime(perf, tSec);
      for (const val of [
        sp.gradePct,
        sp.gapSpeedKmh,
        sp.gapPaceMinPerKm,
        sp.cycleLengthM,
        sp.vamMph,
        sp.ef,
      ]) {
        if (val !== null) {
          assert.ok(Number.isFinite(val), `Sampled performance at ${tSec}s must be finite`);
        }
      }
    }

    if (perf.hasGapStream) {
      const rawActual = isPace
        ? perf.gapStream.map((p) => ({
            tSec: p.tSec,
            value: negatedPaceValue(p.actualPaceMinPerKm),
          }))
        : perf.gapStream.map((p) => ({
            tSec: p.tSec,
            value: p.actualSpeedKmh,
          }));
      const rawAdjusted = isPace
        ? perf.gapStream.map((p) => ({
            tSec: p.tSec,
            value: negatedPaceValue(p.gapPaceMinPerKm),
          }))
        : perf.gapStream.map((p) => ({
            tSec: p.tSec,
            value: p.gapSpeedKmh,
          }));
      const gapDomain = isPace
        ? computeNegatedPaceDomain([
            ...rawActual.map((p) => p.value),
            ...rawAdjusted.map((p) => p.value),
          ])
        : computeNumericDomain(
            [0, ...rawActual.map((p) => p.value), ...rawAdjusted.map((p) => p.value)],
            { includeZero: true, padRatio: 0.08, minSpan: 5, fallbackMin: 0, fallbackMax: 30 },
          );
      const clampDomain = (pts: typeof rawActual) =>
        isPace
          ? pts.map((p) => ({
              tSec: p.tSec,
              value:
                p.value !== null && Number.isFinite(p.value)
                  ? clampNum(p.value, gapDomain.min, gapDomain.max)
                  : null,
            }))
          : pts;
      const gapPadTop = 12;
      const gapPlotH = 196 - gapPadTop - 70;
      const actualPaths = buildTimeSeriesPaths(
        downsampleNullableSeries(clampDomain(rawActual), 380),
        {
          width: 760,
          height: 196,
          padLeft: 48,
          padRight: 48,
          padTop: gapPadTop,
          padBottom: 70,
          durationSec: dur,
          domain: gapDomain,
        },
      );
      const adjustedPaths = buildTimeSeriesPaths(
        downsampleNullableSeries(clampDomain(rawAdjusted), 380),
        {
          width: 760,
          height: 196,
          padLeft: 48,
          padRight: 48,
          padTop: gapPadTop,
          padBottom: 70,
          durationSec: dur,
          domain: gapDomain,
        },
      );
      assertFiniteSvgPath(actualPaths.linePath, `${fileName} GAP actual`);
      assertFiniteSvgPath(adjustedPaths.linePath, `${fileName} GAP adjusted`);
      assertPointsInsidePlotArea(actualPaths.points, gapPadTop, gapPlotH, `${fileName} GAP actual`);
      assertPointsInsidePlotArea(adjustedPaths.points, gapPadTop, gapPlotH, `${fileName} GAP adjusted`);

      const gradeSeries = downsampleNullableSeries(
        perf.gapStream.map((p) => ({ tSec: p.tSec, value: p.gradePct })),
        360,
      );
      const finiteGrades = gradeSeries
        .map((p) => p.value)
        .filter((v): v is number => v !== null && Number.isFinite(v));
      const absGrade = finiteGrades.length > 0 ? Math.max(5, ...finiteGrades.map((v) => Math.abs(v))) : 10;
      const gradePaths = buildTimeSeriesPaths(gradeSeries, {
        width: 760,
        height: 196,
        padLeft: 48,
        padRight: 48,
        padTop: 136,
        padBottom: 22,
        durationSec: dur,
        domain: { min: -absGrade, max: absGrade },
        baselineValue: 0,
      });
      assertFiniteSvgPath(gradePaths.linePath, `${fileName} grade`);
      assertPointsInsidePlotArea(gradePaths.points, 136, 196 - 136 - 22, `${fileName} grade`);
    }

    if (perf.hasCycleLength) {
      const cycleSeries = downsampleNullableSeries(
        perf.gapStream.map((p) => ({ tSec: p.tSec, value: p.cycleLengthM })),
        360,
      );
      const cycleDomain = computeNumericDomain(
        [0, ...cycleSeries.map((p) => p.value)],
        { includeZero: true, padRatio: 0.1, minSpan: 1, fallbackMin: 0, fallbackMax: 8 },
      );
      const cyclePaths = buildTimeSeriesPaths(cycleSeries, {
        width: 760,
        height: 164,
        padLeft: 48,
        padRight: 48,
        padTop: 12,
        padBottom: 22,
        durationSec: dur,
        domain: cycleDomain,
      });
      assertFiniteSvgPath(cyclePaths.linePath, `${fileName} cycleLength`);
      assertPointsInsidePlotArea(cyclePaths.points, 12, 164 - 12 - 22, `${fileName} cycleLength`);
    }

    if (perf.hasVam) {
      const vamSeries = downsampleNullableSeries(
        perf.gapStream.map((p) => ({ tSec: p.tSec, value: p.vamMph })),
        360,
      );
      const vamDomain = computeNumericDomain(
        [0, ...vamSeries.map((p) => p.value)],
        { includeZero: true, padRatio: 0.1, minSpan: 100, fallbackMin: 0, fallbackMax: 1200 },
      );
      const vamPaths = buildTimeSeriesPaths(vamSeries, {
        width: 760,
        height: 164,
        padLeft: 48,
        padRight: 48,
        padTop: 12,
        padBottom: 22,
        durationSec: dur,
        domain: vamDomain,
      });
      assertFiniteSvgPath(vamPaths.linePath, `${fileName} VAM`);
      assertPointsInsidePlotArea(vamPaths.points, 12, 164 - 12 - 22, `${fileName} VAM`);
    }

    if (perf.curves.speed) {
      const curvePath = buildPerformanceCurveSvgPath(perf.curves.speed, isPace);
      assertFiniteSvgPath(curvePath, `${fileName} speed curve`);
    }
    if (perf.curves.power) {
      const pwrPath = buildPerformanceCurveSvgPath(perf.curves.power, false);
      assertFiniteSvgPath(pwrPath, `${fileName} power curve`);
    }
    if (perf.curves.hr) {
      const hrPath = buildPerformanceCurveSvgPath(perf.curves.hr, false);
      assertFiniteSvgPath(hrPath, `${fileName} hr curve`);
    }

    if (perf.aerobicDecoupling.available) {
      const efSeries = downsampleNullableSeries(
        perf.aerobicDecoupling.points.map((p) => ({ tSec: p.tSec, value: p.ef })),
        360,
      );
      const hrAeSeries = downsampleNullableSeries(
        perf.aerobicDecoupling.points.map((p) => ({ tSec: p.tSec, value: p.hrBpm })),
        360,
      );
      const efPaths = buildTimeSeriesPaths(efSeries, {
        width: 760,
        height: 164,
        padLeft: 48,
        padRight: 48,
        padTop: 12,
        padBottom: 22,
        durationSec: dur,
        domain: computeNumericDomain(efSeries.map((p) => p.value), {
          padRatio: 0.12,
          minSpan: 0.2,
          fallbackMin: 0.5,
          fallbackMax: 2.5,
        }),
      });
      const hrAePaths = buildTimeSeriesPaths(hrAeSeries, {
        width: 760,
        height: 164,
        padLeft: 48,
        padRight: 48,
        padTop: 12,
        padBottom: 22,
        durationSec: dur,
        domain: computeNumericDomain(hrAeSeries.map((p) => p.value), {
          padRatio: 0.08,
          minSpan: 20,
          fallbackMin: 90,
          fallbackMax: 190,
        }),
      });
      assertFiniteSvgPath(efPaths.linePath, `${fileName} aerobic EF`);
      assertFiniteSvgPath(hrAePaths.linePath, `${fileName} aerobic HR`);
      assertPointsInsidePlotArea(efPaths.points, 12, 164 - 12 - 22, `${fileName} aerobic EF`);
      assertPointsInsidePlotArea(hrAePaths.points, 12, 164 - 12 - 22, `${fileName} aerobic HR`);
    }

    assert.ok(filterWindowsByTab(parsed.windows, "Autolap").length >= 1);
    assert.ok(filterWindowsByTab(parsed.windows, "Lap").length >= 1);
    assert.ok(filterWindowsByTab(parsed.windows, "Summary").length >= 1);

    assert.equal(await deleteWatchLog(raceId, athleteId), true);
    assert.equal(await hasWatchLog(raceId, athleteId), false);
    clearFallbackWatchLogs();

    return { parsed, perf };
  };

  it("completes full store -> parse -> sample -> align -> chart pipeline on inline DeviceLog fixture", async () => {
    await runPipelineForLog(makeFullAcceptanceFixture(), "birk-fixture.json", {
      expectedMinSamples: 10,
    });
  });

  it("completes full performance pipeline with HR + Power and clamps negated pace SVG coordinates within plot bounds", async () => {
    const { parsed, perf } = await runPipelineForLog(
      makeFullRunningPaceFixture(),
      "running-hr-power-fixture.json",
      { expectedMinSamples: 50 },
    );

    assert.equal(perf.unitMode, "pace");
    assert.equal(perf.hasGapStream, true);
    assert.equal(perf.hasCycleLength, true);
    assert.equal(perf.hasVam, true);
    assert.ok(perf.curves.speed !== null);
    assert.ok(perf.curves.power !== null);
    assert.ok(perf.curves.hr !== null);
    assert.ok(perf.halfSplit !== null);
    assert.equal(perf.lapEfficiency.length, 2);
    assert.equal(perf.aerobicDecoupling.available, true);
    assert.equal(perf.aerobicDecoupling.basis, "power");
    assert.ok(
      perf.aerobicDecoupling.decouplingPct !== null &&
        perf.aerobicDecoupling.decouplingPct > 5,
    );
    assert.equal(perf.derivedHrZones.length, 5);

    const totalGradePct = perf.gradeDistribution.reduce((s, b) => s + b.pctTime, 0);
    assert.ok(Math.abs(totalGradePct - 100) < 1e-6);

    // Explicitly verify negated pace domain & clamping with extreme slow walk spike (0.2 m/s = 83.3 min/km)
    const dur = Math.max(1, parsed.durationSec);
    const rawNegPaces = parsed.samples.motion.map((m) => ({
      tSec: m.tSec,
      value: negatedPaceValue(
        m.paceMinPerKm ?? (m.speedMps !== null ? msToMinPerKm(m.speedMps) : null),
      ),
    }));
    const paceDomain = computeNegatedPaceDomain(rawNegPaces.map((p) => p.value));
    assert.ok(paceDomain.min >= -20.0 && paceDomain.max <= -1.5);
    assert.ok(paceDomain.max > paceDomain.min);

    const clampedPaceSeries = rawNegPaces.map((p) => ({
      tSec: p.tSec,
      value:
        p.value !== null && Number.isFinite(p.value)
          ? clampNum(p.value, paceDomain.min, paceDomain.max)
          : null,
    }));
    const padTop = 12;
    const padBottom = 22;
    const plotH = 164 - padTop - padBottom;
    const pacePaths = buildTimeSeriesPaths(clampedPaceSeries, {
      width: 760,
      height: 164,
      padLeft: 48,
      padRight: 48,
      padTop,
      padBottom,
      durationSec: dur,
      domain: paceDomain,
    });
    assertFiniteSvgPath(pacePaths.linePath, "running negated pace");
    assertPointsInsidePlotArea(pacePaths.points, padTop, plotH, "running negated pace");

    // Faster pace (t=24s, 4.8 m/s -> ~3:28/km) must plot higher (smaller SVG y) than slower pace (t=130s, 2.8 m/s -> ~5:57/km)
    const fastPt = pacePaths.points.find((p) => Math.abs(p.tSec - 24) < 1.1);
    const slowPt = pacePaths.points.find((p) => Math.abs(p.tSec - 130) < 1.1);
    const spikePt = pacePaths.points.find((p) => Math.abs(p.tSec - 92) < 1.1);
    assert.ok(fastPt && slowPt && spikePt);
    assert.ok(
      fastPt.y < slowPt.y,
      `Faster pace y=${fastPt.y} must be smaller (higher on SVG) than slower pace y=${slowPt.y}`,
    );
    assert.ok(
      spikePt.y <= padTop + plotH + 1e-6 && spikePt.y >= padTop - 1e-6,
      `Extreme slow spike y=${spikePt.y} must stay clamped inside [${padTop}, ${padTop + plotH}]`,
    );
  });

  it("completes full pipeline on real _tmp/6b25c198ea36ca56db84d80b.json when present", {
    skip: !existsSync(sampleJsonPath),
  }, async () => {
    const raw = readFileSync(sampleJsonPath, "utf8");
    const { parsed, perf } = await runPipelineForLog(
      raw,
      "6b25c198ea36ca56db84d80b.json",
      { expectedMinSamples: 5464 },
    );

    assert.equal(perf.unitMode, "speed");
    assert.equal(perf.hasGapStream, true);
    assert.equal(perf.gapStream.length, parsed.samples.motion.length);
    assert.ok(perf.avgGapSpeedKmh !== null && perf.avgGapSpeedKmh > 0);
    assert.ok(perf.curves.speed !== null && perf.curves.speed.points.length >= 10);
    assert.equal(perf.curves.power, null);
    assert.equal(perf.curves.hr, null);
    const totalGradePct = perf.gradeDistribution.reduce((s, b) => s + b.pctTime, 0);
    assert.ok(Math.abs(totalGradePct - 100) < 1e-6);
    assert.equal(perf.hasCycleLength, true);
    assert.equal(perf.hasVam, true);
    assert.ok(perf.halfSplit !== null);
    assert.equal(perf.lapEfficiency.length, 11);
    assert.equal(perf.aerobicDecoupling.available, false);
    assert.equal(perf.derivedHrZones.length, 0);
  });
});

describe("Watch black-box acceptance: CSS Grid, icons, i18n & git branch invariants", () => {
  it("enforces pure CSS Grid with zero Flexbox in watch-upload.css, watch-sheet.css, and t0-athlete-watch-sheet.ts", () => {
    for (const relPath of [
      "app/css/watch-upload.css",
      "app/css/watch-sheet.css",
      "app/html/t0-athlete-watch-sheet.ts",
    ]) {
      const src = readFileSync(resolve(repoRoot, relPath), "utf8");
      assert.equal(
        /\bdisplay\s*:\s*(?:inline-)?flex\b/i.test(src),
        false,
        `${relPath} must not contain display: flex or inline-flex`,
      );
      assert.equal(
        /\bflex-(?:direction|wrap|grow|shrink|basis|flow)\s*:/i.test(src),
        false,
        `${relPath} must not contain flex-* properties`,
      );
      if (relPath.endsWith(".css")) {
        assert.equal(
          /\bdisplay\s*:\s*(?:inline-)?grid\b/i.test(src),
          true,
          `${relPath} must use CSS Grid`,
        );
      }
    }
  });

  it("enforces en/nb/nn locale key parity, zero middle dots, and complete UI key coverage", () => {
    const en = JSON.parse(
      readFileSync(resolve(repoRoot, "app/locales/en.json"), "utf8"),
    ) as { watch: Record<string, unknown> };
    const nb = JSON.parse(
      readFileSync(resolve(repoRoot, "app/locales/nb.json"), "utf8"),
    ) as { watch: Record<string, unknown> };
    const nn = JSON.parse(
      readFileSync(resolve(repoRoot, "app/locales/nn.json"), "utf8"),
    ) as { watch: Record<string, unknown> };

    const enKeys = flattenKeys(en.watch);
    const nbKeys = flattenKeys(nb.watch);
    const nnKeys = flattenKeys(nn.watch);

    assert.deepEqual(nbKeys, enKeys, "nb watch keys must match en watch keys");
    assert.deepEqual(nnKeys, enKeys, "nn watch keys must match en watch keys");
    assert.ok(enKeys.length >= 150);

    for (const [lang, obj] of [
      ["en", en.watch],
      ["nb", nb.watch],
      ["nn", nn.watch],
    ] as const) {
      for (const entry of flattenStringValues(obj)) {
        assert.equal(
          entry.value.includes("·"),
          false,
          `${lang}.json watch.${entry.key} must not contain middle dot (·)`,
        );
      }
    }

    const keySet = new Set(enKeys);
    for (const relPath of [
      "app/html/t0-athlete-dialog.ts",
      "app/html/t0-athlete-watch-sheet.ts",
    ]) {
      const src = readFileSync(resolve(repoRoot, relPath), "utf8");
      const matches = src.matchAll(/\bt\(\s*"watch\.([a-zA-Z0-9_.]+)"/g);
      for (const m of matches) {
        const key = m[1];
        assert.equal(
          keySet.has(key),
          true,
          `${relPath} references missing locale key watch.${key}`,
        );
      }
    }
  });

  it("uses #i-pencil for edit/replace actions, defines sprite symbols, avoids middle dots, and mounts watch sheet as sibling", () => {
    const dialogSrc = readFileSync(
      resolve(repoRoot, "app/html/t0-athlete-dialog.ts"),
      "utf8",
    );
    const sheetSrc = readFileSync(
      resolve(repoRoot, "app/html/t0-athlete-watch-sheet.ts"),
      "utf8",
    );
    const raceSrc = readFileSync(
      resolve(repoRoot, "app/html/t0-race.ts"),
      "utf8",
    );
    const indexHtml = readFileSync(
      resolve(repoRoot, "app/index.html"),
      "utf8",
    );

    assert.equal(sheetSrc.includes("·"), false, "t0-athlete-watch-sheet.ts must not contain middle dot (·)");
    const watchSectionStart = dialogSrc.indexOf("#renderWatchSection(");
    const watchSectionEnd = dialogSrc.indexOf("#handleBackdropClick(");
    assert.ok(watchSectionStart >= 0 && watchSectionEnd > watchSectionStart);
    const watchSection = dialogSrc.slice(watchSectionStart, watchSectionEnd);
    assert.equal(watchSection.includes("·"), false, "Watch upload section must not contain middle dot (·)");
    assert.equal(watchSection.includes('t0Icon("pencil")'), true, "Watch upload replace button must use #i-pencil");
    assert.equal(sheetSrc.includes('t0Icon("pencil")'), true, "Watch sheet replace button must use #i-pencil");

    for (const sym of [
      "i-pencil",
      "i-upload",
      "i-play",
      "i-pause",
      "i-maximize",
      "i-minimize",
      "i-trash",
      "i-activity",
    ]) {
      assert.equal(
        indexHtml.includes(`id="${sym}"`),
        true,
        `app/index.html must define <symbol id="${sym}">`,
      );
    }

    assert.equal(
      /<t0-athlete-dialog><\/t0-athlete-dialog>\s*<t0-athlete-watch-sheet><\/t0-athlete-watch-sheet>/.test(
        raceSrc,
      ),
      true,
      "t0-race.ts must mount <t0-athlete-watch-sheet> as a sibling to <t0-athlete-dialog>",
    );
  });
});
