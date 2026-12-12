import { assertEquals } from "@std/assert";
import { parseEmitText } from "../ingest/emit/parse.ts";
import { timeSignalFromEmit } from "../ingest/emit/to_time_signal.ts";
import type { EmitIncidentApiV1 } from "../ingest/emit/types.ts";
import { InMemoryStorage } from "../storage/memory.ts";
import { parsePollCliConfig, runPollCli } from "../cli/poll_race.ts";
import { parseVerifyCliArgs, runVerifyCli } from "../cli/verify_eq.ts";
import { computePlannedStartNs } from "./engine.ts";
import { formatDurationMs } from "./eq_verify.ts";
import type { Race, Starter } from "../types.ts";

Deno.test("regression: poll_race --match-start-gate must not steal/reassign already-matched BP gate signal on duplicate incident", async () => {
  const storage = new InMemoryStorage();
  const race: Race = {
    id: "race-gate-dup",
    name: "Gate Dup Test",
    where: { venue: { name: "V" } },
    orgs: [],
    active: {
      from: Temporal.ZonedDateTime.from(
        "2026-02-08T12:00:00+01:00[Europe/Oslo]",
      ),
      until: Temporal.ZonedDateTime.from(
        "2026-02-08T14:00:00+01:00[Europe/Oslo]",
      ),
      timeZone: "Europe/Oslo",
    },
    timers: [{
      id: "876200564",
      type: "emit",
      role: "finish",
      via: "https://api.emit.se/v1",
      serial: 876200564,
      code: 248,
    } as Race["timers"][number]],
    categories: [],
  };
  await storage.saveRace(race);
  await storage.saveRaceAthletes(race.id, [
    {
      id: "A1",
      bib: 1,
      gn: "First",
      fn: "Starter",
      gender: "m",
      startplanned: "12:00:00",
      cat: "M",
      tags: ["101"],
    },
    {
      id: "A2",
      bib: 2,
      gn: "Second",
      fn: "Starter",
      gender: "m",
      startplanned: "12:00:04",
      cat: "M",
      tags: ["102"],
    },
  ]);

  const bpPage: EmitIncidentApiV1 = {
    Incidents: [{
      Id: 500,
      UnitId: 876200564,
      PostCode: 248,
      IncidentNumber: 10,
      MessageType: "PortMessage",
      OriginalMessage:
        "!500\tY876200564\tBP\tF0-1 12:00:00.500\tC248\tM10\tz2026-02-08 12:00:00\t",
      ServerTimeStamp: "2026-02-08T12:00:00",
      IncidentTimeStamp: "12:00:00.500",
    }],
    UnitStatus: {} as EmitIncidentApiV1["UnitStatus"],
    NextRequest: "https://api.emit.se/v1/incidents/876200564?Next=500",
    NextSet: "",
  };

  const cfg = parsePollCliConfig([
    "--race-id",
    race.id,
    "--from",
    "2026-02-08",
    "--match-start-gate",
    "--max-gate-deviation-ms",
    "5000",
    "--once",
  ], {});

  // Page 1 returns bpPage with NextRequest -> ?Next=500; --once polls ?Next=500
  // which overlaps/returns the same BP incident 500.
  await runPollCli(cfg, {
    storage,
    transport: { fetchPage: () => Promise.resolve(bpPage) },
    log: () => {},
  });

  const a1 = await storage.getRaceAthlete(race.id, "A1");
  const a2 = await storage.getRaceAthlete(race.id, "A2");
  const gates = await storage.listRaceGateSignals(race.id);

  assertEquals(
    a1?.start,
    Temporal.ZonedDateTime.from("2026-02-08T12:00:00.500+01:00[Europe/Oslo]")
      .epochNanoseconds,
  );
  assertEquals(a2?.start, undefined);
  assertEquals(gates[0]?.matchedAthleteId, "A1");
  await storage.close();
});

Deno.test("regression: computePlannedStartNs resolves post-midnight startplanned onto next day within multi-day race window", () => {
  const race: Race = {
    id: "mid-race",
    name: "Midnight Crossing Race",
    where: { venue: { name: "V" } },
    orgs: [],
    active: {
      from: Temporal.ZonedDateTime.from(
        "2025-12-13T23:50:00+01:00[Europe/Oslo]",
      ),
      until: Temporal.ZonedDateTime.from(
        "2025-12-14T02:00:00+01:00[Europe/Oslo]",
      ),
      timeZone: "Europe/Oslo",
    },
    timers: [],
    categories: [],
  };
  const starter: Starter = {
    id: "a2",
    bib: 2,
    gn: "Night",
    fn: "Skier",
    gender: "m",
    startplanned: "00:05:00",
    cat: "M",
    tags: ["20"],
  };

  const plannedNs = computePlannedStartNs(race, starter);
  assertEquals(
    plannedNs,
    Temporal.ZonedDateTime.from("2025-12-14T00:05:00+01:00[Europe/Oslo]")
      .epochNanoseconds,
  );
});

