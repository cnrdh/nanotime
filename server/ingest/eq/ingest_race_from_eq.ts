import { raceFromEqEvent } from "./race_from_eq.ts";
import { getEvent } from "./api.ts";

import { getRace, saveRace } from "nanotime/kv/race.ts";
import { ingestRaceEmits } from "nanotime/kv/emit.ts";
import { ingestTimeSignalsFromRaceEmits } from "nanotime/kv/tag.ts";
import { k0_race_athlete, saveRaceAthlete } from "../../kv/athlete.ts";

// cli:
import { deleteKvPrefix } from "nanotime/kv/kv.ts";
import { genId } from "nanotime/helpers/id.ts";
import { sortedTimeSignals } from "../../kv/run.ts";
import { startersFromEqEvent } from "./startlist_api.ts";

export const ingestRaceFromEqEventId = async (
  eqid: number,
  _raceid?: string,
) => {
  const eqevent = await getEvent(eqid);
  if (eqevent) {
    const raceid = _raceid ? _raceid : genId();
    const race = raceFromEqEvent(eqevent, raceid);
    await saveRace(race);

    const { from, until, timeZone } = race.active;
    console.warn(race.name, from, until);

    // ingest race athletes from EQ API
    // await deleteKvPrefix([k0_race_athlete, race.id]);
    await ingestStartlist(eqid, race.id);

    // ingest emit messages from Emit API
    // (collects emits sent during the race, but stored independent of race)
    await ingestRaceEmits(race);

    // convert emit into timer signals (nanosecond when tag passes timer)
    await ingestTimeSignalsFromRaceEmits(race);

    return await getRace(race.id);
  }
};

const ingestStartlist = async (eqid: number, raceid: string) => {
  const count = { ok: 0 };
  const starters = [];
  for await (const starter of startersFromEqEvent(eqid)) {
    if (starter.bib && starter.bib > 0) {
      starters.push(starter);
    }
  }
  const sorted = starters.toSorted((a, b) => a.bib! - b.bib!);
  for await (const starter of sorted) {
    const res = await saveRaceAthlete(raceid, starter);
    if (res.ok) {
      ++count.ok;
    }
  }
  console.warn(
    `Ingested ${count.ok}/${starters.length} athletes into ${raceid} from EQ event ${eqid}`,
  );
};

if (import.meta.main) {
  // deno run -N=live.eqtiming.com,api.emit.se ingest/eq/ingest_race_from_eq.ts 80979 01kfre5ne2wbfh45tnq4rzw2gj
  // deno run -N ingest/eq/ingest_race_from_eq.ts 80861 01kg7sce6qby6ea1ef8epm7bjv # Sonerenn
  // deno run -N ingest/eq/ingest_race_from_eq.ts 79992
  // deno run -N ingest/eq/ingest_race_from_eq.ts 79991 # Adventsrennet 2025
  // deno run -A ingest/eq/ingest_race_from_eq.ts 81261 01kgyv03cffwzatntz2jfnp9xf # TSKL 2026-02-08
  // deno run -A ingest/eq/ingest_race_from_eq.ts 84259 # Rulleskirenn, høsten 2026

  const [_eq, _race] = Deno.args;
  const eventid = _eq ? Number(_eq) : null;
  if (eventid) {
    const race = await ingestRaceFromEqEventId(eventid, _race);
    if (race) {
      const { id } = race;
      console.warn({ race: id });
    }
  }
}
