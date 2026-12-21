import { foldDiacritics } from "../helpers/athlete_similarity.ts";
import { parseEmitText } from "../ingest/emit/parse.ts";
import type { EmitIncident } from "../ingest/emit/types.ts";
import type { GateSignal, TimeSignal } from "../kv/time_signal.ts";
import {
  compareSignalEvents,
  parseTimeSignal,
  serializeTimeSignal,
  type TimeSignalEvent,
  type TimeSignalJson,
} from "../timing/signal_event.ts";
import type { Org, Race, SignalChunk, Starter } from "../types.ts";
import type {
  AppNotification,
  AthleteExternalBinding,
  AthleteRaceLink,
  EmitIncidentRecord,
  ExternalBindingStatus,
  GlobalAthlete,
  PollCheckpoint,
  RaceResultRecord,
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

const cloneWithBigInt = <T>(value: T): T =>
  JSON.parse(JSON.stringify(value, bigintReplacer), bigintReviver) as T;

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

const serializeRace = (race: Race): Record<string, unknown> => {
  const fromStr = toZonedString(race.active.from, race.active.timeZone);
  const untilStr = toZonedString(race.active.until, race.active.timeZone);
  return cloneWithBigInt({
    ...race,
    active: {
      from: fromStr,
      until: untilStr,
      timeZone: race.active.timeZone,
    },
  });
};

const normalizeRace = (raw: Record<string, unknown>): Race => {
  const cloned = cloneWithBigInt(raw);
  const active = cloned.active as {
    from: string;
    until: string;
    timeZone: string;
  };
  return {
    ...cloned,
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
    transponderNumber = typeof parsed.N === "number" && Number.isFinite(parsed.N)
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

const normalizeTimeSignal = (
  signal: TimeSignal & { raceId: string },
): TimeSignal => {
  const out: TimeSignal = {
    raceId: String(signal.raceId),
    timer: String(signal.timer),
    tag: String(signal.tag),
    ns: BigInt(signal.ns),
    seq: BigInt(signal.seq),
  };
  if (signal.id !== undefined) out.id = String(signal.id);
  if (signal.code !== undefined) out.code = Number(signal.code);
  if (signal.elapsedNs !== undefined) out.elapsedNs = BigInt(signal.elapsedNs);
  return out;
};

const normalizeGateSignal = (
  signal: GateSignal,
  raceId: string,
): GateSignal => {
  const out: GateSignal = {
    id: String(signal.id),
    raceId: String(signal.raceId ?? raceId),
    timer: String(signal.timer),
    prefix: [Number(signal.prefix[0]), Number(signal.prefix[1])],
    ns: BigInt(signal.ns),
    code: Number(signal.code),
    seq: BigInt(signal.seq),
  };
  if (
    signal.matchedAthleteId !== undefined && signal.matchedAthleteId !== null
  ) {
    out.matchedAthleteId = String(signal.matchedAthleteId);
  }
  if (signal.deviationNs !== undefined && signal.deviationNs !== null) {
    out.deviationNs = BigInt(signal.deviationNs);
  }
  return out;
};

const normalizeGlobalAthlete = (raw: GlobalAthlete): GlobalAthlete => {
  const out: GlobalAthlete = {
    ulid: String(raw.ulid),
    canonicalName: String(raw.canonicalName),
    gn: String(raw.gn),
    fn: String(raw.fn),
    normalizedName: String(raw.normalizedName),
    createdAt: String(raw.createdAt),
    updatedAt: String(raw.updatedAt),
  };
  if (raw.birthYear !== undefined && raw.birthYear !== null) {
    out.birthYear = Number(raw.birthYear);
  }
  if (raw.gender !== undefined && raw.gender !== null) {
    out.gender = String(raw.gender);
  }
  if (raw.club !== undefined && raw.club !== null) {
    out.club = String(raw.club);
  }
  if (raw.country !== undefined && raw.country !== null) {
    out.country = String(raw.country);
  }
  if (raw.mergedIntoUlid !== undefined && raw.mergedIntoUlid !== null) {
    out.mergedIntoUlid = String(raw.mergedIntoUlid);
  }
  return out;
};

const normalizeAthleteRaceLink = (raw: AthleteRaceLink): AthleteRaceLink => {
  const out: AthleteRaceLink = {
    raceId: String(raw.raceId),
    localAthleteId: String(raw.localAthleteId),
    athleteUlid: String(raw.athleteUlid),
    source: String(raw.source),
    matchConfidence: String(raw.matchConfidence),
    gn: String(raw.gn),
    fn: String(raw.fn),
    createdAt: String(raw.createdAt),
    updatedAt: String(raw.updatedAt),
  };
  if (raw.club !== undefined && raw.club !== null) out.club = String(raw.club);
  if (raw.birthYear !== undefined && raw.birthYear !== null) {
    out.birthYear = Number(raw.birthYear);
  }
  if (raw.gender !== undefined && raw.gender !== null) {
    out.gender = String(raw.gender);
  }
  if (raw.country !== undefined && raw.country !== null) {
    out.country = String(raw.country);
  }
  if (Array.isArray(raw.tags)) out.tags = raw.tags.map(String);
  return out;
};

const normalizeExternalBinding = (
  raw: AthleteExternalBinding,
): AthleteExternalBinding => {
  const out: AthleteExternalBinding = {
    id: String(raw.id),
    athleteUlid: String(raw.athleteUlid),
    provider: String(raw.provider),
    externalId: String(raw.externalId),
    status: raw.status,
    createdAt: String(raw.createdAt),
    updatedAt: String(raw.updatedAt),
  };
  if (raw.externalLabel !== undefined && raw.externalLabel !== null) {
    out.externalLabel = String(raw.externalLabel);
  }
  if (raw.submittedByUserId !== undefined && raw.submittedByUserId !== null) {
    out.submittedByUserId = String(raw.submittedByUserId);
  }
  if (raw.submittedByEmail !== undefined && raw.submittedByEmail !== null) {
    out.submittedByEmail = String(raw.submittedByEmail);
  }
  if (raw.submittedByName !== undefined && raw.submittedByName !== null) {
    out.submittedByName = String(raw.submittedByName);
  }
  if (raw.note !== undefined && raw.note !== null) out.note = String(raw.note);
  if (raw.reviewedByEmail !== undefined && raw.reviewedByEmail !== null) {
    out.reviewedByEmail = String(raw.reviewedByEmail);
  }
  if (raw.reviewedAt !== undefined && raw.reviewedAt !== null) {
    out.reviewedAt = String(raw.reviewedAt);
  }
  return out;
};

const normalizeNotification = (raw: AppNotification): AppNotification => {
  const out: AppNotification = {
    id: String(raw.id),
    audienceRole: String(raw.audienceRole),
    eventType: raw.eventType,
    actorEmail: String(raw.actorEmail),
    athleteUlid: String(raw.athleteUlid),
    messageData: cloneWithBigInt(raw.messageData ?? {}),
    readBy: Array.isArray(raw.readBy) ? raw.readBy.map(String) : [],
    dismissedBy: Array.isArray(raw.dismissedBy)
      ? raw.dismissedBy.map(String)
      : [],
    createdAt: String(raw.createdAt),
  };
  if (raw.actorName !== undefined && raw.actorName !== null) {
    out.actorName = String(raw.actorName);
  }
  if (raw.bindingId !== undefined && raw.bindingId !== null) {
    out.bindingId = String(raw.bindingId);
  }
  if (raw.provider !== undefined && raw.provider !== null) {
    out.provider = String(raw.provider);
  }
  if (raw.externalId !== undefined && raw.externalId !== null) {
    out.externalId = String(raw.externalId);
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

export class InMemoryStorage implements StorageBackend {
  #orgs = new Map<string, Org>();
  #races = new Map<string, Record<string, unknown>>();
  #athletes = new Map<string, Map<string, Starter>>();
  #incidents = new Map<string, EmitIncidentRecord>();
  #checkpoints = new Map<string, PollCheckpoint>();
  #tagSignals = new Map<string, TimeSignal>();
  #gateSignals = new Map<string, GateSignal>();
  #results = new Map<string, Map<string, RaceResultRecord>>();
  #cursors = new Map<string, number>();
  #signalChunks = new Map<string, SignalChunk[]>();
  #events = new Map<string, Map<string, TimeSignalJson>>();
  #globalAthletes = new Map<string, GlobalAthlete>();
  #athleteRaceLinks = new Map<string, Map<string, AthleteRaceLink>>();
  #externalBindings = new Map<string, AthleteExternalBinding>();
  #notifications = new Map<string, AppNotification>();
  #watchers = new Map<string, Set<() => void>>();
  #closeListeners = new Set<() => void>();

  #bumpCursor(raceId: string): void {
    const next = (this.#cursors.get(raceId) ?? 0) + 1;
    this.#cursors.set(raceId, next);
    const set = this.#watchers.get(raceId);
    if (set) {
      for (const cb of [...set]) {
        cb();
      }
    }
  }

  getOrg(id: string): Promise<Org | null> {
    const org = this.#orgs.get(id);
    return Promise.resolve(org ? cloneWithBigInt(org) : null);
  }

  saveOrg(org: Org): Promise<void> {
    this.#orgs.set(org.id, cloneWithBigInt(org));
    return Promise.resolve();
  }

  listOrgs(): Promise<Org[]> {
    const ids = [...this.#orgs.keys()].sort((a, b) => a.localeCompare(b));
    return Promise.resolve(ids.map((id) => cloneWithBigInt(this.#orgs.get(id)!)));
  }

  saveRace(race: Race): Promise<void> {
    this.#races.set(race.id, serializeRace(race));
    return Promise.resolve();
  }

  getRace(raceId: string): Promise<Race | null> {
    const raw = this.#races.get(raceId);
    return Promise.resolve(raw ? normalizeRace(raw) : null);
  }

  listRaces(opts?: { limit?: number; reverse?: boolean }): Promise<Race[]> {
    const keys = [...this.#races.keys()].sort((a, b) =>
      opts?.reverse ? b.localeCompare(a) : a.localeCompare(b)
    );
    const limited = opts?.limit !== undefined
      ? keys.slice(0, Math.max(0, opts.limit))
      : keys;
    return Promise.resolve(
      limited.map((id) => normalizeRace(this.#races.get(id)!)),
    );
  }

  deleteRace(raceId: string): Promise<Race | null> {
    const raw = this.#races.get(raceId);
    if (!raw) return Promise.resolve(null);
    this.#races.delete(raceId);
    this.#athleteRaceLinks.delete(raceId);
    return Promise.resolve(normalizeRace(raw));
  }

  saveRaceAthlete(raceId: string, starter: Starter): Promise<void> {
    let raceMap = this.#athletes.get(raceId);
    if (!raceMap) {
      raceMap = new Map();
      this.#athletes.set(raceId, raceMap);
    }
    raceMap.set(starter.id, cloneWithBigInt(starter));
    return Promise.resolve();
  }

  saveRaceAthletes(raceId: string, starters: Starter[]): Promise<number> {
    let raceMap = this.#athletes.get(raceId);
    if (!raceMap) {
      raceMap = new Map();
      this.#athletes.set(raceId, raceMap);
    }
    for (const starter of starters) {
      raceMap.set(starter.id, cloneWithBigInt(starter));
    }
    return Promise.resolve(starters.length);
  }

  getRaceAthlete(raceId: string, athleteId: string): Promise<Starter | null> {
    const starter = this.#athletes.get(raceId)?.get(athleteId);
    return Promise.resolve(starter ? cloneWithBigInt(starter) : null);
  }

  listRaceAthletes(raceId: string, athleteId?: string): Promise<Starter[]> {
    if (athleteId !== undefined) {
      const starter = this.#athletes.get(raceId)?.get(athleteId);
      return Promise.resolve(starter ? [cloneWithBigInt(starter)] : []);
    }
    const raceMap = this.#athletes.get(raceId);
    if (!raceMap) return Promise.resolve([]);
    return Promise.resolve(
      [...raceMap.keys()]
        .sort((a, b) => a.localeCompare(b))
        .map((id) => cloneWithBigInt(raceMap.get(id)!)),
    );
  }

  deleteRaceAthlete(raceId: string, athleteId: string): Promise<boolean> {
    const raceMap = this.#athletes.get(raceId);
    if (!raceMap) return Promise.resolve(false);
    return Promise.resolve(raceMap.delete(athleteId));
  }

  saveIncident(incident: EmitIncident): Promise<{ inserted: boolean }> {
    const { year, month, day } = parseServerDateParts(incident.ServerTimeStamp);
    const record = normalizeIncidentRecord(incident.OriginalMessage, {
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
    const key = `${record.unitId}:${year}:${month}:${day}:${record.messageType}:${record.id}`;
    if (this.#incidents.has(key)) {
      return Promise.resolve({ inserted: false });
    }
    this.#incidents.set(key, record);
    return Promise.resolve({ inserted: true });
  }

  hasIncident(
    unitId: number,
    serverTimeStamp: string,
    incidentId: number,
  ): Promise<boolean> {
    const { year, month, day } = parseServerDateParts(serverTimeStamp);
    for (const rec of this.#incidents.values()) {
      if (
        rec.unitId === unitId &&
        rec.year === year &&
        rec.month === month &&
        rec.day === day &&
        rec.id === incidentId
      ) {
        return Promise.resolve(true);
      }
    }
    return Promise.resolve(false);
  }

  listIncidentsOfDay(params: {
    serial: number;
    year: number;
    month: number;
    day: number;
  }): Promise<EmitIncidentRecord[]> {
    const out: EmitIncidentRecord[] = [];
    for (const rec of this.#incidents.values()) {
      if (
        rec.unitId === params.serial &&
        rec.year === params.year &&
        rec.month === params.month &&
        rec.day === params.day
      ) {
        out.push(cloneWithBigInt(rec));
      }
    }
    out.sort((a, b) => a.id - b.id);
    return Promise.resolve(out);
  }

  getPollCheckpoint(serial: number, scope?: string): Promise<PollCheckpoint | null> {
    const cp = this.#checkpoints.get(JSON.stringify([scope ?? null, serial]));
    return Promise.resolve(cp ? cloneWithBigInt(cp) : null);
  }

  savePollCheckpoint(checkpoint: PollCheckpoint, scope?: string): Promise<void> {
    this.#checkpoints.set(JSON.stringify([scope ?? null, checkpoint.serial]), cloneWithBigInt(checkpoint));
    return Promise.resolve();
  }

  saveRaceTagSignal(
    signal: TimeSignal & { raceId: string },
  ): Promise<{ inserted: boolean }> {
    const norm = normalizeTimeSignal(signal);
    const key = `${signal.raceId}\0${norm.tag}\0${norm.timer}\0${norm.seq}`;
    if (this.#tagSignals.has(key)) {
      return Promise.resolve({ inserted: false });
    }
    this.#tagSignals.set(key, norm);
    this.#bumpCursor(signal.raceId);
    return Promise.resolve({ inserted: true });
  }

  listRaceTagSignals(raceId: string, tag?: string): Promise<TimeSignal[]> {
    const out: TimeSignal[] = [];
    for (const sig of this.#tagSignals.values()) {
      if (sig.raceId !== raceId) continue;
      if (tag !== undefined && sig.tag !== tag) continue;
      out.push(cloneWithBigInt(sig));
    }
    out.sort((a, b) =>
      a.tag.localeCompare(b.tag) ||
      a.timer.localeCompare(b.timer) ||
      (a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : 0)
    );
    return Promise.resolve(out);
  }

  saveRaceGateSignal(
    signal: GateSignal & { raceId: string },
  ): Promise<{ inserted: boolean }> {
    const norm = normalizeGateSignal(signal, signal.raceId);
    const key = `${signal.raceId}\0${norm.timer}\0${norm.id}`;
    if (this.#gateSignals.has(key)) {
      return Promise.resolve({ inserted: false });
    }
    this.#gateSignals.set(key, norm);
    this.#bumpCursor(signal.raceId);
    return Promise.resolve({ inserted: true });
  }

  listRaceGateSignals(raceId: string): Promise<GateSignal[]> {
    const out: GateSignal[] = [];
    for (const sig of this.#gateSignals.values()) {
      if (sig.raceId === raceId) {
        out.push(cloneWithBigInt(sig));
      }
    }
    out.sort((a, b) =>
      a.timer.localeCompare(b.timer) || a.id.localeCompare(b.id)
    );
    return Promise.resolve(out);
  }

  updateRaceGateSignalMatch(
    raceId: string,
    timer: string,
    signalId: string,
    match: { athleteId: string; deviationNs: bigint } | null,
  ): Promise<void> {
    const key = `${raceId}\0${timer}\0${signalId}`;
    const existing = this.#gateSignals.get(key);
    if (!existing) return Promise.resolve();
    const updated = cloneWithBigInt(existing);
    if (match === null) {
      delete updated.matchedAthleteId;
      delete updated.deviationNs;
    } else {
      updated.matchedAthleteId = String(match.athleteId);
      updated.deviationNs = BigInt(match.deviationNs);
    }
    this.#gateSignals.set(key, updated);
    this.#bumpCursor(raceId);
    return Promise.resolve();
  }

  saveRaceResult(result: RaceResultRecord): Promise<void> {
    let raceMap = this.#results.get(result.raceId);
    if (!raceMap) {
      raceMap = new Map();
      this.#results.set(result.raceId, raceMap);
    }
    raceMap.set(result.athleteId, cloneWithBigInt(result));
    return Promise.resolve();
  }

  listRaceResults(raceId: string): Promise<RaceResultRecord[]> {
    const raceMap = this.#results.get(raceId);
    if (!raceMap) return Promise.resolve([]);
    return Promise.resolve(
      [...raceMap.keys()]
        .sort((a, b) => a.localeCompare(b))
        .map((id) => cloneWithBigInt(raceMap.get(id)!)),
    );
  }

  getRaceSignalCursor(raceId: string): Promise<number> {
    return Promise.resolve(this.#cursors.get(raceId) ?? 0);
  }

  appendRaceSignalChunk(
    raceId: string,
    chunk: Omit<SignalChunk, "seq">,
  ): Promise<SignalChunk> {
    const list = this.#signalChunks.get(raceId) ?? [];
    const seq = list.length > 0 ? list[list.length - 1].seq + 1 : 1;
    const rec: SignalChunk = {
      ...chunk,
      seq,
      createdAt: chunk.createdAt ?? new Date().toISOString(),
    };
    list.push(rec);
    this.#signalChunks.set(raceId, list);
    this.#bumpCursor(raceId);
    return Promise.resolve({ ...rec });
  }

  replaceRaceSignalChunks(raceId: string, chunks: SignalChunk[]): Promise<void> {
    this.#signalChunks.set(
      raceId,
      chunks.map((c) => ({ ...c })).sort((a, b) => a.seq - b.seq),
    );
    this.#bumpCursor(raceId);
    return Promise.resolve();
  }

  listRaceSignalChunks(raceId: string, afterSeq = 0): Promise<SignalChunk[]> {
    const list = this.#signalChunks.get(raceId) ?? [];
    return Promise.resolve(
      list.filter((c) => c.seq > afterSeq).map((c) => ({ ...c })),
    );
  }

  saveRaceEvent(
    raceId: string,
    event: TimeSignalEvent,
  ): Promise<{ inserted: boolean }> {
    let raceMap = this.#events.get(raceId);
    if (!raceMap) {
      raceMap = new Map();
      this.#events.set(raceId, raceMap);
    }
    if (raceMap.has(event.id)) {
      return Promise.resolve({ inserted: false });
    }
    raceMap.set(event.id, serializeTimeSignal(event));
    this.#bumpCursor(raceId);
    return Promise.resolve({ inserted: true });
  }

  listRaceEvents(raceId: string): Promise<TimeSignalEvent[]> {
    const raceMap = this.#events.get(raceId);
    if (!raceMap) return Promise.resolve([]);
    const events = [...raceMap.values()].map((e) => parseTimeSignal(e));
    events.sort(compareSignalEvents);
    return Promise.resolve(events);
  }

  getGlobalAthlete(ulid: string): Promise<GlobalAthlete | null> {
    const row = this.#globalAthletes.get(ulid);
    return Promise.resolve(row ? normalizeGlobalAthlete(row) : null);
  }

  saveGlobalAthlete(athlete: GlobalAthlete): Promise<void> {
    this.#globalAthletes.set(athlete.ulid, normalizeGlobalAthlete(athlete));
    return Promise.resolve();
  }

  saveGlobalAthletes(athletes: GlobalAthlete[]): Promise<void> {
    for (const athlete of athletes) {
      this.#globalAthletes.set(athlete.ulid, normalizeGlobalAthlete(athlete));
    }
    return Promise.resolve();
  }

  listGlobalAthletes(opts?: {
    query?: string;
    includeMerged?: boolean;
  }): Promise<GlobalAthlete[]> {
    const includeMerged = opts?.includeMerged === true;
    const rawQ = opts?.query?.trim().toLowerCase() ?? "";
    const foldedQ = rawQ ? foldDiacritics(rawQ) : "";
    const out: GlobalAthlete[] = [];
    for (const athlete of this.#globalAthletes.values()) {
      if (!includeMerged && athlete.mergedIntoUlid) continue;
      if (rawQ) {
        const hay = `${athlete.canonicalName}\n${athlete.normalizedName}\n${athlete.ulid}\n${athlete.club ?? ""}\n${athlete.country ?? ""}`.toLowerCase();
        const hayFolded = foldDiacritics(hay);
        if (!hay.includes(rawQ) && !hayFolded.includes(foldedQ)) continue;
      }
      out.push(normalizeGlobalAthlete(athlete));
    }
    out.sort((a, b) =>
      a.canonicalName.localeCompare(b.canonicalName) ||
      a.ulid.localeCompare(b.ulid)
    );
    return Promise.resolve(out);
  }

  findGlobalAthletesByNormalizedName(
    normalizedName: string,
  ): Promise<GlobalAthlete[]> {
    const out: GlobalAthlete[] = [];
    for (const athlete of this.#globalAthletes.values()) {
      if (athlete.mergedIntoUlid) continue;
      if (athlete.normalizedName === normalizedName) {
        out.push(normalizeGlobalAthlete(athlete));
      }
    }
    out.sort((a, b) => a.ulid.localeCompare(b.ulid));
    return Promise.resolve(out);
  }

  getAthleteRaceLink(
    raceId: string,
    localAthleteId: string,
  ): Promise<AthleteRaceLink | null> {
    const link = this.#athleteRaceLinks.get(raceId)?.get(localAthleteId);
    return Promise.resolve(link ? normalizeAthleteRaceLink(link) : null);
  }

  saveAthleteRaceLink(link: AthleteRaceLink): Promise<void> {
    let raceMap = this.#athleteRaceLinks.get(link.raceId);
    if (!raceMap) {
      raceMap = new Map();
      this.#athleteRaceLinks.set(link.raceId, raceMap);
    }
    raceMap.set(link.localAthleteId, normalizeAthleteRaceLink(link));
    return Promise.resolve();
  }

  saveAthleteRaceLinks(links: AthleteRaceLink[]): Promise<void> {
    for (const link of links) {
      let raceMap = this.#athleteRaceLinks.get(link.raceId);
      if (!raceMap) {
        raceMap = new Map();
        this.#athleteRaceLinks.set(link.raceId, raceMap);
      }
      raceMap.set(link.localAthleteId, normalizeAthleteRaceLink(link));
    }
    return Promise.resolve();
  }

  deleteAthleteRaceLink(
    raceId: string,
    localAthleteId: string,
  ): Promise<boolean> {
    const raceMap = this.#athleteRaceLinks.get(raceId);
    if (!raceMap) return Promise.resolve(false);
    return Promise.resolve(raceMap.delete(localAthleteId));
  }

  listAthleteRaceLinksByRace(raceId: string): Promise<AthleteRaceLink[]> {
    const raceMap = this.#athleteRaceLinks.get(raceId);
    if (!raceMap) return Promise.resolve([]);
    return Promise.resolve(
      [...raceMap.values()]
        .map(normalizeAthleteRaceLink)
        .sort((a, b) => a.localAthleteId.localeCompare(b.localAthleteId)),
    );
  }

  listAthleteRaceLinksByUlid(athleteUlid: string): Promise<AthleteRaceLink[]> {
    const out: AthleteRaceLink[] = [];
    for (const raceMap of this.#athleteRaceLinks.values()) {
      for (const link of raceMap.values()) {
        if (link.athleteUlid === athleteUlid) {
          out.push(normalizeAthleteRaceLink(link));
        }
      }
    }
    out.sort((a, b) =>
      a.raceId.localeCompare(b.raceId) ||
      a.localAthleteId.localeCompare(b.localAthleteId)
    );
    return Promise.resolve(out);
  }

  listAthleteRaceLinksByUlids(
    athleteUlids: string[],
  ): Promise<AthleteRaceLink[]> {
    if (athleteUlids.length === 0) return Promise.resolve([]);
    const set = new Set(athleteUlids);
    const out: AthleteRaceLink[] = [];
    for (const raceMap of this.#athleteRaceLinks.values()) {
      for (const link of raceMap.values()) {
        if (set.has(link.athleteUlid)) {
          out.push(normalizeAthleteRaceLink(link));
        }
      }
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
    const out: AthleteRaceLink[] = [];
    for (const raceMap of this.#athleteRaceLinks.values()) {
      const link = raceMap.get(localAthleteId);
      if (link) out.push(normalizeAthleteRaceLink(link));
    }
    out.sort((a, b) =>
      a.raceId.localeCompare(b.raceId) ||
      a.localAthleteId.localeCompare(b.localAthleteId)
    );
    return Promise.resolve(out);
  }

  listAthleteRaceLinksByLocalIds(
    localAthleteIds: string[],
  ): Promise<AthleteRaceLink[]> {
    if (localAthleteIds.length === 0) return Promise.resolve([]);
    const set = new Set(localAthleteIds);
    const out: AthleteRaceLink[] = [];
    for (const raceMap of this.#athleteRaceLinks.values()) {
      for (const id of set) {
        const link = raceMap.get(id);
        if (link) out.push(normalizeAthleteRaceLink(link));
      }
    }
    out.sort((a, b) =>
      a.raceId.localeCompare(b.raceId) ||
      a.localAthleteId.localeCompare(b.localAthleteId)
    );
    return Promise.resolve(out);
  }

  reassignAthleteRaceLinks(fromUlid: string, toUlid: string): Promise<number> {
    if (fromUlid === toUlid) return Promise.resolve(0);
    let count = 0;
    const now = Temporal.Now.instant().toString();
    for (const raceMap of this.#athleteRaceLinks.values()) {
      for (const [localId, link] of raceMap.entries()) {
        if (link.athleteUlid === fromUlid) {
          raceMap.set(localId, { ...link, athleteUlid: toUlid, updatedAt: now });
          count++;
        }
      }
    }
    return Promise.resolve(count);
  }

  getExternalBinding(id: string): Promise<AthleteExternalBinding | null> {
    const b = this.#externalBindings.get(id);
    return Promise.resolve(b ? normalizeExternalBinding(b) : null);
  }

  saveExternalBinding(binding: AthleteExternalBinding): Promise<void> {
    for (const [existingId, existing] of this.#externalBindings.entries()) {
      if (
        existingId !== binding.id &&
        existing.provider === binding.provider &&
        existing.externalId === binding.externalId &&
        existing.athleteUlid === binding.athleteUlid
      ) {
        throw new Error(
          `UNIQUE constraint failed: athlete_external_bindings (${binding.provider}, ${binding.externalId}, ${binding.athleteUlid})`,
        );
      }
    }
    this.#externalBindings.set(binding.id, normalizeExternalBinding(binding));
    return Promise.resolve();
  }

  deleteExternalBinding(id: string): Promise<boolean> {
    return Promise.resolve(this.#externalBindings.delete(id));
  }

  listExternalBindings(opts?: {
    athleteUlid?: string;
    provider?: string;
    externalId?: string;
    status?: ExternalBindingStatus;
  }): Promise<AthleteExternalBinding[]> {
    const out: AthleteExternalBinding[] = [];
    for (const b of this.#externalBindings.values()) {
      if (opts?.athleteUlid !== undefined && b.athleteUlid !== opts.athleteUlid) {
        continue;
      }
      if (opts?.provider !== undefined && b.provider !== opts.provider) continue;
      if (opts?.externalId !== undefined && b.externalId !== opts.externalId) {
        continue;
      }
      if (opts?.status !== undefined && b.status !== opts.status) continue;
      out.push(normalizeExternalBinding(b));
    }
    out.sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id)
    );
    return Promise.resolve(out);
  }

  reassignExternalBindings(fromUlid: string, toUlid: string): Promise<number> {
    if (fromUlid === toUlid) return Promise.resolve(0);
    const toMap = new Map<string, AthleteExternalBinding>();
    const fromList: AthleteExternalBinding[] = [];
    for (const b of this.#externalBindings.values()) {
      if (b.athleteUlid === toUlid) {
        toMap.set(`${b.provider}\0${b.externalId}`, b);
      } else if (b.athleteUlid === fromUlid) {
        fromList.push(b);
      }
    }
    const now = Temporal.Now.instant().toString();
    for (const fb of fromList) {
      const key = `${fb.provider}\0${fb.externalId}`;
      const tb = toMap.get(key);
      if (!tb) {
        const updated = { ...fb, athleteUlid: toUlid, updatedAt: now };
        this.#externalBindings.set(fb.id, updated);
        toMap.set(key, updated);
      } else if (bindingStatusRank(fb.status) > bindingStatusRank(tb.status)) {
        this.#externalBindings.delete(tb.id);
        const updated = { ...fb, athleteUlid: toUlid, updatedAt: now };
        this.#externalBindings.set(fb.id, updated);
        toMap.set(key, updated);
      } else {
        this.#externalBindings.delete(fb.id);
      }
    }
    return Promise.resolve(fromList.length);
  }

  saveNotification(notification: AppNotification): Promise<void> {
    this.#notifications.set(
      notification.id,
      normalizeNotification(notification),
    );
    return Promise.resolve();
  }

  getNotification(id: string): Promise<AppNotification | null> {
    const n = this.#notifications.get(id);
    return Promise.resolve(n ? normalizeNotification(n) : null);
  }

  listNotifications(opts?: {
    audienceRole?: string;
    limit?: number;
  }): Promise<AppNotification[]> {
    const out: AppNotification[] = [];
    for (const n of this.#notifications.values()) {
      if (
        opts?.audienceRole !== undefined &&
        n.audienceRole !== opts.audienceRole
      ) {
        continue;
      }
      out.push(normalizeNotification(n));
    }
    out.sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id)
    );
    if (opts?.limit !== undefined) {
      return Promise.resolve(out.slice(0, Math.max(0, opts.limit)));
    }
    return Promise.resolve(out);
  }

  watchRace(
    raceId: string,
    onChange: () => void,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted) return Promise.resolve();
    let set = this.#watchers.get(raceId);
    if (!set) {
      set = new Set();
      this.#watchers.set(raceId, set);
    }
    set.add(onChange);

    return new Promise<void>((resolve) => {
      const cleanup = () => {
        set?.delete(onChange);
        if (set && set.size === 0) {
          this.#watchers.delete(raceId);
        }
        signal?.removeEventListener("abort", cleanup);
        this.#closeListeners.delete(cleanup);
        resolve();
      };
      signal?.addEventListener("abort", cleanup, { once: true });
      this.#closeListeners.add(cleanup);
    });
  }

  close(): Promise<void> {
    for (const cleanup of [...this.#closeListeners]) {
      cleanup();
    }
    this.#closeListeners.clear();
    this.#watchers.clear();
    return Promise.resolve();
  }
}
