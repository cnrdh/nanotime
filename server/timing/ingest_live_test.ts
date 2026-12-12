import {
  assert,
  assertEquals,
  assertExists,
  assertMatch,
} from "@std/assert";
import { createNanotimeApi } from "../api/api.ts";
import { emitBaseV1 } from "../ingest/emit/incidents_api.ts";
import {
  type EmitTransport,
  pollEmitIncidents,
} from "../ingest/emit/poller.ts";
import type { EmitIncident, EmitIncidentApiV1 } from "../ingest/emit/types.ts";
import {
  type EqContestantInput,
  type EqMetadataClient,
  ingestEqMetadata,
  starterFromEqContestant,
} from "../ingest/eq/metadata_ingest.ts";
import {
  type EqEventInput,
  raceFromEqEvent,
} from "../ingest/eq/race_from_eq.ts";
import { DenoKvStorage } from "../storage/deno_kv.ts";
import { InMemoryStorage } from "../storage/memory.ts";
import { SqliteStorage } from "../storage/sqlite.ts";
import type { Org } from "../types.ts";
import {
  computeAthleteResult,
  computePlannedStartNs,
  processIncidentIntoSignals,
  raceCalendarDates,
} from "./engine.ts";
import { LiveEventBus } from "./live_bus.ts";

interface ParsedSseMessage {
  id?: string;
  event?: string;
  data: Record<string, unknown>;
}

const createSseReader = (body: ReadableStream<Uint8Array>) => {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const nextMessage = async (timeoutMs = 3000): Promise<ParsedSseMessage> => {
    const deadline = Temporal.Now.instant().epochMilliseconds + timeoutMs;
    while (true) {
      const sepIdx = buffer.indexOf("\n\n");
      if (sepIdx >= 0) {
        const frame = buffer.slice(0, sepIdx);
        buffer = buffer.slice(sepIdx + 2);
        let id: string | undefined;
        let event: string | undefined;
        const dataLines: string[] = [];
        for (const line of frame.split("\n")) {
          if (line.startsWith("id:")) {
            id = line.slice(3).trim();
          } else if (line.startsWith("event:")) {
            event = line.slice(6).trim();
          } else if (line.startsWith("data:")) {
            dataLines.push(line.slice(5).trim());
          }
        }
        if (dataLines.length > 0) {
          return {
            id,
            event,
            data: JSON.parse(dataLines.join("\n")) as Record<string, unknown>,
          };
        }
        continue;
      }

      const remaining = deadline - Temporal.Now.instant().epochMilliseconds;
      if (remaining <= 0) {
        throw new Error(`Timed out waiting for SSE message; buffer=${buffer}`);
      }

      let timerId: ReturnType<typeof setTimeout> | undefined;
      const chunk = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          timerId = setTimeout(
            () => reject(new Error("SSE read timeout")),
            remaining,
          );
        }),
      ]).finally(() => {
        if (timerId !== undefined) clearTimeout(timerId);
      });

      if (chunk.done) {
        throw new Error("SSE stream ended before expected message");
      }
      buffer += decoder.decode(chunk.value, { stream: true });
    }
  };

  const close = async () => {
    try {
      await reader.cancel();
    } catch {
      // ignore
    }
  };

  return { nextMessage, close };
};

