import "../helpers/temporal_polyfill.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Hono } from "hono";
import { RaceStateMachine, type RaceMachineFetchers } from "../../app/timing/race_machine.ts";
import { pollRaceTimingOnce } from "../ingest/emit/sync_race.ts";
import { SqliteStorage } from "../storage/sqlite.ts";
import type { EmitIncident, EmitIncidentApiV1 } from "../ingest/emit/types.ts";
import type { EmitStation, Race, Starter } from "../types.ts";
import {
  createSignalChunkNdjsonHandler,
  createSignalChunksHandler,
  getCachedRaceDualChunks,
  invalidateDualChunkCache,
} from "./signal_chunks_handler.ts";

const serial = 876200543;
const station: EmitStation = { id: String(serial), serial, type: "emit", role: "finish", code: 248, via: "https://api.emit.se/v1" };
function makeRace(): Race {
  const day = Temporal.Now.zonedDateTimeISO("Europe/Oslo").startOfDay();
  return {
    id: "live_manifest_test", name: "Live manifest regression", public: true,
    where: { venue: { name: "Test venue" } }, orgs: [], categories: [],
    active: { from: day, until: day.add({ days: 1 }), timeZone: "Europe/Oslo" },
    timers: [station], groups: [{ name: "5km", timers: [{ name: "Finish", role: "finish", ids: [String(serial)] }] }],
  };
}

test("upcoming races replay pre-race tag edits through the same API as live races", async () => {
  const storage = new SqliteStorage(":memory:");
  try {
    const race = makeRace();
    race.active.from = Temporal.Now.zonedDateTimeISO("Europe/Oslo").startOfDay().add({ days: 1 });
    race.active.until = race.active.from.add({ days: 1 });
    const athlete: Starter = { id: "pre-race-starter", bib: 2, gn: "Test", fn: "Skier",
      gender: "f", cat: "Senior", group: "5km", tags: [], startplanned: "09:15:00" };
    await storage.saveRace(race);
    await storage.saveRaceAthlete(race.id, athlete);
    const ns = Temporal.Now.instant().epochNanoseconds;
    await storage.saveRaceEvent(race.id, { v: 0, id: "reused-tag", op: "tag", src: "operator",
      ns, athleteId: athlete.id, add: ["0xBEEF"] });

    const api = new Hono();
    api.get("/race/:id/chunks", createSignalChunksHandler(storage));
    api.get("/race/:id/signal/:name", createSignalChunkNdjsonHandler(storage));
    let cacheControl: string | null = null;
    let chunkRequests = 0;
    const fetchers: RaceMachineFetchers = {
      fetchChunkManifest: async (id, after) => {
        const res = await api.request(`/race/${id}/chunks?after=${after}`);
        assert.equal(res.status, 200);
        cacheControl = res.headers.get("cache-control");
        return res.json();
      },
      fetchSignalChunk: async (id, name) => {
        chunkRequests++;
        const res = await api.request(`/race/${id}/signal/${name}`);
        assert.equal(res.status, 200);
        return new Uint8Array(await res.arrayBuffer());
      },
    };
    const machine = new RaceStateMachine(race, [athlete]);
    assert.equal(machine.phase, "upcoming");
    assert.equal(await machine.syncOnce(fetchers), 1, "pre-race tag assignments must load on first visit");
    assert.equal(cacheControl, "no-store", "upcoming manifests must not hide newly saved edits behind a cached response");
    assert.equal(machine.hydrated, true);
    assert.equal(machine.connected, true);
    assert.deepEqual(machine.getAthlete(athlete.id)?.tags, ["0xBEEF"]);

    await storage.saveRaceEvent(race.id, { v: 0, id: "corrected-tag", op: "tag", src: "operator",
      ns: ns + 1n, athleteId: athlete.id, remove: ["0xBEEF"], add: ["0045678"] });
    assert.equal(await machine.syncOnce(fetchers), 1);
    assert.deepEqual(machine.getAthlete(athlete.id)?.tags, ["0045678"]);
    assert.equal(await machine.syncOnce(fetchers), 0);
    assert.equal(chunkRequests, 2, "unchanged chunks are not downloaded again");
    assert.equal(machine.signalLog.length, 2);
    assert.deepEqual((await storage.listRaceAthletes(race.id))[0].tags, [], "imported startlist remains unchanged");
  } finally { await storage.close(); }
});

