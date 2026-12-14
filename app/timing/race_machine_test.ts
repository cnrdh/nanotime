import "../../server/helpers/temporal_polyfill.ts";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { InMemoryStorage } from "../../server/storage/memory.ts";
import { buildRaceTimesNdjson } from "../../server/storage/r2_snapshots.ts";
import { buildRaceDualChunks } from "../../server/storage/signal_chunks.ts";
import type { Race, Starter } from "../../server/types.ts";
import {
  classifyDebugEvent,
  meetsLogLevel,
  resolveRaceWindowNs,
} from "./debug_classify.ts";
import { RaceStateMachine } from "./race_machine.ts";

const zdtNs = (iso: string): bigint =>
  Temporal.ZonedDateTime.from(iso).epochNanoseconds;

const makeRace = (): Race => ({
  id: "race-c2-test",
  name: "Adventsrennet Test",
  active: {
    from: "2026-12-12T11:00:00+01:00[Europe/Oslo]" as unknown as Temporal.ZonedDateTime,
    until: "2026-12-12T15:00:00+01:00[Europe/Oslo]" as unknown as Temporal.ZonedDateTime,
    timeZone: "Europe/Oslo",
  },
  timers: [
    { id: "876300011", serial: 876300011, name: "Passering", role: "pass" },
    { id: "876200564", serial: 876200564, name: "Mål", role: "finish" },
  ] as unknown as Race["timers"],
  groups: [
    {
      name: "5 km",
      timers: [
        { id: "pass-1", name: "2.5 km", role: "pass", ids: ["876300011"], km: 2.5 },
        { id: "finish", name: "Mål", role: "finish", ids: ["876200564"], km: 5 },
      ],
    },
  ] as Race["groups"],
  classes: [],
  courses: [],
  orgs: [],
  starts: [],
  updated: "2026-12-12T12:00:00Z",
} as unknown as Race);

const makeStarters = (): Starter[] => [
  {
    id: "ath-1",
    bib: 15,
    gn: "Martine",
    fn: "Nitteberg",
    gender: "F",
    cat: "J 16 år",
    group: "5 km",
    club: "Senja Ski",
    tags: ["4383071"],
    startplanned: "11:07:30",
    start: zdtNs("2026-12-12T11:07:29.952+01:00[Europe/Oslo]"),
  },
  {
    id: "ath-2",
    bib: 16,
    gn: "Ola",
    fn: "Nordmann",
    gender: "M",
    cat: "G 16 år",
    group: "5 km",
    club: "Kvaløysletta",
    tags: ["4000002"],
    startplanned: "11:08:00",
  },
  {
    id: "ath-3",
    bib: 17,
    gn: "Kari",
    fn: "Hansen",
    gender: "F",
    cat: "J 16 år",
    group: "5 km",
    club: "Tromsø",
    tags: [],
    startplanned: "11:08:30",
  },
];

