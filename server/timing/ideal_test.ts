import "../helpers/temporal_polyfill.ts";
import { existsSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseEmitText } from "../ingest/emit/parse.ts";
import { SqliteStorage } from "../storage/sqlite.ts";
import { InMemoryStorage } from "../storage/memory.ts";
import type { RaceResultRecord } from "../storage/types.ts";
import type { Race, Starter } from "../types.ts";
import {
  computeAthleteResult,
  computePlannedStartNs,
  processIncidentIntoSignals,
  recomputeRaceResults,
} from "./engine.ts";
import {
  assignIdealBucketRanks,
  buildSelectedIdealPassKeys,
  buildTagToAthleteIdsMap,
  computeIdealDiagnostics,
  filterRawEmitLinesForPublicIdeal,
  formatIdealFinishPair,
  formatIdealRunsPair,
  getPairedIdealAthleteIds,
  getSelectedIdealEventIds,
  isEventVisibleToPublicIdeal,
  redactResultForPublicIdeal,
} from "./ideal.ts";
import { reduceRaceState, reduceRaceStateFromStorage } from "./reduce_race.ts";
import type { TimeSignalEvent } from "./signal_event.ts";

const zdtNs = (iso: string): bigint =>
  Temporal.ZonedDateTime.from(iso).epochNanoseconds;

const makeIdeal2026Race = (overrides: Partial<Race> = {}): Race =>
  ({
    id: "race-ideal-2026-test",
    name: "Klubbmesterskap 2026",
    competition: "ideal",
    startType: "mass",
    public: true,
    timing: {
      resolution: 1000,
      minElapsedSeconds: 2,
      bucketResolutionMs: 1000,
    },
    runs: [
      {
        run: 1,
        label: "Run 1",
        start: "18:15:00",
        end: "18:29:00",
        durationMinutes: 14,
        minElapsedSeconds: 2,
      },
      {
        run: 2,
        label: "Run 2",
        start: "18:35:00",
        end: "18:49:00",
        durationMinutes: 14,
        minElapsedSeconds: 2,
      },
    ],
    active: {
      from: "2026-04-20T18:00:00+02:00[Europe/Oslo]" as unknown as Temporal.ZonedDateTime,
      until: "2026-04-20T21:00:00+02:00[Europe/Oslo]" as unknown as Temporal.ZonedDateTime,
      timeZone: "Europe/Oslo",
    },
    // Intentionally mirrors Klubbmesterskap 2026 in t0.db:
    // - race.timers includes a start timer + finish timer 870100044
    // - race.groups[0].name ("1 km") differs from athlete.group ("1 km idealtid")
    //   and group.timers[0].role is "pass" rather than "finish"
    timers: [
      { id: "876100008", serial: 876100008, name: "Start", role: "start" },
      { id: "870100044", serial: 870100044, name: "Mål", role: "finish" },
    ] as unknown as Race["timers"],
    groups: [
      {
        name: "1 km",
        timers: [
          { id: "pass-1", name: "Mål", role: "pass", ids: ["870100044"] },
        ],
      },
    ] as Race["groups"],
    classes: [],
    courses: [],
    orgs: [],
    starts: [],
    updated: "2026-04-20T19:00:00Z",
    ...overrides,
  }) as unknown as Race;

const splitFullName = (fullName: string): { gn: string; fn: string } => {
  const trimmed = fullName.trim();
  const idx = trimmed.lastIndexOf(" ");
  if (idx <= 0) return { gn: trimmed, fn: "" };
  return {
    gn: trimmed.slice(0, idx),
    fn: trimmed.slice(idx + 1),
  };
};

const makeIdealStarter = (
  bib: number,
  tag: number | string,
  fullName: string,
  overrides: Partial<Starter> = {},
): Starter => {
  const { gn, fn } = splitFullName(fullName);
  const tagStr = String(tag);
  return {
    id: `ath-${bib}`,
    bib,
    gn,
    fn,
    gender: "",
    cat: "Idealtid",
    group: "1 km idealtid",
    club: "Kvaløysletta Skilag",
    tag1: tagStr,
    tags: [tagStr],
    startplanned: "18:15:00",
    ...overrides,
  };
};

/**
 * Representative 2026 Ideal-time subset (always runs in any sandbox):
 * - 4 tied rank-1 (<1 s) finishers from 2026 (bibs 223, 233, 225, 260)
 * - 2 tied rank-2 (<2 s) finishers (bibs 258, 206)
 * - 1 rank-3 (<3 s) finisher (bib 211)
 * - Empty <4 s bucket skipped -> rank-4 (<5 s) finisher (bib 252)
 * - Rank-5 (<6 s) bib 247 with 5 pre-race out-of-window passings on tag 47
 * - Rank-6 (<9 s) bib 262 with a duplicate Run 1 passing on tag 62 (first kept)
 * - Rank-7 (<29 s) bib 213 with 1 post-race out-of-window passing on tag 13
 * - Rank-8 (<115 s) bib 290
 * - Single-run tag 46 (bib 246) excluded from Ideal leaderboard
 * - Synthetic exact 0 ms tie (bib 299, tag 99) tested in a dedicated case
 */
const EMBEDDED_2026_ATHLETES: Starter[] = [
  makeIdealStarter(206, 6, "Jonas Malmo Skogstad"),
  makeIdealStarter(211, 11, "Birk Helgeland"),
  makeIdealStarter(213, 13, "Judith Nyland"),
  makeIdealStarter(223, 23, "Henry Antonius Brokstad"),
  makeIdealStarter(225, 25, "Konrad Mestad"),
  makeIdealStarter(233, 33, "Kasper Lia Jenssen"),
  makeIdealStarter(246, 46, "Sivert Sagerup-Nordkild"),
  makeIdealStarter(247, 47, "Conrad Helgeland"),
  makeIdealStarter(252, 52, "Ville Aksel Gulle Brokstad"),
  makeIdealStarter(258, 58, "William Bratteng Holdahl"),
  makeIdealStarter(260, 60, "Elida Heide Røsæg"),
  makeIdealStarter(262, 62, "Walter Birkelund"),
  makeIdealStarter(290, 90, "Erle Heimlund Kristoffersen"),
];

