import "../../server/helpers/temporal_polyfill.ts";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { InMemoryStorage } from "../../server/storage/memory.ts";
import { buildRaceTimesNdjson } from "../../server/storage/r2_snapshots.ts";
import { buildRaceDualChunks } from "../../server/storage/signal_chunks.ts";
import { encodeSignalFrame } from "../../server/timing/signal_binary.ts";
import type { Race, Starter } from "../../server/types.ts";
import { wsApiUrl } from "../helpers/t0api.ts";
import {
  classifyDebugEvent,
  meetsLogLevel,
  resolveRaceWindowNs,
} from "./debug_classify.ts";
import { RaceStateMachine, type RaceMachineFetchers, type RacePhase } from "./race_machine.ts";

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

describe("pre-race loading", () => {
  it("retries failed initial chunks instead of declaring an upcoming race hydrated", async () => {
    const machine = new RaceStateMachine(makeRace(), makeStarters());
    machine.phase = "upcoming";
    let body: string | null = null;
    const fetchers: RaceMachineFetchers = {
      fetchChunkManifest: async () => ({ raceId: machine.race.id, status: "upcoming",
        chunks: [{ seq: 1, name: "000001-before-start.ndjson", lines: 1 }] }),
      fetchSignalChunk: async () => body,
    };
    assert.equal(await machine.syncOnce(fetchers), 0);
    assert.equal(machine.hydrated, false);
    assert.equal(machine.connected, false);
    body = JSON.stringify({ v: 0, id: "tag-before-start", op: "tag", src: "operator",
      ns: "1790000000000000000", athleteId: "ath-3", add: ["0xBEEF"] }) + "\n";
    assert.equal(await machine.syncOnce(fetchers), 1);
    assert.equal(machine.hydrated, true);
    assert.equal(machine.connected, true);
    assert.deepEqual(machine.getAthlete("ath-3")?.tags, ["0xBEEF"]);
  });

  it("polls upcoming races slowly, switches to live polling, and stops after completion", async (t) => {
    // Node 26's options form is newer than the repository's Node typings.
    Reflect.apply(t.mock.timers.enable, t.mock.timers, [{ apis: ["setTimeout"] }]);
    const machine = new RaceStateMachine(makeRace(), makeStarters());
    machine.phase = "upcoming";
    let phase: RacePhase = "upcoming";
    let requests = 0;
    const fetchers: RaceMachineFetchers = {
      fetchChunkManifest: async () => { requests++; return { raceId: machine.race.id, status: phase, chunks: [] }; },
    };
    const settled = () => new Promise<void>(resolve => setImmediate(resolve));
    try {
      machine.start(fetchers);
      await settled();
      assert.equal(requests, 1);
      t.mock.timers.tick(29_999);
      await settled();
      assert.equal(requests, 1);
      t.mock.timers.tick(1);
      await settled();
      assert.equal(requests, 2);
      phase = "live";
      t.mock.timers.tick(30_000);
      await settled();
      assert.equal(requests, 3);
      assert.equal(machine.phase, "live");
      phase = "completed";
      t.mock.timers.tick(3_000);
      await settled();
      assert.equal(requests, 4);
      assert.equal(machine.phase, "completed");
      t.mock.timers.tick(60_000);
      await settled();
      assert.equal(requests, 4);
    } finally { machine.stop(); }
  });
});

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
      machine.applySignalChunk(c.signalBody);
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

    // All 3 raw signals (including pre-start warmup) are visible in ath-1's audit list,
    // and verbatim Emit lines live in the paired cold raw/emit/*.txt chunk
    const ath1Signals = machine.getAthleteResult("ath-1")?.allSignals ?? [];
    assert.equal(ath1Signals.length, 3);
    assert.equal(ath1Signals[0].timer, "876300011");
    assert.equal(ath1Signals[2].timer, "876200564");
    assert.match(chunks[0].rawBody ?? "", /Y876300011\tBM\tE11:02:00\.000\tN4383071/);
    assert.match(chunks[0].rawBody ?? "", /Y876200564\tBM\tE11:25:42\.049\tN4383071/);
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

    // The physical gate keeps precedence over a later start-mat read; an operator override still wins.
    const chipStartNs = zdtNs("2026-12-12T11:08:02.000+01:00[Europe/Oslo]");
    machine.applySignalEvents([
      {
        v: 0,
        op: "start",
        id: "emit:2002:99",
        ns: chipStartNs,
        src: "emit",
        device: "2002",
        tag: "4000002",
      },
    ]);
    assert.equal(machine.getAthleteResult("ath-2")?.used, "PT15M");
    assert.equal(machine.getAthlete("ath-2")?.start, BigInt(gateV0Ns));
    // Without the physical pulse, the chip start remains a valid fallback.
    machine.applySignalEvents([{ v: 0, op: "void", id: "void-gate", target: "emit:876300011:10", ns: chipStartNs, src: "operator" }]);
    assert.equal(machine.getAthleteResult("ath-2")?.used, "PT14M58.25S");

    const opStartNs = zdtNs("2026-12-12T11:08:05.250+01:00[Europe/Oslo]");
    machine.applySignalEvents([
      {
        v: 0,
        op: "start",
        id: "op-start-override",
        ns: opStartNs,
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
    const chipPassNs = zdtNs("2026-12-12T11:28:30.500+01:00[Europe/Oslo]");
    machine.applySignalEvents([
      {
        v: 1,
        id: "emit:876200564:99",
        ns: chipPassNs,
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
        ns: zdtNs("2026-12-12T11:30:00.000+01:00[Europe/Oslo]"),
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
        ns: zdtNs("2026-12-12T11:23:00.250+01:00[Europe/Oslo]"),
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
        ns: zdtNs("2026-12-12T11:08:05.000+01:00[Europe/Oslo]"),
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
        ns: zdtNs("2026-12-12T11:25:00.000+01:00[Europe/Oslo]"),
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
        ns: zdtNs("2026-12-12T11:26:00.000+01:00[Europe/Oslo]"),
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
        ns: preGateNs,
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
        ns: postGateNs,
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
        ns: inRaceNs,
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
        ns: inRaceNs,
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
        ns: athStartNs,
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
        ns: athStartNs,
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
        ns: preGateNs,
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
        ns: inRaceNs,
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
        ns: warmupNs,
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
        ns: postFinishNs,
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
        ns: athFinishNs,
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
        ns: inRaceNs,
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
        ns: zdtNs("2026-12-12T11:05:00.000+01:00[Europe/Oslo]"),
        src: "emit",
        device: "876200564",
        tag: "4383071",
      },
      {
        v: 0,
        op: "pass",
        id: "emit:876200564:2",
        ns: zdtNs("2026-12-12T11:16:00.000+01:00[Europe/Oslo]"),
        src: "emit",
        device: "876200564",
        tag: "4383071",
      },
      {
        v: 0,
        op: "pass",
        id: "emit:876200564:3",
        ns: zdtNs("2026-12-12T11:25:00.000+01:00[Europe/Oslo]"),
        src: "emit",
        device: "876200564",
        tag: "4383071",
      },
      {
        v: 0,
        op: "pass",
        id: "emit:876200564:4",
        ns: zdtNs("2026-12-12T11:28:30.000+01:00[Europe/Oslo]"),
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

describe("RaceStateMachine Ideal-time grouping, diagnostics & resetAndRefresh", () => {
  const makeIdealRace = (): Race =>
    ({
      id: "race-ideal-machine-test",
      name: "Klubbmesterskap Machine Test",
      competition: "ideal",
      startType: "mass",
      public: true,
      timing: {
        resolution: 1000,
        minElapsedSeconds: 2,
        bucketResolutionMs: 1000,
      },
      runs: [
        { run: 1, label: "Run 1", start: "18:15:00", end: "18:29:00", durationMinutes: 14 },
        { run: 2, label: "Run 2", start: "18:35:00", end: "18:49:00", durationMinutes: 14 },
      ],
      active: {
        from: "2026-04-20T18:00:00+02:00[Europe/Oslo]" as unknown as Temporal.ZonedDateTime,
        until: "2026-04-20T21:00:00+02:00[Europe/Oslo]" as unknown as Temporal.ZonedDateTime,
        timeZone: "Europe/Oslo",
      },
      timers: [
        { id: "870100044", serial: 870100044, name: "Mål", role: "finish" },
      ] as unknown as Race["timers"],
      groups: [
        {
          name: "1 km",
          timers: [{ id: "pass-1", name: "Mål", role: "pass", ids: ["870100044"] }],
        },
      ] as Race["groups"],
      classes: [],
      courses: [],
      orgs: [],
      starts: [],
      updated: "2026-04-20T19:00:00Z",
    }) as unknown as Race;

  const makeIdealStarters = (): Starter[] => [
    {
      id: "i-1",
      bib: 223,
      gn: "Henry Antonius",
      fn: "Brokstad",
      gender: "",
      cat: "Idealtid",
      group: "1 km idealtid",
      club: "Kvaløysletta Skilag",
      tags: ["23"],
      startplanned: "18:15:00",
    },
    {
      id: "i-2",
      bib: 233,
      gn: "Kasper Lia",
      fn: "Jenssen",
      gender: "",
      cat: "Idealtid",
      group: "1 km idealtid",
      club: "Kvaløysletta Skilag",
      tags: ["33"],
      startplanned: "18:15:00",
    },
    {
      id: "i-3",
      bib: 258,
      gn: "William Bratteng",
      fn: "Holdahl",
      gender: "",
      cat: "Idealtid",
      group: "1 km idealtid",
      club: "Tromsø SK",
      tags: ["58"],
      startplanned: "18:15:00",
    },
    {
      id: "i-4",
      bib: 252,
      gn: "Ville Aksel",
      fn: "Gulle",
      gender: "",
      cat: "Idealtid",
      group: "1 km idealtid",
      club: "Kvaløysletta Skilag",
      tags: ["52"],
      startplanned: "18:15:00",
    },
    {
      id: "i-5",
      bib: 246,
      gn: "Sivert",
      fn: "Nordkild",
      gender: "",
      cat: "Idealtid",
      group: "1 km idealtid",
      club: "Kvaløysletta Skilag",
      tags: ["46"],
      startplanned: "18:15:00",
    },
  ];

  it("applies getIdealGroups post-rank filtering, computes getIdealDiagnostics, and formats Run 1 / Run 2 deterministically", () => {
    const race = makeIdealRace();
    const starters = makeIdealStarters();
    const machine = new RaceStateMachine(race, starters);

    // Intentionally ingest Run 2 pass for i-1 BEFORE Run 1 pass to verify deterministic Run 1 / Run 2 order,
    // plus an out-of-window pass, a duplicate in-window pass, and an unpaired Round 1 pass (tag 46).
    machine.applySignalEvents([
      // OOW pre-race
      {
        v: 1,
        op: "pass",
        id: "ev-oow",
        ns: zdtNs("2026-04-20T16:33:27.000+02:00[Europe/Oslo]"),
        src: "emit",
        device: "870100044",
        tag: "23",
      },
      // i-1 Run 2 arrived first
      {
        v: 1,
        op: "pass",
        id: "ev-1-r2",
        ns: zdtNs("2026-04-20T18:41:30.973+02:00[Europe/Oslo]"),
        src: "emit",
        device: "870100044",
        tag: "23",
      },
      // i-1 Run 1 arrived second
      {
        v: 1,
        op: "pass",
        id: "ev-1-r1",
        ns: zdtNs("2026-04-20T18:21:30.783+02:00[Europe/Oslo]"),
        src: "emit",
        device: "870100044",
        tag: "23",
      },
      // i-1 duplicate in Run 1 (must be ignored)
      {
        v: 1,
        op: "pass",
        id: "ev-1-r1-dup",
        ns: zdtNs("2026-04-20T18:25:00.000+02:00[Europe/Oslo]"),
        src: "emit",
        device: "870100044",
        tag: "23",
      },
      // i-2: diff 420ms -> <1 s (rank 1)
      {
        v: 1,
        op: "pass",
        id: "ev-2-r1",
        ns: zdtNs("2026-04-20T18:19:51.442+02:00[Europe/Oslo]"),
        src: "emit",
        device: "870100044",
        tag: "33",
      },
      {
        v: 1,
        op: "pass",
        id: "ev-2-r2",
        ns: zdtNs("2026-04-20T18:39:51.022+02:00[Europe/Oslo]"),
        src: "emit",
        device: "870100044",
        tag: "33",
      },
      // i-3: diff 1237ms -> <2 s (rank 2)
      {
        v: 1,
        op: "pass",
        id: "ev-3-r1",
        ns: zdtNs("2026-04-20T18:23:33.138+02:00[Europe/Oslo]"),
        src: "emit",
        device: "870100044",
        tag: "58",
      },
      {
        v: 1,
        op: "pass",
        id: "ev-3-r2",
        ns: zdtNs("2026-04-20T18:43:31.901+02:00[Europe/Oslo]"),
        src: "emit",
        device: "870100044",
        tag: "58",
      },
      // i-4: diff 4142ms -> <5 s (empty <3 s, <4 s skipped -> rank 3)
      {
        v: 1,
        op: "pass",
        id: "ev-4-r1",
        ns: zdtNs("2026-04-20T18:20:29.711+02:00[Europe/Oslo]"),
        src: "emit",
        device: "870100044",
        tag: "52",
      },
      {
        v: 1,
        op: "pass",
        id: "ev-4-r2",
        ns: zdtNs("2026-04-20T18:40:33.853+02:00[Europe/Oslo]"),
        src: "emit",
        device: "870100044",
        tag: "52",
      },
      // i-5 (tag 46): Run 1 only -> excluded from Ideal leaderboard, present in diagnostics
      {
        v: 1,
        op: "pass",
        id: "ev-5-r1",
        ns: zdtNs("2026-04-20T18:18:39.465+02:00[Europe/Oslo]"),
        src: "emit",
        device: "870100044",
        tag: "46",
      },
    ]);

    // Unfiltered groups
    const allGroups = machine.getIdealGroups();
    assert.equal(allGroups.length, 3);
    assert.deepEqual(
      allGroups.map((g) => ({
        label: g.label,
        rank: g.rank,
        totalCount: g.totalCount,
        visible: g.entries.length,
      })),
      [
        { label: "<1 s", rank: 1, totalCount: 2, visible: 2 },
        { label: "<2 s", rank: 2, totalCount: 1, visible: 1 },
        { label: "<5 s", rank: 3, totalCount: 1, visible: 1 },
      ],
    );

    // Deterministic Run 1 / Run 2 formatting even though Run 2 arrived before Run 1 for i-1
    const firstEntry = allGroups[0].entries[0];
    assert.equal(firstEntry.athlete.bib, 223);
    assert.equal(firstEntry.finishFormatted, "18:21:30 / 18:41:30");
    assert.equal(firstEntry.runsFormatted, "06:30.783 / 06:30.973");

    // Post-rank filtering by query (bib/name/club) keeps true overall rank & totalCount
    const byName = machine.getIdealGroups("gulle");
    assert.equal(byName.length, 1);
    assert.equal(byName[0].rank, 3);
    assert.equal(byName[0].label, "<5 s");
    assert.equal(byName[0].totalCount, 1);
    assert.equal(byName[0].entries[0].rank, 3);
    assert.equal(byName[0].entries[0].athlete.bib, 252);

    const byClub = machine.getIdealGroups({ query: "tromsø" });
    assert.equal(byClub.length, 1);
    assert.equal(byClub[0].rank, 2);
    assert.equal(byClub[0].entries[0].athlete.id, "i-3");

    const byTagTopN = machine.getIdealGroups({ query: "33", topN: 1 });
    assert.equal(byTagTopN.length, 1);
    assert.equal(byTagTopN[0].rank, 1);
    assert.equal(byTagTopN[0].totalCount, 2);
    assert.equal(byTagTopN[0].entries.length, 1);
    assert.equal(byTagTopN[0].entries[0].athlete.bib, 233);

    const byTop3 = machine.getIdealGroups({ topN: 3 });
    assert.equal(byTop3.length, 2);
    assert.equal(byTop3[0].entries.length, 2);
    assert.equal(byTop3[1].entries.length, 1);

    // Operator diagnostics
    const diag = machine.getIdealDiagnostics();
    assert.equal(diag.run1Count, 5);
    assert.equal(diag.run2Count, 4);
    assert.equal(diag.pairedCount, 4);
    assert.equal(diag.outOfWindowCount, 1);
    assert.equal(diag.duplicateInWindowCount, 1);
    assert.equal(diag.unpairedRun1.length, 1);
    assert.equal(diag.unpairedRun1[0].bib, 246);
    assert.equal(diag.unpairedRun1[0].tag, "46");
    assert.equal(diag.unpairedRun1[0].run1Used, "03:39.465");
    assert.equal(diag.unpairedRun1[0].run1Clock, "18:18:39");
    assert.equal(diag.unpairedRun2.length, 0);

    // Live feed only contains paired finishers (4 finishers * 2 passes = 8), excluding tag 46
    assert.equal(machine.events.length, 8);
    assert.equal(machine.events.some((e) => e.athlete.id === "i-5"), false);
  });

  it("resetAndRefresh clears seen chunks/events and reloads from seq 0 (e.g. upgrading to operator chunks)", async () => {
    const race = makeIdealRace();
    const starters = makeIdealStarters().slice(0, 2); // i-1 (tag 23) and i-2 (tag 33)
    const machine = new RaceStateMachine(race, starters);

    const publicChunk = [
      JSON.stringify({
        v: 1,
        op: "pass",
        id: "ev-1-r1",
        ns: zdtNs("2026-04-20T18:21:30.783+02:00[Europe/Oslo]").toString(),
        src: "emit",
        device: "870100044",
        tag: "23",
      }),
      JSON.stringify({
        v: 1,
        op: "pass",
        id: "ev-1-r2",
        ns: zdtNs("2026-04-20T18:41:30.973+02:00[Europe/Oslo]").toString(),
        src: "emit",
        device: "870100044",
        tag: "23",
      }),
    ].join("\n") + "\n";

    // Operator chunk includes unpaired Round 1 passing for tag 33 (plus i-1's passes)
    const operatorChunk = publicChunk +
      JSON.stringify({
        v: 1,
        op: "pass",
        id: "ev-2-r1",
        ns: zdtNs("2026-04-20T18:19:51.442+02:00[Europe/Oslo]").toString(),
        src: "emit",
        device: "870100044",
        tag: "33",
      }) + "\n";

    let mode: "public" | "operator" = "public";
    const requestedAfter: number[] = [];

    const fetchers = {
      fetchChunkManifest: async (_raceId: string, afterSeq: number) => {
        requestedAfter.push(afterSeq);
        if (afterSeq >= 1) {
          return { raceId: race.id, status: "completed" as const, chunks: [] };
        }
        return {
          raceId: race.id,
          status: "completed" as const,
          chunks: [
            {
              seq: 1,
              name: mode === "public" ? "000001-pub.ndjson" : "000001-op.ndjson",
              lines: mode === "public" ? 2 : 3,
              fromNs: "0",
              untilNs: "1",
            },
          ],
        };
      },
      fetchSignalChunk: async (_raceId: string, name: string) =>
        name.includes("-op") ? operatorChunk : publicChunk,
    };

    // 1. Initial public sync
    const initialAdded = await machine.refreshFromServer({ fetchers });
    assert.equal(initialAdded, 2);
    assert.equal(machine.lastChunkSeq, 1);
    assert.equal(machine.getIdealDiagnostics().run1Count, 1);
    assert.equal(machine.getIdealDiagnostics().unpairedRun1.length, 0);

    // 2. Switch to operator mode and call resetAndRefresh()
    const prevRebuild = machine.rebuildGeneration;
    mode = "operator";
    const resetAdded = await machine.resetAndRefresh(fetchers);
    assert.equal(resetAdded, 3);
    assert.equal(machine.lastChunkSeq, 1);
    assert.ok(machine.rebuildGeneration > prevRebuild);
    assert.deepEqual(requestedAfter, [0, 0]);

    const opDiag = machine.getIdealDiagnostics();
    assert.equal(opDiag.run1Count, 2);
    assert.equal(opDiag.run2Count, 1);
    assert.equal(opDiag.pairedCount, 1);
    assert.equal(opDiag.unpairedRun1.length, 1);
    assert.equal(opDiag.unpairedRun1[0].tag, "33");
  });
});

class MockRaceWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  readonly url: string;
  readyState = MockRaceWebSocket.CONNECTING;
  sent: string[] = [];
  closeCalls: Array<{ code?: number; reason?: string }> = [];
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;

  constructor(url: string) {
    this.url = url;
  }

  send(data: string): void {
    this.sent.push(String(data));
  }

  close(code = 1000, reason = ""): void {
    this.closeCalls.push({ code, reason });
    this.readyState = MockRaceWebSocket.CLOSED;
  }

  emitOpen(): void {
    this.readyState = MockRaceWebSocket.OPEN;
    this.onopen?.({ type: "open" } as Event);
  }

  emitMessage(data: unknown): void {
    const payload = typeof data === "string" ? data : JSON.stringify(data);
    this.onmessage?.({ data: payload } as MessageEvent);
  }

  emitError(): void {
    this.onerror?.({ type: "error" } as Event);
  }

  emitClose(code = 1006, reason = "", wasClean = false): void {
    this.readyState = MockRaceWebSocket.CLOSED;
    this.onclose?.({ code, reason, wasClean } as CloseEvent);
  }
}

const flushMicrotasks = async (rounds = 4): Promise<void> => {
  for (let i = 0; i < rounds; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
};

const makeLiveRaceWindow = (
  race: Race,
  offsetFromMinutes = -30,
  offsetUntilMinutes = 120,
): Race => {
  const now = Temporal.Now.instant();
  return {
    ...race,
    active: {
      from: now.add({ minutes: offsetFromMinutes }).toZonedDateTimeISO("Europe/Oslo"),
      until: now.add({ minutes: offsetUntilMinutes }).toZonedDateTimeISO("Europe/Oslo"),
      timeZone: "Europe/Oslo",
    },
  };
};

describe("RaceStateMachine WebSocket subscription & fallback (M3)", () => {
  it("wsApiUrl maps http->ws and https->wss for T0ApiBase and window.location.origin", () => {
    const origWindow = (globalThis as { window?: unknown }).window;
    try {
      (globalThis as { window?: unknown }).window = {
        location: { origin: "https://nanotime.app" },
      };
      assert.equal(
        wsApiUrl("/race/test-1/ws"),
        "wss://nanotime.app/api/race/test-1/ws",
      );
      assert.equal(
        wsApiUrl("/api/race/test-1/ws"),
        "wss://nanotime.app/api/race/test-1/ws",
      );

      (globalThis as { window?: unknown }).window = {
        location: { origin: "http://localhost:5173" },
      };
      assert.equal(
        wsApiUrl("/race/test-1/ws"),
        "ws://localhost:5173/api/race/test-1/ws",
      );
    } finally {
      if (origWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = origWindow;
      }
    }
  });

  it("subscribes via WS for upcoming/live, opens no WS for completed, and catches up on hello", async () => {
    // 1. Completed race hydrates from R2 signalChunks without opening WS
    const completedRace: Race = {
      ...makeLiveRaceWindow(makeRace(), -180, -60),
      signalChunks: [{ seq: 1, name: "000001-done.nte0", lines: 1 }],
    };
    const completedMachine = new RaceStateMachine(completedRace, makeStarters());
    const completedSockets: MockRaceWebSocket[] = [];
    const doneBytes = encodeSignalFrame([
      {
        v: 1,
        op: "pass",
        id: "done-1",
        ns: zdtNs("2026-12-12T11:20:00.000+01:00[Europe/Oslo]"),
        src: "emit",
        timer: "876200564",
        tag: "4383071",
      },
    ]);
    completedMachine.start({
      fetchChunkManifest: async () => {
        throw new Error("Should not call /chunks when R2 completed shortcut applies");
      },
      fetchSignalChunk: async () => doneBytes,
      createWebSocket: (url) => {
        const ws = new MockRaceWebSocket(url);
        completedSockets.push(ws);
        return ws as unknown as WebSocket;
      },
    });
    await flushMicrotasks();
    assert.equal(completedMachine.phase, "completed");
    assert.equal(completedMachine.hydrated, true);
    assert.equal(completedSockets.length, 0);
    completedMachine.stop();

    // 2. Live race opens WS and catches up when hello.latestSeq > lastChunkSeq
    const liveRace = makeLiveRaceWindow(makeRace());
    const liveMachine = new RaceStateMachine(liveRace, makeStarters());
    const sockets: MockRaceWebSocket[] = [];
    let manifestCalls = 0;
    const catchupBytes = encodeSignalFrame([
      {
        v: 1,
        op: "pass",
        id: "live-1",
        ns: zdtNs("2026-12-12T11:16:30.000+01:00[Europe/Oslo]"),
        src: "emit",
        timer: "876300011",
        tag: "4383071",
      },
    ]);
    liveMachine.start({
      fetchChunkManifest: async (_id, afterSeq) => {
        manifestCalls++;
        if (manifestCalls === 1) {
          assert.equal(afterSeq, 0);
          return { raceId: liveRace.id, status: "live", chunks: [] };
        }
        assert.equal(afterSeq, 0);
        return {
          raceId: liveRace.id,
          status: "live",
          chunks: [{ seq: 1, name: "000001-catchup.nte0", lines: 1 }],
        };
      },
      fetchSignalChunk: async () => catchupBytes,
      createWebSocket: (url) => {
        const ws = new MockRaceWebSocket(url);
        sockets.push(ws);
        return ws as unknown as WebSocket;
      },
    });
    await flushMicrotasks();
    assert.equal(sockets.length, 1);
    assert.match(sockets[0].url, /\/api\/race\/race-c2-test\/ws$/);

    sockets[0].emitOpen();
    sockets[0].emitMessage({
      type: "hello",
      raceId: liveRace.id,
      status: "live",
      public: true,
      latestSeq: 1,
    });
    await flushMicrotasks();
    assert.equal(manifestCalls, 2);
    assert.equal(liveMachine.lastChunkSeq, 1);
    assert.equal(liveMachine.connected, true);
    assert.equal(liveMachine.events.length, 1);
    liveMachine.stop();
  });

  it("deduplicates by #seenChunkNames, reloads rebuilt chunks at same seq via fetchSignalChunk, and recovers sequence gaps", async () => {
    const race = makeLiveRaceWindow(makeRace());
    const machine = new RaceStateMachine(race, makeStarters());
    const sockets: MockRaceWebSocket[] = [];
    const fetchedChunks: string[] = [];
    const manifestAfters: number[] = [];

    const chunk1Bytes = encodeSignalFrame([
      {
        v: 1,
        op: "pass",
        id: "ev-c1",
        ns: zdtNs("2026-12-12T11:15:00.000+01:00[Europe/Oslo]"),
        src: "emit",
        timer: "876300011",
        tag: "4383071",
      },
    ]);
    const chunk1RebuiltBytes = encodeSignalFrame([
      {
        v: 1,
        op: "pass",
        id: "ev-c1",
        ns: zdtNs("2026-12-12T11:15:00.000+01:00[Europe/Oslo]"),
        src: "emit",
        timer: "876300011",
        tag: "4383071",
      },
      {
        v: 1,
        op: "pass",
        id: "ev-c1-rebuilt",
        ns: zdtNs("2026-12-12T11:25:00.000+01:00[Europe/Oslo]"),
        src: "emit",
        timer: "876200564",
        tag: "4383071",
      },
    ]);
    const chunk2Bytes = encodeSignalFrame([
      {
        v: 1,
        op: "pass",
        id: "ev-c2-gap",
        ns: zdtNs("2026-12-12T11:18:00.000+01:00[Europe/Oslo]"),
        src: "emit",
        timer: "876300011",
        tag: "4000002",
      },
    ]);
    const chunk3Bytes = encodeSignalFrame([
      {
        v: 1,
        op: "pass",
        id: "ev-c3",
        ns: zdtNs("2026-12-12T11:24:00.000+01:00[Europe/Oslo]"),
        src: "emit",
        timer: "876200564",
        tag: "4000002",
      },
    ]);

    const chunkMap = new Map<string, Uint8Array>([
      ["000001-aaaa.nte0", chunk1Bytes],
      ["000001-bbbb.nte0", chunk1RebuiltBytes],
      ["000002-cccc.nte0", chunk2Bytes],
      ["000003-dddd.nte0", chunk3Bytes],
    ]);

    machine.start({
      fetchChunkManifest: async (_id, afterSeq) => {
        manifestAfters.push(afterSeq);
        if (afterSeq === 0) {
          return { raceId: race.id, status: "live", chunks: [] };
        }
        return {
          raceId: race.id,
          status: "live",
          chunks: [
            { seq: 2, name: "000002-cccc.nte0", lines: 1 },
            { seq: 3, name: "000003-dddd.nte0", lines: 1 },
          ],
        };
      },
      fetchSignalChunk: async (_id, name) => {
        fetchedChunks.push(name);
        return chunkMap.get(name) ?? null;
      },
      createWebSocket: (url) => {
        const ws = new MockRaceWebSocket(url);
        sockets.push(ws);
        return ws as unknown as WebSocket;
      },
    });
    await flushMicrotasks();
    sockets[0].emitOpen();
    sockets[0].emitMessage({
      type: "hello",
      raceId: race.id,
      status: "live",
      public: true,
      latestSeq: 0,
    });
    await flushMicrotasks();

    // 1. Deliver seq 1
    sockets[0].emitMessage({
      type: "chunks",
      raceId: race.id,
      audience: "public",
      chunks: [{ seq: 1, name: "000001-aaaa.nte0", lines: 1 }],
      latestSeq: 1,
    });
    await flushMicrotasks();
    assert.equal(machine.lastChunkSeq, 1);
    assert.equal(fetchedChunks.length, 1);
    assert.equal(machine.getAthleteResult("ath-1")?.finish, null);

    // 2. Duplicate delivery of same name is ignored
    sockets[0].emitMessage({
      type: "chunks",
      raceId: race.id,
      audience: "public",
      chunks: [{ seq: 1, name: "000001-aaaa.nte0", lines: 1 }],
      latestSeq: 1,
    });
    await flushMicrotasks();
    assert.equal(fetchedChunks.length, 1);

    // 3. Rebuilt chunk at SAME seq=1 with new SHA-256 name is NOT dropped!
    sockets[0].emitMessage({
      type: "chunks",
      raceId: race.id,
      audience: "public",
      chunks: [{ seq: 1, name: "000001-bbbb.nte0", lines: 2 }],
      latestSeq: 1,
    });
    await flushMicrotasks();
    assert.deepEqual(fetchedChunks, ["000001-aaaa.nte0", "000001-bbbb.nte0"]);
    assert.ok(machine.getAthleteResult("ath-1")?.finish);

    // 4. Gap: receive seq=3 while lastChunkSeq=1 -> triggers syncOnce(?after=1)
    sockets[0].emitMessage({
      type: "chunks",
      raceId: race.id,
      audience: "public",
      chunks: [{ seq: 3, name: "000003-dddd.nte0", lines: 1 }],
      latestSeq: 3,
    });
    await flushMicrotasks();
    assert.deepEqual(manifestAfters, [0, 1]);
    assert.equal(machine.lastChunkSeq, 3);
    assert.equal(
      fetchedChunks.filter((n) => n === "000003-dddd.nte0").length,
      1,
    );
    assert.ok(fetchedChunks.includes("000002-cccc.nte0"));
    machine.stop();
  });

  it("handles WS meta updates (race sport/discipline/venue/active & starters) and completed lifecycle without reconnecting", async () => {
    const race = makeLiveRaceWindow(makeRace());
    const machine = new RaceStateMachine(race, makeStarters());
    const sockets: MockRaceWebSocket[] = [];
    let currentRace: Race = { ...race };
    let currentStarters: Starter[] = makeStarters();
    let manifestCalls = 0;

    const finalBytes = encodeSignalFrame([
      {
        v: 1,
        op: "pass",
        id: "final-1",
        ns: zdtNs("2026-12-12T11:25:00.000+01:00[Europe/Oslo]"),
        src: "emit",
        timer: "876200564",
        tag: "4383071",
      },
    ]);

    machine.start({
      fetchChunkManifest: async () => {
        manifestCalls++;
        return { raceId: race.id, status: "live", chunks: [] };
      },
      fetchSignalChunk: async () => finalBytes,
      fetchRaceMeta: async () => currentRace,
      fetchStartlist: async () => currentStarters,
      createWebSocket: (url) => {
        const ws = new MockRaceWebSocket(url);
        sockets.push(ws);
        return ws as unknown as WebSocket;
      },
    });
    await flushMicrotasks();
    sockets[0].emitOpen();
    sockets[0].emitMessage({
      type: "hello",
      raceId: race.id,
      status: "live",
      public: true,
      latestSeq: 0,
    });
    await flushMicrotasks();
    assert.equal(manifestCalls, 1);

    // 1. Metadata & startlist update via WS "meta"
    currentRace = {
      ...race,
      sport: "Skiskyting",
      discipline: "Sprint",
      where: { venue: { name: "Kvaløya Arena" } } as Race["where"],
    };
    currentStarters = [
      ...makeStarters(),
      {
        id: "ath-4",
        bib: 18,
        gn: "Per",
        fn: "Skier",
        gender: "M",
        cat: "G 16 år",
        group: "5 km",
        club: "Tromsø",
        tags: ["4000099"],
        startplanned: "11:09:00",
      },
    ];
    sockets[0].emitMessage({
      type: "meta",
      raceId: race.id,
      audience: "public",
      status: "live",
      public: true,
      reason: "setup",
    });
    await flushMicrotasks();
    assert.equal(machine.race.sport, "Skiskyting");
    assert.equal(machine.race.discipline, "Sprint");
    assert.equal(machine.race.where?.venue?.name, "Kvaløya Arena");
    assert.equal(machine.getAthletes().length, 4);
    assert.equal(sockets.length, 1);
    assert.equal(sockets[0].closeCalls.length, 0);

    // 2. Completion via WS "meta" -> closes WS(1000), hydrates R2 meta.json chunks, never reconnects
    currentRace = {
      ...makeLiveRaceWindow(currentRace, -180, -30),
      signalChunks: [{ seq: 1, name: "000001-final.nte0", lines: 1 }],
    };
    sockets[0].emitMessage({
      type: "meta",
      raceId: race.id,
      audience: "public",
      status: "completed",
      public: true,
      reason: "lifecycle",
    });
    await flushMicrotasks();
    assert.equal(machine.phase, "completed");
    assert.equal(machine.hydrated, true);
    assert.equal(sockets[0].closeCalls.length, 1);
    assert.equal(sockets[0].closeCalls[0].code, 1000);
    assert.ok(machine.getAthleteResult("ath-1")?.finish);
    assert.equal(sockets.length, 1);
    assert.equal(manifestCalls, 1); // hydrated directly from R2 meta.json signalChunks
    machine.stop();
  });

  it("runs 30s idle ping and transitions to completed when active.until elapses without server mutation", async (t) => {
    Reflect.apply(t.mock.timers.enable, t.mock.timers, [
      { apis: ["setTimeout", "setInterval"] },
    ]);
    const race = makeLiveRaceWindow(makeRace(), -30, 60);
    const machine = new RaceStateMachine(race, makeStarters());
    const sockets: MockRaceWebSocket[] = [];
    let finalMetaCalls = 0;

    const finalBytes = encodeSignalFrame([
      {
        v: 1,
        op: "pass",
        id: "idle-fin-1",
        ns: zdtNs("2026-12-12T11:25:00.000+01:00[Europe/Oslo]"),
        src: "emit",
        timer: "876200564",
        tag: "4383071",
      },
    ]);

    machine.start({
      fetchChunkManifest: async () => ({ raceId: race.id, status: "live", chunks: [] }),
      fetchSignalChunk: async () => finalBytes,
      fetchRaceMeta: async () => {
        finalMetaCalls++;
        return {
          ...makeLiveRaceWindow(race, -180, -1),
          signalChunks: [{ seq: 1, name: "000001-idlefin.nte0", lines: 1 }],
        };
      },
      createWebSocket: (url) => {
        const ws = new MockRaceWebSocket(url);
        sockets.push(ws);
        return ws as unknown as WebSocket;
      },
    });
    await flushMicrotasks();
    sockets[0].emitOpen();
    sockets[0].emitMessage({
      type: "hello",
      raceId: race.id,
      status: "live",
      public: true,
      latestSeq: 0,
    });
    await flushMicrotasks();

    // First 30_000 ms idle tick sends raw "ping"; "pong" is ignored cleanly
    t.mock.timers.tick(30_000);
    await flushMicrotasks();
    assert.deepEqual(sockets[0].sent, ["ping"]);
    sockets[0].emitMessage("pong");
    assert.equal(machine.phase, "live");

    // Simulate active.until elapsing in place (time-driven completion)
    const past = Temporal.Now.instant().subtract({ minutes: 5 }).toZonedDateTimeISO("Europe/Oslo");
    machine.race.active.until = past;

    t.mock.timers.tick(30_000);
    await flushMicrotasks();
    assert.equal(machine.phase, "completed");
    assert.equal(finalMetaCalls, 1);
    assert.equal(sockets[0].closeCalls[0].code, 1000);
    assert.ok(machine.getAthleteResult("ath-1")?.finish);
    assert.equal(sockets.length, 1);
    machine.stop();
  });

  it("suspends WS on visibilitychange hidden and catches up + re-opens on visible", async () => {
    const origDocument = (globalThis as { document?: unknown }).document;
    const listeners = new Map<string, Set<() => void>>();
    const mockDoc = {
      hidden: false,
      addEventListener: (type: string, fn: () => void) => {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener: (type: string, fn: () => void) => {
        listeners.get(type)?.delete(fn);
      },
    };
    (globalThis as { document?: unknown }).document = mockDoc;

    try {
      const race = makeLiveRaceWindow(makeRace());
      const machine = new RaceStateMachine(race, makeStarters());
      const sockets: MockRaceWebSocket[] = [];
      let manifestCalls = 0;

      machine.start({
        fetchChunkManifest: async () => {
          manifestCalls++;
          return { raceId: race.id, status: "live", chunks: [] };
        },
        createWebSocket: (url) => {
          const ws = new MockRaceWebSocket(url);
          sockets.push(ws);
          return ws as unknown as WebSocket;
        },
      });
      await flushMicrotasks();
      assert.equal(sockets.length, 1);
      assert.equal(manifestCalls, 1);
      sockets[0].emitOpen();

      // Hide tab -> closes WS cleanly (1000, "hidden")
      mockDoc.hidden = true;
      for (const fn of listeners.get("visibilitychange") ?? []) fn();
      await flushMicrotasks();
      assert.equal(sockets[0].closeCalls.length, 1);
      assert.deepEqual(sockets[0].closeCalls[0], { code: 1000, reason: "hidden" });

      // Show tab -> runs catch-up syncOnce() and re-opens WS
      mockDoc.hidden = false;
      for (const fn of listeners.get("visibilitychange") ?? []) fn();
      await flushMicrotasks();
      assert.equal(manifestCalls, 2);
      assert.equal(sockets.length, 2);
      machine.stop();
    } finally {
      if (origDocument === undefined) {
        delete (globalThis as { document?: unknown }).document;
      } else {
        (globalThis as { document?: unknown }).document = origDocument;
      }
    }
  });

  it("resets WS failure/fallback flags and re-upgrades WS on resetAndRefresh after auth load", async (t) => {
    Reflect.apply(t.mock.timers.enable, t.mock.timers, [{ apis: ["setTimeout"] }]);
    const race = makeLiveRaceWindow(makeRace());
    const machine = new RaceStateMachine(race, makeStarters());
    const sockets: MockRaceWebSocket[] = [];
    let allowWs = false;

    const publicFetchers: RaceMachineFetchers = {
      fetchChunkManifest: async () => null, // pre-auth 404 on private race
      createWebSocket: (url) => {
        const ws = new MockRaceWebSocket(url);
        sockets.push(ws);
        return ws as unknown as WebSocket;
      },
    };

    try {
      machine.start(publicFetchers);
      await flushMicrotasks();
      assert.equal(sockets.length, 1);

      // Simulate 3 pre-auth WS handshake failures -> switches to polling fallback
      sockets[0].emitClose(1006, "404");
      await flushMicrotasks();
      t.mock.timers.tick(2_000);
      await flushMicrotasks();
      assert.equal(sockets.length, 2);

      sockets[1].emitClose(1006, "404");
      await flushMicrotasks();
      t.mock.timers.tick(4_000);
      await flushMicrotasks();
      assert.equal(sockets.length, 3);

      sockets[2].emitClose(1006, "404");
      await flushMicrotasks();
      assert.equal(machine.transportMode, "polling");

      // Now auth resolves -> resetAndRefresh(operatorFetchers) clears fallback and re-opens WS
      allowWs = true;
      const opBytes = encodeSignalFrame([
        {
          v: 1,
          op: "pass",
          id: "op-1",
          ns: zdtNs("2026-12-12T11:18:00.000+01:00[Europe/Oslo]"),
          src: "emit",
          timer: "876300011",
          tag: "4383071",
        },
      ]);
      const operatorFetchers: RaceMachineFetchers = {
        preferFreshManifest: true,
        fetchChunkManifest: async () => ({
          raceId: race.id,
          status: "live",
          chunks: [{ seq: 1, name: "000001-op.nte0", lines: 1 }],
        }),
        fetchSignalChunk: async () => opBytes,
        createWebSocket: (url) => {
          assert.equal(allowWs, true);
          const ws = new MockRaceWebSocket(url);
          sockets.push(ws);
          return ws as unknown as WebSocket;
        },
      };

      const added = await machine.resetAndRefresh(operatorFetchers);
      assert.equal(added, 1);
      assert.equal(machine.transportMode, "ws");
      assert.equal(sockets.length, 4);
      sockets[3].emitOpen();
      sockets[3].emitMessage({
        type: "hello",
        raceId: race.id,
        status: "live",
        public: false,
        latestSeq: 1,
      });
      await flushMicrotasks();
      assert.equal(machine.connected, true);
    } finally {
      machine.stop();
    }
  });

  it("handles transient reconnect backoff, missing WebSocket fallback, 501 immediate fallback, 4003 private close, and idempotent stop()", async (t) => {
    Reflect.apply(t.mock.timers.enable, t.mock.timers, [{ apis: ["setTimeout"] }]);

    // 1. Missing WebSocket global -> polling immediately
    const origWebSocket = (globalThis as { WebSocket?: unknown }).WebSocket;
    const origWindow = (globalThis as { window?: unknown }).window;
    try {
      (globalThis as { WebSocket?: unknown }).WebSocket = undefined;
      (globalThis as { window?: unknown }).window = { location: { origin: "https://nanotime.app" } };
      let pollCalls = 0;
      const mNoWs = new RaceStateMachine(makeLiveRaceWindow(makeRace()), makeStarters());
      mNoWs.start({
        fetchChunkManifest: async () => {
          pollCalls++;
          return { raceId: mNoWs.race.id, status: "live", chunks: [] };
        },
      });
      await flushMicrotasks();
      assert.equal(mNoWs.transportMode, "polling");
      assert.equal(pollCalls, 1);
      t.mock.timers.tick(3_000);
      await flushMicrotasks();
      assert.equal(pollCalls, 2);
      mNoWs.stop();
    } finally {
      (globalThis as { WebSocket?: unknown }).WebSocket = origWebSocket;
      if (origWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = origWindow;
      }
    }

    // 2. Immediate 501 rejection -> switches cleanly to polling without WS retry loop
    const race = makeLiveRaceWindow(makeRace());
    const m501 = new RaceStateMachine(race, makeStarters());
    const s501: MockRaceWebSocket[] = [];
    let poll501 = 0;
    m501.start({
      fetchChunkManifest: async () => {
        poll501++;
        return { raceId: race.id, status: "live", chunks: [] };
      },
      createWebSocket: (url) => {
        const ws = new MockRaceWebSocket(url);
        s501.push(ws);
        return ws as unknown as WebSocket;
      },
    });
    await flushMicrotasks();
    assert.equal(s501.length, 1);
    s501[0].emitClose(1006, "501 WebSocket live stream unavailable");
    await flushMicrotasks();
    assert.equal(m501.transportMode, "polling");
    t.mock.timers.tick(3_000);
    await flushMicrotasks();
    assert.equal(s501.length, 1);
    assert.equal(poll501, 2);
    m501.stop();

    // 3. Fatal close 4003 (race made private) -> no infinite WS reconnect
    const m4003 = new RaceStateMachine(race, makeStarters());
    const s4003: MockRaceWebSocket[] = [];
    m4003.start({
      fetchChunkManifest: async () => ({ raceId: race.id, status: "live", chunks: [] }),
      createWebSocket: (url) => {
        const ws = new MockRaceWebSocket(url);
        s4003.push(ws);
        return ws as unknown as WebSocket;
      },
    });
    await flushMicrotasks();
    s4003[0].emitOpen();
    s4003[0].emitClose(4003, "Race is private", true);
    await flushMicrotasks();
    assert.equal(m4003.connected, false);
    assert.equal(m4003.transportMode, "polling");
    t.mock.timers.tick(60_000);
    await flushMicrotasks();
    assert.equal(s4003.length, 1);
    m4003.stop();

    // 4. Transient disconnect backoff + idempotent stop() detaching WS listeners
    const mRetry = new RaceStateMachine(race, makeStarters());
    const sRetry: MockRaceWebSocket[] = [];
    mRetry.start({
      fetchChunkManifest: async () => ({ raceId: race.id, status: "live", chunks: [] }),
      createWebSocket: (url) => {
        const ws = new MockRaceWebSocket(url);
        sRetry.push(ws);
        return ws as unknown as WebSocket;
      },
    });
    await flushMicrotasks();
    sRetry[0].emitOpen();
    sRetry[0].emitMessage({
      type: "hello",
      raceId: race.id,
      status: "live",
      public: true,
      latestSeq: 0,
    });
    await flushMicrotasks();
    assert.equal(mRetry.connected, true);

    // Drop after opening -> backoff reconnects within 1500ms (1000ms * [0.75..1.25])
    sRetry[0].emitClose(1006, "network drop");
    await flushMicrotasks();
    assert.equal(mRetry.connected, false);
    t.mock.timers.tick(1_500);
    await flushMicrotasks();
    assert.equal(sRetry.length, 2);
    sRetry[1].emitOpen();

    // Idempotent stop(): detaches listeners, closes once(1000), repeated stop() is no-op
    mRetry.stop();
    mRetry.stop();
    assert.equal(sRetry[1].closeCalls.length, 1);
    assert.equal(sRetry[1].closeCalls[0].code, 1000);
    assert.equal(sRetry[1].onclose, null);
    assert.equal(sRetry[1].onmessage, null);
    t.mock.timers.tick(60_000);
    await flushMicrotasks();
    assert.equal(sRetry.length, 2);
  });

  it("does not advance lastChunkSeq past a WS sequence gap when catch-up manifest sync fails", async () => {
    const race = makeLiveRaceWindow(makeRace());
    const machine = new RaceStateMachine(race, makeStarters());
    const sockets: MockRaceWebSocket[] = [];
    const mkPass = (id: string, offsetSec: number) =>
      encodeSignalFrame([{
        v: 1,
        op: "pass",
        id,
        ns: zdtNs("2026-12-12T11:20:00.000+01:00[Europe/Oslo]") +
          BigInt(offsetSec) * 1_000_000_000n,
        src: "emit",
        timer: "876200564",
        tag: "4383071",
      }]);

    let initialDone = false;
    try {
      machine.start({
        fetchChunkManifest: async () => {
          if (!initialDone) {
            initialDone = true;
            return {
              raceId: race.id,
              status: "live",
              chunks: [{ seq: 1, name: "000001-aaaa.nte0", lines: 1 }],
            };
          }
          // Transient catch-up failure on /chunks?after=1
          return null;
        },
        fetchSignalChunk: async (_id, name) =>
          mkPass(name, Number(name.slice(0, 6))),
        createWebSocket: (url) => {
          const ws = new MockRaceWebSocket(url);
          sockets.push(ws);
          return ws as unknown as WebSocket;
        },
      });
      await flushMicrotasks();
      sockets[0].emitOpen();
      sockets[0].emitMessage({
        type: "hello",
        raceId: race.id,
        status: "live",
        public: true,
        latestSeq: 1,
      });
      await flushMicrotasks();
      assert.equal(machine.lastChunkSeq, 1);

      // WS jumps seq 1 -> seq 4 while catch-up /chunks?after=1 fails
      sockets[0].emitMessage({
        type: "chunks",
        raceId: race.id,
        audience: "public",
        chunks: [{ seq: 4, name: "000004-dddd.nte0", lines: 1 }],
        latestSeq: 4,
      });
      await flushMicrotasks();
      assert.equal(machine.lastChunkSeq, 1);
    } finally {
      machine.stop();
    }
  });

  it("ignores stale start() and visibilitychange syncOnce completions after stop()/restart or flapping", async () => {
    const race = makeLiveRaceWindow(makeRace());
    const machine = new RaceStateMachine(race, makeStarters());
    const sockets: MockRaceWebSocket[] = [];
    let resolveF1!: (v: null) => void;
    const f1Promise = new Promise<null>((r) => {
      resolveF1 = r;
    });

    try {
      const f1: RaceMachineFetchers = {
        fetchChunkManifest: async () => await f1Promise,
        createWebSocket: (url) => {
          const ws = new MockRaceWebSocket(url);
          sockets.push(ws);
          return ws as unknown as WebSocket;
        },
      };
      const f2: RaceMachineFetchers = {
        fetchChunkManifest: async () => ({
          raceId: race.id,
          status: "live",
          chunks: [],
        }),
        createWebSocket: (url) => {
          const ws = new MockRaceWebSocket(url);
          sockets.push(ws);
          return ws as unknown as WebSocket;
        },
      };

      machine.start(f1);
      machine.stop();
      machine.start(f2);
      await flushMicrotasks();
      assert.equal(sockets.length, 1);
      sockets[0].emitOpen();

      // Slow f1 resolves after f2 already opened its WS
      resolveF1(null);
      await flushMicrotasks();
      assert.equal(sockets.length, 1);
      assert.equal(sockets[0].closeCalls.length, 0);
    } finally {
      machine.stop();
    }

    // visibilitychange flapping while syncOnce is in-flight
    const origDocument = (globalThis as { document?: unknown }).document;
    const listeners = new Map<string, Set<() => void>>();
    const mockDoc = {
      hidden: false,
      addEventListener: (type: string, fn: () => void) => {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener: (type: string, fn: () => void) => {
        listeners.get(type)?.delete(fn);
      },
    };
    (globalThis as { document?: unknown }).document = mockDoc;

    const m2 = new RaceStateMachine(race, makeStarters());
    const s2: MockRaceWebSocket[] = [];
    let callCount = 0;
    let resolveSlow!: (v: { raceId: string; status: "live"; chunks: never[] }) => void;
    const slowPromise = new Promise<{ raceId: string; status: "live"; chunks: never[] }>(
      (r) => {
        resolveSlow = r;
      },
    );

    try {
      m2.start({
        fetchChunkManifest: async () => {
          callCount++;
          if (callCount === 1) {
            return { raceId: race.id, status: "live", chunks: [] };
          }
          return await slowPromise;
        },
        createWebSocket: (url) => {
          const ws = new MockRaceWebSocket(url);
          s2.push(ws);
          return ws as unknown as WebSocket;
        },
      });
      await flushMicrotasks();
      assert.equal(s2.length, 1);
      s2[0].emitOpen();

      // Rapid hidden -> visible -> hidden -> visible while slow syncOnce is in-flight
      mockDoc.hidden = true;
      for (const fn of listeners.get("visibilitychange") ?? []) fn();
      mockDoc.hidden = false;
      for (const fn of listeners.get("visibilitychange") ?? []) fn();
      await flushMicrotasks();

      mockDoc.hidden = true;
      for (const fn of listeners.get("visibilitychange") ?? []) fn();
      mockDoc.hidden = false;
      for (const fn of listeners.get("visibilitychange") ?? []) fn();
      await flushMicrotasks();

      resolveSlow({ raceId: race.id, status: "live", chunks: [] });
      await flushMicrotasks();
      assert.equal(s2.length, 2);
    } finally {
      m2.stop();
      if (origDocument === undefined) {
        delete (globalThis as { document?: unknown }).document;
      } else {
        (globalThis as { document?: unknown }).document = origDocument;
      }
    }
  });

  it("preserves pending WS reconnect when an overlapping non-reset refreshFromServer() finishes last", async () => {
    const race = makeLiveRaceWindow(makeRace());
    const machine = new RaceStateMachine(race, makeStarters());
    const sockets: MockRaceWebSocket[] = [];

    const opBytes = encodeSignalFrame([
      {
        v: 1,
        op: "pass",
        id: "op-overlap-1",
        ns: zdtNs("2026-12-12T11:19:00.000+01:00[Europe/Oslo]"),
        src: "emit",
        timer: "876300011",
        tag: "4383071",
      },
    ]);

    let resolveFirstOpManifest!: (v: {
      raceId: string;
      status: "live";
      chunks: Array<{ seq: number; name: string; lines: number }>;
    }) => void;
    const firstOpManifest = new Promise<{
      raceId: string;
      status: "live";
      chunks: Array<{ seq: number; name: string; lines: number }>;
    }>((resolve) => {
      resolveFirstOpManifest = resolve;
    });

    const publicFetchers: RaceMachineFetchers = {
      fetchChunkManifest: async () => ({
        raceId: race.id,
        status: "live",
        chunks: [],
      }),
      createWebSocket: (url) => {
        const ws = new MockRaceWebSocket(url);
        sockets.push(ws);
        return ws as unknown as WebSocket;
      },
    };

    let opManifestCalls = 0;
    const operatorFetchers: RaceMachineFetchers = {
      preferFreshManifest: true,
      fetchChunkManifest: async () => {
        opManifestCalls++;
        if (opManifestCalls === 1) {
          return await firstOpManifest;
        }
        return {
          raceId: race.id,
          status: "live",
          chunks: [{ seq: 1, name: "000001-op.nte0", lines: 1 }],
        };
      },
      fetchSignalChunk: async () => opBytes,
      createWebSocket: (url) => {
        const ws = new MockRaceWebSocket(url);
        sockets.push(ws);
        return ws as unknown as WebSocket;
      },
    };

    try {
      machine.start(publicFetchers);
      await flushMicrotasks();
      assert.equal(sockets.length, 1);
      sockets[0].emitOpen();

      // Start auth-upgrade resetAndRefresh(operatorFetchers), which closes public WS
      // and waits on its manifest request.
      const resetPromise = machine.resetAndRefresh(operatorFetchers);
      await flushMicrotasks();
      assert.equal(sockets[0].closeCalls.length, 1);
      assert.deepEqual(sockets[0].closeCalls[0], {
        code: 1000,
        reason: "auth-upgrade",
      });
      assert.equal(sockets.length, 1);

      // Overlap a non-reset refreshFromServer() while resetAndRefresh is still in-flight;
      // this second call has shouldReconnectWs === false and finishes last.
      const followUpPromise = machine.refreshFromServer({ reset: false });
      await flushMicrotasks();

      resolveFirstOpManifest({
        raceId: race.id,
        status: "live",
        chunks: [{ seq: 1, name: "000001-op.nte0", lines: 1 }],
      });

      const [resetAdded, followUpAdded] = await Promise.all([
        resetPromise,
        followUpPromise,
      ]);
      await flushMicrotasks();

      assert.equal(resetAdded, 1);
      assert.equal(followUpAdded, 0);
      assert.equal(opManifestCalls, 2);
      assert.equal(machine.transportMode, "ws");
      assert.equal(sockets.length, 2);

      sockets[1].emitOpen();
      sockets[1].emitMessage({
        type: "hello",
        raceId: race.id,
        status: "live",
        public: false,
        latestSeq: 1,
      });
      await flushMicrotasks();
      assert.equal(machine.connected, true);
    } finally {
      machine.stop();
    }
  });
});
