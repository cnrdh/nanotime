import type { SprintRow } from "t0/server/timing/sprint.ts";
import type { SprintHeat } from "t0/server/timing/sprint_types.ts";
import { truncateNsToResolution } from "./duration.ts";

export interface SprintOrderConflict { place: number; conflictingBibs: number[] }

/** Compare the saved order against all heat times, independent of display filters.
 * Only a strict inversion is evidence of a conflict: equal published times can
 * be resolved by video, and a missing time cannot contradict a reviewed place.
 */
export function sprintOrderConflicts(heat: SprintHeat, rows: readonly SprintRow[], resolution: number): Map<string, SprintOrderConflict> {
  const byId = new Map(rows.map(row => [row.athlete.id, row]));
  const timed = heat.entries.flatMap(entry => {
    const row = byId.get(entry.athleteId);
    return entry.place !== undefined && !entry.status && row?.status === "FIN" && row.result?.usedNs != null
      ? [{ entry, time: truncateNsToResolution(row.result.usedNs, resolution) }] : [];
  });
  const conflicts = new Map<string, SprintOrderConflict>();
  const add = (entry: typeof timed[number]["entry"], otherBib: number) => {
    const conflict = conflicts.get(entry.athleteId) ?? { place: entry.place!, conflictingBibs: [] };
    conflict.conflictingBibs.push(otherBib);
    conflicts.set(entry.athleteId, conflict);
  };
  for (let i = 0; i < timed.length; i++) for (const b of timed.slice(i + 1)) {
    const a = timed[i];
    if ((a.entry.place! < b.entry.place! && a.time > b.time) || (a.entry.place! > b.entry.place! && a.time < b.time)) {
      add(a.entry, b.entry.bib); add(b.entry, a.entry.bib);
    }
  }
  return conflicts;
}
