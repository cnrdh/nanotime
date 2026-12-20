import "../helpers/temporal_polyfill.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

const assertEquals = assert.deepStrictEqual;
function assertExists<T>(actual: T): asserts actual is NonNullable<T> {
  assert.notEqual(actual, null);
  assert.notEqual(actual, undefined);
}
import { emitBaseV1 } from "../ingest/emit/incidents_api.ts";
import { parseEmitText } from "../ingest/emit/parse.ts";
import {
  gateSignalFromEmit,
  tagSignalFromEmit,
} from "../ingest/emit/to_time_signal.ts";
import type { EmitPortMessage, EmitTagMessage } from "../ingest/emit/types.ts";
import type { GateSignal } from "../kv/time_signal.ts";
import { InMemoryStorage } from "../storage/memory.ts";
import type { EmitStation, Race, Starter } from "../types.ts";
import {
  computeAthleteResult,
  computePlannedStartNs,
  processIncidentIntoSignals,
} from "./engine.ts";
import {
  matchStartGateSignal,
  matchStartGateSignalsBatch,
} from "./start_gate.ts";

const TZ = "Europe/Oslo";
const RACE_ID = "race-start-gate-test";
const FINISH_SERIAL = 876200564;
const PASS_SERIAL = 876300012;
const START_SERIAL = 876100001;

const makeRace = (extraTimers: EmitStation[] = []): Race => ({
  id: RACE_ID,
  name: "Start Gate Test Race",
  where: { venue: { name: "Storelva" } },
  orgs: [{ name: "Kvaløysletta Skilag", country: "NO" }],
  active: {
    from: Temporal.ZonedDateTime.from(`2025-12-13T10:00:00[${TZ}]`),
    until: Temporal.ZonedDateTime.from(`2025-12-13T15:00:00[${TZ}]`),
    timeZone: TZ,
  },
  timers: [
    {
      id: String(PASS_SERIAL),
      type: "emit",
      name: "Forvarsel",
      role: "pass",
      via: emitBaseV1,
      serial: PASS_SERIAL,
      code: 70,
    } satisfies EmitStation,
    {
      id: String(FINISH_SERIAL),
      type: "emit",
      name: "Mål",
      role: "finish",
      via: emitBaseV1,
      serial: FINISH_SERIAL,
      code: 248,
    } satisfies EmitStation,
    ...extraTimers,
  ],
  groups: [
    {
      name: "10 km",
      timers: [
        {
          name: "Forvarsel",
          role: "pass",
          ids: [`${PASS_SERIAL}:70`],
        },
        {
          name: "Mål",
          role: "finish",
          ids: [`${FINISH_SERIAL}:248`],
        },
      ],
    },
  ],
  categories: [{ name: "Menn senior" }],
});

const makeStarter = (
  id: string,
  bib: number,
  startplanned: string,
  tag: string,
  start?: bigint,
): Starter => ({
  id,
  type: "athlete",
  bib,
  gn: "Test",
  fn: `Athlete ${bib}`,
  gender: "m",
  startplanned,
  cat: "Menn senior",
  group: "10 km",
  tags: [tag],
  ...(start !== undefined ? { start } : {}),
});

const makeBpSignal = ({
  id,
  serial = FINISH_SERIAL,
  prefix = "0-1",
  time,
  seq = 1,
  code = 248,
  date = "2025-12-13",
}: {
  id: number;
  serial?: number;
  prefix?: string;
  time: string;
  seq?: number;
  code?: number;
  date?: string;
}): GateSignal & { raceId: string } => {
  const msg =
    `!${id}\tY${serial}\tBP\tF${prefix} ${time}\tC${code}\tM${seq}\tz${date} ${
      time.slice(0, 8)
    }\t`;
  const emit = parseEmitText(msg) as EmitPortMessage;
  const sig = gateSignalFromEmit(emit, TZ);
  assertExists(sig);
  return { ...sig, raceId: RACE_ID };
};

const nsFromTime = (time: string, date = "2025-12-13"): bigint =>
  Temporal.PlainDate.from(date)
    .toPlainDateTime(Temporal.PlainTime.from(time))
    .toZonedDateTime(TZ).epochNanoseconds;

