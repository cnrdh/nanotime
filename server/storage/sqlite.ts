import { DatabaseSync } from "node:sqlite";
import { parseEmitText } from "../ingest/emit/parse.ts";
import type { EmitIncident } from "../ingest/emit/types.ts";
import type { GateSignal, TimeSignal } from "../kv/time_signal.ts";
import {
  compareSignalEvents,
  parseTimeSignal,
  signalActor,
  stringifyTimeSignal,
  type TimeSignalEvent,
} from "../timing/signal_event.ts";
import type { Org, Race, SignalChunk, Starter } from "../types.ts";
import type {
  EmitIncidentRecord,
  IdealResultSummary,
  IdealRunDetail,
  PollCheckpoint,
  RacePassRecord,
  RaceResultRecord,
  RaceRunResultRecord,
  StorageBackend,
} from "./types.ts";

const bigintReplacer = (_key: string, value: unknown): unknown => {
  if (typeof value === "bigint") {
    return { __bigint: value.toString() };
  }
  return value;
};

const bigintReviver = (_key: string, value: unknown): unknown => {
  if (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === 1 &&
    "__bigint" in value &&
    typeof (value as { __bigint: unknown }).__bigint === "string"
  ) {
    return BigInt((value as { __bigint: string }).__bigint);
  }
  return value;
};

const stringifyWithBigInt = (value: unknown): string =>
  JSON.stringify(value, bigintReplacer);

const parseWithBigInt = <T>(raw: string): T =>
  JSON.parse(raw, bigintReviver) as T;

const toZonedString = (
  val:
    | Temporal.ZonedDateTime
    | Temporal.ZonedDateTimeLike
    | string
    | undefined,
  timeZone: string,
): string => {
  if (!val) return "";
  if (val instanceof Temporal.ZonedDateTime || typeof val === "string") {
    return Temporal.ZonedDateTime.from(val).toString();
  }
  return Temporal.ZonedDateTime.from({
    ...val,
    timeZone: val.timeZone ?? timeZone,
  }).toString();
};

const serializeRaceJson = (race: Race): string => {
  const fromStr = toZonedString(race.active.from, race.active.timeZone);
  const untilStr = toZonedString(race.active.until, race.active.timeZone);
  return stringifyWithBigInt({
    ...race,
    active: {
      from: fromStr,
      until: untilStr,
      timeZone: race.active.timeZone,
    },
  });
};

const normalizeRaceFromJson = (json: string): Race => {
  const parsed = parseWithBigInt<Record<string, unknown>>(json);
  const active = parsed.active as {
    from: string;
    until: string;
    timeZone: string;
  };
  return {
    ...parsed,
    active: {
      timeZone: active.timeZone,
      from: active.from
        ? Temporal.ZonedDateTime.from(active.from)
        : ("" as unknown as Temporal.ZonedDateTime),
      until: active.until
        ? Temporal.ZonedDateTime.from(active.until)
        : ("" as unknown as Temporal.ZonedDateTime),
    },
  } as Race;
};

const parseServerDateParts = (serverTimeStamp: string) => {
  const trimmed = serverTimeStamp.trim();
  const normalized = trimmed.replace(" ", "T");
  try {
    const pdt = Temporal.PlainDateTime.from(normalized);
    return {
      year: pdt.year,
      month: pdt.month,
      day: pdt.day,
      iso: pdt.toString(),
    };
  } catch {
    const pdt = Temporal.Instant.from(normalized)
      .toZonedDateTimeISO("UTC")
      .toPlainDateTime();
    return {
      year: pdt.year,
      month: pdt.month,
      day: pdt.day,
      iso: pdt.toString(),
    };
  }
};

const normalizeIncidentRecord = (
  originalMessage: string,
  fallback: {
    unitId: number;
    year: number;
    month: number;
    day: number;
    id: number;
    incidentNumber?: number;
    postCode?: number;
    messageType?: string;
    serverTimeStamp?: string;
    incidentTimeStamp?: string | null;
    transponderNumber?: number;
  },
): EmitIncidentRecord => {
  const parsed = parseEmitText(originalMessage) as unknown as Record<
    string,
    unknown
  >;
  const b = parsed.B;
  let messageType = fallback.messageType ?? "Unknown";
  let incidentTimeStamp: string | null = fallback.incidentTimeStamp ?? null;
  let transponderNumber: number | undefined = fallback.transponderNumber;

  if (b === "M") {
    messageType = "TagPassMessage";
    incidentTimeStamp = typeof parsed.E === "string"
      ? parsed.E
      : (fallback.incidentTimeStamp ?? null);
    transponderNumber =
      typeof parsed.N === "number" && Number.isFinite(parsed.N)
        ? parsed.N
        : fallback.transponderNumber;
  } else if (b === "P") {
    messageType = "PortMessage";
    incidentTimeStamp = typeof parsed.F === "string"
      ? (parsed.F.split(" ")[1] ?? null)
      : (fallback.incidentTimeStamp ?? null);
    transponderNumber = undefined;
  } else {
    messageType = "Unknown";
    transponderNumber = undefined;
  }

  const rawZ = typeof parsed.z === "string"
    ? parsed.z
    : (fallback.serverTimeStamp ?? "");
  const serverTimeStamp = rawZ.replace(" ", "T");

  const unitId = typeof parsed.Y === "number" && Number.isFinite(parsed.Y)
    ? parsed.Y
    : fallback.unitId;
  const id = typeof parsed["!"] === "number" && Number.isFinite(parsed["!"])
    ? parsed["!"]
    : fallback.id;
  const postCode = typeof parsed.C === "number" && Number.isFinite(parsed.C)
    ? parsed.C
    : (fallback.postCode ?? 0);
  const incidentNumber =
    typeof parsed.M === "number" && Number.isFinite(parsed.M)
      ? parsed.M
      : (fallback.incidentNumber ?? 0);

  const rec: EmitIncidentRecord = {
    unitId: Number(unitId),
    year: Number(fallback.year),
    month: Number(fallback.month),
    day: Number(fallback.day),
    id: Number(id),
    incidentNumber: Number(incidentNumber),
    postCode: Number(postCode),
    messageType,
    originalMessage,
    serverTimeStamp,
    incidentTimeStamp,
  };
  if (transponderNumber !== undefined) {
    rec.transponderNumber = Number(transponderNumber);
  }
  return rec;
};

