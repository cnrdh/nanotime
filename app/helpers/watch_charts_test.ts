import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { type GpsSample, parseDeviceLogJson } from "./device_log.ts";
import {
  buildGpsColoredSegments,
  buildTimeSeriesPaths,
  computeMapScaleBar,
  computeNumericDomain,
  computeTicks,
  downsampleLttb,
  downsampleNullableSeries,
  filterWindowsByTab,
  findNearestGpsTimeAtPoint,
  formatClockSec,
  formatPaceMinPerKm,
  formatRecoveryTime,
  projectGpsTrack,
} from "./watch_charts.ts";

const makeSimpleParsedLog = () =>
  parseDeviceLogJson(
    JSON.stringify({
      DeviceLog: {
        Device: { Name: "TestWatch", Info: { HW: "H1", SW: "1.0" } },
        Header: {
          ActivityType: 22,
          DateTime: "2026-12-18T15:00:00.000+01:00",
          Duration: 30,
          Distance: 300,
        },
        Windows: [
          {
            TimeISO8601: "2026-12-18T15:00:15.000+01:00",
            Window: { Type: "Autolap", Duration: 15, Distance: 150 },
          },
          {
            TimeISO8601: "2026-12-18T15:00:30.000+01:00",
            Window: { Type: "Autolap", Duration: 15, Distance: 150 },
          },
          {
            TimeISO8601: "2026-12-18T15:00:30.000+01:00",
            Window: { Type: "Lap", Duration: 30, Distance: 300 },
          },
          {
            TimeISO8601: "2026-12-18T15:00:30.000+01:00",
            Window: { Type: "Activity", Duration: 30, Distance: 300 },
          },
        ],
        Samples: [
          {
            TimeISO8601: "2026-12-18T15:00:00.000+01:00",
            Latitude: (63.37 * Math.PI) / 180,
            Longitude: (10.31 * Math.PI) / 180,
            GPSAltitude: 200,
          },
          {
            TimeISO8601: "2026-12-18T15:00:00.000+01:00",
            Altitude: 200,
            Speed: 5,
            VerticalSpeed: 0.2,
          },
          {
            TimeISO8601: "2026-12-18T15:00:15.000+01:00",
            Latitude: (63.372 * Math.PI) / 180,
            Longitude: (10.314 * Math.PI) / 180,
            GPSAltitude: 215,
          },
          {
            TimeISO8601: "2026-12-18T15:00:15.000+01:00",
            Altitude: 215,
            Speed: 7,
            VerticalSpeed: 0.35,
          },
          {
            TimeISO8601: "2026-12-18T15:00:30.000+01:00",
            Latitude: (63.371 * Math.PI) / 180,
            Longitude: (10.318 * Math.PI) / 180,
            GPSAltitude: 205,
          },
          {
            TimeISO8601: "2026-12-18T15:00:30.000+01:00",
            Altitude: 205,
            Speed: 8.5,
            VerticalSpeed: -0.25,
          },
        ],
      },
    }),
  );

