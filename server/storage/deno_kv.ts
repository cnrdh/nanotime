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
  IdealResultSummary,
  IdealRunDetail,
  PollCheckpoint,
  RacePassRecord,
  RaceResultRecord,
  RaceRunResultRecord,
  StorageBackend,
} from "./types.ts";

const k0_org = "org";
const k0_race = "race";
const k0_race_athlete = "race_athlete";
const k0_emit = "emit";
const k0_race_tag_timer = "race_tag_timer";
const k0_gate = "gate";
const k0_poll_checkpoint = "poll_checkpoint";
const k0_race_result = "race_result";
const k0_race_signal_seq = "race_signal_seq";
const k0_global_athlete = "global_athlete";
const k0_athlete_race_link = "athlete_race_link";
const k0_athlete_binding = "athlete_binding";
const k0_app_notification = "app_notification";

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

const normalizeRace = (raw: Race): Race => {
  const cloned = cloneWithBigInt(raw as unknown as Record<string, unknown>);
  const active = cloned.active as {
    from: unknown;
    until: unknown;
    timeZone: string;
  };
  const fromStr = toZonedString(
    active.from as Temporal.ZonedDateTime | string,
    active.timeZone,
  );
  const untilStr = toZonedString(
    active.until as Temporal.ZonedDateTime | string,
    active.timeZone,
  );
  return {
    ...cloned,
    active: {
      timeZone: active.timeZone,
      from: fromStr
        ? Temporal.ZonedDateTime.from(fromStr)
        : ("" as unknown as Temporal.ZonedDateTime),
      until: untilStr
        ? Temporal.ZonedDateTime.from(untilStr)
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
  },
): EmitIncidentRecord => {
  const parsed = parseEmitText(originalMessage) as unknown as Record<
    string,
    unknown
  >;
  const b = parsed.B;
  let messageType = "Unknown";
  let incidentTimeStamp: string | null = null;
  let transponderNumber: number | undefined = undefined;

  if (b === "M") {
    messageType = "TagPassMessage";
    incidentTimeStamp = typeof parsed.E === "string" ? parsed.E : null;
    transponderNumber =
      typeof parsed.N === "number" && Number.isFinite(parsed.N)
        ? parsed.N
        : undefined;
  } else if (b === "P") {
    messageType = "PortMessage";
    incidentTimeStamp = typeof parsed.F === "string"
      ? (parsed.F.split(" ")[1] ?? null)
      : null;
  }

  const rawZ = typeof parsed.z === "string" ? parsed.z : "";
  const serverTimeStamp = rawZ.replace(" ", "T");

  const unitId = typeof parsed.Y === "number" && Number.isFinite(parsed.Y)
    ? parsed.Y
    : fallback.unitId;
  const id = typeof parsed["!"] === "number" && Number.isFinite(parsed["!"])
    ? parsed["!"]
    : fallback.id;
  const postCode = typeof parsed.C === "number" && Number.isFinite(parsed.C)
    ? parsed.C
    : 0;
  const incidentNumber =
    typeof parsed.M === "number" && Number.isFinite(parsed.M) ? parsed.M : 0;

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

const toSeqKey = (seq: bigint): number | bigint => {
  const n = Number(seq);
  if (Number.isSafeInteger(n) && BigInt(n) === seq) {
    return n;
  }
  return seq;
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
  if (raw.club !== undefined && raw.club !== null) out.club = String(raw.club);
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

export class DenoKvStorage implements StorageBackend {
  #kv: Deno.Kv;
  #ownsKv: boolean;
  #activeWatchClosers = new Set<() => void>();

  constructor(kv: Deno.Kv, ownsKv = true) {
    this.#kv = kv;
    this.#ownsKv = ownsKv;
  }

  static async open(path?: string): Promise<DenoKvStorage> {
    const kv = await Deno.openKv(path);
    return new DenoKvStorage(kv, true);
  }

  async getOrg(id: string): Promise<Org | null> {
    const entry = await this.#kv.get<Org>([k0_org, id]);
    return entry.value ? cloneWithBigInt(entry.value) : null;
  }

  async saveOrg(org: Org): Promise<void> {
    await this.#kv.set([k0_org, org.id], cloneWithBigInt(org));
  }

  async listOrgs(): Promise<Org[]> {
    const out: Org[] = [];
    for await (const entry of this.#kv.list<Org>({ prefix: [k0_org] })) {
      if (entry.value) {
        out.push(cloneWithBigInt(entry.value));
      }
    }
    return out;
  }

  async saveRace(race: Race): Promise<void> {
    const serialized = serializeRace(race);
    await this.#kv.set([k0_race, race.id], serialized);
  }

  async getRace(raceId: string): Promise<Race | null> {
    const entry = await this.#kv.get<Race>([k0_race, raceId]);
    return entry.value ? normalizeRace(entry.value) : null;
  }

  async listRaces(
    opts?: { limit?: number; reverse?: boolean },
  ): Promise<Race[]> {
    const out: Race[] = [];
    for await (
      const entry of this.#kv.list<Race>(
        { prefix: [k0_race] },
        { limit: opts?.limit, reverse: opts?.reverse },
      )
    ) {
      if (entry.value) {
        out.push(normalizeRace(entry.value));
      }
    }
    return out;
  }

  async deleteRace(raceId: string): Promise<Race | null> {
    const existing = await this.getRace(raceId);
    if (!existing) return null;
    await this.#kv.delete([k0_race, raceId]);
    for await (
      const entry of this.#kv.list({
        prefix: [k0_athlete_race_link, raceId],
      })
    ) {
      await this.#kv.delete(entry.key);
    }
    return existing;
  }

  async saveRaceAthlete(raceId: string, starter: Starter): Promise<void> {
    await this.#kv.set(
      [k0_race_athlete, raceId, starter.id],
      cloneWithBigInt(starter),
    );
  }

  async saveRaceAthletes(
    raceId: string,
    starters: Starter[],
  ): Promise<number> {
    if (starters.length === 0) return 0;
    const CHUNK = 500;
    for (let i = 0; i < starters.length; i += CHUNK) {
      const batch = starters.slice(i, i + CHUNK);
      const atomic = this.#kv.atomic();
      for (const starter of batch) {
        atomic.set(
          [k0_race_athlete, raceId, starter.id],
          cloneWithBigInt(starter),
        );
      }
      const res = await atomic.commit();
      if (!res.ok) {
        throw new Error(`Failed atomic batch saveRaceAthletes for ${raceId}`);
      }
    }
    return starters.length;
  }

  async getRaceAthlete(
    raceId: string,
    athleteId: string,
  ): Promise<Starter | null> {
    const entry = await this.#kv.get<Starter>([
      k0_race_athlete,
      raceId,
      athleteId,
    ]);
    return entry.value ? cloneWithBigInt(entry.value) : null;
  }

  async listRaceAthletes(
    raceId: string,
    athleteId?: string,
  ): Promise<Starter[]> {
    if (athleteId !== undefined) {
      const one = await this.getRaceAthlete(raceId, athleteId);
      return one ? [one] : [];
    }
    const out: Starter[] = [];
    for await (
      const entry of this.#kv.list<Starter>({
        prefix: [k0_race_athlete, raceId],
      })
    ) {
      if (entry.value) {
        out.push(cloneWithBigInt(entry.value));
      }
    }
    return out;
  }

  async deleteRaceAthlete(raceId: string, athleteId: string): Promise<boolean> {
    const key: Deno.KvKey = [k0_race_athlete, raceId, athleteId];
    const existing = await this.#kv.get<Starter>(key);
    if (!existing.value) return false;
    await this.#kv.delete(key);
    return true;
  }

  async saveIncident(incident: EmitIncident): Promise<{ inserted: boolean }> {
    const { year, month, day } = parseServerDateParts(incident.ServerTimeStamp);
    const key: Deno.KvKey = [
      k0_emit,
      incident.UnitId,
      year,
      month,
      day,
      incident.Id,
    ];
    const res = await this.#kv.atomic()
      .check({ key, versionstamp: null })
      .set(key, incident.OriginalMessage)
      .commit();
    return { inserted: res.ok };
  }

  async hasIncident(
    unitId: number,
    serverTimeStamp: string,
    incidentId: number,
  ): Promise<boolean> {
    const { year, month, day } = parseServerDateParts(serverTimeStamp);
    const entry = await this.#kv.get<string>([
      k0_emit,
      unitId,
      year,
      month,
      day,
      incidentId,
    ]);
    return entry.value !== null;
  }

  async listIncidentsOfDay(params: {
    serial: number;
    year: number;
    month: number;
    day: number;
  }): Promise<EmitIncidentRecord[]> {
    const out: EmitIncidentRecord[] = [];
    for await (
      const entry of this.#kv.list<string>({
        prefix: [
          k0_emit,
          params.serial,
          params.year,
          params.month,
          params.day,
        ],
      })
    ) {
      if (typeof entry.value !== "string") continue;
      const id = Number(entry.key[5]);
      out.push(
        normalizeIncidentRecord(entry.value, {
          unitId: params.serial,
          year: params.year,
          month: params.month,
          day: params.day,
          id,
        }),
      );
    }
    out.sort((a, b) => a.id - b.id);
    return out;
  }

  async getPollCheckpoint(serial: number, scope?: string): Promise<PollCheckpoint | null> {
    const entry = await this.#kv.get<PollCheckpoint>([
      k0_poll_checkpoint,
      ...(scope !== undefined ? [scope] : []),
      serial,
    ]);
    return entry.value ? cloneWithBigInt(entry.value) : null;
  }

  async savePollCheckpoint(checkpoint: PollCheckpoint, scope?: string): Promise<void> {
    await this.#kv.set(
      [k0_poll_checkpoint, ...(scope !== undefined ? [scope] : []), checkpoint.serial],
      cloneWithBigInt(checkpoint),
    );
  }

  async saveRaceTagSignal(
    signal: TimeSignal & { raceId: string },
  ): Promise<{ inserted: boolean }> {
    const seqBig = BigInt(signal.seq);
    const seqKey = toSeqKey(seqBig);
    const key: Deno.KvKey = [
      k0_race_tag_timer,
      signal.raceId,
      signal.tag,
      signal.timer,
      seqKey,
    ];
    const res = await this.#kv.atomic()
      .check({ key, versionstamp: null })
      .set(key, signal.elapsedNs === undefined ? BigInt(signal.ns) : { ns: BigInt(signal.ns), elapsedNs: BigInt(signal.elapsedNs) })
      .sum([k0_race_signal_seq, signal.raceId], 1n)
      .commit();
    return { inserted: res.ok };
  }

  async listRaceTagSignals(
    raceId: string,
    tag?: string,
  ): Promise<TimeSignal[]> {
    const prefix: Deno.KvKey = tag !== undefined
      ? [k0_race_tag_timer, raceId, tag]
      : [k0_race_tag_timer, raceId];
    const out: TimeSignal[] = [];
    for await (const entry of this.#kv.list<bigint | { ns: bigint; elapsedNs: bigint }>({ prefix })) {
      const tagPart = String(entry.key[2]);
      const timerPart = String(entry.key[3]);
      const seqPart = entry.key[4] as number | bigint;
      out.push({
        raceId,
        timer: timerPart,
        tag: tagPart,
        ns: BigInt(typeof entry.value === "bigint" ? entry.value : entry.value.ns),
        ...(typeof entry.value === "object" ? { elapsedNs: BigInt(entry.value.elapsedNs) } : {}),
        seq: BigInt(seqPart),
      });
    }
    out.sort((a, b) =>
      a.tag.localeCompare(b.tag) ||
      a.timer.localeCompare(b.timer) ||
      (a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : 0)
    );
    return out;
  }

  async saveRaceGateSignal(
    signal: GateSignal & { raceId: string },
  ): Promise<{ inserted: boolean }> {
    const norm = normalizeGateSignal(signal, signal.raceId);
    const key: Deno.KvKey = [k0_gate, signal.raceId, norm.timer, norm.id];
    const res = await this.#kv.atomic()
      .check({ key, versionstamp: null })
      .set(key, norm)
      .sum([k0_race_signal_seq, signal.raceId], 1n)
      .commit();
    return { inserted: res.ok };
  }

  async listRaceGateSignals(raceId: string): Promise<GateSignal[]> {
    const out: GateSignal[] = [];
    for await (
      const entry of this.#kv.list<GateSignal>({
        prefix: [k0_gate, raceId],
      })
    ) {
      if (entry.value) {
        out.push(normalizeGateSignal(entry.value, raceId));
      }
    }
    out.sort((a, b) =>
      a.timer.localeCompare(b.timer) || a.id.localeCompare(b.id)
    );
    return out;
  }

  async updateRaceGateSignalMatch(
    raceId: string,
    timer: string,
    signalId: string,
    match: { athleteId: string; deviationNs: bigint } | null,
  ): Promise<void> {
    const key: Deno.KvKey = [k0_gate, raceId, timer, signalId];
    for (let attempt = 0; attempt < 5; attempt++) {
      const entry = await this.#kv.get<GateSignal>(key);
      if (!entry.value) return;
      const updated = normalizeGateSignal(entry.value, raceId);
      if (match === null) {
        delete updated.matchedAthleteId;
        delete updated.deviationNs;
      } else {
        updated.matchedAthleteId = String(match.athleteId);
        updated.deviationNs = BigInt(match.deviationNs);
      }
      const res = await this.#kv.atomic()
        .check(entry)
        .set(key, updated)
        .sum([k0_race_signal_seq, raceId], 1n)
        .commit();
      if (res.ok) return;
    }
    throw new Error(
      `Failed to update gate signal match after retries: ${raceId}/${timer}/${signalId}`,
    );
  }

  async saveRaceResult(result: RaceResultRecord): Promise<void> {
    const norm = normalizeRaceResult(result);
    await this.#kv.set(
      [k0_race_result, norm.raceId, norm.athleteId],
      norm,
    );
  }

  async listRaceResults(raceId: string): Promise<RaceResultRecord[]> {
    const out: RaceResultRecord[] = [];
    for await (
      const entry of this.#kv.list<RaceResultRecord>({
        prefix: [k0_race_result, raceId],
      })
    ) {
      if (entry.value) {
        out.push(normalizeRaceResult(entry.value));
      }
    }
    out.sort((a, b) => a.athleteId.localeCompare(b.athleteId));
    return out;
  }

  async getRaceSignalCursor(raceId: string): Promise<number> {
    const entry = await this.#kv.get<Deno.KvU64 | number | bigint>([
      k0_race_signal_seq,
      raceId,
    ]);
    if (entry.value === null) return 0;
    if (entry.value instanceof Deno.KvU64) {
      return Number(entry.value.value);
    }
    return Number(entry.value);
  }

  async appendRaceSignalChunk(
    raceId: string,
    chunk: Omit<SignalChunk, "seq">,
  ): Promise<SignalChunk> {
    const existing = await this.listRaceSignalChunks(raceId);
    const seq = existing.length > 0 ? existing[existing.length - 1].seq + 1 : 1;
    const rec: SignalChunk = {
      ...chunk,
      seq,
      createdAt: chunk.createdAt ?? new Date().toISOString(),
    };
    await this.#kv.set(["race_signal_chunk", raceId, seq], rec);
    return rec;
  }

  async replaceRaceSignalChunks(raceId: string, chunks: SignalChunk[]): Promise<void> {
    const existing = await this.listRaceSignalChunks(raceId);
    for (const old of existing) {
      await this.#kv.delete(["race_signal_chunk", raceId, old.seq]);
    }
    for (const c of chunks) {
      await this.#kv.set(["race_signal_chunk", raceId, c.seq], c);
    }
  }

  async listRaceSignalChunks(raceId: string, afterSeq = 0): Promise<SignalChunk[]> {
    const out: SignalChunk[] = [];
    for await (
      const entry of this.#kv.list<SignalChunk>({
        prefix: ["race_signal_chunk", raceId],
      })
    ) {
      if (entry.value && entry.value.seq > afterSeq) {
        out.push(entry.value);
      }
    }
    out.sort((a, b) => a.seq - b.seq);
    return out;
  }

  async saveRaceEvent(
    raceId: string,
    event: TimeSignalEvent,
  ): Promise<{ inserted: boolean }> {
    const key = ["race_event", raceId, event.id];
    const existing = await this.#kv.get<TimeSignalJson>(key);
    if (existing.value !== null) return { inserted: false };
    await this.#kv.set(key, serializeTimeSignal(event));
    return { inserted: true };
  }

  async listRaceEvents(raceId: string): Promise<TimeSignalEvent[]> {
    const out: TimeSignalEvent[] = [];
    for await (
      const entry of this.#kv.list<TimeSignalJson>({
        prefix: ["race_event", raceId],
      })
    ) {
      if (entry.value) out.push(parseTimeSignal(entry.value));
    }
    out.sort(compareSignalEvents);
    return out;
  }

  async getGlobalAthlete(ulid: string): Promise<GlobalAthlete | null> {
    const entry = await this.#kv.get<GlobalAthlete>([k0_global_athlete, ulid]);
    return entry.value ? normalizeGlobalAthlete(entry.value) : null;
  }

  async saveGlobalAthlete(athlete: GlobalAthlete): Promise<void> {
    await this.#kv.set(
      [k0_global_athlete, athlete.ulid],
      normalizeGlobalAthlete(athlete),
    );
  }

  async saveGlobalAthletes(athletes: GlobalAthlete[]): Promise<void> {
    if (athletes.length === 0) return;
    const CHUNK = 200;
    for (let i = 0; i < athletes.length; i += CHUNK) {
      const batch = athletes.slice(i, i + CHUNK);
      const atomic = this.#kv.atomic();
      for (const athlete of batch) {
        atomic.set(
          [k0_global_athlete, athlete.ulid],
          normalizeGlobalAthlete(athlete),
        );
      }
      const res = await atomic.commit();
      if (!res.ok) {
        throw new Error("Failed atomic batch saveGlobalAthletes");
      }
    }
  }

  async listGlobalAthletes(opts?: {
    query?: string;
    includeMerged?: boolean;
  }): Promise<GlobalAthlete[]> {
    const includeMerged = opts?.includeMerged === true;
    const rawQ = opts?.query?.trim().toLowerCase() ?? "";
    const foldedQ = rawQ ? foldDiacritics(rawQ) : "";
    const out: GlobalAthlete[] = [];
    for await (
      const entry of this.#kv.list<GlobalAthlete>({
        prefix: [k0_global_athlete],
      })
    ) {
      if (!entry.value) continue;
      const a = normalizeGlobalAthlete(entry.value);
      if (!includeMerged && a.mergedIntoUlid) continue;
      if (rawQ) {
        const hay = `${a.canonicalName}\n${a.normalizedName}\n${a.ulid}\n${a.club ?? ""}\n${a.country ?? ""}`.toLowerCase();
        const hayFolded = foldDiacritics(hay);
        if (!hay.includes(rawQ) && !hayFolded.includes(foldedQ)) continue;
      }
      out.push(a);
    }
    out.sort((a, b) =>
      a.canonicalName.localeCompare(b.canonicalName) ||
      a.ulid.localeCompare(b.ulid)
    );
    return out;
  }

  async findGlobalAthletesByNormalizedName(
    normalizedName: string,
  ): Promise<GlobalAthlete[]> {
    const out: GlobalAthlete[] = [];
    for await (
      const entry of this.#kv.list<GlobalAthlete>({
        prefix: [k0_global_athlete],
      })
    ) {
      if (!entry.value) continue;
      const a = normalizeGlobalAthlete(entry.value);
      if (a.mergedIntoUlid) continue;
      if (a.normalizedName === normalizedName) out.push(a);
    }
    out.sort((a, b) => a.ulid.localeCompare(b.ulid));
    return out;
  }

  async getAthleteRaceLink(
    raceId: string,
    localAthleteId: string,
  ): Promise<AthleteRaceLink | null> {
    const entry = await this.#kv.get<AthleteRaceLink>([
      k0_athlete_race_link,
      raceId,
      localAthleteId,
    ]);
    return entry.value ? normalizeAthleteRaceLink(entry.value) : null;
  }

  async saveAthleteRaceLink(link: AthleteRaceLink): Promise<void> {
    await this.#kv.set(
      [k0_athlete_race_link, link.raceId, link.localAthleteId],
      normalizeAthleteRaceLink(link),
    );
  }

  async saveAthleteRaceLinks(links: AthleteRaceLink[]): Promise<void> {
    if (links.length === 0) return;
    const CHUNK = 200;
    for (let i = 0; i < links.length; i += CHUNK) {
      const batch = links.slice(i, i + CHUNK);
      const atomic = this.#kv.atomic();
      for (const link of batch) {
        atomic.set(
          [k0_athlete_race_link, link.raceId, link.localAthleteId],
          normalizeAthleteRaceLink(link),
        );
      }
      const res = await atomic.commit();
      if (!res.ok) {
        throw new Error("Failed atomic batch saveAthleteRaceLinks");
      }
    }
  }

  async deleteAthleteRaceLink(
    raceId: string,
    localAthleteId: string,
  ): Promise<boolean> {
    const key: Deno.KvKey = [k0_athlete_race_link, raceId, localAthleteId];
    const existing = await this.#kv.get<AthleteRaceLink>(key);
    if (!existing.value) return false;
    await this.#kv.delete(key);
    return true;
  }

  async listAthleteRaceLinksByRace(raceId: string): Promise<AthleteRaceLink[]> {
    const out: AthleteRaceLink[] = [];
    for await (
      const entry of this.#kv.list<AthleteRaceLink>({
        prefix: [k0_athlete_race_link, raceId],
      })
    ) {
      if (entry.value) out.push(normalizeAthleteRaceLink(entry.value));
    }
    out.sort((a, b) => a.localAthleteId.localeCompare(b.localAthleteId));
    return out;
  }

  async listAthleteRaceLinksByUlid(
    athleteUlid: string,
  ): Promise<AthleteRaceLink[]> {
    const out: AthleteRaceLink[] = [];
    for await (
      const entry of this.#kv.list<AthleteRaceLink>({
        prefix: [k0_athlete_race_link],
      })
    ) {
      if (entry.value && entry.value.athleteUlid === athleteUlid) {
        out.push(normalizeAthleteRaceLink(entry.value));
      }
    }
    out.sort((a, b) =>
      a.raceId.localeCompare(b.raceId) ||
      a.localAthleteId.localeCompare(b.localAthleteId)
    );
    return out;
  }

  async listAthleteRaceLinksByUlids(
    athleteUlids: string[],
  ): Promise<AthleteRaceLink[]> {
    if (athleteUlids.length === 0) return [];
    const set = new Set(athleteUlids);
    const out: AthleteRaceLink[] = [];
    for await (
      const entry of this.#kv.list<AthleteRaceLink>({
        prefix: [k0_athlete_race_link],
      })
    ) {
      if (entry.value && set.has(entry.value.athleteUlid)) {
        out.push(normalizeAthleteRaceLink(entry.value));
      }
    }
    out.sort((a, b) =>
      a.raceId.localeCompare(b.raceId) ||
      a.localAthleteId.localeCompare(b.localAthleteId)
    );
    return out;
  }

  async listAthleteRaceLinksByLocalId(
    localAthleteId: string,
  ): Promise<AthleteRaceLink[]> {
    const out: AthleteRaceLink[] = [];
    for await (
      const entry of this.#kv.list<AthleteRaceLink>({
        prefix: [k0_athlete_race_link],
      })
    ) {
      if (entry.value && entry.value.localAthleteId === localAthleteId) {
        out.push(normalizeAthleteRaceLink(entry.value));
      }
    }
    out.sort((a, b) =>
      a.raceId.localeCompare(b.raceId) ||
      a.localAthleteId.localeCompare(b.localAthleteId)
    );
    return out;
  }

  async listAthleteRaceLinksByLocalIds(
    localAthleteIds: string[],
  ): Promise<AthleteRaceLink[]> {
    if (localAthleteIds.length === 0) return [];
    const set = new Set(localAthleteIds);
    const out: AthleteRaceLink[] = [];
    for await (
      const entry of this.#kv.list<AthleteRaceLink>({
        prefix: [k0_athlete_race_link],
      })
    ) {
      if (entry.value && set.has(entry.value.localAthleteId)) {
        out.push(normalizeAthleteRaceLink(entry.value));
      }
    }
    out.sort((a, b) =>
      a.raceId.localeCompare(b.raceId) ||
      a.localAthleteId.localeCompare(b.localAthleteId)
    );
    return out;
  }

  async reassignAthleteRaceLinks(
    fromUlid: string,
    toUlid: string,
  ): Promise<number> {
    if (fromUlid === toUlid) return 0;
    const links = await this.listAthleteRaceLinksByUlid(fromUlid);
    if (links.length === 0) return 0;
    const now = Temporal.Now.instant().toString();
    await this.saveAthleteRaceLinks(
      links.map((l) => ({ ...l, athleteUlid: toUlid, updatedAt: now })),
    );
    return links.length;
  }

  async getExternalBinding(id: string): Promise<AthleteExternalBinding | null> {
    const entry = await this.#kv.get<AthleteExternalBinding>([
      k0_athlete_binding,
      id,
    ]);
    return entry.value ? normalizeExternalBinding(entry.value) : null;
  }

  async saveExternalBinding(binding: AthleteExternalBinding): Promise<void> {
    for await (
      const entry of this.#kv.list<AthleteExternalBinding>({
        prefix: [k0_athlete_binding],
      })
    ) {
      if (
        entry.value &&
        entry.value.id !== binding.id &&
        entry.value.provider === binding.provider &&
        entry.value.externalId === binding.externalId &&
        entry.value.athleteUlid === binding.athleteUlid
      ) {
        throw new Error(
          `UNIQUE constraint failed: athlete_external_bindings (${binding.provider}, ${binding.externalId}, ${binding.athleteUlid})`,
        );
      }
    }
    await this.#kv.set(
      [k0_athlete_binding, binding.id],
      normalizeExternalBinding(binding),
    );
  }

  async deleteExternalBinding(id: string): Promise<boolean> {
    const key: Deno.KvKey = [k0_athlete_binding, id];
    const existing = await this.#kv.get<AthleteExternalBinding>(key);
    if (!existing.value) return false;
    await this.#kv.delete(key);
    return true;
  }

  async listExternalBindings(opts?: {
    athleteUlid?: string;
    provider?: string;
    externalId?: string;
    status?: ExternalBindingStatus;
  }): Promise<AthleteExternalBinding[]> {
    const out: AthleteExternalBinding[] = [];
    for await (
      const entry of this.#kv.list<AthleteExternalBinding>({
        prefix: [k0_athlete_binding],
      })
    ) {
      if (!entry.value) continue;
      const b = normalizeExternalBinding(entry.value);
      if (opts?.athleteUlid !== undefined && b.athleteUlid !== opts.athleteUlid) {
        continue;
      }
      if (opts?.provider !== undefined && b.provider !== opts.provider) continue;
      if (opts?.externalId !== undefined && b.externalId !== opts.externalId) {
        continue;
      }
      if (opts?.status !== undefined && b.status !== opts.status) continue;
      out.push(b);
    }
    out.sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id)
    );
    return out;
  }

  async reassignExternalBindings(
    fromUlid: string,
    toUlid: string,
  ): Promise<number> {
    if (fromUlid === toUlid) return 0;
    const [fromList, toList] = await Promise.all([
      this.listExternalBindings({ athleteUlid: fromUlid }),
      this.listExternalBindings({ athleteUlid: toUlid }),
    ]);
    if (fromList.length === 0) return 0;

    const toMap = new Map<string, AthleteExternalBinding>();
    for (const tb of toList) {
      toMap.set(`${tb.provider}\0${tb.externalId}`, tb);
    }

    const now = Temporal.Now.instant().toString();
    for (const fb of fromList) {
      const key = `${fb.provider}\0${fb.externalId}`;
      const tb = toMap.get(key);
      if (!tb) {
        const updated = { ...fb, athleteUlid: toUlid, updatedAt: now };
        await this.#kv.set([k0_athlete_binding, fb.id], updated);
        toMap.set(key, updated);
      } else if (bindingStatusRank(fb.status) > bindingStatusRank(tb.status)) {
        await this.#kv.delete([k0_athlete_binding, tb.id]);
        const updated = { ...fb, athleteUlid: toUlid, updatedAt: now };
        await this.#kv.set([k0_athlete_binding, fb.id], updated);
        toMap.set(key, updated);
      } else {
        await this.#kv.delete([k0_athlete_binding, fb.id]);
      }
    }
    return fromList.length;
  }

  async saveNotification(notification: AppNotification): Promise<void> {
    await this.#kv.set(
      [k0_app_notification, notification.id],
      normalizeNotification(notification),
    );
  }

  async getNotification(id: string): Promise<AppNotification | null> {
    const entry = await this.#kv.get<AppNotification>([
      k0_app_notification,
      id,
    ]);
    return entry.value ? normalizeNotification(entry.value) : null;
  }

  async listNotifications(opts?: {
    audienceRole?: string;
    limit?: number;
  }): Promise<AppNotification[]> {
    const out: AppNotification[] = [];
    for await (
      const entry of this.#kv.list<AppNotification>({
        prefix: [k0_app_notification],
      })
    ) {
      if (!entry.value) continue;
      const n = normalizeNotification(entry.value);
      if (
        opts?.audienceRole !== undefined &&
        n.audienceRole !== opts.audienceRole
      ) {
        continue;
      }
      out.push(n);
    }
    out.sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id)
    );
    if (opts?.limit !== undefined) {
      return out.slice(0, Math.max(0, opts.limit));
    }
    return out;
  }

  async watchRace(
    raceId: string,
    onChange: () => void,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted) return;
    const stream = this.#kv.watch([[k0_race_signal_seq, raceId]]);
    const reader = stream.getReader();
    let stopped = false;

    const stop = () => {
      if (stopped) return;
      stopped = true;
      reader.cancel().catch(() => {});
    };

    signal?.addEventListener("abort", stop, { once: true });
    this.#activeWatchClosers.add(stop);

    try {
      let isInitial = true;
      while (!stopped && !signal?.aborted) {
        const { done } = await reader.read();
        if (done || stopped || signal?.aborted) break;
        if (isInitial) {
          isInitial = false;
          continue;
        }
        onChange();
      }
    } finally {
      signal?.removeEventListener("abort", stop);
      this.#activeWatchClosers.delete(stop);
      try {
        await reader.cancel();
      } catch {
        // ignore if already cancelled
      }
    }
  }

  close(): Promise<void> {
    for (const stop of [...this.#activeWatchClosers]) {
      stop();
    }
    this.#activeWatchClosers.clear();
    if (this.#ownsKv) {
      this.#kv.close();
    }
    return Promise.resolve();
  }
}
