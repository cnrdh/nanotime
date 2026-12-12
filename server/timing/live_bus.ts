import type { Starter } from "../types.ts";

export interface LiveStationInfo {
  id: string;
  name: string;
  role: string;
}

export interface LivePassPayload {
  MessageType: string;
  Id: number;
  UnitId: number;
  PostCode: number;
  IncidentNumber: number;
  TransponderNumber: number | null;
  IncidentTimeStamp: string;
  time: string;
  used: string | null;
  station: LiveStationInfo;
  athlete: Starter | null;
  debugPhase?: string;
  OriginalMessage?: string;
  deltaMs?: number | null;
}

export interface LivePassEvent {
  raceId: string;
  eventId: string;
  ns: bigint;
  payload: LivePassPayload;
}

export type LiveEventListener = (event: LivePassEvent) => void;

export class LiveEventBus {
  #listeners = new Map<string, Set<LiveEventListener>>();

  subscribe(raceId: string, listener: LiveEventListener): () => void {
    let set = this.#listeners.get(raceId);
    if (!set) {
      set = new Set();
      this.#listeners.set(raceId, set);
    }
    set.add(listener);

    return () => {
      const current = this.#listeners.get(raceId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.#listeners.delete(raceId);
      }
    };
  }

  publish(event: LivePassEvent): void {
    const set = this.#listeners.get(event.raceId);
    if (!set || set.size === 0) return;
    for (const listener of [...set]) {
      try {
        listener(event);
      } catch (err) {
        console.warn("LiveEventBus listener error:", err);
      }
    }
  }

  listenerCount(raceId?: string): number {
    if (raceId !== undefined) {
      return this.#listeners.get(raceId)?.size ?? 0;
    }
    let total = 0;
    for (const set of this.#listeners.values()) {
      total += set.size;
    }
    return total;
  }
}