test("exact match (0ms deviation) updates starter.start, GateSignal, and RaceResultRecord", async () => {
  const storage = new InMemoryStorage();
  const race = makeRace();
  await storage.saveRace(race);

  const starter1 = makeStarter("ath-1", 1, "11:00:30", "2001");
  const starter2 = makeStarter("ath-2", 2, "11:01:00", "2002");
  await storage.saveRaceAthletes(race.id, [starter1, starter2]);

  const sig = makeBpSignal({ id: 1001, time: "11:00:30.000", seq: 1 });
  await storage.saveRaceGateSignal(sig);

  const outcome = await matchStartGateSignal({
    race,
    signal: sig,
    storage,
  });

  assertEquals(outcome.status, "matched");
  if (outcome.status === "matched") {
    assertEquals(outcome.athleteId, "ath-1");
    assertEquals(outcome.deviationNs, 0n);
    assertEquals(outcome.alreadyMatched, false);
    assertEquals(outcome.starter?.start, sig.ns);
    assertEquals(outcome.starter?.startplanned, "11:00:30");
    assertEquals(outcome.result?.startSource, "gate");
    assertEquals(outcome.result?.startNs, sig.ns);
    assertEquals(outcome.result?.status, "STARTED");
  }

  const savedStarter = await storage.getRaceAthlete(race.id, "ath-1");
  assertExists(savedStarter);
  assertEquals(savedStarter.start, sig.ns);
  assertEquals(savedStarter.startplanned, "11:00:30");

  const savedGates = await storage.listRaceGateSignals(race.id);
  assertEquals(savedGates.length, 1);
  assertEquals(savedGates[0].matchedAthleteId, "ath-1");
  assertEquals(savedGates[0].deviationNs, 0n);

  const results = await storage.listRaceResults(race.id);
  assertEquals(results.length, 1);
  assertEquals(results[0].athleteId, "ath-1");
  assertEquals(results[0].startSource, "gate");
  assertEquals(results[0].startNs, sig.ns);

  await storage.close();
});

test("near-boundary matches (inside & exact maxDeviationMs, early & late, plus asymmetric maxEarlyMs/maxLateMs)", async () => {
  const storage = new InMemoryStorage();
  const race = makeRace();
  await storage.saveRace(race);

  const athEarlyExact = makeStarter("ath-early-exact", 1, "11:00:00", "2001");
  const athLateExact = makeStarter("ath-late-exact", 2, "11:01:00", "2002");
  const athEarlyInside = makeStarter("ath-early-inside", 3, "11:02:00", "2003");
  const athAsymOk = makeStarter("ath-asym-ok", 4, "11:03:00", "2004");
  const athAsymTooEarly = makeStarter("ath-asym-early", 5, "11:04:00", "2005");
  const athAsymLateExact = makeStarter(
    "ath-asym-late",
    6,
    "11:05:00",
    "2006",
  );
  await storage.saveRaceAthletes(race.id, [
    athEarlyExact,
    athLateExact,
    athEarlyInside,
    athAsymOk,
    athAsymTooEarly,
    athAsymLateExact,
  ]);

  // Exactly -5000ms early (10:59:55.000 vs 11:00:00)
  const sEarlyExact = makeBpSignal({ id: 2001, time: "10:59:55.000", seq: 1 });
  await storage.saveRaceGateSignal(sEarlyExact);
  const r1 = await matchStartGateSignal({
    race,
    signal: sEarlyExact,
    storage,
    options: { maxDeviationMs: 5000 },
  });
  assertEquals(r1.status, "matched");
  if (r1.status === "matched") {
    assertEquals(r1.athleteId, "ath-early-exact");
    assertEquals(r1.deviationNs, -5_000_000_000n);
  }

  // Exactly +5000ms late (11:01:05.000 vs 11:01:00)
  const sLateExact = makeBpSignal({ id: 2002, time: "11:01:05.000", seq: 2 });
  await storage.saveRaceGateSignal(sLateExact);
  const r2 = await matchStartGateSignal({
    race,
    signal: sLateExact,
    storage,
    options: { maxDeviationMs: 5000 },
  });
  assertEquals(r2.status, "matched");
  if (r2.status === "matched") {
    assertEquals(r2.athleteId, "ath-late-exact");
    assertEquals(r2.deviationNs, 5_000_000_000n);
  }

  // Inside early boundary: -4999ms (11:01:55.001 vs 11:02:00)
  const sEarlyInside = makeBpSignal({ id: 2003, time: "11:01:55.001", seq: 3 });
  await storage.saveRaceGateSignal(sEarlyInside);
  const r3 = await matchStartGateSignal({
    race,
    signal: sEarlyInside,
    storage,
  });
  assertEquals(r3.status, "matched");
  if (r3.status === "matched") {
    assertEquals(r3.athleteId, "ath-early-inside");
    assertEquals(r3.deviationNs, -4_999_000_000n);
  }

  // Asymmetric bounds: maxEarlyMs: 2000, maxLateMs: 7000
  const sAsymEarlyOk = makeBpSignal({ id: 2004, time: "11:02:58.000", seq: 4 });
  await storage.saveRaceGateSignal(sAsymEarlyOk);
  const r4 = await matchStartGateSignal({
    race,
    signal: sAsymEarlyOk,
    storage,
    options: { maxEarlyMs: 2000, maxLateMs: 7000 },
  });
  assertEquals(r4.status, "matched");
  if (r4.status === "matched") {
    assertEquals(r4.athleteId, "ath-asym-ok");
    assertEquals(r4.deviationNs, -2_000_000_000n);
  }

  // Asymmetric early fail: -2001ms vs maxEarlyMs: 2000
  const sAsymEarlyFail = makeBpSignal({
    id: 2005,
    time: "11:03:57.999",
    seq: 5,
  });
  await storage.saveRaceGateSignal(sAsymEarlyFail);
  const r5 = await matchStartGateSignal({
    race,
    signal: sAsymEarlyFail,
    storage,
    options: { maxEarlyMs: 2000, maxLateMs: 7000 },
  });
  assertEquals(r5.status, "out_of_deviation");
  if (r5.status === "out_of_deviation") {
    assertEquals(r5.nearestAthleteId, "ath-asym-early");
    assertEquals(r5.nearestDeviationNs, -2_001_000_000n);
  }

  // Asymmetric late exact: +7000ms vs maxLateMs: 7000
  const sAsymLateOk = makeBpSignal({ id: 2006, time: "11:05:07.000", seq: 6 });
  await storage.saveRaceGateSignal(sAsymLateOk);
  const r6 = await matchStartGateSignal({
    race,
    signal: sAsymLateOk,
    storage,
    options: { maxEarlyMs: 2000, maxLateMs: 7000 },
  });
  assertEquals(r6.status, "matched");
  if (r6.status === "matched") {
    assertEquals(r6.athleteId, "ath-asym-late");
    assertEquals(r6.deviationNs, 7_000_000_000n);
  }

  await storage.close();
});

