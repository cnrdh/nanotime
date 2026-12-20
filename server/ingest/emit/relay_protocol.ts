import type { Race } from "../../types.ts";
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
  /** Included only when every queued incident through these cursors is in this or an acknowledged batch. */
  checkpoints?: PollCheckpoint[];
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

export function assertEmitCursor(url: string, serial: number, from: string): void {
  const u = new URL(url);
  if (u.origin !== "https://api.emit.se" || u.pathname !== `/v1/incidents/${serial}` ||
      u.username || u.password || u.hash || compactEmitMinDate(u.searchParams.get("MinDate") ?? "") !== compactEmitMinDate(from)) {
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
      assertEmitCursor(cp.nextRequest, cp.serial, r.from);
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
