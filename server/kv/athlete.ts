import { kv } from "./kv.ts";
import { Athlete, Race, Starter } from "../types.ts";

const k0 = "athlete";
export const k0_race_athlete = "race_athlete";
// https://www.convex.dev/typescript/core-concepts/data-structures/typescript-map-type

export const raceAthleteKvList = (raceid: string, athid?: string) =>
  athid
    ? kv.list<Starter>({
      start: [k0_race_athlete, raceid, athid],
      prefix: [k0_race_athlete, raceid],
    }, { limit: 1 })
    : kv.list<Starter>({
      prefix: [k0_race_athlete, raceid],
    });

export const getStart = (
  { race, athlete }: { race: Race; athlete: Starter },
) => {
  if ("start" in athlete && athlete.start) {
    return athlete.start;
  } else if ("startplanned" in athlete && athlete.startplanned) {
    const date = Temporal.ZonedDateTime.from(race.active.from).toPlainDate();
    const { timeZone } = race.active;
    const [h, m, s] = athlete.startplanned.split(":").map(Number);
    const time = new Temporal.PlainTime(h, m, s);
    const start = date.toPlainDateTime(time).toZonedDateTime(timeZone);
    return start.epochNanoseconds;
  }
};

// export const parseAthlete = (
//   athlete: AthleteMap,
//   { timeZone }: { timeZone: string },
// ) => {
//   if (!athlete.has("start") && athlete.has("startplanned")) {
//     athlete.set(
//       "start",
//       Temporal.ZonedDateTime.from(
//         athlete.get("startplanned") + `[${timeZone}]`,
//       ).toJSON(),
//     );
//   }
//   if (!athlete.has("id") && athlete.has("bib")) {
//     athlete.set("id", String(athlete.get("bib")));
//   }
//   if (!athlete.has("year") && athlete.has("born")) {
//     athlete.set("year", Number(athlete.get("born")?.substring(0, 4)));
//   }
//   if (!athlete.has("tags")) {
//     athlete.set(
//       "tags",
//       new Set(([athlete.get("tag1"), athlete.get("tag2")] as string[])
//         .filter((t) => t !== undefined)),
//     );
//   }
//   return athlete;
// };

export const saveRaceAthlete = async (
  raceid: string,
  starter: Starter,
) => {
  const key = ["race_athlete", raceid, starter.id];
  return await kv.set(key, starter);
};

// export const getRaceAthlete = async (
//   raceid: string,
//   athleteid: string,
// ) => {
//   const key = [k0, raceid, athleteid];
//   return new Map((await kv.get<AthleteMap>(key))?.value!);
// };

// Create lookup map from tag to athlete
export const createTagBearerLookupMap = async (raceid: string) => {
  const tagBearers = new Map<string, Starter>();
  for await (
    const { value } of kv.list<Starter>({ prefix: [k0_race_athlete, raceid] })
  ) {
    for (const tag of new Set(value.tags ?? [])) {
      tagBearers.set(String(tag), value);
    }
  }
  return tagBearers;
};