test("out-of-deviation rejection (maxDeviationMs + 1ms early and late) leaves starter and signal unmatched", async () => {
  const storage = new InMemoryStorage();
  const race = makeRace();
  await storage.saveRace(race);

  const ath = makeStarter("ath-1", 1, "11:00:30", "2001");
  await storage.saveRaceAthlete(race.id, ath);

  // +5001ms late
  const lateSig = makeBpSignal({ id: 3001, time: "11:00:35.001", seq: 1 });
  await storage.saveRaceGateSignal(lateSig);
  const lateRes = await matchStartGateSignal({
    race,
    signal: lateSig,
    storage,
    options: { maxDeviationMs: 5000 },
  });
  assertEquals(lateRes.status, "out_of_deviation");
  if (lateRes.status === "out_of_deviation") {
    assertEquals(lateRes.nearestAthleteId, "ath-1");
    assertEquals(lateRes.nearestDeviationNs, 5_001_000_000n);
  }

  // -5001ms early
  const earlySig = makeBpSignal({ id: 3002, time: "11:00:24.999", seq: 2 });
  await storage.saveRaceGateSignal(earlySig);
  const earlyRes = await matchStartGateSignal({
    race,
    signal: earlySig,
    storage,
    options: { maxDeviationMs: 5000 },
  });
  assertEquals(earlyRes.status, "out_of_deviation");
  if (earlyRes.status === "out_of_deviation") {
    assertEquals(earlyRes.nearestAthleteId, "ath-1");
    assertEquals(earlyRes.nearestDeviationNs, -5_001_000_000n);
  }

  const unchanged = await storage.getRaceAthlete(race.id, "ath-1");
  assertEquals(unchanged?.start, undefined);
  const gates = await storage.listRaceGateSignals(race.id);
  for (const g of gates) {
    assertEquals(g.matchedAthleteId, undefined);
  }

  await storage.close();
});

