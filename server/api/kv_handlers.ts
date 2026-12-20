import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import type { StorageBackend } from "../storage/types.ts";
import { withNormalizedRaceClassification } from "../types.ts";
import {
  assertCanViewRace,
  type AuthConfig,
  publicOrg,
} from "./auth.ts";

export const createRaceGetHandler = (
  storage: StorageBackend,
  authConfig: AuthConfig = {},
) => {
  return async (c: Context) => {
    const id = c.req.param("id");
    const race = await assertCanViewRace(
      c,
      await storage.getRace(id),
      authConfig,
      storage,
    );
    return c.json({
      race: withNormalizedRaceClassification(race),
    });
  };
};

export const createOrgGetHandler = (storage: StorageBackend) => {
  return async (c: Context) => {
    const id = c.req.param("id");
    const org = await storage.getOrg(id);
    if (!org) {
      throw new HTTPException(404, { message: "Not found" });
    }
    return c.json({ org: publicOrg(org) });
  };
};

export const createGetXIdHandler = (storage: StorageBackend) => {
  return async (c: Context) => {
    const parts = c.req.path.substring(1).split("/");
    const entity = String(parts.at(0));
    const id = String(parts.at(1) ?? "");
    if (entity === "race") {
      const race = await storage.getRace(id);
      if (!race) throw new HTTPException(404, { message: "Not found" });
      return c.json({
        race: withNormalizedRaceClassification(race),
      });
    }
    if (entity === "org") {
      const org = await storage.getOrg(id);
      if (!org) throw new HTTPException(404, { message: "Not found" });
      return c.json({ org: publicOrg(org) });
    }
    throw new HTTPException(404, { message: "Not found" });
  };
};
