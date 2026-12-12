import { EliteRace, EliteRaceRaw } from "./types.ts";

export async function getEliteRace(id: number, base: string | URL) {
  const url = new URL(`/api/livePG/GetRace/${id}`, base);
  const res = await fetch(url);
  console.warn(res);
  if (res.ok) {
    const data = await res.json() as EliteRaceRaw;
    return data;
  }
}
