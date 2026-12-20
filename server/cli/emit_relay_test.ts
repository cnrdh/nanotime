import "../helpers/temporal_polyfill.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEmitRelayArgs, runEmitRelay } from "./emit_relay.ts";
import { EmitRelayStore } from "./emit_relay_store.ts";
import { pollEmitIncidents } from "../ingest/emit/poller.ts";
import type { EmitIncident, EmitIncidentApiV1 } from "../ingest/emit/types.ts";
import type { EmitRelayRace } from "../ingest/emit/relay_protocol.ts";

const serial=876200541, target="https://nanotime.app/api/admin/emit";
const race:EmitRelayRace={raceId:"relay-race",name:"Relay fixture",from:"2026-12-20",until:"2026-12-20",serials:[serial],checkpoints:[]};
const row=(id:number):EmitIncident=>({UnitId:serial,Id:id,IncidentNumber:id,PostCode:248,MessageType:"TagPassMessage",ServerTimeStamp:"2026-12-20T12:00:00",OriginalMessage:`!${id}\tY${serial}\tBM\tE12:00:00.123\tN0xA\tC248\tM${id}\tz2026-12-20 12:00:00\t`});
const initial=`https://api.emit.se/v1/incidents/${serial}?MinDate=20261220000000`,next=`${initial}&f=tail`;

