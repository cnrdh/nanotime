import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { type ParsedDeviceLog, parseDeviceLogJson } from "./device_log.ts";
import {
  computeGradeCostFactor,
  computeWatchPerformance,
  effortUnitMode,
  prefersPaceUnit,
  samplePerformanceAtTime,
} from "./watch_performance.ts";

const assertNoInvalidNumbers = (value: unknown, path = "root"): void => {
  if (typeof value === "number") {
    assert.ok(
      Number.isFinite(value),
      `Expected finite number at ${path}, got ${value}`,
    );
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertNoInvalidNumbers(value[i], `${path}[${i}]`);
    }
    return;
  }
  if (typeof value === "object" && value !== null) {
    for (const [k, v] of Object.entries(value)) {
      assertNoInvalidNumbers(v, `${path}.${k}`);
    }
  }
};

const isoAtOffset = (baseMs: number, sec: number): string =>
  new Date(baseMs + sec * 1000).toISOString();

const makeSyntheticRunLog = (opts?: {
  activityType?: number;
  durationSec?: number;
  stepSec?: number;
  withPower?: boolean;
  withVerticalSpeed?: boolean;
  driftDirection?: "positive" | "negative" | "none";
  headerZoneDurations?: number[];
  headerZoneLimitsHz?: number[];
  personalMaxHrHz?: number | null;
}): ParsedDeviceLog => {
  const baseMs = Date.parse("2026-12-20T10:00:00.000Z");
  const dur = opts?.durationSec ?? 600;
  const step = opts?.stepSec ?? 2;
  const withPower = opts?.withPower ?? true;
  const withVs = opts?.withVerticalSpeed ?? true;
  const drift = opts?.driftDirection ?? "positive";

  const samples: Record<string, unknown>[] = [];
  let dist = 0;

  for (let t = 0; t <= dur; t += step) {
    const halfRatio = t / dur;
    // Gentle rolling hills: climb in 1st quarter, descend in 2nd quarter, repeat.
    const alt = 100 + 20 * Math.sin((t / dur) * Math.PI * 4);
    const prevAlt =
      t === 0 ? alt : 100 + 20 * Math.sin(((t - step) / dur) * Math.PI * 4);
    const vs = (alt - prevAlt) / step;
    const speedMps = 3.5; // ~4:45 min/km
    if (t > 0) dist += speedMps * step;

    let hrBpm = 150;
    if (drift === "positive") {
      hrBpm = halfRatio < 0.5 ? 145 : 168;
    } else if (drift === "negative") {
      hrBpm = halfRatio < 0.5 ? 166 : 142;
    }

    const row: Record<string, unknown> = {
      TimeISO8601: isoAtOffset(baseMs, t),
      Altitude: alt,
      Speed: speedMps,
      Distance: dist,
      Cadence: 1.5, // 90 spm (180 steps/min or 90 strides/min -> cycleLength ~2.33m)
      HR: hrBpm / 60,
    };
    if (withVs) {
      row.VerticalSpeed = vs;
    }
    if (withPower) {
      row.Power = 280;
    }
    if (t % 10 === 0) {
      row.Latitude = (60.0 + t * 1e-5) * (Math.PI / 180);
      row.Longitude = (10.0 + t * 1e-5) * (Math.PI / 180);
      row.GPSAltitude = alt;
    }
    samples.push(row);
  }

  const zDurs = opts?.headerZoneDurations ?? [0, 0, 0, 0, 0];
  const zLimits = opts?.headerZoneLimitsHz ?? [2.3, 2.5, 2.7, 2.9];

  const hrZonesObj: Record<string, number> = {
    Zone1Duration: zDurs[0],
    Zone2Duration: zDurs[1],
    Zone3Duration: zDurs[2],
    Zone4Duration: zDurs[3],
    Zone5Duration: zDurs[4],
  };
  if (zLimits.length === 4) {
    hrZonesObj.Zone2LowerLimit = zLimits[0];
    hrZonesObj.Zone3LowerLimit = zLimits[1];
    hrZonesObj.Zone4LowerLimit = zLimits[2];
    hrZonesObj.Zone5LowerLimit = zLimits[3];
  }

  return parseDeviceLogJson(
    JSON.stringify({
      DeviceLog: {
        Device: { Name: "TestWatch", Info: { HW: "H1", SW: "1.0" } },
        Header: {
          ActivityType: opts?.activityType ?? 3,
          DateTime: new Date(baseMs).toISOString(),
          Duration: dur,
          Distance: dist,
          Ascent: 40,
          Descent: 40,
          Personal:
            opts?.personalMaxHrHz === null
              ? {}
              : { MaxHR: opts?.personalMaxHrHz ?? 195 / 60 },
          HrZones: hrZonesObj,
        },
        Windows: [
          {
            TimeISO8601: isoAtOffset(baseMs, dur / 2),
            Window: {
              Type: "Autolap",
              Duration: dur / 2,
              Distance: dist / 2,
              Ascent: 20,
              Descent: 20,
            },
          },
          {
            TimeISO8601: isoAtOffset(baseMs, dur),
            Window: {
              Type: "Autolap",
              Duration: dur / 2,
              Distance: dist / 2,
              Ascent: 20,
              Descent: 20,
            },
          },
          {
            TimeISO8601: isoAtOffset(baseMs, dur),
            Window: {
              Type: "Activity",
              Duration: dur,
              Distance: dist,
            },
          },
        ],
        Samples: samples,
      },
    }),
  );
};

