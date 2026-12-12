import { timeSignalFromEmit } from "nanotime/ingest/emit/to_time_signal.ts";
import { raceCalendarDates } from "nanotime/timing/engine.ts";
import type { Race } from "nanotime/types.ts";

import { kv } from "./kv.ts";
import { emitsOfDay, emitTimers } from "./emit.ts";
import type { GateSignal, TimeSignal } from "./time_signal.ts";

export const k0_race_tag_timer = "race_tag_timer";
export const k0_gate = "gate";
const k0_race_signal_seq = "race_signal_seq";

const toSeqKey = (seq: bigint): number | bigint => {
  const n = Number(seq);
  if (Number.isSafeInteger(n) && BigInt(n) === seq) {
    return n;
  }
  return seq;
};

export const ingestTimeSignalsFromRaceEmits = async (race: Race) => {
  const timeZone = race.active.timeZone || "Europe/Oslo";
  const dates = raceCalendarDates(race);
  for (const { serial } of emitTimers(race.timers)) {
    for (const { year, month, day } of dates) {
      for await (const emit of emitsOfDay({ serial, year, month, day })) {
        const ts = timeSignalFromEmit(emit, timeZone);
        if (!ts) continue;
        if ("tag" in ts) {
          await saveRaceTagSignal(race, { raceId: race.id, ...ts });
        } else {
          await saveRaceGateSignal(race, { raceId: race.id, ...ts });
        }
      }
    }
  }
};

export const saveRaceTagSignal = async (
  race: Race,
  { timer, tag, ns, seq }: TimeSignal,
) => {
  const seqKey = toSeqKey(BigInt(seq));
  const key: Deno.KvKey = [k0_race_tag_timer, race.id, tag, timer, seqKey];
  return await kv.atomic()
    .check({ key, versionstamp: null })
    .set(key, BigInt(ns))
    .sum([k0_race_signal_seq, race.id], 1n)
    .commit();
};

export const saveRaceGateSignal = async (
  race: Race,
  signal: GateSignal,
) => {
  const normalized: GateSignal = {
    ...signal,
    raceId: race.id,
    ns: BigInt(signal.ns),
    seq: BigInt(signal.seq),
  };
  const key: Deno.KvKey = [k0_gate, race.id, normalized.timer, normalized.id];
  return await kv.atomic()
    .check({ key, versionstamp: null })
    .set(key, normalized)
    .sum([k0_race_signal_seq, race.id], 1n)
    .commit();
};

export const raceTagTimerList = (raceid: string, tag: string) => {
  const prefix = [k0_race_tag_timer, raceid, tag];
  return kv.list<bigint>({ prefix });
};