describe("projectGpsTrack", () => {
  it("handles 0 GPS points cleanly without NaN or Infinity", () => {
    const res = projectGpsTrack([], 560, 380, 28);
    assert.equal(res.points.length, 0);
    assert.equal(res.polylinePoints, "");
    assert.ok(Number.isFinite(res.metersPerPx));
    assert.ok(Number.isFinite(res.scaleBar.px));
  });

  it("handles 1 GPS point cleanly without NaN or Infinity", () => {
    const single: GpsSample[] = [
      {
        tSec: 0,
        epochMs: 1000,
        timeISO8601: "2026-12-18T15:00:00Z",
        utcISO8601: null,
        latDeg: 63.378,
        lonDeg: 10.311,
        gpsAltitudeM: 210,
      },
    ];
    const res = projectGpsTrack(single, 560, 380, 28);
    assert.equal(res.points.length, 1);
    assert.ok(Number.isFinite(res.points[0].x));
    assert.ok(Number.isFinite(res.points[0].y));
    assert.ok(Math.abs(res.points[0].x - 280) < 1e-6);
    assert.ok(Math.abs(res.points[0].y - 190) < 1e-6);
    assert.ok(Number.isFinite(res.metersPerPx) && res.metersPerPx > 0);
    assert.ok(Number.isFinite(res.scaleBar.px) && res.scaleBar.px > 0);
  });

  it("guards against zero lat/lon bounding-box span across multiple stationary points", () => {
    const stationary: GpsSample[] = [
      {
        tSec: 0,
        epochMs: 1000,
        timeISO8601: "2026-12-18T15:00:00Z",
        utcISO8601: null,
        latDeg: 63.378,
        lonDeg: 10.311,
        gpsAltitudeM: 210,
      },
      {
        tSec: 10,
        epochMs: 11000,
        timeISO8601: "2026-12-18T15:00:10Z",
        utcISO8601: null,
        latDeg: 63.378,
        lonDeg: 10.311,
        gpsAltitudeM: 211,
      },
    ];
    const res = projectGpsTrack(stationary, 500, 300, 20);
    assert.equal(res.points.length, 2);
    for (const p of res.points) {
      assert.ok(Number.isFinite(p.x));
      assert.ok(Number.isFinite(p.y));
    }
    assert.ok(res.bounds.maxLatDeg > res.bounds.minLatDeg);
    assert.ok(res.bounds.maxLonDeg > res.bounds.minLonDeg);
  });

  it("projects multi-point tracks with cosine-corrected aspect ratio", () => {
    const parsed = makeSimpleParsedLog();
    const res = projectGpsTrack(parsed.samples.gps, 600, 400, 24);
    assert.equal(res.points.length, 3);
    // Higher latitude has smaller y in SVG screen coordinates.
    assert.ok(res.points[1].y < res.points[0].y);
    // Further east has larger x.
    assert.ok(res.points[2].x > res.points[1].x);
    assert.ok(res.scaleBar.meters > 0);
    assert.ok(res.scaleBar.px >= 24);
  });

  it("scales map scale bar proportionally or steps down meters when zooming in", () => {
    const z1 = computeMapScaleBar(10, 1, 90); // 10 m/px -> ~900m -> 1000m (100px) or 500m (50px)
    const z2 = computeMapScaleBar(10, 2, 90); // 5 m/px -> ~450m -> 500m (100px) or 250m (50px)
    const z4 = computeMapScaleBar(10, 4, 90); // 2.5 m/px -> ~225m -> 250m (100px)
    const z1_1 = computeMapScaleBar(10, 1.1, 90);
    assert.ok(z2.meters <= z1.meters);
    assert.ok(z4.meters <= z2.meters);
    // Slight zoom-in with same meter step increases pixel width proportionally
    if (z1_1.meters === z1.meters) {
      assert.ok(z1_1.px > z1.px);
    }
    assert.ok(z4.px >= 24 && z4.px <= 180);
  });
});

describe("buildGpsColoredSegments", () => {
  it("supports all 4 colorBy modes without invalid values", () => {
    const parsed = makeSimpleParsedLog();
    const proj = projectGpsTrack(parsed.samples.gps, 600, 400, 24);
    for (const mode of [
      "speed",
      "altitude",
      "verticalSpeed",
      "lap",
    ] as const) {
      const colored = buildGpsColoredSegments(proj, parsed, mode);
      assert.equal(colored.segments.length, 2);
      for (const seg of colored.segments) {
        assert.ok(seg.color.length > 0);
        assert.ok(Number.isFinite(seg.x1) && Number.isFinite(seg.y2));
      }
    }
  });
});

