import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Starter } from "../../server/types.ts";
import {
  alignWatchToRace,
  parseDeviceLogJson,
  type RaceTimesInput,
} from "./device_log.ts";
import {
  buildGpsColoredSegments,
  projectGpsTrack,
} from "./watch_charts.ts";
import {
  buildWatchComparisonCandidates,
  computeWatchRivalComparison,
  formatSignedDeltaSec,
  parseIsoDurationSec,
  sampleRivalAtTime,
} from "./watch_comparison.ts";

const makeSyntheticLog = () => {
  const startIso = "2026-12-18T12:00:00.000+01:00";
  const startMs = Date.parse(startIso);
  const samples: Record<string, unknown>[] = [];
  // 20 minutes of 1 Hz motion + GPS samples: 0..600s climb (+90m), 600..900s flat, 900..1200s descent (-90m)
  for (let sec = 0; sec <= 1200; sec += 5) {
    const iso = new Date(startMs + sec * 1000).toISOString();
    const alt =
      sec <= 600
        ? 180 + (sec / 600) * 90
        : sec <= 900
        ? 270
        : 270 - ((sec - 900) / 300) * 90;
    const distM = (sec / 1200) * 5000;
    const speedMps = 5000 / 1200;
    samples.push({
      TimeISO8601: iso,
      Altitude: alt,
      Distance: distM,
      Speed: speedMps,
      Cadence: 1.0,
      VerticalSpeed: sec <= 600 ? 0.15 : sec <= 900 ? 0 : -0.3,
      Latitude: (63.377 + (sec / 1200) * 0.01) * (Math.PI / 180),
      Longitude: (10.313 + Math.sin(sec / 200) * 0.005) * (Math.PI / 180),
      GPSAltitude: alt + 1,
    });
  }
  return parseDeviceLogJson(
    JSON.stringify({
      DeviceLog: {
        Header: {
          DateTime: startIso,
          Duration: 1200,
          Distance: 5000,
          ActivityType: 22,
          Ascent: 90,
          Descent: 90,
          AscentTime: 600,
          DescentTime: 300,
        },
        Device: { Name: "Suunto Race" },
        Windows: [],
        Samples: samples,
      },
    }),
  );
};

const makeStarter = (
  id: string,
  bib: number,
  gn: string,
  fn: string,
  cat = "Menn junior",
  group = "5 km",
): Starter => ({
  id,
  bib,
  gn,
  fn,
  gender: "m",
  cat,
  group,
  club: "Test IL",
  tags: [],
  startplanned: "12:00:00",
});

