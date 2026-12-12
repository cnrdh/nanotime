import { kv } from "./kv.ts";
import { forceId } from "../helpers/id.ts";
import type { Category, Race, Timer, Track } from "../types.ts";
export const k0_race = "race";

const isoDateRegex = /^(?<year>[0-9]{4})-(?<month>[0-9]{2})-(?<day>[0-9]{2})$/;

const plainTimeRegex =
  /^(?<hour>[0-9]{2}):(?<minute>[0-9]{2}):(?<second>[0-9]{2})/;

const extractNumbers = (
  keys: string[],
  groups: Record<string, string>,
) => keys.map((key) => groups[key]).map(Number);

export const parseRace = (race: Race) => {
  const { active: { timeZone, from, until } } = race;
  race.active = {
    timeZone,
    from: from ? Temporal.ZonedDateTime.from(from) : "",
    until: until ? Temporal.ZonedDateTime.from(until) : "",
  };
  return race;
};

export const saveRace = async (_race: Race) => {
  const race = forceId<Race>(_race);
  const key = [k0_race, race.id];
  race.timers = (race.timers ?? []).map((timer) => forceId<Timer>(timer));
  race.tracks = (race.tracks ?? []).map((track) => forceId<Track>(track));
  race.categories = (race.categories ?? []).map((cat) =>
    forceId<Category>(cat)
  );
  race.events = (race.events ?? []).map((ev) => forceId<unknown>(ev));

  const { from, until, timeZone } = race.active;
  race.active.from = from.toString();
  race.active.until = until.toString();
  console.warn(race);
  return await kv.set(key, race);
};

export const deleteRace = async (id: string) => {
  const maybe = await getRace(id);
  await kv.delete([k0_race, id]);
  return { deleted: maybe };
};

export const getRaceEntry = async (id: string) =>
  await kv.get<Race>([k0_race, id]);
export const getRace = async (id: string) => {
  const race = (await getRaceEntry(id))?.value;
  return race ? parseRace(race) : null;
};
