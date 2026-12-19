import "../helpers/temporal_polyfill.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryStorage } from "../storage/memory.ts";
import type { RaceResultRecord } from "../storage/types.ts";
import type { Race } from "../types.ts";
import { compareNanotimeVsEq } from "../timing/eq_verify.ts";
import { parseVerifyCliArgs, runVerifyCli } from "./verify_eq.ts";

const result = (usedNs: bigint): RaceResultRecord => ({
  raceId: "precision", athleteId: "one", bib: 1, startNs: 0n,
  startSource: "planned", finishNs: usedNs, usedNs, usedDurationIso: null,
  status: "FIN", passes: [], updatedAt: "2026-02-08T12:00:00Z",
});

test("EQ verification defaults to exact race display precision, including legacy settings", () => {
  for (const [timing, resolutionMs, matches] of [
    [undefined, 100, true],
    [{ resolution: 1 }, 1000, true],
    [{ resolution: 100 }, 10, false],
    [{ resolutionMs: 100 }, 100, true],
    [{ resolution: 1000, resolutionMs: 100 }, 1, false],
    [{ resolution: 123 }, 100, true],
  ] as const) {
    const report = compareNanotimeVsEq({
      race: { id: "precision", name: "Precision", timing },
      nanotimeResults: [result(600_099_999_999n)],
      eqResults: [{ athleteId: "one", bib: 1, status: "FIN", elapsedMs: 600_000 }],
    });
    assert.equal(report.resolutionMs, resolutionMs);
    assert.equal(report.toleranceMs, 0);
    assert.equal(report.rows[0].withinTolerance, matches);
  }
});

test("EQ verification preserves BigInt boundaries and supports submillisecond race precision", () => {
  const compare = (usedNs: bigint, elapsedMs: number, resolution: number) =>
    compareNanotimeVsEq({
      race: { id: "precision", name: "Precision", timing: { resolution } },
      nanotimeResults: [result(usedNs)],
      eqResults: [{ athleteId: "one", status: "FIN", elapsedMs }],
    });
  assert.equal(compare(600_099_999_999n, 600_000, 10).rows[0].withinTolerance, true);
  assert.equal(compare(600_100_000_000n, 600_000, 10).rows[0].withinTolerance, false);
  // Converting the raw duration to Number first would round this up across the boundary.
  assert.equal(compare(9_007_199_299_999_999n, 9_007_199_200, 10).rows[0].withinTolerance, true);
  assert.equal(compare(1_000_001_999n, 1000.001, 1e6).rows[0].withinTolerance, true);
  const nano = compare(1_000_000_001n, 1000, 1e9);
  assert.equal(nano.resolutionMs, 0.000001);
  assert.equal(nano.rows[0].diffMs, 0.000001);
  assert.equal(nano.rows[0].withinTolerance, false);
});

test("EQ CLI recomputes read-only, honors precision/tolerance overrides, and makes strict mode meaningful", async () => {
  const storage = new InMemoryStorage();
  const race: Race = {
    id: "precision", name: "Precision", where: { venue: { name: "Test" } }, orgs: [],
    active: { from: Temporal.ZonedDateTime.from("2026-02-08T12:00:00[Europe/Oslo]"),
      until: Temporal.ZonedDateTime.from("2026-02-08T13:00:00[Europe/Oslo]"), timeZone: "Europe/Oslo" },
    timers: [{ id: "finish", name: "Finish", role: "finish" }],
    groups: [{ name: "Test", timers: [{ name: "Finish", role: "finish", rule: "first", ids: ["finish"] }] }],
    categories: [],
  };
  try {
    await storage.saveRace(race);
    await storage.saveRaceAthletes(race.id, [1, 2].map(bib => ({
      id: String(bib), type: "athlete" as const, gn: `Athlete ${bib}`, fn: "Test", bib,
      group: "Test", startplanned: "12:00:00", tags: [String(bib)],
    })));
    const startNs = race.active.from.epochNanoseconds;
    for (const [bib, elapsed] of [[1, 600_099_999_999n], [2, 600_100_000_000n]] as const) {
      await storage.saveRaceTagSignal({ raceId: race.id, timer: "finish", tag: String(bib),
        ns: startNs + elapsed, seq: BigInt(bib), id: `finish-${bib}` });
    }
    storage.saveRaceResult = async () => { throw Error("Verifier must not persist recalculated results"); };
    const deps = { storage, log: () => {}, eqResultsSource: {
      fetchEqResults: async () => [1, 2].map(bib => ({ bib, athleteId: String(bib), status: "FIN" as const, elapsedMs: 600_000 })),
    } };
    const run = (flags: string[] = [], env: Record<string, string> = {}) => runVerifyCli(
      parseVerifyCliArgs(["--race-id", race.id, "--eq-event", "1", "--strict", ...flags], env), deps,
    );
    const defaults = await run();
    assert.equal(defaults.report?.resolutionMs, 100);
    assert.equal(defaults.report?.toleranceMs, 0);
    assert.equal(defaults.report?.summary.withinTolerance, 1);
    assert.equal(defaults.exitCode, 1);

    const tolerated = await run(["--tolerance-ms", "100"]);
    assert.equal(tolerated.report?.summary.withinTolerance, 2);
    assert.equal(tolerated.exitCode, 0);

    const raw = await run(["--resolution-ms", "1"]);
    assert.equal(raw.report?.rows[0].diffMs, 99);
    assert.equal(raw.report?.summary.mismatched, 2);

    const env = await run([], { T0_VERIFY_RESOLUTION_MS: "1000", T0_VERIFY_TOLERANCE_MS: "50" });
    assert.equal(env.report?.resolutionMs, 1000);
    assert.equal(env.report?.toleranceMs, 50);
    assert.equal(env.exitCode, 0);

    const override = await run(["--resolution-ms", "100", "--tolerance-ms", "0"], {
      T0_VERIFY_RESOLUTION_MS: "1000", T0_VERIFY_TOLERANCE_MS: "50",
    });
    assert.equal(override.report?.resolutionMs, 100);
    assert.equal(override.report?.toleranceMs, 0);
    assert.equal(override.exitCode, 1);
  } finally { await storage.close(); }
});
