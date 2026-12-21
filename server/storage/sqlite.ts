import { DatabaseSync } from "node:sqlite";
import { foldDiacritics } from "../helpers/athlete_similarity.ts";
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
  AppNotification,
  AthleteExternalBinding,
  AthleteRaceLink,
  EmitIncidentRecord,
  ExternalBindingStatus,
  GlobalAthlete,
  IdealResultSummary,
  IdealRunDetail,
  NotificationEventType,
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

interface GlobalAthleteRow {
  ulid: string;
  canonical_name: string;
  gn: string;
  fn: string;
  normalized_name: string;
  birth_year: bigint | number | null;
  gender: string | null;
  club: string | null;
  country: string | null;
  merged_into_ulid: string | null;
  created_at: string;
  updated_at: string;
}

const mapGlobalAthleteRow = (r: GlobalAthleteRow): GlobalAthlete => {
  const out: GlobalAthlete = {
    ulid: r.ulid,
    canonicalName: r.canonical_name,
    gn: r.gn,
    fn: r.fn,
    normalizedName: r.normalized_name,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
  if (r.birth_year !== null && r.birth_year !== undefined) {
    out.birthYear = Number(r.birth_year);
  }
  if (r.gender !== null && r.gender !== undefined) out.gender = r.gender;
  if (r.club !== null && r.club !== undefined) out.club = r.club;
  if (r.country !== null && r.country !== undefined) out.country = r.country;
  if (r.merged_into_ulid !== null && r.merged_into_ulid !== undefined) {
    out.mergedIntoUlid = r.merged_into_ulid;
  }
  return out;
};

interface AthleteRaceLinkRow {
  race_id: string;
  local_athlete_id: string;
  athlete_ulid: string;
  source: string;
  match_confidence: string;
  gn: string;
  fn: string;
  club: string | null;
  birth_year: bigint | number | null;
  gender: string | null;
  country: string | null;
  tags_json: string | null;
  created_at: string;
  updated_at: string;
}

const mapAthleteRaceLinkRow = (r: AthleteRaceLinkRow): AthleteRaceLink => {
  const out: AthleteRaceLink = {
    raceId: r.race_id,
    localAthleteId: r.local_athlete_id,
    athleteUlid: r.athlete_ulid,
    source: r.source,
    matchConfidence: r.match_confidence,
    gn: r.gn,
    fn: r.fn,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
  if (r.club !== null && r.club !== undefined) out.club = r.club;
  if (r.birth_year !== null && r.birth_year !== undefined) {
    out.birthYear = Number(r.birth_year);
  }
  if (r.gender !== null && r.gender !== undefined) out.gender = r.gender;
  if (r.country !== null && r.country !== undefined) out.country = r.country;
  if (r.tags_json !== null && r.tags_json !== undefined) {
    out.tags = (JSON.parse(r.tags_json) as unknown[]).map(String);
  }
  return out;
};

interface ExternalBindingRow {
  id: string;
  athlete_ulid: string;
  provider: string;
  external_id: string;
  external_label: string | null;
  status: string;
  submitted_by_user_id: string | null;
  submitted_by_email: string | null;
  submitted_by_name: string | null;
  note: string | null;
  reviewed_by_email: string | null;
  reviewed_at: string | null;
  created_at: string;
  updated_at: string;
}

const mapExternalBindingRow = (
  r: ExternalBindingRow,
): AthleteExternalBinding => {
  const out: AthleteExternalBinding = {
    id: r.id,
    athleteUlid: r.athlete_ulid,
    provider: r.provider,
    externalId: r.external_id,
    status: r.status as ExternalBindingStatus,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
  if (r.external_label !== null && r.external_label !== undefined) {
    out.externalLabel = r.external_label;
  }
  if (r.submitted_by_user_id !== null && r.submitted_by_user_id !== undefined) {
    out.submittedByUserId = r.submitted_by_user_id;
  }
  if (r.submitted_by_email !== null && r.submitted_by_email !== undefined) {
    out.submittedByEmail = r.submitted_by_email;
  }
  if (r.submitted_by_name !== null && r.submitted_by_name !== undefined) {
    out.submittedByName = r.submitted_by_name;
  }
  if (r.note !== null && r.note !== undefined) out.note = r.note;
  if (r.reviewed_by_email !== null && r.reviewed_by_email !== undefined) {
    out.reviewedByEmail = r.reviewed_by_email;
  }
  if (r.reviewed_at !== null && r.reviewed_at !== undefined) {
    out.reviewedAt = r.reviewed_at;
  }
  return out;
};

interface AppNotificationRow {
  id: string;
  audience_role: string;
  event_type: string;
  actor_email: string;
  actor_name: string | null;
  athlete_ulid: string;
  binding_id: string | null;
  provider: string | null;
  external_id: string | null;
  message_data: string;
  read_by_json: string;
  dismissed_by_json: string;
  created_at: string;
}

const mapNotificationRow = (r: AppNotificationRow): AppNotification => {
  const out: AppNotification = {
    id: r.id,
    audienceRole: r.audience_role,
    eventType: r.event_type as NotificationEventType,
    actorEmail: r.actor_email,
    athleteUlid: r.athlete_ulid,
    messageData: JSON.parse(r.message_data || "{}") as Record<string, unknown>,
    readBy: (JSON.parse(r.read_by_json || "[]") as unknown[]).map(String),
    dismissedBy: (JSON.parse(r.dismissed_by_json || "[]") as unknown[]).map(
      String,
    ),
    createdAt: r.created_at,
  };
  if (r.actor_name !== null && r.actor_name !== undefined) {
    out.actorName = r.actor_name;
  }
  if (r.binding_id !== null && r.binding_id !== undefined) {
    out.bindingId = r.binding_id;
  }
  if (r.provider !== null && r.provider !== undefined) {
    out.provider = r.provider;
  }
  if (r.external_id !== null && r.external_id !== undefined) {
    out.externalId = r.external_id;
  }
  return out;
};

const bindingStatusRank = (status: ExternalBindingStatus): number => {
  switch (status) {
    case "approved":
      return 3;
    case "pending":
      return 2;
    case "rejected":
      return 1;
    default:
      return 0;
  }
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

      CREATE TABLE IF NOT EXISTS global_athletes (
        ulid TEXT PRIMARY KEY,
        canonical_name TEXT NOT NULL,
        gn TEXT NOT NULL,
        fn TEXT NOT NULL,
        normalized_name TEXT NOT NULL,
        birth_year INTEGER,
        gender TEXT,
        club TEXT,
        country TEXT,
        merged_into_ulid TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_global_athletes_norm_name
        ON global_athletes (normalized_name);

      CREATE INDEX IF NOT EXISTS idx_global_athletes_merged
        ON global_athletes (merged_into_ulid);

      CREATE TABLE IF NOT EXISTS athlete_race_links (
        race_id TEXT NOT NULL,
        local_athlete_id TEXT NOT NULL,
        athlete_ulid TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'auto',
        match_confidence TEXT NOT NULL DEFAULT 'new',
        gn TEXT NOT NULL,
        fn TEXT NOT NULL,
        club TEXT,
        birth_year INTEGER,
        gender TEXT,
        country TEXT,
        tags_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (race_id, local_athlete_id)
      );

      CREATE INDEX IF NOT EXISTS idx_athlete_race_links_ulid
        ON athlete_race_links (athlete_ulid);

      CREATE INDEX IF NOT EXISTS idx_athlete_race_links_local
        ON athlete_race_links (local_athlete_id);

      CREATE TABLE IF NOT EXISTS athlete_external_bindings (
        id TEXT PRIMARY KEY,
        athlete_ulid TEXT NOT NULL,
        provider TEXT NOT NULL,
        external_id TEXT NOT NULL,
        external_label TEXT,
        status TEXT NOT NULL,
        submitted_by_user_id TEXT,
        submitted_by_email TEXT,
        submitted_by_name TEXT,
        note TEXT,
        reviewed_by_email TEXT,
        reviewed_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (provider, external_id, athlete_ulid)
      );

      CREATE INDEX IF NOT EXISTS idx_athlete_bindings_ulid
        ON athlete_external_bindings (athlete_ulid);

      CREATE INDEX IF NOT EXISTS idx_athlete_bindings_provider_ext
        ON athlete_external_bindings (provider, external_id, status);

      CREATE INDEX IF NOT EXISTS idx_athlete_bindings_status
        ON athlete_external_bindings (status);

      CREATE TABLE IF NOT EXISTS app_notifications (
        id TEXT PRIMARY KEY,
        audience_role TEXT NOT NULL,
        event_type TEXT NOT NULL,
        actor_email TEXT NOT NULL,
        actor_name TEXT,
        athlete_ulid TEXT NOT NULL,
        binding_id TEXT,
        provider TEXT,
        external_id TEXT,
        message_data TEXT NOT NULL,
        read_by_json TEXT NOT NULL DEFAULT '[]',
        dismissed_by_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_app_notifications_created
        ON app_notifications (audience_role, created_at DESC);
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
    this.#inTransaction(() => {
      this.#db.prepare("DELETE FROM races WHERE id = ?").run(raceId);
      this.#db
        .prepare("DELETE FROM athlete_race_links WHERE race_id = ?")
        .run(raceId);
    });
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

  getGlobalAthlete(ulid: string): Promise<GlobalAthlete | null> {
    const row = this.#db
      .prepare(
        `SELECT ulid, canonical_name, gn, fn, normalized_name, birth_year,
                gender, club, country, merged_into_ulid, created_at, updated_at
         FROM global_athletes WHERE ulid = ?`,
      )
      .get(ulid) as GlobalAthleteRow | undefined;
    return Promise.resolve(row ? mapGlobalAthleteRow(row) : null);
  }

  saveGlobalAthlete(athlete: GlobalAthlete): Promise<void> {
    return this.saveGlobalAthletes([athlete]);
  }

  saveGlobalAthletes(athletes: GlobalAthlete[]): Promise<void> {
    if (athletes.length === 0) return Promise.resolve();
    this.#inTransaction(() => {
      const stmt = this.#db.prepare(
        `INSERT INTO global_athletes (
          ulid, canonical_name, gn, fn, normalized_name, birth_year,
          gender, club, country, merged_into_ulid, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(ulid) DO UPDATE SET
          canonical_name = excluded.canonical_name,
          gn = excluded.gn,
          fn = excluded.fn,
          normalized_name = excluded.normalized_name,
          birth_year = excluded.birth_year,
          gender = excluded.gender,
          club = excluded.club,
          country = excluded.country,
          merged_into_ulid = excluded.merged_into_ulid,
          created_at = excluded.created_at,
          updated_at = excluded.updated_at`,
      );
      for (const a of athletes) {
        stmt.run(
          a.ulid,
          a.canonicalName,
          a.gn,
          a.fn,
          a.normalizedName,
          a.birthYear ?? null,
          a.gender ?? null,
          a.club ?? null,
          a.country ?? null,
          a.mergedIntoUlid ?? null,
          a.createdAt,
          a.updatedAt,
        );
      }
    });
    return Promise.resolve();
  }

  listGlobalAthletes(opts?: {
    query?: string;
    includeMerged?: boolean;
  }): Promise<GlobalAthlete[]> {
    const includeMerged = opts?.includeMerged === true;
    const rows = (
      includeMerged
        ? this.#db
          .prepare(
            `SELECT ulid, canonical_name, gn, fn, normalized_name, birth_year,
                    gender, club, country, merged_into_ulid, created_at, updated_at
             FROM global_athletes
             ORDER BY canonical_name ASC, ulid ASC`,
          )
          .all()
        : this.#db
          .prepare(
            `SELECT ulid, canonical_name, gn, fn, normalized_name, birth_year,
                    gender, club, country, merged_into_ulid, created_at, updated_at
             FROM global_athletes
             WHERE merged_into_ulid IS NULL
             ORDER BY canonical_name ASC, ulid ASC`,
          )
          .all()
    ) as GlobalAthleteRow[];

    const rawQ = opts?.query?.trim().toLowerCase() ?? "";
    const foldedQ = rawQ ? foldDiacritics(rawQ) : "";
    const out: GlobalAthlete[] = [];
    for (const row of rows) {
      const a = mapGlobalAthleteRow(row);
      if (rawQ) {
        const hay = `${a.canonicalName}\n${a.normalizedName}\n${a.ulid}\n${a.club ?? ""}\n${a.country ?? ""}`.toLowerCase();
        const hayFolded = foldDiacritics(hay);
        if (!hay.includes(rawQ) && !hayFolded.includes(foldedQ)) continue;
      }
      out.push(a);
    }
    return Promise.resolve(out);
  }

  findGlobalAthletesByNormalizedName(
    normalizedName: string,
  ): Promise<GlobalAthlete[]> {
    const rows = this.#db
      .prepare(
        `SELECT ulid, canonical_name, gn, fn, normalized_name, birth_year,
                gender, club, country, merged_into_ulid, created_at, updated_at
         FROM global_athletes
         WHERE normalized_name = ? AND merged_into_ulid IS NULL
         ORDER BY ulid ASC`,
      )
      .all(normalizedName) as GlobalAthleteRow[];
    return Promise.resolve(rows.map(mapGlobalAthleteRow));
  }

  getAthleteRaceLink(
    raceId: string,
    localAthleteId: string,
  ): Promise<AthleteRaceLink | null> {
    const row = this.#db
      .prepare(
        `SELECT race_id, local_athlete_id, athlete_ulid, source, match_confidence,
                gn, fn, club, birth_year, gender, country, tags_json, created_at, updated_at
         FROM athlete_race_links
         WHERE race_id = ? AND local_athlete_id = ?`,
      )
      .get(raceId, localAthleteId) as AthleteRaceLinkRow | undefined;
    return Promise.resolve(row ? mapAthleteRaceLinkRow(row) : null);
  }

  saveAthleteRaceLink(link: AthleteRaceLink): Promise<void> {
    return this.saveAthleteRaceLinks([link]);
  }

  saveAthleteRaceLinks(links: AthleteRaceLink[]): Promise<void> {
    if (links.length === 0) return Promise.resolve();
    this.#inTransaction(() => {
      const stmt = this.#db.prepare(
        `INSERT INTO athlete_race_links (
          race_id, local_athlete_id, athlete_ulid, source, match_confidence,
          gn, fn, club, birth_year, gender, country, tags_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(race_id, local_athlete_id) DO UPDATE SET
          athlete_ulid = excluded.athlete_ulid,
          source = excluded.source,
          match_confidence = excluded.match_confidence,
          gn = excluded.gn,
          fn = excluded.fn,
          club = excluded.club,
          birth_year = excluded.birth_year,
          gender = excluded.gender,
          country = excluded.country,
          tags_json = excluded.tags_json,
          created_at = excluded.created_at,
          updated_at = excluded.updated_at`,
      );
      for (const l of links) {
        stmt.run(
          l.raceId,
          l.localAthleteId,
          l.athleteUlid,
          l.source,
          l.matchConfidence,
          l.gn,
          l.fn,
          l.club ?? null,
          l.birthYear ?? null,
          l.gender ?? null,
          l.country ?? null,
          l.tags !== undefined ? JSON.stringify(l.tags) : null,
          l.createdAt,
          l.updatedAt,
        );
      }
    });
    return Promise.resolve();
  }

  deleteAthleteRaceLink(
    raceId: string,
    localAthleteId: string,
  ): Promise<boolean> {
    const res = this.#db
      .prepare(
        "DELETE FROM athlete_race_links WHERE race_id = ? AND local_athlete_id = ?",
      )
      .run(raceId, localAthleteId);
    return Promise.resolve(Number(res.changes) > 0);
  }

  listAthleteRaceLinksByRace(raceId: string): Promise<AthleteRaceLink[]> {
    const rows = this.#db
      .prepare(
        `SELECT race_id, local_athlete_id, athlete_ulid, source, match_confidence,
                gn, fn, club, birth_year, gender, country, tags_json, created_at, updated_at
         FROM athlete_race_links
         WHERE race_id = ?
         ORDER BY local_athlete_id ASC`,
      )
      .all(raceId) as AthleteRaceLinkRow[];
    return Promise.resolve(rows.map(mapAthleteRaceLinkRow));
  }

  listAthleteRaceLinksByUlid(athleteUlid: string): Promise<AthleteRaceLink[]> {
    const rows = this.#db
      .prepare(
        `SELECT race_id, local_athlete_id, athlete_ulid, source, match_confidence,
                gn, fn, club, birth_year, gender, country, tags_json, created_at, updated_at
         FROM athlete_race_links
         WHERE athlete_ulid = ?
         ORDER BY race_id ASC, local_athlete_id ASC`,
      )
      .all(athleteUlid) as AthleteRaceLinkRow[];
    return Promise.resolve(rows.map(mapAthleteRaceLinkRow));
  }

  listAthleteRaceLinksByUlids(
    athleteUlids: string[],
  ): Promise<AthleteRaceLink[]> {
    if (athleteUlids.length === 0) return Promise.resolve([]);
    const unique = [...new Set(athleteUlids)];
    const out: AthleteRaceLink[] = [];
    for (let i = 0; i < unique.length; i += 80) {
      const chunk = unique.slice(i, i + 80);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = this.#db
        .prepare(
          `SELECT race_id, local_athlete_id, athlete_ulid, source, match_confidence,
                  gn, fn, club, birth_year, gender, country, tags_json, created_at, updated_at
           FROM athlete_race_links
           WHERE athlete_ulid IN (${placeholders})`,
        )
        .all(...chunk) as AthleteRaceLinkRow[];
      for (const r of rows) out.push(mapAthleteRaceLinkRow(r));
    }
    out.sort((a, b) =>
      a.raceId.localeCompare(b.raceId) ||
      a.localAthleteId.localeCompare(b.localAthleteId)
    );
    return Promise.resolve(out);
  }

  listAthleteRaceLinksByLocalId(
    localAthleteId: string,
  ): Promise<AthleteRaceLink[]> {
    const rows = this.#db
      .prepare(
        `SELECT race_id, local_athlete_id, athlete_ulid, source, match_confidence,
                gn, fn, club, birth_year, gender, country, tags_json, created_at, updated_at
         FROM athlete_race_links
         WHERE local_athlete_id = ?
         ORDER BY race_id ASC, local_athlete_id ASC`,
      )
      .all(localAthleteId) as AthleteRaceLinkRow[];
    return Promise.resolve(rows.map(mapAthleteRaceLinkRow));
  }

  listAthleteRaceLinksByLocalIds(
    localAthleteIds: string[],
  ): Promise<AthleteRaceLink[]> {
    if (localAthleteIds.length === 0) return Promise.resolve([]);
    const unique = [...new Set(localAthleteIds)];
    const out: AthleteRaceLink[] = [];
    for (let i = 0; i < unique.length; i += 80) {
      const chunk = unique.slice(i, i + 80);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = this.#db
        .prepare(
          `SELECT race_id, local_athlete_id, athlete_ulid, source, match_confidence,
                  gn, fn, club, birth_year, gender, country, tags_json, created_at, updated_at
           FROM athlete_race_links
           WHERE local_athlete_id IN (${placeholders})`,
        )
        .all(...chunk) as AthleteRaceLinkRow[];
      for (const r of rows) out.push(mapAthleteRaceLinkRow(r));
    }
    out.sort((a, b) =>
      a.raceId.localeCompare(b.raceId) ||
      a.localAthleteId.localeCompare(b.localAthleteId)
    );
    return Promise.resolve(out);
  }

  reassignAthleteRaceLinks(fromUlid: string, toUlid: string): Promise<number> {
    if (fromUlid === toUlid) return Promise.resolve(0);
    const now = Temporal.Now.instant().toString();
    const res = this.#db
      .prepare(
        `UPDATE athlete_race_links
         SET athlete_ulid = ?, updated_at = ?
         WHERE athlete_ulid = ?`,
      )
      .run(toUlid, now, fromUlid);
    return Promise.resolve(Number(res.changes ?? 0));
  }

  getExternalBinding(id: string): Promise<AthleteExternalBinding | null> {
    const row = this.#db
      .prepare(
        `SELECT id, athlete_ulid, provider, external_id, external_label, status,
                submitted_by_user_id, submitted_by_email, submitted_by_name,
                note, reviewed_by_email, reviewed_at, created_at, updated_at
         FROM athlete_external_bindings
         WHERE id = ?`,
      )
      .get(id) as ExternalBindingRow | undefined;
    return Promise.resolve(row ? mapExternalBindingRow(row) : null);
  }

  saveExternalBinding(binding: AthleteExternalBinding): Promise<void> {
    this.#db
      .prepare(
        `INSERT INTO athlete_external_bindings (
          id, athlete_ulid, provider, external_id, external_label, status,
          submitted_by_user_id, submitted_by_email, submitted_by_name,
          note, reviewed_by_email, reviewed_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          athlete_ulid = excluded.athlete_ulid,
          provider = excluded.provider,
          external_id = excluded.external_id,
          external_label = excluded.external_label,
          status = excluded.status,
          submitted_by_user_id = excluded.submitted_by_user_id,
          submitted_by_email = excluded.submitted_by_email,
          submitted_by_name = excluded.submitted_by_name,
          note = excluded.note,
          reviewed_by_email = excluded.reviewed_by_email,
          reviewed_at = excluded.reviewed_at,
          created_at = excluded.created_at,
          updated_at = excluded.updated_at`,
      )
      .run(
        binding.id,
        binding.athleteUlid,
        binding.provider,
        binding.externalId,
        binding.externalLabel ?? null,
        binding.status,
        binding.submittedByUserId ?? null,
        binding.submittedByEmail ?? null,
        binding.submittedByName ?? null,
        binding.note ?? null,
        binding.reviewedByEmail ?? null,
        binding.reviewedAt ?? null,
        binding.createdAt,
        binding.updatedAt,
      );
    return Promise.resolve();
  }

  deleteExternalBinding(id: string): Promise<boolean> {
    const res = this.#db
      .prepare("DELETE FROM athlete_external_bindings WHERE id = ?")
      .run(id);
    return Promise.resolve(Number(res.changes ?? 0) > 0);
  }

  listExternalBindings(opts?: {
    athleteUlid?: string;
    provider?: string;
    externalId?: string;
    status?: ExternalBindingStatus;
  }): Promise<AthleteExternalBinding[]> {
    const clauses: string[] = [];
    const params: string[] = [];
    if (opts?.athleteUlid !== undefined) {
      clauses.push("athlete_ulid = ?");
      params.push(opts.athleteUlid);
    }
    if (opts?.provider !== undefined) {
      clauses.push("provider = ?");
      params.push(opts.provider);
    }
    if (opts?.externalId !== undefined) {
      clauses.push("external_id = ?");
      params.push(opts.externalId);
    }
    if (opts?.status !== undefined) {
      clauses.push("status = ?");
      params.push(opts.status);
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.#db
      .prepare(
        `SELECT id, athlete_ulid, provider, external_id, external_label, status,
                submitted_by_user_id, submitted_by_email, submitted_by_name,
                note, reviewed_by_email, reviewed_at, created_at, updated_at
         FROM athlete_external_bindings
         ${whereSql}
         ORDER BY created_at DESC, id ASC`,
      )
      .all(...params) as ExternalBindingRow[];
    return Promise.resolve(rows.map(mapExternalBindingRow));
  }

  reassignExternalBindings(fromUlid: string, toUlid: string): Promise<number> {
    if (fromUlid === toUlid) return Promise.resolve(0);
    const now = Temporal.Now.instant().toString();
    const count = this.#inTransaction(() => {
      const fromRows = (this.#db
        .prepare(
          `SELECT id, athlete_ulid, provider, external_id, external_label, status,
                  submitted_by_user_id, submitted_by_email, submitted_by_name,
                  note, reviewed_by_email, reviewed_at, created_at, updated_at
           FROM athlete_external_bindings
           WHERE athlete_ulid = ?`,
        )
        .all(fromUlid) as ExternalBindingRow[]).map(mapExternalBindingRow);
      if (fromRows.length === 0) return 0;

      const toRows = (this.#db
        .prepare(
          `SELECT id, athlete_ulid, provider, external_id, external_label, status,
                  submitted_by_user_id, submitted_by_email, submitted_by_name,
                  note, reviewed_by_email, reviewed_at, created_at, updated_at
           FROM athlete_external_bindings
           WHERE athlete_ulid = ?`,
        )
        .all(toUlid) as ExternalBindingRow[]).map(mapExternalBindingRow);

      const toMap = new Map<string, AthleteExternalBinding>();
      for (const tb of toRows) {
        toMap.set(`${tb.provider}\0${tb.externalId}`, tb);
      }

      const delStmt = this.#db.prepare(
        "DELETE FROM athlete_external_bindings WHERE id = ?",
      );
      const moveStmt = this.#db.prepare(
        "UPDATE athlete_external_bindings SET athlete_ulid = ?, updated_at = ? WHERE id = ?",
      );

      for (const fb of fromRows) {
        const key = `${fb.provider}\0${fb.externalId}`;
        const tb = toMap.get(key);
        if (!tb) {
          moveStmt.run(toUlid, now, fb.id);
          toMap.set(key, { ...fb, athleteUlid: toUlid, updatedAt: now });
        } else if (
          bindingStatusRank(fb.status) > bindingStatusRank(tb.status)
        ) {
          delStmt.run(tb.id);
          moveStmt.run(toUlid, now, fb.id);
          toMap.set(key, { ...fb, athleteUlid: toUlid, updatedAt: now });
        } else {
          delStmt.run(fb.id);
        }
      }
      return fromRows.length;
    });
    return Promise.resolve(count);
  }

  saveNotification(notification: AppNotification): Promise<void> {
    this.#db
      .prepare(
        `INSERT INTO app_notifications (
          id, audience_role, event_type, actor_email, actor_name,
          athlete_ulid, binding_id, provider, external_id,
          message_data, read_by_json, dismissed_by_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          audience_role = excluded.audience_role,
          event_type = excluded.event_type,
          actor_email = excluded.actor_email,
          actor_name = excluded.actor_name,
          athlete_ulid = excluded.athlete_ulid,
          binding_id = excluded.binding_id,
          provider = excluded.provider,
          external_id = excluded.external_id,
          message_data = excluded.message_data,
          read_by_json = excluded.read_by_json,
          dismissed_by_json = excluded.dismissed_by_json,
          created_at = excluded.created_at`,
      )
      .run(
        notification.id,
        notification.audienceRole,
        notification.eventType,
        notification.actorEmail,
        notification.actorName ?? null,
        notification.athleteUlid,
        notification.bindingId ?? null,
        notification.provider ?? null,
        notification.externalId ?? null,
        JSON.stringify(notification.messageData ?? {}),
        JSON.stringify(notification.readBy ?? []),
        JSON.stringify(notification.dismissedBy ?? []),
        notification.createdAt,
      );
    return Promise.resolve();
  }

  getNotification(id: string): Promise<AppNotification | null> {
    const row = this.#db
      .prepare(
        `SELECT id, audience_role, event_type, actor_email, actor_name,
                athlete_ulid, binding_id, provider, external_id,
                message_data, read_by_json, dismissed_by_json, created_at
         FROM app_notifications WHERE id = ?`,
      )
      .get(id) as AppNotificationRow | undefined;
    return Promise.resolve(row ? mapNotificationRow(row) : null);
  }

  listNotifications(opts?: {
    audienceRole?: string;
    limit?: number;
  }): Promise<AppNotification[]> {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (opts?.audienceRole !== undefined) {
      clauses.push("audience_role = ?");
      params.push(opts.audienceRole);
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limitSql = opts?.limit !== undefined ? "LIMIT ?" : "";
    if (opts?.limit !== undefined) {
      params.push(Math.max(0, opts.limit));
    }
    const rows = this.#db
      .prepare(
        `SELECT id, audience_role, event_type, actor_email, actor_name,
                athlete_ulid, binding_id, provider, external_id,
                message_data, read_by_json, dismissed_by_json, created_at
         FROM app_notifications
         ${whereSql}
         ORDER BY created_at DESC, id DESC
         ${limitSql}`,
      )
      .all(...params) as AppNotificationRow[];
    return Promise.resolve(rows.map(mapNotificationRow));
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
