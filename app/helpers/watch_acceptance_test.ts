import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { routes } from "../routing/routes.ts";
import {
  alignWatchToRace,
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

    assert.ok(filterWindowsByTab(parsed.windows, "Autolap").length >= 1);
    assert.ok(filterWindowsByTab(parsed.windows, "Lap").length >= 1);
    assert.ok(filterWindowsByTab(parsed.windows, "Summary").length >= 1);

    assert.equal(await deleteWatchLog(raceId, athleteId), true);
    assert.equal(await hasWatchLog(raceId, athleteId), false);
    clearFallbackWatchLogs();
  };

  it("completes full store -> parse -> sample -> align -> chart pipeline on inline DeviceLog fixture", async () => {
    await runPipelineForLog(makeFullAcceptanceFixture(), "birk-fixture.json", {
      expectedMinSamples: 10,
    });
  });

  it("completes full pipeline on real _tmp/6b25c198ea36ca56db84d80b.json when present", {
    skip: !existsSync(sampleJsonPath),
  }, async () => {
    const raw = readFileSync(sampleJsonPath, "utf8");
    await runPipelineForLog(raw, "6b25c198ea36ca56db84d80b.json", {
      expectedMinSamples: 5464,
    });
  });
});

describe("Watch black-box acceptance: CSS Grid, icons, i18n & git branch invariants", () => {
  it("enforces pure CSS Grid with zero Flexbox in watch-upload.css and watch-sheet.css", () => {
    for (const relPath of [
      "app/css/watch-upload.css",
      "app/css/watch-sheet.css",
    ]) {
      const css = readFileSync(resolve(repoRoot, relPath), "utf8");
      assert.equal(
        /\bdisplay\s*:\s*(?:inline-)?flex\b/i.test(css),
        false,
        `${relPath} must not contain display: flex or inline-flex`,
      );
      assert.equal(
        /\bflex-(?:direction|wrap|grow|shrink|basis|flow)\s*:/i.test(css),
        false,
        `${relPath} must not contain flex-* properties`,
      );
      assert.equal(
        /\bdisplay\s*:\s*(?:inline-)?grid\b/i.test(css),
        true,
        `${relPath} must use CSS Grid`,
      );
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

  it("lives on feature branch feat/watch-device-log branched from main", () => {
    if (!existsSync(resolve(repoRoot, ".git"))) return;
    const branch = execFileSync("git", ["branch", "--show-current"], {
      cwd: repoRoot,
      encoding: "utf8",
    }).trim();
    assert.equal(branch, "feat/watch-device-log");
    assert.notEqual(branch, "main");
    assert.notEqual(branch, "master");

    // Verify main is an ancestor of HEAD (branched directly from main).
    execFileSync("git", ["merge-base", "--is-ancestor", "main", "HEAD"], {
      cwd: repoRoot,
    });
  });
});
