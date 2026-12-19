import "../helpers/temporal_polyfill.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryStorage } from "../storage/memory.ts";
import { SqliteStorage } from "../storage/sqlite.ts";
import { computePlannedStartNs } from "../timing/engine.ts";
import type { Race, Starter } from "../types.ts";
import {
  parseSuggestChipsArgs,
  runSuggestChipsCli,
  suggestChips,
} from "./suggest_chips.ts";

const race: Race = {
  id: "race_chips",
  name: "Chip test",
  orgs: [],
  active: {
    from: "2026-12-18T10:00:00+01:00[Europe/Oslo]",
    until: "2026-12-18T14:00:00+01:00[Europe/Oslo]",
    timeZone: "Europe/Oslo",
  },
  timers: [
    { id: "S1", type: "emit", serial: 1, code: 0, role: "start", via: "x" },
    { id: "P1", type: "emit", serial: 2, code: 70, role: "pass", via: "x" },
    { id: "F1", type: "emit", serial: 3, code: 248, role: "finish", via: "x" },
  ],
  groups: [],
  categories: [],
} as unknown as Race;

const ath = (
  id: string,
  bib: number,
  startplanned: string,
  tags: string[],
): Starter => ({
  id,
  bib,
  gn: `A${bib}`,
  fn: "X",
  gender: "f",
  cat: "K",
  startplanned,
  tags,
});

const athletes = [
  ath("a1", 1, "10:00:00", ["100"]),
  ath("a2", 2, "10:00:30", ["200"]),
  ath("a3", 3, "10:01:00", ["300"]), // chip 300 never read
  ath("a4", 4, "10:01:30", []), // no chip registered at all
];

const nsAt = (a: Starter, offsetSec: number): bigint =>
  (computePlannedStartNs(race, a) as bigint) +
  BigInt(Math.round(offsetSec * 1000)) * 1_000_000n;

const reads = (
  entries: Array<[string, Array<[string, bigint]>]>,
): Map<string, Array<{ timer: string; ns: bigint }>> =>
  new Map(
    entries.map(([tag, rs]) => [
      tag,
      rs.map(([timer, ns]) => ({ timer, ns })).sort((x, y) =>
        x.ns < y.ns ? -1 : 1
      ),
    ]),
  );