Deno.test("regression: formatDurationMs carries fractional millisecond rounding >= 999.5 into seconds", () => {
  assertEquals(formatDurationMs(1999.6), "00:00:02.000");
  assertEquals(formatDurationMs(59999.6), "00:01:00.000");
  assertEquals(formatDurationMs(-1999.6), "-00:00:02.000");
});

Deno.test("regression: malformed Emit line with empty numeric tab fields (!, N, C, M) must not coerce to 0", () => {
  const parsed = parseEmitText(
    "!\tY876200564\tBM\tE12:00:00.000\tN\tC\tM\tz2026-02-08 12:00:00\t",
  );
  const sig = timeSignalFromEmit(parsed, "Europe/Oslo");
  assertEquals(sig, null);
});

Deno.test("regression: runVerifyCli is read-only and evaluates all athletes even when stored race_results are empty or partial", async () => {
  const storage = new InMemoryStorage();
  const race: Race = {
    id: "r-ver",
    name: "Verify Test",
    where: { venue: { name: "V" } },
    orgs: [],
    active: {
      from: Temporal.ZonedDateTime.from(
        "2026-02-08T12:00:00+01:00[Europe/Oslo]",
      ),
      until: Temporal.ZonedDateTime.from(
        "2026-02-08T14:00:00+01:00[Europe/Oslo]",
      ),
      timeZone: "Europe/Oslo",
    },
    timers: [{
      id: "876200564",
      type: "emit",
      role: "finish",
      via: "https://api.emit.se/v1",
      serial: 876200564,
      code: 248,
    } as Race["timers"][number]],
    categories: [],
  };
  await storage.saveRace(race);
  await storage.saveRaceAthletes(race.id, [
    {
      id: "A1",
      bib: 1,
      gn: "A",
      fn: "1",
      gender: "m",
      startplanned: "12:00:00",
      cat: "M",
      tags: ["1"],
    },
    {
      id: "A2",
      bib: 2,
      gn: "A",
      fn: "2",
      gender: "m",
      startplanned: "12:01:00",
      cat: "M",
      tags: ["2"],
    },
  ]);
  const fin1 = Temporal.ZonedDateTime.from(
    "2026-02-08T12:05:00+01:00[Europe/Oslo]",
  ).epochNanoseconds;
  const fin2 = Temporal.ZonedDateTime.from(
    "2026-02-08T12:06:00+01:00[Europe/Oslo]",
  ).epochNanoseconds;
  await storage.saveRaceTagSignal({
    raceId: race.id,
    timer: "876200564",
    tag: "1",
    ns: fin1,
    seq: 1n,
  });
  await storage.saveRaceTagSignal({
    raceId: race.id,
    timer: "876200564",
    tag: "2",
    ns: fin2,
    seq: 2n,
  });

  const cfg = parseVerifyCliArgs([
    "--race-id",
    race.id,
    "--eq-event",
    "1",
    "--strict",
  ], {});
  const eqSource = {
    fetchEqResults: () =>
      Promise.resolve([
        { bib: 1, athleteId: "A1", status: "FIN" as const, elapsedMs: 300_000 },
        { bib: 2, athleteId: "A2", status: "FIN" as const, elapsedMs: 300_000 },
      ]),
  };

  // Should NOT mutate empty race_results in storage
  const res1 = await runVerifyCli(cfg, {
    storage,
    eqResultsSource: eqSource,
    log: () => {},
  });
  assertEquals(res1.exitCode, 0);
  assertEquals((await storage.listRaceResults(race.id)).length, 0);

  // Even when only A1 has a persisted RaceResultRecord, A2 must still be computed for verification
  await storage.saveRaceResult({
    raceId: race.id,
    athleteId: "A1",
    bib: 1,
    startNs: 0n,
    startSource: "planned",
    finishNs: 300_000_000_000n,
    usedNs: 300_000_000_000n,
    usedDurationIso: "PT5M",
    status: "FIN",
    passes: [],
    updatedAt: "2026-02-08T12:05:00Z",
  });
  const res2 = await runVerifyCli(cfg, {
    storage,
    eqResultsSource: eqSource,
    log: () => {},
  });
  assertEquals(res2.exitCode, 0);
  assertEquals(res2.report?.summary.withinTolerance, 2);
  await storage.close();
});