test("already-started rejection on second signal and batch collision with chronological (ns, seq) sorting", async () => {
  const storage = new InMemoryStorage();
  const race = makeRace();
  await storage.saveRace(race);

  // ath-1 already started, ath-2 not yet started
  const startedNs = nsFromTime("11:00:30.100");
  const ath1 = makeStarter("ath-1", 1, "11:00:30", "2001", startedNs);
  const ath2 = makeStarter("ath-2", 2, "11:01:00", "2002");
  await storage.saveRaceAthletes(race.id, [ath1, ath2]);

  // Single-signal check: second gate signal for ath-1
  const dupSig = makeBpSignal({ id: 4001, time: "11:00:30.800", seq: 10 });
  await storage.saveRaceGateSignal(dupSig);
  const dupOutcome = await matchStartGateSignal({
    race,
    signal: dupSig,
    storage,
  });
  assertEquals(dupOutcome.status, "already_started");
  if (dupOutcome.status === "already_started") {
    assertEquals(dupOutcome.nearestAthleteId, "ath-1");
    assertEquals(dupOutcome.nearestDeviationNs, 800_000_000n);
  }
  assertEquals(
    (await storage.getRaceAthlete(race.id, "ath-1"))?.start,
    startedNs,
  );

  // Batch collision check: pass signals for ath-2 OUT OF ORDER (later signal first)
  // and also two signals at identical ns with different seq
  const sLateFor2 = makeBpSignal({ id: 4003, time: "11:01:01.500", seq: 21 });
  const sEarlyFor2 = makeBpSignal({ id: 4002, time: "11:01:00.200", seq: 20 });
  await storage.saveRaceGateSignal(sLateFor2);
  await storage.saveRaceGateSignal(sEarlyFor2);

  // Pass signals out of chronological order; batch must sort by (ns, seq) ascending
  const batch = await matchStartGateSignalsBatch({
    race,
    storage,
    signals: [sLateFor2, sEarlyFor2],
  });

  assertEquals(batch.total, 2);
  assertEquals(batch.matched, 1);
  assertEquals(batch.alreadyStarted, 1);
  assertEquals(batch.results[0].signal.id, "emit:4002");
  assertEquals(batch.results[0].outcome.status, "matched");
  assertEquals(batch.results[1].signal.id, "emit:4003");
  assertEquals(batch.results[1].outcome.status, "already_started");

  const savedAth2 = await storage.getRaceAthlete(race.id, "ath-2");
  assertEquals(savedAth2?.start, sEarlyFor2.ns);

  // Tie-break by seq ascending when two signals share exact ns
  const ath3 = makeStarter("ath-3", 3, "11:02:00", "2003");
  await storage.saveRaceAthlete(race.id, ath3);
  const tieSeqHigh = makeBpSignal({ id: 4005, time: "11:02:00.000", seq: 31 });
  const tieSeqLow = makeBpSignal({ id: 4004, time: "11:02:00.000", seq: 30 });
  await storage.saveRaceGateSignal(tieSeqHigh);
  await storage.saveRaceGateSignal(tieSeqLow);

  const tieBatch = await matchStartGateSignalsBatch({
    race,
    storage,
    signals: [tieSeqHigh, tieSeqLow],
  });
  assertEquals(tieBatch.results[0].signal.id, "emit:4004");
  assertEquals(tieBatch.results[0].outcome.status, "matched");
  assertEquals(tieBatch.results[1].signal.id, "emit:4005");
  assertEquals(tieBatch.results[1].outcome.status, "already_started");

  await storage.close();
});

