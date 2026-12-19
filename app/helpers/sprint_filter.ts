import type { Starter } from "../../server/types.ts";
import type { SprintClassResult } from "../../server/timing/sprint.ts";
import type { RaceFilterState } from "../html/context.ts";
import { geoPredicate, type GeoOrgIndex } from "./geo_filter.ts";

/** Filter presentation only: places and Q/q always come from the complete heat. */
export function filterSprintResults(
  classes: readonly SprintClassResult[],
  athletes: readonly Starter[],
  filters: Partial<RaceFilterState> = {},
  index?: GeoOrgIndex,
  topN = 0,
): SprintClassResult[] {
  const query = (filters.query ?? "").trim().toLowerCase();
  const geoOk = geoPredicate(filters.geo ?? {}, index);
  const scope = (a: Starter) => (!filters.gender || a.gender === filters.gender) &&
    (!filters.cat || a.cat === filters.cat) && (!filters.group || a.group === filters.group);
  const hasScope = !!(filters.gender || filters.cat || filters.group);
  const hasRowFilter = !!query || Object.values(filters.geo ?? {}).some(Boolean) || topN > 0;
  return classes.flatMap(c => {
    const members = [...athletes.filter(a => a.cat === c.cat), ...c.heats.flatMap(h => h.rows.map(r => r.athlete))];
    if (filters.cat && c.cat !== filters.cat || hasScope && !members.some(scope)) return [];
    const heats = c.heats.flatMap(h => {
      if (!h.rows.length) return hasRowFilter ? [] : [h];
      const rows = h.rows.filter(r => {
        const a = r.athlete;
        if (!scope(a) || !geoOk(a) || topN > 0 && (r.place === null || r.place > topN)) return false;
        const text = `${a.bib ?? ""} ${a.gn ?? ""} ${a.fn ?? ""} ${a.club ?? ""} ${a.team ?? ""} ${a.cat ?? ""} ${a.group ?? ""} ${r.status} ${(a.tags ?? []).join(" ")}`.toLowerCase();
        return !query || text.includes(query);
      });
      return rows.length ? [{ ...h, rows }] : [];
    });
    return heats.length ? [{ ...c, heats }] : [];
  });
}
