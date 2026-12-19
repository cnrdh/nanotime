import { parseEmitText } from "../ingest/emit/parse.ts";
import { tagSignalFromEmit } from "../ingest/emit/to_time_signal.ts";
import type { TimeSignal } from "../kv/time_signal.ts";
import type { Race } from "../types.ts";
import { raceCalendarDates } from "../timing/engine.ts";
import type { StorageBackend } from "./types.ts";

const key = (s: TimeSignal) => `${s.timer}\0${s.tag}\0${s.seq}\0${s.ns}`;

/**
 * Old signal rows predate elapsed_ns. Recover evidence from their exact raw
 * incident (device + tag + sequence + timestamp), without rewriting race data.
 * New rows already carry the counter and need no extra storage reads.
 */
export async function hydrateEmitElapsedCounters(
  race: Race, storage: StorageBackend, signals: readonly TimeSignal[],
): Promise<TimeSignal[]> {
  const missing = new Map(signals.filter(s => s.elapsedNs === undefined).map(s => [key(s), s]));
  if (!missing.size) return [...signals];
  const serials = [...new Set([...missing.values()].map(s => s.timer))]
    .filter(s => /^[1-9]\d*$/.test(s)).map(Number).filter(Number.isSafeInteger);
  const recovered = new Map<string, bigint>();
  const conflicts = new Set<string>();
  const lists = await Promise.all(raceCalendarDates(race).flatMap(date => serials.map(serial =>
    storage.listIncidentsOfDay({ serial, ...date }))));
  for (const list of lists) for (const incident of list) {
    let signal: TimeSignal | null;
    try { signal = tagSignalFromEmit(parseEmitText(incident.originalMessage), race.active.timeZone || "Europe/Oslo"); }
    catch { continue; }
    if (!signal || signal.elapsedNs === undefined || !missing.has(key(signal))) continue;
    const id = key(signal), previous = recovered.get(id);
    if (previous !== undefined && previous !== signal.elapsedNs) conflicts.add(id);
    recovered.set(id, signal.elapsedNs);
  }
  return signals.map(s => {
    const elapsedNs = recovered.get(key(s));
    return elapsedNs === undefined || conflicts.has(key(s)) ? s : { ...s, elapsedNs };
  });
}