describe("unit adaptation & grade cost model", () => {
  it("adapts speed vs pace unit mode by activity type", () => {
    for (const paceAct of [
      "running",
      "trailRunning",
      "walking",
      "hiking",
      "trekking",
      "swimming",
      "openWaterSwimming",
    ] as const) {
      assert.equal(prefersPaceUnit(paceAct), true);
      assert.equal(effortUnitMode(paceAct), "pace");
    }

    for (const speedAct of [
      "crossCountrySkiing",
      "cycling",
      "mountainBiking",
      "rollerSkiing",
      "alpineSkiing",
      "unspecified",
    ] as const) {
      assert.equal(prefersPaceUnit(speedAct), false);
      assert.equal(effortUnitMode(speedAct), "speed");
    }
  });

  it("computes bounded, finite grade cost factors", () => {
    assert.equal(computeGradeCostFactor(0), 1);
    assert.ok(computeGradeCostFactor(10) > 1);
    assert.ok(computeGradeCostFactor(-10) < 1);
    for (const g of [-100, -35, -15, -5, 0, 5, 15, 35, 100]) {
      const f = computeGradeCostFactor(g);
      assert.ok(Number.isFinite(f));
      assert.ok(f >= 0.55 && f <= 3.5);
    }
    assert.equal(computeGradeCostFactor(Number.NaN), 1);
    assert.equal(computeGradeCostFactor(Number.POSITIVE_INFINITY), 1);
  });
});

