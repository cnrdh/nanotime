import type { Starter } from "t0/server/types.ts";

export const hasTagGuess = (a: Starter) => (a.tagGuesses?.length ?? 0) > 0;