test("local Emit GET, bounded POST, lost acknowledgement, restart and idle without uploads",async()=>{
  const dir=mkdtempSync(join(tmpdir(),"emit-relay-test-")),state=join(dir,"queue.db");
  let lost=true,postCount=0;const accepted=new Set<number>(),emitUrls:string[]=[],batches:number[]=[];
  const cfg={...parseEmitRelayArgs(["--race-id",race.raceId,"--state",state,"--once"],{}),secret:"test-only"};
  const fetcher:typeof fetch=async(input,init)=>{
    const url=String(input);assert.ok(url.startsWith(target));assert.equal((init?.headers as Record<string,string>).Authorization,"Bearer test-only");
    if(init?.method!=="POST") return Response.json({ok:true,races:[race]});
    postCount++;const body=JSON.parse(init.body as string);batches.push(body.incidents.length);let inserted=0;
    for(const r of body.incidents){if(!accepted.has(r.Id)){accepted.add(r.Id);inserted++;}}
    if(lost){lost=false;throw Error("connection lost after server committed");}
    return Response.json({ok:true,raceId:race.raceId,received:body.incidents.length,inserted,signalsInserted:inserted});
  };
  const transport={async fetchPage(url:string){emitUrls.push(url);return {Incidents:url===initial?Array.from({length:1001},(_,i)=>row(i+1)):[],NextRequest:next} as EmitIncidentApiV1;}};
  let output="";const deps={fetch:fetcher,transport,log:(s:string)=>output+=s+"\n",write:(s:string)=>output+=s};
  try{
    await assert.rejects(()=>runEmitRelay(cfg,deps),/connection lost/);
    let store=new EmitRelayStore(state,target);assert.equal(store.pending(),1001);store.close();
    const before=emitUrls.length;
    await runEmitRelay(cfg,deps);
    assert.equal(emitUrls[before],next,"restart resumes exact cursor, not race midnight");
    assert.deepEqual(batches,[500,500,500,1]);assert.equal(accepted.size,1001);
    store=new EmitRelayStore(state,target);assert.equal(store.pending(),0);store.close();
    const posts=postCount;output="";
    await runEmitRelay(cfg,deps);
    assert.equal(postCount,posts,"idle must never POST to Cloudflare");assert.match(output,/\n\.$/);
    assert.ok(emitUrls.slice(before).every(url=>url===next));
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test("durable dedup, scope isolation, checkpoint ordering and process ownership",async()=>{
  const dir=mkdtempSync(join(tmpdir(),"emit-outbox-test-")),path=join(dir,"queue.db");
  try{
    let store=new EmitRelayStore(path,target),storage=store.stationStorage(race);
    assert.throws(()=>new EmitRelayStore(path,target),/already in use/);
    assert.equal((await storage.saveIncident(row(1))).inserted,true);
    assert.equal((await storage.saveIncident(row(1))).inserted,false);
    await storage.savePollCheckpoint({serial,nextRequest:next,updatedAt:new Date().toISOString()});
    store.close();store=new EmitRelayStore(path,target);storage=store.stationStorage(race);
    assert.equal((await storage.getPollCheckpoint(serial))!.nextRequest,next);
    const batch=store.nextBatch()!;assert.equal(batch.batch.checkpoints?.[0].nextRequest,next);
    store.acknowledge(batch);assert.equal((await storage.saveIncident(row(1))).inserted,false);store.close();
    store=new EmitRelayStore(path,"https://other.example/api/admin/emit");
    assert.equal(store.pending(),0);assert.equal((await store.stationStorage(race).saveIncident(row(1))).inserted,true);store.close();
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test("captured missing gates survive interrupted gap recovery and enter the upload queue",async()=>{
  const fixture=JSON.parse(readFileSync(new URL("../ingest/emit/testdata/gate_cursor_2026-12-18.json",import.meta.url),"utf8")).fixtures[0];
  const store=new EmitRelayStore(":memory:",target);
  const r={...race,from:"2026-12-18",until:"2026-12-18",serials:[fixture.serial]};let fail=true;
  const transport={async fetchPage(url:string):Promise<EmitIncidentApiV1>{
    if(url===fixture.url)return {Incidents:fixture.pageGates,NextRequest:fixture.nextRequest,NextSet:fixture.nextSet} as EmitIncidentApiV1;
    if(url===fixture.gapUrl){if(fail)throw Error("interrupted gap fetch");return {Incidents:fixture.omittedGates,NextRequest:fixture.nextRequest,NextSet:fixture.nextSet} as EmitIncidentApiV1;}
    return {Incidents:[],NextRequest:url} as EmitIncidentApiV1;
  }};
  try{
    const opts={serial:fixture.serial,storage:store.stationStorage(r),transport,from:r.from,maxDate:r.until,continuationOnly:true,saveCheckpoint:true,resumeFromCheckpoint:true,once:true,maxPages:1};
    assert.equal((await pollEmitIncidents(opts)).errors,1);assert.equal(await opts.storage.getPollCheckpoint(fixture.serial),null);
    fail=false;assert.equal((await pollEmitIncidents(opts)).errors,0);
    const batch=store.nextBatch()!;const ids=new Set(batch.batch.incidents.map(r=>r.Id));
    assert.ok(fixture.omittedGates.every(r=>ids.has(r.Id)));
    const expected=new Set([...fixture.pageGates,...fixture.omittedGates].filter(r=>r.ServerTimeStamp.slice(0,10)<="2026-12-18").map(r=>r.Id));
    assert.equal(store.pending(),expected.size);
  }finally{store.close();}
});

test("HTML upload errors and invalid ACKs leave data pending and exit once mode",async()=>{
  for(const bad of [()=>new Response('<html><title>Cloudflare limit</title><body>Never dump this</body></html>',{status:503,headers:{"cf-ray":"fixture"}}),()=>Response.json({ok:true,raceId:race.raceId,received:999,inserted:0,signalsInserted:0})]){
    const dir=mkdtempSync(join(tmpdir(),"emit-relay-error-")),state=join(dir,"queue.db");
    try{
      const cfg={...parseEmitRelayArgs(["--state",state,"--once"],{}),secret:"test"};
      const transport={async fetchPage(url:string){return {Incidents:url===initial?[row(1)]:[],NextRequest:next} as EmitIncidentApiV1;}};
      await assert.rejects(()=>runEmitRelay(cfg,{transport,log:()=>{},write:()=>{},fetch:async(_,init)=>init?.method==="POST"?bad():Response.json({ok:true,races:[race]})}),e=>{assert.doesNotMatch(String(e),/<html|Never dump/);return true;});
      const store=new EmitRelayStore(state,target);assert.equal(store.pending(),1);store.close();
    }finally{rmSync(dir,{recursive:true,force:true});}
  }
});

test("once mode waits on busy ingestion, honors Retry-After and drains the original queue",async()=>{
  const dir=mkdtempSync(join(tmpdir(),"emit-relay-busy-")),state=join(dir,"queue.db");
  const cfg={...parseEmitRelayArgs(["--state",state,"--once"],{}),secret:"test"};
  let now=1_000_000,output="";
  const attempts:{at:number;incidents:EmitIncident[]}[]=[],urls:string[]=[];
  try{
    await runEmitRelay(cfg,{
      now:()=>now,sleep:async ms=>{now+=ms;},log:s=>{output+=s+"\n";},write:()=>{},
      transport:{async fetchPage(url:string){urls.push(url);return {Incidents:url===initial?[row(1)]:[],NextRequest:next} as EmitIncidentApiV1;}},
      fetch:async(_,init)=>{
        if(init?.method!=="POST")return Response.json({ok:true,races:[race]});
        const body=JSON.parse(init.body as string);
        attempts.push({at:now,incidents:body.incidents});
        if(attempts.length<=2)return Response.json({ok:false,error:"Timing for this race is still processing"},{status:409,headers:{"Retry-After":"7"}});
        return Response.json({ok:true,raceId:race.raceId,received:1,inserted:1,signalsInserted:1});
      },
    });
    assert.equal(attempts.length,3);
    assert.ok(attempts[1].at-attempts[0].at>=7000);
    assert.ok(attempts[2].at-attempts[1].at>=7000);
    assert.deepEqual(attempts.map(a=>a.incidents),[[row(1)],[row(1)],[row(1)]]);
    assert.deepEqual(urls,[initial,next],"waiting for ingestion must not replay or repoll drained Emit history");
    assert.match(output,/Upload busy:/);assert.match(output,/pending=0/);
    const store=new EmitRelayStore(state,target);assert.equal(store.pending(),0);store.close();
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test("once mode bounds a persistent busy response and retains the batch on timeout or interruption",async()=>{
  for(const interrupted of [false,true]){
    const dir=mkdtempSync(join(tmpdir(),"emit-relay-busy-stop-")),state=join(dir,"queue.db");
    const cfg={...parseEmitRelayArgs(["--state",state,"--once"],{}),secret:"test"};
    const ac=new AbortController();let now=1_000_000,posts=0;
    try{
      const run=()=>runEmitRelay(cfg,{
        signal:ac.signal,now:()=>now,sleep:async ms=>{now+=ms;if(interrupted)ac.abort();},log:()=>{},write:()=>{},
        transport:{async fetchPage(url:string){return {Incidents:url===initial?[row(1)]:[],NextRequest:next} as EmitIncidentApiV1;}},
        fetch:async(_,init)=>{
          if(init?.method!=="POST")return Response.json({ok:true,races:[race]});
          posts++;return Response.json({ok:false,error:"Timing for this race is still processing"},{status:409,headers:{"Retry-After":"5"}});
        },
      });
      if(interrupted){await run();assert.equal(posts,1);}
      else{await assert.rejects(run,/remained busy for 6 minutes/);assert.equal(now,1_360_000);assert.ok(posts>1&&posts<=12,"backoff must bound server requests");}
      const store=new EmitRelayStore(state,target);assert.equal(store.pending(),1);assert.deepEqual(store.nextBatch()!.batch.incidents,[row(1)]);store.close();
    }finally{rmSync(dir,{recursive:true,force:true});}
  }
});

test("outbox preserves same-Id PortMessage and TagPassMessage, filters removed station checkpoints, and quarantines poison batches without wedging other races",async()=>{
  const store=new EmitRelayStore(":memory:",target);
  try{
    const raceB:EmitRelayRace={raceId:"race-b",name:"Race B",from:"2026-12-20",until:"2026-12-20",serials:[serial],checkpoints:[]};
    const stA=store.stationStorage(race);
    const stB=store.stationStorage(raceB);
    const tagRow=row(42);
    const portRow:EmitIncident={...row(42),MessageType:"PortMessage",OriginalMessage:`!42\tY${serial}\tBP\tF0-1 12:00:00.123\tC248\tM42\tz2026-12-20 12:00:00\t`};
    assert.equal((await stA.saveIncident(tagRow)).inserted,true);
    assert.equal((await stA.saveIncident(portRow)).inserted,true,"PortMessage and TagPassMessage sharing the same Emit Id must both persist");
    assert.equal((await stB.saveIncident(row(99))).inserted,true);
    await stA.savePollCheckpoint({serial,nextRequest:next,updatedAt:new Date().toISOString()});
    await stA.savePollCheckpoint({serial:999999,nextRequest:`https://api.emit.se/v1/incidents/999999?MinDate=20261220000000`,updatedAt:new Date().toISOString()});

    const scopeA=JSON.stringify(["emit-time-v1",race.raceId,"20261220000000",race.until]);
    const validSerials=new Map([[scopeA,new Set([serial])]]);
    const batchA=store.nextBatch(validSerials)!;
    assert.equal(batchA.batch.raceId,race.raceId);
    assert.equal(batchA.batch.incidents.length,2);
    assert.deepEqual(batchA.batch.checkpoints?.map(c=>c.serial),[serial],"removed station must be filtered from batch checkpoints");

    store.quarantine(batchA,"HTTP 400: simulated poison row");
    assert.equal(store.quarantined(),2);
    assert.equal(store.pending(),1);
    const batchB=store.nextBatch()!;
    assert.equal(batchB.batch.raceId,raceB.raceId,"quarantining race A must unblock race B");
  }finally{store.close();}
});
