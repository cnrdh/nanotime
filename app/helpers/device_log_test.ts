import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  activityTypeKey,
  alignWatchToRace,
  DeviceLogParseError,
  hzToBpm,
  hzToSpm,
  joulesToKcal,
  joulesToKj,
  MAX_DEVICE_LOG_BYTES,
  msToKmh,
  msToMinPerKm,
  parseDeviceLogJson,
  radiansToDegrees,
  sampleAtTime,
  tryParseDeviceLogJson,
} from "./device_log.ts";
import {
  clearFallbackWatchLogs,
  deleteWatchLog,
  getWatchLog,
  hasWatchLog,
  saveWatchLog,
  watchLogKey,
} from "./device_log_store.ts";

const makeFixtureRaw = (overrides?: {
  header?: Record<string, unknown>;
  samples?: Record<string, unknown>[];
  windows?: Record<string, unknown>[];
  device?: Record<string, unknown>;
}) =>
  JSON.stringify({
    DeviceLog: {
      Device: {
        Name: "Lima",
        SerialNumber: "204210003935",
        Info: {
          HW: "K26NC",
          SW: "2.20.30",
          BatteryDesignCapacity: 1000,
          BatteryFullCapacity: 880,
        },
        ...(overrides?.device ?? {}),
      },
      Header: {
        Activity: "null",
        ActivityType: 22,
        Altitude: { Min: 180, Max: 240 },
        Ascent: 50,
        AscentTime: 30,
        DateTime: "2026-12-18T15:00:50.000+01:00",
        Descent: 40,
        DescentTime: 15,
        DeviceLocation: "null",
        Distance: 600,
        DownhillCount: null,
        DownhillDescent: null,
        DownhillDistance: null,
        DownhillDuration: null,
        DownhillGrade: { Avg: null, Max: null },
        DownhillMaxDescent: null,
        DownhillMaxLength: null,
        DownhillSpeed: { Avg: null, Max: null },
        Duration: 60,
        EPOC: 12,
        Energy: 41840,
        Feeling: null,
        FitnessAge: null,
        FitnessAgeClassification: "NotAvailable",
        HrZones: {
          Zone1Duration: 10,
          Zone2Duration: 20,
          Zone2LowerLimit: 2.5,
          Zone3Duration: 30,
          Zone3LowerLimit: 2.75,
          Zone4Duration: 0,
          Zone4LowerLimit: 3.0,
          Zone5Duration: 0,
          Zone5LowerLimit: 3.25,
        },
        IsSupervised: false,
        MAXVO2: null,
        MoveType: null,
        Notes: "",
        PauseDuration: 5,
        PeakTrainingEffect: 2.4,
        Personal: { MaxHR: 3.5 },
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
        RecoveryTime: 1800,
        Settings: {
          AltiBaroProfile: "Altitude",
          AutoLap: { Distance: 500, Duration: null, Enabled: true },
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
        StepCount: 100,
        StepCountSupervised: null,
        Targets: {
          Distance: null,
          Duration: null,
          HeartRateZone: "None",
          PowerZone: "None",
          SpeedZone: "None",
        },
        TraingingLoadPeak: 31.4,
        VerticalSpeed: 0.2,
        ...(overrides?.header ?? {}),
      },
      Windows: overrides?.windows ?? [
        {
          TimeISO8601: "2026-12-18T15:01:20.000+01:00",
          Window: {
            ActivityId: 22,
            Type: "Autolap",
            Duration: 30,
            Distance: 300,
            DistanceMax: 300,
            Ascent: 25,
            AscentTime: 15,
            Descent: 10,
            DescentMax: 10,
            DescentTime: 5,
            Energy: 20920,
            RecoveryTime: 0,
            Speed: [{ Avg: 5, Max: 8, Min: 3 }],
            Altitude: [{ Avg: 200, Max: 220, Min: 185 }],
            VerticalSpeed: [{ Avg: 0.1, Max: 0.5, Min: -0.2 }],
            Cadence: [{ Avg: 2, Max: 2.5, Min: 1 }],
            HR: [{ Avg: 2.5, Max: 3.0, Min: 2.0 }],
            Power: [{ Avg: null, Max: null, Min: null }],
            Temperature: [{ Avg: null, Max: null, Min: null }],
            DownhillGrade: [{ Avg: null, Max: null, Min: null }],
            StrokeRate: [{ Avg: null, Max: null, Min: null }],
            Strokes: [{ Avg: null, Max: null, Min: null }],
            Swolf: [{ Avg: null, Max: null, Min: null }],
            SwimStyle: null,
          },
        },
      ],
      Samples: overrides?.samples ?? [
        // All 5 streams sharing the exact same TimeISO8601 at t = 10s
        {
          TimeISO8601: "2026-12-18T15:01:00.000+01:00",
          Events: [{ ArrayBegin: 0, Lap: { Type: "Start" } }],
        },
        {
          TimeISO8601: "2026-12-18T15:01:00.000+01:00",
          UTC: "2026-12-18T14:01:00.000+00:00",
          Latitude: Math.PI / 3, // 60 deg
          Longitude: Math.PI / 18, // 10 deg
          GPSAltitude: 190,
        },
        {
          TimeISO8601: "2026-12-18T15:01:00.000+01:00",
          EHPE: 6,
          EVPE: 10,
          NumberOfSatellites: 10,
          Satellite5BestSNR: 30,
        },
        {
          TimeISO8601: "2026-12-18T15:01:00.000+01:00",
          Altitude: 192,
          Speed: 5, // 18 km/h -> 15_20 bin
          Distance: 100,
          Cadence: 2, // 120 spm
          VerticalSpeed: 0.2,
          HR: 2.5, // 150 bpm
          Power: null,
          Temperature: null,
          AbsPressure: null,
          SeaLevelPressure: null,
        },
        {
          TimeISO8601: "2026-12-18T15:01:00.000+01:00",
          BatteryCharge: 0.8,
          BatteryCurrent: -0.04,
          BatteryVoltage: 3.9,
        },
        // Second timestamp at t = 20s for interpolation
        {
          TimeISO8601: "2026-12-18T15:01:10.000+01:00",
          UTC: "2026-12-18T14:01:10.000+00:00",
          Latitude: Math.PI / 3 + 0.002,
          Longitude: Math.PI / 18 + 0.004,
          GPSAltitude: 210,
        },
        {
          TimeISO8601: "2026-12-18T15:01:10.000+01:00",
          EHPE: 8,
          EVPE: 12,
          NumberOfSatellites: 12,
          Satellite5BestSNR: 34,
        },
        {
          TimeISO8601: "2026-12-18T15:01:10.000+01:00",
          Altitude: 212,
          Speed: 10, // 36 km/h -> 30_40 bin
          Distance: 200,
          Cadence: 3, // 180 spm
          VerticalSpeed: 0.6,
          HR: 3.0, // 180 bpm
          Power: null,
          Temperature: null,
          AbsPressure: null,
          SeaLevelPressure: null,
        },
        {
          TimeISO8601: "2026-12-18T15:01:10.000+01:00",
          BatteryCharge: 0.78,
          BatteryCurrent: -0.05,
          BatteryVoltage: 3.86,
        },
        {
          TimeISO8601: "2026-12-18T15:01:10.000+01:00",
          Events: [{ ArrayBegin: 0, Lap: { Type: "Distance" } }],
        },
      ],
    },
  });

describe("parseDeviceLogJson validation", () => {
  it("rejects empty, oversized, invalid JSON, and malformed DeviceLog shapes with typed codes", () => {
    assert.throws(
      () => parseDeviceLogJson("   "),
      (err: unknown) =>
        err instanceof DeviceLogParseError && err.code === "empty",
    );

    const oversized = " ".repeat(MAX_DEVICE_LOG_BYTES + 1);
    assert.throws(
      () => parseDeviceLogJson(oversized),
      (err: unknown) =>
        err instanceof DeviceLogParseError && err.code === "empty",
    );

    const oversizedJson = "x".repeat(MAX_DEVICE_LOG_BYTES + 1);
    assert.throws(
      () => parseDeviceLogJson(oversizedJson),
      (err: unknown) =>
        err instanceof DeviceLogParseError &&
        err.code === "too_large" &&
        err.details?.maxBytes === MAX_DEVICE_LOG_BYTES,
    );

    assert.throws(
      () => parseDeviceLogJson("{bad json"),
      (err: unknown) =>
        err instanceof DeviceLogParseError && err.code === "invalid_json",
    );

    assert.throws(
      () => parseDeviceLogJson("[1,2,3]"),
      (err: unknown) =>
        err instanceof DeviceLogParseError && err.code === "not_object",
    );

    assert.throws(
      () => parseDeviceLogJson("{}"),
      (err: unknown) =>
        err instanceof DeviceLogParseError && err.code === "missing_device_log",
    );

    assert.throws(
      () => parseDeviceLogJson(JSON.stringify({ DeviceLog: { Samples: [] } })),
      (err: unknown) =>
        err instanceof DeviceLogParseError && err.code === "missing_header",
    );

    assert.throws(
      () => parseDeviceLogJson(JSON.stringify({ DeviceLog: { Header: {} } })),
      (err: unknown) =>
        err instanceof DeviceLogParseError && err.code === "missing_samples",
    );

    assert.throws(
      () =>
        parseDeviceLogJson(
          JSON.stringify({
            DeviceLog: { Header: { Duration: 0, Distance: 0 }, Samples: [] },
          }),
        ),
      (err: unknown) =>
        err instanceof DeviceLogParseError && err.code === "unusable_empty",
    );

    const failed = tryParseDeviceLogJson("{bad");
    assert.equal(failed.ok, false);
    if (!failed.ok) assert.equal(failed.error.code, "invalid_json");
  });
});

describe("parseDeviceLogJson normalization, conversions & 5-stream parsing", () => {
  it("normalizes literal 'null' strings, converts units, computes levelTimeSec & speed histogram", () => {
    const parsed = parseDeviceLogJson(makeFixtureRaw());

    assert.equal(parsed.device.name, "Lima");
    assert.equal(parsed.device.batteryHealthPct, 88);
    assert.equal(parsed.header.activity, null);
    assert.equal(parsed.header.deviceLocation, null);
    assert.equal(parsed.header.notes, "");
    assert.equal(parsed.header.activityType, 22);
    assert.equal(parsed.header.activityTypeKey, "crossCountrySkiing");
    assert.equal(activityTypeKey(3), "running");
    assert.equal(activityTypeKey(9999), "unspecified");

    // Terrain time: 60 - 5 - 30 - 15 = 10s
    assert.equal(parsed.header.levelTimeSec, 10);
    assert.ok(Math.abs((parsed.header.energyKj ?? 0) - 41.84) < 1e-6);
    assert.ok(Math.abs((parsed.header.energyKcal ?? 0) - 10) < 1e-6);
    assert.equal(parsed.header.personalMaxHrBpm, 210);
    assert.equal(parsed.header.hrZones[1].lowerLimitBpm, 150);
    assert.equal(parsed.header.trainingLoadPeak, 31.4);

    // 5 independent streams
    assert.equal(parsed.samples.gps.length, 2);
    assert.equal(parsed.samples.gnss.length, 2);
    assert.equal(parsed.samples.motion.length, 2);
    assert.equal(parsed.samples.battery.length, 2);
    assert.equal(parsed.samples.events.length, 2);

    assert.ok(Math.abs(parsed.samples.gps[0].latDeg - 60) < 1e-9);
    assert.ok(Math.abs(parsed.samples.gps[0].lonDeg - 10) < 1e-9);
    assert.equal(parsed.samples.motion[0].speedKmh, 18);
    assert.equal(parsed.samples.motion[0].cadenceSpm, 120);
    assert.equal(parsed.samples.motion[0].hrBpm, 150);
    assert.equal(parsed.samples.battery[0].chargePct, 80);
    assert.equal(parsed.samples.battery[0].currentMa, -40);

    // Speed histogram: bin 15_20 (18 km/h for 10s) and 30_40 (36 km/h for 10s)
    const bin15_20 = parsed.speedHistogram.find((b) => b.key === "15_20");
    const bin30_40 = parsed.speedHistogram.find((b) => b.key === "30_40");
    assert.equal(bin15_20?.sampleCount, 1);
    assert.equal(bin30_40?.sampleCount, 1);
    assert.equal(bin15_20?.pct, 50);
    assert.equal(bin30_40?.pct, 50);

    // Windows
    assert.equal(parsed.windows.length, 1);
    assert.equal(parsed.windows[0].type, "Autolap");
    assert.equal(parsed.windows[0].startSec, 0);
    assert.equal(parsed.windows[0].endSec, 30);
    assert.equal(parsed.windows[0].speed.avgKmh, 18);
    assert.equal(parsed.windows[0].cadence.avgSpm, 120);
    assert.equal(parsed.windows[0].hr.avgBpm, 150);

    // Unit helpers sanity
    assert.ok(Math.abs(radiansToDegrees(Math.PI) - 180) < 1e-9);
    assert.equal(msToKmh(5), 18);
    assert.ok(Math.abs((msToMinPerKm(5) ?? 0) - 1000 / 300) < 1e-9);
    assert.equal(msToMinPerKm(0), null);
    assert.equal(hzToBpm(2), 120);
    assert.equal(hzToSpm(2.5), 150);
    assert.equal(joulesToKj(2500), 2.5);
    assert.equal(joulesToKcal(4184), 1);
  });

  it("binary-searches all 5 streams independently at identical TimeISO8601 and interpolates cleanly", () => {
    const parsed = parseDeviceLogJson(makeFixtureRaw());

    // Exact shared timestamp at t = 10s: all 5 streams must return independently without shadowing
    const at10 = sampleAtTime(parsed, 10);
    assert.ok(Math.abs((at10.gps.latDeg ?? 0) - 60) < 1e-9);
    assert.equal(at10.gnss.ehpeM, 6);
    assert.equal(at10.gnss.satellites, 10);
    assert.equal(at10.motion.speedKmh, 18);
    assert.equal(at10.motion.cadenceSpm, 120);
    assert.equal(at10.battery.chargePct, 80);
    assert.equal(at10.events.latest?.lapType, "Start");
    assert.equal(at10.activeWindows.length, 1);

    // Midpoint interpolation at t = 15s
    const at15 = sampleAtTime(parsed, 15);
    assert.ok(Math.abs((at15.gps.gpsAltitudeM ?? 0) - 200) < 1e-9);
    assert.ok(Math.abs((at15.motion.altitudeM ?? 0) - 202) < 1e-9);
    assert.ok(Math.abs((at15.motion.speedKmh ?? 0) - 27) < 1e-9);
    assert.ok(Math.abs((at15.motion.cadenceSpm ?? 0) - 150) < 1e-9);
    assert.ok(Math.abs((at15.motion.hrBpm ?? 0) - 165) < 1e-9);
    assert.ok(Math.abs((at15.battery.chargePct ?? 0) - 79) < 1e-9);
    assert.ok(Math.abs((at15.battery.currentMa ?? 0) - -45) < 1e-9);
    assert.equal(at15.gnss.ehpeM, 7);
    assert.equal(at15.gnss.satellites, 11);
  });
});

describe("alignWatchToRace", () => {
  it("aligns overlapping start/pass/finish markers and respects hideUnpairedIdeal", () => {
    const parsed = parseDeviceLogJson(makeFixtureRaw());
    const raceTimes = {
      status: "FIN",
      start: "2026-12-18T15:00:55.000+01:00[Europe/Oslo]",
      finish: "2026-12-18T15:01:15.000+01:00[Europe/Oslo]",
      used: "PT20S",
      passes: [
        {
          name: "Split 5 km",
          km: 5,
          elapsed: "PT10S",
          pass: {
            ns: String(
              BigInt(Date.parse("2026-12-18T15:01:05.000+01:00")) * 1_000_000n,
            ),
            z: "2026-12-18T15:01:05.000+01:00[Europe/Oslo]",
          },
        },
      ],
    };

    const aligned = alignWatchToRace(parsed, raceTimes);
    assert.equal(aligned.hidden, false);
    assert.equal(aligned.overlaps, true);
    assert.equal(aligned.offsetFromOfficialStartSec, -5);
    assert.equal(aligned.startMarker?.tSec, 5);
    assert.equal(aligned.passMarkers.length, 1);
    assert.equal(aligned.passMarkers[0].tSec, 15);
    assert.ok(aligned.passMarkers[0].latDeg !== null);
    assert.equal(aligned.finishMarker?.tSec, 25);
    assert.equal(aligned.markers.length, 3);

    // Must never leak hidden Ideal-time clocks
    const hiddenIdeal = alignWatchToRace(parsed, raceTimes, {
      hideUnpairedIdeal: true,
    });
    assert.equal(hiddenIdeal.hidden, true);
    assert.equal(hiddenIdeal.overlaps, false);
    assert.equal(hiddenIdeal.startMarker, null);
    assert.equal(hiddenIdeal.finishMarker, null);
    assert.equal(hiddenIdeal.passMarkers.length, 0);
    assert.equal(hiddenIdeal.markers.length, 0);
    assert.equal(hiddenIdeal.offsetFromOfficialStartSec, null);

    // Non-overlapping timestamps produce empty markers
    const disjoint = alignWatchToRace(parsed, {
      status: "FIN",
      start: "2026-12-18T12:00:00.000+01:00",
      finish: "2026-12-18T12:30:00.000+01:00",
    });
    assert.equal(disjoint.overlaps, false);
    assert.equal(disjoint.markers.length, 0);
  });

  it("suppresses redundant 'Finish' marker when passes already contains a finish pass at the same timestamp", () => {
    const parsed = parseDeviceLogJson(makeFixtureRaw());
    const aligned = alignWatchToRace(parsed, {
      status: "FIN",
      start: "2026-12-18T15:00:55.000+01:00[Europe/Oslo]",
      finish: "2026-12-18T15:01:15.000+01:00[Europe/Oslo]",
      used: "PT20S",
      passes: [
        {
          name: "5 km",
          km: 5,
          elapsed: "PT10S",
          pass: {
            z: "2026-12-18T15:01:05.000+01:00[Europe/Oslo]",
          },
        },
        {
          name: "Mål",
          role: "finish",
          km: 10,
          elapsed: "PT20S",
          pass: {
            z: "2026-12-18T15:01:15.000+01:00[Europe/Oslo]",
          },
        },
      ],
    });

    assert.equal(aligned.finishMarker?.tSec, 25);
    assert.deepEqual(
      aligned.markers.map((m) => [m.kind, m.label, m.tSec]),
      [
        ["start", "Start", 5],
        ["pass", "5 km", 15],
        ["pass", "Mål", 25],
      ],
    );

    // Also suppresses redundant Finish when a pass without role is within <= 0.05s of finish
    const nearAligned = alignWatchToRace(parsed, {
      status: "FIN",
      start: "2026-12-18T15:00:55.000+01:00",
      finish: "2026-12-18T15:01:15.000+01:00",
      passes: [
        {
          name: "Mål",
          pass: { z: "2026-12-18T15:01:15.030+01:00" },
        },
      ],
    });
    assert.deepEqual(
      nearAligned.markers.map((m) => m.label),
      ["Start", "Mål"],
    );
  });
});

describe("device_log_store fallback CRUD", () => {
  it("saves, reads, checks existence, replaces, and deletes watch logs", async () => {
    clearFallbackWatchLogs();
    const raceId = "01m9zqa0b2t4059d5ynjw670w1";
    const athleteId = "8466964";
    assert.equal(watchLogKey(raceId, athleteId), `${raceId}:${athleteId}`);
    assert.equal(await hasWatchLog(raceId, athleteId), false);
    assert.equal(await getWatchLog(raceId, athleteId), null);

    const rawText = makeFixtureRaw();
    const saved = await saveWatchLog({
      raceId,
      athleteId,
      fileName: "birk.json",
      rawText,
    });
    assert.equal(saved.id, `${raceId}:${athleteId}`);
    assert.equal(await hasWatchLog(raceId, athleteId), true);

    const loaded = await getWatchLog(raceId, athleteId);
    assert.equal(loaded?.fileName, "birk.json");
    assert.equal(loaded?.rawText, rawText);

    // Replace existing log
    await saveWatchLog({
      raceId,
      athleteId,
      fileName: "birk-v2.json",
      rawText: "{}",
    });
    assert.equal((await getWatchLog(raceId, athleteId))?.fileName, "birk-v2.json");

    // Delete
    assert.equal(await deleteWatchLog(raceId, athleteId), true);
    assert.equal(await hasWatchLog(raceId, athleteId), false);
    assert.equal(await getWatchLog(raceId, athleteId), null);
  });

  it("prefers newer fallback record over stale IndexedDB record after fallback write", async () => {
    clearFallbackWatchLogs();
    const raceId = "r1";
    const athleteId = "a1";
    const id = watchLogKey(raceId, athleteId);
    const staleIdbRecord = {
      id,
      raceId,
      athleteId,
      fileName: "stale.json",
      byteLength: 2,
      uploadedAt: "2026-12-18T10:00:00.000Z",
      rawText: "{}",
    };

    const originalIndexedDb = globalThis.indexedDB;
    let failWrites = true;
    const mockDb = {
      objectStoreNames: { contains: () => true },
      close: () => {},
      transaction: (_storeName: string, mode: string) => {
        const tx: Record<string, unknown> = {
          oncomplete: null,
          onerror: null,
          onabort: null,
          error: null,
          objectStore: () => ({
            put: () => {
              const req: Record<string, unknown> = { onsuccess: null };
              queueMicrotask(() => {
                if (failWrites) {
                  tx.error = new Error("quota exceeded");
                  (tx.onerror as (() => void) | null)?.();
                } else {
                  (req.onsuccess as (() => void) | null)?.();
                  (tx.oncomplete as (() => void) | null)?.();
                }
              });
              return req;
            },
            get: () => {
              const req: Record<string, unknown> = {
                result: staleIdbRecord,
                onsuccess: null,
              };
              queueMicrotask(() => {
                (req.onsuccess as (() => void) | null)?.();
                (tx.oncomplete as (() => void) | null)?.();
              });
              return req;
            },
            count: () => {
              const req: Record<string, unknown> = {
                result: 1,
                onsuccess: null,
              };
              queueMicrotask(() => {
                (req.onsuccess as (() => void) | null)?.();
                (tx.oncomplete as (() => void) | null)?.();
              });
              return req;
            },
            delete: () => {
              const req: Record<string, unknown> = { onsuccess: null };
              queueMicrotask(() => {
                if (mode === "readwrite") {
                  (req.onsuccess as (() => void) | null)?.();
                  (tx.oncomplete as (() => void) | null)?.();
                }
              });
              return req;
            },
          }),
        };
        return tx;
      },
    };

    try {
      (globalThis as unknown as { indexedDB: unknown }).indexedDB = {
        open: () => {
          const req: Record<string, unknown> = {
            result: mockDb,
            onupgradeneeded: null,
            onsuccess: null,
            onerror: null,
            onblocked: null,
          };
          queueMicrotask(() => {
            (req.onsuccess as (() => void) | null)?.();
          });
          return req;
        },
      };

      await saveWatchLog({
        raceId,
        athleteId,
        fileName: "newer-fallback.json",
        uploadedAt: "2026-12-18T12:00:00.000Z",
        rawText: "{\"fresh\":true}",
      });

      const loaded = await getWatchLog(raceId, athleteId);
      assert.equal(loaded?.fileName, "newer-fallback.json");
      assert.equal(await hasWatchLog(raceId, athleteId), true);
      assert.equal(await deleteWatchLog(raceId, athleteId), true);
    } finally {
      failWrites = false;
      (globalThis as unknown as { indexedDB: unknown }).indexedDB =
        originalIndexedDb;
      clearFallbackWatchLogs();
    }
  });
});

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const sampleJsonPath = resolve(repoRoot, "_tmp/6b25c198ea36ca56db84d80b.json");

describe("real sample DeviceLog fixture (guarded by existsSync)", () => {
  it("parses _tmp/6b25c198ea36ca56db84d80b.json completely when present", {
    skip: !existsSync(sampleJsonPath),
  }, () => {
    const raw = readFileSync(sampleJsonPath, "utf8");
    const parsed = parseDeviceLogJson(raw);

    assert.equal(parsed.device.name, "Lima");
    assert.equal(parsed.device.serialNumber, "204210003935");
    assert.equal(parsed.device.hw, "K26NC");
    assert.equal(parsed.device.sw, "2.20.30");
    assert.ok(Math.abs((parsed.device.batteryHealthPct ?? 0) - 87.78878) < 0.01);

    assert.equal(parsed.header.activity, null);
    assert.equal(parsed.header.activityType, 22);
    assert.equal(parsed.header.activityTypeKey, "crossCountrySkiing");
    assert.equal(parsed.header.distanceM, 10063);
    assert.equal(parsed.header.durationSec, 1571.824);
    assert.equal(parsed.header.ascentM, 159.1);
    assert.equal(parsed.header.descentM, 160.1);
    assert.equal(parsed.header.trainingLoadPeak, 31.4);
    assert.ok(Math.abs(parsed.header.levelTimeSec - 149.694) < 0.01);

    assert.equal(parsed.windows.length, 15);
    assert.equal(parsed.samples.gps.length, 1541);
    assert.equal(parsed.samples.gnss.length, 1566);
    assert.equal(parsed.samples.motion.length, 1562);
    assert.equal(parsed.samples.battery.length, 780);
    assert.equal(parsed.samples.events.length, 15);
    assert.equal(parsed.channelAvailability.totalSamples, 5464);

    // At 2026-12-18T15:01:01.452+01:00 (t = 10.116s), motion and battery share the exact timestamp
    const atShared = sampleAtTime(parsed, 10.116);
    assert.ok(atShared.motion.altitudeM !== null);
    assert.ok(atShared.battery.chargePct !== null);
    assert.ok(atShared.gps.latDeg !== null && atShared.gps.latDeg > 63 && atShared.gps.latDeg < 64);
    assert.ok(atShared.gps.lonDeg !== null && atShared.gps.lonDeg > 10 && atShared.gps.lonDeg < 11);
  });
});
