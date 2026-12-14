import "../helpers/temporal_polyfill.ts";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { RaceStateMachine } from "../../app/timing/race_machine.ts";
import { parseEmitText } from "../ingest/emit/parse.ts";
import {
  extractPlainDateTime,
  timeSignalFromEmit,
} from "../ingest/emit/to_time_signal.ts";
import {
  ingestEqMetadata,
  starterFromEqContestant,
} from "../ingest/eq/metadata_ingest.ts";
import { extractTimerStations } from "../ingest/eq/race_from_eq.ts";
import { InMemoryStorage } from "../storage/memory.ts";
import { buildRaceTimesNdjson } from "../storage/r2_snapshots.ts";
import { buildRaceDualChunks } from "../storage/signal_chunks.ts";
import type { Race, Starter } from "../types.ts";
import {
  computeAthleteResult,
  processIncidentIntoSignals,
  recomputeRaceResults,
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
        at: inst("2026-12-12T10:00:01Z"),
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
        at: inst("2026-12-12T10:15:01Z"),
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
      at: inst("2026-12-12T10:16:00Z"),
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
      at: inst("2026-12-12T10:17:00Z"),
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
      at: inst("2026-12-12T10:18:00Z"),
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
      at: inst("2026-12-12T10:19:00Z"),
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
      at: inst("2026-12-12T10:19:31Z"),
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
    for (const c of chunks) machine.applySignalNdjson(c.signalBody);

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
      at: inst("2020-01-01T10:05:00Z"),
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
      at: inst("2020-01-01T10:15:00Z"),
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
    assert.equal(ev0.device, "876200564");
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
});
