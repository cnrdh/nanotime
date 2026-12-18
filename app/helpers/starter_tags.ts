import type { Starter } from "t0/server/types.ts";

/** Unique chip / tag numbers registered to a starter (`tags`, `tag1`, `tag2`). */
export const starterTags = (a: Pick<Starter, "tags" | "tag1" | "tag2">): string[] => [
  ...new Set(
    [...(a.tags ?? []), a.tag1, a.tag2]
      .filter((x): x is string => x !== undefined && x !== null && `${x}`.trim() !== "")
      .map((x) => String(x).trim()),
  ),
];

export const hasStarterTag = (
  a: Pick<Starter, "tags" | "tag1" | "tag2">,
): boolean => starterTags(a).length > 0;