const makeMockEqFixture = (): {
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
      "2": { Navn: "Kvinner 17", AlderFom: 17, AlderTom: 17, Kjonn: "f" },
    },
    Puljer: {
      "10": { EtappeUID: 33039, Navn: "10 km" },
      "11": { EtappeUID: 33039, Navn: "Senior & Junior" },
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
      "3": {
        Navn: "Backup",
        Alias: "",
        Aliases: [{ Value: "876300099071" }],
        StasjonsOppsett: null,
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
      KlubbTeamFormatert: "Kvaløysletta Skilag",
      Region: { Navn: "Troms" },
      Pulje: { Navn: "10 km" },
      Klasse: { Navn: "Menn senior", Kjonn: "m" },
      Chips: "2001",
      Status: { Navn: "Påmeldt", Visible: true },
      // Synthetic EQ result fields that MUST NEVER be ingested into Nanotime
      BekreftetTid: "00:12:34.5",
      Fullfort: true,
      Tid: 754500,
      MalTid: "11:13:04.5",
      TidFormatert: "12:34,5",
      Passeringer: [{ Tid: "00:06:00" }],
      Resultat: { Plass: 1, Tid: "00:12:34.5" },
      EtappeDeltaker: {
        "33039": {
          Starttid: "2025-12-13T11:00:30",
          Fullfort: true,
          BekreftetTid: "00:12:34.5",
          Tid: 754500,
          MalTid: "11:13:04.5",
          TidFormatert: "12:34,5",
        } as unknown as { Starttid: string },
      },
    },
    "502": {
      Startnummer: 2,
      Utover: {
        UID: 502,
        Fornavn: "Kari",
        Etternavn: "Hansen",
        Land: null,
      },
      KlubbTeamFormatert: "Tromsø SK",
      Region: null,
      Pulje: { Navn: "Senior & Junior" },
      Klasse: { Navn: "Kvinner 17", Kjonn: "f" },
      Chips: "2002",
      Status: { Navn: "Påmeldt", Visible: true },
      EtappeDeltaker: {
        "33039": {
          Starttid: "2025-12-13T11:01:00",
        },
      },
    },
    "503": {
      Startnummer: 3,
      Utover: {
        UID: 503,
        Fornavn: "Per",
        Etternavn: "UtenStart",
        Land: null,
      },
      Region: null,
      Pulje: null,
      Klasse: null,
      Chips: "",
      Chip1: "2003",
      Status: { Navn: "Påmeldt", Visible: true },
      EtappeDeltaker: {
        "33039": {
          Starttid: "0001-01-01T00:00:00",
        },
      },
    },
    "504": {
      Startnummer: 4,
      Utover: {
        UID: 504,
        Fornavn: "Skjult",
        Etternavn: "Deltaker",
      },
      Status: { Navn: "Slettet", Visible: false },
      Chips: "2004",
      EtappeDeltaker: {},
    },
  },
});

