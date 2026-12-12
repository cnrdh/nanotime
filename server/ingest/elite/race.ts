import { EliteRace, EliteRaceRaw } from "./types.ts";

export const parseEliteRace = (err: EliteRace | EliteRaceRaw) => {
  const { RaceDate, FromDate, ToDate } = err;
  return {
    ...err,
    RaceDate: Temporal.PlainDate.from(RaceDate),
    FromDate: Temporal.PlainDateTime.from(FromDate),
    ToDate: Temporal.PlainDateTime.from(ToDate),
  } satisfies EliteRace;
};