const EMBEDDED_2026_EMIT_LINES: readonly string[] = [
  // 5 pre-race out-of-window passings for tag 47
  "!28583838\tY870100044\tBM\tE15:48:20.596\tT02:39:49.761\tN47\tC248\tO0\tM86\tz2026-04-20 15:48:20\t",
  "!28583839\tY870100044\tBM\tE15:48:32.657\tT02:40:01.821\tN47\tC248\tO0\tM87\tz2026-04-20 15:48:32\t",
  "!28583840\tY870100044\tBM\tE16:33:27.334\tT03:24:56.476\tN47\tC248\tO0\tM88\tz2026-04-20 16:33:27\t",
  "!28583841\tY870100044\tBM\tE16:33:47.487\tT03:25:16.629\tN47\tC248\tO0\tM89\tz2026-04-20 16:33:47\t",
  "!28583842\tY870100044\tBM\tE16:34:02.030\tT03:25:31.172\tN47\tC248\tO0\tM90\tz2026-04-20 16:34:02\t",
  // Run 1 valid passings (including tag 46 single-run & tag 62 first pass)
  "!28583847\tY870100044\tBM\tE18:17:45.808\tT00:41:29.025\tN11\tC248\tO0\tM95\tz2026-04-20 18:17:45\t",
  "!28583848\tY870100044\tBM\tE18:17:45.849\tT00:43:54.360\tN6\tC248\tO0\tM96\tz2026-04-20 18:17:45\t",
  "!28583852\tY870100044\tBM\tE18:18:39.465\tT01:03:40.167\tN46\tC248\tO0\tM100\tz2026-04-20 18:18:39\t",
  "!28583865\tY870100044\tBM\tE18:19:48.684\tT00:33:10.951\tN25\tC248\tO0\tM113\tz2026-04-20 18:19:48\t",
  "!28583867\tY870100044\tBM\tE18:19:51.442\tT00:20:36.361\tN33\tC248\tO0\tM115\tz2026-04-20 18:19:51\t",
  "!28583876\tY870100044\tBM\tE18:20:27.726\tT00:09:07.536\tN62\tC248\tO0\tM124\tz2026-04-20 18:20:27\t",
  "!28583877\tY870100044\tBM\tE18:20:29.711\tT04:36:52.900\tN52\tC248\tO0\tM125\tz2026-04-20 18:20:29\t",
  "!28583889\tY870100044\tBM\tE18:21:30.783\tT00:34:58.403\tN23\tC248\tO0\tM137\tz2026-04-20 18:21:30\t",
  "!28583890\tY870100044\tBM\tE18:21:54.963\tT00:40:00.113\tN60\tC248\tO0\tM138\tz2026-04-20 18:21:55\t",
  "!28583900\tY870100044\tBM\tE18:23:33.138\tT00:15:42.600\tN58\tC248\tO0\tM148\tz2026-04-20 18:23:33\t",
  "!28583902\tY870100044\tBM\tE18:23:59.384\tT00:35:51.235\tN47\tC248\tO0\tM150\tz2026-04-20 18:23:59\t",
  "!28583904\tY870100044\tBM\tE18:24:24.401\tT00:49:42.798\tN13\tC248\tO0\tM152\tz2026-04-20 18:24:24\t",
  "!28583907\tY870100044\tBM\tE18:25:03.672\tT04:25:13.446\tN90\tC248\tO0\tM155\tz2026-04-20 18:25:03\t",
  // Duplicate in-window Run 1 passing for tag 62 (must be ignored)
  "!28583909\tY870100044\tBM\tE18:25:30.085\tT00:14:09.889\tN62\tC248\tO0\tM157\tz2026-04-20 18:25:30\t",
  // Run 2 valid passings
  "!28583912\tY870100044\tBM\tE18:37:43.429\tT01:01:26.613\tN11\tC248\tO0\tM160\tz2026-04-20 18:37:43\t",
  "!28583913\tY870100044\tBM\tE18:37:44.440\tT01:03:52.915\tN6\tC248\tO0\tM161\tz2026-04-20 18:37:44\t",
  "!28583929\tY870100044\tBM\tE18:39:49.215\tT00:53:11.462\tN25\tC248\tO0\tM177\tz2026-04-20 18:39:49\t",
  "!28583930\tY870100044\tBM\tE18:39:51.022\tT00:40:35.904\tN33\tC248\tO0\tM178\tz2026-04-20 18:39:51\t",
  "!28583937\tY870100044\tBM\tE18:40:19.442\tT00:28:59.221\tN62\tC248\tO0\tM185\tz2026-04-20 18:40:19\t",
  "!28583939\tY870100044\tBM\tE18:40:33.853\tT00:17:19.789\tN52\tC248\tO0\tM187\tz2026-04-20 18:40:33\t",
  "!28583951\tY870100044\tBM\tE18:41:30.973\tT00:54:58.560\tN23\tC248\tO0\tM199\tz2026-04-20 18:41:31\t",
  "!28583954\tY870100044\tBM\tE18:41:55.741\tT01:00:00.863\tN60\tC248\tO0\tM202\tz2026-04-20 18:41:55\t",
  "!28583958\tY870100044\tBM\tE18:43:31.901\tT00:35:41.334\tN58\tC248\tO0\tM206\tz2026-04-20 18:43:31\t",
  "!28583963\tY870100044\tBM\tE18:44:04.861\tT00:55:56.688\tN47\tC248\tO0\tM211\tz2026-04-20 18:44:04\t",
  "!28583967\tY870100044\tBM\tE18:44:53.175\tT01:10:11.535\tN13\tC248\tO0\tM215\tz2026-04-20 18:44:53\t",
  "!28583972\tY870100044\tBM\tE18:46:58.461\tT00:07:30.973\tN90\tC248\tO0\tM220\tz2026-04-20 18:46:58\t",
  // Post-race out-of-window passing for tag 13
  "!28583973\tY870100044\tBM\tE18:51:07.770\tT01:16:26.118\tN13\tC248\tO0\tM221\tz2026-04-20 18:51:07\t",
];

