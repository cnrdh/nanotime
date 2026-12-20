import type { Race } from "../../types.ts";
import { parseEmitText } from "./parse.ts";
import type { EmitIncident } from "./types.ts";
import type { PollCheckpoint } from "../../storage/types.ts";
import { compactEmitMinDate, emitPlainDateTime } from "./time_cursor.ts";

export const EMIT_BATCH_LIMIT = 500;
export const EMIT_BATCH_BYTES = 1_048_576;

export interface EmitRelayRace {
  raceId: string;
  name: string;
  from: string;
  until: string;
  serials: number[];
  checkpoints: PollCheckpoint[];
}
export interface EmitRelayPlan { ok: true; races: EmitRelayRace[] }
export interface EmitRelayBatch {
  raceId: string;
  incidents: EmitIncident[];
  /** Optional compact alternative: raw verbatim Emit OriginalMessage lines. */
  lines?: string[];
  /** Included only when every queued incident through these cursors is in this or an acknowledged batch. */
  checkpoints?: PollCheckpoint[];
}

/**
 * Parse a verbatim Emit raw OriginalMessage line into an EmitIncident.
 * Used when browsers or relays upload compact `{ lines: string[] }` payloads.
 */
export function emitIncidentFromRawLine(rawLine: string): EmitIncident {
  const line = rawLine.replace(/\r?\n$/, "");
  if (!line || line.length > 8192) throw new Error("Invalid Emit raw line length");
  const parsed = parseEmitText(line) as unknown as Record<string, unknown>;
  const id = typeof parsed["!"] === "number" && Number.isSafeInteger(parsed["!"]) ? parsed["!"] : -1;
  const unitId = typeof parsed.Y === "number" && Number.isSafeInteger(parsed.Y) ? parsed.Y : -1;
  const incidentNumber = typeof parsed.M === "number" && Number.isSafeInteger(parsed.M) ? parsed.M : 0;
  const postCode = typeof parsed.C === "number" && Number.isSafeInteger(parsed.C) ? parsed.C : undefined;
  const rawZ = typeof parsed.z === "string" ? parsed.z.trim() : "";
  if (!rawZ) throw new Error("Missing Emit server timestamp (z) in raw line");
  const serverTimeStamp = rawZ.replace(" ", "T");
  const b = parsed.B;
  let messageType = "Unknown";
  let incidentTimeStamp: string | undefined;
  let transponderNumber: number | undefined;
  switch (b) {
    case "M":
      messageType = "TagPassMessage";
      if (typeof parsed.E === "string") incidentTimeStamp = parsed.E;
      if (typeof parsed.N === "number" && Number.isSafeInteger(parsed.N)) transponderNumber = parsed.N;
      break;
    case "P":
      messageType = "PortMessage";
      if (typeof parsed.F === "string") incidentTimeStamp = parsed.F.split(" ")[1];
      break;
    default:
      messageType = typeof b === "string" && b ? `EmitMessage:${b}` : "Unknown";
      break;
  }
  return {
    Id: id,
    UnitId: unitId,
    IncidentNumber: incidentNumber,
    ...(postCode !== undefined ? { PostCode: postCode } : {}),
    MessageType: messageType,
    OriginalMessage: rawLine,
    ServerTimeStamp: serverTimeStamp,
    ...(incidentTimeStamp !== undefined ? { IncidentTimeStamp: incidentTimeStamp } : {}),
    ...(transponderNumber !== undefined ? { TransponderNumber: transponderNumber } : {}),
  } as EmitIncident;
}
export interface EmitRelayAck {
  ok: true;
  raceId: string;
  received: number;
  inserted: number;
  signalsInserted: number;
}

export function raceEmitWindow(race: Race): {from: string; until: string} {
  const tz = race.active?.timeZone || "Europe/Oslo";
  const from = Temporal.ZonedDateTime.from(String(race.active?.from)).withTimeZone(tz).toPlainDate().toString();
  const until = Temporal.ZonedDateTime.from(String(race.active?.until)).withTimeZone(tz).toPlainDate().toString();
  return {from, until};
}

export function assertEmitCursor(url: string, serial: number, from: string, until?: string): void {
  const u = new URL(url);
  const rawMinDate = u.searchParams.get("MinDate") ?? "";
  const minDate = compactEmitMinDate(rawMinDate);
  const floor = compactEmitMinDate(from);
  const ceilingDay = until ? compactEmitMinDate(until).slice(0, 8) : undefined;
  if (
    u.origin !== "https://api.emit.se" ||
    u.pathname !== `/v1/incidents/${serial}` ||
    u.username || u.password || u.hash ||
    minDate < floor ||
    (ceilingDay !== undefined && minDate.slice(0, 8) > ceilingDay)
  ) {
    throw new Error("Invalid Emit continuation URL");
  }
}

export function parseRelayPlan(value: unknown): EmitRelayPlan {
  const plan = value as EmitRelayPlan;
  if (!plan || plan.ok !== true || !Array.isArray(plan.races) || plan.races.length > 200) throw new Error("Invalid Emit relay plan");
  const ids = new Set<string>();
  for (const r of plan.races) {
    if (!r || typeof r.raceId !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(r.raceId) || ids.has(r.raceId) ||
        typeof r.name !== "string" || !Array.isArray(r.serials) || !Array.isArray(r.checkpoints) ||
        !r.serials.every(s => Number.isSafeInteger(s) && s > 0) || new Set(r.serials).size !== r.serials.length) {
      throw new Error("Invalid Emit relay race");
    }
    ids.add(r.raceId);
    if (typeof r.from !== "string" || typeof r.until !== "string" ||
        Temporal.PlainDate.compare(emitPlainDateTime(r.from).toPlainDate(), Temporal.PlainDate.from(r.until)) > 0) throw new Error("Invalid Emit relay dates");
    for (const cp of r.checkpoints) {
      if (!cp || !r.serials.includes(cp.serial)) throw new Error("Invalid relay checkpoint station");
      assertEmitCursor(cp.nextRequest, cp.serial, r.from, r.until);
    }
  }
  return plan;
}

export function parseRelayAck(value: unknown, batch: EmitRelayBatch): EmitRelayAck {
  const ack = value as EmitRelayAck;
  if (!ack || ack.ok !== true || ack.raceId !== batch.raceId || ack.received !== batch.incidents.length ||
      !Number.isSafeInteger(ack.inserted) || ack.inserted < 0 || ack.inserted > ack.received ||
      !Number.isSafeInteger(ack.signalsInserted) || ack.signalsInserted < 0 || ack.signalsInserted > ack.received) {
    throw new Error("Invalid ingestion acknowledgement; queued incidents retained");
  }
  return ack;
}
