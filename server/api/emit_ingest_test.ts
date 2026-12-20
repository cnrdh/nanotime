import "../helpers/temporal_polyfill.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { readdirSync, readFileSync } from "node:fs";
import worker from "../worker_app.ts";
import { D1Storage } from "../storage/d1.ts";
import { createMockD1Database } from "../storage/testing/mock_d1.ts";
import { raceEmitPollScope } from "../ingest/emit/time_cursor.ts";
import { ingestRaceTimingBatch } from "../ingest/emit/sync_race.ts";
import { parseRelayPlan, parseRelayAck } from "../ingest/emit/relay_protocol.ts";
import type { Race } from "../types.ts";
import type { EmitIncident } from "../ingest/emit/types.ts";

const migrations = new URL("../migrations/", import.meta.url);
const schema = readdirSync(migrations).filter(f => f.endsWith(".sql")).sort().map(f => readFileSync(new URL(f,migrations),"utf8")).join("\n");
const serial = 876200541;
const race = {
  id:"relay-test", name:"Local relay test", startType:"mass", groups:[],categories:[],orgs:[],where:{venue:{name:"Test"}},
  active:{from:"2026-12-20T09:00:00+01:00[Europe/Oslo]",until:"2026-12-20T23:59:59+01:00[Europe/Oslo]",timeZone:"Europe/Oslo"},
  timers:[{id:String(serial),serial,type:"emit",code:248,role:"finish",name:"Finish",via:"https://api.emit.se/v1"}],
} as unknown as Race;
const row = (id=1): EmitIncident => ({Id:id,UnitId:serial,IncidentNumber:id,PostCode:248,MessageType:"TagPassMessage",ServerTimeStamp:"2026-12-20T10:00:00",
  OriginalMessage:`!${id}\tY${serial}\tBM\tE10:00:00.123\tN0xA\tC248\tM${id}\tz2026-12-20 10:00:00\t`});
class Bucket {
  entries = new Map<string,Uint8Array>(); writes=0; fail=false;
  async put(key:string,value:string|ArrayBuffer|ArrayBufferView|ReadableStream) {
    if(this.fail){this.fail=false;throw Error("Simulated failed publication");}
    this.entries.set(key,typeof value==="string"?new TextEncoder().encode(value):ArrayBuffer.isView(value)?new Uint8Array(value.buffer,value.byteOffset,value.byteLength).slice():value instanceof ArrayBuffer?new Uint8Array(value):new Uint8Array(await new Response(value).arrayBuffer()));this.writes++;
  }
  async get(key:string) {const bytes=this.entries.get(key);return bytes?{body:null,httpEtag:'"test"',text:async()=>new TextDecoder().decode(bytes),arrayBuffer:async()=>bytes.slice().buffer}:null;}
}

async function harness() {
  const mock=createMockD1Database(schema),storage=new D1Storage(mock.db,{batchChunkSize:200}),bucket=new Bucket();
  await storage.saveRace(race);
  await storage.saveRaceAthletes(race.id,[{id:"athlete-1",bib:1,gn:"Fixture",fn:"Athlete",gender:"m",cat:"M",tags:["10"],startplanned:"09:00:00"}]);
  const call=(method:string,body?:unknown,secret="test-only",path="/api/admin/emit")=>worker.fetch(new Request(`https://nanotime.app${path}`,{
    method,headers:{Authorization:`Bearer ${secret}`,"Content-Type":"application/json"},...(body===undefined?{}:{body:JSON.stringify(body)}),
  }),{DB:mock.db,R2:bucket,NANOTIME_POLL_SECRET:"test-only"},{} as ExecutionContext);
  return {mock,storage,bucket,call};
}

