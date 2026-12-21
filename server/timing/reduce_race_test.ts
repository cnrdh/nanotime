import "../helpers/temporal_polyfill.ts";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { RaceStateMachine } from "../../app/timing/race_machine.ts";
import {
  formatClockMsNs,
  formatEmitClockAndServerTs,
  formatIsoDurationNs,
  formatZdtIsoNs,
} from "../helpers/fast_time.ts";
import { parseEmitText } from "../ingest/emit/parse.ts";
import {
  extractPlainDateTime,
  timeSignalFromEmit,
} from "../ingest/emit/to_time_signal.ts";
import {
  ingestEqMetadata,
  starterFromEqContestant,
} from "../ingest/eq/metadata_ingest.ts";
import {
  extractRaceGroupsWithTimers,
  extractTimerStations,
  raceFromEqEvent,
} from "../ingest/eq/race_from_eq.ts";
import { InMemoryStorage } from "../storage/memory.ts";
import { buildRaceTimesNdjson } from "../storage/r2_snapshots.ts";
import { buildRaceDualChunks } from "../storage/signal_chunks.ts";
import type { Race, Starter } from "../types.ts";
import {
  computeAthleteResult,
  minPlausibleFinishNs,
  processIncidentIntoSignals,
  recomputeRaceResults,
  resolveCourseFinishKm,
} from "./engine.ts";
import { reduceRaceState } from "./reduce_race.ts";
import {
  emitLineToSignalEvent,
  type RaceSignalEvent,
  stringifyTimeSignal,
  synthesizeEmitTagLine,
} from "./signal_event.ts";
import { matchStartGateSignalsBatch } from "./start_gate.ts";

const zdtNs = (iso: string): bigint =>
  Temporal.ZonedDateTime.from(iso).epochNanoseconds;
const inst = (iso: string): Temporal.Instant => Temporal.Instant.from(iso);

const makeRace = (overrides: Partial<Race> = {}): Race =>
  ({
    id: "race-b2-test",
    name: "Batch 2 Test Race",
    active: {
      from: "2026-12-12T10:00:00+01:00[Europe/Oslo]" as unknown as Temporal.ZonedDateTime,
      until: "2026-12-12T15:00:00+01:00[Europe/Oslo]" as unknown as Temporal.ZonedDateTime,
      timeZone: "Europe/Oslo",
    },
    timers: [
      { id: "876100008", serial: 876100008, name: "Start", role: "start" },
      { id: "876300011", serial: 876300011, name: "Split", role: "pass" },
      { id: "876200564", serial: 876200564, name: "Mål", role: "finish" },
    ] as unknown as Race["timers"],
    groups: [
      {
        name: "5 km",
        timers: [
          { id: "split-1", name: "2.5 km", role: "pass", ids: ["876300011"], km: 2.5 },
          { id: "finish", name: "Mål", role: "finish", ids: ["876200564"], km: 5 },
        ],
      },
    ] as Race["groups"],
    classes: [],
    courses: [],
    orgs: [],
    starts: [],
    updated: "2026-12-12T12:00:00Z",
    ...overrides,
  }) as unknown as Race;

const makeStarters = (): Starter[] => [
  {
    id: "ath-1",
    bib: 1,
    gn: "Ada",
    fn: "Lovelace",
    gender: "F",
    cat: "K Senior",
    group: "5 km",
    club: "Tromsø",
    tags: ["1001"],
    startplanned: "11:00:00",
  },
  {
    id: "ath-2",
    bib: 2,
    gn: "Grace",
    fn: "Hopper",
    gender: "F",
    cat: "K Senior",
    group: "5 km",
    club: "Senja",
    tags: [],
    startplanned: "11:01:00",
  },
];

