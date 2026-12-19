import type { Race, Starter } from "../../server/types.ts";
import { resolveLocalClockOrIsoNs } from "../../server/timing/ideal.ts";

/** Latest-starting section first; preserve the ranking inside every section. */
export const reverseRaceSections = <T extends Starter>(
  sections: ReadonlyMap<string, T[]>,
  race: Partial<Race>,
): Map<string, T[]> => {
  const starts = new Map<string, bigint | null>();
  const ordered = [...sections].map(([key, rows], index) => {
    let firstStart: bigint | null = null;
    for (const row of rows) {
      const raw = row.startplanned?.trim() ?? "";
      if (!starts.has(raw)) starts.set(raw, resolveLocalClockOrIsoNs(raw, race as Race));
      const ns = starts.get(raw) ?? null;
      if (ns !== null && (firstStart === null || ns < firstStart)) firstStart = ns;
    }
    return {
      key, rows, index, firstStart,
      category: race.categories?.findIndex(c => c.name === rows[0]?.cat) ?? -1,
      group: race.groups?.findIndex(g => g.name === rows[0]?.group) ?? -1,
    };
  });
  ordered.sort((a, b) => {
    if (a.firstStart !== b.firstStart) {
      if (a.firstStart === null) return 1;
      if (b.firstStart === null) return -1;
      return a.firstStart > b.firstStart ? -1 : 1;
    }
    // Ties / missing schedules retain the reverse configured race order.
    return b.category - a.category || b.group - a.group || b.index - a.index;
  });
  return new Map(ordered.map(({ key, rows }) => [key, rows]));
};
