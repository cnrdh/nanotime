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

export interface D1ResultMeta {
  changes?: number;
  [key: string]: unknown;
}

export interface D1Result<T = Record<string, unknown>> {
  results: T[];
  success: boolean;
  meta: D1ResultMeta;
}

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  run<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
  batch<T = unknown>(
    statements: D1PreparedStatementLike[],
  ): Promise<D1Result<T>[]>;
}

export interface D1StorageOptions {
  watchIntervalMs?: number;
  batchChunkSize?: number;
}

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

export class D1Storage implements StorageBackend {
  readonly cacheKey: object;
  #db: D1DatabaseLike;
  #closed = false;
  #watchIntervalMs: number;
  #batchChunkSize: number;
  #activeWatchClosers = new Set<() => void>();

  constructor(db: D1DatabaseLike, opts: D1StorageOptions = {}) {
    this.cacheKey = db;
    this.#db = db;
    this.#watchIntervalMs = opts.watchIntervalMs ?? 1500;
    this.#batchChunkSize = Math.max(1, opts.batchChunkSize ?? 50);
  }

  async #saveBatch(
    statements: D1PreparedStatementLike[],
    raceIds?: string[],
  ): Promise<{ inserted: boolean }[]> {
    const inserted: { inserted: boolean }[] = [];
    const dirtyRaces = new Set<string>();
    for (let offset = 0; offset < statements.length; offset += this.#batchChunkSize) {
      const chunk = statements.slice(offset, offset + this.#batchChunkSize);
      const results = await this.#db.batch(chunk);
      for (let i = 0; i < chunk.length; i++) {
        const changed = Number(results[i].meta?.changes ?? 0) > 0;
        inserted.push({ inserted: changed });
        if (changed && raceIds) dirtyRaces.add(raceIds[offset + i]);
      }
    }
    if (dirtyRaces.size > 0) {
      const bumpStmts = [...dirtyRaces].map((raceId) =>
        this.#db.prepare(
          `INSERT INTO race_signal_cursors (race_id, cursor) VALUES (?, 1)
           ON CONFLICT(race_id) DO UPDATE SET cursor = cursor + 1`,
        ).bind(raceId)
      );
      await this.#db.batch(bumpStmts);
    }
    return inserted;
  }

  async #bumpCursor(raceId: string): Promise<void> {
    await this.#db
      .prepare(
        `INSERT INTO race_signal_cursors (race_id, cursor) VALUES (?, 1)
         ON CONFLICT(race_id) DO UPDATE SET cursor = cursor + 1`,
      )
      .bind(raceId)
      .run();
  }

  async getOrg(id: string): Promise<Org | null> {
    const row = await this.#db
      .prepare("SELECT data FROM orgs WHERE id = ?")
      .bind(id)
      .first<{ data: string }>();
    return row ? parseWithBigInt<Org>(row.data) : null;
  }

  async saveOrg(org: Org): Promise<void> {
    await this.#db
      .prepare(
        `INSERT INTO orgs (id, data) VALUES (?, ?)
         ON CONFLICT(id) DO UPDATE SET data = excluded.data`,
      )
      .bind(org.id, stringifyWithBigInt(org))
      .run();
  }

  async listOrgs(): Promise<Org[]> {
    const res = await this.#db
      .prepare("SELECT data FROM orgs ORDER BY id ASC")
      .all<{ data: string }>();
    return (res.results ?? []).map((r) => parseWithBigInt<Org>(r.data));
  }

  async saveRace(race: Race): Promise<void> {
    const data = serializeRaceJson(race);
    await this.#db
      .prepare(
        `INSERT INTO races (id, data) VALUES (?, ?)
         ON CONFLICT(id) DO UPDATE SET data = excluded.data`,
      )
      .bind(race.id, data)
      .run();
  }

  async getRace(raceId: string): Promise<Race | null> {
    const row = await this.#db
      .prepare("SELECT data FROM races WHERE id = ?")
      .bind(raceId)
      .first<{ data: string }>();
    return row ? normalizeRaceFromJson(row.data) : null;
  }

  async listRaces(opts?: { limit?: number; reverse?: boolean }): Promise<Race[]> {
    const dir = opts?.reverse ? "DESC" : "ASC";
    const res = opts?.limit !== undefined
      ? await this.#db
        .prepare(`SELECT data FROM races ORDER BY id ${dir} LIMIT ?`)
        .bind(Math.max(0, opts.limit))
        .all<{ data: string }>()
      : await this.#db
        .prepare(`SELECT data FROM races ORDER BY id ${dir}`)
        .all<{ data: string }>();
    return (res.results ?? []).map((r) => normalizeRaceFromJson(r.data));
  }

  async deleteRace(raceId: string): Promise<Race | null> {
    const existing = await this.#db
      .prepare("SELECT data FROM races WHERE id = ?")
      .bind(raceId)
      .first<{ data: string }>();
    if (!existing) return null;
    await this.#db
      .prepare("DELETE FROM races WHERE id = ?")
      .bind(raceId)
      .run();
    return normalizeRaceFromJson(existing.data);
  }

  async saveRaceAthlete(raceId: string, starter: Starter): Promise<void> {
    const data = stringifyWithBigInt(starter);
    await this.#db
      .prepare(
        `INSERT INTO race_athletes (race_id, athlete_id, data) VALUES (?, ?, ?)
         ON CONFLICT(race_id, athlete_id) DO UPDATE SET data = excluded.data`,
      )
      .bind(raceId, starter.id, data)
      .run();
  }

  async saveRaceAthletes(raceId: string, starters: Starter[]): Promise<number> {
    if (starters.length === 0) return 0;
    const sql =
      `INSERT INTO race_athletes (race_id, athlete_id, data) VALUES (?, ?, ?)
       ON CONFLICT(race_id, athlete_id) DO UPDATE SET data = excluded.data`;
    for (let i = 0; i < starters.length; i += this.#batchChunkSize) {
      const chunk = starters.slice(i, i + this.#batchChunkSize);
      const stmts = chunk.map((starter) =>
        this.#db.prepare(sql).bind(raceId, starter.id, stringifyWithBigInt(starter))
      );
      await this.#db.batch(stmts);
    }
    return starters.length;
  }

  async getRaceAthlete(raceId: string, athleteId: string): Promise<Starter | null> {
    const row = await this.#db
      .prepare(
        "SELECT data FROM race_athletes WHERE race_id = ? AND athlete_id = ?",
      )
      .bind(raceId, athleteId)
      .first<{ data: string }>();
    return row ? normalizeStarter(parseWithBigInt<Starter>(row.data)) : null;
  }

  async listRaceAthletes(raceId: string, athleteId?: string): Promise<Starter[]> {
    if (athleteId !== undefined) {
      const row = await this.#db
        .prepare(
          "SELECT data FROM race_athletes WHERE race_id = ? AND athlete_id = ?",
        )
        .bind(raceId, athleteId)
        .first<{ data: string }>();
      return row ? [normalizeStarter(parseWithBigInt<Starter>(row.data))] : [];
    }
    const res = await this.#db
      .prepare(
        "SELECT data FROM race_athletes WHERE race_id = ? ORDER BY athlete_id ASC",
      )
      .bind(raceId)
      .all<{ data: string }>();
    return (res.results ?? []).map((r) =>
      normalizeStarter(parseWithBigInt<Starter>(r.data))
    );
  }

  async deleteRaceAthlete(raceId: string, athleteId: string): Promise<boolean> {
    const res = await this.#db
      .prepare(
        "DELETE FROM race_athletes WHERE race_id = ? AND athlete_id = ?",
      )
      .bind(raceId, athleteId)
      .run();
    return Number(res.meta?.changes ?? 0) > 0;
  }

  async saveIncident(incident: EmitIncident): Promise<{ inserted: boolean }> {
    return (await this.saveIncidents([incident]))[0];
  }

  async saveIncidents(incidents: (EmitIncident)[]): Promise<{ inserted: boolean }[]> {
    return this.#saveBatch(incidents.map(x => this.#incidentStatement(x)));
  }

  #incidentStatement(incident: EmitIncident): D1PreparedStatementLike {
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
    return this.#db
      .prepare(
        `INSERT OR IGNORE INTO incidents (
          unit_id, year, month, day, id, incident_number, post_code,
          message_type, original_message, server_timestamp,
          incident_timestamp, transponder_number
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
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
  }

  async hasIncident(
    unitId: number,
    serverTimeStamp: string,
    incidentId: number,
  ): Promise<boolean> {
    const { year, month, day } = parseServerDateParts(serverTimeStamp);
    const row = await this.#db
      .prepare(
        `SELECT 1 AS found FROM incidents
         WHERE unit_id = ? AND year = ? AND month = ? AND day = ? AND id = ?
         LIMIT 1`,
      )
      .bind(unitId, year, month, day, incidentId)
      .first<{ found: number }>();
    return row !== null;
  }

  async listIncidentsOfDay(params: {
    serial: number;
    year: number;
    month: number;
    day: number;
  }): Promise<EmitIncidentRecord[]> {
    const res = await this.#db
      .prepare(
        `SELECT unit_id, year, month, day, id, incident_number, post_code,
                message_type, original_message, server_timestamp,
                incident_timestamp, transponder_number
         FROM incidents
         WHERE unit_id = ? AND year = ? AND month = ? AND day = ?
         ORDER BY id ASC`,
      )
      .bind(params.serial, params.year, params.month, params.day)
      .all<{
        unit_id: number;
        year: number;
        month: number;
        day: number;
        id: number;
        incident_number: number;
        post_code: number;
        message_type: string;
        original_message: string;
        server_timestamp: string;
        incident_timestamp: string | null;
        transponder_number: number | null;
      }>();

    return (res.results ?? []).map((r) =>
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
    );
  }

  async getPollCheckpoint(serial: number, scope?: string): Promise<PollCheckpoint | null> {
    if (scope !== undefined) {
      const row = await this.#db.prepare("SELECT data FROM scoped_poll_checkpoints WHERE scope = ? AND serial = ?")
        .bind(scope, serial).first<{ data: string }>();
      return row ? JSON.parse(row.data) : null;
    }
    const row = await this.#db
      .prepare(
        `SELECT serial, next_request, next_set, last_incident_id,
                last_incident_number, updated_at
         FROM poll_checkpoints WHERE serial = ?`,
      )
      .bind(serial)
      .first<{
        serial: number;
        next_request: string;
        next_set: string | null;
        last_incident_id: number | null;
        last_incident_number: number | null;
        updated_at: string;
      }>();
    if (!row) return null;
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
    return cp;
  }

  async savePollCheckpoint(checkpoint: PollCheckpoint, scope?: string): Promise<void> {
    if (scope !== undefined) {
      await this.#db.prepare(`INSERT INTO scoped_poll_checkpoints (scope, serial, data) VALUES (?, ?, ?)
        ON CONFLICT(scope, serial) DO UPDATE SET data = excluded.data`)
        .bind(scope, checkpoint.serial, JSON.stringify(checkpoint)).run();
      return;
    }
    await this.#db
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
      .bind(
        checkpoint.serial,
        checkpoint.nextRequest,
        checkpoint.nextSet ?? null,
        checkpoint.lastIncidentId ?? null,
        checkpoint.lastIncidentNumber ?? null,
        checkpoint.updatedAt,
      )
      .run();
  }

  async saveRaceTagSignal(signal: TimeSignal & { raceId: string }): Promise<{ inserted: boolean }> {
    return (await this.saveRaceTagSignals([signal]))[0];
  }

  async saveRaceTagSignals(signals: (TimeSignal & { raceId: string })[]): Promise<{ inserted: boolean }[]> {
    return this.#saveBatch(signals.map(x => this.#tagStatement(x)), signals.map(x => x.raceId));
  }

  #tagStatement(signal: TimeSignal & { raceId: string }): D1PreparedStatementLike {
    return this.#db
      .prepare(
        `INSERT OR IGNORE INTO race_tag_signals (
          race_id, tag, timer, seq, ns, id, code, elapsed_ns
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        signal.raceId,
        signal.tag,
        signal.timer,
        BigInt(signal.seq).toString(),
        BigInt(signal.ns).toString(),
        signal.id ?? null,
        signal.code ?? null,
        signal.elapsedNs?.toString() ?? null,
      );
  }

  async listRaceTagSignals(raceId: string, tag?: string): Promise<TimeSignal[]> {
    const res = tag !== undefined
      ? await this.#db
        .prepare(
          `SELECT race_id, tag, timer, seq, ns, id, code, elapsed_ns
           FROM race_tag_signals
           WHERE race_id = ? AND tag = ?
           ORDER BY tag ASC, timer ASC`,
        )
        .bind(raceId, tag)
        .all<{
          race_id: string;
          tag: string;
          timer: string;
          seq: string;
          ns: string;
          id: string | null;
          code: number | null;
          elapsed_ns: string | null;
        }>()
      : await this.#db
        .prepare(
          `SELECT race_id, tag, timer, seq, ns, id, code, elapsed_ns
           FROM race_tag_signals
           WHERE race_id = ?
           ORDER BY tag ASC, timer ASC`,
        )
        .bind(raceId)
        .all<{
          race_id: string;
          tag: string;
          timer: string;
          seq: string;
          ns: string;
          id: string | null;
          code: number | null;
          elapsed_ns: string | null;
        }>();

    const signals = (res.results ?? []).map((r) => {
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
    });

    signals.sort((a, b) => {
      if (a.tag !== b.tag) return a.tag < b.tag ? -1 : 1;
      if (a.timer !== b.timer) return a.timer < b.timer ? -1 : 1;
      return a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : 0;
    });

    return signals;
  }

  async saveRaceGateSignal(signal: GateSignal & { raceId: string }): Promise<{ inserted: boolean }> {
    return (await this.saveRaceGateSignals([signal]))[0];
  }

  async saveRaceGateSignals(signals: (GateSignal & { raceId: string })[]): Promise<{ inserted: boolean }[]> {
    return this.#saveBatch(signals.map(x => this.#gateStatement(x)), signals.map(x => x.raceId));
  }

  #gateStatement(signal: GateSignal & { raceId: string }): D1PreparedStatementLike {
    return this.#db
      .prepare(
        `INSERT OR IGNORE INTO race_gate_signals (
          race_id, timer, id, prefix_0, prefix_1, ns, code, seq,
          matched_athlete_id, deviation_ns
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        signal.raceId,
        signal.timer,
        signal.id,
        Number(signal.prefix[0]),
        Number(signal.prefix[1]),
        BigInt(signal.ns).toString(),
        Number(signal.code),
        BigInt(signal.seq).toString(),
        signal.matchedAthleteId ?? null,
        signal.deviationNs !== undefined
          ? BigInt(signal.deviationNs).toString()
          : null,
      );
  }

  async listRaceGateSignals(raceId: string): Promise<GateSignal[]> {
    const res = await this.#db
      .prepare(
        `SELECT race_id, timer, id, prefix_0, prefix_1, ns, code, seq,
                matched_athlete_id, deviation_ns
         FROM race_gate_signals
         WHERE race_id = ?
         ORDER BY timer ASC, id ASC`,
      )
      .bind(raceId)
      .all<{
        race_id: string;
        timer: string;
        id: string;
        prefix_0: number;
        prefix_1: number;
        ns: string;
        code: number;
        seq: string;
        matched_athlete_id: string | null;
        deviation_ns: string | null;
      }>();

    return (res.results ?? []).map((r) => {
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
    });
  }

  async updateRaceGateSignalMatch(
    raceId: string,
    timer: string,
    signalId: string,
    match: { athleteId: string; deviationNs: bigint } | null,
  ): Promise<void> {
    await this.updateRaceGateSignalMatches(raceId, [{ timer, signalId, match }]);
  }

  async updateRaceGateSignalMatches(
    raceId: string,
    updates: Array<{
      timer: string;
      signalId: string;
      match: { athleteId: string; deviationNs: bigint } | null;
    }>,
  ): Promise<void> {
    if (updates.length === 0) return;
    const stmts = updates.map((u) =>
      this.#db
        .prepare(
          `UPDATE race_gate_signals
           SET matched_athlete_id = ?, deviation_ns = ?
           WHERE race_id = ? AND timer = ? AND id = ?`,
        )
        .bind(
          u.match ? u.match.athleteId : null,
          u.match ? BigInt(u.match.deviationNs).toString() : null,
          raceId,
          u.timer,
          u.signalId,
        )
    );
    await this.#saveBatch(stmts, updates.map(() => raceId));
  }

  async saveRaceResult(result: RaceResultRecord): Promise<void> {
    await this.saveRaceResults([result]);
  }

  async saveRaceResults(results: RaceResultRecord[]): Promise<void> {
    await this.#saveBatch(results.map(result => this.#db.prepare(
      `INSERT INTO race_results (race_id, athlete_id, data) VALUES (?, ?, ?)
       ON CONFLICT(race_id, athlete_id) DO UPDATE SET data = excluded.data
       WHERE race_results.data <> excluded.data`,
    ).bind(result.raceId, result.athleteId, stringifyWithBigInt(normalizeRaceResult(result)))));
  }

  async listRaceResults(raceId: string): Promise<RaceResultRecord[]> {
    const res = await this.#db
      .prepare(
        "SELECT data FROM race_results WHERE race_id = ? ORDER BY athlete_id ASC",
      )
      .bind(raceId)
      .all<{ data: string }>();
    return (res.results ?? []).map((r) =>
      normalizeRaceResult(parseWithBigInt<RaceResultRecord>(r.data))
    );
  }

  async getRaceSignalCursor(raceId: string): Promise<number> {
    const row = await this.#db
      .prepare("SELECT cursor FROM race_signal_cursors WHERE race_id = ?")
      .bind(raceId)
      .first<{ cursor: number }>();
    return row ? Number(row.cursor) : 0;
  }

  async appendRaceSignalChunk(
    raceId: string,
    chunk: Omit<SignalChunk, "seq">,
  ): Promise<SignalChunk> {
    const createdAt = chunk.createdAt ?? new Date().toISOString();
    const row = await this.#db
      .prepare(
        `INSERT INTO race_signal_chunks (
          race_id, seq, name, line_count, from_ns, until_ns, raw_name, created_at
        )
        SELECT ?, COALESCE(MAX(seq), 0) + 1, ?, ?, ?, ?, ?, ?
        FROM race_signal_chunks
        WHERE race_id = ?
        RETURNING seq`,
      )
      .bind(
        raceId,
        chunk.name,
        chunk.lines,
        chunk.fromNs ?? null,
        chunk.untilNs ?? null,
        chunk.raw ?? null,
        createdAt,
        raceId,
      )
      .first<{ seq: number }>();
    const seq = Number(row?.seq ?? 1);
    await this.#bumpCursor(raceId);
    return {
      seq,
      name: chunk.name,
      lines: chunk.lines,
      ...(chunk.fromNs ? { fromNs: chunk.fromNs } : {}),
      ...(chunk.untilNs ? { untilNs: chunk.untilNs } : {}),
      ...(chunk.raw ? { raw: chunk.raw } : {}),
      createdAt,
    };
  }

  async replaceRaceSignalChunks(raceId: string, chunks: SignalChunk[]): Promise<void> {
    const deleteStmt = this.#db
      .prepare("DELETE FROM race_signal_chunks WHERE race_id = ?")
      .bind(raceId);
    if (chunks.length === 0) {
      await deleteStmt.run();
      await this.#bumpCursor(raceId);
      return;
    }
    const insertStmts = chunks.map((c) =>
      this.#db
        .prepare(
          `INSERT INTO race_signal_chunks (
            race_id, seq, name, line_count, from_ns, until_ns, raw_name, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          raceId,
          c.seq,
          c.name,
          c.lines,
          c.fromNs ?? null,
          c.untilNs ?? null,
          c.raw ?? null,
          c.createdAt ?? new Date().toISOString(),
        )
    );
    const firstChunkSize = Math.max(1, this.#batchChunkSize - 1);
    await this.#db.batch([deleteStmt, ...insertStmts.slice(0, firstChunkSize)]);
    for (let offset = firstChunkSize; offset < insertStmts.length; offset += this.#batchChunkSize) {
      await this.#db.batch(insertStmts.slice(offset, offset + this.#batchChunkSize));
    }
    await this.#bumpCursor(raceId);
  }

  async listRaceSignalChunks(raceId: string, afterSeq = 0): Promise<SignalChunk[]> {
    try {
      const res = await this.#db
        .prepare(
          `SELECT seq, name, line_count, from_ns, until_ns, raw_name, created_at
           FROM race_signal_chunks
           WHERE race_id = ? AND seq > ?
           ORDER BY seq ASC`,
        )
        .bind(raceId, afterSeq)
        .all<{
          seq: number;
          name: string;
          line_count: number;
          from_ns: string | null;
          until_ns: string | null;
          raw_name: string | null;
          created_at: string;
        }>();
      return (res.results ?? []).map((r) => ({
        seq: Number(r.seq),
        name: r.name,
        lines: Number(r.line_count),
        ...(r.from_ns ? { fromNs: r.from_ns } : {}),
        ...(r.until_ns ? { untilNs: r.until_ns } : {}),
        ...(r.raw_name ? { raw: r.raw_name } : {}),
        createdAt: r.created_at,
      }));
    } catch (err) {
      if (String(err).includes("no such table")) return [];
      throw err;
    }
  }

  async saveRaceEvent(
    raceId: string,
    event: TimeSignalEvent,
  ): Promise<{ inserted: boolean }> {
    return (await this.saveRaceEvents(raceId, [event]))[0];
  }

  async saveRaceEvents(
    raceId: string,
    events: TimeSignalEvent[],
  ): Promise<{ inserted: boolean }[]> {
    if (events.length === 0) return [];
    const nowIso = Temporal.Now.instant().toString();
    const stmts = events.map((event) =>
      this.#db
        .prepare(
          `INSERT OR IGNORE INTO race_events (race_id, id, ns, at, op, by, src, data)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          raceId,
          event.id,
          event.ns.toString(),
          nowIso,
          event.op,
          signalActor(event),
          event.src,
          stringifyTimeSignal(event),
        )
    );
    return this.#saveBatch(stmts, events.map(() => raceId));
  }

  async listRaceEvents(raceId: string): Promise<TimeSignalEvent[]> {
    try {
      const res = await this.#db
        .prepare("SELECT data FROM race_events WHERE race_id = ?")
        .bind(raceId)
        .all<{ data: string }>();
      const events = (res.results ?? []).map(
        (r) => parseTimeSignal(JSON.parse(r.data)),
      );
      events.sort(compareSignalEvents);
      return events;
    } catch (err) {
      if (String(err).includes("no such table")) return [];
      throw err;
    }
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

      let consecutiveErrors = 0;

      const tick = async () => {
        if (done || signal?.aborted || this.#closed) {
          finish();
          return;
        }
        try {
          const nextCursor = await this.getRaceSignalCursor(raceId);
          consecutiveErrors = 0;
          if (done || signal?.aborted || this.#closed) {
            finish();
            return;
          }
          if (nextCursor > lastCursor) {
            lastCursor = nextCursor;
            onChange();
          }
        } catch {
          consecutiveErrors++;
          if (this.#closed || consecutiveErrors >= 3) {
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
    return Promise.resolve();
  }
}