describe("Batch 2 — Single-source-of-truth reducer & timing hardening", () => {
  it("replays op:gate, op:start precedence, and op:void undoing start/tag/flag cleanly", () => {
    const race = makeRace();
    const starters = makeStarters();

    const gateNs = zdtNs("2026-12-12T11:00:01.250+01:00[Europe/Oslo]");
    const overrideNs = zdtNs("2026-12-12T11:00:02.000+01:00[Europe/Oslo]");
    const finishNs = zdtNs("2026-12-12T11:15:01.250+01:00[Europe/Oslo]");

    const baseEvents: RaceSignalEvent[] = [
      {
        v: 1,
        op: "gate",
        id: "emit:876100008:gate1",
        ns: gateNs,
        by: "emit:876100008",
        src: "emit",
        timer: "876100008",
        port: [0, 1],
        code: 0,
        seq: "1",
      },
      {
        v: 1,
        op: "pass",
        id: "emit:876200564:fin1",
        ns: finishNs,
        by: "emit:876200564",
        src: "emit",
        timer: "876200564",
        tag: "1001",
        seq: "2",
      },
    ];

    // 1. op:gate sets exact millisecond start -> 15m00.000s elapsed
    const r1 = reduceRaceState({ race, initialStarters: starters, events: baseEvents });
    assert.equal(r1.resultsByAthleteId.get("ath-1")?.startNs, gateNs);
    assert.equal(r1.resultsByAthleteId.get("ath-1")?.usedDurationIso, "PT15M");

    // 2. Operator op:start overrides gate -> 14m59.250s elapsed
    const startOverride: RaceSignalEvent = {
      v: 1,
      op: "start",
      id: "op-start-1",
      ns: overrideNs,
      by: "admin@nanotime.app",
      src: "manual",
      athleteId: "ath-1",
    };
    const r2 = reduceRaceState({
      race,
      initialStarters: starters,
      events: [...baseEvents, startOverride],
    });
    assert.equal(r2.resultsByAthleteId.get("ath-1")?.startNs, overrideNs);
    assert.equal(r2.resultsByAthleteId.get("ath-1")?.usedDurationIso, "PT14M59.25S");

    // 3. Voiding op:start restores op:gate!
    const voidStart: RaceSignalEvent = {
      v: 1,
      op: "void",
      id: "op-void-start-1",
      ns: zdtNs("2026-12-12T11:17:00+01:00[Europe/Oslo]"),
      by: "admin@nanotime.app",
      src: "manual",
      target: "op-start-1",
    };
    const r3 = reduceRaceState({
      race,
      initialStarters: starters,
      events: [...baseEvents, startOverride, voidStart],
    });
    assert.equal(r3.resultsByAthleteId.get("ath-1")?.startNs, gateNs);
    assert.equal(r3.resultsByAthleteId.get("ath-1")?.usedDurationIso, "PT15M");

    // 4. op:flag + void op:flag restores FIN, and initialStarters is never mutated
    const flagDsq: RaceSignalEvent = {
      v: 1,
      op: "flag",
      id: "op-flag-1",
      ns: zdtNs("2026-12-12T11:18:00+01:00[Europe/Oslo]"),
      by: "admin@nanotime.app",
      src: "manual",
      athleteId: "ath-1",
      status: "DSQ",
    };
    const voidFlag: RaceSignalEvent = {
      v: 1,
      op: "void",
      id: "op-void-flag-1",
      ns: zdtNs("2026-12-12T11:19:00+01:00[Europe/Oslo]"),
      by: "admin@nanotime.app",
      src: "manual",
      target: "op-flag-1",
    };
    const r4 = reduceRaceState({
      race,
      initialStarters: starters,
      events: [...baseEvents, flagDsq, voidFlag],
    });
    assert.equal(r4.resultsByAthleteId.get("ath-1")?.status, "FIN");
    assert.equal(starters[0].start, undefined);
    assert.equal(starters[0].status, undefined);
  });

  it("unifies server recomputeRaceResults, buildRaceTimesNdjson, and RaceStateMachine across operator edits", async () => {
    const storage = new InMemoryStorage();
    const race = makeRace();
    const starters = makeStarters();
    await storage.saveRace(race);
    for (const s of starters) await storage.saveRaceAthlete(race.id, s);

    // Hardware pass for ath-1
    await storage.saveRaceTagSignal({
      raceId: race.id,
      tag: "1001",
      timer: "876200564",
      seq: 10n,
      ns: zdtNs("2026-12-12T11:20:00+01:00[Europe/Oslo]"),
      id: "emit:500",
      code: 248,
    });
    // Operator camera finish for ath-2 (no chip) + start-gate match for ath-1
    await storage.saveRaceGateSignal({
      raceId: race.id,
      timer: "876100008",
      id: "emit:501",
      prefix: [0, 1],
      code: 0,
      seq: 11n,
      ns: zdtNs("2026-12-12T11:00:00.500+01:00[Europe/Oslo]"),
    });
    const gateBatch = await matchStartGateSignalsBatch({ race, storage });
    assert.equal(gateBatch.matched, 1);

    // Operator camera finish for ath-2
    await storage.saveRaceEvent(race.id, {
      v: 1,
      op: "pass",
      id: "cam-fin-2",
      ns: zdtNs("2026-12-12T11:19:30+01:00[Europe/Oslo]"),
      by: "admin@nanotime.app",
      src: "camera",
      athleteId: "ath-2",
      station: "finish",
    });

    const savedEvents = await storage.listRaceEvents(race.id);
    // Start gate match must have emitted an immutable op:start event!
    assert.ok(savedEvents.some((e) => e.op === "start" && e.athleteId === "ath-1"));

    const recomputed = await recomputeRaceResults(race, storage);
    const ath2Recomputed = recomputed.find((r) => r.athleteId === "ath-2");
    assert.equal(ath2Recomputed?.usedDurationIso, "PT18M30S");

    const timesNdjson = await buildRaceTimesNdjson(race, storage);
    const serverRows = new Map(
      timesNdjson.trim().split("\n").map((l) => {
        const obj = JSON.parse(l);
        return [obj.id as string, obj];
      }),
    );

    const chunks = await buildRaceDualChunks(race, storage);
    const machine = new RaceStateMachine(race, await storage.listRaceAthletes(race.id));
    for (const c of chunks) machine.applySignalChunk(c.signalBody);

    for (const [id, srv] of serverRows) {
      const cli = machine.getAthleteResult(id);
      assert.equal(cli?.status, srv.status);
      assert.equal(cli?.start, srv.start);
      assert.equal(cli?.finish, srv.finish);
      assert.equal(cli?.used, srv.used);
    }
    assert.equal(machine.getAthleteResult("ath-2")?.used, "PT18M30S");
  });

  it("does not skip failed chunks or mark hydrated=true on partial chunk failure", async () => {
    const race = makeRace({
      active: {
        from: "2020-01-01T10:00:00+01:00[Europe/Oslo]" as unknown as Temporal.ZonedDateTime,
        until: "2020-01-01T15:00:00+01:00[Europe/Oslo]" as unknown as Temporal.ZonedDateTime,
        timeZone: "Europe/Oslo",
      },
      signalChunks: [
        { seq: 1, name: "000001-aaaaaaaaaaaa.ndjson", sha256: "a".repeat(64), count: 1 },
        { seq: 2, name: "000002-bbbbbbbbbbbb.ndjson", sha256: "b".repeat(64), count: 1 },
      ],
    });
    const machine = new RaceStateMachine(race, makeStarters());

    const ev1: RaceSignalEvent = {
      v: 1,
      op: "pass",
      id: "ev-1",
      ns: zdtNs("2020-01-01T11:05:00+01:00[Europe/Oslo]"),
      by: "emit:876300011",
      src: "emit",
      timer: "876300011",
      tag: "1001",
    };
    const ev2: RaceSignalEvent = {
      v: 1,
      op: "pass",
      id: "ev-2",
      ns: zdtNs("2020-01-01T11:15:00+01:00[Europe/Oslo]"),
      by: "emit:876200564",
      src: "emit",
      timer: "876200564",
      tag: "1001",
    };

    let failFirst = true;
    const fetchers = {
      fetchChunkManifest: async () => null,
      fetchSignalChunkNdjson: async (_raceId: string, name: string) => {
        if (name.startsWith("000001")) {
          if (failFirst) return null;
          return stringifyTimeSignal(ev1) + "\n";
        }
        return stringifyTimeSignal(ev2) + "\n";
      },
    };

    await machine.syncOnce(fetchers);
    assert.equal(machine.hydrated, false);
    assert.equal(machine.lastChunkSeq, 0);
    assert.equal(machine.signalLog.length, 1);

    // Retry succeeds: loads missing chunk 1 (out-of-order -> bumps rebuildGeneration) and finishes hydration
    failFirst = false;
    const prevGen = machine.rebuildGeneration;
    await machine.syncOnce(fetchers);
    assert.equal(machine.hydrated, true);
    assert.equal(machine.lastChunkSeq, 2);
    assert.equal(machine.signalLog.length, 2);
    assert.equal(machine.signalLog[0].id, "ev-1");
    assert.equal(machine.signalLog[1].id, "ev-2");
    assert.ok(machine.rebuildGeneration > prevGen);
  });

  it("ignores out-of-range Emit dates in processIncidentIntoSignals", async () => {
    const storage = new InMemoryStorage();
    const race = makeRace();
    await storage.saveRace(race);

    const nextDay = await processIncidentIntoSignals({
      race,
      storage,
      incident: {
        OriginalMessage:
          "!999\tY876200564\tBM\tE11:20:00.000\tN1001\tC248\tM1\tz2026-12-13 11:20:01",
      },
    });
    assert.equal(nextDay.kind, "ignored");
    assert.equal((await storage.listRaceTagSignals(race.id)).length, 0);

    const raceDay = await processIncidentIntoSignals({
      race,
      storage,
      incident: {
        OriginalMessage:
          "!1000\tY876200564\tBM\tE11:20:00.000\tN1001\tC248\tM2\tz2026-12-12 11:20:01",
      },
    });
    assert.equal(raceDay.kind, "tag");
    assert.equal((await storage.listRaceTagSignals(race.id)).length, 1);
  });

  it("debounces parallel backup loops and prevents missed lap from stealing finish on multi-lap courses", () => {
    const race = makeRace({
      groups: [
        {
          name: "10 km",
          timers: [
            { id: "lap1", name: "Lap 1", role: "pass", ids: ["S1", "S2"], km: 3.3 },
            { id: "mid", name: "6.6 km", role: "pass", ids: ["M1"], km: 6.6 },
            { id: "finish", name: "Mål", role: "finish", ids: ["S1", "S2"], km: 10 },
          ],
        },
      ] as Race["groups"],
    });
    const athlete: Starter = {
      ...makeStarters()[0],
      group: "10 km",
    };

    // Case A: parallel backup loops S1 + S2 read 0.4s apart at Lap 1 (must NOT match finish 0.4s later!)
    const backupRead = computeAthleteResult({
      race,
      athlete,
      signals: [
        { tag: "1001", timer: "S1", seq: 1n, ns: zdtNs("2026-12-12T11:10:00.000+01:00[Europe/Oslo]") },
        { tag: "1001", timer: "S2", seq: 2n, ns: zdtNs("2026-12-12T11:10:00.400+01:00[Europe/Oslo]") },
      ],
    });
    assert.equal(backupRead.passes[0].ns, zdtNs("2026-12-12T11:10:00.000+01:00[Europe/Oslo]"));
    assert.equal(backupRead.finishNs, null);
    assert.equal(backupRead.status, "STARTED");

    // Case B: skier missed Lap 1 on S1/S2, hit 6.6 km (M1) at 11:20, finished on S1 at 11:30
    const missedLap = computeAthleteResult({
      race,
      athlete,
      signals: [
        { tag: "1001", timer: "M1", seq: 3n, ns: zdtNs("2026-12-12T11:20:00.000+01:00[Europe/Oslo]") },
        { tag: "1001", timer: "S1", seq: 4n, ns: zdtNs("2026-12-12T11:30:00.000+01:00[Europe/Oslo]") },
      ],
    });
    assert.equal(missedLap.passes[0].ns, undefined);
    assert.equal(missedLap.passes[1].ns, zdtNs("2026-12-12T11:20:00.000+01:00[Europe/Oslo]"));
    assert.equal(missedLap.finishNs, zdtNs("2026-12-12T11:30:00.000+01:00[Europe/Oslo]"));
    assert.equal(missedLap.usedDurationIso, "PT30M");
    assert.equal(missedLap.status, "FIN");
  });

  it("handles seq=0 synthetic lines, clean emit IDs, >12h offline uploads, offset z, and empty C", () => {
    const tz = "Europe/Oslo";

    // seq === 0n and emit: prefix round-trip cleanly without !0 drop or double emit: prefix
    const synth0 = synthesizeEmitTagLine(
      {
        id: "emit:4242",
        timer: "876200564",
        tag: "4383071",
        seq: 0n,
        ns: zdtNs("2026-12-12T11:25:00.000+01:00[Europe/Oslo]"),
      },
      tz,
    );
    const ev0 = emitLineToSignalEvent(synth0, tz);
    assert.ok(ev0 && ev0.op === "pass");
    assert.equal(ev0.v, 0);
    assert.equal(ev0.id, "emit:876200564:4242");
    assert.equal(ev0.timer, "876200564");
    assert.equal(ev0.raw, synth0);
    assert.equal(parseEmitText(ev0.raw!).M, 0);

    // seq === 0n without numeric id must not emit !0
    const synthNoId = synthesizeEmitTagLine(
      {
        timer: "876200564",
        tag: "4383071",
        seq: 0n,
        ns: zdtNs("2026-12-12T11:25:00.000+01:00[Europe/Oslo]"),
      },
      tz,
    );
    assert.ok(emitLineToSignalEvent(synthNoId, tz) !== null);

    // Offline Emit upload delayed 13.5h on same day must NOT shift +24h into tomorrow
    assert.equal(
      extractPlainDateTime("10:00:00.000", "2026-12-12 23:30:00", tz)?.toString(),
      "2026-12-12T10:00:00",
    );
    // z with UTC Z converts into race timezone instead of failing
    assert.equal(
      extractPlainDateTime("11:25:00.000", "2026-12-12T10:25:01Z", tz)?.toString(),
      "2026-12-12T11:25:00",
    );
    // Real Emit BM message with empty optional C tab parses cleanly
    const emptyC = parseEmitText(
      "!876100008\tY876100008\tBM\tE13:46:06.030\tT00:00:00.000\tN4348504\tC\tM2275\tz2026-01-10 13:46:07",
    );
    const sigEmptyC = timeSignalFromEmit(emptyC, tz);
    assert.ok(sigEmptyC && "tag" in sigEmptyC);
    assert.equal(sigEmptyC.tag, "4348504");
    assert.equal(sigEmptyC.code, undefined);
  });

  it("maps EQ Er_start stations, interprets ISO Starttid in race timezone, and preserves race fields on re-ingest", async () => {
    // Er_start -> role: "start"
    const stations = extractTimerStations({
      Stasjoner: {
        s1: {
          Alias: "876100008000",
          Navn: "Startport",
          StasjonsOppsett: {
            o1: { Er_start: true, Er_stopp: false, Navn: "Start" },
          },
        },
        s2: {
          Alias: "876200564248",
          Navn: "Mål",
          StasjonsOppsett: {
            o2: { Er_start: false, Er_stopp: true, Navn: "Mål" },
          },
        },
      },
    });
    assert.equal(stations.find((s) => s.id === "876100008")?.role, "start");
    assert.equal(stations.find((s) => s.id === "876200564")?.role, "finish");

    // Starttid with Z converts to Europe/Oslo (+01:00 in winter -> 11:00:00, not 10:00:00 UTC)
    const starter = starterFromEqContestant(
      {
        Utover: { UID: 42, Fornavn: "Ada", Etternavn: "Lovelace" },
        Startnummer: 1,
        EtappeDeltaker: {
          e1: { Starttid: "2026-12-12T10:00:00Z" },
        },
      },
      "Europe/Oslo",
    );
    assert.equal(starter?.startplanned, "11:00:00");

    // Re-ingest preserves existing race.timing, signalChunks, dbUrl
    const storage = new InMemoryStorage();
    const existingChunks = [
      { seq: 1, name: "000001-1234567890ab.ndjson", sha256: "a".repeat(64), count: 5 },
    ];
    await storage.saveRace(
      makeRace({
        id: "eq-preserve-1",
        timing: { startGate: { enabled: true } } as Race["timing"],
        signalChunks: existingChunks,
        dbUrl: "https://custom.db.example",
      }),
    );
    const res = await ingestEqMetadata({
      eventId: 12345,
      raceId: "eq-preserve-1",
      storage,
      client: {
        getEvent: async () => ({
          UID: 12345,
          Navn: "Updated EQ Name",
          TidsSone: "Europe/Oslo",
          Dato: "2026-12-12",
        }),
        getContestants: async () => ({}),
      },
    });
    assert.equal(res.race.name, "Updated EQ Name");
    assert.deepEqual(res.race.signalChunks, existingChunks);
    assert.equal(res.race.dbUrl, "https://custom.db.example");
    assert.ok(res.race.timing);
  });

  it("pairs finish photocell (F1-1) with finish chip passes identically across server & browser, handles bounces/bunches/voids/overrides", async () => {
    const race = makeRace({ id: "photocell-race-1" });
    const mkStarter = (overrides: Partial<Starter> & { id: string }): Starter => ({
      bib: 1,
      gn: "Test",
      fn: "Skier",
      gender: "m",
      cat: "M Senior",
      group: "5 km",
      club: "Tromsø",
      tags: [],
      startplanned: "11:00:00",
      ...overrides,
    });
    const nsOf = (localIso: string): bigint =>
      zdtNs(`${localIso}+01:00[Europe/Oslo]`);
    const instantOf = (ns: bigint): Temporal.Instant =>
      Temporal.Instant.fromEpochNanoseconds(ns);

    const a1 = mkStarter({
      id: "a1",
      bib: 1,
      gn: "Håkon",
      fn: "Romsaas",
      tags: ["4233292"],
      startplanned: "11:00:00",
    });
    const a2 = mkStarter({
      id: "a2",
      bib: 2,
      gn: "Trailing",
      fn: "Ankle",
      tags: ["2002"],
      startplanned: "11:00:30",
    });
    const a3 = mkStarter({
      id: "a3",
      bib: 3,
      gn: "Bunch",
      fn: "One",
      tags: ["2003"],
      startplanned: "11:01:00",
    });
    const a4 = mkStarter({
      id: "a4",
      bib: 4,
      gn: "Bunch",
      fn: "Two",
      tags: ["2004"],
      startplanned: "11:01:00",
    });
    const a5 = mkStarter({
      id: "a5",
      bib: 5,
      gn: "Camera",
      fn: "Override",
      tags: ["2005"],
      startplanned: "11:02:00",
    });

    const start1 = nsOf("2026-12-12T11:00:00.945");
    const bm1 = nsOf("2026-12-12T11:28:22.204");
    const pc1Lead = nsOf("2026-12-12T11:28:22.570"); // +366ms (leading foot)
    const pc1Trail = nsOf("2026-12-12T11:28:22.630"); // +426ms (+60ms trailing leg bounce)

    const bm2 = nsOf("2026-12-12T11:30:00.041");
    const pc2Lead = nsOf("2026-12-12T11:30:00.030"); // -11ms (leading boot ahead of ankle chip)
    const pc2Trail = nsOf("2026-12-12T11:30:00.095"); // +54ms (trailing leg)

    // Photo-finish bunch (80ms apart on BM, 90ms apart on F1-1)
    const bm3 = nsOf("2026-12-12T11:32:00.000");
    const bm4 = nsOf("2026-12-12T11:32:00.080");
    const pc3 = nsOf("2026-12-12T11:32:00.300");
    const pc4 = nsOf("2026-12-12T11:32:00.390");

    // Operator/camera override must NOT be overwritten by an unattributed photocell
    const cam5 = nsOf("2026-12-12T11:35:00.123");
    const pc5 = nsOf("2026-12-12T11:35:00.400");

    const baseEvents: RaceSignalEvent[] = [
      // Start gate for a1
      {
        v: 0,
        op: "start",
        id: "emit:876200564:1",
        ns: start1,
        src: "gate",
        timer: "876200564",
      },
      // a1 finish BM + leading/trailing photocell (v0 src: "photocell")
      {
        v: 0,
        op: "pass",
        id: "emit:876200564:10",
        ns: bm1,
        src: "emit",
        timer: "876200564",
        tag: "4233292",
      },
      {
        v: 0,
        op: "pass",
        id: "emit:876200564:11",
        ns: pc1Lead,
        src: "photocell",
        timer: "876200564",
        station: "finish",
      },
      {
        v: 0,
        op: "pass",
        id: "emit:876200564:12",
        ns: pc1Trail,
        src: "photocell",
        timer: "876200564",
        station: "finish",
      },
      // a2 finish BM + legacy v1 op:"gate" F1-1 photocells (-11ms and +54ms)
      {
        v: 0,
        op: "pass",
        id: "emit:876200564:20",
        ns: bm2,
        src: "emit",
        timer: "876200564",
        tag: "2002",
      },
      {
        v: 1,
        op: "gate",
        id: "emit:876200564:21",
        ns: pc2Lead,
        src: "emit",
        timer: "876200564",
        port: [1, 1],
      },
      {
        v: 1,
        op: "gate",
        id: "emit:876200564:22",
        ns: pc2Trail,
        src: "emit",
        timer: "876200564",
        port: [1, 1],
      },
      // a3 & a4 photo-finish bunch
      {
        v: 0,
        op: "pass",
        id: "emit:876200564:30",
        ns: bm3,
        src: "emit",
        timer: "876200564",
        tag: "2003",
      },
      {
        v: 0,
        op: "pass",
        id: "emit:876200564:31",
        ns: bm4,
        src: "emit",
        timer: "876200564",
        tag: "2004",
      },
      {
        v: 0,
        op: "pass",
        id: "emit:876200564:32",
        ns: pc3,
        src: "photocell",
        timer: "876200564",
        station: "finish",
      },
      {
        v: 0,
        op: "pass",
        id: "emit:876200564:33",
        ns: pc4,
        src: "photocell",
        timer: "876200564",
        station: "finish",
      },
      // a5 camera finish + nearby photocell
      {
        v: 0,
        op: "pass",
        id: "cam:5",
        ns: cam5,
        src: "camera",
        by: "cam:finish",
        athleteId: "a5",
        timer: "876200564",
        station: "finish",
      },
      {
        v: 0,
        op: "pass",
        id: "emit:876200564:40",
        ns: pc5,
        src: "photocell",
        timer: "876200564",
        station: "finish",
      },
    ];

    const reduced = reduceRaceState({
      race,
      initialStarters: [a1, a2, a3, a4, a5],
      events: baseEvents,
      includeLiveEvents: true,
    });

    // a1 gets leading photocell (+366ms), exact elapsed 28:21.625
    assert.equal(reduced.resultsByAthleteId.get("a1")?.finishNs, pc1Lead);
    assert.equal(reduced.resultsByAthleteId.get("a1")?.usedDurationIso, "PT28M21.625S");
    assert.equal(reduced.matchedPhotocellByEventId.get("emit:876200564:11"), "a1");
    assert.equal(reduced.matchedPhotocellByEventId.has("emit:876200564:12"), false);
    assert.equal(
      reduced.liveEvents.find((e) => e.athlete.id === "a1")?.ns,
      pc1Lead.toString(),
    );

    // a2 gets leading boot (-11ms) via legacy v1 gate port [1, 1], not trailing leg
    assert.equal(reduced.resultsByAthleteId.get("a2")?.finishNs, pc2Lead);
    assert.equal(reduced.matchedPhotocellByEventId.get("emit:876200564:21"), "a2");

    // a3 & a4 photo-finish bunch both get their distinct photocell triggers
    assert.equal(reduced.resultsByAthleteId.get("a3")?.finishNs, pc3);
    assert.equal(reduced.resultsByAthleteId.get("a4")?.finishNs, pc4);

    // a5 camera finish is NOT overwritten by unattributed photocell
    assert.equal(reduced.resultsByAthleteId.get("a5")?.finishNs, cam5);
    assert.equal(reduced.matchedPhotocellByEventId.has("emit:876200564:40"), false);

    // Voiding a1's leading photocell advances to next unclaimed photocell; voiding both falls back to chip BM
    const afterVoidBoth = reduceRaceState({
      race,
      initialStarters: [a1],
      events: [
        ...baseEvents.slice(0, 4),
        {
          v: 0,
          op: "void",
          id: "op:void:11",
          ns: pc1Trail + 1_000_000n,
          src: "operator",
          by: "op@test",
          target: "emit:876200564:11",
        },
        {
          v: 0,
          op: "void",
          id: "op:void:12",
          ns: pc1Trail + 2_000_000n,
          src: "operator",
          by: "op@test",
          target: "emit:876200564:12",
        },
      ],
    });
    assert.equal(afterVoidBoth.resultsByAthleteId.get("a1")?.finishNs, bm1);

    // Server storage parity: recomputeRaceResults + buildRaceTimesNdjson + RaceStateMachine all match
    const storage = new InMemoryStorage();
    await storage.saveRace(race);
    await storage.saveRaceAthlete(race.id, { ...a1, start: start1 });
    await storage.saveRaceTagSignal({
      raceId: race.id,
      tag: "4233292",
      timer: "876200564",
      seq: 479n,
      ns: bm1,
      id: "emit:10",
      code: 248,
    });
    await storage.saveRaceGateSignal({
      raceId: race.id,
      timer: "876200564",
      seq: 480n,
      ns: pc1Lead,
      id: "emit:11",
      code: 248,
      prefix: [1, 1],
    });

    const [recomputed] = await recomputeRaceResults(race, storage);
    assert.equal(recomputed.finishNs, pc1Lead);
    assert.equal(recomputed.usedDurationIso, "PT28M21.625S");

    const timesNdjson = await buildRaceTimesNdjson(race, storage);
    const parsedTimes = JSON.parse(timesNdjson.trim());
    assert.equal(parsedTimes.used, "PT28M21.625S");

    const chunks = await buildRaceDualChunks(race, storage);
    const machine = new RaceStateMachine(race, [{ ...a1, start: start1 }]);
    for (const c of chunks) {
      machine.applySignalChunk(c.signalBody);
    }
    const clientRow = machine.getAthleteResult("a1");
    assert.equal(clientRow?.used, "PT28M21.625S");
  });

  it("fast_time formatters match Temporal byte-for-byte including sub-ns, negative durations, and DST transitions", () => {
    const base = zdtNs("2026-03-21T10:00:00+01:00[Europe/Oslo]");
    const diffs = [
      0n,
      1n,
      1_000_000n,
      500_000_000n,
      1_234_567_890n,
      59_000_000_000n,
      60_000_000_000n,
      3_600_000_000_000n,
      3_661_050_000_000n,
      90_061_000_000_001n,
      -1_500_000_000n,
      -3_661_250_000_000n,
    ];
    for (const d of diffs) {
      const expected = Temporal.Instant.fromEpochNanoseconds(base)
        .until(Temporal.Instant.fromEpochNanoseconds(base + d), {
          largestUnit: "hours",
        })
        .toString();
      assert.equal(formatIsoDurationNs(d), expected, `diff=${d}`);
    }

    // Standard winter, summer, spring-forward DST boundary, fall-back DST boundary, and non-Oslo tz
    const instants = [
      zdtNs("2026-02-08T13:11:07.570+01:00[Europe/Oslo]"),
      zdtNs("2026-03-21T10:00:00+01:00[Europe/Oslo]"),
      zdtNs("2026-03-29T01:59:59.999+01:00[Europe/Oslo]"), // 1ms before Europe/Oslo spring-forward
      zdtNs("2026-03-29T03:00:00.000+02:00[Europe/Oslo]"), // exact spring-forward
      zdtNs("2026-03-29T03:00:00.000000001+02:00[Europe/Oslo]"), // 1ns after spring-forward
      zdtNs("2026-10-25T02:59:59.999+02:00[Europe/Oslo]"), // 1ms before fall-back
      zdtNs("2026-10-25T02:00:00.000+01:00[Europe/Oslo]"), // exact fall-back
      zdtNs("2026-07-15T14:30:05.050+02:00[Europe/Oslo]"),
    ];
    for (const tz of ["Europe/Oslo", "UTC", "America/New_York", "Australia/Lord_Howe"]) {
      for (const ns of instants) {
        const z = new Temporal.ZonedDateTime(ns, tz);
        assert.equal(formatZdtIsoNs(ns, tz), z.toString(), `${tz} @ ${ns}`);
        const pad2 = (n: number) => String(n).padStart(2, "0");
        const pad3 = (n: number) => String(n).padStart(3, "0");
        const expectedClock =
          `${pad2(z.hour)}:${pad2(z.minute)}:${pad2(z.second)}.${pad3(z.millisecond)}`;
        assert.equal(formatClockMsNs(ns, tz), expectedClock, `clock ${tz} @ ${ns}`);
        const emitFmt = formatEmitClockAndServerTs(ns, tz);
        assert.equal(emitFmt.clock, expectedClock);
        assert.equal(
          emitFmt.serverTs,
          `${z.year}-${pad2(z.month)}-${pad2(z.day)} ${pad2(z.hour)}:${pad2(z.minute)}:${pad2(z.second)}`,
        );
      }
    }
  });

  it("extractRaceGroupsWithTimers combines multi-unit EQ station aliases into one GroupTimerSpec and handles out-of-order backup/primary arrival", () => {
    const eqRace = raceFromEqEvent(
      {
        UID: 79520,
        Navn: "Flyktningerennet Multi-Goal Test",
        TidsSone: "Europe/Oslo",
        ForsteStart: "2026-03-21T10:00:00",
        StoppTid: "2026-03-21T18:00:00",
        Puljer: {
          "1": { EtappeUID: 100, Navn: "P2: Mosjon 44 Km" },
        },
        Stasjoner: {
          "1": {
            Navn: "FV",
            Alias: "876100081079",
            StasjonsOppsett: {
              "10": { EtappeUID: 100, Navn: "FV 43,7 Km", Er_stopp: false, Sortering: 1, Km: 43.7 },
            },
          },
          "2": {
            Navn: "Mål",
            Alias: "876200569248,876100196248",
            Aliases: [{ Value: "876200569248" }, { Value: "876100196248" }],
            StasjonsOppsett: {
              "20": { EtappeUID: 100, Navn: "Mål 44 Km", Er_stopp: true, Sortering: 2, Km: 44 },
            },
          },
        },
      },
      "eq-79520-multi",
    );

    const groups = extractRaceGroupsWithTimers({
      Puljer: { "1": { EtappeUID: 100, Navn: "P2: Mosjon 44 Km" } },
      Stasjoner: {
        "2": {
          Navn: "Mål",
          Alias: "876200569248,876100196248",
          StasjonsOppsett: {
            "20": { EtappeUID: 100, Navn: "Mål 44 Km", Er_stopp: true, Sortering: 2, Km: 44 },
          },
        },
      },
    });
    assert.equal(groups.length, 1);
    assert.equal(groups[0].timers.length, 1);
    assert.deepEqual(groups[0].timers[0], {
      name: "Mål 44 Km",
      rule: "first",
      role: "finish",
      ids: ["876200569:248", "876100196:248"],
      km: 44,
    });

    const athlete: Starter = {
      id: "3749147",
      bib: 2133,
      gn: "Marcus",
      fn: "Hjortsfeldt",
      gender: "n",
      cat: "Mosjon/Trim 44 km",
      group: "P2: Mosjon 44 Km",
      club: "Östersunds SK",
      tags: ["1240"],
      startplanned: "10:00:00",
    };

    const primaryNs = zdtNs("2026-03-21T12:45:52.482+01:00[Europe/Oslo]");
    const backupNs = zdtNs("2026-03-21T12:45:52.976+01:00[Europe/Oslo]");

    const backupEv: RaceSignalEvent = {
      v: 0,
      op: "pass",
      id: "emit:876100196:28207122",
      ns: backupNs,
      src: "emit",
      timer: "876100196",
      tag: "1240",
    };
    const primaryEv: RaceSignalEvent = {
      v: 0,
      op: "pass",
      id: "emit:876200569:28207120",
      ns: primaryNs,
      src: "emit",
      timer: "876200569",
      tag: "1240",
    };

    // Case 1: Backup arrives FIRST (cellular lag on primary) -> shows backup time immediately,
    // then updates to faster primary time once primary arrives!
    const outOfOrder = new RaceStateMachine(eqRace, [athlete]);
    outOfOrder.applySignalNdjson(stringifyTimeSignal(backupEv));
    assert.equal(outOfOrder.getAthleteResult("3749147")?.used, "PT2H45M52.976S");
    assert.equal(
      outOfOrder.getAthleteResult("3749147")?.passes.filter((p) => p.role === "finish").length,
      1,
    );

    outOfOrder.applySignalNdjson(stringifyTimeSignal(primaryEv));
    assert.equal(outOfOrder.getAthleteResult("3749147")?.used, "PT2H45M52.482S");
    assert.equal(
      outOfOrder.getAthleteResult("3749147")?.passes.filter((p) => p.role === "finish").length,
      1,
    );

    // Case 2: Primary arrives first, backup arrives second -> keeps faster primary time!
    const inOrder = new RaceStateMachine(eqRace, [athlete]);
    inOrder.applySignalNdjson(stringifyTimeSignal(primaryEv));
    assert.equal(inOrder.getAthleteResult("3749147")?.used, "PT2H45M52.482S");
    inOrder.applySignalNdjson(stringifyTimeSignal(backupEv));
    assert.equal(inOrder.getAthleteResult("3749147")?.used, "PT2H45M52.482S");
  });

  it("rejects physically implausible automatic finish crossings while keeping splits, manual overrides, and multi-lap courses accurate", () => {
    const race: Race = {
      id: "trondheim-mass-sanity",
      name: "4x5km Mass Start",
      competition: "standard",
      startType: "mass",
      orgs: [],
      where: { venue: { name: "Granåsen" } },
      active: {
        from: "2026-12-20T10:00:00+01:00[Europe/Oslo]",
        until: "2026-12-20T17:00:00+01:00[Europe/Oslo]",
        timeZone: "Europe/Oslo",
      },
      timers: [
        { id: "876300010", serial: 876300010, type: "emit", name: "2.0 km", role: "pass", via: "" },
        { id: "876200541", serial: 876200541, type: "emit", name: "Mål", role: "finish", via: "" },
      ],
      groups: [
        {
          name: "4x5km",
          timers: [
            { id: "s1", name: "2.0 km", role: "pass", ids: ["876300010"], km: 2 },
            { id: "fin", name: "Mål", role: "finish", ids: ["876200541"], km: 20.5 },
          ],
        },
        {
          name: "7.5 km og 5 km",
          timers: [{ id: "fin2", name: "Mål", role: "finish", ids: ["876200541"] }],
        },
        {
          name: "15 km",
          timers: [
            { name: "Runde 1", rule: "first", role: "finish", ids: ["876200541"] },
            { name: "Runde 2", rule: "first", role: "finish", ids: ["876200541"] },
            { name: "Runde 3", rule: "first", role: "finish", ids: ["876200541"] },
            { name: "Runde 4", rule: "first", role: "finish", ids: ["876200541"] },
            { name: "Mål", rule: "first", role: "finish", ids: ["876200541"] },
          ],
        },
        {
          name: "9.8 km",
          timers: [
            { id: "s98", name: "5.0 km", role: "pass", ids: ["876300010"], km: 5 },
            { id: "fin98", name: "Mål", role: "finish", ids: ["876200541"], km: 9.8 },
          ],
        },
      ],
      categories: [{ name: "Menn junior" }],
    };

    // 1. Distance parsing & speed thresholds
    const dummyAth: Starter = {
      id: "d", gn: "A", fn: "B", gender: "m", cat: "Menn junior", group: "4x5km", tags: [], startplanned: "12:20:00",
    };
    assert.equal(resolveCourseFinishKm(race.groups[0], dummyAth), 20.5);
    assert.equal(resolveCourseFinishKm(race.groups[1], { ...dummyAth, group: "7.5 km og 5 km" }), 5);
    assert.equal(resolveCourseFinishKm(undefined, { ...dummyAth, group: "1500 m" }), 1.5);
    assert.equal(resolveCourseFinishKm(undefined, { ...dummyAth, group: "600 m" }), 0.6);
    assert.equal(minPlausibleFinishNs(race, race.groups[0], dummyAth), 2050n * 1_000_000_000n); // 34:10
    assert.equal(minPlausibleFinishNs(race, undefined, { ...dummyAth, group: "600 m" }), 0n);
    assert.equal(minPlausibleFinishNs({ ...race, competition: "ideal" }, race.groups[0], dummyAth), 0n);

    // 2. Short-lap DNFs at 20:05 (61.2 km/h) and 31:08 (39.5 km/h) stay STARTED; real 51:01 wins
    const dnf1: Starter = {
      id: "609", bib: 609, gn: "Even", fn: "Broberg", gender: "m", cat: "Menn junior", group: "4x5km",
      tags: ["4473344"], startplanned: "12:20:00",
    };
    const dnf2: Starter = {
      id: "665", bib: 665, gn: "Emil", fn: "Tenold", gender: "m", cat: "Menn junior", group: "4x5km",
      tags: ["4473355"], startplanned: "12:20:00",
    };
    const winner: Starter = {
      id: "603", bib: 603, gn: "Halvor", fn: "Sellesbakk", gender: "m", cat: "Menn junior", group: "4x5km",
      tags: ["4473366"], startplanned: "12:20:00",
    };
    const glitchAth: Starter = {
      id: "279", bib: 279, gn: "Glitch", fn: "Skier", gender: "m", cat: "Menn junior", group: "9.8 km",
      tags: ["4473377"], startplanned: "12:20:00",
    };
    const multiLapFin: Starter = {
      id: "202", bib: 202, gn: "Erik", fn: "Valnes", gender: "m", cat: "Menn junior", group: "15 km",
      tags: ["4473388"], startplanned: "12:20:00",
    };
    const multiLapDnf: Starter = {
      id: "206", bib: 206, gn: "Short", fn: "Roller", gender: "m", cat: "Menn junior", group: "15 km",
      tags: ["4473399"], startplanned: "12:20:00",
    };
    const manualAth: Starter = {
      id: "999", bib: 999, gn: "Manual", fn: "Override", gender: "m", cat: "Menn junior", group: "4x5km",
      tags: ["4473300"], startplanned: "12:20:00",
    };

    const events: RaceSignalEvent[] = [
      // Even Broberg: 2.0 km at 12:26:03, drops out across Mål at 12:40:05 (20:05)
      { v: 0, op: "pass", id: "e1", ns: zdtNs("2026-12-20T12:26:03+01:00[Europe/Oslo]"), src: "emit", timer: "876300010", tag: "4473344" },
      { v: 0, op: "pass", id: "e2", ns: zdtNs("2026-12-20T12:40:05.016+01:00[Europe/Oslo]"), src: "emit", timer: "876200541", tag: "4473344" },
      // Emil Tenold: drops out across Mål at 12:51:08 (31:08)
      { v: 0, op: "pass", id: "e3", ns: zdtNs("2026-12-20T12:51:08.100+01:00[Europe/Oslo]"), src: "emit", timer: "876200541", tag: "4473355" },
      // Halvor Sellesbakk: finishes cleanly at 13:11:01.800 (51:01.8)
      { v: 0, op: "pass", id: "e4", ns: zdtNs("2026-12-20T12:25:10+01:00[Europe/Oslo]"), src: "emit", timer: "876300010", tag: "4473366" },
      { v: 0, op: "pass", id: "e5", ns: zdtNs("2026-12-20T13:11:01.800+01:00[Europe/Oslo]"), src: "emit", timer: "876200541", tag: "4473366" },
      // Start-area glitch (+0.4s) on 9.8 km followed by real 5 km split and 28:00 finish
      { v: 0, op: "pass", id: "g1", ns: zdtNs("2026-12-20T12:20:00.400+01:00[Europe/Oslo]"), src: "emit", timer: "876200541", tag: "4473377" },
      { v: 0, op: "pass", id: "g2", ns: zdtNs("2026-12-20T12:34:00.000+01:00[Europe/Oslo]"), src: "emit", timer: "876300010", tag: "4473377" },
      { v: 0, op: "pass", id: "g3", ns: zdtNs("2026-12-20T12:48:00.000+01:00[Europe/Oslo]"), src: "emit", timer: "876200541", tag: "4473377" },
      // Multi-lap 15 km (all 5 specs role="finish"): 5 laps at 6m each -> 30:00 finish
      ...[6, 12, 18, 24, 30].map((m, idx): RaceSignalEvent => ({
        v: 0, op: "pass", id: `ml${idx}`,
        ns: zdtNs(`2026-12-20T12:${String(20 + m).padStart(2, "0")}:00+01:00[Europe/Oslo]`),
        src: "emit", timer: "876200541", tag: "4473388",
      })),
      // Multi-lap 15 km DNF after 2 laps (12m) -> stays STARTED (earlier role="finish" lap does not count as finish)
      ...[6, 12].map((m, idx): RaceSignalEvent => ({
        v: 0, op: "pass", id: `md${idx}`,
        ns: zdtNs(`2026-12-20T12:${String(20 + m).padStart(2, "0")}:00+01:00[Europe/Oslo]`),
        src: "emit", timer: "876200541", tag: "4473399",
      })),
      // Operator manual finish override (even at 20:00 on 4x5km, must NEVER be rejected)
      { v: 0, op: "pass", id: "op1", ns: zdtNs("2026-12-20T12:40:00+01:00[Europe/Oslo]"), src: "operator", station: "finish", athleteId: "999", tag: "4473300" },
    ];

    const reduced = reduceRaceState({
      race,
      initialStarters: [dnf1, dnf2, winner, glitchAth, multiLapFin, multiLapDnf, manualAth],
      events,
      includeLiveEvents: true,
    });

    const r609 = reduced.resultsByAthleteId.get("609")!;
    assert.equal(r609.status, "STARTED");
    assert.equal(r609.finishNs, null);
    assert.equal(r609.usedNs, null);
    assert.equal(r609.passes[0].elapsedIso, "PT6M3S"); // intermediate split preserved
    assert.equal(r609.passes[1].ns, undefined);
    // Raw crossing still exists in audit/Debug, excluded from Live finish events
    assert.equal(reduced.auditSignalsByAthleteId.get("609")!.length, 2);
    assert.equal(
      reduced.liveEvents.filter((e) => e.athlete.id === "609" && e.station.role === "finish").length,
      0,
    );

    const r665 = reduced.resultsByAthleteId.get("665")!;
    assert.equal(r665.status, "STARTED");
    assert.equal(r665.finishNs, null);

    const r603 = reduced.resultsByAthleteId.get("603")!;
    assert.equal(r603.status, "FIN");
    assert.equal(r603.usedDurationIso, "PT51M1.8S");

    const r279 = reduced.resultsByAthleteId.get("279")!;
    assert.equal(r279.status, "FIN");
    assert.equal(r279.passes[0].elapsedIso, "PT14M"); // 5 km split not blocked by 0.4s glitch
    assert.equal(r279.usedDurationIso, "PT28M");

    const r202 = reduced.resultsByAthleteId.get("202")!;
    assert.equal(r202.status, "FIN");
    assert.equal(r202.usedDurationIso, "PT30M");
    assert.equal(r202.passes.filter((p) => p.ns !== undefined).length, 5);

    const r206 = reduced.resultsByAthleteId.get("206")!;
    assert.equal(r206.status, "STARTED");
    assert.equal(r206.finishNs, null);

    const r999 = reduced.resultsByAthleteId.get("999")!;
    assert.equal(r999.status, "FIN");
    assert.equal(r999.usedDurationIso, "PT20M");
  });

  it("clears startNs, startSource, and passes for DNS athletes even when startplanned and stray chip reads exist", () => {
    const race = makeRace();
    const dnsAthlete: Starter = {
      id: "6478330",
      bib: 74,
      gn: "Astrid Ankjell",
      fn: "Skjønsfjell",
      gender: "f",
      cat: "J 11 år",
      group: "5 km",
      club: "Tromsø Skiklubb Langrenn - Ski",
      tags: ["4422184", "74"],
      startplanned: "11:41:00",
      status: "DNS",
    };

    const strayFinish: RaceSignalEvent = {
      v: 0,
      op: "pass",
      id: "emit:876200564:877",
      ns: zdtNs("2026-12-12T13:20:55.224+01:00[Europe/Oslo]"),
      src: "emit",
      timer: "876200564",
      tag: "74",
    };

    const reduced = reduceRaceState({
      race,
      initialStarters: [dnsAthlete],
      events: [strayFinish],
      includeLiveEvents: false,
    });

    const res = reduced.resultsByAthleteId.get("6478330")!;
    assert.equal(res.status, "DNS");
    assert.equal(res.startNs, null);
    assert.equal(res.startSource, "none");
    assert.equal(res.finishNs, null);
    assert.equal(res.usedNs, null);
    assert.equal(res.passes.length, 0);
    // Operator audit log still keeps the raw stray chip read for debugging
    assert.equal(reduced.auditSignalsByAthleteId.get("6478330")?.length, 1);
  });
});