describe("computeWatchPerformance on real _tmp DeviceLog JSON", () => {
  it("extracts GAP, curves, grade distribution, cycle length/VAM, splits, and omits HR cleanly", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const samplePath = resolve(here, "../../_tmp/6b25c198ea36ca56db84d80b.json");
    if (!existsSync(samplePath)) return;

    const parsed = parseDeviceLogJson(readFileSync(samplePath, "utf8"));
    const perf = computeWatchPerformance(parsed);

    assertNoInvalidNumbers(perf);

    assert.equal(perf.unitMode, "speed");
    assert.equal(perf.hasGapStream, true);
    assert.equal(perf.gapStream.length, 1562);
    assert.ok(perf.avgGapSpeedKmh !== null && perf.avgGapSpeedKmh > 0);
    assert.ok(perf.maxGradePct !== null && perf.maxGradePct > 0);
    assert.ok(perf.minGradePct !== null && perf.minGradePct < 0);

    for (const pt of perf.gapStream) {
      if (pt.gradePct !== null) {
        assert.ok(pt.gradePct >= -35 && pt.gradePct <= 35);
      }
    }

    // Performance curves
    assert.ok(perf.curves.speed !== null);
    assert.equal(perf.curves.power, null);
    assert.equal(perf.curves.hr, null);
    const pts = perf.curves.speed.points;
    assert.ok(pts.length >= 10);
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      assert.ok(p.startSec >= 0 && p.endSec <= parsed.durationSec);
      assert.equal(p.endSec - p.startSec, p.windowSec);
      if (i > 0) {
        assert.ok(
          pts[i - 1].value >= p.value,
          `Expected monotonic non-increasing curve: ${pts[i - 1].windowSec}s (${pts[i - 1].value}) >= ${p.windowSec}s (${p.value})`,
        );
      }
    }
    assert.equal(perf.curves.speed.peakShort?.windowSec, 15);
    assert.equal(perf.curves.speed.peakEndurance?.windowSec, 1200);

    // Grade distribution
    assert.equal(perf.gradeDistribution.length, 5);
    const totalPct = perf.gradeDistribution.reduce(
      (sum, b) => sum + b.pctTime,
      0,
    );
    assert.ok(Math.abs(totalPct - 100) < 1e-6);
    assert.ok(
      perf.gradeDistribution.some(
        (b) => b.key === "climb" && b.durationSec > 0,
      ),
    );
    assert.ok(
      perf.gradeDistribution.some(
        (b) => b.key === "descent" && b.durationSec > 0,
      ),
    );
    assert.ok(
      perf.gradeDistribution.some((b) => b.key === "flat" && b.durationSec > 0),
    );

    // Cycle length & VAM
    assert.equal(perf.hasCycleLength, true);
    assert.ok(
      perf.avgCycleLengthM !== null &&
        perf.avgCycleLengthM >= 1 &&
        perf.avgCycleLengthM <= 15,
    );
    assert.equal(perf.hasVam, true);
    assert.ok(perf.peakVamMph !== null && perf.peakVamMph > 0);
    assert.ok(perf.avgVamClimbingMph !== null && perf.avgVamClimbingMph > 0);

    // Splits & Aerobic Decoupling
    assert.ok(perf.halfSplit !== null);
    assert.equal(perf.lapEfficiency.length, 11);
    assert.equal(perf.aerobicDecoupling.available, false);
    assert.equal(perf.aerobicDecoupling.basis, "none");
    assert.equal(perf.derivedHrZones.length, 0);

    // Point sampling
    const mid = samplePerformanceAtTime(perf, parsed.durationSec / 2);
    assert.ok(mid.gradePct !== null);
    assert.ok(mid.gapSpeedKmh !== null);
    assert.equal(mid.ef, null);
    assertNoInvalidNumbers(mid);
  });
});