describe("time-series downsampling & path generation", () => {
  it("downsamples large series via LTTB while preserving endpoints", () => {
    const pts = Array.from({ length: 1000 }, (_, i) => ({
      tSec: i,
      value: Math.sin(i / 25) * 10 + i * 0.01,
    }));
    const sampled = downsampleLttb(pts, 120);
    assert.equal(sampled.length, 120);
    assert.deepEqual(sampled[0], pts[0]);
    assert.deepEqual(sampled.at(-1), pts.at(-1));
  });

  it("preserves null gaps when downsampling nullable series", () => {
    const pts = [
      ...Array.from({ length: 50 }, (_, i) => ({ tSec: i, value: i })),
      { tSec: 50, value: null },
      { tSec: 51, value: null },
      ...Array.from({ length: 50 }, (_, i) => ({ tSec: 52 + i, value: i * 2 })),
    ];
    const sampled = downsampleNullableSeries(pts, 30);
    assert.ok(sampled.some((p) => p.value === null));
    const paths = buildTimeSeriesPaths(sampled, {
      width: 500,
      height: 150,
      durationSec: 102,
    });
    // Should contain two separate 'M' subpaths due to the null gap.
    assert.equal((paths.linePath.match(/\bM\b/g) ?? []).length, 2);
    assert.equal((paths.areaPath.match(/\bM\b/g) ?? []).length, 2);
  });

  it("computes stable domains and ticks for flat or empty values", () => {
    const emptyDom = computeNumericDomain([null, null], {
      fallbackMin: 10,
      fallbackMax: 20,
    });
    assert.deepEqual(emptyDom, { min: 10, max: 20 });

    const flatDom = computeNumericDomain([42, 42, 42], { minSpan: 2 });
    assert.ok(flatDom.max > flatDom.min);

    const ticks = computeTicks(0, 90, 4);
    assert.deepEqual(ticks, [0, 30, 60, 90]);
  });
});

describe("formatting & window helpers", () => {
  it("formats durations, paces, recovery time, and window tabs", () => {
    assert.equal(formatClockSec(0), "00:00");
    assert.equal(formatClockSec(1571.8), "26:12");
    assert.equal(formatClockSec(3661), "1:01:01");

    assert.equal(formatPaceMinPerKm(3.5), "3:30");
    assert.equal(formatPaceMinPerKm(null), "—");
    assert.equal(formatPaceMinPerKm(99), "—");

    assert.equal(formatRecoveryTime(0), "0 h");
    assert.equal(formatRecoveryTime(1800), "30 min");
    assert.equal(formatRecoveryTime(7200), "2.0 h");

    const parsed = makeSimpleParsedLog();
    assert.equal(filterWindowsByTab(parsed.windows, "Autolap").length, 2);
    assert.equal(filterWindowsByTab(parsed.windows, "Lap").length, 1);
    assert.equal(filterWindowsByTab(parsed.windows, "Summary").length, 1);

    const proj = projectGpsTrack(parsed.samples.gps, 600, 400, 24);
    const hitT = findNearestGpsTimeAtPoint(
      proj,
      proj.points[1].x,
      proj.points[1].y,
    );
    assert.equal(hitT, proj.points[1].tSec);
  });

  it("projects and builds charts cleanly on the real _tmp DeviceLog JSON if present", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const samplePath = resolve(here, "../../_tmp/6b25c198ea36ca56db84d80b.json");
    if (!existsSync(samplePath)) return;

    const raw = readFileSync(samplePath, "utf8");
    const parsed = parseDeviceLogJson(raw);
    const proj = projectGpsTrack(parsed.samples.gps, 640, 420, 28);
    assert.equal(proj.points.length, parsed.samples.gps.length);
    for (const p of proj.points) {
      assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y));
    }

    const colored = buildGpsColoredSegments(proj, parsed, "speed");
    assert.equal(colored.segments.length, proj.points.length - 1);
    assert.ok((colored.maxValue ?? 0) > 40);

    const altSeries = downsampleNullableSeries(
      parsed.samples.motion.map((m) => ({ tSec: m.tSec, value: m.altitudeM })),
      420,
    );
    const altPaths = buildTimeSeriesPaths(altSeries, {
      width: 800,
      height: 180,
      durationSec: parsed.durationSec,
    });
    assert.ok(altPaths.linePath.startsWith("M "));
    assert.ok(altPaths.areaPath.endsWith(" Z"));
  });
});