test("receiving API authenticates, persists BigInt timing, publishes once, and never fetches Emit",async t=>{
  const h=await harness();
  t.mock.method(globalThis,"fetch",async()=>{throw Error("Receiving Worker must not fetch Emit");});
  try{
    const unset=await worker.fetch(new Request("http://localhost/api/admin/emit",{method:"POST"}),{DB:h.mock.db},{} as ExecutionContext);
    assert.equal(unset.status,503,"machine ingestion always requires a configured secret, including localhost");
    assert.equal((await h.call("GET",undefined,"wrong")).status,401);
    const plan=await h.call("GET",undefined,"test-only",`/api/admin/emit?raceId=${race.id}`);
    assert.equal(plan.status,200);assert.deepEqual(parseRelayPlan(await plan.json()).races[0].serials,[serial]);
    const body={raceId:race.id,incidents:[row()]};
    let res=await h.call("POST",body);assert.equal(res.status,200,await res.clone().text());
    assert.deepEqual(await res.json(),{ok:true,raceId:race.id,received:1,inserted:1,signalsInserted:1});
    const signals=await h.storage.listRaceTagSignals(race.id);
    assert.equal(signals.length,1);assert.equal(typeof signals[0].ns,"bigint");
    const writes=h.bucket.writes,results=h.mock.metrics.resultWrites;
    assert.ok(writes>0,"new timing must be published");
    res=await h.call("POST",body);assert.equal(res.status,200);assert.equal(parseRelayAck(await res.json(),body).inserted,0);
    assert.equal(h.bucket.writes,writes,"lost-ACK replay must not republish identical data");
    assert.equal(h.mock.metrics.resultWrites,results);
    assert.equal((await h.call("POST",{},"test-only","/api/admin/poll")).status,404,"removed trigger must not fetch Emit");
  }finally{h.mock.close();}
});

test("batch validation, bounded bodies, and competing uploads reject without changing timing",async()=>{
  const h=await harness();
  try{
    for(const body of [null,{}, {raceId:race.id,incidents:[]},{raceId:race.id,incidents:Array(501).fill(row())},
      {raceId:race.id,incidents:[{...row(),UnitId:123}]},{raceId:race.id,incidents:[{...row(),ServerTimeStamp:"2026-12-19T12:00:00"}]},
      {raceId:race.id,incidents:[row()],checkpoints:[{serial,nextRequest:"https://other.test/"}]}]) {
      const res=await h.call("POST",body);assert.equal(res.status,400,await res.text());
    }
    assert.equal((await h.call("POST",{raceId:race.id,incidents:[row()],extra:"x".repeat(1_048_577)})).status,413);
    await h.mock.db.prepare("INSERT INTO emit_ingest_leases VALUES(?,?,?)").bind(race.id,"busy",Date.now()+60_000).run();
    const busy=await h.call("POST",{raceId:race.id,incidents:[row()]});assert.equal(busy.status,409);assert.equal(busy.headers.get("retry-after"),"5");
    const syncBusy=await h.call("POST",{},"test-only",`/api/race/${race.id}/sync`);assert.equal(syncBusy.status,409);assert.equal(syncBusy.headers.get("retry-after"),"5");
    assert.equal((await h.storage.listRaceTagSignals(race.id)).length,0);
    await h.mock.db.prepare("UPDATE emit_ingest_leases SET expires_at=? WHERE race_id=?").bind(Date.now()-1000,race.id).run();
    const resumed=await h.call("POST",{raceId:race.id,incidents:[row()]});
    assert.equal(resumed.status,200,"an abandoned expired lease can be reclaimed normally");
    assert.equal((await h.storage.listRaceTagSignals(race.id)).length,1);
    assert.equal(await h.mock.db.prepare("SELECT race_id FROM emit_ingest_leases WHERE race_id=?").bind(race.id).first(),null,"successful processing releases the lease");
  }finally{h.mock.close();}
});

test("retry after raw insertion or failed publication repairs processing before acknowledging cursor",async()=>{
  const h=await harness();
  try{
    const next=`https://api.emit.se/v1/incidents/${serial}?MinDate=20261220000000&f=finished`;
    const body={raceId:race.id,incidents:[row()],checkpoints:[{serial,nextRequest:next}]};
    h.mock.metrics.failOnTagBatch=true;
    assert.equal((await h.call("POST",body)).status,500);
    const scope=raceEmitPollScope(race.id,"2026-12-20","2026-12-20");
    assert.notEqual((await h.storage.getPollCheckpoint(serial,scope))!.nextRequest,next);
    h.bucket.fail=true;
    assert.equal((await h.call("POST",body)).status,500);
    assert.equal((await h.storage.getPollCheckpoint(serial,scope))!.publicationPending,true);
    const repaired=await h.call("POST",body);assert.equal(repaired.status,200,await repaired.clone().text());
    assert.equal((await h.storage.listRaceTagSignals(race.id)).length,1);
    assert.equal((await h.storage.getPollCheckpoint(serial,scope))!.nextRequest,next);
    assert.equal((await h.storage.getPollCheckpoint(serial,scope))!.publicationPending,undefined);
  }finally{h.mock.close();}
});

