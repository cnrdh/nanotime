import type { Race } from "t0/server/types.ts";
import type { AuthUser } from "../html/context.ts";

export const canEditRace = (
  user: AuthUser | null | undefined,
  race: Partial<Pick<Race, "orgs">> | null | undefined,
): boolean => {
  if (!user || !race) return false;
  if (user.role === "admin") return true;
  if (user.role !== "operator") return false;
  const userOrgIds = new Set(
    (user.orgs ?? []).map((o) => o.id).filter(Boolean),
  );
  if (userOrgIds.size === 0) return false;
  return (race.orgs ?? []).some(
    (org) => "id" in org && Boolean(org.id) && userOrgIds.has(org.id),
  );
};
