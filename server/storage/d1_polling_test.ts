import "../helpers/temporal_polyfill.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { readdirSync, readFileSync } from "node:fs";
import { D1Storage } from "./d1.ts";
import { createMockD1Database } from "./testing/mock_d1.ts";
import { pollRaceTimingOnce } from "../ingest/emit/sync_race.ts";
import { compactEmitMinDate, raceEmitPollScope } from "../ingest/emit/time_cursor.ts";
import { parseEmitCursorF } from "../ingest/emit/poller.ts";
import type { EmitIncident, EmitUnitStatus } from "../ingest/emit/types.ts";
import type { Race } from "../types.ts";

const migrations = new URL("../migrations/", import.meta.url);
const schema = readdirSync(migrations).filter(f => f.endsWith(".sql")).sort().map(f => readFileSync(new URL(f, migrations), "utf8")).join("\n");
const serials = Array.from({ length: 10 }, (_, i) => 876200541 + i);
const race = {
  id: "poll-budget", name: "Polling budget regression", startType: "mass", groups: [], categories: [], orgs: [], where: { venue: { name: "Test" } },
  active: { from: "2026-12-20T09:00:00+01:00[Europe/Oslo]", until: "2026-12-20T23:59:59+01:00[Europe/Oslo]", timeZone: "Europe/Oslo" },
  timers: serials.map(serial => ({ id: String(serial), serial, type: "emit", code: 248, role: "finish", name: "Finish", via: "https://api.emit.se/v1" })),
} as Race;
const row = (serial: number, id: number, stamp: string): EmitIncident => ({
  UnitId: serial, Id: id, IncidentNumber: id, PostCode: 248, MessageType: "TagPassMessage", ServerTimeStamp: stamp,
  OriginalMessage: `!${id}\tY${serial}\tBM\tE${stamp.slice(11)}.123\tN0xA\tC248\tM${id}\tz${stamp.replace("T", " ")}\t`,
});

test("533 athletes and 25,000 signals catch up below the paid D1 limit; idle polls don't rewrite results", async () => {
  const mock = createMockD1Database(schema);
  try {
    const storage = new D1Storage(mock.db, { batchChunkSize: 200 });
    await storage.saveRace(race);
    await storage.saveRaceAthletes(race.id, Array.from({length: 533}, (_, i) => ({ id: String(i), bib: i + 1, gn: "Athlete", fn: String(i), gender: "m", cat: "M", tags: [i === 0 ? "10" : String(i)], startplanned: "09:00:00" })));
    const data = new Map(serials.map(serial => [serial, Array.from({length: 2500}, (_, i) => row(serial, 1000 + i, i < 2490 ? "2026-12-20T10:00:00" : "2026-12-20T12:30:00"))]));
    const urls: string[] = [];
    const transport = { async fetchPage(raw: string) {
      urls.push(raw);
      const url = new URL(raw), serial = Number(url.pathname.split("/").at(-1));
      const floor = url.searchParams.get("MinDate")!;
      assert.match(floor, /^\d{14}$/);
      const cursor = parseEmitCursorF(url.searchParams.get("f"));
      const bounds = new URLSearchParams(url.searchParams.has("f") ? atob(url.searchParams.get("f")!) : "");
      const max = bounds.has("idMmax") ? Number(bounds.get("idMmax")) : Infinity;
      const rows = data.get(serial)!.filter(r => r.Id >= (cursor?.idMmin ?? 0) && r.Id <= max && compactEmitMinDate(r.ServerTimeStamp) >= floor).slice(0, 2500);
      const f = btoa(`idMmin=${rows.length ? rows.at(-1)!.Id + 1 : cursor?.idMmin ?? 0}&idPmin=0&idRmin=0`);
      url.searchParams.set("f", f);
      return { Incidents: rows, NextRequest: url.href, NextSet: f, UnitStatus: {} as EmitUnitStatus };
    }};
    const bucket = new TestBucket();
    const poll = async () => {
      mock.metrics.calls = 0; mock.metrics.limit = 1000;
      const summary = await pollRaceTimingOnce(storage, race, { transport, maxPages: 1, r2: bucket });
      assert.deepEqual(summary.errors, []);
      assert.ok(mock.metrics.calls < 1000);
      console.log(JSON.stringify({case:"D1 poll budget", calls:mock.metrics.calls, fetched:summary.fetched, inserted:summary.inserted, complete:summary.complete}));
      return summary;
    };
    const first = await poll();
    assert.equal(first.signalsInserted, 25_000);
    assert.equal(first.complete, false);
    assert.equal((await poll()).complete, true);
    const writes = mock.metrics.resultWrites;
    const publications = bucket.writes;
    const checkpointWrites = mock.metrics.checkpointWrites;
    const idle = await poll();
    assert.equal(idle.fetched, 0, "idle polls use the durable continuation, without rereading history");
    assert.equal(idle.inserted, 0);
    assert.equal(bucket.writes, publications, "idle polls must not rewrite R2 snapshots");
    assert.equal(mock.metrics.resultWrites, writes, "idle polls must not rewrite any result");
    assert.equal(mock.metrics.checkpointWrites, checkpointWrites, "idle polls must not rewrite checkpoints or dirty flags");
    assert.deepEqual(urls.slice(-10), urls.slice(-20, -10), "idle poll keeps the exact continuation URL");
    assert.ok(urls.slice(-10).every(u => new URL(u).searchParams.get("MinDate") === "20261220000000"));
    for (const serial of serials) data.get(serial)!.push(row(serial, 5000, "2026-12-20T12:29:00"));
    const late = await poll();
    assert.equal(late.signalsInserted, 10, "new records delivered by NextRequest are retained even with older incident timestamps");
    assert.equal((await poll()).signalsInserted, 0);
    assert.equal((await poll()).signalsInserted, 0);
    mock.metrics.limit = Infinity;
    assert.equal((await storage.listRaceTagSignals(race.id)).length, 25_010);
    const cursor = await storage.getRaceSignalCursor(race.id);
    const signals = await storage.listRaceTagSignals(race.id);
    await storage.saveRaceTagSignals(signals.map(s => ({...s, raceId:race.id})));
    assert.equal(await storage.getRaceSignalCursor(race.id), cursor, "duplicate batches don't bump the cursor");
    assert.equal(typeof signals[0].ns, "bigint");
    assert.equal(signals[0].tag, "10");
    const hex = {...signals[0], raceId:race.id, tag:"0xBEEF", id:"hex-tag"};
    await storage.saveRaceTagSignals([hex]);
    assert.equal((await storage.listRaceTagSignals(race.id, "0xBEEF"))[0].tag, "0xBEEF");
    assert.equal((await storage.listRaceTagSignals(race.id, "0xBEEF"))[0].ns, hex.ns);
  } finally { mock.close(); }
});

