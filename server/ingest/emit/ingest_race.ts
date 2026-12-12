import { ingestRaceEmits } from "../../kv/emit.ts";
import { getRace } from "../../kv/race.ts";
import { ingestTimeSignalsFromRaceEmits } from "../../kv/tag.ts";

if (import.meta.main) {
  //$ deno run ingest/emit/ingest_race.ts 01khxqfkhrfzznzfa42z2kqq94
  const [raceid] = Deno.args;
  const race = await getRace(raceid);
  if (race) {
    await ingestRaceEmits(race);
    await ingestTimeSignalsFromRaceEmits(race);
  }
}
