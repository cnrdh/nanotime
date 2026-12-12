import { getEliteRace } from "./api.ts";
import { parseEliteRace } from "./race.ts";
import type { EliteRace, EliteRaceRaw } from "./types.ts";

import { genId } from "../../helpers/id.ts";
import { ndjson } from "../../helpers/json.ts";
import type { Race } from "../../types.ts";
import { saveRace } from "../../kv/race.ts";
import { time } from "node:console";

const guessTz = (c: string) => {
  switch (c.toUpperCase()) {
    case "NO":
    case "NOR":
      return "Europe/Oslo";
  }
};

const base = "https://live.api.nsftiming.no";

export const raceFromEliteRace = (
  eliteRace: EliteRace | EliteRaceRaw,
  id: string,
) => {
  const er = parseEliteRace(eliteRace);
  const country = er.Nation;
  const where = { country, venue: { name: er.Place } };

  const timeZone = guessTz(er.Nation) ?? "UTC";
  const org = { name: er.Organizer, country };

  const from = er.FromDate.toZonedDateTime(timeZone);
  const until = Temporal.PlainDate.compare(er.FromDate, er.ToDate) < 1
    ? from.add("PT24H")
    : er.ToDate.toZonedDateTime(timeZone);

  return {
    id,
    name: er.Name,
    where,
    orgs: [org],
    active: { from, until, timeZone },
    timers: [],
    groups: [],
    categories: [],
    events: [],
  } satisfies Race;
};

if (import.meta.main) {
  const [_id, _raceid] = Deno.args;
  if (_id) {
    const eliteid = Number(_id);
    const er = await getEliteRace(eliteid, base);
    if (er) {
      const raceid = _raceid ?? genId();
      const race = raceFromEliteRace(er, raceid);
      if (race) {
        await saveRace(race);
      }
    }
  }
}
