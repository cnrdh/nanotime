import { EmitStation, Timer } from "../types.ts";
import { getRace, saveRace } from "./race.ts";

const isEmit = (timer: Timer) => {
  const { type, via } = timer;
  return (type && "emit" === type || /api\.emit/.test(via));
};

export const finishStation = (serial: number) => ({
  id: `emit:${serial}`,
  via: "https://api.emit.se/v1",
  "type": "emit",
  "name": "Mål",
  serial,
  "code": 248,
  "role": "finish",
  "required": true,
} satisfies EmitStation);

export const setRaceTimer = async (
  raceid: string,
  timer: Timer | EmitStation,
) => {
  const race = await getRace(raceid);

  if (race) {
    const { timers } = race;
    if (isEmit(timer)) {
      const station = structuredClone(timer) as EmitStation;
      station.id = station.id ?? String(timer.id);
      station.via = station.via ?? "https://api.emit.se/v1";
    }
    const map = new Map(timers.map((t) => [t.id, t]));
    map.set(timer.id, timer);
    race.timers = [...map.values()];
    return await saveRace(race);
  }
};
