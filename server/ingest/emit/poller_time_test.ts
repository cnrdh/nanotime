import "../../helpers/temporal_polyfill.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { InMemoryStorage } from "../../storage/memory.ts";
import { pollEmitIncidents, parseEmitCursorF, type EmitTransport } from "./poller.ts";
import { compactEmitMinDate, overlapEmitTimeUrl, raceEmitPollScope } from "./time_cursor.ts";
import type { EmitIncident, EmitIncidentApiV1 } from "./types.ts";
import { pollRaceTimingOnce } from "./sync_race.ts";
import { type R2BucketLike, type R2HttpMetadata, raceSnapshotKey } from "../../storage/r2_snapshots.ts";
import type { Race } from "../../types.ts";

const serial = 876200543;
const from = "2026-12-19";
const scope = raceEmitPollScope("race-a", from, from);
const row = (id: number, stamp = "2026-12-19T12:30:00", type = "TagPassMessage"): EmitIncident => ({
  Id: id, UnitId: serial, MessageType: type, IncidentNumber: id, PostCode: 248, ServerTimeStamp: stamp,
  OriginalMessage: type === "TagPassMessage"
    ? `!${id}\tY${serial}\tBM\tE${stamp.slice(11)}.123\tN0xA\tC248\tM${id}\tz${stamp.replace('T',' ')}\t`
    : `!${id}\tY${serial}\tBP\tF1-1 ${stamp.slice(11)}.456\tC248\tM${id}\tz${stamp.replace('T',' ')}\t`,
});
const page = (rows: EmitIncident[], next: string, cursor = ""): EmitIncidentApiV1 => ({
  Incidents: rows, NextRequest: next, NextSet: cursor, UnitStatus: {} as any,
});
/** Independent per-message cursors, mirroring Emit's tag/gate pagination. */
function feed(rows: EmitIncident[], requests: string[]): EmitTransport {
  return { async fetchPage(raw) {
    requests.push(raw);
    const url = new URL(raw), floor = url.searchParams.get("MinDate")!;
    assert.match(floor, /^\d{14}$/);
    const c = parseEmitCursorF(url.searchParams.get("f")) ?? { idMmin: 0, idPmin: 0, idRmin: 0 };
    const select = (type: string, low: number, cap: number, highName: string) => {
      const decoded = new URLSearchParams(url.searchParams.has("f") ? atob(url.searchParams.get("f")!) : "");
      const high = Number(decoded.get(highName) ?? Number.MAX_SAFE_INTEGER);
      return rows.filter(r => r.MessageType === type && r.Id >= low && r.Id <= high && compactEmitMinDate(r.ServerTimeStamp) >= floor)
        .sort((a,b) => a.Id-b.Id).slice(0,cap);
    };
    const tags = select("TagPassMessage", c.idMmin, 2500, "idMmax");
    const gates = select("PortMessage", c.idPmin, 100, "idPmax");
    const f = btoa(`idMmin=${tags.length ? tags.at(-1)!.Id+1 : c.idMmin}&idPmin=${gates.length ? gates.at(-1)!.Id+1 : c.idPmin}&idRmin=0`);
    url.searchParams.set("f", f);
    return page([...tags, ...gates], url.href, f);
  } };
}
const options = (storage: InMemoryStorage, transport: EmitTransport) => ({ serial, storage, transport, from,
  maxDate: from, once: true, checkpointScope: scope, saveCheckpoint: true, resumeFromCheckpoint: true, timeOverlapMs: 120_000 });

test("numeric dates, overlap, boundary seconds and midnight use server-local time", () => {
  assert.equal(compactEmitMinDate("2026-12-19"), "20261219000000");
  assert.equal(compactEmitMinDate("20261219144900"), "20261219144900");
  assert.equal(compactEmitMinDate("2026-12-19T14:49:00.999"), "20261219144900");
  assert.throws(() => compactEmitMinDate("20260230120000"));
  const u = overlapEmitTimeUrl(`https://api.emit.se/v1/incidents/${serial}?MinDate=20261218000000&f=old`, "20261219000100", 120000);
  assert.equal(new URL(u).searchParams.get("MinDate"), "20261218235900");
  assert.equal(new URL(u).searchParams.has("f"), false);
});

test("16,000 records survive page-limited restarts; later calls use only the overlap", async () => {
  const storage = new InMemoryStorage();
  const rows = Array.from({length:16000},(_,i)=>row(i+1, i<15990 ? "2026-12-19T10:00:00" : "2026-12-19T12:30:00"));
  const requests: string[] = [];
  const transport=feed(rows,requests);
  let stats;
  for(let i=0;i<10;i++) {
    stats=await pollEmitIncidents({...options(storage,transport),maxPages:2});
    if(stats.stoppedReason==="once_complete")break;
    assert.equal(new URL((await storage.getPollCheckpoint(serial,scope))!.nextRequest).searchParams.get("MinDate"),"20261219000000");
  }
  assert.equal(stats!.stoppedReason,"once_complete");
  assert.equal((await storage.listIncidentsOfDay({serial,year:2026,month:12,day:19})).length,16000);
  assert.equal(new URL((await storage.getPollCheckpoint(serial,scope))!.nextRequest).searchParams.get("MinDate"),"20261219122800");
  const repeat=await pollEmitIncidents(options(storage,transport));
  assert.equal(repeat.incidentsSeen,10);
  assert.equal(repeat.incidentsInserted,0);
  assert.equal(await storage.getPollCheckpoint(serial),null);
});

