import { emitBaseV1 } from "../ingest/emit/incidents_api.ts";
import { ingestEmitTimerIncidents } from "../ingest/emit/ingest_emit_text.ts";
import { parseEmitText } from "../ingest/emit/parse.ts";
import { EmitIncident } from "../ingest/emit/types.ts";
import type { EmitStation, Race, Timer } from "nanotime/types.ts";
import { kv } from "./kv.ts";

// Emit text messages are stored as strings keyed by [unit,year,month,day,id]
export const k0_emit = "emit" as const;
export type EmitKey = [
  typeof k0_emit,
  number, // unit (serial)
  number, // year
  number, // month
  number, // day
  number, // id
];

export const emitKeyFromIncident = (i: EmitIncident) => {
  const { Id, UnitId, ServerTimeStamp } = i;

  const pdt = Temporal.PlainDateTime.from(ServerTimeStamp);
  const { year, month, day } = pdt;

  return [
    k0_emit,
    UnitId,
    year,
    month,
    day,
    Id,
    //Cannot use incident number in key since gate messages (start/finish) and tag numbers are different series (meaning thay can share the same number!)
  ] satisfies EmitKey;
};

export async function* emitsOfDay(
  { serial, year, month, day }: {
    serial: number;
    year: number;
    month: number;
    day: number;
  },
) {
  for await (
    const { value } of kv.list<string>({
      prefix: [k0_emit, serial, year, month, day],
    })
  ) {
    yield parseEmitText(value);
  }
}

export const saveIncident = async (incident: EmitIncident) => {
  const key = emitKeyFromIncident(incident);
  return await kv.set(key, incident.OriginalMessage);
};

export const emitTimers = (timers: Timer[]) =>
  timers?.filter(({ via }) => via === emitBaseV1) as EmitStation[];

export const ingestRaceEmits = async (race: Race) => {
  const { from, until } = race.active;
  for (const { serial } of emitTimers(race.timers)) {
    await ingestEmitTimerIncidents({ serial, from, until });
  }
};