describe("RaceStateMachine C2 unified results & event replay", () => {
  it("matches server buildRaceTimesNdjson 100% when replaying signal/*.ndjson chunks", async () => {
    const storage = new InMemoryStorage();
    const race = makeRace();
    const starters = makeStarters();

    await storage.saveRace(race);
    for (const s of starters) {
      await storage.saveRaceAthlete(race.id, s);
    }

    // Pre-start warmup read (must be ignored), split pass, and finish pass for ath-1
    await storage.saveRaceTagSignal({
      raceId: race.id,
      tag: "4383071",
      timer: "876300011",
      seq: 1n,
      ns: zdtNs("2026-12-12T11:02:00.000+01:00[Europe/Oslo]"),
      id: "pre-1",
      code: 70,
    });
    await storage.saveRaceTagSignal({
      raceId: race.id,
      tag: "4383071",
      timer: "876300011",
      seq: 2n,
      ns: zdtNs("2026-12-12T11:16:30.123+01:00[Europe/Oslo]"),
      id: "split-1",
      code: 70,
    });
    await storage.saveRaceTagSignal({
      raceId: race.id,
      tag: "4383071",
      timer: "876200564",
      seq: 3n,
      ns: zdtNs("2026-12-12T11:25:42.049+01:00[Europe/Oslo]"),
      id: "fin-1",
      code: 248,
    });

    // Server precomputed times.ndjson
    const serverNdjson = await buildRaceTimesNdjson(race, storage);
    const serverRows = new Map(
      serverNdjson
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>)
        .map((r) => [String(r.id), r]),
    );

    // Client RaceStateMachine replaying built signal/*.ndjson chunks
    const chunks = await buildRaceDualChunks(race, storage);
    assert.ok(chunks.length >= 1);

    const machine = new RaceStateMachine(race, starters);
    for (const c of chunks) {
      machine.applySignalNdjson(c.signalBody);
    }

    const clientResults = machine.getResults();
    assert.equal(clientResults.size, serverRows.size);

    for (const [id, srv] of serverRows) {
      const cli = clientResults.get(id);
      assert.ok(cli, `Missing client result for ${id}`);
      assert.equal(cli.status, srv.status);
      assert.equal(cli.start, srv.start);
      assert.equal(cli.finish, srv.finish);
      assert.equal(cli.used, srv.used);
      assert.equal(cli.passes.length, (srv.passes as unknown[]).length);
      for (let i = 0; i < cli.passes.length; i++) {
        const sp = (srv.passes as Record<string, unknown>[])[i];
        const cp = cli.passes[i];
        assert.equal(cp.elapsed, sp.elapsed);
        assert.equal(cp.pass?.ns, (sp.pass as { ns?: string } | undefined)?.ns);
      }
    }

    // All 3 raw signals (including pre-start warmup) are visible in ath-1's audit list with inline raw text
    const ath1Signals = machine.getAthleteResult("ath-1")?.allSignals ?? [];
    assert.equal(ath1Signals.length, 3);
    assert.match(ath1Signals[0].raw ?? "", /Y876300011\tBM\tE11:02:00\.000\tN4383071/);
    assert.match(ath1Signals[2].raw ?? "", /Y876200564\tBM\tE11:25:42\.049\tN4383071/);
  });

  it("replays both v:0 generic signals and legacy v:1 Emit-shaped signals seamlessly", () => {
    const race = makeRace();
    // Allow 876300011 as start gate for this test
    race.timers = [
      ...race.timers,
      { id: "876300011", serial: 876300011, name: "Start", role: "start" } as never,
    ];
    const starters = makeStarters();
    const machine = new RaceStateMachine(race, starters);

    const gateV0Ns = zdtNs("2026-12-12T11:08:00.250+01:00[Europe/Oslo]").toString();
    const passV1Ns = zdtNs("2026-12-12T11:23:00.250+01:00[Europe/Oslo]").toString();

    const ndjson = [
      // v:0 generic start signal from gate (no port tuple, no Emit-only fields)
      JSON.stringify({
        v: 0,
        op: "start",
        id: "emit:876300011:10",
        ns: gateV0Ns,
        at: "2026-12-12T10:08:00.250Z",
        src: "gate",
        device: "876300011",
        raw: "!10\tY876300011\tBP\tF0-1 11:08:00.250\tC248\tM10\tz2026-12-12 11:08:00",
      }),
      // Legacy v:1 finish pass (timer + by + code + seq + #L raw ref)
      JSON.stringify({
        v: 1,
        op: "pass",
        id: "emit:876200564:20",
        ns: passV1Ns,
        at: "2026-12-12T10:23:00.250Z",
        by: "emit:876200564",
        src: "emit",
        timer: "876200564",
        tag: "4000002",
        code: 248,
        seq: "20",
        raw: "raw/emit/000001-legacyabcdef.txt#L20",
      }),
    ].join("\n") + "\n";

    assert.equal(machine.applySignalNdjson(ndjson), 2);
    const ath2 = machine.getAthleteResult("ath-2");
    assert.equal(ath2?.used, "PT15M");
    assert.equal(ath2?.allSignals[0].raw, "raw/emit/000001-legacyabcdef.txt#L20");

    // Emit start-mat chip signal (`op: "start", src: "emit", tag`) + operator override precedence (`op: "start", src: "operator", by`)
    const chipStartNs = zdtNs("2026-12-12T11:08:02.000+01:00[Europe/Oslo]").toString();
    machine.applySignalEvents([
      {
        v: 0,
        op: "start",
        id: "emit:2002:99",
        ns: chipStartNs,
        at: "2026-12-12T10:08:02Z",
        src: "emit",
        device: "2002",
        tag: "4000002",
      },
    ]);
    assert.equal(machine.getAthleteResult("ath-2")?.used, "PT14M58.25S");

    const opStartNs = zdtNs("2026-12-12T11:08:05.250+01:00[Europe/Oslo]").toString();
    machine.applySignalEvents([
      {
        v: 0,
        op: "start",
        id: "op-start-override",
        ns: opStartNs,
        at: "2026-12-12T10:09:00Z",
        src: "operator",
        by: "che@nanotime.app",
        athleteId: "ath-2",
      },
    ]);
    assert.equal(machine.getAthleteResult("ath-2")?.used, "PT14M55S");
  });

  it("handles camera pass, retroactive chip link, start override, flag, and void events live", () => {
    const race = makeRace();
    const starters = makeStarters();
    const machine = new RaceStateMachine(race, starters);

    // Unlinked chip 4999999 crosses finish before operator links it to ath-3
    const chipPassNs = zdtNs("2026-12-12T11:28:30.500+01:00[Europe/Oslo]").toString();
    machine.applySignalEvents([
      {
        v: 1,
        id: "emit:876200564:99",
        ns: chipPassNs,
        at: "2026-12-12T10:28:30Z",
        by: "emit:876200564",
        src: "emit",
        op: "pass",
        timer: "876200564",
        tag: "4999999",
        seq: "99",
      },
    ]);
    assert.equal(machine.getAthleteResult("ath-3")?.finish, null);

    // Operator retroactively links chip 4999999 to ath-3
    machine.ingestLocalEvents([
      {
        v: 1,
        id: "op-tag-1",
        ns: zdtNs("2026-12-12T11:30:00.000+01:00[Europe/Oslo]").toString(),
        at: "2026-12-12T10:30:00Z",
        by: "admin@nanotime.app",
        src: "manual",
        op: "tag",
        athleteId: "ath-3",
        add: ["4999999"],
        note: "Spare chip",
      },
    ]);

    const ath3AfterTag = machine.getAthleteResult("ath-3");
    assert.equal(ath3AfterTag?.used, "PT20M0.5S");
    assert.equal(machine.events.length, 1);
    assert.equal(machine.events[0].athlete.id, "ath-3");

    // Operator records camera finish for ath-2 (no timer serial, only station: "finish")
    machine.ingestLocalEvents([
      {
        v: 1,
        id: "cam-fin-2",
        ns: zdtNs("2026-12-12T11:23:00.250+01:00[Europe/Oslo]").toString(),
        at: "2026-12-12T10:23:05Z",
        by: "camera@nanotime.app",
        src: "camera",
        op: "pass",
        athleteId: "ath-2",
        station: "finish",
        note: "Photo finish",
      },
    ]);
    assert.equal(machine.getAthleteResult("ath-2")?.used, "PT15M0.25S");

    // Operator overrides start time for ath-2 (+5s later) -> elapsed shrinks by 5s
    machine.ingestLocalEvents([
      {
        v: 1,
        id: "op-start-2",
        ns: zdtNs("2026-12-12T11:08:05.000+01:00[Europe/Oslo]").toString(),
        at: "2026-12-12T10:24:00Z",
        by: "admin@nanotime.app",
        src: "manual",
        op: "start",
        athleteId: "ath-2",
      },
    ]);
    assert.equal(machine.getAthleteResult("ath-2")?.used, "PT14M55.25S");

    // Operator voids the camera finish -> finish cleared, audit keeps voided signal
    machine.ingestLocalEvents([
      {
        v: 1,
        id: "op-void-2",
        ns: zdtNs("2026-12-12T11:25:00.000+01:00[Europe/Oslo]").toString(),
        at: "2026-12-12T10:25:00Z",
        by: "admin@nanotime.app",
        src: "manual",
        op: "void",
        target: "cam-fin-2",
        note: "Wrong bib",
      },
    ]);
    const ath2Voided = machine.getAthleteResult("ath-2");
    assert.equal(ath2Voided?.finish, null);
    assert.equal(ath2Voided?.used, null);
    assert.equal(ath2Voided?.allSignals.find((s) => s.eventId === "cam-fin-2")?.voided, true);

    // Operator sets DNS flag on ath-2
    machine.ingestLocalEvents([
      {
        v: 1,
        id: "op-flag-2",
        ns: zdtNs("2026-12-12T11:26:00.000+01:00[Europe/Oslo]").toString(),
        at: "2026-12-12T10:26:00Z",
        by: "admin@nanotime.app",
        src: "manual",
        op: "flag",
        athleteId: "ath-2",
        status: "DNS",
      },
    ]);
    assert.equal(machine.getAthlete("ath-2")?.status, "DNS");
    assert.equal(machine.getAthleteResult("ath-2")?.status, "DNS");
  });

  it("supports legacy precomputed times.ndjson fallback for races without signal chunks", () => {
    const race = makeRace();
    const starters = makeStarters();
    const machine = new RaceStateMachine(race, starters);

    const legacyLine = JSON.stringify({
      id: "ath-2",
      athlete: "ath-2",
      status: null,
      start: "2026-12-12T11:08:00+01:00[Europe/Oslo]",
      finish: "2026-12-12T11:22:10.5+01:00[Europe/Oslo]",
      used: "PT14M10.5S",
      passes: [],
    });
    const loaded = machine.applyLegacyTimesNdjson(legacyLine + "\n");
    assert.equal(loaded, 1);
    assert.equal(machine.getAthleteResult("ath-2")?.used, "PT14M10.5S");
  });

  it("classifies before/after on all message types at debug level and assigns log levels", () => {
    const race = makeRace(); // active: 11:00..15:00 Europe/Oslo
    const starter = makeStarters()[0]; // start ~11:07:30
    const win = resolveRaceWindowNs(race);
    const athStartNs = zdtNs("2026-12-12T11:07:30.000+01:00[Europe/Oslo]");
    const athFinishNs = zdtNs("2026-12-12T11:25:42.000+01:00[Europe/Oslo]");

    // 1. Start trigger before race window -> phase: before, level: debug
    const preGateNs = zdtNs("2026-12-12T10:45:00.000+01:00[Europe/Oslo]");
    const preGate = classifyDebugEvent({
      event: {
        v: 0,
        op: "start",
        id: "g-pre",
        ns: preGateNs.toString(),
        at: "2026-12-12T09:45:00Z",
        src: "gate",
        device: "876300011",
      },
      nsBig: preGateNs,
      window: win,
      athlete: null,
      athleteStartNs: null,
      athleteFinishNs: null,
      stationRole: "start",
    });
    assert.equal(preGate.phase, "before");
    assert.equal(preGate.level, "debug");
    assert.equal(preGate.deltaMs, -900_000);

    // 2. Gate release after race window -> phase: after, level: debug
    const postGateNs = zdtNs("2026-12-12T15:10:00.000+01:00[Europe/Oslo]");
    const postGate = classifyDebugEvent({
      event: {
        v: 0,
        op: "gate",
        id: "g-post",
        ns: postGateNs.toString(),
        at: "2026-12-12T14:10:00Z",
        src: "gate",
        device: "876300011",
        gate: "start",
        state: "release",
      },
      nsBig: postGateNs,
      window: win,
      athlete: null,
      athleteStartNs: null,
      athleteFinishNs: null,
      stationRole: "start",
    });
    assert.equal(postGate.phase, "after");
    assert.equal(postGate.level, "debug");
    assert.equal(postGate.deltaMs, 600_000);

    // 3. In-race gate release (F0-0) -> gate/debug; unmatched start trigger -> start/warn; matched start -> start/info
    const inRaceNs = zdtNs("2026-12-12T11:10:00.000+01:00[Europe/Oslo]");
    const releaseGate = classifyDebugEvent({
      event: {
        v: 0,
        op: "gate",
        id: "g-rel",
        ns: inRaceNs.toString(),
        at: "2026-12-12T10:10:00Z",
        src: "gate",
        device: "876300011",
        gate: "start",
        state: "release",
      },
      nsBig: inRaceNs,
      window: win,
      athlete: null,
      athleteStartNs: null,
      athleteFinishNs: null,
      stationRole: "start",
    });
    assert.equal(releaseGate.phase, "gate");
    assert.equal(releaseGate.level, "debug");

    const unmatchedStart = classifyDebugEvent({
      event: {
        v: 0,
        op: "start",
        id: "s-unmatched",
        ns: inRaceNs.toString(),
        at: "2026-12-12T10:10:00Z",
        src: "gate",
        device: "876300011",
      },
      nsBig: inRaceNs,
      window: win,
      athlete: null,
      athleteStartNs: null,
      athleteFinishNs: null,
      stationRole: "start",
    });
    assert.equal(unmatchedStart.phase, "start");
    assert.equal(unmatchedStart.level, "warn");

    const matchedStart = classifyDebugEvent({
      event: {
        v: 0,
        op: "start",
        id: "s-match",
        ns: athStartNs.toString(),
        at: "2026-12-12T10:07:30Z",
        src: "gate",
        device: "876300011",
      },
      nsBig: athStartNs,
      window: win,
      athlete: starter,
      athleteStartNs: athStartNs,
      athleteFinishNs: null,
      stationRole: "start",
    });
    assert.equal(matchedStart.phase, "start");
    assert.equal(matchedStart.level, "info");

    const operatorStart = classifyDebugEvent({
      event: {
        v: 0,
        op: "start",
        id: "s-op",
        ns: athStartNs.toString(),
        at: "2026-12-12T10:08:00Z",
        src: "operator",
        by: "che@nanotime.app",
        athleteId: starter.id,
      },
      nsBig: athStartNs,
      window: win,
      athlete: starter,
      athleteStartNs: athStartNs,
      athleteFinishNs: null,
      stationRole: "start",
    });
    assert.equal(operatorStart.phase, "start");
    assert.equal(operatorStart.level, "info");

    // 4. Unknown chip before race -> before/debug; during race -> unknown-chip/error
    const preChip = classifyDebugEvent({
      event: {
        v: 0,
        op: "pass",
        id: "p-pre-unk",
        ns: preGateNs.toString(),
        at: "2026-12-12T09:45:00Z",
        src: "emit",
        device: "876200564",
        tag: "99999",
      },
      nsBig: preGateNs,
      window: win,
      athlete: null,
      athleteStartNs: null,
      athleteFinishNs: null,
      stationRole: "finish",
    });
    assert.equal(preChip.phase, "before");
    assert.equal(preChip.level, "debug");

    const inRaceChip = classifyDebugEvent({
      event: {
        v: 0,
        op: "pass",
        id: "p-in-unk",
        ns: inRaceNs.toString(),
        at: "2026-12-12T10:10:00Z",
        src: "emit",
        device: "876200564",
        tag: "99999",
      },
      nsBig: inRaceNs,
      window: win,
      athlete: null,
      athleteStartNs: null,
      athleteFinishNs: null,
      stationRole: "finish",
    });
    assert.equal(inRaceChip.phase, "unknown-chip");
    assert.equal(inRaceChip.level, "error");

    // 5. Athlete pass before their own start -> before/debug; after their finish -> after/debug; finish -> finish/info
    const warmupNs = zdtNs("2026-12-12T11:02:00.000+01:00[Europe/Oslo]");
    const warmup = classifyDebugEvent({
      event: {
        v: 0,
        op: "pass",
        id: "p-warm",
        ns: warmupNs.toString(),
        at: "2026-12-12T10:02:00Z",
        src: "emit",
        device: "876300011",
        tag: "4383071",
      },
      nsBig: warmupNs,
      window: win,
      athlete: starter,
      athleteStartNs: athStartNs,
      athleteFinishNs: athFinishNs,
      stationRole: "pass",
    });
    assert.equal(warmup.phase, "before");
    assert.equal(warmup.level, "debug");

    const postFinishNs = zdtNs("2026-12-12T11:30:00.000+01:00[Europe/Oslo]");
    const postFinish = classifyDebugEvent({
      event: {
        v: 0,
        op: "pass",
        id: "p-post-fin",
        ns: postFinishNs.toString(),
        at: "2026-12-12T10:30:00Z",
        src: "emit",
        device: "876200564",
        tag: "4383071",
      },
      nsBig: postFinishNs,
      window: win,
      athlete: starter,
      athleteStartNs: athStartNs,
      athleteFinishNs: athFinishNs,
      stationRole: "finish",
    });
    assert.equal(postFinish.phase, "after");
    assert.equal(postFinish.level, "debug");

    const actualFinish = classifyDebugEvent({
      event: {
        v: 0,
        op: "pass",
        id: "p-fin",
        ns: athFinishNs.toString(),
        at: "2026-12-12T10:25:42Z",
        src: "emit",
        device: "876200564",
        tag: "4383071",
      },
      nsBig: athFinishNs,
      window: win,
      athlete: starter,
      athleteStartNs: athStartNs,
      athleteFinishNs: athFinishNs,
      stationRole: "finish",
    });
    assert.equal(actualFinish.phase, "finish");
    assert.equal(actualFinish.level, "info");

    // 6. Malformed raw message: before race -> debug; in race -> error
    const rawInRace = classifyDebugEvent({
      event: {
        v: 0,
        op: "raw",
        id: "r-in",
        ns: inRaceNs.toString(),
        at: "2026-12-12T10:10:00Z",
        src: "emit",
        reason: "missing-timestamp",
      },
      nsBig: inRaceNs,
      window: win,
      athlete: null,
      athleteStartNs: null,
      athleteFinishNs: null,
      stationRole: "",
    });
    assert.equal(rawInRace.phase, "invalid");
    assert.equal(rawInRace.level, "error");

    // 7. Cumulative log level threshold
    assert.equal(meetsLogLevel("debug", "info"), false);
    assert.equal(meetsLogLevel("info", "info"), true);
    assert.equal(meetsLogLevel("warn", "info"), true);
    assert.equal(meetsLogLevel("error", "info"), true);
    assert.equal(meetsLogLevel("info", "warn"), false);
    assert.equal(meetsLogLevel("warn", "warn"), true);
    assert.equal(meetsLogLevel("debug", "debug"), true);
  });

  it("derives live stream events from authoritative course passes (no duplicate Mål or post-finish walkovers)", () => {
    const race = makeRace();
    // Multi-lap 5 km course where Lap 1 (3 km) and Finish (Mål) share the same loop timer 876200564
    race.groups = [
      {
        name: "5 km",
        timers: [
          { id: "lap-1", name: "3 km", role: "pass", ids: ["876200564"], km: 3 },
          { id: "finish", name: "Mål", role: "finish", ids: ["876200564"], km: 5 },
        ],
      },
    ] as Race["groups"];
    const starters = makeStarters();
    const machine = new RaceStateMachine(race, starters);

    // Pre-start warm-up, Lap 1 (3 km), Finish (Mål), and a post-finish walkover 3.5 min later
    machine.applySignalEvents([
      {
        v: 0,
        op: "pass",
        id: "emit:876200564:1",
        ns: zdtNs("2026-12-12T11:05:00.000+01:00[Europe/Oslo]").toString(),
        at: "2026-12-12T10:05:00Z",
        src: "emit",
        device: "876200564",
        tag: "4383071",
      },
      {
        v: 0,
        op: "pass",
        id: "emit:876200564:2",
        ns: zdtNs("2026-12-12T11:16:00.000+01:00[Europe/Oslo]").toString(),
        at: "2026-12-12T10:16:00Z",
        src: "emit",
        device: "876200564",
        tag: "4383071",
      },
      {
        v: 0,
        op: "pass",
        id: "emit:876200564:3",
        ns: zdtNs("2026-12-12T11:25:00.000+01:00[Europe/Oslo]").toString(),
        at: "2026-12-12T10:25:00Z",
        src: "emit",
        device: "876200564",
        tag: "4383071",
      },
      {
        v: 0,
        op: "pass",
        id: "emit:876200564:4",
        ns: zdtNs("2026-12-12T11:28:30.000+01:00[Europe/Oslo]").toString(),
        at: "2026-12-12T10:28:30Z",
        src: "emit",
        device: "876200564",
        tag: "4383071",
      },
    ]);

    // Live stream must contain ONLY the 2 authoritative course passes: 3 km then Mål (no pre-start, no post-finish walkover)
    assert.equal(machine.events.length, 2);
    assert.equal(machine.events[0].station.name, "3 km");
    assert.equal(machine.events[0].station.role, "pass");
    assert.equal(machine.events[1].station.name, "Mål");
    assert.equal(machine.events[1].station.role, "finish");
    assert.equal(
      machine.events.filter((e) => e.station.name === "Mål").length,
      1,
    );
    // Audit log still preserves all 4 raw signals for Debug inspection
    assert.equal(machine.getAthleteResult("ath-1")?.allSignals.length, 4);
  });
});