test("a late gate page cannot be skipped when tags already reach the latest time", async () => {
  const storage=new InMemoryStorage(),requests:string[]=[];
  const rows=[row(1000),...Array.from({length:250},(_,i)=>row(i+1,"2026-12-19T12:00:00","PortMessage"))];
  const transport=feed(rows,requests);
  for(let i=0;i<8;i++) {
    const s=await pollEmitIncidents({...options(storage,transport),maxPages:1});
    if(s.stoppedReason==="once_complete")break;
  }
  assert.equal((await storage.listIncidentsOfDay({serial,year:2026,month:12,day:19})).length,251);
  assert.equal(new URL((await storage.getPollCheckpoint(serial,scope))!.nextRequest).searchParams.get("MinDate"),"20261219122800");
});

test("overlap recovers delayed, lower-ID records and equal-second arrivals idempotently", async () => {
  const storage=new InMemoryStorage(),requests:string[]=[];
  const rows=[row(1000)],transport=feed(rows,requests);
  await pollEmitIncidents(options(storage,transport));
  rows.push(row(900,"2026-12-19T12:29:00"),row(1001),row(500,"2026-12-19T12:28:00","PortMessage"));
  const next=await pollEmitIncidents(options(storage,transport));
  assert.equal(next.incidentsInserted,3);
  assert.equal((await pollEmitIncidents(options(storage,transport))).incidentsInserted,0);
});

test("page processing and checkpoint write failures retry the same page", async () => {
  const storage=new InMemoryStorage(),requests:string[]=[];
  const transport=feed([row(1)],requests), opts=options(storage,transport);
  let processed=0;
  let stats=await pollEmitIncidents({...opts,onPage:()=>{throw Error("result failure")}});
  assert.equal(stats.stoppedReason,"error");
  assert.equal(await storage.getPollCheckpoint(serial,scope),null);
  const save=storage.savePollCheckpoint.bind(storage);let fail=true;
  storage.savePollCheckpoint=async(cp,key)=>{if(fail){fail=false;throw Error("disk full");}return save(cp,key)};
  stats=await pollEmitIncidents({...opts,once:false,maxPages:3,sleepFn:async()=>{},onIncident:()=>{processed++}});
  assert.equal(requests[0],requests[1]);
  assert.equal(requests[1],requests[2]);
  assert.equal(processed,2);
  assert.equal(stats.incidentsInserted,0);
  assert.equal(stats.errors,1);
});

test("malformed responses and aborts never advance a checkpoint", async () => {
  for(const transport of [
    {fetchPage:async()=>({NextRequest:'https://api.emit.se/bad'}) as any},
    {fetchPage:async()=>page([row(1)],'')},
  ]) {
    const storage=new InMemoryStorage();
    assert.equal((await pollEmitIncidents(options(storage,transport))).stoppedReason,"error");
    assert.equal(await storage.getPollCheckpoint(serial,scope),null);
  }
  const storage=new InMemoryStorage(), controller=new AbortController();
  const stats=await pollEmitIncidents({...options(storage,feed([row(1)],[])),signal:controller.signal,onIncident:()=>controller.abort()});
  assert.equal(stats.stoppedReason,"aborted");
  assert.equal(await storage.getPollCheckpoint(serial,scope),null);
});

const race:Race={id:"race-a",name:"Poll regression",active:{from:"2026-12-19T00:00:00+01:00[Europe/Oslo]",until:"2026-12-19T23:59:59+01:00[Europe/Oslo]",timeZone:"Europe/Oslo"},where:{venue:{name:"Test"}},orgs:[],groups:[],categories:[],timers:[{id:String(serial),type:"emit",serial,code:248,role:"finish",name:"Finish",via:"https://api.emit.se/v1"}]} as Race;

test("Fetch timing data resumes capped requests, isolates races and preserves string tags",async()=>{
  const storage=new InMemoryStorage();await storage.saveRace(race);
  const requests:string[]=[];const rows=[row(1),row(2)];const transport=feed(rows,requests);
  const first=await pollRaceTimingOnce(storage,race,{transport,maxPages:1});
  assert.equal(first.complete,false);assert.deepEqual(first.pendingSerials,[serial]);
  const second=await pollRaceTimingOnce(storage,race,{transport});
  assert.equal(second.complete,true);
  const signals=await storage.listRaceTagSignals(race.id);assert.equal(signals.length,2);assert.equal(typeof signals[0].ns,'bigint');assert.equal(typeof signals[0].tag,'string');
  assert.equal((await pollRaceTimingOnce(storage,race,{transport})).inserted,0);
  assert.deepEqual(await storage.listRaceTagSignals(race.id),signals);
  const otherRequest=requests.length;
  const other={...race,id:"race-b"};await storage.saveRace(other);
  await pollRaceTimingOnce(storage,other,{transport});
  assert.equal((await storage.listRaceTagSignals(other.id)).length,2);
  assert.equal(new URL(requests[otherRequest]).searchParams.get("MinDate"),"20261219000000");
});