const FIXTURE_DIR = "/home/che/@cnrdh/ski_deno/data/2026-04-20";
const FIXTURE_JSON_PATH = `${FIXTURE_DIR}/fixture_2026.json`;
const FIXTURE_NDJSON_PATH = `${FIXTURE_DIR}/emit_870100044_2026-04-20.ndjson`;
const FIXTURE_TXT_PATH = `${FIXTURE_DIR}/emit_870100044_2026-04-20.txt`;

describe("Ideal-time & Multi-Run Engine (M1 & M2 Acceptance)", () => {
  it("scores the embedded 2026 Ideal-time subset accurately with tied buckets, dense ranks, OOW exclusion, duplicate dedup, and SqliteStorage round-trip", async () => {
    const storage = new SqliteStorage(":memory:");
    const race = makeIdeal2026Race();
    await storage.saveRace(race);
    await storage.saveRaceAthletes(race.id, EMBEDDED_2026_ATHLETES);

    for (const line of EMBEDDED_2026_EMIT_LINES) {
      await processIncidentIntoSignals({
        race,
        incident: { OriginalMessage: line },
        storage,
      });
    }

    const savedResults = await recomputeRaceResults(race, storage);
    assert.equal(savedResults.length, EMBEDDED_2026_ATHLETES.length);

    // Verify SqliteStorage round-trip preserves `runs` (BigInt ns) and `ideal`
    const listedResults = await storage.listRaceResults(race.id);
    assert.equal(listedResults.length, EMBEDDED_2026_ATHLETES.length);
    const resultsById = new Map(listedResults.map((r) => [r.athleteId, r]));
    const athletesById = new Map(EMBEDDED_2026_ATHLETES.map((a) => [a.id, a]));
    const groups = assignIdealBucketRanks(race, resultsById, athletesById);

    // 12 paired finishers across 8 non-empty buckets (empty <4 s skipped -> <5 s is rank 4)
    assert.equal(groups.length, 8);
    assert.deepEqual(
      groups.map((g) => ({
        bucketSeconds: g.bucketSeconds,
        rank: g.rank,
        count: g.entries.length,
      })),
      [
        { bucketSeconds: 1, rank: 1, count: 4 },
        { bucketSeconds: 2, rank: 2, count: 2 },
        { bucketSeconds: 3, rank: 3, count: 1 },
        { bucketSeconds: 5, rank: 4, count: 1 },
        { bucketSeconds: 6, rank: 5, count: 1 },
        { bucketSeconds: 9, rank: 6, count: 1 },
        { bucketSeconds: 29, rank: 7, count: 1 },
        { bucketSeconds: 115, rank: 8, count: 1 },
      ],
    );

    // Rank 1 (<1 s) exact 4 skiers and Run 1 / Run 2 deterministic formatting
    const rank1 = groups[0].entries;
    assert.deepEqual(
      rank1.map((e) => ({
        bib: e.athlete.bib,
        diff: e.ideal.diffFormatted,
        diffMs: e.ideal.diffMs,
        runs: formatIdealRunsPair(e.ideal),
        finish: formatIdealFinishPair(e.ideal),
      })),
      [
        {
          bib: 223,
          diff: "0.190",
          diffMs: 190,
          runs: "06:30.783 / 06:30.973",
          finish: "18:21:30 / 18:41:30",
        },
        {
          bib: 233,
          diff: "0.420",
          diffMs: 420,
          runs: "04:51.442 / 04:51.022",
          finish: "18:19:51 / 18:39:51",
        },
        {
          bib: 225,
          diff: "0.531",
          diffMs: 531,
          runs: "04:48.684 / 04:49.215",
          finish: "18:19:48 / 18:39:49",
        },
        {
          bib: 260,
          diff: "0.778",
          diffMs: 778,
          runs: "06:54.963 / 06:55.741",
          finish: "18:21:54 / 18:41:55",
        },
      ],
    );

    // Tag 62 kept its first Run 1 passing (05:27.726 @ 18:20:27), ignoring 18:25:30 duplicate
    const tag62 = resultsById.get("ath-262");
    assert.equal(tag62?.ideal?.diffMs, 8284);
    assert.equal(tag62?.ideal?.run1.used, "05:27.726");
    assert.equal(tag62?.ideal?.run2.used, "05:19.442");
    assert.equal(tag62?.runs?.length, 2);
    assert.equal(typeof tag62?.runs?.[0].startNs, "bigint");
    assert.equal(typeof tag62?.runs?.[0].usedNs, "bigint");

    // Tag 46 (single-run only) is excluded from Ideal leaderboard and has status STARTED
    const tag46 = resultsById.get("ath-246");
    assert.equal(tag46?.ideal, undefined);
    assert.equal(tag46?.status, "STARTED");
    assert.equal(tag46?.usedNs, null);
    assert.equal(tag46?.finishNs, null);
    assert.equal(tag46?.passes.length, 0);
    assert.equal(tag46?.runs?.[0].usedDurationIso, "PT3M39.465S");
    assert.equal(tag46?.runs?.[1].finishNs, null);

    // Diagnostics reflect exact counts
    const signals = await storage.listRaceTagSignals(race.id);
    const diag = computeIdealDiagnostics(race, signals, EMBEDDED_2026_ATHLETES);
    assert.equal(diag.run1Count, 13);
    assert.equal(diag.run2Count, 12);
    assert.equal(diag.pairedCount, 12);
    assert.equal(diag.outOfWindowCount, 6);
    assert.equal(diag.duplicateInWindowCount, 1);
    assert.equal(diag.unpairedRun1.length, 1);
    assert.equal(diag.unpairedRun1[0].tag, "46");
    assert.equal(diag.unpairedRun1[0].run1Used, "03:39.465");
    assert.equal(diag.unpairedRun2.length, 0);

    await storage.close();
  });

  it(
    "matches full 2026 Klubbmesterskap fixture (62/62 results, 34/34 groups, 136 Emit incidents, SqliteStorage round-trip)",
    { skip: !existsSync(FIXTURE_JSON_PATH) },
    async () => {
      interface Fixture2026 {
        stats: {
          totalRawIncidents: number;
          athletesCount: number;
          run1Passings: number;
          run2Passings: number;
          pairedResults: number;
          singleRunOnlyTags: number[];
          groupsCount: number;
        };
        athletes: Array<{ bib: number; tag: number; name: string }>;
        expectedGroups: Array<{
          bucketSeconds: number;
          label: string;
          rank: number;
          count: number;
        }>;
        expectedResults: Array<{
          rank: number;
          bucketSeconds: number;
          diffMs: number;
          diff: string;
          bib: number;
          tag: number;
          name: string;
          run1: {
            ms: number;
            used: string;
            finishClock: string;
            incidentId: number;
          };
          run2: {
            ms: number;
            used: string;
            finishClock: string;
            incidentId: number;
          };
        }>;
      }

      const fixture = JSON.parse(
        readFileSync(FIXTURE_JSON_PATH, "utf8"),
      ) as Fixture2026;
      const ndjsonLines = readFileSync(FIXTURE_NDJSON_PATH, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { OriginalMessage: string; Id: number });
      const txtLines = readFileSync(FIXTURE_TXT_PATH, "utf8")
        .trim()
        .split("\n");

      assert.equal(ndjsonLines.length, fixture.stats.totalRawIncidents);
      assert.equal(txtLines.length, fixture.stats.totalRawIncidents);
      for (let i = 0; i < ndjsonLines.length; i++) {
        assert.equal(ndjsonLines[i].OriginalMessage.trim(), txtLines[i].trim());
      }

      const storage = new SqliteStorage(":memory:");
      const race = makeIdeal2026Race();
      const starters = fixture.athletes.map((a) =>
        makeIdealStarter(a.bib, a.tag, a.name)
      );
      await storage.saveRace(race);
      await storage.saveRaceAthletes(race.id, starters);

      for (const incident of ndjsonLines) {
        await processIncidentIntoSignals({
          race,
          incident,
          storage,
        });
      }

      const recomputed = await recomputeRaceResults(race, storage);
      assert.equal(recomputed.length, fixture.athletes.length);

      // Verify SqliteStorage round-trip preserves all 62 paired Ideal records
      const loaded = await storage.listRaceResults(race.id);
      const resultsById = new Map(loaded.map((r) => [r.athleteId, r]));
      const athletesById = new Map(starters.map((a) => [a.id, a]));
      const groups = assignIdealBucketRanks(race, resultsById, athletesById);

      assert.equal(groups.length, fixture.stats.groupsCount);
      assert.deepEqual(
        groups.map((g) => ({
          bucketSeconds: g.bucketSeconds,
          label: g.label,
          rank: g.rank,
          count: g.totalCount,
        })),
        fixture.expectedGroups,
      );

      const actualPaired = groups.flatMap((g) => g.entries);
      assert.equal(actualPaired.length, fixture.stats.pairedResults);

      for (let i = 0; i < fixture.expectedResults.length; i++) {
        const exp = fixture.expectedResults[i];
        const act = actualPaired[i];
        const fullName = `${act.athlete.gn} ${act.athlete.fn}`.trim();
        assert.equal(act.ideal.rank, exp.rank, `rank mismatch at #${i}`);
        assert.equal(
          act.ideal.bucketSeconds,
          exp.bucketSeconds,
          `bucketSeconds mismatch at #${i}`,
        );
        assert.equal(act.ideal.diffMs, exp.diffMs, `diffMs mismatch at #${i}`);
        assert.equal(
          act.ideal.diffFormatted,
          exp.diff,
          `diff mismatch at #${i}`,
        );
        assert.equal(act.athlete.bib, exp.bib, `bib mismatch at #${i}`);
        assert.equal(
          Number(act.athlete.tags?.[0]),
          exp.tag,
          `tag mismatch at #${i}`,
        );
        assert.equal(fullName, exp.name, `name mismatch at #${i}`);
        assert.equal(act.ideal.run1.ms, exp.run1.ms, `run1.ms mismatch at #${i}`);
        assert.equal(
          act.ideal.run1.used,
          exp.run1.used,
          `run1.used mismatch at #${i}`,
        );
        assert.equal(
          act.ideal.run1.finishClock,
          exp.run1.finishClock,
          `run1.finishClock mismatch at #${i}`,
        );
        assert.equal(act.ideal.run2.ms, exp.run2.ms, `run2.ms mismatch at #${i}`);
        assert.equal(
          act.ideal.run2.used,
          exp.run2.used,
          `run2.used mismatch at #${i}`,
        );
        assert.equal(
          act.ideal.run2.finishClock,
          exp.run2.finishClock,
          `run2.finishClock mismatch at #${i}`,
        );
        // Deterministic Run 1 / Run 2 formatting
        assert.equal(
          formatIdealFinishPair(act.ideal),
          `${exp.run1.finishClock} / ${exp.run2.finishClock}`,
        );
        assert.equal(
          formatIdealRunsPair(act.ideal),
          `${exp.run1.used} / ${exp.run2.used}`,
        );
      }

      // Verify single-run tag 46 and OOW / duplicate counts via diagnostics
      const signals = await storage.listRaceTagSignals(race.id);
      const diag = computeIdealDiagnostics(race, signals, starters);
      assert.equal(diag.run1Count, fixture.stats.run1Passings);
      assert.equal(diag.run2Count, fixture.stats.run2Passings);
      assert.equal(diag.pairedCount, fixture.stats.pairedResults);
      assert.deepEqual(
        diag.unpairedRun1.map((u) => Number(u.tag)),
        fixture.stats.singleRunOnlyTags,
      );
      assert.equal(diag.unpairedRun2.length, 0);
      // 10 out-of-window + 1 duplicate Run 1 pass (tag 62) = 11 ignored incidents
      assert.equal(diag.outOfWindowCount + diag.duplicateInWindowCount, 11);

      await storage.close();
    },
  );

  it("handles diffMs === 0 in <1 s rank 1, minElapsed/end boundaries, and duplicate dedup", () => {
    const race = makeIdeal2026Race();
    const zeroTieAth = makeIdealStarter(299, 99, "Zero Diff");
    const nearZeroAth = makeIdealStarter(298, 98, "Half Sec Diff");
    const athletes = [zeroTieAth, nearZeroAth];

    const events: TimeSignalEvent[] = [
      // Premature Run 1 pass at +1.999s (strictly < 2s minElapsedSeconds -> ignored)
      {
        v: 1,
        op: "pass",
        id: "emit:870100044:premature",
        ns: zdtNs("2026-04-20T18:15:01.999+02:00[Europe/Oslo]"),
        src: "emit",
        device: "870100044",
        tag: "99",
      },
      // Valid Run 1 pass at exactly +2.000s -> 00:02.000 (wait: use 05:00.000 for realism)
      {
        v: 1,
        op: "pass",
        id: "emit:870100044:r1-first",
        ns: zdtNs("2026-04-20T18:20:00.500+02:00[Europe/Oslo]"),
        src: "emit",
        device: "870100044",
        tag: "99",
      },
      // Duplicate Run 1 pass inside window -> ignored
      {
        v: 1,
        op: "pass",
        id: "emit:870100044:r1-dup",
        ns: zdtNs("2026-04-20T18:22:00.000+02:00[Europe/Oslo]"),
        src: "emit",
        device: "870100044",
        tag: "99",
      },
      // Exact same elapsed in Run 2 -> diffMs === 0
      {
        v: 1,
        op: "pass",
        id: "emit:870100044:r2-exact",
        ns: zdtNs("2026-04-20T18:40:00.500+02:00[Europe/Oslo]"),
        src: "emit",
        device: "870100044",
        tag: "99",
      },
      // Post-end Run 2 pass at 18:49:00.001 -> ignored
      {
        v: 1,
        op: "pass",
        id: "emit:870100044:r2-late",
        ns: zdtNs("2026-04-20T18:49:00.001+02:00[Europe/Oslo]"),
        src: "emit",
        device: "870100044",
        tag: "99",
      },
      // Second athlete: 500 ms diff, also in <1 s bucket
      {
        v: 1,
        op: "pass",
        id: "emit:870100044:a2-r1",
        ns: zdtNs("2026-04-20T18:20:10.000+02:00[Europe/Oslo]"),
        src: "emit",
        device: "870100044",
        tag: "98",
      },
      {
        v: 1,
        op: "pass",
        id: "emit:870100044:a2-r2",
        ns: zdtNs("2026-04-20T18:40:10.500+02:00[Europe/Oslo]"),
        src: "emit",
        device: "870100044",
        tag: "98",
      },
    ];

    const reduced = reduceRaceState({
      race,
      initialStarters: athletes,
      events,
      includeLiveEvents: true,
    });

    const resZero = reduced.resultsByAthleteId.get(zeroTieAth.id);
    assert.equal(resZero?.status, "FIN");
    assert.equal(resZero?.ideal?.diffMs, 0);
    assert.equal(resZero?.ideal?.diffFormatted, "0.000");
    assert.equal(resZero?.ideal?.bucketSeconds, 1);
    assert.equal(resZero?.ideal?.rank, 1);
    assert.equal(resZero?.ideal?.run1.used, "05:00.500");
    assert.equal(resZero?.ideal?.run2.used, "05:00.500");

    const resNear = reduced.resultsByAthleteId.get(nearZeroAth.id);
    assert.equal(resNear?.ideal?.diffMs, 500);
    assert.equal(resNear?.ideal?.rank, 1);
  });

  it("applies Step 7b photocell pairing before assignIdealBucketRanks and supports operator void/tag/flag", () => {
    const race = makeIdeal2026Race();
    const a1 = makeIdealStarter(201, 1, "Alpha One");
    const a2 = makeIdealStarter(202, 2, "Beta Two");
    const a3 = makeIdealStarter(203, "", "Gamma Three", { tag1: "", tags: [] });
    const athletes = [a1, a2, a3];

    const baseEvents: TimeSignalEvent[] = [
      // a1: Run 1 = 05:00.000, Run 2 chip = 05:01.200 (1.200s diff -> <2s)
      // Photocell F1-1 at 18:40:00.100 (1.1s before? wait: maxBeforeMs=200ms).
      // Let Run 2 chip be 18:40:00.900 (diff 900ms) and photocell at 18:40:01.200 (+300ms after chip -> diff becomes 1200ms, moving a1 from <1s to <2s!)
      {
        v: 1,
        op: "pass",
        id: "emit:870100044:a1-r1",
        ns: zdtNs("2026-04-20T18:20:00.000+02:00[Europe/Oslo]"),
        src: "emit",
        device: "870100044",
        tag: "1",
      },
      {
        v: 1,
        op: "pass",
        id: "emit:870100044:a1-r2",
        ns: zdtNs("2026-04-20T18:40:00.900+02:00[Europe/Oslo]"),
        src: "emit",
        device: "870100044",
        tag: "1",
      },
      {
        v: 1,
        op: "pass",
        id: "emit:870100044:pc-1",
        ns: zdtNs("2026-04-20T18:40:01.200+02:00[Europe/Oslo]"),
        src: "photocell",
        device: "870100044",
        station: "finish",
      },
      // a2: Run 1 = 03:00.000 (18:18:00), Run 2 = 03:00.400 (18:38:00.400) -> diff 400ms (<1 s, rank 1)
      // (2 minutes earlier than a1 so pc-1 at 18:40:01.200 pairs exclusively with a1)
      {
        v: 1,
        op: "pass",
        id: "emit:870100044:a2-r1",
        ns: zdtNs("2026-04-20T18:18:00.000+02:00[Europe/Oslo]"),
        src: "emit",
        device: "870100044",
        tag: "2",
      },
      {
        v: 1,
        op: "pass",
        id: "emit:870100044:a2-r2",
        ns: zdtNs("2026-04-20T18:38:00.400+02:00[Europe/Oslo]"),
        src: "emit",
        device: "870100044",
        tag: "2",
      },
      // a3: unlinked tag "333" passes both runs
      {
        v: 1,
        op: "pass",
        id: "emit:870100044:a3-r1",
        ns: zdtNs("2026-04-20T18:21:00.000+02:00[Europe/Oslo]"),
        src: "emit",
        device: "870100044",
        tag: "333",
      },
      {
        v: 1,
        op: "pass",
        id: "emit:870100044:a3-r2",
        ns: zdtNs("2026-04-20T18:41:00.200+02:00[Europe/Oslo]"),
        src: "emit",
        device: "870100044",
        tag: "333",
      },
    ];

    const reduced1 = reduceRaceState({
      race,
      initialStarters: athletes,
      events: baseEvents,
      includeLiveEvents: true,
    });
    // Photocell shifted a1's Run 2 finish to 18:40:01.200 -> diff 1200ms -> bucket 2, rank 2
    assert.equal(reduced1.resultsByAthleteId.get(a1.id)?.ideal?.diffMs, 1200);
    assert.equal(reduced1.resultsByAthleteId.get(a1.id)?.ideal?.bucketSeconds, 2);
    assert.equal(reduced1.resultsByAthleteId.get(a1.id)?.ideal?.rank, 2);
    assert.equal(reduced1.resultsByAthleteId.get(a2.id)?.ideal?.rank, 1);
    assert.equal(reduced1.resultsByAthleteId.get(a3.id)?.ideal, undefined);

    // Operator links tag "333" to a3 -> a3 becomes rank 1 (200ms < 400ms), a2 stays rank 1 (<1 s)
    const withTagEvents: TimeSignalEvent[] = [
      ...baseEvents,
      {
        v: 1,
        op: "tag",
        id: "op-tag-3",
        ns: zdtNs("2026-04-20T18:42:00.000+02:00[Europe/Oslo]"),
        src: "manual",
        by: "admin@nanotime.app",
        athleteId: a3.id,
        add: ["333"],
      },
    ];
    const reduced2 = reduceRaceState({
      race,
      initialStarters: athletes,
      events: withTagEvents,
      includeLiveEvents: true,
    });
    assert.equal(reduced2.resultsByAthleteId.get(a3.id)?.ideal?.diffMs, 200);
    assert.equal(reduced2.resultsByAthleteId.get(a3.id)?.ideal?.rank, 1);

    // Operator flags a2 as DSQ and voids a1's Run 2 pass -> only a3 remains paired
    const withFlagVoidEvents: TimeSignalEvent[] = [
      ...withTagEvents,
      {
        v: 1,
        op: "flag",
        id: "op-flag-a2",
        ns: zdtNs("2026-04-20T18:43:00.000+02:00[Europe/Oslo]"),
        src: "manual",
        by: "admin@nanotime.app",
        athleteId: a2.id,
        status: "DSQ",
      },
      {
        v: 1,
        op: "void",
        id: "op-void-a1-r2",
        ns: zdtNs("2026-04-20T18:43:05.000+02:00[Europe/Oslo]"),
        src: "manual",
        by: "admin@nanotime.app",
        target: "emit:870100044:a1-r2",
      },
    ];
    const reduced3 = reduceRaceState({
      race,
      initialStarters: athletes,
      events: withFlagVoidEvents,
      includeLiveEvents: true,
    });
    assert.equal(reduced3.resultsByAthleteId.get(a2.id)?.status, "DSQ");
    assert.equal(reduced3.resultsByAthleteId.get(a2.id)?.ideal, undefined);
    assert.equal(reduced3.resultsByAthleteId.get(a1.id)?.status, "STARTED");
    assert.equal(reduced3.resultsByAthleteId.get(a1.id)?.ideal, undefined);
    assert.equal(reduced3.resultsByAthleteId.get(a3.id)?.ideal?.rank, 1);
    // Live events (non-operator) contain ONLY paired finisher a3 (2 events: Run 1 + Run 2)
    assert.equal(reduced3.liveEvents.length, 2);
    assert.ok(reduced3.liveEvents.every((e) => e.athlete.id === a3.id));
  });

  it("redacts unpaired Round 1 data, shared tags, OOW/duplicate passes, and gate messages via Ideal privacy helpers", () => {
    const race = makeIdeal2026Race();
    const pairedAth = makeIdealStarter(201, 1, "Paired Athlete");
    const unpairedAth = makeIdealStarter(202, 2, "Unpaired Athlete");
    // Shared tag "77" carried by both pairedAth and unpairedAth must NOT leak unpairedAth!
    const sharedPaired = makeIdealStarter(203, 77, "Shared Paired");
    const sharedUnpaired = makeIdealStarter(204, 77, "Shared Unpaired");
    const athletes = [pairedAth, unpairedAth, sharedPaired, sharedUnpaired];

    const events: TimeSignalEvent[] = [
      {
        v: 1,
        op: "pass",
        id: "ev-p-r1",
        ns: zdtNs("2026-04-20T18:20:00.000+02:00[Europe/Oslo]"),
        src: "emit",
        device: "870100044",
        tag: "1",
      },
      {
        v: 1,
        op: "pass",
        id: "ev-p-r1-dup",
        ns: zdtNs("2026-04-20T18:22:00.000+02:00[Europe/Oslo]"),
        src: "emit",
        device: "870100044",
        tag: "1",
      },
      {
        v: 1,
        op: "pass",
        id: "ev-p-r2",
        ns: zdtNs("2026-04-20T18:40:00.100+02:00[Europe/Oslo]"),
        src: "emit",
        device: "870100044",
        tag: "1",
      },
      {
        v: 1,
        op: "pass",
        id: "ev-u-r1",
        ns: zdtNs("2026-04-20T18:21:00.000+02:00[Europe/Oslo]"),
        src: "emit",
        device: "870100044",
        tag: "2",
      },
      {
        v: 1,
        op: "gate",
        id: "ev-gate",
        ns: zdtNs("2026-04-20T18:21:05.000+02:00[Europe/Oslo]"),
        src: "gate",
        device: "870100044",
        gate: "finish",
        state: "trigger",
      },
    ];

    const reduced = reduceRaceState({
      race,
      initialStarters: athletes,
      events,
      includeLiveEvents: false,
    });

    const pairedIds = getPairedIdealAthleteIds(race, reduced);
    assert.deepEqual([...pairedIds], [pairedAth.id]);

    const selectedEventIds = getSelectedIdealEventIds(race, reduced);
    assert.equal(selectedEventIds.has("ev-p-r1"), true);
    assert.equal(selectedEventIds.has("ev-p-r2"), true);
    assert.equal(selectedEventIds.has("ev-p-r1-dup"), false);
    assert.equal(selectedEventIds.has("ev-u-r1"), false);

    const tagMap = buildTagToAthleteIdsMap(athletes);
    assert.equal(
      isEventVisibleToPublicIdeal(events[0], pairedIds, tagMap, selectedEventIds),
      true,
    );
    assert.equal(
      isEventVisibleToPublicIdeal(events[1], pairedIds, tagMap, selectedEventIds),
      false,
    );
    assert.equal(
      isEventVisibleToPublicIdeal(events[3], pairedIds, tagMap, selectedEventIds),
      false,
    );
    assert.equal(
      isEventVisibleToPublicIdeal(events[4], pairedIds, tagMap, selectedEventIds),
      false,
    );

    // Shared tag where one bearer is paired and one is NOT paired must be hidden
    const partiallyPaired = new Set([pairedAth.id, sharedPaired.id]);
    const sharedEv: TimeSignalEvent = {
      v: 1,
      op: "pass",
      id: "ev-shared",
      ns: zdtNs("2026-04-20T18:20:00.000+02:00[Europe/Oslo]"),
      src: "emit",
      device: "870100044",
      tag: "77",
    };
    assert.equal(
      isEventVisibleToPublicIdeal(sharedEv, partiallyPaired, tagMap),
      false,
    );

    // redactResultForPublicIdeal strips Round 1 runs/passes/finishNs for unpaired athletes
    const unpairedRes = reduced.resultsByAthleteId.get(unpairedAth.id)!;
    assert.equal(unpairedRes.status, "STARTED");
    assert.equal(unpairedRes.runs?.[0].finishNs !== null, true);

    const redacted = redactResultForPublicIdeal(unpairedRes, pairedIds);
    assert.equal(redacted.status, "UNKNOWN");
    assert.equal(redacted.finishNs, null);
    assert.equal(redacted.usedNs, null);
    assert.equal(redacted.runs, undefined);
    assert.equal(redacted.ideal, undefined);
    assert.deepEqual(redacted.passes, []);

    // filterRawEmitLinesForPublicIdeal keeps only selected paired raw lines
    const rawLines = [
      "!1\tY870100044\tBM\tE18:20:00.000\tT00:10:00.000\tN1\tC248\tO0\tM1\tz2026-04-20 18:20:00\t",
      "!2\tY870100044\tBM\tE18:22:00.000\tT00:12:00.000\tN1\tC248\tO0\tM2\tz2026-04-20 18:22:00\t",
      "!3\tY870100044\tBM\tE18:40:00.100\tT00:30:00.100\tN1\tC248\tO0\tM3\tz2026-04-20 18:40:00\t",
      "!4\tY870100044\tBM\tE18:21:00.000\tT00:11:00.000\tN2\tC248\tO0\tM4\tz2026-04-20 18:21:00\t",
      "!5\tY870100044\tBP\tF0-1 18:21:05.000\tC248\tM5\tz2026-04-20 18:21:05\t",
    ];
    const selectedKeys = buildSelectedIdealPassKeys(race, reduced);
    const filteredRaw = filterRawEmitLinesForPublicIdeal(
      rawLines,
      "Europe/Oslo",
      pairedIds,
      tagMap,
      selectedKeys,
    );
    assert.equal(filteredRaw.length, 2);
    assert.equal(parseEmitText(filteredRaw[0])["!"], 1);
    assert.equal(parseEmitText(filteredRaw[1])["!"], 3);
  });

  it("supports Standard modes: 0-run baseline, 1-run Mass start fallback, 1-run Individual, and 2-run cumulative", async () => {
    // 1. Standard 1-run Mass start with empty startplanned -> falls back to runs[0].start then active.from
    const massRace1Run = {
      id: "std-mass-1run",
      name: "Standard Mass 1-Run",
      competition: "standard",
      startType: "mass",
      runs: [{ run: 1, label: "Heat 1", start: "10:15:00", minElapsedSeconds: 5 }],
      active: {
        from: "2026-12-12T10:00:00+01:00[Europe/Oslo]",
        until: "2026-12-12T14:00:00+01:00[Europe/Oslo]",
        timeZone: "Europe/Oslo",
      },
      timers: [{ id: "876200564", serial: 876200564, name: "Mål", role: "finish" }],
      groups: [
        {
          name: "5 km",
          timers: [{ id: "finish", name: "Mål", role: "finish", ids: ["876200564"], km: 5 }],
        },
      ],
    } as unknown as Race;

    const massAth: Starter = {
      id: "m1",
      bib: 10,
      gn: "Mass",
      fn: "Starter",
      gender: "M",
      cat: "M Senior",
      group: "5 km",
      tags: ["1010"],
      startplanned: "",
    };

    assert.equal(
      computePlannedStartNs(massRace1Run, massAth),
      zdtNs("2026-12-12T10:15:00+01:00[Europe/Oslo]"),
    );

    const massRaceNoRuns = { ...massRace1Run, runs: undefined } as unknown as Race;
    assert.equal(
      computePlannedStartNs(massRaceNoRuns, massAth),
      zdtNs("2026-12-12T10:00:00+01:00[Europe/Oslo]"),
    );

    // minElapsedSeconds: 5 filters premature pass at 10:15:04, accepts 10:27:30,
    // and omits upper cutoff since no end/durationMinutes is set on runs[0]
    const massRes = computeAthleteResult({
      race: massRace1Run,
      athlete: massAth,
      signals: [
        {
          tag: "1010",
          timer: "876200564",
          seq: 1n,
          ns: zdtNs("2026-12-12T10:15:04.000+01:00[Europe/Oslo]"),
        },
        {
          tag: "1010",
          timer: "876200564",
          seq: 2n,
          ns: zdtNs("2026-12-12T10:27:30.500+01:00[Europe/Oslo]"),
        },
      ],
    });
    assert.equal(massRes.status, "FIN");
    assert.equal(massRes.usedDurationIso, "PT12M30.5S");
    assert.equal(massRes.runs, undefined);

    // 2. Standard 1-run Individual start preserves startplanned and omits runs
    const indivRace = {
      ...massRace1Run,
      id: "std-indiv-1run",
      startType: "individual",
      runs: [{ run: 1, start: "10:00:00", durationMinutes: 60 }],
    } as unknown as Race;
    const indivAth: Starter = {
      ...massAth,
      id: "i1",
      startplanned: "10:05:00",
    };
    const indivRes = computeAthleteResult({
      race: indivRace,
      athlete: indivAth,
      signals: [
        {
          tag: "1010",
          timer: "876200564",
          seq: 1n,
          ns: zdtNs("2026-12-12T10:20:00.000+01:00[Europe/Oslo]"),
        },
      ],
    });
    assert.equal(indivRes.status, "FIN");
    assert.equal(indivRes.usedDurationIso, "PT15M");
    assert.equal(indivRes.runs, undefined);

    // 3. Standard 2-run cumulative scoring (both runs required for FIN + cumulative usedNs)
    const twoRunStd = {
      id: "std-2run",
      name: "Two-Run Standard",
      competition: "standard",
      startType: "individual",
      runs: [
        { run: 1, label: "Omgang 1", start: "10:00:00", end: "10:30:00", minElapsedSeconds: 5 },
        { run: 2, label: "Omgang 2", start: "11:00:00", end: "11:30:00", minElapsedSeconds: 5 },
      ],
      active: massRace1Run.active,
      timers: massRace1Run.timers,
      groups: massRace1Run.groups,
    } as unknown as Race;

    const twoRunStorage = new InMemoryStorage();
    await twoRunStorage.saveRace(twoRunStd);
    const finBoth: Starter = {
      id: "std-fin",
      bib: 1,
      gn: "Both",
      fn: "Runs",
      gender: "F",
      cat: "K Senior",
      group: "5 km",
      tags: ["1"],
      startplanned: "10:02:00",
    };
    const finOneOnly: Starter = {
      id: "std-one",
      bib: 2,
      gn: "One",
      fn: "Run",
      gender: "F",
      cat: "K Senior",
      group: "5 km",
      tags: ["2"],
      startplanned: "10:03:00",
    };
    await twoRunStorage.saveRaceAthletes(twoRunStd.id, [finBoth, finOneOnly]);
    await twoRunStorage.saveRaceTagSignal({
      raceId: twoRunStd.id,
      tag: "1",
      timer: "876200564",
      seq: 1n,
      ns: zdtNs("2026-12-12T10:12:00.000+01:00[Europe/Oslo]"),
    });
    await twoRunStorage.saveRaceTagSignal({
      raceId: twoRunStd.id,
      tag: "1",
      timer: "876200564",
      seq: 2n,
      ns: zdtNs("2026-12-12T11:11:00.250+01:00[Europe/Oslo]"),
    });
    await twoRunStorage.saveRaceTagSignal({
      raceId: twoRunStd.id,
      tag: "2",
      timer: "876200564",
      seq: 3n,
      ns: zdtNs("2026-12-12T10:14:00.000+01:00[Europe/Oslo]"),
    });

    const reduced2 = await reduceRaceStateFromStorage(twoRunStd, twoRunStorage, {
      includeGates: false,
      includeLiveEvents: false,
    });

    const rBoth = reduced2.resultsByAthleteId.get(finBoth.id)!;
    assert.equal(rBoth.status, "FIN");
    // Run 1: 10:02:00 -> 10:12:00 = 10m; Run 2: 11:00:00 -> 11:11:00.250 = 11m0.25s; total = 21m0.25s
    assert.equal(rBoth.usedDurationIso, "PT21M0.25S");
    assert.equal(rBoth.runs?.length, 2);
    assert.equal(rBoth.runs?.[0].usedDurationIso, "PT10M");
    assert.equal(rBoth.runs?.[1].usedDurationIso, "PT11M0.25S");
    assert.deepEqual(
      rBoth.passes.map((p) => p.name),
      ["Omgang 1 · Mål", "Omgang 2 · Mål"],
    );

    const rOne = reduced2.resultsByAthleteId.get(finOneOnly.id)!;
    assert.equal(rOne.status, "STARTED");
    assert.equal(rOne.usedNs, null);
    assert.equal(rOne.finishNs, null);
    assert.equal(rOne.runs?.length, 2);
    assert.equal(rOne.runs?.[0].usedDurationIso, "PT11M");
    assert.equal(rOne.runs?.[1].finishNs, null);
  });
});
