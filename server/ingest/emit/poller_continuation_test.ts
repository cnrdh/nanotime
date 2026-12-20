import "../../helpers/temporal_polyfill.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { InMemoryStorage } from "../../storage/memory.ts";
import { pollEmitIncidents, parseEmitCursorF } from "./poller.ts";
import type { EmitIncidentApiV1 } from "./types.ts";

const captured = JSON.parse(readFileSync(new URL("./testdata/gate_cursor_2026-12-18.json", import.meta.url), "utf8"));
for (const fixture of captured.fixtures) {
  test(`captured receiver ${fixture.serial}: recover gates skipped by NextRequest before acknowledging it`, async () => {
    const storage = new InMemoryStorage();
    const next = parseEmitCursorF(fixture.nextSet)!;
    const firstIds = new Set(fixture.pageGates.map(r => r.Id));
    assert.equal(fixture.pageGates.length, 100);
    assert.equal(fixture.omittedGates.length, 100);
    assert.ok(fixture.omittedGates.every(r => r.Id < next.idPmin && !firstIds.has(r.Id)),
      "the captured continuation excludes actual gates omitted from the first page");
    const seen: string[] = [];
    let failGap = true;
    const transport = { async fetchPage(url: string): Promise<EmitIncidentApiV1> {
      seen.push(url);
      if (url === fixture.url) return {Incidents:fixture.pageGates,NextRequest:fixture.nextRequest,NextSet:fixture.serial === 876200541 ? fixture.nextSet : undefined} as EmitIncidentApiV1;
      if (url === fixture.gapUrl) {
        if (failGap) throw Error("interrupted gate recovery");
        return {Incidents:fixture.omittedGates,NextRequest:fixture.nextRequest,NextSet:fixture.serial === 876200541 ? fixture.nextSet : undefined} as EmitIncidentApiV1;
      }
      // The capture is an excerpt: other ranges and the completed tail are empty in this fixture.
      return {Incidents:[],NextRequest:url} as EmitIncidentApiV1;
    }};
    const opts = {serial:fixture.serial,storage,transport,from:"20261218000000",maxDate:"2026-12-18",
      continuationOnly:true,saveCheckpoint:true,resumeFromCheckpoint:true,checkpointScope:"captured",once:true,maxPages:1};
    const failed = await pollEmitIncidents(opts);
    assert.equal(failed.stoppedReason,"error");
    assert.equal(await storage.getPollCheckpoint(fixture.serial,"captured"),null);
    failGap = false;
    await pollEmitIncidents(opts);
    assert.ok(seen.includes(fixture.gapUrl),"continuation mode must retain gap recovery");
    const saved = await storage.listIncidentsOfDay({serial:fixture.serial,year:2026,month:12,day:18});
    const ids = new Set(saved.map(r=>r.id));
    assert.ok(fixture.omittedGates.every(r=>ids.has(r.Id)));
    const cp = (await storage.getPollCheckpoint(fixture.serial,"captured"))!;
    assert.equal(cp.nextRequest,fixture.nextRequest);
    const idle = await pollEmitIncidents(opts);
    assert.equal(idle.startUrl,fixture.nextRequest);
    assert.equal(idle.incidentsSeen,0);
    assert.equal((await storage.getPollCheckpoint(fixture.serial,"captured"))!.nextRequest,fixture.nextRequest);
  });
}
