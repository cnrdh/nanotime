// https://api.eqtiming.com/docs
import { EqEvent } from "./types.ts";

export async function getEvent(eventId: number) {
  const url = `https://live.eqtiming.com/api/Event/${eventId}`;
  console.warn(url);
  const res = await fetch(url);
  if (res.ok) {
    const data = await res.json() as EqEvent;
    return data;
  }
}