const normalizePassRecord = (p: RacePassRecord): RacePassRecord => {
  const pass: RacePassRecord = {
    name: p.name,
    role: p.role,
    elapsedIso: p.elapsedIso ?? null,
  };
  if (p.id !== undefined) pass.id = p.id;
  if (p.rule !== undefined) pass.rule = p.rule;
  if (p.km !== undefined && p.km !== null) pass.km = Number(p.km);
  if (p.timer !== undefined) pass.timer = p.timer;
  if (p.tag !== undefined) pass.tag = p.tag;
  if (p.ns !== undefined && p.ns !== null) pass.ns = BigInt(p.ns);
  return pass;
};

const normalizeIdealRunDetail = (d: IdealRunDetail): IdealRunDetail => {
  const detail: IdealRunDetail = {
    run: Number(d.run),
    ms: Number(d.ms),
    used: String(d.used),
    when: String(d.when),
    finishClock: String(d.finishClock),
    ns: String(d.ns),
  };
  if (d.eventId !== undefined && d.eventId !== null) {
    detail.eventId = String(d.eventId);
  }
  return detail;
};

const normalizeRaceRunResult = (r: RaceRunResultRecord): RaceRunResultRecord => {
  const run: RaceRunResultRecord = {
    run: Number(r.run),
    startNs: BigInt(r.startNs),
    finishNs: r.finishNs !== null && r.finishNs !== undefined ? BigInt(r.finishNs) : null,
    usedNs: r.usedNs !== null && r.usedNs !== undefined ? BigInt(r.usedNs) : null,
    usedDurationIso: r.usedDurationIso ?? null,
    passes: (r.passes ?? []).map(normalizePassRecord),
  };
  if (r.label !== undefined && r.label !== null) run.label = String(r.label);
  if (r.timer !== undefined && r.timer !== null) run.timer = String(r.timer);
  if (r.tag !== undefined && r.tag !== null) run.tag = String(r.tag);
  return run;
};

const normalizeRaceResult = (raw: RaceResultRecord): RaceResultRecord => {
  const out: RaceResultRecord = {
    raceId: String(raw.raceId),
    athleteId: String(raw.athleteId),
    startNs: raw.startNs !== null && raw.startNs !== undefined ? BigInt(raw.startNs) : null,
    startSource: raw.startSource,
    finishNs: raw.finishNs !== null && raw.finishNs !== undefined ? BigInt(raw.finishNs) : null,
    usedNs: raw.usedNs !== null && raw.usedNs !== undefined ? BigInt(raw.usedNs) : null,
    usedDurationIso: raw.usedDurationIso ?? null,
    status: raw.status,
    passes: (raw.passes ?? []).map(normalizePassRecord),
    updatedAt: String(raw.updatedAt),
  };
  if (raw.bib !== undefined && raw.bib !== null) {
    out.bib = Number(raw.bib);
  }
  if (Array.isArray(raw.runs)) {
    out.runs = raw.runs.map(normalizeRaceRunResult);
  }
  if (raw.ideal !== undefined && raw.ideal !== null) {
    const ideal: IdealResultSummary = {
      diffMs: Number(raw.ideal.diffMs),
      diffFormatted: String(raw.ideal.diffFormatted),
      bucketSeconds: Number(raw.ideal.bucketSeconds),
      rank: raw.ideal.rank !== null && raw.ideal.rank !== undefined
        ? Number(raw.ideal.rank)
        : null,
      run1: normalizeIdealRunDetail(raw.ideal.run1),
      run2: normalizeIdealRunDetail(raw.ideal.run2),
    };
    out.ideal = ideal;
  }
  return out;
};

const normalizeStarter = (raw: Starter): Starter => {
  const out: Starter = {
    ...raw,
    id: String(raw.id),
    tags: Array.isArray(raw.tags) ? raw.tags.map(String) : [],
  };
  if (raw.bib !== undefined && raw.bib !== null) {
    out.bib = Number(raw.bib);
  }
  if (raw.year !== undefined && raw.year !== null) {
    out.year = Number(raw.year);
  }
  if (raw.start !== undefined && raw.start !== null) {
    out.start = BigInt(raw.start);
  }
  if (raw.finish !== undefined && raw.finish !== null) {
    out.finish = BigInt(raw.finish);
  }
  return out;
};

export interface SqliteStorageOptions {
  watchIntervalMs?: number;
}

export class SqliteStorage implements StorageBackend {
  #db: DatabaseSync;
  #ownsDb: boolean;
  #closed = false;
  #txDepth = 0;
  #watchIntervalMs: number;
  #activeWatchClosers = new Set<() => void>();

