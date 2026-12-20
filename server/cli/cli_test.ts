import { raceEmitPollScope } from "../ingest/emit/time_cursor.ts";
import "../helpers/temporal_polyfill.ts";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const assertEquals = assert.deepStrictEqual;
const assertThrows = assert.throws;
function assertExists<T>(actual: T): asserts actual is NonNullable<T> {
  assert.notEqual(actual, null);
  assert.notEqual(actual, undefined);
}
import { pollEmitIncidents, type EmitTransport } from "../ingest/emit/poller.ts";
import type { EmitIncident, EmitIncidentApiV1 } from "../ingest/emit/types.ts";
import type {
  EqContestantInput,
  EqMetadataClient,
} from "../ingest/eq/metadata_ingest.ts";
import type { EqEventInput } from "../ingest/eq/race_from_eq.ts";
import { InMemoryStorage } from "../storage/memory.ts";
import { SqliteStorage } from "../storage/sqlite.ts";
import {
  compareNanotimeVsEq,
  type EqResultsSource,
  FetchEqResultsSource,
  formatDurationMs,
  formatVerifyReport,
  parseEqElapsedMs,
  parseEqResultsPayload,
} from "../timing/eq_verify.ts";
import {
  computeAthleteResult,
  processIncidentIntoSignals,
} from "../timing/engine.ts";
import {
  guessAndApplyStationsToRace,
} from "../ingest/emit/station_guess.ts";
import { emitBaseV1 } from "../ingest/emit/incidents_api.ts";
import {
  parseOrgCliArgs,
  runOrgCli,
} from "./org.ts";
import {
  parsePollCliConfig,
  formatPollCliHelp,
  runPollCli,
} from "./poll_race.ts";

import {
  parseVerifyCliArgs,
  runVerifyCli,
} from "./verify_eq.ts";
import {
  parseEmitTimingStatusHtml,
  parseEmitTimingTagsHtml,
} from "../ingest/emit/emittiming_live.ts";
import {
  parseEmitDiscoverArgs,
  runEmitDiscover,
} from "./emit_discover.ts";
import {
  parseImportEqArgs,
  runImportEqCli,
} from "./import_eq.ts";

import {
  findLikelyDnfs,
  parseFindDnfArgs,
  runFindDnfCli,
} from "./find_dnf.ts";
import {
  formatResolutionLabel,
  parseRaceConfigArgs,
  parseResolutionValue,
  runRaceConfig,
} from "./race_config.ts";
import { parseRaceDeleteArgs } from "./race_delete.ts";
import { parseRaceListArgs } from "./race_list.ts";
import {
  LOCAL_WRANGLER_XDG_DIR,
  resolveWranglerCmd,
  wranglerEnv,
} from "./remote_cf.ts";
import { parseSeedR2Args } from "./seed_r2.ts";
import { parseFlagCliArgs, runFlagCli } from "./set_flag.ts";
import { parseEmitRelayArgs } from "./emit_relay.ts";
import {
  decimalsForResolution,
  formatDurationAtResolution,
  formatMsAtResolution,
  raceResolution,
  truncateMsToResolution,
  truncateNsToResolution,
} from "../../app/helpers/duration.ts";
import {
  athleteProfileHref,
  raceAthleteHref,
} from "../../app/helpers/links.ts";
import {
  getNdjsonStrict,
  getRaces,
  parseNdjsonStrict,
} from "../../app/helpers/t0api.ts";
import { findRoute, setRoutes } from "../../app/routing/router.ts";
import { routes } from "../../app/routing/routes.ts";

test("poll accepts a positional race ID and rejects conflicting selections", () => {
  assert.equal(parsePollCliConfig(["race-a", "--once"], {}).raceId, "race-a");
  assert.equal(parsePollCliConfig(["--help", "race-a"], {}).help, true);
  assert.equal(parsePollCliConfig(["race-a"], { T0_RACE_ID: "old" }).raceId, "race-a");
  assert.throws(() => parsePollCliConfig(["race-a", "race-b"], {}), /only one race/);
  assert.throws(() => parsePollCliConfig(["--race-id", "race-a", "race-b"], {}), /only one race/);
  assert.throws(() => parsePollCliConfig(["race-b", "--race-id", "race-a"], {}), /only one race/);
});

test("EQ import explains an unmapped finish, resumes MinDate and reports incomplete polling", async () => {
  const storage = new InMemoryStorage();
  const event: EqEventInput = {
    UID: 85521, Navn: "Unsupported finish regression", TidsSone: "Europe/Oslo",
    ForsteStart: "2026-12-19T11:00:00", StoppTid: "2026-12-19T23:59:59",
    Puljer: { "1": { EtappeUID: 1, Navn: "Course" } },
    Stasjoner: {
      "finish": { Navn: "Mål", Alias: "CDDBFE-870100048", StasjonsOppsett: {
        "1": { EtappeUID: 1, Er_stopp: true, Navn: "Mål", Sortering: 2 },
      } },
      "split": { Navn: "Split", Alias: "876100002071", StasjonsOppsett: {
        "2": { EtappeUID: 1, Er_stopp: false, Navn: "Split", Sortering: 1 },
      } },
    },
  };
  const eqClient: EqMetadataClient = { getEvent: async () => event, getContestants: async () => ({}) };
  const requests: string[] = [], logs: string[] = [];
  let fail = false;
  const transport: EmitTransport = { async fetchPage(url) {
    requests.push(url);
    if (fail) throw Error("upstream unavailable");
    return { NextRequest: url, Incidents: [makeBmIncident({ id: 1, serial: 876100002,
      incidentNumber: 1, code: 71, tag: 1, eTime: "12:00:00.000", zDateTime: "2026-12-19 12:00:00" })] };
  } };
  const deps = { storage, eqClient, transport, now: Temporal.Instant.from("2026-12-19T15:00:00Z"), log: (s: string) => logs.push(s) };
  const config = parseImportEqArgs(["85521", "--race-id", "eq-missing-finish"]);
  const first = await runImportEqCli(config, deps);
  assert.equal(first.summary?.emitComplete, true);
  assert.match(first.summary!.warnings[0], /CDDBFE-870100048/);
  assert.ok(logs.some(s => s.includes("finish readings are not imported")));
  assert.deepEqual(first.summary?.emitStations, [876100002]);
  assert.equal(new URL(requests[0]).searchParams.get("MinDate"), "20261219000000");
  await runImportEqCli(config, deps);
  assert.equal(new URL(requests[1]).searchParams.get("MinDate"), "20261219115800");
  fail = true;
  const failed = await runImportEqCli(config, deps);
  assert.equal(failed.exitCode, 1);
  assert.equal(failed.summary?.emitComplete, false);
  assert.match(failed.summary!.errors[0], /upstream unavailable/);
  // Prefix handling still accepts a real serial+code instead of inventing a code.
  event.Stasjoner!.finish.Alias = "CDDBFE-870100048248";
  const supported = await runImportEqCli({ ...config, pollEmit: false }, deps);
  assert.deepEqual(supported.summary?.warnings, []);
  assert.ok(supported.summary!.emitStations.includes(870100048));
});

const makeEqFixture = (): {
  event: EqEventInput;
  contestants: Record<string, EqContestantInput & Record<string, unknown>>;
} => ({
  event: {
    Navn: "Adventsrennet 2025 SNN-Cup klassisk",
    TidsSone: "Europe/Oslo",
    Arrangor: "Kvaløysletta Skilag",
    Sted: "Storelva Skistadion",
    Land: { ISO2: "NO" },
    ForsteStart: "2025-12-13T11:00:00",
    StoppTid: "2025-12-13T14:00:00",
    Klasser: {
      "1": { Navn: "Menn senior", AlderFom: 21, AlderTom: 99, Kjonn: "m" },
    },
    Puljer: {
      "10": { EtappeUID: 33039, Navn: "10 km" },
    },
    Stasjoner: {
      "1": {
        Navn: "Forvarsel",
        Alias: "",
        Aliases: [{ Value: "C71DCC-876300012070" }],
        StasjonsOppsett: {
          "100": {
            EtappeUID: 33039,
            Navn: "Forvarsel",
            Er_stopp: false,
            Sortering: 1,
          },
        },
      },
      "2": {
        Navn: "Mål",
        Alias: "876200564248",
        Aliases: [],
        StasjonsOppsett: {
          "200": {
            EtappeUID: 33039,
            Navn: "Mål",
            Er_stopp: true,
            Sortering: 2,
          },
        },
      },
    },
  },
  contestants: {
    "501": {
      Startnummer: 1,
      Utover: {
        UID: 501,
        Fornavn: "Ola",
        Etternavn: "Nordmann",
        Land: { ISO2: "NO" },
      },
      Pulje: { Navn: "10 km" },
      Klasse: { Navn: "Menn senior", Kjonn: "m" },
      Chips: "2001",
      Status: { Navn: "Påmeldt", Visible: true },
      // Synthetic EQ result fields that must NEVER be used as Nanotime input
      BekreftetTid: "00:99:99.0",
      Fullfort: true,
      Tid: 5999000,
      EtappeDeltaker: {
        "33039": {
          Starttid: "2025-12-13T11:00:30",
          Fullfort: true,
          BekreftetTid: "00:99:99.0",
        } as unknown as { Starttid: string },
      },
    },
    "502": {
      Startnummer: 2,
      Utover: {
        UID: 502,
        Fornavn: "Kari",
        Etternavn: "Hansen",
        Land: { ISO2: "NO" },
      },
      Pulje: { Navn: "10 km" },
      Klasse: { Navn: "Menn senior", Kjonn: "f" },
      Chips: "2002",
      Status: { Navn: "Påmeldt", Visible: true },
      EtappeDeltaker: {
        "33039": {
          Starttid: "2025-12-13T11:01:00",
        },
      },
    },
  },
});

const makeBmIncident = ({
  id,
  serial,
  incidentNumber,
  tag,
  code,
  eTime,
  zDateTime,
}: {
  id: number;
  serial: number;
  incidentNumber: number;
  tag: number;
  code: number;
  eTime: string;
  zDateTime: string;
}): EmitIncident => ({
  MessageType: "TagPassMessage",
  OriginalMessage:
    `!${id}\tY${serial}\tBM\tE${eTime}\tT00:10:00.000\tD 02-14\tN${tag}\tC${code}\tO0\tM${incidentNumber}\tz${zDateTime}\t`,
  Id: id,
  UnitId: serial,
  IncidentTimeStamp: eTime,
  TransponderNumber: tag,
  PostCode: code,
  IncidentNumber: incidentNumber,
  ServerTimeStamp: zDateTime.replace(" ", "T"),
});

const makeBpIncident = ({
  id,
  serial,
  incidentNumber,
  code,
  fField,
  zDateTime,
}: {
  id: number;
  serial: number;
  incidentNumber: number;
  code: number;
  fField: string;
  zDateTime: string;
}): EmitIncident => ({
  MessageType: "PortMessage",
  OriginalMessage:
    `!${id}\tY${serial}\tBP\tF${fField}\tC${code}\tM${incidentNumber}\tz${zDateTime}\t`,
  Id: id,
  UnitId: serial,
  IncidentTimeStamp: fField.split(" ")[1] ?? null,
  PostCode: code,
  IncidentNumber: incidentNumber,
  ServerTimeStamp: zDateTime.replace(" ", "T"),
});

test("parsePollCliConfig: parses defaults, env vars, and CLI flag overrides", () => {
  const defaults = parsePollCliConfig([], {});
  assertEquals(defaults.timeZone, "Europe/Oslo");
  assertEquals(defaults.storage, "sqlite");
  assertEquals(defaults.emitSerials, []);
  assertEquals(defaults.matchStartGate, false);
  assertEquals(defaults.once, false);
  assertEquals(defaults.help, false);

  const envConfig = parsePollCliConfig([], {
    T0_RACE_ID: "race-env",
    T0_EQ_EVENT_ID: "85443",
    T0_EMIT_SERIAL: "876200564, 876300012",
    T0_EMIT_FROM: "2025-12-13",
    T0_TIMEZONE: "UTC",
    T0_STORAGE: "sqlite",
    T0_SQLITE_PATH: "/tmp/env.sqlite",
    T0_KV_PATH: "/tmp/env.kv",
    POLL_INTERVAL_MS: "2500",
    T0_POLL_MAX_DURATION_MS: "60000",
    T0_MATCH_START_GATE: "true",
    T0_MAX_GATE_DEVIATION_MS: "3500",
    T0_ONCE: "1",
  });

  assertEquals(envConfig.raceId, "race-env");
  assertEquals(envConfig.eqEventId, 85443);
  assertEquals(envConfig.emitSerials, [876200564, 876300012]);
  assertEquals(envConfig.from, "2025-12-13");
  assertEquals(envConfig.timeZone, "UTC");
  assertEquals(envConfig.storage, "sqlite");
  assertEquals(envConfig.sqlitePath, "/tmp/env.sqlite");
  assertEquals(envConfig.kvPath, "/tmp/env.kv");
  assertEquals(envConfig.intervalMs, 2500);
  assertEquals(envConfig.maxDurationMs, 60000);
  assertEquals(envConfig.matchStartGate, true);
  assertEquals(envConfig.maxGateDeviationMs, 3500);
  assertEquals(envConfig.once, true);

  // CLI flags override env vars
  const overridden = parsePollCliConfig(
    [
      "--race-id",
      "race-cli",
      "--eq-event=79991",
      "--emit-serial",
      "111111111",
      "--emit-serial=222222222,111111111",
      "--storage",
      "memory",
      "--timezone",
      "Europe/Stockholm",
      "--interval-ms",
      "1500",
      "--max-duration-ms",
      "2000",
      "--no-match-start-gate",
      "--max-gate-deviation-ms",
      "1500",
      "--no-once",
      "-h",
    ],
    {
      T0_RACE_ID: "race-env",
      T0_EQ_EVENT_ID: "85443",
      T0_EMIT_SERIAL: "999999999",
      T0_STORAGE: "sqlite",
      T0_MATCH_START_GATE: "true",
      T0_ONCE: "true",
    },
  );

  assertEquals(overridden.raceId, "race-cli");
  assertEquals(overridden.eqEventId, 79991);
  assertEquals(overridden.emitSerials, [111111111, 222222222]);
  assertEquals(overridden.storage, "memory");
  assertEquals(overridden.timeZone, "Europe/Stockholm");
  assertEquals(overridden.intervalMs, 1500);
  assertEquals(overridden.maxDurationMs, 2000);
  assertEquals(overridden.matchStartGate, false);
  assertEquals(overridden.maxGateDeviationMs, 1500);
  assertEquals(overridden.once, false);
  assertEquals(overridden.help, true);

  assertThrows(() => parsePollCliConfig(["--storage", "postgres"], {}));
  assertThrows(() => parsePollCliConfig(["--unknown"], {}));
});

