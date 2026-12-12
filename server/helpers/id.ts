import { monotonicFactory } from "ulid";

const monotonicUlid = monotonicFactory();

export const forceId = <T>(o: object) =>
  (false === "id" in o || String(o.id) !== o.id)
    ? { id: genId(), ...o } as T
    : o as T;

export const genId = (seedTime?: number) =>
  monotonicUlid(seedTime).toLowerCase();