  constructor(
    pathOrDb: string | DatabaseSync = ":memory:",
    opts: SqliteStorageOptions = {},
  ) {
    this.#watchIntervalMs = opts.watchIntervalMs ?? 250;
    if (typeof pathOrDb === "string") {
      this.#db = new DatabaseSync(
        pathOrDb,
        { readBigInts: true } as unknown as ConstructorParameters<
          typeof DatabaseSync
        >[1],
      );
      this.#ownsDb = true;
      if (pathOrDb !== ":memory:") {
        this.#db.exec("PRAGMA journal_mode = WAL;");
        this.#db.exec("PRAGMA synchronous = NORMAL;");
      }
      this.#db.exec("PRAGMA busy_timeout = 5000;");
    } else {
      this.#db = pathOrDb;
      this.#ownsDb = false;
    }
    this.#initSchema();
  }

  #initSchema(): void {
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS orgs (
        id TEXT PRIMARY KEY,
        data TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS races (
        id TEXT PRIMARY KEY,
        data TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS race_athletes (
        race_id TEXT NOT NULL,
        athlete_id TEXT NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY (race_id, athlete_id)
      );

      CREATE TABLE IF NOT EXISTS incidents (
        unit_id INTEGER NOT NULL,
        year INTEGER NOT NULL,
        month INTEGER NOT NULL,
        day INTEGER NOT NULL,
        id INTEGER NOT NULL,
        incident_number INTEGER NOT NULL,
        post_code INTEGER NOT NULL,
        message_type TEXT NOT NULL,
        original_message TEXT NOT NULL,
        server_timestamp TEXT NOT NULL,
        incident_timestamp TEXT,
        transponder_number INTEGER,
        PRIMARY KEY (unit_id, year, month, day, message_type, id)
      );

      CREATE INDEX IF NOT EXISTS idx_incidents_day
        ON incidents (unit_id, year, month, day, id);

      CREATE TABLE IF NOT EXISTS scoped_poll_checkpoints (
        scope TEXT NOT NULL,
        serial INTEGER NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY (scope, serial)
      );

      CREATE TABLE IF NOT EXISTS emit_ingest_leases (
        race_id TEXT PRIMARY KEY,
        token TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS poll_checkpoints (
        serial INTEGER PRIMARY KEY,
        next_request TEXT NOT NULL,
        next_set TEXT,
        last_incident_id INTEGER,
        last_incident_number INTEGER,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS race_tag_signals (
        race_id TEXT NOT NULL,
        tag TEXT NOT NULL,
        timer TEXT NOT NULL,
        seq INTEGER NOT NULL,
        ns INTEGER NOT NULL,
        id TEXT,
        code INTEGER,
        elapsed_ns INTEGER,
        PRIMARY KEY (race_id, tag, timer, seq)
      );

      CREATE INDEX IF NOT EXISTS idx_race_tag_signals_race_tag
        ON race_tag_signals (race_id, tag);

      CREATE TABLE IF NOT EXISTS race_gate_signals (
        race_id TEXT NOT NULL,
        timer TEXT NOT NULL,
        id TEXT NOT NULL,
        prefix_0 INTEGER NOT NULL,
        prefix_1 INTEGER NOT NULL,
        ns INTEGER NOT NULL,
        code INTEGER NOT NULL,
        seq INTEGER NOT NULL,
        matched_athlete_id TEXT,
        deviation_ns INTEGER,
        PRIMARY KEY (race_id, timer, id)
      );

      CREATE INDEX IF NOT EXISTS idx_race_gate_signals_race
        ON race_gate_signals (race_id);

      CREATE TABLE IF NOT EXISTS race_results (
        race_id TEXT NOT NULL,
        athlete_id TEXT NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY (race_id, athlete_id)
      );

      CREATE TABLE IF NOT EXISTS race_signal_cursors (
        race_id TEXT PRIMARY KEY,
        cursor INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS race_signal_chunks (
        race_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        name TEXT NOT NULL,
        line_count INTEGER NOT NULL,
        from_ns TEXT,
        until_ns TEXT,
        raw_name TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (race_id, seq)
      );

      CREATE TABLE IF NOT EXISTS race_events (
        race_id TEXT NOT NULL,
        id TEXT NOT NULL,
        ns TEXT NOT NULL,
        at TEXT NOT NULL,
        op TEXT NOT NULL,
        by TEXT NOT NULL,
        src TEXT NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY (race_id, id)
      );

      CREATE INDEX IF NOT EXISTS idx_race_events_race_ns
        ON race_events (race_id, ns);
    `);
    const incCols = this.#db.prepare("PRAGMA table_info(incidents)").all() as { name: string; pk: bigint | number }[];
    const msgTypeCol = incCols.find(c => c.name === "message_type");
    if (msgTypeCol && Number(msgTypeCol.pk) === 0) {
      this.#inTransaction(() => {
        this.#db.exec(`
          CREATE TABLE incidents_v2 (
            unit_id INTEGER NOT NULL,
            year INTEGER NOT NULL,
            month INTEGER NOT NULL,
            day INTEGER NOT NULL,
            id INTEGER NOT NULL,
            incident_number INTEGER NOT NULL,
            post_code INTEGER NOT NULL,
            message_type TEXT NOT NULL,
            original_message TEXT NOT NULL,
            server_timestamp TEXT NOT NULL,
            incident_timestamp TEXT,
            transponder_number INTEGER,
            PRIMARY KEY (unit_id, year, month, day, message_type, id)
          );
          INSERT OR IGNORE INTO incidents_v2 (
            unit_id, year, month, day, id, incident_number, post_code,
            message_type, original_message, server_timestamp,
            incident_timestamp, transponder_number
          )
          SELECT unit_id, year, month, day, id, incident_number, post_code,
                 message_type, original_message, server_timestamp,
                 incident_timestamp, transponder_number
          FROM incidents;
          DROP TABLE incidents;
          ALTER TABLE incidents_v2 RENAME TO incidents;
          CREATE INDEX IF NOT EXISTS idx_incidents_day
            ON incidents (unit_id, year, month, day, id);
        `);
      });
    }
    const tagCols = this.#db.prepare("PRAGMA table_info(race_tag_signals)").all() as { name: string }[];
    if (!tagCols.some(c => c.name === "elapsed_ns")) {
      this.#db.exec("ALTER TABLE race_tag_signals ADD COLUMN elapsed_ns INTEGER;");
    }
    const chunkCols = new Set(
      (this.#db.prepare("PRAGMA table_info(race_signal_chunks)").all() as { name: string }[])
        .map((c) => c.name),
    );
    if (!chunkCols.has("from_ns")) {
      this.#db.exec("ALTER TABLE race_signal_chunks ADD COLUMN from_ns TEXT;");
    }
    if (!chunkCols.has("until_ns")) {
      this.#db.exec("ALTER TABLE race_signal_chunks ADD COLUMN until_ns TEXT;");
    }
    if (!chunkCols.has("raw_name")) {
      this.#db.exec("ALTER TABLE race_signal_chunks ADD COLUMN raw_name TEXT;");
    }
    const hasLegacyDevice = this.#db
      .prepare(
        "SELECT 1 FROM race_events WHERE json_extract(data, '$.device') IS NOT NULL LIMIT 1",
      )
      .get();
    if (hasLegacyDevice) {
      this.#db.exec(`
        UPDATE race_events
        SET data = json_remove(
          json_set(
            data,
            '$.timer',
            COALESCE(json_extract(data, '$.timer'), json_extract(data, '$.device'))
          ),
          '$.device'
        )
        WHERE json_extract(data, '$.device') IS NOT NULL;
      `);
    }
  }

  #bumpCursor(raceId: string): void {
    this.#db
      .prepare(
        `INSERT INTO race_signal_cursors (race_id, cursor) VALUES (?, 1)
         ON CONFLICT(race_id) DO UPDATE SET cursor = cursor + 1`,
      )
      .run(raceId);
  }

  #inTransaction<T>(fn: () => T): T {
    const externalTx = Boolean(
      (this.#db as unknown as { isTransaction?: boolean }).isTransaction,
    );
    if (this.#txDepth > 0 || externalTx) {
      const sp = `nt_sp_${++this.#txDepth}`;
      this.#db.exec(`SAVEPOINT ${sp}`);
      try {
        const result = fn();
        this.#db.exec(`RELEASE SAVEPOINT ${sp}`);
        return result;
      } catch (err) {
        try {
          this.#db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
          this.#db.exec(`RELEASE SAVEPOINT ${sp}`);
        } catch {
          // ignore savepoint rollback failure
        }
        throw err;
      } finally {
        this.#txDepth -= 1;
      }
    }
    this.#txDepth = 1;
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.#db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        this.#db.exec("ROLLBACK");
      } catch {
        // ignore rollback failure
      }
      throw err;
    } finally {
      this.#txDepth = 0;
    }
  }

  getOrg(id: string): Promise<Org | null> {
    const row = this.#db
      .prepare("SELECT data FROM orgs WHERE id = ?")
      .get(id) as { data: string } | undefined;
    return Promise.resolve(row ? parseWithBigInt<Org>(row.data) : null);
  }

  saveOrg(org: Org): Promise<void> {
    this.#db
      .prepare(
        `INSERT INTO orgs (id, data) VALUES (?, ?)
         ON CONFLICT(id) DO UPDATE SET data = excluded.data`,
      )
      .run(org.id, stringifyWithBigInt(org));
    return Promise.resolve();
  }

  listOrgs(): Promise<Org[]> {
    const rows = this.#db
      .prepare("SELECT data FROM orgs ORDER BY id ASC")
      .all() as { data: string }[];
    return Promise.resolve(rows.map((r) => parseWithBigInt<Org>(r.data)));
  }

  saveRace(race: Race): Promise<void> {
    const data = serializeRaceJson(race);
    this.#db
      .prepare(
        `INSERT INTO races (id, data) VALUES (?, ?)
         ON CONFLICT(id) DO UPDATE SET data = excluded.data`,
      )
      .run(race.id, data);
    return Promise.resolve();
  }

  getRace(raceId: string): Promise<Race | null> {
    const row = this.#db
      .prepare("SELECT data FROM races WHERE id = ?")
      .get(raceId) as { data: string } | undefined;
    return Promise.resolve(row ? normalizeRaceFromJson(row.data) : null);
  }

  listRaces(opts?: { limit?: number; reverse?: boolean }): Promise<Race[]> {
    const dir = opts?.reverse ? "DESC" : "ASC";
    const rows = opts?.limit !== undefined
      ? (this.#db
        .prepare(`SELECT data FROM races ORDER BY id ${dir} LIMIT ?`)
        .all(Math.max(0, opts.limit)) as { data: string }[])
      : (this.#db
        .prepare(`SELECT data FROM races ORDER BY id ${dir}`)
        .all() as { data: string }[]);
    return Promise.resolve(rows.map((r) => normalizeRaceFromJson(r.data)));
  }

  deleteRace(raceId: string): Promise<Race | null> {
    const existing = this.#db
      .prepare("SELECT data FROM races WHERE id = ?")
      .get(raceId) as { data: string } | undefined;
    if (!existing) return Promise.resolve(null);
    this.#db.prepare("DELETE FROM races WHERE id = ?").run(raceId);
    return Promise.resolve(normalizeRaceFromJson(existing.data));
  }

  saveRaceAthlete(raceId: string, starter: Starter): Promise<void> {
    const data = stringifyWithBigInt(starter);
    this.#db
      .prepare(
        `INSERT INTO race_athletes (race_id, athlete_id, data) VALUES (?, ?, ?)
         ON CONFLICT(race_id, athlete_id) DO UPDATE SET data = excluded.data`,
      )
      .run(raceId, starter.id, data);
    return Promise.resolve();
  }

  saveRaceAthletes(raceId: string, starters: Starter[]): Promise<number> {
    if (starters.length === 0) return Promise.resolve(0);
    this.#inTransaction(() => {
      const stmt = this.#db.prepare(
        `INSERT INTO race_athletes (race_id, athlete_id, data) VALUES (?, ?, ?)
         ON CONFLICT(race_id, athlete_id) DO UPDATE SET data = excluded.data`,
      );
      for (const starter of starters) {
        stmt.run(raceId, starter.id, stringifyWithBigInt(starter));
      }
    });
    return Promise.resolve(starters.length);
  }

  getRaceAthlete(raceId: string, athleteId: string): Promise<Starter | null> {
    const row = this.#db
      .prepare(
        "SELECT data FROM race_athletes WHERE race_id = ? AND athlete_id = ?",
      )
      .get(raceId, athleteId) as { data: string } | undefined;
    return Promise.resolve(
      row ? normalizeStarter(parseWithBigInt<Starter>(row.data)) : null,
    );
  }

  listRaceAthletes(raceId: string, athleteId?: string): Promise<Starter[]> {
    if (athleteId !== undefined) {
      const row = this.#db
        .prepare(
          "SELECT data FROM race_athletes WHERE race_id = ? AND athlete_id = ?",
        )
        .get(raceId, athleteId) as { data: string } | undefined;
      return Promise.resolve(
        row ? [normalizeStarter(parseWithBigInt<Starter>(row.data))] : [],
      );
    }
    const rows = this.#db
      .prepare(
        "SELECT data FROM race_athletes WHERE race_id = ? ORDER BY athlete_id ASC",
      )
      .all(raceId) as { data: string }[];
    return Promise.resolve(
      rows.map((r) => normalizeStarter(parseWithBigInt<Starter>(r.data))),
    );
  }

  deleteRaceAthlete(raceId: string, athleteId: string): Promise<boolean> {
    const res = this.#db
      .prepare(
        "DELETE FROM race_athletes WHERE race_id = ? AND athlete_id = ?",
      )
      .run(raceId, athleteId);
    return Promise.resolve(Number(res.changes) > 0);
  }

  saveIncident(incident: EmitIncident): Promise<{ inserted: boolean }> {
    return this.saveIncidents([incident]).then((r) => r[0]);
  }

  saveIncidents(incidents: EmitIncident[]): Promise<{ inserted: boolean }[]> {
    if (incidents.length === 0) return Promise.resolve([]);
    const results = this.#inTransaction(() => {
      const stmt = this.#db.prepare(
        `INSERT OR IGNORE INTO incidents (
          unit_id, year, month, day, id, incident_number, post_code,
          message_type, original_message, server_timestamp,
          incident_timestamp, transponder_number
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      return incidents.map((incident) => {
        const { year, month, day } = parseServerDateParts(incident.ServerTimeStamp);
        const norm = normalizeIncidentRecord(incident.OriginalMessage, {
          unitId: incident.UnitId,
          year,
          month,
          day,
          id: incident.Id,
          incidentNumber: incident.IncidentNumber,
          postCode: incident.PostCode,
          messageType: incident.MessageType,
          serverTimeStamp: incident.ServerTimeStamp,
          incidentTimeStamp: incident.IncidentTimeStamp,
          transponderNumber: incident.TransponderNumber,
        });
        const res = stmt.run(
          norm.unitId,
          norm.year,
          norm.month,
          norm.day,
          norm.id,
          norm.incidentNumber,
          norm.postCode,
          norm.messageType,
          norm.originalMessage,
          norm.serverTimeStamp,
          norm.incidentTimeStamp ?? null,
          norm.transponderNumber ?? null,
        );
        return { inserted: Number(res.changes) > 0 };
      });
    });
    return Promise.resolve(results);
  }

  hasIncident(
    unitId: number,
    serverTimeStamp: string,
    incidentId: number,
  ): Promise<boolean> {
    const { year, month, day } = parseServerDateParts(serverTimeStamp);
    const row = this.#db
      .prepare(
        `SELECT 1 AS found FROM incidents
         WHERE unit_id = ? AND year = ? AND month = ? AND day = ? AND id = ?
         LIMIT 1`,
      )
      .get(unitId, year, month, day, incidentId);
    return Promise.resolve(row !== undefined);
  }

  listIncidentsOfDay(params: {
    serial: number;
    year: number;
    month: number;
    day: number;
  }): Promise<EmitIncidentRecord[]> {
    const rows = this.#db
      .prepare(
        `SELECT unit_id, year, month, day, id, incident_number, post_code,
                message_type, original_message, server_timestamp,
                incident_timestamp, transponder_number
         FROM incidents
         WHERE unit_id = ? AND year = ? AND month = ? AND day = ?
         ORDER BY id ASC`,
      )
      .all(params.serial, params.year, params.month, params.day) as Array<{
        unit_id: bigint;
        year: bigint;
        month: bigint;
        day: bigint;
        id: bigint;
        incident_number: bigint;
        post_code: bigint;
        message_type: string;
        original_message: string;
        server_timestamp: string;
        incident_timestamp: string | null;
        transponder_number: bigint | null;
      }>;

    return Promise.resolve(
      rows.map((r) =>
        normalizeIncidentRecord(r.original_message, {
          unitId: Number(r.unit_id),
          year: Number(r.year),
          month: Number(r.month),
          day: Number(r.day),
          id: Number(r.id),
          incidentNumber: Number(r.incident_number),
          postCode: Number(r.post_code),
          messageType: r.message_type,
          serverTimeStamp: r.server_timestamp,
          incidentTimeStamp: r.incident_timestamp,
          transponderNumber: r.transponder_number !== null
            ? Number(r.transponder_number)
            : undefined,
        })
      ),
    );
  }

  getPollCheckpoint(serial: number, scope?: string): Promise<PollCheckpoint | null> {
    if (scope !== undefined) {
      const row = this.#db.prepare("SELECT data FROM scoped_poll_checkpoints WHERE scope = ? AND serial = ?")
        .get(scope, serial) as { data: string } | undefined;
      return Promise.resolve(row ? JSON.parse(row.data) : null);
    }
    const row = this.#db
      .prepare(
        `SELECT serial, next_request, next_set, last_incident_id,
                last_incident_number, updated_at
         FROM poll_checkpoints WHERE serial = ?`,
      )
      .get(serial) as
      | {
        serial: bigint;
        next_request: string;
        next_set: string | null;
        last_incident_id: bigint | null;
        last_incident_number: bigint | null;
        updated_at: string;
      }
      | undefined;
    if (!row) return Promise.resolve(null);
    const cp: PollCheckpoint = {
      serial: Number(row.serial),
      nextRequest: row.next_request,
      updatedAt: row.updated_at,
    };
    if (row.next_set !== null) cp.nextSet = row.next_set;
    if (row.last_incident_id !== null) {
      cp.lastIncidentId = Number(row.last_incident_id);
    }
    if (row.last_incident_number !== null) {
      cp.lastIncidentNumber = Number(row.last_incident_number);
    }
    return Promise.resolve(cp);
  }

  savePollCheckpoint(checkpoint: PollCheckpoint, scope?: string): Promise<void> {
    if (scope !== undefined) {
      this.#db.prepare(`INSERT INTO scoped_poll_checkpoints (scope, serial, data) VALUES (?, ?, ?)
        ON CONFLICT(scope, serial) DO UPDATE SET data = excluded.data`)
        .run(scope, checkpoint.serial, JSON.stringify(checkpoint));
      return Promise.resolve();
    }
    this.#db
      .prepare(
        `INSERT INTO poll_checkpoints (
          serial, next_request, next_set, last_incident_id,
          last_incident_number, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(serial) DO UPDATE SET
          next_request = excluded.next_request,
          next_set = excluded.next_set,
          last_incident_id = excluded.last_incident_id,
          last_incident_number = excluded.last_incident_number,
          updated_at = excluded.updated_at`,
      )
      .run(
        checkpoint.serial,
        checkpoint.nextRequest,
        checkpoint.nextSet ?? null,
        checkpoint.lastIncidentId ?? null,
        checkpoint.lastIncidentNumber ?? null,
        checkpoint.updatedAt,
      );
    return Promise.resolve();
  }

  saveRaceTagSignal(
    signal: TimeSignal & { raceId: string },
  ): Promise<{ inserted: boolean }> {
    return this.saveRaceTagSignals([signal]).then((r) => r[0]);
  }

  saveRaceTagSignals(
    signals: (TimeSignal & { raceId: string })[],
  ): Promise<{ inserted: boolean }[]> {
    if (signals.length === 0) return Promise.resolve([]);
    const results = this.#inTransaction(() => {
      const stmt = this.#db.prepare(
        `INSERT OR IGNORE INTO race_tag_signals (
          race_id, tag, timer, seq, ns, id, code, elapsed_ns
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const bumped = new Set<string>();
      const out = signals.map((signal) => {
        const res = stmt.run(
          signal.raceId,
          signal.tag,
          signal.timer,
          BigInt(signal.seq),
          BigInt(signal.ns),
          signal.id ?? null,
          signal.code ?? null,
          signal.elapsedNs ?? null,
        );
        const inserted = Number(res.changes) > 0;
        if (inserted) bumped.add(signal.raceId);
        return { inserted };
      });
      for (const raceId of bumped) this.#bumpCursor(raceId);
      return out;
    });
    return Promise.resolve(results);
  }

  listRaceTagSignals(raceId: string, tag?: string): Promise<TimeSignal[]> {
    const rows = (
      tag !== undefined
        ? this.#db
          .prepare(
            `SELECT race_id, tag, timer, seq, ns, id, code, elapsed_ns
             FROM race_tag_signals
             WHERE race_id = ? AND tag = ?
             ORDER BY tag ASC, timer ASC, seq ASC`,
          )
          .all(raceId, tag)
        : this.#db
          .prepare(
            `SELECT race_id, tag, timer, seq, ns, id, code, elapsed_ns
             FROM race_tag_signals
             WHERE race_id = ?
             ORDER BY tag ASC, timer ASC, seq ASC`,
          )
          .all(raceId)
    ) as Array<{
      race_id: string;
      tag: string;
      timer: string;
      seq: bigint;
      ns: bigint;
      id: string | null;
      code: bigint | null;
      elapsed_ns: bigint | null;
    }>;

    return Promise.resolve(
      rows.map((r) => {
        const sig: TimeSignal = {
          raceId: r.race_id,
          timer: r.timer,
          tag: r.tag,
          ns: BigInt(r.ns),
          seq: BigInt(r.seq),
        };
        if (r.id !== null) sig.id = r.id;
        if (r.code !== null) sig.code = Number(r.code);
        if (r.elapsed_ns != null) sig.elapsedNs = BigInt(r.elapsed_ns);
        return sig;
      }),
    );
  }

  saveRaceGateSignal(
    signal: GateSignal & { raceId: string },
  ): Promise<{ inserted: boolean }> {
    return this.saveRaceGateSignals([signal]).then((r) => r[0]);
  }

  saveRaceGateSignals(
    signals: (GateSignal & { raceId: string })[],
  ): Promise<{ inserted: boolean }[]> {
    if (signals.length === 0) return Promise.resolve([]);
    const results = this.#inTransaction(() => {
      const stmt = this.#db.prepare(
        `INSERT OR IGNORE INTO race_gate_signals (
          race_id, timer, id, prefix_0, prefix_1, ns, code, seq,
          matched_athlete_id, deviation_ns
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const bumped = new Set<string>();
      const out = signals.map((signal) => {
        const res = stmt.run(
          signal.raceId,
          signal.timer,
          signal.id,
          Number(signal.prefix[0]),
          Number(signal.prefix[1]),
          BigInt(signal.ns),
          Number(signal.code),
          BigInt(signal.seq),
          signal.matchedAthleteId ?? null,
          signal.deviationNs !== undefined ? BigInt(signal.deviationNs) : null,
        );
        const inserted = Number(res.changes) > 0;
        if (inserted) bumped.add(signal.raceId);
        return { inserted };
      });
      for (const raceId of bumped) this.#bumpCursor(raceId);
      return out;
    });
    return Promise.resolve(results);
  }

  listRaceGateSignals(raceId: string): Promise<GateSignal[]> {
    const rows = this.#db
      .prepare(
        `SELECT race_id, timer, id, prefix_0, prefix_1, ns, code, seq,
                matched_athlete_id, deviation_ns
         FROM race_gate_signals
         WHERE race_id = ?
         ORDER BY timer ASC, id ASC`,
      )
      .all(raceId) as Array<{
        race_id: string;
        timer: string;
        id: string;
        prefix_0: bigint;
        prefix_1: bigint;
        ns: bigint;
        code: bigint;
        seq: bigint;
        matched_athlete_id: string | null;
        deviation_ns: bigint | null;
      }>;

    return Promise.resolve(
      rows.map((r) => {
        const gs: GateSignal = {
          id: r.id,
          raceId: r.race_id,
          timer: r.timer,
          prefix: [Number(r.prefix_0), Number(r.prefix_1)],
          ns: BigInt(r.ns),
          code: Number(r.code),
          seq: BigInt(r.seq),
        };
        if (r.matched_athlete_id !== null) {
          gs.matchedAthleteId = r.matched_athlete_id;
        }
        if (r.deviation_ns !== null) {
          gs.deviationNs = BigInt(r.deviation_ns);
        }
        return gs;
      }),
    );
  }

  updateRaceGateSignalMatch(
    raceId: string,
    timer: string,
    signalId: string,
    match: { athleteId: string; deviationNs: bigint } | null,
  ): Promise<void> {
    return this.updateRaceGateSignalMatches(raceId, [{ timer, signalId, match }]);
  }

  updateRaceGateSignalMatches(
    raceId: string,
    updates: Array<{
      timer: string;
      signalId: string;
      match: { athleteId: string; deviationNs: bigint } | null;
    }>,
  ): Promise<void> {
    if (updates.length === 0) return Promise.resolve();
    this.#inTransaction(() => {
      const stmt = this.#db.prepare(
        `UPDATE race_gate_signals
         SET matched_athlete_id = ?, deviation_ns = ?
         WHERE race_id = ? AND timer = ? AND id = ?`,
      );
      let changed = false;
      for (const u of updates) {
        const res = stmt.run(
          u.match ? u.match.athleteId : null,
          u.match ? BigInt(u.match.deviationNs) : null,
          raceId,
          u.timer,
          u.signalId,
        );
        if (Number(res.changes) > 0) changed = true;
      }
      if (changed) this.#bumpCursor(raceId);
    });
    return Promise.resolve();
  }

  saveRaceResult(result: RaceResultRecord): Promise<void> {
    return this.saveRaceResults([result]);
  }

  saveRaceResults(results: RaceResultRecord[]): Promise<void> {
    if (results.length === 0) return Promise.resolve();
    this.#inTransaction(() => {
      const stmt = this.#db.prepare(
        `INSERT INTO race_results (race_id, athlete_id, data) VALUES (?, ?, ?)
         ON CONFLICT(race_id, athlete_id) DO UPDATE SET data = excluded.data
         WHERE race_results.data <> excluded.data`,
      );
      for (const result of results) {
        const data = stringifyWithBigInt(normalizeRaceResult(result));
        stmt.run(result.raceId, result.athleteId, data);
      }
    });
    return Promise.resolve();
  }

  listRaceResults(raceId: string): Promise<RaceResultRecord[]> {
    const rows = this.#db
      .prepare(
        "SELECT data FROM race_results WHERE race_id = ? ORDER BY athlete_id ASC",
      )
      .all(raceId) as { data: string }[];
    return Promise.resolve(
      rows.map((r) =>
        normalizeRaceResult(parseWithBigInt<RaceResultRecord>(r.data))
      ),
    );
  }

  getRaceSignalCursor(raceId: string): Promise<number> {
    const row = this.#db
      .prepare("SELECT cursor FROM race_signal_cursors WHERE race_id = ?")
      .get(raceId) as { cursor: bigint } | undefined;
    return Promise.resolve(row ? Number(row.cursor) : 0);
  }

  appendRaceSignalChunk(
    raceId: string,
    chunk: Omit<SignalChunk, "seq">,
  ): Promise<SignalChunk> {
    const createdAt = chunk.createdAt ?? new Date().toISOString();
    const inserted = this.#inTransaction(() => {
      const row = this.#db
        .prepare("SELECT MAX(seq) AS maxSeq FROM race_signal_chunks WHERE race_id = ?")
        .get(raceId) as { maxSeq: bigint | number | null } | undefined;
      const seq = Number(row?.maxSeq ?? 0) + 1;
      this.#db
        .prepare(
          `INSERT INTO race_signal_chunks (
            race_id, seq, name, line_count, from_ns, until_ns, raw_name, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          raceId,
          seq,
          chunk.name,
          chunk.lines,
          chunk.fromNs ?? null,
          chunk.untilNs ?? null,
          chunk.raw ?? null,
          createdAt,
        );
      this.#bumpCursor(raceId);
      return {
        seq,
        name: chunk.name,
        lines: chunk.lines,
        ...(chunk.fromNs ? { fromNs: chunk.fromNs } : {}),
        ...(chunk.untilNs ? { untilNs: chunk.untilNs } : {}),
        ...(chunk.raw ? { raw: chunk.raw } : {}),
        createdAt,
      };
    });
    return Promise.resolve(inserted);
  }

  replaceRaceSignalChunks(raceId: string, chunks: SignalChunk[]): Promise<void> {
    this.#inTransaction(() => {
      this.#db
        .prepare("DELETE FROM race_signal_chunks WHERE race_id = ?")
        .run(raceId);
      const stmt = this.#db.prepare(
        `INSERT INTO race_signal_chunks (
          race_id, seq, name, line_count, from_ns, until_ns, raw_name, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const c of chunks) {
        stmt.run(
          raceId,
          c.seq,
          c.name,
          c.lines,
          c.fromNs ?? null,
          c.untilNs ?? null,
          c.raw ?? null,
          c.createdAt ?? new Date().toISOString(),
        );
      }
      this.#bumpCursor(raceId);
    });
    return Promise.resolve();
  }

  listRaceSignalChunks(raceId: string, afterSeq = 0): Promise<SignalChunk[]> {
    const rows = this.#db
      .prepare(
        `SELECT seq, name, line_count, from_ns, until_ns, raw_name, created_at
         FROM race_signal_chunks
         WHERE race_id = ? AND seq > ?
         ORDER BY seq ASC`,
      )
      .all(raceId, afterSeq) as {
        seq: bigint | number;
        name: string;
        line_count: bigint | number;
        from_ns: string | null;
        until_ns: string | null;
        raw_name: string | null;
        created_at: string;
      }[];
    return Promise.resolve(
      rows.map((r) => ({
        seq: Number(r.seq),
        name: r.name,
        lines: Number(r.line_count),
        ...(r.from_ns ? { fromNs: r.from_ns } : {}),
        ...(r.until_ns ? { untilNs: r.until_ns } : {}),
        ...(r.raw_name ? { raw: r.raw_name } : {}),
        createdAt: r.created_at,
      })),
    );
  }

  saveRaceEvent(
    raceId: string,
    event: TimeSignalEvent,
  ): Promise<{ inserted: boolean }> {
    return this.saveRaceEvents(raceId, [event]).then((r) => r[0]);
  }

  saveRaceEvents(
    raceId: string,
    events: TimeSignalEvent[],
  ): Promise<{ inserted: boolean }[]> {
    if (events.length === 0) return Promise.resolve([]);
    const results = this.#inTransaction(() => {
      const stmt = this.#db.prepare(
        `INSERT OR IGNORE INTO race_events (race_id, id, ns, at, op, by, src, data)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const nowIso = Temporal.Now.instant().toString();
      let anyInserted = false;
      const out = events.map((event) => {
        const res = stmt.run(
          raceId,
          event.id,
          event.ns.toString(),
          nowIso,
          event.op,
          signalActor(event),
          event.src,
          stringifyTimeSignal(event),
        );
        const inserted = Number(res.changes ?? 0) > 0;
        if (inserted) anyInserted = true;
        return { inserted };
      });
      if (anyInserted) this.#bumpCursor(raceId);
      return out;
    });
    return Promise.resolve(results);
  }

  listRaceEvents(raceId: string): Promise<TimeSignalEvent[]> {
    const rows = this.#db
      .prepare("SELECT data FROM race_events WHERE race_id = ?")
      .all(raceId) as { data: string }[];
    const events = rows.map((r) => parseTimeSignal(JSON.parse(r.data)));
    events.sort(compareSignalEvents);
    return Promise.resolve(events);
  }

  async watchRace(
    raceId: string,
    onChange: () => void,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted || this.#closed) return;
    let lastCursor = await this.getRaceSignalCursor(raceId);

    await new Promise<void>((resolve) => {
      let timerId: ReturnType<typeof setTimeout> | undefined;
      let done = false;

      const finish = () => {
        if (done) return;
        done = true;
        if (timerId !== undefined) clearTimeout(timerId);
        signal?.removeEventListener("abort", finish);
        this.#activeWatchClosers.delete(finish);
        resolve();
      };

      signal?.addEventListener("abort", finish, { once: true });
      this.#activeWatchClosers.add(finish);

      const tick = async () => {
        if (done || signal?.aborted || this.#closed) {
          finish();
          return;
        }
        try {
          const nextCursor = await this.getRaceSignalCursor(raceId);
          if (done || signal?.aborted || this.#closed) {
            finish();
            return;
          }
          if (nextCursor > lastCursor) {
            lastCursor = nextCursor;
            onChange();
          }
        } catch {
          if (this.#closed) {
            finish();
            return;
          }
        }
        if (!done && !signal?.aborted && !this.#closed) {
          timerId = setTimeout(tick, this.#watchIntervalMs);
        }
      };

      timerId = setTimeout(tick, this.#watchIntervalMs);
    });
  }

  close(): Promise<void> {
    this.#closed = true;
    for (const finish of [...this.#activeWatchClosers]) {
      finish();
    }
    this.#activeWatchClosers.clear();
    if (this.#ownsDb) {
      this.#db.close();
    }
    return Promise.resolve();
  }
}
