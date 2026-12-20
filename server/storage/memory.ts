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
  EmitIncidentRecord,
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