test("an Emit fetch failure does not dirty idle stations or repeat another station's completed work", async () => {
  const mock = createMockD1Database(schema);
  try {
    const storage = new D1Storage(mock.db, {batchChunkSize:200});
    const two = {...race, timers:race.timers.slice(0,2)};
    await storage.saveRace(two);
    let fail = false, addRow = false;
    const transport = {async fetchPage(url:string) {
      const serial = Number(new URL(url).pathname.split("/").at(-1));
      if (fail && serial === serials[1]) throw Error("one receiver offline");
      return {Incidents: addRow && serial === serials[0] ? [row(serial, 1, "2026-12-20T12:30:00")] : [], NextRequest:url,NextSet:"",UnitStatus:{} as EmitUnitStatus};
    }};
    const bucket = new TestBucket();
    await pollRaceTimingOnce(storage,two,{transport,r2:bucket});
    const before = mock.metrics.checkpointWrites;
    fail = true;
    assert.equal((await pollRaceTimingOnce(storage,two,{transport,r2:bucket})).complete,false);
    assert.equal(mock.metrics.checkpointWrites,before,"fetch failure alone causes zero checkpoint writes");
    addRow = true;
    assert.equal((await pollRaceTimingOnce(storage,two,{transport,r2:bucket})).signalsInserted,1);
    const scope = raceEmitPollScope(race.id,"2026-12-20","2026-12-20");
    for (const serial of serials.slice(0,2)) assert.equal((await storage.getPollCheckpoint(serial,scope))?.resultsPending,undefined);
    const publications = bucket.writes, resultWrites = mock.metrics.resultWrites, checkpoints = mock.metrics.checkpointWrites;
    addRow = false; fail = false;
    await pollRaceTimingOnce(storage,two,{transport,r2:bucket});
    assert.equal(bucket.writes,publications);assert.equal(mock.metrics.resultWrites,resultWrites);assert.equal(mock.metrics.checkpointWrites,checkpoints);
  } finally {mock.close();}
});

test("interrupted signal batch retries its page after raw incident insertion, without losing signals", async () => {
  const mock = createMockD1Database(schema);
  try {
    const storage = new D1Storage(mock.db, {batchChunkSize:200});
    const one = {...race, timers:[race.timers[0]]};
    await storage.saveRace(one);
    const urls: string[] = [];
    const transport = { async fetchPage(url: string) { urls.push(url); return { Incidents:[row(serials[0],1,"2026-12-20T12:30:00")], NextRequest:url, NextSet:"", UnitStatus:{} as EmitUnitStatus }; } };
    mock.metrics.failOnTagBatch = true;
    assert.equal((await pollRaceTimingOnce(storage, one, {transport})).complete, false);
    const scope = raceEmitPollScope(race.id,"2026-12-20","2026-12-20");
    assert.equal((await storage.getPollCheckpoint(serials[0],scope))?.resultsPending,true);
    const recovered = await pollRaceTimingOnce(storage,one,{transport});
    assert.equal(recovered.complete,true);
    assert.equal(recovered.inserted,0);
    assert.equal(recovered.signalsInserted,1);
    assert.equal(urls[1], urls[0]);
    assert.equal((await storage.listRaceTagSignals(race.id)).length,1);
    assert.equal((await storage.getPollCheckpoint(serials[0],scope))?.resultsPending,undefined);
  } finally { mock.close(); }
});

class TestBucket {
  store = new Map<string, {bytes: Uint8Array; httpMetadata?: any}>();
  writes = 0;
  async put(key: string, value: string | ArrayBuffer | ArrayBufferView | ReadableStream, options?: any) {
    const bytes = typeof value === "string" ? new TextEncoder().encode(value)
      : ArrayBuffer.isView(value) ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice()
      : value instanceof ArrayBuffer ? new Uint8Array(value) : new Uint8Array(await new Response(value).arrayBuffer());
    this.store.set(key,{bytes,httpMetadata:options?.httpMetadata}); this.writes++;
  }
  async get(key: string) {
    const entry = this.store.get(key);
    return entry ? {body:null,httpMetadata:entry.httpMetadata,httpEtag:'"test"',
      text:async()=>new TextDecoder().decode(entry.bytes),arrayBuffer:async()=>entry.bytes.slice().buffer} : null;
  }
}