test("polling interval: the same single setting for local and production", () => {
  assert.equal(parsePollCliConfig([], {}).intervalMs, 3000);
  assert.equal(parseEmitRelayArgs([], {}).intervalMs, 3000);
  assert.match(formatPollCliHelp(), /--interval-ms/);
  assert.doesNotMatch(formatPollCliHelp(), /--initial-wait-ms|--max-wait-ms|--backoff-factor/);
  for (const args of [["--interval-ms", "1500"], ["--interval-ms=1500"]]) {
    const env = { POLL_INTERVAL_MS: "5000" };
    assert.equal(parsePollCliConfig(args, env).intervalMs, 1500);
    assert.equal(parseEmitRelayArgs(args, env).intervalMs, 1500);
  }
  const env = { POLL_INTERVAL_MS: "2000" };
  assert.equal(parsePollCliConfig([], env).intervalMs, 2000);
  assert.equal(parseEmitRelayArgs([], env).intervalMs, 2000);
  for (const value of ["", "0", "-1", "499", "2.5", "abc", "2147483648"]) {
    assert.throws(() => parsePollCliConfig(["--interval-ms=" + value], {}), /--interval-ms/);
    assert.throws(() => parseEmitRelayArgs(["--interval-ms=" + value], {}), /--interval-ms/);
  }
  for (const flag of ["--initial-wait-ms", "--max-wait-ms", "--backoff-factor"]) {
    assert.throws(() => parsePollCliConfig([flag, "3000"], {}), /Unknown CLI argument/);
  }
});

test("polling interval: idle requests keep the chosen wait and reuse the continuation", async () => {
  const config = parsePollCliConfig(["--interval-ms", "1500"], {});
  const waits: number[] = [];
  const urls: string[] = [];
  const start = `${emitBaseV1}/incidents/876200541?MinDate=20261220000000`;
  const stats = await pollEmitIncidents({
    serial: 876200541, storage: new InMemoryStorage(), initialUrl: start,
    continuationOnly: true, maxPages: 4,
    initialWaitMs: config.intervalMs, maxWaitMs: config.intervalMs,
    transport: { fetchPage: async url => {
      urls.push(url);
      return { Incidents: [], NextRequest: url } as EmitIncidentApiV1;
    } },
    sleepFn: async ms => { waits.push(ms); },
  });
  assert.equal(stats.polls, 4);
  assert.deepEqual(waits, [1500, 1500, 1500]);
  assert.deepEqual(urls, [start, start, start, start]);
});

test("local poll output uses joined dots for empty pages and reports received duplicates", async () => {
  const chunks: string[] = [];
  const storage = new InMemoryStorage();
  const incident = makeBmIncident({
    id: 1, serial: 876200541, incidentNumber: 1, tag: 1234, code: 248,
    eTime: "11:12:32.000", zDateTime: "2025-12-13 11:12:32",
  });
  let page = 0;
  try {
    await runPollCli(parsePollCliConfig([
      "dot-test", "--emit-serial", "876200541", "--from", "20251213000000", "--once",
    ], {}), {
      storage,
      transport: { fetchPage: async url => {
        page++;
        const next = new URL(url);
        next.searchParams.set("page", String(page));
        return { Incidents: page === 3 || page === 4 ? [incident] : [],
          NextRequest: page < 5 ? next.href : url } as EmitIncidentApiV1;
      } },
      log: line => { chunks.push(line + "\n"); },
      write: text => { chunks.push(text); },
    });
    const text = chunks.join("");
    assert.match(text, /^\.\.\n\{/);
    const records = text.split("\n").filter(line => line.startsWith("{")).map(line => JSON.parse(line));
    assert.deepEqual(records.filter(r => r.event === "poll_page").map(r => [r.received, r.inserted]), [[1, 1], [1, 0]]);
    assert.match(text, /\n\.\n\{"event":"poll_complete"/);
  } finally { await storage.close(); }
});

test("parseVerifyCliArgs: parses defaults, env vars, and CLI overrides", () => {
  const defaults = parseVerifyCliArgs([], {});
  assertEquals(defaults.storage, "sqlite");
  assertEquals(defaults.toleranceMs, 0);
  assertEquals(defaults.json, false);
  assertEquals(defaults.strict, false);
  assertEquals(defaults.help, false);

  const overridden = parseVerifyCliArgs(
    [
      "--race-id",
      "race-cli",
      "--eq-event",
      "79991",
      "--eq-fixture",
      "fixture.json",
      "--storage=sqlite",
      "--sqlite-path",
      "/tmp/v.sqlite",
      "--tolerance-ms",
      "250",
      "--json",
      "--strict",
    ],
    {
      T0_RACE_ID: "race-env",
      T0_EQ_EVENT_ID: "85443",
      T0_STORAGE: "deno-kv",
      T0_VERIFY_TOLERANCE_MS: "5000",
    },
  );

  assertEquals(overridden.raceId, "race-cli");
  assertEquals(overridden.eqEventId, 79991);
  assertEquals(overridden.eqFixture, "fixture.json");
  assertEquals(overridden.storage, "sqlite");
  assertEquals(overridden.sqlitePath, "/tmp/v.sqlite");
  assertEquals(overridden.toleranceMs, 250);
  assertEquals(overridden.json, true);
  assertEquals(overridden.strict, true);

  assertThrows(() => parseVerifyCliArgs(["--tolerance-ms", "-1"], {}));
});

test("runPollCli end-to-end with SqliteStorage temp file: EQ ingest, multi-station Emit polling, fixed start + gate match, checkpoint", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "t0_poll_cli_"));
  const dbPath = `${tempDir}/poll_cli_e2e.sqlite`;
  const logs: string[] = [];

  try {
    const fixture = makeEqFixture();
    const eqClient: EqMetadataClient = {
      getEvent: () => Promise.resolve(fixture.event),
      getContestants: () => Promise.resolve(fixture.contestants),
    };

    const pagesBySerial: Record<string, EmitIncident[][]> = {
      "876300012": [
        [
          makeBmIncident({
            id: 1001,
            serial: 876300012,
            incidentNumber: 1,
            tag: 2001,
            code: 70,
            eTime: "11:05:30.000",
            zDateTime: "2025-12-13 11:05:30",
          }),
        ],
      ],
      "876200564": [
        [
          // Start gate BP for athlete 501 (planned 11:00:30, gate 11:00:32.000 -> +2s)
          makeBpIncident({
            id: 2001,
            serial: 876200564,
            incidentNumber: 1,
            code: 248,
            fField: "0-1 11:00:32.000",
            zDateTime: "2025-12-13 11:00:32",
          }),
        ],
        [
          // Athlete 501 finish: 11:12:32.000 -> 12m00s from gate start (12m02s from planned)
          makeBmIncident({
            id: 2002,
            serial: 876200564,
            incidentNumber: 2,
            tag: 2001,
            code: 248,
            eTime: "11:12:32.000",
            zDateTime: "2025-12-13 11:12:32",
          }),
          // Athlete 502 finish (planned start 11:01:00 -> 11:11:15.500 = PT10M15.5S)
          makeBmIncident({
            id: 2003,
            serial: 876200564,
            incidentNumber: 3,
            tag: 2002,
            code: 248,
            eTime: "11:11:15.500",
            zDateTime: "2025-12-13 11:11:15",
          }),
        ],
      ],
    };

    const pageIndexBySerial = new Map<string, number>();
    const transport: EmitTransport = {
      fetchPage: (url) => {
        const serialMatch = url.match(/\/incidents\/(\d+)/);
        const serial = serialMatch?.[1] ?? "";
        const pages = pagesBySerial[serial] ?? [];
        const idx = pageIndexBySerial.get(serial) ?? 0;
        const list = pages[idx] ?? [];
        const hasNext = idx + 1 < pages.length;
        pageIndexBySerial.set(serial, idx + 1);
        return Promise.resolve({
          Incidents: list,
          NextRequest: hasNext ? `${url}&cursor=${idx + 1}` : url,
          NextSet: `set-${idx + 1}`,
        } as unknown as EmitIncidentApiV1);
      },
    };

    const config = parsePollCliConfig([
      "--race-id",
      "race-cli-e2e",
      "--eq-event",
      "85443",
      "--storage",
      "sqlite",
      "--sqlite-path",
      dbPath,
      "--interval-ms",
      "500",
      "--match-start-gate",
      "--max-gate-deviation-ms",
      "5000",
      "--once",
    ], {});

    const res = await runPollCli(config, {
      eqClient,
      transport,
      log: (line) => logs.push(line),
    });

    assertEquals(res.exitCode, 0);
    assertEquals(res.raceId, "race-cli-e2e");
    assertEquals([...res.serials].sort(), [876200564, 876300012]);
    assert(logs.length >= 2);

    // Reopen SQLite database to confirm full durability
    const verifyStorage = new SqliteStorage(dbPath);
    try {
      const race = await verifyStorage.getRace("race-cli-e2e");
      assertExists(race);

      const cpFinish = await verifyStorage.getPollCheckpoint(876200564, raceEmitPollScope(race.id, "2025-12-13", "2025-12-13"));
      assertExists(cpFinish);
      assert(cpFinish.nextRequest.includes("cursor=1"));
      assertEquals(cpFinish.lastIncidentId, 2003);
      assertEquals(cpFinish.nextSet, "set-2");
      assert.match(new URL(cpFinish.nextRequest).searchParams.get("MinDate")!, /^\d{14}$/);
      assertEquals(
        await verifyStorage.hasIncident(876200564, "2025-12-13T11:12:32", 2002),
        true,
      );
      assertEquals(
        await verifyStorage.hasIncident(876200564, "2025-12-13T11:11:15", 2003),
        true,
      );

      const ath1 = await verifyStorage.getRaceAthlete("race-cli-e2e", "501");
      assertExists(ath1);
      assertExists(ath1.start); // gate matched

      const results = await verifyStorage.listRaceResults("race-cli-e2e");
      const r501 = results.find((r) => r.athleteId === "501");
      assertExists(r501);
      assertEquals(r501.startSource, "gate");
      assertEquals(r501.usedDurationIso, "PT12M");

      const r502 = results.find((r) => r.athleteId === "502");
      assertExists(r502);
      assertEquals(r502.startSource, "planned");
      assertEquals(r502.usedDurationIso, "PT10M15.5S");
    } finally {
      await verifyStorage.close();
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("runPollCli supports --race-id + --emit-serial directly without --eq-event and graceful AbortSignal", async () => {
  const storage = new InMemoryStorage();
  const controller = new AbortController();
  const transport: EmitTransport = {
    fetchPage: (url) => {
      controller.abort();
      return Promise.resolve({
        Incidents: [],
        NextRequest: url,
        NextSet: "",
      } as unknown as EmitIncidentApiV1);
    },
  };

  const cfg = parsePollCliConfig([
    "--race-id",
    "minimal-race",
    "--emit-serial",
    "876200564",
    "--storage",
    "memory",
    "--interval-ms",
    "500",
  ], {});

  const res = await runPollCli(cfg, {
    storage,
    transport,
    signal: controller.signal,
    log: () => {},
  });

  assertEquals(res.exitCode, 0);
  assertEquals(res.serials, [876200564]);
  assertEquals(res.stats[0].stoppedReason, "aborted");
  const savedRace = await storage.getRace("minimal-race");
  assertExists(savedRace);
  await storage.close();
});

test("parseEqResultsPayload parses both EQ Contestants map and normalized array fixtures", () => {
  assertEquals(parseEqElapsedMs("00:12:34.5"), 754_500);
  assertEquals(parseEqElapsedMs("12:34,5"), 754_500);
  assertEquals(parseEqElapsedMs("PT12M34.5S"), 754_500);
  assertEquals(parseEqElapsedMs(754500), 754_500);

  const contestantsMapPayload = {
    "501": {
      Startnummer: 1,
      Utover: { UID: 501, Fornavn: "Ola", Etternavn: "Nordmann" },
      Status: { Navn: "Påmeldt", Visible: true },
      EtappeDeltaker: {
        "33039": {
          Fullfort: true,
          BekreftetTid: "00:12:34.5",
          Tid: 754500,
          TidFormatert: "12:34,5",
        },
      },
    },
    "502": {
      Startnummer: 2,
      Utover: { UID: 502, Fornavn: "Kari", Etternavn: "Hansen" },
      Status: { Navn: "Påmeldt", Visible: true },
      EtappeDeltaker: {
        "33039": {
          DNS: true,
          Fullfort: false,
        },
      },
    },
    "503": {
      Startnummer: 3,
      Utover: { UID: 503, Fornavn: "Per", Etternavn: "Brutt" },
      Status: { Navn: "Påmeldt", Visible: true },
      EtappeDeltaker: {
        "33039": {
          DNF: true,
          Starttid: "2025-12-13T11:01:30",
        },
      },
    },
    "504": {
      Startnummer: 4,
      Utover: { UID: 504, Fornavn: "Skjult", Etternavn: "Deltaker" },
      Status: { Navn: "Slettet", Visible: false },
    },
  };

  const fromMap = parseEqResultsPayload(contestantsMapPayload);
  assertEquals(fromMap.length, 3);
  assertEquals(fromMap[0], {
    bib: 1,
    athleteId: "501",
    name: "Ola Nordmann",
    status: "FIN",
    elapsedMs: 754_500,
    elapsedFormatted: "12:34,5",
  });
  assertEquals(fromMap[1].status, "DNS");
  assertEquals(fromMap[1].elapsedMs, null);
  assertEquals(fromMap[2].status, "DNF");

  const normalizedArray = [
    {
      bib: 1,
      athleteId: "501",
      name: "Ola Nordmann",
      status: "FIN",
      elapsedMs: 754_500,
    },
    {
      bib: 2,
      athleteId: "502",
      status: "STARTED",
      elapsedMs: null,
    },
  ];
  const fromArr = parseEqResultsPayload(normalizedArray);
  assertEquals(fromArr.length, 2);
  assertEquals(fromArr[0].elapsedMs, 754_500);
  assertEquals(fromArr[1].status, "STARTED");
});

test("FetchEqResultsSource parses mocked EQ API response without writing to storage", async () => {
  const source = new FetchEqResultsSource(
    (() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            "501": {
              Startnummer: 1,
              Utover: { UID: 501, Fornavn: "Ola", Etternavn: "Nordmann" },
              Status: { Visible: true },
              EtappeDeltaker: {
                "33039": {
                  Fullfort: true,
                  Tid: 600_000,
                  TidFormatert: "10:00,0",
                },
              },
            },
          }),
          { status: 200 },
        ),
      )) as typeof fetch,
  );

  const rows = await source.fetchEqResults(79991);
  assertEquals(rows.length, 1);
  assertEquals(rows[0].bib, 1);
  assertEquals(rows[0].elapsedMs, 600_000);
});