describe("synthetic running telemetry with HR & Power", () => {
  it("computes pace mode, power/HR curves, positive cardiac drift, and derived HR zones", () => {
    const parsed = makeSyntheticRunLog({
      activityType: 3, // running
      withPower: true,
      driftDirection: "positive",
    });
    const perf = computeWatchPerformance(parsed);

    assertNoInvalidNumbers(perf);
    assert.equal(perf.unitMode, "pace");
    assert.ok(perf.avgGapPaceMinPerKm !== null && perf.avgGapPaceMinPerKm > 0);
    assert.ok(perf.curves.speed !== null);
    assert.ok(perf.curves.power !== null);
    assert.ok(perf.curves.hr !== null);

    // Positive drift (HR rises 145 -> 168 at constant 280W => EF drops => decouplingPct > 0)
    assert.equal(perf.aerobicDecoupling.available, true);
    assert.equal(perf.aerobicDecoupling.basis, "power");
    assert.equal(perf.aerobicDecoupling.unitKind, "wPerBeat");
    assert.ok(
      perf.aerobicDecoupling.decouplingPct !== null &&
        perf.aerobicDecoupling.decouplingPct > 5,
    );

    // Derived HR zones populated from samples when header durations are 0
    assert.equal(perf.derivedHrZones.length, 5);
    const zonePctSum = perf.derivedHrZones.reduce((s, z) => s + z.pct, 0);
    assert.ok(Math.abs(zonePctSum - 100) < 1e-6);
    // HR values 145 (Zone 2: 138..150) and 168 (Zone 4: 162..174)
    assert.ok(perf.derivedHrZones[1].durationSec > 0);
    assert.ok(perf.derivedHrZones[3].durationSec > 0);

    // Sampling EF mid-run
    const mid = samplePerformanceAtTime(perf, 300);
    assert.ok(mid.ef !== null && mid.ef > 0);
  });

  it("detects negative cardiac drift on gapSpeed basis and supports personalMaxHr fallback", () => {
    const parsed = makeSyntheticRunLog({
      activityType: 82, // trailRunning
      withPower: false,
      withVerticalSpeed: false, // force smoothed altitude VAM fallback
      driftDirection: "negative",
      headerZoneLimitsHz: [], // missing zone thresholds -> fallback to % of personalMaxHrBpm
    });
    const perf = computeWatchPerformance(parsed);

    assertNoInvalidNumbers(perf);
    assert.equal(perf.unitMode, "pace");
    assert.equal(perf.curves.power, null);
    assert.ok(perf.curves.hr !== null);
    assert.equal(perf.hasVam, true);
    assert.ok(perf.peakVamMph !== null && perf.peakVamMph > 0);

    assert.equal(perf.aerobicDecoupling.available, true);
    assert.equal(perf.aerobicDecoupling.basis, "gapSpeed");
    assert.equal(perf.aerobicDecoupling.unitKind, "mPerBeat");
    assert.ok(
      perf.aerobicDecoupling.decouplingPct !== null &&
        perf.aerobicDecoupling.decouplingPct < -5,
    );

    // Fallback thresholds from personalMaxHrBpm (195 bpm) -> [117, 136.5, 156, 175.5]
    assert.equal(perf.derivedHrZones.length, 5);
    assert.ok(
      Math.abs((perf.derivedHrZones[1].lowerBpm ?? 0) - 117) < 0.1,
    );
  });

  it("skips derivedHrZones when header already contains non-zero HR zone durations", () => {
    const parsed = makeSyntheticRunLog({
      headerZoneDurations: [60, 120, 200, 120, 100],
    });
    const perf = computeWatchPerformance(parsed);
    assert.equal(perf.derivedHrZones.length, 0);
  });
});