const makeMockClient = (
  fixture = makeMockEqFixture(),
): EqMetadataClient => ({
  getEvent: () => Promise.resolve(fixture.event),
  getContestants: () => Promise.resolve(fixture.contestants),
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

Deno.test("raceFromEqEvent extracts Emit stations with type:'emit', Aliases even without StasjonsOppsett, and all Puljer", () => {
  const { event } = makeMockEqFixture();
  event.TidsSone = "";
  const race = raceFromEqEvent(event, "01m9k487sr3tr2vw2cdp57j233");

  assertEquals(race.active.timeZone, "Europe/Oslo");
  assert(race.active.from instanceof Temporal.ZonedDateTime);
  assert(race.active.until instanceof Temporal.ZonedDateTime);

  assertEquals(race.timers.length, 3);
  for (const t of race.timers) {
    assertEquals(t.type, "emit");
    assertEquals(t.via, emitBaseV1);
  }
  const finish = race.timers.find((t) => t.id === "876200564");
  assertExists(finish);
  assertEquals(finish.role, "finish");

  const backup = race.timers.find((t) => t.id === "876300099");
  assertExists(backup);
  assertEquals(backup.name, "Backup");
  assertEquals(backup.role, "pass");

  const groupNames = (race.groups ?? []).map((g) => g.name).sort();
  assertEquals(groupNames, ["10 km", "Senior & Junior"]);
  for (const g of race.groups ?? []) {
    assertEquals(g.timers?.length, 2);
  }
});

Deno.test("EQ metadata-only ingest ignores all EQ result/timing fields and handles nullable contestant fields", async () => {
  const storage = new InMemoryStorage();
  const fixture = makeMockEqFixture();
  const { race, starters, emitStations } = await ingestEqMetadata({
    eventId: 85443,
    raceId: "01m9k487sr3tr2vw2cdp57j233",
    storage,
    client: makeMockClient(fixture),
  });

  assertEquals(race.id, "01m9k487sr3tr2vw2cdp57j233");
  assertEquals(emitStations.length, 3);
  assertEquals(starters.length, 3); // 504 has Visible: false

  const ola = await storage.getRaceAthlete(race.id, "501");
  assertExists(ola);
  assertEquals(ola.bib, 1);
  assertEquals(ola.startplanned, "11:00:30");
  assertEquals(ola.start, undefined);
  assertEquals(ola.finish, undefined);
  assertEquals(ola.tags, ["2001"]);

  const kari = await storage.getRaceAthlete(race.id, "502");
  assertExists(kari);
  assertEquals(kari.country, "");
  assertEquals(kari.group, "Senior & Junior");

  const per = await storage.getRaceAthlete(race.id, "503");
  assertExists(per);
  assertEquals(per.startplanned, "");
  assertEquals(per.tags, ["2003"]);

  // Proving zero signals or results were created from EQ result fields
  assertEquals(await storage.listRaceTagSignals(race.id), []);
  assertEquals(await storage.listRaceGateSignals(race.id), []);
  assertEquals(await storage.listRaceResults(race.id), []);

  // Direct unit check on starterFromEqContestant
  assertEquals(starterFromEqContestant(fixture.contestants["504"]), null);
  await storage.close();
});

Deno.test("Emit polling + processIncidentIntoSignals computes fixed planned start + first goal pass (never EQ times)", async () => {
  const storage = new InMemoryStorage();
  const bus = new LiveEventBus();

  const { race } = await ingestEqMetadata({
    eventId: 79991,
    raceId: "01m9k487sr3tr2vw2cdp57j233",
    storage,
    client: makeMockClient(),
  });

  const page1Incidents: EmitIncident[] = [
    // BP start gate
    makeBpIncident({
      id: 9001,
      serial: 876200564,
      incidentNumber: 1,
      code: 248,
      fField: "0-1 11:00:30.000",
      zDateTime: "2025-12-13 11:00:30",
    }),
    // BM before planned start (11:00:30) - should be ignored for finish/live SSE
    makeBmIncident({
      id: 9002,
      serial: 876200564,
      incidentNumber: 2,
      tag: 2001,
      code: 248,
      eTime: "11:00:10.000",
      zDateTime: "2025-12-13 11:00:10",
    }),
    // BM intermediate Forvarsel pass for bib 1
    makeBmIncident({
      id: 9003,
      serial: 876300012,
      incidentNumber: 3,
      tag: 2001,
      code: 70,
      eTime: "11:06:15.250",
      zDateTime: "2025-12-13 11:06:15",
    }),
    // BM first finish pass for bib 1 -> 15m20.5s after 11:00:30
    makeBmIncident({
      id: 9004,
      serial: 876200564,
      incidentNumber: 4,
      tag: 2001,
      code: 248,
      eTime: "11:15:50.500",
      zDateTime: "2025-12-13 11:15:50",
    }),
    // BM second finish pass for bib 1 -> must NOT overwrite first goal pass!
    makeBmIncident({
      id: 9005,
      serial: 876200564,
      incidentNumber: 5,
      tag: 2001,
      code: 248,
      eTime: "11:16:10.000",
      zDateTime: "2025-12-13 11:16:10",
    }),
    // BM finish pass for bib 2 who missed intermediate Forvarsel station
    makeBmIncident({
      id: 9006,
      serial: 876200564,
      incidentNumber: 6,
      tag: 2002,
      code: 248,
      eTime: "11:11:00.000",
      zDateTime: "2025-12-13 11:11:00",
    }),
  ];

  const seenLiveIds: string[] = [];
  bus.subscribe(race.id, (ev) => {
    seenLiveIds.push(ev.eventId);
  });

  const makeTransport = (pages: EmitIncident[][]): EmitTransport => {
    let idx = 0;
    return {
      fetchPage: (url) => {
        const list = pages[idx] ?? [];
        const hasNext = idx + 1 < pages.length;
        idx += 1;
        return Promise.resolve({
          Incidents: list,
          NextRequest: hasNext ? `${url}&page=${idx}` : url,
          NextSet: "",
        } as unknown as EmitIncidentApiV1);
      },
    };
  };

  await pollEmitIncidents({
    serial: 876200564,
    storage,
    transport: makeTransport([page1Incidents.slice(0, 3), page1Incidents.slice(3)]),
    once: true,
    initialWaitMs: 0,
    onIncident: async ({ incident }) => {
      await processIncidentIntoSignals({ race, incident, storage, bus });
    },
  });

  // Re-poll same page idempotently -> no duplicate SSE events
  await pollEmitIncidents({
    serial: 876200564,
    storage,
    transport: makeTransport([page1Incidents]),
    resumeFromCheckpoint: false,
    once: true,
    initialWaitMs: 0,
    onIncident: async ({ incident }) => {
      await processIncidentIntoSignals({ race, incident, storage, bus });
    },
  });

  // 9001 is BP, 9002 is before planned start -> live SSE events only for 9003..9006
  assertEquals(seenLiveIds, ["9003", "9004", "9005", "9006"]);

  const gates = await storage.listRaceGateSignals(race.id);
  assertEquals(gates.length, 1);
  assertEquals(gates[0].prefix, [0, 1]);

  const results = await storage.listRaceResults(race.id);
  const res1 = results.find((r) => r.athleteId === "501");
  assertExists(res1);
  assertEquals(res1.status, "FIN");
  assertEquals(res1.startSource, "planned");
  assertEquals(res1.usedDurationIso, "PT15M20.5S");
  assertEquals(res1.passes.length, 2);
  assertEquals(res1.passes[0].elapsedIso, "PT5M45.25S");
  assertEquals(res1.passes[1].elapsedIso, "PT15M20.5S");

  const res2 = results.find((r) => r.athleteId === "502");
  assertExists(res2);
  assertEquals(res2.status, "FIN");
  // Missed intermediate station never hides first goal pass (11:11:00 - 11:01:00 = PT10M)
  assertEquals(res2.usedDurationIso, "PT10M");

  // Also check computeAthleteResult when group is missing (fallback path)
  const raceNoGroups = { ...race, groups: [] };
  const athlete1 = (await storage.getRaceAthlete(race.id, "501"))!;
  const sigs1 = await storage.listRaceTagSignals(race.id, "2001");
  const fallbackRes = computeAthleteResult({
    race: raceNoGroups,
    athlete: athlete1,
    signals: sigs1,
  });
  assertEquals(fallbackRes.usedDurationIso, "PT15M20.5S");

  await storage.close();
});

Deno.test("GET /live/:id streams replay honoring last-event-id + live LiveEventBus updates with exact t0-live fields", async () => {
  const storage = new InMemoryStorage();
  const bus = new LiveEventBus();
  const { race } = await ingestEqMetadata({
    eventId: 79991,
    raceId: "01m9k487sr3tr2vw2cdp57j233",
    storage,
    client: makeMockClient(),
  });

  const inc1 = makeBmIncident({
    id: 101,
    serial: 876300012,
    incidentNumber: 10,
    tag: 2001,
    code: 70,
    eTime: "11:05:00.000",
    zDateTime: "2025-12-13 11:05:00",
  });
  const inc2 = makeBmIncident({
    id: 102,
    serial: 876200564,
    incidentNumber: 11,
    tag: 2001,
    code: 248,
    eTime: "11:10:00.000",
    zDateTime: "2025-12-13 11:10:00",
  });
  await storage.saveIncident(inc1);
  await processIncidentIntoSignals({ race, incident: inc1, storage, bus });
  await storage.saveIncident(inc2);
  await processIncidentIntoSignals({ race, incident: inc2, storage, bus });

  const app = createNanotimeApi(storage, bus);
  const res = await app.request(`/live/${race.id}`, {
    headers: { "last-event-id": "101" },
  });
  assertEquals(res.status, 200);
  assertExists(res.body);

  const sse = createSseReader(res.body);

  // Replay should skip 101 and start at 102
  const ev102 = await sse.nextMessage();
  assertEquals(ev102.id, "102");
  assertEquals(ev102.data.MessageType, "TagPassMessage");
  assertEquals(ev102.data.Id, 102);
  assertEquals(ev102.data.UnitId, 876200564);
  assertEquals(ev102.data.PostCode, 248);
  assertEquals(ev102.data.IncidentNumber, 11);
  assertEquals(ev102.data.TransponderNumber, 2001);
  assertEquals(ev102.data.IncidentTimeStamp, "11:10:00.000");
  assertExists(ev102.data.time);
  assertEquals(ev102.data.used, "PT9M30S");
  assertEquals(ev102.data.station, {
    id: "876200564",
    name: "Mål",
    role: "finish",
  });
  assertEquals((ev102.data.athlete as { bib: number }).bib, 1);

  // Push a live event via bus while SSE connection is open
  const inc3 = makeBmIncident({
    id: 103,
    serial: 876200564,
    incidentNumber: 12,
    tag: 2002,
    code: 248,
    eTime: "11:12:00.500",
    zDateTime: "2025-12-13 11:12:00",
  });
  await storage.saveIncident(inc3);
  await processIncidentIntoSignals({ race, incident: inc3, storage, bus });

  const ev103 = await sse.nextMessage();
  assertEquals(ev103.id, "103");
  assertEquals(ev103.data.used, "PT11M0.5S");
  assertEquals((ev103.data.athlete as { bib: number }).bib, 2);

  await sse.close();
  await storage.close();
});

Deno.test("GET /live/:id streams cross-process storage.watchRace updates without LiveEventBus (SqliteStorage & DenoKvStorage)", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    // 1. SqliteStorage watchRace wakeup path (simulates separate CLI writer + HTTP server)
    {
      const dbPath = `${tempDir}/race.sqlite`;
      const serverStorage = new SqliteStorage(dbPath, { watchIntervalMs: 30 });
      const cliWriterStorage = new SqliteStorage(dbPath);

      const { race } = await ingestEqMetadata({
        eventId: 79991,
        raceId: "01m9k487sr3tr2vw2cdp57j233",
        storage: cliWriterStorage,
        client: makeMockClient(),
      });

      const app = createNanotimeApi(serverStorage, new LiveEventBus());
      const res = await app.request(`/live/${race.id}`);
      assertEquals(res.status, 200);
      assertExists(res.body);

      const sse = createSseReader(res.body);

      // Give watchRace a moment to establish initial cursor before CLI write
      await new Promise((r) => setTimeout(r, 60));

      const inc = makeBmIncident({
        id: 201,
        serial: 876200564,
        incidentNumber: 20,
        tag: 2001,
        code: 248,
        eTime: "11:15:30.000",
        zDateTime: "2025-12-13 11:15:30",
      });
      await cliWriterStorage.saveIncident(inc);
      // Notice NO bus passed — simulates separate CLI process writing to SQLite!
      await processIncidentIntoSignals({
        race,
        incident: inc,
        storage: cliWriterStorage,
      });

      const msg = await sse.nextMessage(3000);
      assertEquals(msg.id, "201");
      assertEquals(msg.data.used, "PT15M");

      await sse.close();
      await cliWriterStorage.close();
      await serverStorage.close();
    }

    // 2. DenoKvStorage watchRace wakeup path
    {
      const kvPath = `${tempDir}/race.kv`;
      const serverStorage = await DenoKvStorage.open(kvPath);
      const { race } = await ingestEqMetadata({
        eventId: 79991,
        raceId: "01m9k487sr3tr2vw2cdp57j233",
        storage: serverStorage,
        client: makeMockClient(),
      });

      const app = createNanotimeApi(serverStorage, new LiveEventBus());
      const res = await app.request(`/live/${race.id}`);
      assertEquals(res.status, 200);
      assertExists(res.body);

      const sse = createSseReader(res.body);

      // Give kv.watch a moment to emit and skip its initial snapshot
      await new Promise((r) => setTimeout(r, 80));

      const inc = makeBmIncident({
        id: 301,
        serial: 876200564,
        incidentNumber: 30,
        tag: 2002,
        code: 248,
        eTime: "11:11:30.250",
        zDateTime: "2025-12-13 11:11:30",
      });
      await serverStorage.saveIncident(inc);
      // Notice NO bus passed — triggers Deno KV watchRace wakeup!
      await processIncidentIntoSignals({
        race,
        incident: inc,
        storage: serverStorage,
      });

      const msg = await sse.nextMessage(3000);
      assertEquals(msg.id, "301");
      assertEquals(msg.data.used, "PT10M30.25S");

      await sse.close();
      await serverStorage.close();
    }
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("Multi-day raceCalendarDates, GET /live/:id/sim, /times/:raceid NDJSON, /emits, /athletes, /race, /org", async () => {
  const storage = new InMemoryStorage();
  const org: Org = {
    id: "org-1",
    name: "Kvaløysletta Skilag",
    country: "NO",
    adm1: "Troms",
    adm2: "Tromsø",
    venues: [{ id: "v-1", name: "Storelva Skistadion" }],
  };
  await storage.saveOrg(org);

  const fixture = makeMockEqFixture();
  fixture.event.ForsteStart = "2025-12-13T11:00:00";
  fixture.event.StoppTid = "2025-12-14T16:00:00";

  const { race } = await ingestEqMetadata({
    eventId: 85443,
    raceId: "race-multiday",
    storage,
    client: makeMockClient(fixture),
  });

  assertEquals(raceCalendarDates(race), [
    { year: 2025, month: 12, day: 13 },
    { year: 2025, month: 12, day: 14 },
  ]);

  // Day 2 BM incident!
  const day2Inc = makeBmIncident({
    id: 401,
    serial: 876200564,
    incidentNumber: 40,
    tag: 2001,
    code: 248,
    eTime: "12:00:30.000",
    zDateTime: "2025-12-14 12:00:30",
  });
  await storage.saveIncident(day2Inc);
  await processIncidentIntoSignals({ race, incident: day2Inc, storage });

  const app = createNanotimeApi(storage);

  // /live/:id/sim?sleep=0 includes day 2 event
  const simRes = await app.request(`/live/${race.id}/sim?sleep=0`);
  assertEquals(simRes.status, 200);
  const simText = await simRes.text();
  assert(simText.includes("id: 401"), `Expected day 2 SSE in: ${simText}`);

  // /emits/:raceid/:serial includes day 2 emit
  const emitsRes = await app.request(`/emits/${race.id}/876200564`);
  assertEquals(emitsRes.status, 200);
  const emitsText = await emitsRes.text();
  assert(emitsText.includes("!401\tY876200564"));

  // /times/:raceid NDJSON matches t0-result.ts expectations
  const timesRes = await app.request(`/times/${race.id}`);
  assertEquals(timesRes.status, 200);
  const timesLines = (await timesRes.text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assertEquals(timesLines.length, 3);
  const row1 = timesLines.find((r) => r.id === "501");
  assertExists(row1);
  assertEquals(row1.athlete, "501");
  assertEquals(row1.used, "PT25H");
  assert(Array.isArray(row1.passes));
  assert(Array.isArray(row1.times));
  assertEquals(row1.passes[1].role, "finish");
  assertEquals(row1.passes[1].elapsed, "PT25H");

  // Single athlete filter /times/:raceid/:athleteid
  const singleRes = await app.request(`/times/${race.id}/502`);
  assertEquals(singleRes.status, 200);
  const singleLine = JSON.parse((await singleRes.text()).trim());
  assertEquals(singleLine.id, "502");
  assertEquals(singleLine.used, null);

  // /org/:id, /race/:id, /race/list, /athletes/:raceid
  const orgRes = await app.request("/org/org-1");
  assertEquals(orgRes.status, 200);
  assertEquals((await orgRes.json()).org.name, "Kvaløysletta Skilag");

  const raceRes = await app.request(`/race/${race.id}`);
  assertEquals(raceRes.status, 200);
  assertEquals((await raceRes.json()).race.id, race.id);

  const listRes = await app.request("/race/list");
  assertEquals(listRes.status, 200);
  const listLines = (await listRes.text()).trim().split("\n");
  assertEquals(listLines.length, 1);

  const athRes = await app.request(`/athletes/${race.id}`);
  assertEquals(athRes.status, 200);
  const athLines = (await athRes.text()).trim().split("\n");
  assertEquals(athLines.length, 3);

  await storage.close();
});

Deno.test("computePlannedStartNs resolves midnight-crossing multi-day startplanned and computeAthleteResult keeps Mål pass when intermediate pass occurs post-finish", () => {
  const fixture = makeMockEqFixture();
  fixture.event.ForsteStart = "2025-12-13T23:50:00";
  fixture.event.StoppTid = "2025-12-14T02:00:00";
  const race = raceFromEqEvent(fixture.event, "midnight-race");

  const nightAthlete = {
    id: "night-1",
    bib: 10,
    gn: "Night",
    fn: "Runner",
    gender: "m",
    group: "10 km",
    cat: "Menn senior",
    startplanned: "00:05:00",
    tags: ["3001"],
  };

  assertEquals(
    computePlannedStartNs(race, nightAthlete),
    Temporal.ZonedDateTime.from("2025-12-14T00:05:00+01:00[Europe/Oslo]")
      .epochNanoseconds,
  );

  // Also test full ISO datetime startplanned
  assertEquals(
    computePlannedStartNs(race, {
      ...nightAthlete,
      startplanned: "2025-12-14T00:05:00",
    }),
    Temporal.ZonedDateTime.from("2025-12-14T00:05:00+01:00[Europe/Oslo]")
      .epochNanoseconds,
  );

  // Missed intermediate Forvarsel before Mål, then crossed Mål at 00:15:00,
  // then re-passed Forvarsel after finishing at 00:16:00
  const goalNs = Temporal.ZonedDateTime.from(
    "2025-12-14T00:15:00+01:00[Europe/Oslo]",
  ).epochNanoseconds;
  const postGoalForvarselNs = Temporal.ZonedDateTime.from(
    "2025-12-14T00:16:00+01:00[Europe/Oslo]",
  ).epochNanoseconds;

  const result = computeAthleteResult({
    race,
    athlete: nightAthlete,
    signals: [
      {
        raceId: race.id,
        timer: "876200564",
        tag: "3001",
        ns: goalNs,
        seq: 1n,
      },
      {
        raceId: race.id,
        timer: "876300012",
        tag: "3001",
        ns: postGoalForvarselNs,
        seq: 2n,
      },
    ],
  });

  assertEquals(result.status, "FIN");
  assertEquals(result.usedDurationIso, "PT10M");
  assertEquals(result.passes.length, 2);
  assertEquals(result.passes[0].name, "Forvarsel");
  assertEquals(result.passes[0].elapsedIso, null);
  assertEquals(result.passes[1].name, "Mål");
  assertEquals(result.passes[1].elapsedIso, "PT10M");
  assertEquals(result.passes[1].ns, goalNs);
});

Deno.test("Static check: portable EQ metadata & timing modules have zero @hono/hono, Deno.*, node:*, or Date.now coupling", async () => {
  const files = [
    "./ingest/eq/race_from_eq.ts",
    "./ingest/eq/metadata_ingest.ts",
    "./timing/live_bus.ts",
    "./timing/engine.ts",
  ];
  for (const file of files) {
    const src = await Deno.readTextFile(file);
    assertEquals(
      /@hono\/hono|Deno\.|node:|Date\.now/.test(src),
      false,
      `Forbidden runtime coupling found in ${file}`,
    );
    // Ensure HARD INVARIANT: never read EQ timing/result fields in metadata_ingest/race_from_eq
    if (file.includes("ingest/eq/")) {
      const codeOnly = src
        .split("\n")
        .filter((l) => !l.trim().startsWith("//"))
        .join("\n");
      for (
        const forbidden of [
          "BekreftetTid",
          "MalTid",
          "TidFormatert",
          "Passeringer",
          "Resultat",
        ]
      ) {
        assertEquals(
          codeOnly.includes(forbidden),
          false,
          `Forbidden EQ result field ${forbidden} referenced in ${file}`,
        );
      }
      assertMatch(src, /Temporal\./);
    }
  }
});