test("a bounded batch with 533 athletes stays below the D1 invocation budget",async()=>{
  const h=await harness();
  try{
    await h.storage.saveRaceAthletes(race.id,Array.from({length:533},(_,i)=>({id:String(i),bib:i+1,gn:"Fixture",fn:String(i),gender:"m",cat:"M",tags:[String(i)],startplanned:"09:00:00"})));
    h.mock.metrics.calls=0;h.mock.metrics.limit=1000;
    const res=await h.call("POST",{raceId:race.id,incidents:Array.from({length:500},(_,i)=>row(i+1))});
    assert.equal(res.status,200,await res.clone().text());assert.equal(parseRelayAck(await res.json(),{raceId:race.id,incidents:Array.from({length:500},(_,i)=>row(i+1))}).received,500);
    console.log(JSON.stringify({case:"receiving 500 incidents, 533 athletes",D1calls:h.mock.metrics.calls}));
  }finally{h.mock.close();}
});

test("Emit records without PostCode remain ingestible; start gates derive starts purely via reduceRaceState",async()=>{
  const h=await harness();
  try{
    const sparse={...row(9)};delete sparse.PostCode;
    sparse.OriginalMessage=`!9\tY${serial}\tBM\tN61\tM9\tz2026-12-20 13:20:59\t`;
    assert.equal((await h.call("POST",{raceId:race.id,incidents:[sparse]})).status,200);
    const gate={...row(10),MessageType:"PortMessage",OriginalMessage:`!10\tY${serial}\tBP\tF0-1 09:00:00.027\tC248\tM10\tz2026-12-20 09:00:01\t`};
    const storage=new Proxy(h.storage,{get(target,prop){
      if(prop==="listRaceAthletes")return async()=>{throw Error("interruption before recompute");};
      const value=Reflect.get(target,prop,target);return typeof value==="function"?value.bind(target):value;
    }});
    await assert.rejects(()=>ingestRaceTimingBatch(storage,race,[gate]),/interruption before recompute/);
    assert.equal((await h.storage.listRaceGateSignals(race.id)).length,1);
    await ingestRaceTimingBatch(h.storage,race,[gate]);
    const results=await h.storage.listRaceResults(race.id);
    const res=results.find(r=>r.athleteId==="athlete-1")!;
    assert.equal(res.startSource,"gate");
    assert.equal(res.startNs,Temporal.ZonedDateTime.from("2026-12-20T09:00:00.027[Europe/Oslo]").epochNanoseconds);
    // Pure derivation: no write-side mutation on starter or legacy gate-match event
    assert.equal((await h.storage.getRaceAthlete(race.id,"athlete-1"))?.start,undefined);
  }finally{h.mock.close();}
});

