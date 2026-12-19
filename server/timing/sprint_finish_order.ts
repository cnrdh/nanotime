import type { SprintHeat } from "./sprint_types.ts";

/** Precondition for an order edit; independent of clocks and qualification overrides. */
export function sprintFinishOrderSnapshot(heat: SprintHeat) {
  return heat.entries.map(entry => ({
    athleteId: entry.athleteId,
    bib: entry.bib,
    status: entry.status ?? null,
    place: entry.place ?? null,
  })).sort((a, b) => a.athleteId.localeCompare(b.athleteId));
}

export type SprintFinishOrderSnapshot = ReturnType<typeof sprintFinishOrderSnapshot>;
export interface SprintFinishPlace { athleteId: string; place: number | null }
