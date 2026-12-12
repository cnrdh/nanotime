export interface EliteRace {
  Id: string;
  Organizer: string;
  Name: string;
  Place: string;
  Federation: string;
  Nation: string;
  RaceDateOnly: string;
  RaceDate: Temporal.PlainDate;
  FromDate: Temporal.PlainDateTime;
  ToDate: Temporal.PlainDateTime;
  Level: number;
  Class: object;
  HeatSetup: unknown[];
  TaID: null;
  TaEventID: null;
  Sport: string;
  Software: null;
  NextStart: null;
  LiveScroll: unknown[];
  TimingStation: unknown[];
  NextAthleteID: null;
  TimeZone: number;
  Theme: null;
  ActiveClass: number;
  LastTimeID: number;
  LoadedRace: boolean;
  RaceVisible: boolean;
  JuryData: null;
  Courses: unknown[];
  Athletes: unknown[];
  DisplayConfiguration: null;
  DisplayConfigurationId: null;
  ExtraInfo: null;
  Weather: null;
}
export type EliteRaceRaw =
  & Omit<
    EliteRace,
    "RaceDate" | "FromDate" | "ToDate" | "RaceDateOnly"
  >
  & {
    "RaceDateOnly": string; // isodate
    "RaceDate": string; // plain datetime
    "FromDate": string; // plain datetime
    "ToDate": string; // plain datetime
  };