describe("nt tag find-from-startgate", () => {
  it("links unregistered tags to athletes without reads via start timing", () => {
    const r = reads([
      ["100", [["1", nsAt(athletes[0], 0.4)], ["3", nsAt(athletes[0], 1500)]]],
      ["200", [["1", nsAt(athletes[1], 0.5)], ["3", nsAt(athletes[1], 1500)]]],
      // loaner chip crossing the start 0.6 s after bib 3's planned start
      ["900", [
        ["1", nsAt(athletes[2], -25)],
        ["1", nsAt(athletes[2], 0.6)],
        ["2", nsAt(athletes[2], 400)],
        ["3", nsAt(athletes[2], 1450)],
      ]],
      // chip with a single read at the start of bib 4
      ["901", [["1", nsAt(athletes[3], 0.3)]]],
      // staff/marker tag, never near any planned start
      ["1", [["2", nsAt(athletes[0], 700)]]],
    ]);
    const out = suggestChips({ race, athletes, reads: r });
    assert.equal(out.calibratedFrom, 2);
    assert.ok(Math.abs(out.typicalOffsetSec - 0.45) < 0.01);
    assert.equal(out.athletesWithoutReads, 2);

    const bib3 = out.suggestions.find((s) => s.bib === 3);
    assert.equal(bib3?.tag, "900");
    assert.equal(bib3?.confidence, "high");
    assert.equal(bib3?.elapsed, "24:10.0");
    assert.ok(bib3?.finishRead);

    const bib4 = out.suggestions.find((s) => s.bib === 4);
    assert.equal(bib4?.tag, "901");
    assert.equal(bib4?.confidence, "medium"); // single read, no finish
  });

  it("flags ambiguity when two athletes fit one tag", () => {
    const twins = [
      ath("t1", 1, "10:00:00", []),
      ath("t2", 2, "10:00:01", []),
    ];
    const r = reads([
      ["500", [["1", nsAt(twins[0], 0.5)], ["3", nsAt(twins[0], 900)]]],
    ]);
    const out = suggestChips({ race, athletes: twins, reads: r });
    assert.equal(out.suggestions.length, 1);
    assert.equal(out.suggestions[0].confidence, "low");
    assert.ok(out.suggestions[0].alternative);
  });

  it("respects --bib and the window", () => {
    const r = reads([["900", [["1", nsAt(athletes[2], 0.6)]]]]);
    assert.equal(
      suggestChips({ race, athletes, reads: r, bibs: [4] }).suggestions.length,
      0,
    );
    const far = reads([["900", [["1", nsAt(athletes[2], 200)]]]]);
    assert.equal(
      suggestChips({ race, athletes, reads: far }).suggestions.length,
      0,
    );

    // Default window is the NSF +/-3 s start tolerance; --window widens it.
    const late = reads([["900", [["1", nsAt(athletes[2], 5)]]]]);
    assert.equal(
      suggestChips({ race, athletes, reads: late }).suggestions.length,
      0,
    );
    assert.equal(
      suggestChips({ race, athletes, reads: late, windowSec: 8 }).suggestions
        .length,
      1,
    );
    const inside = reads([["900", [["1", nsAt(athletes[2], 2.9)]]]]);
    assert.equal(
      suggestChips({ race, athletes, reads: inside }).suggestions[0]?.tag,
      "900",
    );
  });

  it("parses args and links chips with --apply (local storage)", async () => {
    const cfg = parseSuggestChipsArgs([
      "race_chips",
      "--bib=3,4",
      "--window",
      "8",
      "--apply",
    ]);
    assert.equal(cfg.raceId, "race_chips");
    assert.deepEqual(cfg.bibs, [3, 4]);
    assert.equal(cfg.windowSec, 8);
    assert.equal(cfg.minConfidence, "high");
    assert.throws(() => parseSuggestChipsArgs(["--bogus"]));

    const storage = new InMemoryStorage();
    await storage.saveRace(race);
    for (const a of athletes) await storage.saveRaceAthlete(race.id, a);
    const mk = (timer: string, tag: string, ns: bigint, seq: bigint) =>
      storage.saveRaceTagSignal({
        raceId: race.id,
        tag,
        timer,
        seq,
        ns,
        id: `${timer}:${seq}`,
        code: 0,
      });
    await mk("1", "100", nsAt(athletes[0], 0.4), 1n);
    await mk("1", "200", nsAt(athletes[1], 0.5), 2n);
    await mk("1", "900", nsAt(athletes[2], 0.6), 3n);
    await mk("2", "900", nsAt(athletes[2], 400), 4n);
    await mk("3", "900", nsAt(athletes[2], 1450), 5n);

    const lines: string[] = [];
    const { applied } = await runSuggestChipsCli(
      { ...cfg, bibs: [], apply: true, minConfidence: "high" },
      { storage, log: (s) => lines.push(s) },
    );
    assert.equal(applied, 1);
    const events = await storage.listRaceEvents(race.id);
    const tagEv = events.find((e) => e.op === "tag");
    assert.ok(tagEv && "add" in tagEv && tagEv.add?.includes("900"));

    const cursor = await storage.getRaceSignalCursor(race.id);
    const results = await storage.listRaceResults(race.id);
    const again = await runSuggestChipsCli(
      { ...cfg, bibs: [], apply: true, minConfidence: "high" },
      { storage, log: (s) => lines.push(s) },
    );
    assert.equal(again.applied, 0, "a repeated apply must not append another tag event");
    assert.deepEqual(again.result?.suggestions, []);
    assert.deepEqual(await storage.listRaceEvents(race.id), events);
    assert.equal(await storage.getRaceSignalCursor(race.id), cursor);
    assert.deepEqual(await storage.listRaceResults(race.id), results);
    assert.equal(lines.at(-1), "No new chip links; results unchanged.");
  });

  it("replays persisted tag edits after restart, including removals, other owners and voids", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nanotime-chip-links-"));
    const path = join(dir, "test.db");
    let storage = new SqliteStorage(path);
    try {
      await storage.saveRace(race);
      for (const a of athletes) await storage.saveRaceAthlete(race.id, a);
      await storage.saveRaceTagSignal({
        raceId: race.id, timer: "1", tag: "900", seq: 1n,
        ns: nsAt(athletes[2], 0.6), id: "start:900", code: 0,
      });
      const ns = Temporal.Now.instant().epochNanoseconds;
      await storage.saveRaceEvent(race.id, {
        v: 0, id: "initial-link", ns, src: "operator", op: "tag", athleteId: "a3", add: ["900"],
      });
      await storage.close();
      storage = new SqliteStorage(path);
      const cfg = parseSuggestChipsArgs([race.id, "--bib", "3", "--min-confidence", "medium"]);
      const run = () => runSuggestChipsCli(cfg, { storage, log: () => {} });
      assert.deepEqual((await run()).result?.suggestions, []);
      assert.deepEqual((await storage.getRaceAthlete(race.id, "a3"))?.tags, ["300"], "baseline remains unchanged");

      await storage.saveRaceEvent(race.id, {
        v: 0, id: "remove-link", ns: ns + 1n, src: "operator", op: "tag", athleteId: "a3", remove: ["900"],
      });
      assert.equal((await run()).result?.suggestions[0]?.tag, "900", "intentional removal makes the tag available again");

      await storage.saveRaceEvent(race.id, {
        v: 0, id: "other-owner", ns: ns + 2n, src: "operator", op: "tag", athleteId: "a4", add: ["900"],
      });
      assert.deepEqual((await run()).result?.suggestions, [], "a tag assigned elsewhere must not be suggested");

      await storage.saveRaceEvent(race.id, {
        v: 0, id: "void-owner", ns: ns + 3n, src: "operator", op: "void", target: "other-owner",
      });
      assert.equal((await run()).result?.suggestions[0]?.tag, "900", "voided assignments no longer claim the tag");
    } finally {
      await storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});


describe("global start proximity collisions", () => {
  it("--bib never hides a nearby athlete who already has chip reads", () => {
    const nearby = [ath("t1", 1, "10:00:00", []), ath("t2", 2, "10:00:01", ["200"])];
    const r = reads([["900", [["1", nsAt(nearby[0], 0.5)]]], ["200", [["2", nsAt(nearby[1], 300)]]]]);
    const out = suggestChips({ race, athletes: nearby, reads: r, bibs: [1] });
    assert.equal(out.suggestions[0].confidence, "low");
    assert.equal(out.suggestions[0].alternative, "bib 2");
    assert.equal(out.suggestions[0].nearbyAthletes[0].existingReads, 1);
    assert.equal(out.suggestions[0].nearbyAthletes[0].eligibleForSuggestion, false);
    assert.deepEqual(out.suggestions, suggestChips({ race, athletes: nearby, reads: r }).suggestions.filter(s => s.bib === 1));
  });
  it("widening the search never makes a 39-second start discrepancy medium confidence", () => {
    const solo = ath("solo", 532, "10:01:00", ["100"]);
    const r = reads([["900", [["1", nsAt(solo, -39.22)], ["2", nsAt(solo, 600)], ["3", nsAt(solo, 1561.7)]]]]);
    assert.equal(suggestChips({ race, athletes: [solo], reads: r, windowSec: 60 }).suggestions[0].confidence, "low");
  });
});
