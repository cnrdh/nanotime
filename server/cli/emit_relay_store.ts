import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { EMIT_BATCH_BYTES, EMIT_BATCH_LIMIT, type EmitRelayBatch, type EmitRelayPlan, type EmitRelayRace } from "../ingest/emit/relay_protocol.ts";
import type { EmitIncident } from "../ingest/emit/types.ts";
import type { PollCheckpoint } from "../storage/types.ts";
import type { PollEmitOptions } from "../ingest/emit/poller.ts";
import { compareEmitCursorUrls, raceEmitPollScope } from "../ingest/emit/time_cursor.ts";

export interface QueuedEmitBatch { ids: number[]; batch: EmitRelayBatch }

/** One durable outbox, namespaced by destination + race/date window. ACK never deletes deduplication keys. */
export class EmitRelayStore {
  #db: DatabaseSync;
  #target: string;
  #closed = false;
  constructor(path: string, target: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), {recursive: true});
    this.#db = new DatabaseSync(path);
    this.#target = target;
    this.#db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS relay_owner (id INTEGER PRIMARY KEY CHECK(id=1), pid INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS relay_plans (target TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS relay_checkpoints (target TEXT, scope TEXT, serial INTEGER, data TEXT NOT NULL, PRIMARY KEY(target, scope, serial));
      CREATE TABLE IF NOT EXISTS relay_incidents (
        seq INTEGER PRIMARY KEY, target TEXT NOT NULL, scope TEXT NOT NULL, race_id TEXT NOT NULL,
        serial INTEGER NOT NULL, day TEXT NOT NULL, message_type TEXT NOT NULL DEFAULT '', incident_id INTEGER NOT NULL,
        data TEXT NOT NULL, pending INTEGER NOT NULL DEFAULT 1, last_error TEXT,
        UNIQUE(target, scope, serial, day, message_type, incident_id));
      CREATE INDEX IF NOT EXISTS relay_pending ON relay_incidents(target, pending, seq);`);
    this.#migrateSchema();
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const owner = this.#db.prepare("SELECT pid FROM relay_owner WHERE id=1").get() as {pid: number} | undefined;
      if (owner) {
        let running = true;
        try { process.kill(owner.pid, 0); } catch (e) {
          const code = (e as NodeJS.ErrnoException).code;
          if (code === "ESRCH") running = false;
        }
        if (running) throw Error(`Relay state is already in use by process ${owner.pid}`);
      }
      this.#db.prepare("INSERT OR REPLACE INTO relay_owner(id,pid) VALUES(1,?)").run(process.pid);
      this.#db.exec("COMMIT");
    } catch (error) { this.#db.exec("ROLLBACK"); this.#db.close(); throw error; }
  }
  #migrateSchema(): void {
    const cols = new Set(
      (this.#db.prepare("PRAGMA table_info(relay_incidents)").all() as {name: string}[]).map(c => c.name),
    );
    if (cols.has("message_type") && cols.has("last_error")) return;
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      this.#db.exec(`
        CREATE TABLE relay_incidents_v2 (
          seq INTEGER PRIMARY KEY, target TEXT NOT NULL, scope TEXT NOT NULL, race_id TEXT NOT NULL,
          serial INTEGER NOT NULL, day TEXT NOT NULL, message_type TEXT NOT NULL DEFAULT '', incident_id INTEGER NOT NULL,
          data TEXT NOT NULL, pending INTEGER NOT NULL DEFAULT 1, last_error TEXT,
          UNIQUE(target, scope, serial, day, message_type, incident_id)
        );
        INSERT OR IGNORE INTO relay_incidents_v2(seq, target, scope, race_id, serial, day, message_type, incident_id, data, pending, last_error)
        SELECT seq, target, scope, race_id, serial, day,
               COALESCE(json_extract(data, '$.MessageType'), ''),
               incident_id, data, pending, NULL
        FROM relay_incidents;
        DROP TABLE relay_incidents;
        ALTER TABLE relay_incidents_v2 RENAME TO relay_incidents;
        CREATE INDEX IF NOT EXISTS relay_pending ON relay_incidents(target, pending, seq);
      `);
      this.#db.exec("COMMIT");
    } catch (error) {
      try { this.#db.exec("ROLLBACK"); } catch { /* ignore */ }
      throw error;
    }
  }
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.prepare("DELETE FROM relay_owner WHERE id=1 AND pid=?").run(process.pid);
    this.#db.close();
  }
  savePlan(plan: EmitRelayPlan): void {
    this.#db.prepare("INSERT OR REPLACE INTO relay_plans(target,data) VALUES(?,?)").run(this.#target, JSON.stringify(plan));
  }
  loadPlan(): EmitRelayPlan | null {
    const row = this.#db.prepare("SELECT data FROM relay_plans WHERE target=?").get(this.#target) as {data: string} | undefined;
    return row ? JSON.parse(row.data) : null;
  }
  pending(): number {
    return Number((this.#db.prepare("SELECT count(*) AS n FROM relay_incidents WHERE target=? AND pending=1").get(this.#target) as {n: number}).n);
  }
  quarantined(): number {
    return Number((this.#db.prepare("SELECT count(*) AS n FROM relay_incidents WHERE target=? AND pending=-1").get(this.#target) as {n: number}).n);
  }
  clearCheckpoints(scopes?: readonly string[]): void {
    if (!scopes) {
      this.#db.prepare("DELETE FROM relay_checkpoints WHERE target=?").run(this.#target);
      return;
    }
    const del = this.#db.prepare("DELETE FROM relay_checkpoints WHERE target=? AND scope=?");
    for (const scope of scopes) del.run(this.#target, scope);
  }
  stationStorage(race: EmitRelayRace): PollEmitOptions["storage"] {
    const scope = raceEmitPollScope(race.raceId, race.from, race.until);
    const get = (serial: number): PollCheckpoint | null => {
      const row = this.#db.prepare("SELECT data FROM relay_checkpoints WHERE target=? AND scope=? AND serial=?").get(this.#target, scope, serial) as {data: string} | undefined;
      const local = row ? (JSON.parse(row.data) as PollCheckpoint) : null;
      const remote = race.checkpoints.find(cp => cp.serial === serial) ?? null;
      if (!local) return remote;
      if (!remote) return local;
      return compareEmitCursorUrls(remote.nextRequest, local.nextRequest) > 0 ? remote : local;
    };
    const save = (rows: EmitIncident[]): {inserted: boolean}[] => {
      const insert = this.#db.prepare(`INSERT OR IGNORE INTO relay_incidents(target,scope,race_id,serial,day,message_type,incident_id,data) VALUES(?,?,?,?,?,?,?,?)`);
      this.#db.exec("BEGIN IMMEDIATE");
      try {
        const result = rows.map(row => ({inserted: Number(insert.run(this.#target, scope, race.raceId, row.UnitId, row.ServerTimeStamp.slice(0,10), row.MessageType || "", row.Id, JSON.stringify(row)).changes) > 0}));
        this.#db.exec("COMMIT");
        return result;
      } catch (error) { this.#db.exec("ROLLBACK"); throw error; }
    };
    return {
      getPollCheckpoint: async serial => get(serial),
      savePollCheckpoint: async cp => { this.#db.prepare("INSERT OR REPLACE INTO relay_checkpoints(target,scope,serial,data) VALUES(?,?,?,?)").run(this.#target, scope, cp.serial, JSON.stringify(cp)); },
      saveIncident: async row => save([row])[0],
      saveIncidents: async rows => save(rows),
    };
  }
  nextBatch(validSerialsByScope?: ReadonlyMap<string, ReadonlySet<number>>): QueuedEmitBatch | null {
    const first = this.#db.prepare("SELECT scope,race_id FROM relay_incidents WHERE target=? AND pending=1 ORDER BY seq LIMIT 1").get(this.#target) as {scope: string; race_id: string} | undefined;
    if (!first) return null;
    const rows = this.#db.prepare("SELECT seq,data FROM relay_incidents WHERE target=? AND scope=? AND pending=1 ORDER BY seq LIMIT ?").all(this.#target, first.scope, EMIT_BATCH_LIMIT) as {seq: number; data: string}[];
    const batch: EmitRelayBatch = {raceId: first.race_id, incidents: []};
    const ids: number[] = [];
    let bytes = 0;
    for (const row of rows) {
      const size = Buffer.byteLength(row.data);
      // Leave room for envelope and continuation URLs.
      if (bytes + size > EMIT_BATCH_BYTES - 65_536) {
        if (!ids.length) throw Error(`Emit incident ${row.seq} is too large to upload`);
        break;
      }
      batch.incidents.push(JSON.parse(row.data)); ids.push(row.seq); bytes += size + 1;
    }
    const count = Number((this.#db.prepare("SELECT count(*) AS n FROM relay_incidents WHERE target=? AND scope=? AND pending=1").get(this.#target, first.scope) as {n: number}).n);
    if (ids.length === count) {
      const allowedSerials = validSerialsByScope?.get(first.scope);
      const cps = (this.#db.prepare("SELECT data FROM relay_checkpoints WHERE target=? AND scope=?").all(this.#target, first.scope) as {data: string}[])
        .map(r => JSON.parse(r.data) as PollCheckpoint)
        .filter(cp => !allowedSerials || allowedSerials.has(cp.serial));
      if (cps.length > 0) {
        batch.checkpoints = cps;
        if (Buffer.byteLength(JSON.stringify(batch)) > EMIT_BATCH_BYTES) delete batch.checkpoints;
      }
    }
    return {ids, batch};
  }
  acknowledge(queued: QueuedEmitBatch): void {
    // A single SQLite statement commits the ACK for precisely the submitted rows.
    this.#db.prepare(`UPDATE relay_incidents SET pending=0 WHERE target=? AND seq IN (${queued.ids.map(()=>"?").join(",")})`).run(this.#target, ...queued.ids);
  }
  quarantine(queued: QueuedEmitBatch, reason: string): void {
    this.#db.prepare(`UPDATE relay_incidents SET pending=-1, last_error=? WHERE target=? AND seq IN (${queued.ids.map(()=>"?").join(",")})`).run(reason.slice(0, 500), this.#target, ...queued.ids);
  }
}