test("ambiguous equal-deviation tie rejection (mass start and equidistant bracketing)", async () => {
  const storage = new InMemoryStorage();
  const race = makeRace();
  await storage.saveRace(race);

  // Mass-start pair sharing identical plannedStartNs (11:01:00)
  const mass1 = makeStarter("ath-m1", 10, "11:01:00", "2010");
  const mass2 = makeStarter("ath-m2", 11, "11:01:00", "2011");
  // Equidistant pair bracketing 11:02:01.000 (-1s and +1s)
  const eq1 = makeStarter("ath-e1", 12, "11:02:00", "2012");
  const eq2 = makeStarter("ath-e2", 13, "11:02:02", "2013");
  await storage.saveRaceAthletes(race.id, [mass1, mass2, eq1, eq2]);

  const massSig = makeBpSignal({ id: 5001, time: "11:01:00.250", seq: 1 });
  await storage.saveRaceGateSignal(massSig);
  const massOutcome = await matchStartGateSignal({
    race,
    signal: massSig,
    storage,
  });
  assertEquals(massOutcome.status, "ambiguous");
  if (massOutcome.status === "ambiguous") {
    assertEquals(
      massOutcome.candidates.map((c) => c.athleteId),
      ["ath-m1", "ath-m2"],
    );
  }
  assertEquals(
    (await storage.getRaceAthlete(race.id, "ath-m1"))?.start,
    undefined,
  );
  assertEquals(
    (await storage.getRaceAthlete(race.id, "ath-m2"))?.start,
    undefined,
  );

  const eqSig = makeBpSignal({ id: 5002, time: "11:02:01.000", seq: 2 });
  await storage.saveRaceGateSignal(eqSig);
  const eqOutcome = await matchStartGateSignal({
    race,
    signal: eqSig,
    storage,
  });
  assertEquals(eqOutcome.status, "ambiguous");
  if (eqOutcome.status === "ambiguous") {
    assertEquals(
      eqOutcome.candidates.map((c) => ({
        athleteId: c.athleteId,
        deviationNs: c.deviationNs,
      })),
      [
        { athleteId: "ath-e1", deviationNs: 1_000_000_000n },
        { athleteId: "ath-e2", deviationNs: -1_000_000_000n },
      ],
    );
  }
  assertEquals(
    (await storage.getRaceAthlete(race.id, "ath-e1"))?.start,
    undefined,
  );
  assertEquals(
    (await storage.getRaceAthlete(race.id, "ath-e2"))?.start,
    undefined,
  );

  await storage.close();
});

test("idempotent re-matching when signal.matchedAthleteId is already populated", async () => {
  const storage = new InMemoryStorage();
  const race = makeRace();
  await storage.saveRace(race);

  const ath1 = makeStarter("ath-1", 1, "11:00:30", "2001");
  await storage.saveRaceAthlete(race.id, ath1);

  const sig = makeBpSignal({ id: 6001, time: "11:00:30.400", seq: 1 });
  await storage.saveRaceGateSignal(sig);

  const first = await matchStartGateSignal({ race, signal: sig, storage });
  assertEquals(first.status, "matched");
  if (first.status === "matched") {
    assertEquals(first.alreadyMatched, false);
  }

  // Reload signal from storage (now carries matchedAthleteId & deviationNs)
  const [persistedSig] = await storage.listRaceGateSignals(race.id);
  assertExists(persistedSig);
  assertEquals(persistedSig.matchedAthleteId, "ath-1");
  assertEquals(persistedSig.deviationNs, 400_000_000n);

  const second = await matchStartGateSignal({
    race,
    signal: persistedSig,
    storage,
  });
  assertEquals(second, {
    status: "matched",
    athleteId: "ath-1",
    deviationNs: 400_000_000n,
    alreadyMatched: true,
  });

  // Batch re-run reports alreadyMatched without duplicating/mutating
  const batch = await matchStartGateSignalsBatch({ race, storage });
  assertEquals(batch.total, 1);
  assertEquals(batch.matched, 0);
  assertEquals(batch.alreadyMatched, 1);

  await storage.close();
});

