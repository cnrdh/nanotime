import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { exportSqliteToD1Sql } from "./export_sqlite_to_d1.ts";

test("D1 seed preserves race-scoped continuation URLs and recovery flags", () => {
  const dir=mkdtempSync(join(tmpdir(),"nt-export-")), path=join(dir,"source.sqlite");
  const source=new DatabaseSync(path), target=new DatabaseSync(":memory:");
  try {
    const schema="CREATE TABLE scoped_poll_checkpoints(scope TEXT,serial INTEGER,data TEXT,PRIMARY KEY(scope,serial));";
    source.exec(schema); target.exec(schema);
    const cp={serial:876200541,nextRequest:"https://api.emit.se/v1/incidents/876200541?MinDate=20261220000000&f=aWRQbWluPTEyMw%3D%3D",resultsPending:true,publicationPending:true,updatedAt:"2026-12-20T12:00:00Z"};
    const scope='["emit-time-v1","race","20261220000000","2026-12-20"]';
    source.prepare("INSERT INTO scoped_poll_checkpoints VALUES(?,?,?)").run(scope,cp.serial,JSON.stringify(cp));
    const exported=exportSqliteToD1Sql(path);
    assert.equal(exported.counts.scoped_poll_checkpoints,1);
    target.exec(exported.sql);
    const row=target.prepare("SELECT data FROM scoped_poll_checkpoints WHERE scope=?").get(scope);
    assert.deepEqual(JSON.parse(String(row!.data)),cp);
  } finally { source.close(); target.close(); rmSync(dir,{recursive:true,force:true}); }
});