test("a saturated unchanged page and incomplete gap recovery never acknowledge history", async () => {
  const storage = new InMemoryStorage();
  const saturated = {fetchPage: async (url: string) => page([row(1), row(2)], url)};
  const bad = await pollEmitIncidents({...options(storage, saturated), tagPassMessagePageSize: 2});
  assert.equal(bad.stoppedReason, "error");
  assert.equal(await storage.getPollCheckpoint(serial, scope), null);
  const requests: string[] = [];
  const transport: EmitTransport = { async fetchPage(url) {
    requests.push(url);
    const u = new URL(url), cursor = parseEmitCursorF(u.searchParams.get("f"));
    const decoded = u.searchParams.has("f") ? atob(u.searchParams.get("f")!) : "";
    if(decoded.includes("idMmax")) return page(cursor?.idMmin === 0 ? [row(1),row(2)] : [], url);
    if(cursor?.idMmin === 501) return page([],url);
    const next = new URL(url); const f=btoa("idMmin=501&idPmin=0&idRmin=0");next.searchParams.set("f",f);
    return page([row(400),row(500)],next.href,f);
  }};
  const first=await pollEmitIncidents({...options(storage,transport),tagPassMessagePageSize:2,maxTagPassGapPages:1});
  assert.equal(first.stoppedReason,"error");
  assert.equal(await storage.getPollCheckpoint(serial,scope),null);
  const second=await pollEmitIncidents({...options(storage,transport),tagPassMessagePageSize:2,maxTagPassGapPages:3});
  assert.equal(second.stoppedReason,"once_complete");
  assert.equal((await storage.listIncidentsOfDay({serial,year:2026,month:12,day:19})).length,4);
});

class MockR2Bucket implements R2BucketLike {
  store = new Map<
    string,
    { body: string; bytes: Uint8Array; httpMetadata?: R2HttpMetadata; etag: string }
  >();
  #seq = 0;

  async put(
    key: string,
    value: string | ArrayBuffer | ArrayBufferView | ReadableStream,
    options?: { httpMetadata?: R2HttpMetadata },
  ) {
    let bytes: Uint8Array;
    let body: string;
    if (typeof value === "string") {
      body = value;
      bytes = new TextEncoder().encode(value);
    } else if (value instanceof ArrayBuffer) {
      bytes = new Uint8Array(value.slice(0));
      body = new TextDecoder().decode(bytes);
    } else if (ArrayBuffer.isView(value)) {
      bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice();
      body = new TextDecoder().decode(bytes);
    } else {
      body = String(value);
      bytes = new TextEncoder().encode(body);
    }
    const etag = `"v${++this.#seq}"`;
    this.store.set(key, { body, bytes, httpMetadata: options?.httpMetadata, etag });
  }

  async get(key: string) {
    const entry = this.store.get(key);
    if (!entry) return null;
    return {
      body: null,
      httpEtag: entry.etag,
      httpMetadata: entry.httpMetadata,
      async text() {
        return entry.body;
      },
      async arrayBuffer() {
        return entry.bytes.buffer.slice(
          entry.bytes.byteOffset,
          entry.bytes.byteOffset + entry.bytes.byteLength,
        );
      },
    };
  }
}


test("failed public publication is repaired even when the next poll only sees duplicates",async()=>{
  const storage=new InMemoryStorage();await storage.saveRace(race);
  const bucket=new MockR2Bucket();const put=bucket.put.bind(bucket);let fail=true;
  bucket.put=async(...args)=>{if(fail)throw Error("R2 unavailable");return put(...args)};
  const transport=feed([row(1)],[]);
  await assert.rejects(()=>pollRaceTimingOnce(storage,race,{transport,r2:bucket}),/R2 unavailable/);
  assert.equal((await storage.getPollCheckpoint(serial,scope))?.publicationPending,true);
  assert.equal((await storage.listRaceTagSignals(race.id)).length,1);
  fail=false;
  const repaired=await pollRaceTimingOnce(storage,race,{transport,r2:bucket});
  assert.equal(repaired.complete,true);assert.equal(repaired.inserted,0);
  assert.equal((await storage.getPollCheckpoint(serial,scope))?.publicationPending,undefined);
  const meta=JSON.parse(await (await bucket.get(raceSnapshotKey(race.id,"meta")))!.text());
  assert.ok(meta.race.signalChunks?.length>0,"Full snapshot recovery republishes stored signals");
  assert.ok([...bucket.store.keys()].some(k=>k.includes('/signal/')));
  const count=(await storage.listRaceTagSignals(race.id)).length;
  await pollRaceTimingOnce(storage,race,{transport,r2:bucket});
  assert.equal((await storage.listRaceTagSignals(race.id)).length,count);
});