describe("edge cases & numerical safety", () => {
  it("handles 0 motion samples and 1 motion sample cleanly", () => {
    const baseMs = Date.parse("2026-12-20T10:00:00.000Z");
    const zeroMotion = parseDeviceLogJson(
      JSON.stringify({
        DeviceLog: {
          Device: { Name: "W" },
          Header: { ActivityType: 3, Duration: 10, Distance: 0 },
          Samples: [{ TimeISO8601: new Date(baseMs).toISOString(), BatteryCharge: 0.9 }],
        },
      }),
    );
    const perf0 = computeWatchPerformance(zeroMotion);
    assertNoInvalidNumbers(perf0);
    assert.equal(perf0.hasGapStream, false);
    assert.equal(perf0.hasCycleLength, false);
    assert.equal(perf0.hasVam, false);
    assert.equal(perf0.curves.speed, null);
    assert.equal(perf0.halfSplit, null);
    assert.equal(samplePerformanceAtTime(perf0, 5).gradePct, null);

    const oneMotion = parseDeviceLogJson(
      JSON.stringify({
        DeviceLog: {
          Device: { Name: "W" },
          Header: { ActivityType: 3, Duration: 1, Distance: 3 },
          Samples: [
            {
              TimeISO8601: new Date(baseMs).toISOString(),
              Altitude: 100,
              Speed: 3,
              Distance: 3,
              Cadence: 1.5,
              VerticalSpeed: 0.1,
            },
          ],
        },
      }),
    );
    const perf1 = computeWatchPerformance(oneMotion);
    assertNoInvalidNumbers(perf1);
    assert.equal(perf1.hasGapStream, false);
    assert.equal(perf1.hasCycleLength, false);
    assert.equal(perf1.hasVam, false);
    assert.equal(perf1.curves.speed, null);
    assert.equal(perf1.halfSplit, null);
  });

  it("handles stationary zero distance, all-null channels, and coasting without NaN", () => {
    const baseMs = Date.parse("2026-12-20T10:00:00.000Z");
    const samples = Array.from({ length: 20 }, (_, i) => ({
      TimeISO8601: isoAtOffset(baseMs, i * 2),
      Altitude: 200,
      Speed: i % 2 === 0 ? 0 : null,
      Distance: 0,
      Cadence: 0,
      VerticalSpeed: 0,
    }));
    const stationary = parseDeviceLogJson(
      JSON.stringify({
        DeviceLog: {
          Device: { Name: "W" },
          Header: { ActivityType: 22, Duration: 38, Distance: 0 },
          Samples: samples,
        },
      }),
    );
    const perf = computeWatchPerformance(stationary);
    assertNoInvalidNumbers(perf);
    assert.equal(perf.hasGapStream, false);
    assert.equal(perf.hasCycleLength, false);
    assert.equal(perf.hasVam, true);
    assert.equal(perf.peakVamMph, 0);
    assert.equal(perf.avgCycleLengthM, null);
  });

  it("does not bridge >15s gaps or pauses and returns null inside wide sample gaps", () => {
    const baseMs = Date.parse("2026-12-20T10:00:00.000Z");
    const samples: Record<string, unknown>[] = [];
    // Segment A: 0..20s at 5 m/s (18 km/h)
    for (let t = 0; t <= 20; t += 2) {
      samples.push({
        TimeISO8601: isoAtOffset(baseMs, t),
        Altitude: 100 + t * 0.2,
        Speed: 5,
        Distance: t * 5,
        Cadence: 1.5,
      });
    }
    // Gap of 40s (20 -> 60s), with a stop at t=60s (speed = 0.01 m/s)
    // Segment B: 60..80s
    for (let t = 60; t <= 80; t += 2) {
      samples.push({
        TimeISO8601: isoAtOffset(baseMs, t),
        Altitude: 104,
        Speed: t === 60 ? 0.01 : 4,
        Distance: 100 + (t - 60) * 4,
        Cadence: t === 60 ? 0.2 : 1.5,
      });
    }

    const log = parseDeviceLogJson(
      JSON.stringify({
        DeviceLog: {
          Device: { Name: "W" },
          Header: { ActivityType: 22, Duration: 80, Distance: 180 },
          Samples: samples,
        },
      }),
    );
    const perf = computeWatchPerformance(log);
    assertNoInvalidNumbers(perf);

    // Performance curve max continuous span cannot exceed 21s across the 40s gap
    assert.ok(perf.curves.speed !== null);
    const maxCurveWin = perf.curves.speed.points.at(-1)?.windowSec ?? 0;
    assert.ok(maxCurveWin <= 21);

    // Point sampling strictly inside the 40s gap (t=40) must yield null
    const midGap = samplePerformanceAtTime(perf, 40);
    assert.equal(midGap.gradePct, null);
    assert.equal(midGap.gapSpeedKmh, null);
    assert.equal(midGap.cycleLengthM, null);

    // Near boundary (t=24, 4s from t=20 <= 7.5s) picks nearer endpoint
    const nearEdge = samplePerformanceAtTime(perf, 24);
    assert.ok(nearEdge.gapSpeedKmh !== null);

    // Coasting sample at t=60 (cadenceHz=0.2 < 0.4) has cycleLengthM=null
    const p60 = perf.gapStream.find((p) => p.tSec === 60);
    assert.equal(p60?.cycleLengthM, null);
  });

  it("caps curve grid cleanly on corrupted >48h timestamps without OOM", () => {
    const baseMs = Date.parse("2026-12-20T10:00:00.000Z");
    const log = parseDeviceLogJson(
      JSON.stringify({
        DeviceLog: {
          Device: { Name: "W" },
          Header: { ActivityType: 4, Duration: 250_000, Distance: 1000 },
          Samples: [
            { TimeISO8601: isoAtOffset(baseMs, 0), Speed: 10, Distance: 0 },
            { TimeISO8601: isoAtOffset(baseMs, 5), Speed: 10, Distance: 50 },
            { TimeISO8601: isoAtOffset(baseMs, 10), Speed: 10, Distance: 100 },
            { TimeISO8601: isoAtOffset(baseMs, 250_000), Speed: 10, Distance: 1000 },
          ],
        },
      }),
    );
    const perf = computeWatchPerformance(log);
    assertNoInvalidNumbers(perf);
    assert.ok(perf.curves.speed !== null);
    assert.equal(perf.curves.speed.points.at(-1)?.windowSec, 11);
  });
});