test("compareNanotimeVsEq + runVerifyCli: recomputes race 79991-style results, detects exact/tolerance/mismatch/missing, and honors --strict", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "t0_poll_cli_"));
  const dbPath = `${tempDir}/verify_cli.sqlite`;
  const fixturePath = `${tempDir}/eq_results.json`;

  try {
    // Set up race 79991-style data in SQLite WITHOUT pre-saved RaceResultRecords
    // (verifying runVerifyCli falls back to recomputeRaceResults)
    const storage = new SqliteStorage(dbPath);
    const race = {
      id: "01m9k487sr3tr2vw2cdp57j233",
      name: "Adventsrennet 2025 SNN-Cup klassisk",
      where: { venue: { name: "Storelva" } },
      orgs: [{ name: "Kvaløysletta Skilag", country: "NO" }],
      active: {
        from: Temporal.ZonedDateTime.from("2025-12-13T11:00:00[Europe/Oslo]"),
        until: Temporal.ZonedDateTime.from("2025-12-13T14:00:00[Europe/Oslo]"),
        timeZone: "Europe/Oslo",
      },
      timers: [
        {
          id: "876200564",
          type: "emit",
          name: "Mål",
          role: "finish" as const,
          via: "https://api.emit.se/v1",
          serial: 876200564,
          code: 248,
        },
      ],
      groups: [],
      categories: [],
    };
    await storage.saveRace(race);
    await storage.saveRaceAthletes(race.id, [
      {
        id: "501",
        type: "athlete",
        bib: 1,
        gn: "Ola",
        fn: "Nordmann",
        gender: "m",
        cat: "Menn",
        startplanned: "11:00:30",
        tags: ["2001"],
      },
      {
        id: "502",
        type: "athlete",
        bib: 2,
        gn: "Kari",
        fn: "Hansen",
        gender: "f",
        cat: "Kvinner",
        startplanned: "11:01:00",
        tags: ["2002"],
      },
      {
        id: "503",
        type: "athlete",
        bib: 3,
        gn: "Per",
        fn: "Avvik",
        gender: "m",
        cat: "Menn",
        startplanned: "11:01:30",
        tags: ["2003"],
      },
      {
        id: "504",
        type: "athlete",
        bib: 4,
        gn: "Lise",
        fn: "BareNanotime",
        gender: "f",
        cat: "Kvinner",
        startplanned: "11:02:00",
        tags: ["2004"],
      },
    ]);

    // Save BM tag signals directly (simulating pre-existing KV race 79991 signals without saved RaceResultRecords)
    const bmEvents = [
      // Bib 1: 11:10:30.000 - 11:00:30 = 600,000 ms (exact match)
      makeBmIncident({
        id: 1,
        serial: 876200564,
        incidentNumber: 1,
        tag: 2001,
        code: 248,
        eTime: "11:10:30.000",
        zDateTime: "2025-12-13 11:10:30",
      }),
      // Bib 2: 11:11:00.400 - 11:01:00 = 600,400 ms (within 1000ms tolerance of 600,000 ms)
      makeBmIncident({
        id: 2,
        serial: 876200564,
        incidentNumber: 2,
        tag: 2002,
        code: 248,
        eTime: "11:11:00.400",
        zDateTime: "2025-12-13 11:11:00",
      }),
      // Bib 3: 11:11:35.000 - 11:01:30 = 605,000 ms (5000ms diff vs EQ 600,000 ms -> mismatch!)
      makeBmIncident({
        id: 3,
        serial: 876200564,
        incidentNumber: 3,
        tag: 2003,
        code: 248,
        eTime: "11:11:35.000",
        zDateTime: "2025-12-13 11:11:35",
      }),
      // Bib 4: finished in Nanotime, missing in EQ
      makeBmIncident({
        id: 4,
        serial: 876200564,
        incidentNumber: 4,
        tag: 2004,
        code: 248,
        eTime: "11:12:00.000",
        zDateTime: "2025-12-13 11:12:00",
      }),
    ];
    for (const inc of bmEvents) {
      await storage.saveIncident(inc);
      await processIncidentIntoSignals({ race, incident: inc, storage });
    }
    // Clear pre-saved results via fresh Memory/SQLite? Actually processIncidentIntoSignals saves results;
    // let's also verify direct recomputeRaceResults path on a fresh storage below!
    await storage.close();

    // Write Contestants-map EQ fixture including Bib 5 (missing in Nanotime)
    await writeFile(
      fixturePath,
      JSON.stringify({
        "501": {
          Startnummer: 1,
          Utover: { UID: 501, Fornavn: "Ola", Etternavn: "Nordmann" },
          Status: { Visible: true },
          EtappeDeltaker: {
            "33039": { Fullfort: true, BekreftetTid: "00:10:00.000" },
          },
        },
        "502": {
          Startnummer: 2,
          Utover: { UID: 502, Fornavn: "Kari", Etternavn: "Hansen" },
          Status: { Visible: true },
          EtappeDeltaker: {
            "33039": { Fullfort: true, Tid: 600000 },
          },
        },
        "503": {
          Startnummer: 3,
          Utover: { UID: 503, Fornavn: "Per", Etternavn: "Avvik" },
          Status: { Visible: true },
          EtappeDeltaker: {
            "33039": { Fullfort: true, TidFormatert: "10:00,0" },
          },
        },
        "505": {
          Startnummer: 5,
          Utover: { UID: 505, Fornavn: "Erik", Etternavn: "BareEq" },
          Status: { Visible: true },
          EtappeDeltaker: {
            "33039": { Fullfort: true, Tid: 610000 },
          },
        },
      }),
    );

    // 1. Non-strict JSON run against fixture
    const jsonLines: string[] = [];
    const cfgJson = parseVerifyCliArgs([
      "--race-id",
      race.id,
      "--eq-fixture",
      fixturePath,
      "--storage",
      "sqlite",
      "--sqlite-path",
      dbPath,
      "--tolerance-ms",
      "1000",
      "--json",
    ], {});

    const resNonStrict = await runVerifyCli(cfgJson, {
      log: (line) => jsonLines.push(line),
    });
    assertEquals(resNonStrict.exitCode, 0);
    assertExists(resNonStrict.report);
    const parsedRows = jsonLines.map((l) => JSON.parse(l));
    assertEquals(parsedRows.length, 3);
    assertEquals(resNonStrict.report.summary.total, 5);
    assertEquals(resNonStrict.report.summary.matched, 3);
    assertEquals(resNonStrict.report.summary.withinTolerance, 2);
    assertEquals(resNonStrict.report.summary.mismatched, 1);
    assertEquals(resNonStrict.report.summary.missingInEq, 1);
    assertEquals(resNonStrict.report.summary.missingInNanotime, 1);
    assertEquals(resNonStrict.report.summary.maxAbsDiffMs, 5000);

    // 2. Strict run returns exitCode 1 when mismatches/missing exist
    const textLines: string[] = [];
    const cfgStrict = parseVerifyCliArgs([
      "--race-id",
      race.id,
      "--eq-fixture",
      fixturePath,
      "--storage",
      "sqlite",
      "--sqlite-path",
      dbPath,
      "--tolerance-ms",
      "1000",
      "--strict",
    ], {});
    const resStrictFail = await runVerifyCli(cfgStrict, {
      log: (line) => textLines.push(line),
    });
    assertEquals(resStrictFail.exitCode, 1);
    assert(textLines[0].includes("EQ Verification Report"));
    assert(textLines[0].includes("mismatched"));

    // 3. Recompute fallback test (storage has tag signals + athletes, zero pre-saved RaceResultRecords)
    // AND strict mode returns 0 when all rows match within tolerance
    const memStorage = new InMemoryStorage();
    await memStorage.saveRace(race);
    await memStorage.saveRaceAthlete(race.id, {
      id: "501",
      type: "athlete",
      bib: 1,
      gn: "Ola",
      fn: "Nordmann",
      gender: "m",
      cat: "Menn",
      startplanned: "11:00:30",
      tags: ["2001"],
    });
    await memStorage.saveRaceTagSignal({
      raceId: race.id,
      id: "emit:1",
      timer: "876200564",
      tag: "2001",
      ns: Temporal.ZonedDateTime.from("2025-12-13T11:10:30.250[Europe/Oslo]")
        .epochNanoseconds,
      seq: 1n,
      code: 248,
    });
    assertEquals((await memStorage.listRaceResults(race.id)).length, 0);

    const eqSource: EqResultsSource = {
      fetchEqResults: () =>
        Promise.resolve([
          {
            bib: 1,
            athleteId: "501",
            name: "Ola Nordmann",
            status: "FIN",
            elapsedMs: 600_000,
          },
        ]),
    };

    const resCleanStrict = await runVerifyCli(
      parseVerifyCliArgs([
        "--race-id",
        race.id,
        "--eq-event",
        "79991",
        "--tolerance-ms",
        "500",
        "--strict",
      ], {}),
      {
        storage: memStorage,
        eqResultsSource: eqSource,
        log: () => {},
      },
    );
    assertEquals(resCleanStrict.exitCode, 0);
    assertEquals(resCleanStrict.report?.summary.withinTolerance, 1);
    assertEquals(resCleanStrict.report?.summary.mismatched, 0);
    // runVerifyCli must remain strictly read-only
    assertEquals((await memStorage.listRaceResults(race.id)).length, 0);

    // Partial stored race_results: A1 stored, A2 only has raw tag signal -> both evaluated read-only
    const ath1 = (await memStorage.getRaceAthlete(race.id, "501"))!;
    const sigs1 = await memStorage.listRaceTagSignals(race.id, "2001");
    const ath1Result = computeAthleteResult({ race, athlete: ath1, signals: sigs1 });
    await memStorage.saveRaceResult(ath1Result);
    await memStorage.saveRaceAthlete(race.id, {
      id: "502",
      type: "athlete",
      bib: 2,
      gn: "Kari",
      fn: "Hansen",
      gender: "f",
      cat: "Kvinner",
      startplanned: "11:01:00",
      tags: ["2002"],
    });
    await memStorage.saveRaceTagSignal({
      raceId: race.id,
      id: "emit:2",
      timer: "876200564",
      tag: "2002",
      ns: Temporal.ZonedDateTime.from("2025-12-13T11:11:00.000[Europe/Oslo]")
        .epochNanoseconds,
      seq: 2n,
      code: 248,
    });

    const resPartial = await runVerifyCli(
      parseVerifyCliArgs([
        "--race-id",
        race.id,
        "--eq-event",
        "79991",
        "--tolerance-ms",
        "500",
        "--strict",
      ], {}),
      {
        storage: memStorage,
        eqResultsSource: {
          fetchEqResults: () =>
            Promise.resolve([
              { bib: 1, athleteId: "501", status: "FIN", elapsedMs: 600_000 },
              { bib: 2, athleteId: "502", status: "FIN", elapsedMs: 600_000 },
            ]),
        },
        log: () => {},
      },
    );
    assertEquals(resPartial.exitCode, 0);
    assertEquals(resPartial.report?.summary.withinTolerance, 2);
    // Storage still only has the 1 pre-saved result (not mutated for 502)
    assertEquals((await memStorage.listRaceResults(race.id)).length, 1);

    // Direct formatVerifyReport check on clean report (default errors-only + --all)
    const cleanReport = compareNanotimeVsEq({
      race,
      nanotimeResults: [ath1Result],
      eqResults: [{ bib: 1, athleteId: "501", status: "FIN", elapsedMs: 600_000 }],
      toleranceMs: 500,
    });
    assert(formatVerifyReport(cleanReport).includes("No mismatches"));
    assert(formatVerifyReport(cleanReport, { showAll: true }).includes("within_tolerance"));

    await memStorage.close();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("regression: runPollCli --match-start-gate ignores duplicate BP incidents without reassigning", async () => {
  const storage = new InMemoryStorage();
  await storage.saveRace({
    id: "race-bp-dup",
    name: "BP Dup",
    where: { venue: { name: "V" } },
    orgs: [],
    active: {
      from: Temporal.ZonedDateTime.from("2026-02-08T12:00:00[Europe/Oslo]"),
      until: Temporal.ZonedDateTime.from("2026-02-08T14:00:00[Europe/Oslo]"),
      timeZone: "Europe/Oslo",
    },
    timers: [{
      id: "876200564",
      type: "emit",
      name: "Mål",
      role: "finish",
      via: "https://api.emit.se/v1",
      serial: 876200564,
      code: 248,
    } as never],
    categories: [],
  });
  await storage.saveRaceAthletes("race-bp-dup", [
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

  const dupBp = makeBpIncident({
    id: 500,
    serial: 876200564,
    incidentNumber: 10,
    code: 248,
    fField: "0-1 12:00:00.500",
    zDateTime: "2026-02-08 12:00:00",
  });

  const cfg = parsePollCliConfig([
    "--race-id",
    "race-bp-dup",
    "--from",
    "2026-02-08",
    "--match-start-gate",
    "--max-gate-deviation-ms",
    "5000",
    "--once",
  ], {});

  await runPollCli(cfg, {
    storage,
    transport: {
      fetchPage: () =>
        Promise.resolve({
          Incidents: [dupBp],
          NextRequest: "https://api.emit.se/v1/incidents/876200564?Next=500",
          NextSet: "",
        } as unknown as EmitIncidentApiV1),
    },
    log: () => {},
  });

  const a1 = await storage.getRaceAthlete("race-bp-dup", "A1");
  const a2 = await storage.getRaceAthlete("race-bp-dup", "A2");
  const gates = await storage.listRaceGateSignals("race-bp-dup");
  assertEquals(
    a1?.start,
    Temporal.ZonedDateTime.from("2026-02-08T12:00:00.500[Europe/Oslo]")
      .epochNanoseconds,
  );
  assertEquals(a2?.start, undefined);
  assertEquals(gates[0]?.matchedAthleteId, "A1");
  await storage.close();
});

test("regression: formatDurationMs rounds sub-ms cleanly and parseEqResultsPayload handles bib 0 and string bibs", () => {
  assertEquals(formatDurationMs(1999.6), "00:00:02.000");
  assertEquals(formatDurationMs(59999.6), "00:01:00.000");
  assertEquals(formatDurationMs(-1999.6), "-00:00:02.000");

  const rows = parseEqResultsPayload([
    { bib: 0, athleteId: "a0", status: "FIN", elapsedMs: 1000 },
    { bib: "42", athleteId: "a42", status: "FIN", elapsedMs: 2000 },
  ]);
  assertEquals(rows[0].bib, 0);
  assertEquals(rows[1].bib, 42);
});

test("duration resolution helpers truncate (never round) from 1s to 1ns per FIS ICR 325.4", () => {
  assertEquals(raceResolution(null), 10);
  assertEquals(raceResolution({ timing: {} }), 10);
  assertEquals(raceResolution({ timing: { resolution: 1 } }), 1);
  assertEquals(raceResolution({ timing: { resolution: 1e9 } }), 1_000_000_000);
  // Legacy resolutionMs fallback
  assertEquals(raceResolution({ timing: { resolutionMs: 1000 } }), 1);
  assertEquals(raceResolution({ timing: { resolutionMs: 10 } }), 100);

  assertEquals(decimalsForResolution(1), 0);
  assertEquals(decimalsForResolution(10), 1);
  assertEquals(decimalsForResolution(100), 2);
  assertEquals(decimalsForResolution(1000), 3);
  assertEquals(decimalsForResolution(1e6), 6);
  assertEquals(decimalsForResolution(1e9), 9);

  // 23:49.999876543
  const dur = "PT23M49.999876543S";
  assertEquals(truncateMsToResolution(1_429_999, 1), 1_429_000);
  assertEquals(truncateMsToResolution(1_429_999, 10), 1_429_900);
  assertEquals(truncateMsToResolution(1_429_999, 100), 1_429_990);
  assertEquals(truncateMsToResolution(1_429_999, 1000), 1_429_999);
  assertEquals(truncateNsToResolution(1_429_999_876_543n, 1e6), 1_429_999_876_000n);
  assertEquals(truncateNsToResolution(1_429_999_876_543n, 1e9), 1_429_999_876_543n);

  assertEquals(formatDurationAtResolution(dur, 1), "23:49");
  assertEquals(formatDurationAtResolution(dur, 10), "23:49.9");
  assertEquals(formatDurationAtResolution(dur, 100), "23:49.99");
  assertEquals(formatDurationAtResolution(dur, 1000), "23:49.999");
  assertEquals(formatDurationAtResolution(dur, 1e6), "23:49.999876");
  assertEquals(formatDurationAtResolution(dur, 1e9), "23:49.999876543");
  assertEquals(formatMsAtResolution(null, 1), "—");
});

test("race_config CLI parses resolution integer fractions (1..1e9), units, and flags", () => {
  assertEquals(parseResolutionValue("1"), 1);
  assertEquals(parseResolutionValue("10"), 10);
  assertEquals(parseResolutionValue("100"), 100);
  assertEquals(parseResolutionValue("1000"), 1000);
  assertEquals(parseResolutionValue("1e6"), 1_000_000);
  assertEquals(parseResolutionValue("1e9"), 1_000_000_000);
  assertEquals(parseResolutionValue("1e-9"), 1_000_000_000);
  assertEquals(parseResolutionValue("1e-6"), 1_000_000);
  assertEquals(parseResolutionValue("1s"), 1);
  assertEquals(parseResolutionValue("0.1s"), 10);
  assertEquals(parseResolutionValue("0.01s"), 100);
  assertEquals(parseResolutionValue("1ms"), 1000);
  assertEquals(parseResolutionValue("1us"), 1_000_000);
  assertEquals(parseResolutionValue("1ns"), 1_000_000_000);
  assertEquals(parseResolutionValue("default"), null);
  assertEquals(parseResolutionValue("reset"), null);

  assertThrows(() => parseResolutionValue("0"));
  assertThrows(() => parseResolutionValue("-100"));
  assertThrows(() => parseResolutionValue("fast"));
  assertThrows(() => parseResolutionValue("500"));
  assertThrows(() => parseResolutionValue("1e12"));

  assertEquals(formatResolutionLabel(undefined), "10 (0.1s) (default)");
  assertEquals(formatResolutionLabel(1), "1 (1s)");
  assertEquals(formatResolutionLabel(10), "10 (0.1s)");
  assertEquals(formatResolutionLabel(1000), "1000 (1ms)");
  assertEquals(formatResolutionLabel(1e6), "1000000 (1µs)");
  assertEquals(formatResolutionLabel(1e9), "1000000000 (1ns)");

  const parsed = parseRaceConfigArgs([
    "race-123",
    "--resolution",
    "1e9",
    "--remote",
    "--dry-run",
  ]);
  assertEquals(parsed.raceId, "race-123");
  assertEquals(parsed.resolution, 1_000_000_000);
  assertEquals(parsed.remote, true);
  assertEquals(parsed.dryRun, true);

  assertThrows(() => parseRaceConfigArgs([]));
  assertThrows(() => parseRaceConfigArgs(["bad/id"]));
});

test("race_config CLI inspects, dry-runs, updates SQLite, and syncs remote D1 + R2 meta.json", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nanotime-race-config-test-"));
  const dbPath = join(dir, "test.db");
  try {
    const setupStorage = new SqliteStorage(dbPath);
    await setupStorage.saveRace({
      id: "race-cfg-1",
      name: "Testrenn 2026",
      where: { country: "NO", adm1: "", adm2: "", place: "Tromsø" },
      orgs: [{ id: "org-1", name: "Tromsø SK" }],
      active: {
        from: Temporal.ZonedDateTime.from("2026-12-12T11:00:00[Europe/Oslo]"),
        until: Temporal.ZonedDateTime.from("2026-12-12T14:00:00[Europe/Oslo]"),
        timeZone: "Europe/Oslo",
      },
      timers: [],
      categories: [],
    });
    await setupStorage.replaceRaceSignalChunks("race-cfg-1", [{
      seq: 1,
      name: "000001-abcdef123456.ndjson",
      lines: 42,
      raw: "000001-fedcba654321.txt",
    }]);
    await setupStorage.close();

    // 1. Inspect mode does not write
    const inspectLogs: string[] = [];
    const inspectRes = await runRaceConfig(
      parseRaceConfigArgs(["race-cfg-1", "--sqlite", dbPath]),
      { log: (line) => inspectLogs.push(line) },
    );
    assertEquals(inspectRes.changed, false);
    assertEquals(inspectRes.nextResolution, undefined);
    assert.ok(inspectLogs.some((l) => l.includes("10 (0.1s) (default)")));

    // 2. Dry-run does not mutate SQLite or call remote hooks
    let d1Called = false;
    const r2Written = new Map<string, string>();
    const fakeBucket = {
      async put(key: string, value: string | ArrayBuffer | ArrayBufferView | ReadableStream) {
        r2Written.set(key, String(value));
      },
      async get() {
        return null;
      },
    };
    const dryRes = await runRaceConfig(
      parseRaceConfigArgs([
        "race-cfg-1",
        "--sqlite",
        dbPath,
        "--resolution",
        "1s",
        "--remote",
        "--dry-run",
      ]),
      {
        log: () => {},
        syncRemoteD1: () => {
          d1Called = true;
        },
        remoteR2Bucket: fakeBucket,
      },
    );
    assertEquals(dryRes.changed, true);
    assertEquals(dryRes.syncedD1, false);
    assertEquals(d1Called, false);
    assertEquals(r2Written.size, 0);

    // 3. Real update with --remote writes SQLite, calls D1 sync, and publishes meta.json with signalChunks
    let syncedRaceJsonRes: number | undefined;
    const remoteRes = await runRaceConfig(
      parseRaceConfigArgs([
        "race-cfg-1",
        "--sqlite",
        dbPath,
        "--resolution",
        "1",
        "--remote",
      ]),
      {
        log: () => {},
        syncRemoteD1: (race) => {
          d1Called = true;
          syncedRaceJsonRes = race.timing?.resolution;
        },
        remoteR2Bucket: fakeBucket,
      },
    );
    assertEquals(remoteRes.changed, true);
    assertEquals(remoteRes.nextResolution, 1);
    assertEquals(remoteRes.syncedD1, true);
    assertEquals(d1Called, true);
    assertEquals(syncedRaceJsonRes, 1);
    assertEquals(remoteRes.syncedR2Keys, ["v0/race/race-cfg-1/meta.json"]);

    const metaRaw = r2Written.get("v0/race/race-cfg-1/meta.json");
    assertExists(metaRaw);
    const metaParsed = JSON.parse(metaRaw) as {
      race: { timing?: { resolution?: number }; signalChunks?: { seq: number }[] };
    };
    assertEquals(metaParsed.race.timing?.resolution, 1);
    assertEquals(metaParsed.race.signalChunks?.length, 1);

    // 4. Reset to default clears timing.resolution in SQLite
    const resetRes = await runRaceConfig(
      parseRaceConfigArgs([
        "race-cfg-1",
        "--sqlite",
        dbPath,
        "--resolution",
        "default",
      ]),
      { log: () => {} },
    );
    assertEquals(resetRes.changed, true);
    assertEquals(resetRes.nextResolution, undefined);
    const verifyStorage = new SqliteStorage(dbPath);
    const storedAfterReset = await verifyStorage.getRace("race-cfg-1");
    assertEquals(storedAfterReset?.timing, undefined);
    await verifyStorage.close();

    // 5. --schema (no raceId) & --schema --json (JSON Schema Draft 2020-12)
    const schemaLogs: string[] = [];
    await runRaceConfig(parseRaceConfigArgs(["--schema", "--json"]), {
      log: (l) => schemaLogs.push(l),
    });
    const schemaObj = JSON.parse(schemaLogs.join("\n")) as {
      $schema: string;
      type: string;
      properties: {
        timing: { properties: { resolution: { default: number; enum: (number | null)[] } } };
        fis: { properties: { td: { type: string[] } } };
      };
    };
    assertEquals(schemaObj.$schema, "https://json-schema.org/draft/2020-12/schema");
    assertEquals(schemaObj.type, "object");
    assertEquals(schemaObj.properties.timing.properties.resolution.default, 10);
    assert.ok(schemaObj.properties.timing.properties.resolution.enum.includes(1_000_000_000));
    assertExists(schemaObj.properties.fis.properties.td);

    // 5b. Schema exposes competition, startType, runs, timing.minElapsedSeconds, timing.bucketResolutionMs
    const schemaRecord = schemaObj.properties as Record<string, unknown>;
    assertExists(schemaRecord.competition);
    assertExists(schemaRecord.startType);
    assertExists(schemaRecord.runs);
    const timingProps = (schemaRecord.timing as { properties: Record<string, unknown> }).properties;
    assertExists(timingProps.minElapsedSeconds);
    assertExists(timingProps.bucketResolutionMs);

    // 5c. Configure Ideal-time fields via dot-path & JSON --set flags
    const idealCfgRes = await runRaceConfig(
      parseRaceConfigArgs([
        "race-cfg-1",
        "--sqlite",
        dbPath,
        "--set",
        "competition=ideal",
        "--set",
        "startType=mass",
        "--set",
        'runs=[{"run":1,"label":"Run 1","start":"18:15:00","durationMinutes":14},{"run":2,"label":"Run 2","start":"18:35:00","durationMinutes":14}]',
        "--set",
        "timing.minElapsedSeconds=2",
        "--set",
        "timing.bucketResolutionMs=1000",
      ]),
      { log: () => {} },
    );
    assertEquals(idealCfgRes.changed, true);
    const verifyIdealStorage = new SqliteStorage(dbPath);
    const idealRace = await verifyIdealStorage.getRace("race-cfg-1");
    assertEquals(idealRace?.competition, "ideal");
    assertEquals(idealRace?.startType, "mass");
    assertEquals(idealRace?.runs?.length, 2);
    assertEquals(idealRace?.timing?.minElapsedSeconds, 2);
    assertEquals(idealRace?.timing?.bucketResolutionMs, 1000);
    await verifyIdealStorage.close();

    // Clean up ideal fields before step 6
    await runRaceConfig(
      parseRaceConfigArgs([
        "race-cfg-1",
        "--sqlite",
        dbPath,
        "--set",
        '{"competition":null,"startType":null,"runs":null,"timing":null}',
      ]),
      { log: () => {} },
    );

    // 6. --set with JSON merge patch + --json output + --get (supports 1e9)
    const patchLogs: string[] = [];
    const patchRes = await runRaceConfig(
      parseRaceConfigArgs([
        "race-cfg-1",
        "--sqlite",
        dbPath,
        "--set",
        '{"timing":{"resolution":1e9},"fis":{"td":"Ola Nordmann","hd":42,"official":true}}',
        "--json",
      ]),
      { log: (l) => patchLogs.push(l) },
    );
    assertEquals(patchRes.changed, true);
    const patchOut = JSON.parse(patchLogs.join("\n")) as {
      changed: boolean;
      race: { timing?: { resolution?: number }; fis?: { td?: string; hd?: number; official?: boolean } };
    };
    assertEquals(patchOut.changed, true);
    assertEquals(patchOut.race.timing?.resolution, 1_000_000_000);
    assertEquals(patchOut.race.fis?.td, "Ola Nordmann");
    assertEquals(patchOut.race.fis?.hd, 42);
    assertEquals(patchOut.race.fis?.official, true);

    const getLogs: string[] = [];
    await runRaceConfig(
      parseRaceConfigArgs(["race-cfg-1", "--sqlite", dbPath, "--get", "fis.td"]),
      { log: (l) => getLogs.push(l) },
    );
    assertEquals(getLogs.join(""), "Ola Nordmann");

    // 7. Dot-path --set + stdin --set - with null deletion
    await runRaceConfig(
      parseRaceConfigArgs([
        "race-cfg-1",
        "--sqlite",
        dbPath,
        "--set",
        "timing.resolution=1e6",
        "--set",
        "fis.tdNation=NOR",
      ]),
      { log: () => {} },
    );
    const jsonInspect: string[] = [];
    await runRaceConfig(
      parseRaceConfigArgs(["race-cfg-1", "--sqlite", dbPath, "--json"]),
      { log: (l) => jsonInspect.push(l) },
    );
    const inspected = JSON.parse(jsonInspect.join("\n")) as {
      timing?: { resolution?: number };
      fis?: { td?: string; tdNation?: string };
    };
    assertEquals(inspected.timing?.resolution, 1_000_000);
    assertEquals(inspected.fis?.td, "Ola Nordmann");
    assertEquals(inspected.fis?.tdNation, "NOR");

    await runRaceConfig(
      parseRaceConfigArgs(["race-cfg-1", "--sqlite", dbPath, "--set", "-"]),
      {
        log: () => {},
        readStdin: () => '{"fis":null,"timing":{"resolution":null}}',
      },
    );
    const afterDelete: string[] = [];
    await runRaceConfig(
      parseRaceConfigArgs(["race-cfg-1", "--sqlite", dbPath, "--json"]),
      { log: (l) => afterDelete.push(l) },
    );
    const deletedObj = JSON.parse(afterDelete.join("\n")) as {
      timing?: unknown;
      fis?: unknown;
    };
    assertEquals(deletedObj.timing, undefined);
    assertEquals(deletedObj.fis, undefined);

    // 8. Validation rejects unknown keys, id change, and signalChunks edits
    await assert.rejects(() =>
      runRaceConfig(
        parseRaceConfigArgs(["race-cfg-1", "--sqlite", dbPath, "--set", '{"bogus":1}']),
        { log: () => {} },
      )
    );
    await assert.rejects(() =>
      runRaceConfig(
        parseRaceConfigArgs(["race-cfg-1", "--sqlite", dbPath, "--set", '{"fis":{"typo":"x"}}']),
        { log: () => {} },
      )
    );
    await assert.rejects(() =>
      runRaceConfig(
        parseRaceConfigArgs(["race-cfg-1", "--sqlite", dbPath, "--set", '{"id":"other"}']),
        { log: () => {} },
      )
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("routes and links handle /race/:id/:tab, /race/:id/:athlete, /athlete/:id, and /athlete/name/:name", () => {
  setRoutes(routes);

  const tabMatch = findRoute(new URL("https://nanotime.app/race/r1/results"));
  assertEquals(tabMatch?.element, "t0-race");
  assertEquals(tabMatch?.params.id, "r1");
  assertEquals(tabMatch?.params.tab, "results");
  assertEquals(tabMatch?.params.athlete, undefined);

  const raceAthMatch = findRoute(new URL("https://nanotime.app/race/r1/1886660"));
  assertEquals(raceAthMatch?.element, "t0-race");
  assertEquals(raceAthMatch?.params.id, "r1");
  assertEquals(raceAthMatch?.params.athlete, "1886660");
  assertEquals(raceAthMatch?.params.tab, undefined);

  const athIdMatch = findRoute(new URL("https://nanotime.app/athlete/fis-3420909"));
  assertEquals(athIdMatch?.element, "t0-athlete-profile");
  assertEquals(athIdMatch?.params.id, "fis-3420909");

  const athNamePlusMatch = findRoute(
    new URL("https://nanotime.app/athlete/name/ronja+riley-rake"),
  );
  assertEquals(athNamePlusMatch?.element, "t0-athlete-profile");
  assertEquals(athNamePlusMatch?.params.name, "ronja riley-rake");

  const athNamePctMatch = findRoute(
    new URL("https://nanotime.app/athlete/name/Noah%20Marius%20Olsen"),
  );
  assertEquals(athNamePctMatch?.element, "t0-athlete-profile");
  assertEquals(athNamePctMatch?.params.name, "Noah Marius Olsen");

  assertEquals(
    raceAthleteHref("r1", { id: "1886660", bib: 207 }),
    "https://nanotime.app/race/r1/1886660",
  );
  assertEquals(
    athleteProfileHref({ gn: "Ronja", fn: "Riley-Rake" }),
    "https://nanotime.app/athlete/name/ronja+riley-rake",
  );
  assertEquals(
    athleteProfileHref({ gn: "Noah", fn: "Olsen", validatedId: "fis-99" }),
    "https://nanotime.app/athlete/fis-99",
  );
});

test("CLI --env=production consistency: local by default, --env=production targets production everywhere", async () => {
  // 1. race delete: safe local default, --env=production targets prod, forbids conflicts & invalid env
  const delLocal = parseRaceDeleteArgs(["race-del-1"]);
  assertEquals(delLocal.env, "local");
  assertEquals(delLocal.remote, false);
  const delProd = parseRaceDeleteArgs(["race-del-1", "--env=production", "--d1", "custom-d1"]);
  assertEquals(delProd.env, "production");
  assertEquals(delProd.remote, true);
  assertEquals(delProd.d1, "custom-d1");
  const delShort = parseRaceDeleteArgs(["race-del-1", "-e", "prod"]);
  assertEquals(delShort.env, "production");
  assertThrows(() => parseRaceDeleteArgs(["race-del-1", "--env=local", "--env=production"]));
  assertThrows(() => parseRaceDeleteArgs(["race-del-1", "--local", "--remote"]));
  assertThrows(() => parseRaceDeleteArgs(["race-del-1", "--env=bogus"]));

  // 2. race list: local default, --env=production queries D1
  assertEquals(parseRaceListArgs([]).env, "local");
  assertEquals(parseRaceListArgs(["--env=production"]).env, "production");
  assertEquals(parseRaceListArgs(["--env", "production"]).remote, true);

  // 3. r2 seed: --env=production auto-defaults bucket to nanotime
  const seedProd = parseSeedR2Args(["--env=production"]);
  assertEquals(seedProd.env, "production");
  assertEquals(seedProd.remote, true);
  assertEquals(seedProd.bucket, "nanotime");

  // 4. emit poll: defaults to https://nanotime.app/api/admin/emit (not localhost!), --env=local switches to localhost
  const pollProd = parseEmitRelayArgs(["--env=production"], {});
  assertEquals(pollProd.url, "https://nanotime.app/api/admin/emit");
  const pollLocal = parseEmitRelayArgs(["--env=local"], {});
  assertEquals(pollLocal.url, "http://localhost:8787/api/admin/emit");

  // 5. race config --env=production reads from remote D1 and writes remote-only races
  const remoteRace = {
    id: "remote-only-race",
    name: "Prod Race",
    where: { venue: { name: "Storelva" } },
    orgs: [],
    active: {
      from: "2026-12-12T11:00:00+01:00[Europe/Oslo]",
      until: "2026-12-12T14:00:00+01:00[Europe/Oslo]",
      timeZone: "Europe/Oslo",
    },
    timing: { resolution: 1 },
    timers: [],
    categories: [],
  };
  const emptyLocal = new InMemoryStorage();
  const remGetLogs: string[] = [];
  await runRaceConfig(
    parseRaceConfigArgs(["remote-only-race", "--env=production", "--get", "timing.resolution"]),
    {
      storage: emptyLocal,
      log: (l) => remGetLogs.push(l),
      readRemoteD1: () => ({ race: remoteRace as never, chunks: [] }),
    },
  );
  assertEquals(remGetLogs.join(""), "1");

  let syncedRemoteRes: number | undefined;
  const r2Writes: string[] = [];
  await runRaceConfig(
    parseRaceConfigArgs(["remote-only-race", "--env=production", "--set", "timing.resolution=1000"]),
    {
      storage: emptyLocal,
      log: () => {},
      readRemoteD1: () => ({ race: remoteRace as never, chunks: [] }),
      syncRemoteD1: (r) => {
        syncedRemoteRes = r.timing?.resolution;
      },
      remoteR2Bucket: {
        async put(k) {
          r2Writes.push(k);
        },
        async get() {
          return null;
        },
      },
    },
  );
  assertEquals(syncedRemoteRes, 1000);
  assertEquals(r2Writes, ["v0/race/remote-only-race/meta.json"]);

  // 6. flag --env=production reads & writes remote D1 + R2 startlist snapshot
  const flagCfg = parseFlagCliArgs([
    "--race",
    "remote-only-race",
    "--bib",
    "7",
    "--set",
    "DNS",
    "--yes",
    "--env=production",
  ]);
  assertEquals(flagCfg.env, "production");
  assertEquals(flagCfg.remote, true);
  assertEquals(flagCfg.raceId, "remote-only-race");

  let d1FlagSql = "";
  const flagR2Keys: string[] = [];
  const exitCode = await runFlagCli(flagCfg, {
    storage: emptyLocal,
    log: () => {},
    readRemote: () => ({
      race: remoteRace as never,
      athletes: [{
        id: "ath-7",
        bib: 7,
        gn: "Ada",
        fn: "Lovelace",
        gender: "f",
        cat: "K senior",
        startplanned: "11:00:00",
        tags: [],
      }],
    }),
    execRemoteD1: (_d1, sql) => {
      d1FlagSql = sql;
    },
    remoteR2Bucket: {
      async put(k) {
        flagR2Keys.push(k);
      },
      async get() {
        return null;
      },
    },
  });
  assertEquals(exitCode, 0);
  assert.ok(d1FlagSql.includes('"status":"DNS"'));
  assertEquals(flagR2Keys, ["v0/race/remote-only-race/startlist.ndjson"]);
});

test("nt eq import CLI parses args, imports metadata/flags/Emit, reuses race idempotently, and syncs prod D1/R2", async () => {
  const def = parseImportEqArgs(["85443"]);
  assertEquals(def.eqEventId, 85443);
  assertEquals(def.env, "local");
  assertEquals(def.pollEmit, true);
  assertEquals(def.matchStartGate, true);
  assertEquals(def.importFlags, true);

  const prod = parseImportEqArgs([
    "85443",
    "--env=production",
    "--no-flags",
    "--no-emit",
    "--json",
  ]);
  assertEquals(prod.env, "production");
  assertEquals(prod.importFlags, false);
  assertEquals(prod.pollEmit, false);
  assertEquals(prod.json, true);
  assertThrows(() => parseImportEqArgs(["85443", "--env=local", "--env=production"]));

  const eqClient: EqMetadataClient = {
    async getEvent() {
      return {
        UID: 85443,
        Navn: "Adventsrennet Import Test",
        Sted: "Storelva",
        Arrangor: "Kvaløysletta Skilag",
        TidsSone: "Europe/Oslo",
        ForsteStart: "2026-12-12T11:00:00",
        StoppTid: "2026-12-12T14:00:00",
        Klasser: {
          "1": { Navn: "K 17 år", Kjonn: "f" },
        },
        Puljer: {
          "1": {
            EtappeUID: 1,
            Navn: "5 km",
          },
        },
        Stasjoner: {
          "1": {
            Navn: "Mål",
            Alias: "876200564248",
            StasjonsOppsett: {
              "1": {
                EtappeUID: 1,
                Er_stopp: true,
                Navn: "Mål",
                Sortering: 1,
                Km: 5,
              },
            },
          },
        },
      } satisfies EqEventInput;
    },
    async getContestants() {
      return {
        "101": {
          Utover: { UID: 101, Fornavn: "Maren", Etternavn: "Berg", Land: { ISO2: "NO" } },
          Startnummer: 1,
          Pulje: { Navn: "5 km" },
          Klasse: { Navn: "K 17 år", Kjonn: "f" },
          Chips: "555001",
          Status: { Navn: "Påmeldt", Visible: true },
          EtappeDeltaker: { "1": { Starttid: "2026-12-12T11:00:00" } },
        },
        "102": {
          Utover: { UID: 102, Fornavn: "Siri", Etternavn: "Dns", Land: { ISO2: "NO" } },
          Startnummer: 2,
          Pulje: { Navn: "5 km" },
          Klasse: { Navn: "K 17 år", Kjonn: "f" },
          Chips: "555002",
          Status: { Navn: "DNS", Visible: true },
          EtappeDeltaker: { "1": { Starttid: "2026-12-12T11:00:30" } },
        },
      } as unknown as Record<string, EqContestantInput>;
    },
  };

  let fetchedPages = 0;
  const transport: EmitTransport = {
    async fetchPage(url) {
      fetchedPages += 1;
      const list = fetchedPages === 1
        ? [
          makeBpIncident({
            id: 1001,
            serial: 876200564,
            incidentNumber: 1,
            code: 248,
            fField: "0-1 11:00:00.500",
            zDateTime: "2026-12-12 11:00:00",
          }),
          makeBmIncident({
            id: 1002,
            serial: 876200564,
            incidentNumber: 2,
            tag: 555001,
            code: 248,
            eTime: "11:15:00.500",
            zDateTime: "2026-12-12 11:15:01",
          }),
        ]
        : [];
      return {
        Incidents: list,
        NextRequest: url,
        NextSet: `set-${fetchedPages}`,
      } as unknown as EmitIncidentApiV1;
    },
  };

  const storage = new InMemoryStorage();
  const afterRace = Temporal.Instant.from("2026-12-12T15:00:00Z");

  // 1. First import: creates race, syncs flags by default, polls Emit, matches start gate, computes finisher
  const r1 = await runImportEqCli(parseImportEqArgs(["85443"]), {
    storage,
    eqClient,
    transport,
    now: afterRace,
    log: () => {},
  });
  assertEquals(r1.exitCode, 0);
  assertExists(r1.summary);
  assertEquals(r1.summary.reusedExistingRace, false);
  assertEquals(r1.summary.starters, 2);
  assertEquals(r1.summary.flagsApplied, 1);
  assertEquals(r1.summary.emitPolled, true);
  assertEquals(r1.summary.incidentsSeen, 2);
  assertEquals(r1.summary.tagSignalsInserted, 1);
  assertEquals(r1.summary.gateSignalsInserted, 1);
  assertEquals(r1.summary.gatesMatched, 1);
  assertEquals(r1.summary.finishers, 1);

  const raceId = r1.summary.raceId;
  const ath2 = (await storage.listRaceAthletes(raceId)).find((a) => a.id === "102");
  assertEquals(ath2?.status, "DNS");

  // 2. Second import with --env=production reuses same raceId idempotently & syncs R2 + D1
  const r2Keys: string[] = [];
  let d1Sql = "";
  const r2 = await runImportEqCli(
    parseImportEqArgs(["85443", "--env=production", "--json"]),
    {
      storage,
      eqClient,
      transport,
      now: afterRace,
      log: () => {},
      remoteR2Bucket: {
        async put(k) {
          r2Keys.push(k);
        },
        async get() {
          return null;
        },
      },
      execRemoteD1: (_d1, sql) => {
        d1Sql = sql;
      },
    },
  );
  assertEquals(r2.exitCode, 0);
  assertExists(r2.summary);
  assertEquals(r2.summary.raceId, raceId);
  assertEquals(r2.summary.reusedExistingRace, true);
  assertEquals(r2.summary.syncedToD1, true);
  assert.ok(r2Keys.some((k) => k.endsWith("/meta.json")));
  assert.ok(r2Keys.some((k) => k.includes("/signal/")));
  assert.ok(d1Sql.includes("INSERT INTO races"));
  assert.ok(d1Sql.includes("INSERT INTO race_signal_chunks"));

  // 3. Upcoming race automatically skips Emit polling
  const beforeRace = Temporal.Instant.from("2026-12-12T08:00:00Z");
  const r3 = await runImportEqCli(parseImportEqArgs(["85443"]), {
    storage,
    eqClient,
    transport,
    now: beforeRace,
    log: () => {},
  });
  assertEquals(r3.summary?.emitPolled, false);
});

test("nt emit discover parses emittiming HTML, matches race startlist tags, deduplicates polls, and attaches stations", async () => {
  const tagsHtml1 = `<table class="tags_table">
    <tr><th>Y</th><th>B</th><th>E</th><th>U</th><th>T</th><th>D</th><th>N</th><th>C</th><th>O</th><th>M</th><th>time</th><th>R</th><th>Z</th></tr>
    <tr class="ulik">
      <td><div class="Y"><a href="#" onclick="addY(876400206);return false;">876400206</a></div></td>
      <td><div class="B">M</div></td>
      <td><div class="E">10:05:12.345</div></td>
      <td>&nbsp;</td>
      <td><div class="T">00:05:12.345</div></td>
      <td>&nbsp;</td>
      <td><div class="N"><a href="#" onclick="addN(4233292);return false;">4233292</a></div></td>
      <td><div class="C">70</div></td>
      <td>&nbsp;</td>
      <td><div class="M">12</div></td>
      <td><div class="time">2026-12-18 10:05:13</div></td>
      <td>&nbsp;</td>
      <td>&nbsp;</td>
    </tr>
    <tr class="lik">
      <td><div class="Y"><a href="#" onclick="addY(876400999);return false;">876400999</a></div></td>
      <td><div class="B">M</div></td>
      <td><div class="E">10:05:00.000</div></td>
      <td>&nbsp;</td>
      <td>&nbsp;</td>
      <td>&nbsp;</td>
      <td><div class="N"><a href="#">9999999</a></div></td>
      <td><div class="C">71</div></td>
      <td>&nbsp;</td>
      <td><div class="M">1</div></td>
      <td><div class="time">2026-12-18 10:05:01</div></td>
      <td>&nbsp;</td>
      <td>&nbsp;</td>
    </tr>
    <tr class="ulik">
      <td><div class="Y"><a href="#">876400206</a></div></td>
      <td><div class="B">M</div></td>
      <td><div class="E">09:00:00.000</div></td>
      <td>&nbsp;</td>
      <td>&nbsp;</td>
      <td>&nbsp;</td>
      <td><div class="N"><a href="#">4233292</a></div></td>
      <td><div class="C">70</div></td>
      <td>&nbsp;</td>
      <td><div class="M">1</div></td>
      <td><div class="time">2026-12-17 09:00:01</div></td>
      <td>&nbsp;</td>
      <td>&nbsp;</td>
    </tr>
  </table>`;

  const tagsHtml2 = `<table class="tags_table">
    <tr><th>Y</th><th>B</th><th>E</th><th>U</th><th>T</th><th>D</th><th>N</th><th>C</th><th>O</th><th>M</th><th>time</th><th>R</th><th>Z</th></tr>
    <tr class="ulik">
      <td><div class="Y"><a href="#">876400300</a></div></td>
      <td><div class="B">M</div></td>
      <td><div class="E">10:15:44.100</div></td>
      <td>&nbsp;</td>
      <td>&nbsp;</td>
      <td>&nbsp;</td>
      <td><div class="N"><a href="#">4233292</a></div></td>
      <td><div class="C">248</div></td>
      <td>&nbsp;</td>
      <td><div class="M">1</div></td>
      <td><div class="time">2026-12-18 10:15:45</div></td>
      <td>&nbsp;</td>
      <td>&nbsp;</td>
    </tr>
    <tr class="lik">
      <td><div class="Y"><a href="#">876400206</a></div></td>
      <td><div class="B">M</div></td>
      <td><div class="E">10:05:12.345</div></td>
      <td>&nbsp;</td>
      <td>&nbsp;</td>
      <td>&nbsp;</td>
      <td><div class="N"><a href="#">4233292</a></div></td>
      <td><div class="C">70</div></td>
      <td>&nbsp;</td>
      <td><div class="M">12</div></td>
      <td><div class="time">2026-12-18 10:05:13</div></td>
      <td>&nbsp;</td>
      <td>&nbsp;</td>
    </tr>
  </table>`;

  const statusHtml = `<table class="status_table">
    <tr><th></th><th><b>Y</b></th><th><b>B</b></th><th><b>M</b></th><th><b>U</b></th><th><b>W</b></th><th><b>C</b></th><th><b>X</b></th><th><b>A</b></th><th><b>I</b></th><th><b>H</b></th><th><b>G</b></th><th><b>time</b></th><th><b>R</b></th><th><b>Z</b></th><th><b>Tags today</b></th></tr>
    <tr><td>1<td bgcolor="#ccffcc"><div class="Y"><a href="#">876400206</a></div></td><td bgcolor="#ccffcc"><div class="B">S</div></td><td bgcolor="#ccffcc"><div class="M">1-1</div></td><td bgcolor="#ccffcc">&nbsp;</td><td bgcolor="#ccffcc"><div class="W">10:06:00.000</div></td><td bgcolor="#ccffcc"><div class="C">70</div></td><td bgcolor="#ccffcc">&nbsp;</td><td bgcolor="#ccffcc">&nbsp;</td><td bgcolor="#ccffcc"><div class="I">ETS-V2</div></td><td bgcolor="#ccffcc">&nbsp;</td><td bgcolor="#ccffcc">&nbsp;</td><td bgcolor="#ccffcc"><div class="time">2026-12-18 10:06:00</div></td><td bgcolor="#ccffcc">&nbsp;</td><td bgcolor="#ccffcc">&nbsp;</td><td bgcolor="#ccffcc"><div class="">42</div></td></tr>
  </table>`;

  const parsedTags = parseEmitTimingTagsHtml(tagsHtml1);
  assertEquals(parsedTags.length, 3);
  assertEquals(parsedTags[0], {
    serial: 876400206,
    messageType: "M",
    passTime: "10:05:12.345",
    elapsed: "00:05:12.345",
    tag: 4233292,
    code: 70,
    seq: 12,
    serverTime: "2026-12-18 10:05:13",
  });

  const parsedStatus = parseEmitTimingStatusHtml(statusHtml);
  assertEquals(parsedStatus, [
    {
      serial: 876400206,
      code: 70,
      unitTime: "10:06:00.000",
      firmware: "ETS-V2",
      serverTime: "2026-12-18 10:06:00",
      tagsToday: 42,
      online: true,
    },
  ]);

  assertThrows(() => parseEmitDiscoverArgs([]));
  assertThrows(() => parseEmitDiscoverArgs(["--tags", "4233292", "--attach"]));
  assertThrows(() => parseEmitDiscoverArgs(["race-1", "--env=production", "--attach"]));

  const storage = new InMemoryStorage();
  await storage.saveRace({
    id: "race-nsf-3016",
    name: "Granåsen Test",
    where: { venue: { name: "Granåsen" } },
    orgs: [],
    active: {
      from: "2026-12-18T10:00:00+01:00[Europe/Oslo]",
      until: "2026-12-18T14:00:00+01:00[Europe/Oslo]",
      timeZone: "Europe/Oslo",
    },
    timers: [
      {
        id: "nsf-existing",
        type: "nsftiming",
        name: "NSF",
        role: "pass",
        via: "https://live.nsftiming.no",
      },
    ],
    categories: [],
  });
  await storage.saveRaceAthlete("race-nsf-3016", {
    id: "ath-1",
    bib: 12,
    gn: "Birk",
    fn: "Helgeland",
    gender: "M",
    startplanned: "10:00:00",
    cat: "M Senior",
    tags: ["4233292"],
  });

  let tagPollCount = 0;
  const requests: { url: string; method: string }[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const url = String(input);
    requests.push({ url, method: init?.method ?? "GET" });
    if (url.endsWith("/status.php")) {
      return new Response(statusHtml, { status: 200 });
    }
    if (url.endsWith("/tags.php")) {
      tagPollCount++;
      return new Response(tagPollCount === 1 ? tagsHtml1 : tagsHtml2, { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };

  const logs: string[] = [];
  const opts = parseEmitDiscoverArgs([
    "race-nsf-3016",
    "--max-polls",
    "2",
    "--interval",
    "0",
    "--attach",
  ]);
  const summary = await runEmitDiscover(opts, {
    storage,
    fetchFn,
    sleepFn: async () => {},
    today: "2026-12-18",
    log: (line) => logs.push(line),
  });

  // Used fast GET tags.php (not POST) by default when watching a race startlist
  assertEquals(
    requests.filter((r) => r.url.endsWith("/tags.php")).map((r) => r.method),
    ["GET", "GET"],
  );
  // Filtered out yesterday's pass (2026-12-17) and unknown tag (9999999) and deduplicated repeated pass on poll 2
  assertEquals(summary.matchedPasses, 2);
  assertEquals(summary.polls, 2);
  assertEquals(summary.stations.length, 2);
  assertEquals(summary.stations[0].serial, 876400206);
  assertEquals(summary.stations[0].code, 70);
  assertEquals(summary.stations[0].role, "pass");
  assertEquals(summary.stations[0].online, true);
  assertEquals(summary.stations[0].tagsToday, 42);
  assertEquals(summary.stations[1].serial, 876400300);
  assertEquals(summary.stations[1].code, 248);
  assertEquals(summary.stations[1].role, "finish");
  assertEquals(summary.attachedSerials, [876400206, 876400300]);

  const updatedRace = await storage.getRace("race-nsf-3016");
  assertEquals(updatedRace?.timers.length, 3);
  assertEquals(updatedRace?.timers[0].id, "nsf-existing");
  assertEquals(updatedRace?.timers[1].id, "876400206");
  assertEquals(updatedRace?.timers[2].id, "876400300");
  assertEquals(updatedRace?.timers[2].role, "finish");

  const summaryLog = logs.join("\n");
  assert.ok(summaryLog.includes("2026-12-18 10:05:12.345"));
  assert.ok(summaryLog.includes("2026-12-18 10:15:44.100"));
});

test("wranglerEnv isolates Wrangler auth into repo-local .wrangler/xdg via XDG_CONFIG_HOME", () => {
  // 1. Unset XDG_CONFIG_HOME -> uses repo-local .wrangler/xdg
  const envDefault = wranglerEnv({ HOME: "/home/alice" }, { ensureDir: false });
  assertEquals(envDefault.XDG_CONFIG_HOME, LOCAL_WRANGLER_XDG_DIR);

  // 2. OS default XDG_CONFIG_HOME=$HOME/.config -> still isolates into .wrangler/xdg
  const envOsDefault = wranglerEnv(
    { HOME: "/home/alice", XDG_CONFIG_HOME: "/home/alice/.config" },
    { ensureDir: false },
  );
  assertEquals(envOsDefault.XDG_CONFIG_HOME, LOCAL_WRANGLER_XDG_DIR);

  // 3. Explicit custom XDG_CONFIG_HOME -> honored
  const envCustom = wranglerEnv(
    { HOME: "/home/alice", XDG_CONFIG_HOME: "/tmp/custom-cf" },
    { ensureDir: false },
  );
  assertEquals(envCustom.XDG_CONFIG_HOME, "/tmp/custom-cf");

  // 4. NANOTIME_WRANGLER_XDG_CONFIG_HOME takes precedence
  const envExplicit = wranglerEnv(
    {
      HOME: "/home/alice",
      XDG_CONFIG_HOME: "/tmp/custom-cf",
      NANOTIME_WRANGLER_XDG_CONFIG_HOME: "/tmp/nanotime-cf",
    },
    { ensureDir: false },
  );
  assertEquals(envExplicit.XDG_CONFIG_HOME, "/tmp/nanotime-cf");

  // 5. resolveWranglerCmd preserves args
  const cmd = resolveWranglerCmd(["whoami"]);
  assertEquals(cmd.args.at(-1), "whoami");
});

test("getRaces / getNdjsonStrict surfaces unreachable server, HTTP 5xx, HTML fallback, and invalid JSON instead of returning []", async () => {
  assertEquals(parseNdjsonStrict(""), []);
  assertEquals(parseNdjsonStrict("  \n "), []);
  assertEquals(parseNdjsonStrict('{"id":"r1"}\n{"id":"r2"}\n'), [
    { id: "r1" },
    { id: "r2" },
  ]);

  // 1. HTTP 500/502 (e.g. Vite proxy when local API server is down) -> rejects with clear message
  await assert.rejects(
    () =>
      getRaces(async () =>
        new Response("Bad Gateway", { status: 502, statusText: "Bad Gateway" })
      ),
    /Could not reach data server \(HTTP 502 Bad Gateway\)/,
  );

  // 2. SPA HTML fallback -> rejects instead of silently returning []
  await assert.rejects(
    () =>
      getRaces(async () =>
        new Response("<!doctype html><html></html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        })
      ),
    /Could not reach data server \(received HTML instead of NDJSON\)/,
  );

  // 3. Network failure -> rejects
  await assert.rejects(
    () =>
      getRaces(async () => {
        throw new TypeError("Failed to fetch");
      }),
    /Failed to fetch/,
  );

  // 4. Invalid NDJSON body -> rejects
  await assert.rejects(
    () =>
      getNdjsonStrict("race/list", async () =>
        new Response("not-json", {
          status: 200,
          headers: { "content-type": "application/x-ndjson" },
        })
      ),
    /Invalid response from data server/,
  );

  // 5. Genuinely empty 200 OK NDJSON -> returns []
  const empty = await getRaces(async () =>
    new Response("", {
      status: 200,
      headers: { "content-type": "application/x-ndjson" },
    })
  );
  assertEquals(empty, []);
});

test("nt org CLI creates, lists, adds/removes operators in SQLite and production D1", async () => {
  assertThrows(() => parseOrgCliArgs(["add-operator", "org1", "not-an-email"]), /Invalid operator email/);
  assertThrows(() => parseOrgCliArgs(["create"]), /Missing organization name/);

  const tempDir = await mkdtemp(join(tmpdir(), "nt-org-cli-"));
  const dbPath = join(tempDir, "t0.db");
  try {
    // Seed a race with an embedded org (not yet in `orgs` table) to test materialization
    const seedDb = new SqliteStorage(dbPath);
    await seedDb.saveRace({
      id: "race_embed_1",
      name: "Imported Race",
      where: { venue: { name: "Arena" } },
      orgs: [{ id: "org_imported", name: "Imported Club IL", country: "NO", adm1: "Troms", adm2: "", venues: [] }],
      active: {
        from: Temporal.ZonedDateTime.from("2026-02-01T10:00:00[Europe/Oslo]"),
        until: Temporal.ZonedDateTime.from("2026-02-01T18:00:00[Europe/Oslo]"),
        timeZone: "Europe/Oslo",
      },
      timers: [],
      categories: [],
    });
    await seedDb.close();

    // 1. Create a new org with an initial operator
    const created = await runOrgCli(
      parseOrgCliArgs([
        "create",
        "Tromsø Skiklubb Langrenn",
        "--country",
        "NO",
        "--operator",
        "Ops@TSL.no",
        "--sqlite",
        dbPath,
      ]),
      { log: () => {} },
    );
    assertExists(created.org);
    assertEquals(created.org.name, "Tromsø Skiklubb Langrenn");
    assertEquals(created.org.operators, ["ops@tsl.no"]);

    // 2. Add another operator by name (deduplicates existing)
    const added = await runOrgCli(
      parseOrgCliArgs([
        "add-operator",
        "tromsø skiklubb langrenn",
        "timer@tsl.no",
        "ops@tsl.no",
        "--sqlite",
        dbPath,
      ]),
      { log: () => {} },
    );
    assertEquals(added.added, ["timer@tsl.no"]);
    assertEquals(added.org?.operators, ["ops@tsl.no", "timer@tsl.no"]);

    // 3. Materialize an embedded race org when adding an operator
    const materialized = await runOrgCli(
      parseOrgCliArgs([
        "add-operator",
        "Imported Club IL",
        "lead@imported.no",
        "--sqlite",
        dbPath,
      ]),
      { log: () => {} },
    );
    assertEquals(materialized.materializedFromRace, true);
    assertEquals(materialized.org?.id, "org_imported");
    assertEquals(materialized.org?.operators, ["lead@imported.no"]);

    // 4. Remove operator by ID
    const removed = await runOrgCli(
      parseOrgCliArgs([
        "remove-operator",
        created.org.id,
        "ops@tsl.no",
        "--sqlite",
        dbPath,
      ]),
      { log: () => {} },
    );
    assertEquals(removed.removed, ["ops@tsl.no"]);
    assertEquals(removed.org?.operators, ["timer@tsl.no"]);

    // 5. List returns both stored orgs sorted by name
    const listed = await runOrgCli(
      parseOrgCliArgs(["list", "--sqlite", dbPath]),
      { log: () => {} },
    );
    assertEquals(
      listed.orgs?.map((o) => o.name),
      ["Imported Club IL", "Tromsø Skiklubb Langrenn"],
    );

    // 6. --env=production reads and upserts remote D1 via SQL hooks
    const d1Rows = new Map<string, string>([
      [
        "org_prod",
        JSON.stringify({
          id: "org_prod",
          name: "Prod Club",
          country: "NO",
          adm1: "",
          adm2: "",
          venues: [],
          operators: ["a@prod.no"],
        }),
      ],
    ]);
    const execCalls: string[] = [];
    const prodRes = await runOrgCli(
      parseOrgCliArgs([
        "add-operator",
        "org_prod",
        "b@prod.no",
        "--env=production",
      ]),
      {
        log: () => {},
        remoteD1: {
          query<T = Record<string, unknown>>(_d1: string, sql: string): T[] {
            if (sql.includes("FROM orgs")) {
              return [...d1Rows.values()].map((data) => ({ data }) as T);
            }
            return [];
          },
          exec(_d1: string, sql: string) {
            execCalls.push(sql);
          },
        },
      },
    );
    assertEquals(prodRes.env, "production");
    assertEquals(prodRes.org?.operators, ["a@prod.no", "b@prod.no"]);
    assertEquals(execCalls.length, 1);
    assert(execCalls[0].includes("INSERT INTO orgs (id, data)"));
    assert(execCalls[0].includes("b@prod.no"));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("guessAndApplyStationsToRace maps multi-lap splits, dual finish, and sets via to Emit API", () => {
  const race = {
    id: "race-granasen",
    name: "Granåsen 2x5km",
    where: { venue: { name: "Granåsen" } },
    orgs: [],
    active: {
      from: Temporal.ZonedDateTime.from("2026-12-18T09:30:00+01:00[Europe/Oslo]"),
      until: Temporal.ZonedDateTime.from("2026-12-18T18:00:00+01:00[Europe/Oslo]"),
      timeZone: "Europe/Oslo",
    },
    timers: [
      { id: "nsf_14", type: "nsftiming", name: "1.4 km", role: "pass" as const, via: "https://live.api.nsftiming.no" },
      { id: "nsf_20", type: "nsftiming", name: "2.0 km", role: "pass" as const, via: "https://live.api.nsftiming.no" },
      { id: "nsf_50", type: "nsftiming", name: "5.0 km", role: "pass" as const, via: "https://live.api.nsftiming.no" },
      { id: "nsf_65", type: "nsftiming", name: "6.5 km", role: "pass" as const, via: "https://live.api.nsftiming.no" },
      { id: "nsf_fin", type: "nsftiming", name: "Mål", role: "finish" as const, via: "https://live.api.nsftiming.no" },
    ],
    groups: [
      {
        name: "5km",
        timers: [
          { id: "nsf_14", name: "1.4 km", role: "pass", ids: ["nsf_14"], km: 1.4 },
          { id: "nsf_20", name: "2.0 km", role: "pass", ids: ["nsf_20"], km: 2.0 },
          { id: "nsf_50", name: "5.0 km", role: "pass", ids: ["nsf_50"], km: 5.0 },
          { id: "nsf_65", name: "6.5 km", role: "pass", ids: ["nsf_65"], km: 6.5 },
          { id: "nsf_fin", name: "Mål", role: "finish", ids: ["nsf_fin"], km: 10.3 },
        ],
      },
    ],
    categories: [],
  };

  const applied = guessAndApplyStationsToRace(race, [
    // Station 876400206 passed on Lap 1 (~1.4 km) AND Lap 2 (~6.5 km)
    { serial: 876400206, code: 70, lap: 0, medianElapsedSec: 250, hits: 10, uniqueAthletes: 10 },
    { serial: 876400206, code: 70, lap: 1, medianElapsedSec: 1170, hits: 10, uniqueAthletes: 10 },
    // Station 876400207 passed at 5.0 km lap passage
    { serial: 876400207, code: 71, lap: 0, medianElapsedSec: 900, hits: 10, uniqueAthletes: 10 },
    // Dual finish stations (primary C248 + backup C249) at Mål 10.3 km
    { serial: 876400300, code: 248, lap: 0, medianElapsedSec: 1860, hits: 10, uniqueAthletes: 10 },
    { serial: 876400301, code: 249, lap: 0, medianElapsedSec: 1861, hits: 10, uniqueAthletes: 10 },
  ]);

  assertEquals(applied.changed, true);
  assertEquals(applied.attachedSerials, [876400206, 876400207, 876400300, 876400301]);

  // Every discovered station uses Emit API via (never nsftiming)
  const emitTimers = applied.race.timers.filter((t) => t.type === "emit");
  assertEquals(emitTimers.length, 4);
  for (const t of emitTimers) {
    assertEquals(t.via, emitBaseV1);
  }
  // Matched NSF placeholders were upgraded/removed; unmapped nsf_20 stays until matched
  assertEquals(applied.race.timers.some((t) => t.id === "nsf_14"), false);
  assertEquals(applied.race.timers.some((t) => t.id === "nsf_fin"), false);
  assertEquals(applied.race.timers.some((t) => t.id === "nsf_20"), true);

  // Group splits wire 876400206 into BOTH 1.4 km and 6.5 km, 876400207 into 5.0 km, and dual finish into Mål
  const gTimers = applied.race.groups![0].timers!;
  assertEquals(gTimers.find((g) => g.name === "1.4 km")?.ids, ["876400206"]);
  assertEquals(gTimers.find((g) => g.name === "6.5 km")?.ids, ["876400206"]);
  assertEquals(gTimers.find((g) => g.name === "5.0 km")?.ids, ["876400207"]);
  assertEquals(gTimers.find((g) => g.name === "Mål")?.ids, ["876400300", "876400301"]);
});

test("nt emit discover --live combines HTML tags.php + Emit API polling with deduplication and start-gate matching", async () => {
  const storage = new InMemoryStorage();
  await storage.saveRace({
    id: "race-live-dual",
    name: "Granåsen Live",
    where: { venue: { name: "Granåsen" } },
    orgs: [],
    active: {
      from: Temporal.ZonedDateTime.from("2026-12-18T10:00:00+01:00[Europe/Oslo]"),
      until: Temporal.ZonedDateTime.from("2026-12-18T16:00:00+01:00[Europe/Oslo]"),
      timeZone: "Europe/Oslo",
    },
    timers: [
      { id: "nsf_14", type: "nsftiming", name: "1.4 km", role: "pass", via: "https://live.api.nsftiming.no" },
      { id: "nsf_fin", type: "nsftiming", name: "Mål", role: "finish", via: "https://live.api.nsftiming.no" },
    ],
    groups: [
      {
        name: "5km",
        timers: [
          { id: "nsf_14", name: "1.4 km", role: "pass", ids: ["nsf_14"], km: 1.4 },
          { id: "nsf_fin", name: "Mål", role: "finish", ids: ["nsf_fin"], km: 5.0 },
        ],
      },
    ],
    categories: [],
  });
  await storage.saveRaceAthlete("race-live-dual", {
    id: "8466964",
    bib: 532,
    gn: "Birk",
    fn: "Helgeland",
    gender: "m",
    startplanned: "10:00:00",
    cat: "Menn junior",
    group: "5km",
    tags: ["4348504"],
  });

  // HTML tags.php has Lap 1 split (seq 12) + Finish (seq 1)
  const tagsHtml = `<table class="tags_table">
    <tr><th>Y</th><th>B</th><th>E</th><th>U</th><th>T</th><th>D</th><th>N</th><th>C</th><th>O</th><th>M</th><th>time</th><th>R</th><th>Z</th></tr>
    <tr>
      <td><div class="Y">876400300</div></td>
      <td><div class="B">M</div></td>
      <td><div class="E">10:15:00.500</div></td>
      <td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td>
      <td><div class="N">4348504</div></td>
      <td><div class="C">248</div></td>
      <td>&nbsp;</td>
      <td><div class="M">1</div></td>
      <td><div class="time">2026-12-18 10:15:01</div></td>
      <td>&nbsp;</td><td>&nbsp;</td>
    </tr>
    <tr>
      <td><div class="Y">876400206</div></td>
      <td><div class="B">M</div></td>
      <td><div class="E">10:04:10.000</div></td>
      <td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td>
      <td><div class="N">4348504</div></td>
      <td><div class="C">70</div></td>
      <td>&nbsp;</td>
      <td><div class="M">12</div></td>
      <td><div class="time">2026-12-18 10:04:11</div></td>
      <td>&nbsp;</td><td>&nbsp;</td>
    </tr>
  </table>`;

  const fetchFn: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/tags.php")) return new Response(tagsHtml, { status: 200 });
    if (url.endsWith("/status.php")) return new Response("<table></table>", { status: 200 });
    return new Response("not found", { status: 404 });
  };

  // Emit API returns:
  // - For 876400206: the EXACT SAME seq=12 pass (must dedupe!) + an earlier/extra pass seq=13
  // - For 876400300: BP start gate pulse at 10:00:00.400 (which HTML never has!)
  const emitTransport: EmitTransport = {
    async fetchPage(url: string): Promise<EmitIncidentApiV1> {
      const parsed = new URL(url);
      assert.match(parsed.searchParams.get("MinDate")!, /^\d{14}$/);
      if (parsed.pathname.endsWith("/876400206")) {
        return {
          NextRequest: url,
          Incidents: [
            {
              Id: 9001,
              UnitId: 876400206,
              MessageType: "TagPassMessage",
              OriginalMessage: "!9001\tY876400206\tBM\tE10:04:10.000\tN4348504\tC70\tM12\tz2026-12-18 10:04:11\t",
              IncidentTimeStamp: "10:04:10.000",
              TransponderNumber: 4348504,
              PostCode: 70,
              IncidentNumber: 12,
              ServerTimeStamp: "2026-12-18T10:04:11",
            },
          ],
        };
      }
      if (parsed.pathname.endsWith("/876400300")) {
        return {
          NextRequest: url,
          Incidents: [
            {
              Id: 9002,
              UnitId: 876400300,
              MessageType: "PortMessage",
              OriginalMessage: "!9002\tY876400300\tBP\tF0-1 10:00:00.400\tC248\tM1\tz2026-12-18 10:00:00\t",
              IncidentTimeStamp: "10:00:00.400",
              PostCode: 248,
              IncidentNumber: 1,
              ServerTimeStamp: "2026-12-18T10:00:00",
            },
          ],
        };
      }
      return { NextRequest: url, Incidents: [] };
    },
  };

  const summary = await runEmitDiscover(
    parseEmitDiscoverArgs(["race-live-dual", "--live", "--once"]),
    {
      storage,
      fetchFn,
      emitTransport,
      sleepFn: async () => {},
      today: "2026-12-18",
      log: () => {},
    },
  );

  assertEquals(summary.attachedSerials.sort(), [876400206, 876400300]);
  assertEquals(summary.apiPolledSerials.sort(), [876400206, 876400300]);
  assertEquals(summary.htmlSignalsInserted, 2);
  // API seq=12 pass was deduplicated against HTML; only the BP gate pulse was newly inserted as a signal
  assertEquals(summary.apiIncidentsInserted, 2);
  assertEquals(summary.apiSignalsInserted, 0);
  assertEquals(summary.apiGateSignalsInserted, 1);
  const discoverScope = JSON.stringify(["emit-discover-v1", "race-live-dual", "2026-12-18", "2026-12-18"]);
  assertExists(await storage.getPollCheckpoint(876400206, discoverScope));
  const pollScope = raceEmitPollScope("race-live-dual", "2026-12-18", "2026-12-18");
  assert.equal(await storage.getPollCheckpoint(876400206, pollScope), null);
  assert.equal(await storage.getPollCheckpoint(876400206), null);

  // Race timers now point to Emit API (not nsftiming)
  const race = await storage.getRace("race-live-dual");
  assertExists(race);
  for (const t of race.timers) {
    assertEquals(t.type, "emit");
    assertEquals(t.via, emitBaseV1);
  }

  // Athlete has gate start + split 1.4 km + finish Mål
  const ath = await storage.getRaceAthlete("race-live-dual", "8466964");
  assertExists(ath?.start);
  const results = await storage.listRaceResults("race-live-dual");
  assertEquals(results.length, 1);
  assertEquals(results[0].status, "FIN");
  assertEquals(results[0].startSource, "gate");
  assertEquals(
    results[0].passes.map((p) => p.name),
    ["1.4 km", "Mål"],
  );
});

test("nt emit discover sends connection: close, logs fetch error cause, backs off, and recovers", async () => {
  const seenHeaders: Array<Record<string, string>> = [];
  const sleeps: number[] = [];
  const logs: string[] = [];
  let attempt = 0;

  const fetchFn: typeof fetch = async (_input, init) => {
    seenHeaders.push((init?.headers ?? {}) as Record<string, string>);
    attempt++;
    if (attempt <= 2) {
      const cause = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
      throw new TypeError("fetch failed", { cause });
    }
    return new Response("<table></table>", { status: 200 });
  };

  await runEmitDiscover(
    parseEmitDiscoverArgs([
      "--tags",
      "4348504",
      "--no-status",
      "--max-polls",
      "3",
      "--interval",
      "3000",
    ]),
    {
      fetchFn,
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
      today: "2026-12-18",
      log: (line) => logs.push(line),
    },
  );

  assertEquals(seenHeaders[0].connection, "close");
  assertEquals(sleeps, [3000, 6000]);
  const joined = logs.join("\n");
  assert(joined.includes("ECONNRESET: socket hang up"));
  assert(joined.includes("backing off 6s"));
  assert(joined.includes("recovered after 2 failed poll(s)"));
});

test("nt dnf CLI parses flags and detects high/medium/low likely DNFs in completed and live races", async () => {
  // 1. Arg parsing & --env consistency
  const def = parseFindDnfArgs([]);
  assertEquals(def.env, "local");
  assertEquals(def.minConfidence, "medium");
  assertEquals(def.raceId, undefined);

  const prod = parseFindDnfArgs([
    "race-123",
    "--env=production",
    "--min-confidence=high",
    "--json",
  ]);
  assertEquals(prod.raceId, "race-123");
  assertEquals(prod.env, "production");
  assertEquals(prod.minConfidence, "high");
  assertEquals(prod.json, true);

  const withDns = parseFindDnfArgs(["--include-dns"]);
  assertEquals(withDns.minConfidence, "low");
  assertThrows(() => parseFindDnfArgs(["--env=local", "--env=production"]));

  // 2. End-to-end DNF detection across finished, gate+split DNF, pre-start-only, zero-signal DNS, and flagged DNF
  const storage = new InMemoryStorage();
  const zdt = (iso: string) =>
    Temporal.ZonedDateTime.from(iso).epochNanoseconds;
  const race = {
    id: "race-dnf-test",
    name: "Testrenn DNF",
    where: { venue: { name: "Storelva" } },
    orgs: [],
    active: {
      from: "2026-12-12T11:00:00+01:00[Europe/Oslo]" as unknown as Temporal.ZonedDateTime,
      until: "2026-12-12T13:00:00+01:00[Europe/Oslo]" as unknown as Temporal.ZonedDateTime,
      timeZone: "Europe/Oslo",
    },
    timers: [
      { id: "1001", serial: 1001, name: "Passering1", role: "pass" },
      { id: "1002", serial: 1002, name: "Mål", role: "finish" },
    ],
    groups: [
      {
        name: "10 km",
        timers: [
          { id: "p1", name: "Passering1", role: "pass", ids: ["1001"], km: 5 },
          { id: "fin", name: "Mål", role: "finish", ids: ["1002"], km: 10 },
        ],
      },
    ],
    categories: [],
  };
  await storage.saveRace(race as never);

  const athletes = [
    // Finisher (controls peer median = 30m)
    { id: "a1", bib: 1, gn: "Fin", fn: "One", gender: "f", cat: "K 17", group: "10 km", startplanned: "11:00:00", tags: ["101"] },
    { id: "a2", bib: 2, gn: "Fin", fn: "Two", gender: "f", cat: "K 17", group: "10 km", startplanned: "11:00:30", tags: ["102"] },
    { id: "a3", bib: 3, gn: "Fin", fn: "Three", gender: "f", cat: "K 17", group: "10 km", startplanned: "11:01:00", tags: ["103"] },
    // HIGH: gate start + passed Passering1, no finish
    { id: "a4", bib: 4, gn: "Selma", fn: "Dnf", gender: "f", cat: "K 17", group: "10 km", startplanned: "11:01:30", tags: ["104"] },
    // MEDIUM: pre-start warm-up read only, no start gate, no finish
    { id: "a5", bib: 5, gn: "Warm", fn: "Only", gender: "f", cat: "K 17", group: "10 km", startplanned: "11:02:00", tags: ["105"] },
    // LOW: zero signals (likely DNS)
    { id: "a6", bib: 6, gn: "No", fn: "Show", gender: "f", cat: "K 17", group: "10 km", startplanned: "11:02:30", tags: ["106"] },
    // Already flagged DNS (must never appear)
    { id: "a7", bib: 7, gn: "Flagged", fn: "Dns", gender: "f", cat: "K 17", group: "10 km", startplanned: "11:03:00", tags: ["107"], status: "DNS" as const },
    // Already flagged DNF (hidden unless --include-flagged)
    { id: "a8", bib: 8, gn: "Flagged", fn: "Dnf", gender: "f", cat: "K 17", group: "10 km", startplanned: "11:03:30", tags: ["108"], status: "DNF" as const },
  ];
  for (const a of athletes) {
    await storage.saveRaceAthlete(race.id, a as never);
  }

  // Finishers finish in 30m
  await storage.saveRaceTagSignal({ raceId: race.id, tag: "101", timer: "1002", seq: 1n, ns: zdt("2026-12-12T11:30:00+01:00[Europe/Oslo]"), id: "f1" });
  await storage.saveRaceTagSignal({ raceId: race.id, tag: "102", timer: "1002", seq: 2n, ns: zdt("2026-12-12T11:30:30+01:00[Europe/Oslo]"), id: "f2" });
  await storage.saveRaceTagSignal({ raceId: race.id, tag: "103", timer: "1002", seq: 3n, ns: zdt("2026-12-12T11:31:00+01:00[Europe/Oslo]"), id: "f3" });
  // a4: start gate matched + Passering1 at 11:17, never finishes
  await storage.saveRaceGateSignal({ raceId: race.id, timer: "1002", id: "g4", prefix: [0, 1], code: 248, seq: 4n, ns: zdt("2026-12-12T11:01:30.200+01:00[Europe/Oslo]") });
  await storage.saveRaceTagSignal({ raceId: race.id, tag: "104", timer: "1001", seq: 5n, ns: zdt("2026-12-12T11:17:00+01:00[Europe/Oslo]"), id: "p4" });
  // a5: pre-start warm-up read at 10:55 (before 11:02 start)
  await storage.saveRaceTagSignal({ raceId: race.id, tag: "105", timer: "1001", seq: 6n, ns: zdt("2026-12-12T10:55:00+01:00[Europe/Oslo]"), id: "p5" });

  // A. Completed race (14:00): default medium returns a4 (HIGH) + a5 (MEDIUM), excludes a6/a7/a8
  const afterRaceNow = Temporal.Instant.from("2026-12-12T13:00:00Z"); // 14:00+01:00
  const logs: string[] = [];
  const resCompleted = await runFindDnfCli(parseFindDnfArgs(["race-dnf-test"]), {
    storage,
    now: afterRaceNow,
    log: (s) => logs.push(s),
  });
  assertEquals(resCompleted.exitCode, 0);
  assertEquals(resCompleted.candidates.map((c) => [c.bib, c.confidence]), [
    [4, "high"],
    [5, "medium"],
  ]);
  assert.ok(logs.join("\n").includes("nt flag --race race-dnf-test --bib 4,5 --set DNF"));

  // B. --min-confidence=high returns ONLY a4 (bib 4)
  const resHigh = await runFindDnfCli(
    parseFindDnfArgs(["race-dnf-test", "--min-confidence=high"]),
    { storage, now: afterRaceNow, log: () => {} },
  );
  assertEquals(resHigh.candidates.map((c) => c.bib), [4]);

  // C. --include-dns also includes a6 (LOW)
  const resDns = await runFindDnfCli(
    parseFindDnfArgs(["race-dnf-test", "--include-dns"]),
    { storage, now: afterRaceNow, log: () => {} },
  );
  assertEquals(resDns.candidates.map((c) => [c.bib, c.confidence]), [
    [4, "high"],
    [5, "medium"],
    [6, "low"],
  ]);

  // D. Live race at 11:25 (only 23m elapsed vs 30m median -> NOT overdue yet): a4 hidden unless --include-active
  const liveEarlyNow = Temporal.Instant.from("2026-12-12T10:25:00Z"); // 11:25+01:00
  const resLiveEarly = await runFindDnfCli(parseFindDnfArgs(["race-dnf-test"]), {
    storage,
    now: liveEarlyNow,
    log: () => {},
  });
  assertEquals(resLiveEarly.candidates.length, 0);

  const resLiveActive = await runFindDnfCli(
    parseFindDnfArgs(["race-dnf-test", "--include-active"]),
    { storage, now: liveEarlyNow, log: () => {} },
  );
  assertEquals(resLiveActive.candidates.map((c) => [c.bib, c.stillActive]), [
    [4, true],
  ]);

  // E. Live race at 12:00 (58.5m elapsed > 1.75 * 30m = 52.5m overdue!): a4 flagged HIGH live!
  const liveOverdueNow = Temporal.Instant.from("2026-12-12T11:00:00Z"); // 12:00+01:00
  const resLiveOverdue = await runFindDnfCli(
    parseFindDnfArgs(["race-dnf-test", "--min-confidence=high"]),
    { storage, now: liveOverdueNow, log: () => {} },
  );
  assertEquals(resLiveOverdue.candidates.map((c) => [c.bib, c.confidence]), [
    [4, "high"],
  ]);
  assert.ok(resLiveOverdue.candidates[0].reasons.some((r) => r.includes("overdue")));
  assert.equal(typeof findLikelyDnfs, "function");
});
