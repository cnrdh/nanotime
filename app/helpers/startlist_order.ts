import type { Starter } from "../../server/types.ts";

/** Preserve scheduled ordering, placing athletes with no planned or actual start last. */
export const orderStartlist = (athletes: readonly Starter[]): Starter[] =>
  [...athletes].sort((a, b) => Number(!a.startplanned?.trim() && a.start == null) - Number(!b.startplanned?.trim() && b.start == null));