test("station filtering (GOAL finish + start timers vs pass timer) and configurable portStatus (0 vs 1)", async () => {
  const storage = new InMemoryStorage();
  const startStation: EmitStation = {
    id: `emit:${START_SERIAL}:10`,
    type: "emit",
    name: "Start",
    role: "start",
    via: emitBaseV1,
    serial: START_SERIAL,
    code: 10,
  };
  const race = makeRace([startStation]);
  await storage.saveRace(race);

  const ath1 = makeStarter("ath-1", 1, "11:00:30", "2001");
  const ath2 = makeStarter("ath-2", 2, "11:01:00", "2002");
  const ath3 = makeStarter("ath-3", 3, "11:02:00", "2003");
  await storage.saveRaceAthletes(race.id, [ath1, ath2, ath3]);

  // 1. Finish gate (prefix [1, 1]) must be ignored
  const finishGateSig = makeBpSignal({
    id: 7001,
    serial: FINISH_SERIAL,
    prefix: "1-1",
    time: "11:00:30.000",
    seq: 1,
  });
  assertEquals(
    await matchStartGateSignal({ race, signal: finishGateSig, storage }),
    { status: "ignored_signal", reason: "not_start_gate" },
  );

  // 2. Unconfigured pass station (Forvarsel) must return unconfigured_station by default
  const passStationSig = makeBpSignal({
    id: 7002,
    serial: PASS_SERIAL,
    prefix: "0-1",
    time: "11:00:30.000",
    seq: 2,
    code: 70,
  });
  assertEquals(
    await matchStartGateSignal({ race, signal: passStationSig, storage }),
    { status: "unconfigured_station", timer: String(PASS_SERIAL) },
  );

  // ...but matches when explicitly allowlisted via stationSerials
  const passAllowlisted = await matchStartGateSignal({
    race,
    signal: passStationSig,
    storage,
    options: { stationSerials: [String(PASS_SERIAL)], dryRun: true },
  });
  assertEquals(passAllowlisted.status, "matched");
  if (passAllowlisted.status === "matched") {
    assertEquals(passAllowlisted.athleteId, "ath-1");
  }
  // dryRun did not persist
  assertEquals(
    (await storage.getRaceAthlete(race.id, "ath-1"))?.start,
    undefined,
  );

  // 3. Dedicated start station (even with "emit:<serial>:<code>" id) matches by default
  const startStationSig = makeBpSignal({
    id: 7003,
    serial: START_SERIAL,
    prefix: "0-1",
    time: "11:00:30.000",
    seq: 3,
    code: 10,
  });
  await storage.saveRaceGateSignal(startStationSig);
  const startRes = await matchStartGateSignal({
    race,
    signal: startStationSig,
    storage,
  });
  assertEquals(startRes.status, "matched");
  if (startRes.status === "matched") {
    assertEquals(startRes.athleteId, "ath-1");
  }

  // 4. F0-0 portStatus rejected by default (portStatus=1), accepted with portStatus: 0
  const portZeroSig = makeBpSignal({
    id: 7004,
    serial: FINISH_SERIAL,
    prefix: "0-0",
    time: "11:01:00.000",
    seq: 4,
  });
  await storage.saveRaceGateSignal(portZeroSig);
  assertEquals(
    await matchStartGateSignal({ race, signal: portZeroSig, storage }),
    { status: "ignored_signal", reason: "port_status_mismatch" },
  );

  const portZeroRes = await matchStartGateSignal({
    race,
    signal: portZeroSig,
    storage,
    options: { portStatus: 0 },
  });
  assertEquals(portZeroRes.status, "matched");
  if (portZeroRes.status === "matched") {
    assertEquals(portZeroRes.athleteId, "ath-2");
  }

  // 5. GOAL finish station matches F0-1 by default
  const goalSig = makeBpSignal({
    id: 7005,
    serial: FINISH_SERIAL,
    prefix: "0-1",
    time: "11:02:00.100",
    seq: 5,
  });
  await storage.saveRaceGateSignal(goalSig);
  const goalRes = await matchStartGateSignal({
    race,
    signal: goalSig,
    storage,
  });
  assertEquals(goalRes.status, "matched");
  if (goalRes.status === "matched") {
    assertEquals(goalRes.athleteId, "ath-3");
  }

  await storage.close();
});