describe("watch rival comparison & gain/loss analysis", () => {
  it("parses ISO durations and formats signed deltas cleanly", () => {
    assert.equal(parseIsoDurationSec("PT26M1.97S"), 1561.97);
    assert.equal(parseIsoDurationSec("PT1H2M3.5S"), 3723.5);
    assert.equal(parseIsoDurationSec("PT0S"), 0);
    assert.equal(parseIsoDurationSec(null), null);

    assert.equal(formatSignedDeltaSec(14.23), "+14.2 s");
    assert.equal(formatSignedDeltaSec(-8.66), "-8.7 s");
    assert.equal(formatSignedDeltaSec(173.9), "+2:53.9");
    assert.equal(formatSignedDeltaSec(-65.4), "-1:05.4");
    assert.equal(formatSignedDeltaSec(null), "—");
  });

  it("ranks same-class candidates, selects class winner by default, and finds neighbors", () => {
    const winner = makeStarter("w", 1, "Leopold", "Strand");
    const ahead = makeStarter("a", 2, "Eirik", "Aalberg");
    const birk = makeStarter("b", 3, "Birk", "Helgeland");
    const behind = makeStarter("c", 4, "Hans", "Rustad");
    const senior = makeStarter("s", 5, "Senior", "Skier", "Menn senior", "5 km");
    const dns = { ...makeStarter("d", 6, "No", "Start"), status: "DNS" as const };

    const results = new Map<string, RaceTimesInput>([
      ["w", { status: "FIN", used: "PT18M0S" }],
      ["a", { status: "FIN", used: "PT19M58S" }],
      ["b", { status: "FIN", used: "PT20M0S" }],
      ["c", { status: "FIN", used: "PT20M4S" }],
      ["s", { status: "FIN", used: "PT17M30S" }],
      ["d", { status: "DNS", used: null }],
    ]);

    const cset = buildWatchComparisonCandidates(
      [birk, behind, dns, senior, winner, ahead],
      results,
      birk,
    );

    assert.equal(cset.targetClassRank, 3);
    assert.equal(cset.classTotal, 4);
    assert.equal(cset.defaultRivalId, "w");
    assert.equal(cset.classWinner?.id, "w");
    assert.equal(cset.classWinner?.isClassWinner, true);
    assert.equal(cset.justAhead?.id, "a");
    assert.equal(cset.justBehind?.id, "c");
    // Same-class candidates appear before other same-course classes, DNS excluded
    assert.deepEqual(
      cset.candidates.map((c) => c.id),
      ["w", "a", "c", "s"],
    );
    assert.equal(cset.classWinner?.totalDeltaSec, 120);
    assert.equal(cset.justAhead?.totalDeltaSec, 2);
    assert.equal(cset.justBehind?.totalDeltaSec, -4);
  });

  it("computes per-segment gain/loss, terrain fusion, class leg rank, delta map colors, and live ghost position", () => {
    const parsed = makeSyntheticLog();
    const startMs = Date.parse("2026-12-18T12:00:00.000+01:00");
    const isoAt = (sec: number) => new Date(startMs + sec * 1000).toISOString();

    const birk = makeStarter("b", 3, "Birk", "Helgeland");
    const rival = makeStarter("a", 2, "Eirik", "Aalberg");
    const winner = makeStarter("w", 1, "Leopold", "Strand");

    const birkTimes: RaceTimesInput = {
      status: "FIN",
      start: isoAt(0),
      finish: isoAt(1200),
      used: "PT20M0S",
      passes: [
        { name: "2.5 km", km: 2.5, elapsed: "PT10M0S", pass: { z: isoAt(600) } },
        { name: "3.75 km", km: 3.75, elapsed: "PT15M0S", pass: { z: isoAt(900) } },
        { name: "Mål", role: "finish", km: 5, elapsed: "PT20M0S", pass: { z: isoAt(1200) } },
      ],
    };
    const rivalTimes: RaceTimesInput = {
      status: "FIN",
      start: isoAt(0),
      finish: isoAt(1198),
      used: "PT19M58S",
      passes: [
        // Rival faster on climb (-20s), slower on flat (+10s), slower on descent (+8s) -> Birk loses 2s total
        { name: "2.5 km", km: 2.5, elapsed: "PT9M40S" },
        { name: "3.75 km", km: 3.75, elapsed: "PT14M50S" },
        { name: "Mål", role: "finish", km: 5, elapsed: "PT19M58S" },
      ],
    };
    const winnerTimes: RaceTimesInput = {
      status: "FIN",
      start: isoAt(0),
      finish: isoAt(1100),
      used: "PT18M20S",
      passes: [
        { name: "2.5 km", km: 2.5, elapsed: "PT9M0S" },
        { name: "3.75 km", km: 3.75, elapsed: "PT13M45S" },
        { name: "Mål", role: "finish", km: 5, elapsed: "PT18M20S" },
      ],
    };

    const results = new Map<string, RaceTimesInput>([
      ["b", birkTimes],
      ["a", rivalTimes],
      ["w", winnerTimes],
    ]);
    const cset = buildWatchComparisonCandidates(
      [birk, rival, winner],
      results,
      birk,
    );
    const alignment = alignWatchToRace(parsed, birkTimes);
    const comp = computeWatchRivalComparison({
      parsed,
      alignment,
      targetTimes: birkTimes,
      rival: cset.justAhead!,
      rivalTimes,
      classPeerTimes: [birkTimes, rivalTimes, winnerTimes],
    });

    assert.ok(comp);
    assert.equal(comp.segments.length, 3);

    // Segment 0: climb (+90m), Birk lost +20s, legRank 3/3
    assert.equal(comp.segments[0].terrain, "climb");
    assert.equal(comp.segments[0].deltaSec, 20);
    assert.equal(comp.segments[0].cumDeltaSec, 20);
    assert.equal(comp.segments[0].legRank, 3);
    assert.equal(comp.segments[0].legTotal, 3);

    // Segment 1: rolling/flat, Birk gained -10s, cumDeltaSec = +10s, legRank 2/3
    assert.equal(comp.segments[1].terrain, "rolling");
    assert.equal(comp.segments[1].deltaSec, -10);
    assert.equal(comp.segments[1].cumDeltaSec, 10);
    assert.equal(comp.segments[1].legRank, 2);

    // Segment 2: descent (-90m), Birk gained -8s, cumDeltaSec = +2s, legRank 1/3 (faster than both rival 308s and winner 275s? Winner did 275s so Birk 300s is rank 2)
    assert.equal(comp.segments[2].terrain, "descent");
    assert.equal(comp.segments[2].deltaSec, -8);
    assert.equal(comp.segments[2].cumDeltaSec, 2);
    assert.equal(comp.segments[2].legRank, 2);

    assert.equal(comp.lostSec, 20);
    assert.equal(comp.gainedSec, 18);
    assert.equal(comp.worstSegment?.index, 0);
    assert.equal(comp.bestSegment?.index, 1); // -10/1.25 = -8 s/km beats -8/1.25 = -6.4 s/km
    assert.equal(comp.terrainSummary.climb.deltaSec, 20);
    assert.equal(comp.terrainSummary.rolling.deltaSec, -10);
    assert.equal(comp.terrainSummary.descent.deltaSec, -8);

    // Live sampling & virtual ghost position at t=600s (Birk at 2.5km; rival passed 2.5km at 580s so ghost is already 20s into segment 1!)
    const mid = sampleRivalAtTime(comp, 600);
    assert.equal(mid.cumDeltaSec, 20);
    assert.equal(mid.ghostStatus, "racing");
    assert.ok(mid.ghostWatchSec !== null && mid.ghostWatchSec > 600);

    // Map "delta" color mode produces colored segments
    const proj = projectGpsTrack(parsed.samples.gps, 560, 360, 28);
    const deltaMap = buildGpsColoredSegments(proj, parsed, "delta", comp);
    assert.equal(deltaMap.unitKind, "delta");
    assert.ok(deltaMap.segments.length > 10);
    assert.ok(deltaMap.minValue !== null && deltaMap.minValue < 0);
    assert.ok(deltaMap.maxValue !== null && deltaMap.maxValue > 0);
  });

  it("validates Birk Helgeland's real watch log against class winner and neighbor #82 when local fixtures exist", async () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
    const logPath = resolve(repoRoot, "_tmp/6b25c198ea36ca56db84d80b.json");
    const dbPath = resolve(repoRoot, "server/t0.db");
    if (!existsSync(logPath) || !existsSync(dbPath)) return;

    const req = createRequire(import.meta.url);
    const { DatabaseSync } = req("node:sqlite") as {
      DatabaseSync: new (
        path: string,
        opts?: { readOnly?: boolean },
      ) => {
        prepare: (sql: string) => { all: (...args: unknown[]) => unknown[] };
        close: () => void;
      };
    };
    const db = new DatabaseSync(`file:${dbPath}?immutable=1`, { readOnly: true });
    try {
      const raceId = "01m9zqa0b2t4059d5ynjw670w1";
      const athRows = db
        .prepare("SELECT data FROM race_athletes WHERE race_id = ?")
        .all(raceId) as { data: string }[];
      const resRows = db
        .prepare("SELECT data FROM race_results WHERE race_id = ?")
        .all(raceId) as { data: string }[];
      if (athRows.length === 0 || resRows.length === 0) return;

      const athletes = athRows.map((r) => JSON.parse(r.data) as Starter);
      const birk = athletes.find((a) => a.id === "8466964");
      if (!birk) return;

      const results = new Map<string, RaceTimesInput>();
      for (const r of resRows) {
        const parsedRow = JSON.parse(r.data) as {
          athleteId: string;
          status: string;
          startNs?: { __bigint: string } | null;
          finishNs?: { __bigint: string } | null;
          usedDurationIso?: string | null;
          passes?: {
            name: string;
            role?: string;
            km?: number;
            elapsedIso?: string | null;
            ns?: { __bigint: string };
          }[];
        };
        const toIso = (nsObj: { __bigint: string } | null | undefined) =>
          nsObj?.__bigint
            ? new Date(Number(BigInt(nsObj.__bigint) / 1_000_000n)).toISOString()
            : null;
        results.set(parsedRow.athleteId, {
          status: parsedRow.status,
          start: toIso(parsedRow.startNs),
          finish: toIso(parsedRow.finishNs),
          used: parsedRow.usedDurationIso ?? null,
          passes: (parsedRow.passes ?? []).map((p) => ({
            name: p.name,
            role: p.role,
            km: p.km,
            elapsed: p.elapsedIso ?? null,
            pass: p.ns?.__bigint ? { ns: p.ns.__bigint } : undefined,
          })),
        });
      }

      const parsed = parseDeviceLogJson(readFileSync(logPath, "utf8"));
      const birkTimes = results.get(birk.id)!;
      const alignment = alignWatchToRace(parsed, birkTimes);
      const cset = buildWatchComparisonCandidates(athletes, results, birk);

      assert.equal(cset.targetClassRank, 83);
      assert.equal(cset.classWinner?.name, "Leopold Strand");
      assert.equal(cset.justAhead?.name, "Eirik Hauer Aalberg");

      const classPeers = athletes
        .filter((a) => a.cat === birk.cat)
        .map((a) => results.get(a.id))
        .filter((x): x is RaceTimesInput => Boolean(x));

      const vsWinner = computeWatchRivalComparison({
        parsed,
        alignment,
        targetTimes: birkTimes,
        rival: cset.classWinner!,
        rivalTimes: results.get(cset.classWinner!.id),
        classPeerTimes: classPeers,
      });
      assert.ok(vsWinner);
      assert.equal(vsWinner.segments.length, 12);
      assert.ok(Math.abs((vsWinner.totalDeltaSec ?? 0) - 173.98) < 0.2);

      const vsAhead = computeWatchRivalComparison({
        parsed,
        alignment,
        targetTimes: birkTimes,
        rival: cset.justAhead!,
        rivalTimes: results.get(cset.justAhead!.id),
        classPeerTimes: classPeers,
      });
      assert.ok(vsAhead);
      assert.equal(vsAhead.segments.length, 12);
      // Birk gained substantial time on Lap 2 vs #82 (over 20s gained across segments)
      assert.ok(vsAhead.gainedSec > 20);
      assert.ok(Math.abs((vsAhead.totalDeltaSec ?? 0) - 1.4) < 0.2);
    } finally {
      db.close();
    }
  });
});
