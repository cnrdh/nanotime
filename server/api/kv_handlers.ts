import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import {
  type R2BucketLike,
  serveR2Snapshot,
} from "../storage/r2_snapshots.ts";
import type { StorageBackend } from "../storage/types.ts";
import { withNormalizedRaceClassification } from "../types.ts";
import {
  assertCanViewRace,
  type AuthConfig,
  canOperateRace,
  isRacePublic,
  publicOrg,
  readSessionUser,
} from "./auth.ts";

export const createRaceGetHandler = (
  storage: StorageBackend,
  authConfig: AuthConfig = {},
  r2Private?: R2BucketLike,
) => {
  return async (c: Context) => {
    const id = c.req.param("id");
    const race = await assertCanViewRace(
      c,
      await storage.getRace(id),
      authConfig,
      storage,
    );
    if (!isRacePublic(race) && r2Private) {
      const allowPrivateR2Meta = race.competition !== "ideal" ||
        await canOperateRace(
          await readSessionUser(c, authConfig, storage),
          race,
          storage,
        );
      if (allowPrivateR2Meta) {
        const hit = await serveR2Snapshot(c, r2Private, id, "meta", {
          private: true,
        });
        if (hit) return hit;
      }
    }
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