test("end-to-end: matched starter.start overrides startplanned in computeAthleteResult (startSource: 'gate') and RaceResultRecord in storage", async () => {
  const storage = new InMemoryStorage();
  const race = makeRace();
  await storage.saveRace(race);

  const ath = makeStarter("ath-1", 1, "11:00:30", "2001");
  await storage.saveRaceAthlete(race.id, ath);

  // 1. Finish BM tag pass arrives first -> computed using planned start (11:00:30 -> 11:25:30 = PT25M)
  const bmMsg =
    `!8001\tY${FINISH_SERIAL}\tBM\tE11:25:30.000\tT00:25:00.000\tD 02-14\tN2001\tC248\tO0\tM1\tz2025-12-13 11:25:30\t`;
  const bmOutcome = await processIncidentIntoSignals({
    race,
    incident: { OriginalMessage: bmMsg },
    storage,
  });
  assertEquals(bmOutcome.kind, "tag");

  const beforeGate = await storage.listRaceResults(race.id);
  assertEquals(beforeGate.length, 1);
  assertEquals(beforeGate[0].startSource, "planned");
  assertEquals(beforeGate[0].startNs, computePlannedStartNs(race, ath));
  assertEquals(beforeGate[0].usedDurationIso, "PT25M");

  // 2. Start-gate BP incident arrives via processIncidentIntoSignals (gate opens at 11:00:32.500, +2.5s late)
  const bpMsg =
    `!8002\tY${FINISH_SERIAL}\tBP\tF0-1 11:00:32.500\tC248\tM2\tz2025-12-13 11:00:32\t`;
  const bpOutcome = await processIncidentIntoSignals({
    race,
    incident: { OriginalMessage: bpMsg },
    storage,
  });
  assertEquals(bpOutcome.kind, "gate");

  const batch = await matchStartGateSignalsBatch({ race, storage });
  assertEquals(batch.matched, 1);

  // 3. Stored starter & RaceResultRecord now reflect gate start overriding planned start
  const updatedStarter = await storage.getRaceAthlete(race.id, "ath-1");
  assertExists(updatedStarter);
  assertEquals(updatedStarter.startplanned, "11:00:30");
  const expectedGateStartNs = nsFromTime("11:00:32.500");
  assertEquals(updatedStarter.start, expectedGateStartNs);

  const afterGate = await storage.listRaceResults(race.id);
  assertEquals(afterGate.length, 1);
  assertEquals(afterGate[0].status, "FIN");
  assertEquals(afterGate[0].startSource, "gate");
  assertEquals(afterGate[0].startNs, expectedGateStartNs);
  assertEquals(afterGate[0].finishNs, nsFromTime("11:25:30.000"));
  assertEquals(afterGate[0].usedDurationIso, "PT24M57.5S");

  // 4. Direct computeAthleteResult check confirms identical result
  const tagEmit = parseEmitText(bmMsg) as EmitTagMessage;
  const tagSig = tagSignalFromEmit(tagEmit, TZ);
  assertExists(tagSig);
  const direct = computeAthleteResult({
    race,
    athlete: updatedStarter,
    signals: [tagSig],
  });
  assertEquals(direct.startSource, "gate");
  assertEquals(direct.startNs, expectedGateStartNs);
  assertEquals(direct.usedDurationIso, "PT24M57.5S");
  assert(direct.usedNs === afterGate[0].usedNs);

  await storage.close();
});

test("regression: alreadyMatched gate signal heals missing athlete.start and recomputes result", async () => {
  const storage = new InMemoryStorage();
  const race = makeRace();
  await storage.saveRace(race);

  const starter: Starter = {
    id: "ath-209",
    bib: 209,
    gn: "William",
    fn: "Lundberg",
    gender: "m",
    cat: "M 17 år",
    group: "10 km",
    startplanned: "12:01:30",
    tags: ["6010209"],
  };
  await storage.saveRaceAthlete(race.id, starter);

  // Finish signal at 12:25:38.026
  const bmMsg =
    `!9001\tY${FINISH_SERIAL}\tBM\tC248\tN6010209\tM1\tE00:24:08.026\tz2025-12-13 12:25:38.026\t`;
  await processIncidentIntoSignals({
    race,
    incident: { OriginalMessage: bmMsg },
    storage,
  });

  // Start gate at 12:01:29.830 (-170ms early)
  const bpMsg =
    `!9002\tY${FINISH_SERIAL}\tBP\tF0-1 12:01:29.830\tC248\tM2\tz2025-12-13 12:01:29\t`;
  await processIncidentIntoSignals({
    race,
    incident: { OriginalMessage: bpMsg },
    storage,
  });

  const first = await matchStartGateSignalsBatch({ race, storage });
  assertEquals(first.matched, 1);

  // Simulate an external startlist overwrite wiping athlete.start and setting truncated planned start
  await storage.saveRaceAthlete(race.id, {
    ...starter,
    startplanned: "12:01:29",
    start: undefined,
  });

  // Re-running batch matching heals athlete.start from the already-matched gate signal
  const second = await matchStartGateSignalsBatch({ race, storage });
  assertEquals(second.alreadyMatched, 1);

  const healed = await storage.getRaceAthlete(race.id, "ath-209");
  assertExists(healed);
  assertEquals(healed.start, nsFromTime("12:01:29.830"));

  const results = await storage.listRaceResults(race.id);
  assertEquals(results.length, 1);
  assertEquals(results[0].startSource, "gate");
  assertEquals(results[0].startNs, nsFromTime("12:01:29.830"));

  await storage.close();
});