test("already-open UI receives a newly polled finish in the same chunk sequence, without duplicate replay", async () => {
  const storage = new SqliteStorage(":memory:");
  try {
    const race = makeRace();
    const date = String(race.active.from).slice(0, 10);
    const start = Temporal.ZonedDateTime.from(String(race.active.from)).withPlainTime("12:00:00.013").epochNanoseconds;
    const athlete: Starter = { id: "bib566", bib: 566, gn: "Test", fn: "Athlete", gender: "m", cat: "Junior", group: "5km", tags: ["4082863", "4515433"], startplanned: "12:00:00", start };
    await storage.saveRace(race);
    await storage.saveRaceAthlete(race.id, athlete);
    // Unrelated signal gives the initial page a nonzero chunk cursor.
    const record = (id: number, tag: number, clock: string): EmitIncident => ({
      Id: id, UnitId: serial, MessageType: "TagPassMessage", IncidentNumber: id,
      TransponderNumber: tag, PostCode: 248, ServerTimeStamp: `${date}T${clock}`,
      OriginalMessage: `!${id}\tY${serial}\tBM\tE${clock}\tT00:24:16.000\tN${tag}\tC248\tO0\tM${id}\tz${date} ${clock}\t`,
    });
    let rows = [record(1, 999, "12:23:00.000")];
    const poll = () => pollRaceTimingOnce(storage, race, {
      transport: { fetchPage: async (url) => ({ Incidents: rows, NextRequest: url, NextSet: "" } as EmitIncidentApiV1) },
      maxPages: 1,
    });
    const api = new Hono();
    api.get("/race/:id/chunks", createSignalChunksHandler(storage));
    api.get("/race/:id/signal/:name", createSignalChunkNdjsonHandler(storage));
    const afterValues: number[] = [];
    let chunkRequests = 0;
    const fetchers: RaceMachineFetchers = {
      fetchChunkManifest: async (id, after) => {
        afterValues.push(after);
        const res = await api.request(`/race/${id}/chunks?after=${after}`);
        assert.equal(res.status, 200);
        return res.json();
      },
      fetchSignalChunk: async (id, name) => {
        chunkRequests++;
        const res = await api.request(`/race/${id}/signal/${name}`);
        assert.equal(res.status, 200);
        return new Uint8Array(await res.arrayBuffer());
      },
    };
    await poll();
    const machine = new RaceStateMachine(race, [athlete]);
    assert.equal(await machine.syncOnce(fetchers), 1);
    assert.equal(machine.lastChunkSeq, 1);
    assert.equal(machine.getResults().get(athlete.id)?.finish, null);

    rows = [...rows, record(2, 4515433, "12:24:16.153")];
    await poll();
    assert.equal((await storage.listRaceResults(race.id))[0].status, "FIN");
    assert.equal(await machine.syncOnce(fetchers), 1, "existing UI must receive the new finish without a reload");
    assert.equal(machine.lastChunkSeq, 1, "tail chunk grew without getting a new sequence");
    assert.equal(machine.getResults().get(athlete.id)?.status, "FIN");
    assert.equal(machine.getResults().get(athlete.id)?.used, "PT24M16.14S");
    assert.equal(machine.signalLog.length, 2);

    await poll();
    assert.equal(await machine.syncOnce(fetchers), 0);
    assert.equal(machine.signalLog.length, 2);
    assert.equal(chunkRequests, 2, "unchanged chunks should not be downloaded again");
    assert.deepEqual(afterValues, [0, 1, 1]);

    // A late-arriving earlier record changes an already-consumed chunk too.
    rows = [...rows, record(3, 998, "12:22:00.000")];
    await poll();
    assert.equal(await machine.syncOnce(fetchers), 1);
    assert.equal(machine.signalLog.length, 3);
    assert.equal(machine.getResults().get(athlete.id)?.used, "PT24M16.14S");
  } finally { await storage.close(); }
});

test("persisted immutable manifests still honor after sequence filtering", async () => {
  const storage = new SqliteStorage(":memory:");
  try {
    const race = makeRace();
    await storage.saveRace(race);
    await storage.appendRaceSignalChunk(race.id, { seq: 1, name: "000001-aaaaaaaaaaaa.nte0", lines: 1 });
    await storage.appendRaceSignalChunk(race.id, { seq: 2, name: "000002-bbbbbbbbbbbb.nte0", lines: 1 });
    const api = new Hono();
    api.get("/race/:id/chunks", createSignalChunksHandler(storage));
    const next = await (await api.request(`/race/${race.id}/chunks?after=1`)).json();
    assert.deepEqual(next.chunks.map((chunk: { seq: number }) => chunk.seq), [2]);
    const end = await (await api.request(`/race/${race.id}/chunks?after=2`)).json();
    assert.deepEqual(end.chunks, []);
  } finally { await storage.close(); }
});

test("per-request StorageBackend wrappers sharing cacheKey reuse resolved dual chunks and honor invalidation", async () => {
  const storage = new SqliteStorage(":memory:");
  try {
    const race = makeRace();
    await storage.saveRace(race);
    await storage.saveRaceTagSignal({
      raceId: race.id,
      timer: String(serial),
      code: 248,
      tag: "4515433",
      seq: 1n,
      ns: Temporal.ZonedDateTime.from("2026-12-20T12:24:16.153+01:00[Europe/Oslo]").epochNanoseconds,
    });

    const sharedDbHandle = {};
    let tagReads = 0;
    const makePerRequestWrapper = (): typeof storage =>
      new Proxy(storage, {
        get(target, prop, receiver) {
          if (prop === "cacheKey") return sharedDbHandle;
          if (prop === "listRaceTagSignals") {
            return async (raceId: string) => {
              tagReads += 1;
              return await target.listRaceTagSignals(raceId);
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });

    // Request 1 (/chunks) builds and caches resolved chunks under sharedDbHandle
    const req1 = makePerRequestWrapper();
    const built1 = await getCachedRaceDualChunks(race, req1, "nte0", "public");
    assert.equal(built1.length, 1);
    assert.equal(tagReads, 1);

    // Request 2 (/signal/000001-...nte0) uses a brand-new StorageBackend wrapper
    // with the same cacheKey -> hits resolved cache with 0 extra signal reads
    const req2 = makePerRequestWrapper();
    const built2 = await getCachedRaceDualChunks(race, req2, "nte0", "public");
    assert.equal(built2.length, 1);
    assert.equal(built2[0].signalName, built1[0].signalName);
    assert.equal(tagReads, 1);

    // Explicit invalidation clears the shared cacheKey entry
    invalidateDualChunkCache(req2, race.id);
    const req3 = makePerRequestWrapper();
    await getCachedRaceDualChunks(race, req3, "nte0", "public");
    assert.equal(tagReads, 2);
  } finally { await storage.close(); }
});