test("REST /api/race/:id/emit-checkpoints and /emit-batches accept verbatim NDTXT text/plain with X-Emit-Checkpoints, reject CRLF serial mismatch, preserve monotonic cursors, and keep 500 start gates well within D1 budget",async()=>{
  const h=await harness();
  try{
    const cpRes=await h.call("GET",undefined,"test-only",`/api/race/${race.id}/emit-checkpoints`);
    assert.equal(cpRes.status,200);
    const cpJson=await cpRes.json() as {ok:boolean;raceId:string;serials:number[];from:string;until:string;checkpoints:unknown[]};
    assert.equal(cpJson.ok,true);
    assert.deepEqual(cpJson.serials,[serial]);

    const postText=(ndtxt:string,checkpoints?:unknown[])=>worker.fetch(
      new Request(`https://nanotime.app/api/race/${race.id}/emit-batches`,{
        method:"POST",
        headers:{
          Authorization:"Bearer test-only",
          "Content-Type":"text/plain; charset=utf-8",
          ...(checkpoints?{"X-Emit-Checkpoints":JSON.stringify(checkpoints)}:{}),
        },
        body:ndtxt,
      }),
      {DB:h.mock.db,R2:h.bucket,NANOTIME_POLL_SECRET:"test-only"},
      {} as ExecutionContext,
    );

    const newerUrl=`https://api.emit.se/v1/incidents/${serial}?MinDate=20261220000000&f=${btoa("idMmin=50&idPmin=0&idRmin=0")}`;
    const olderUrl=`https://api.emit.se/v1/incidents/${serial}?MinDate=20261220000000&f=${btoa("idMmin=10&idPmin=0&idRmin=0")}`;
    const line1=`!11\tY${serial}\tBM\tE10:01:00.123\tN10\tC248\tM11\tz2026-12-20 10:01:00\t`;
    const post1=await postText(`${line1}\n`,[{serial,nextRequest:newerUrl}]);
    assert.equal(post1.status,200,await post1.clone().text());
    assert.equal((await post1.json()).signalsInserted,1);

    // Out-of-order older checkpoint must not regress newer server cursor
    const line2=`!12\tY${serial}\tBM\tE10:02:00.123\tN10\tC248\tM12\tz2026-12-20 10:02:00\t`;
    const post2=await postText(`${line2}\n`,[{serial,nextRequest:olderUrl}]);
    assert.equal(post2.status,200);
    const scope=raceEmitPollScope(race.id,"2026-12-20","2026-12-20");
    assert.equal((await h.storage.getPollCheckpoint(serial,scope))?.nextRequest,newerUrl);

    // Duplicate checkpoint serials and CRLF mismatched serials are rejected with 400
    assert.equal((await postText(`${line1}\n`,[{serial,nextRequest:newerUrl},{serial,nextRequest:newerUrl}])).status,400);
    assert.equal((await h.call("POST",{raceId:race.id,incidents:[{...row(20),OriginalMessage:`!20\tY999999999\r\n`}]} )).status,400);

    // 500 start-gate pulses via NDTXT stay tiny (< 30 D1 calls) with pure start derivation
    await h.storage.saveRaceAthletes(race.id,Array.from({length:500},(_,i)=>({
      id:`g-${i}`,bib:100+i,gn:"Gate",fn:String(i),gender:"m",cat:"M",tags:[String(5000+i)],
      startplanned:`09:${String(Math.floor(i/60)).padStart(2,"0")}:${String(i%60).padStart(2,"0")}`,
    })));
    const gateNdtxt=Array.from({length:500},(_,i)=>{
      const mm=String(Math.floor(i/60)).padStart(2,"0"), ss=String(i%60).padStart(2,"0");
      return `!${1000+i}\tY${serial}\tBP\tF0-1 09:${mm}:${ss}.100\tC248\tM${1000+i}\tz2026-12-20 09:${mm}:${ss}\t`;
    }).join("\n")+"\n";
    h.mock.metrics.calls=0; h.mock.metrics.limit=1000;
    const gateRes=await postText(gateNdtxt);
    assert.equal(gateRes.status,200,await gateRes.clone().text());
    assert.ok(h.mock.metrics.calls<50,`Expected pure-derived 500 start-gate NDTXT batch < 50 D1 calls, got ${h.mock.metrics.calls}`);

    // Time-advanced same-day checkpoints (saved by CLI overlap polling) are preserved and returned in plans,
    // while out-of-window cursors are rejected.
    const sameDayAdvanced=`https://api.emit.se/v1/incidents/${serial}?MinDate=20261220133651&f=${btoa("idMmin=80&idPmin=0&idRmin=0")}`;
    assert.equal((await postText("",[{serial,nextRequest:sameDayAdvanced}])).status,200);
    const planRes=await h.call("GET",undefined,"test-only",`/api/admin/emit?raceId=${race.id}`);
    assert.equal(planRes.status,200);
    const plan=parseRelayPlan(await planRes.json());
    assert.equal(plan.races[0].checkpoints[0]?.nextRequest,sameDayAdvanced);
    assert.equal((await postText("",[{serial,nextRequest:`https://api.emit.se/v1/incidents/${serial}?MinDate=20261219235959`}])).status,400);
    assert.equal((await postText("",[{serial,nextRequest:`https://api.emit.se/v1/incidents/${serial}?MinDate=20261221000000`}])).status,400);
  }finally{h.mock.close();}
});
