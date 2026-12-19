/** Sprint rounds have independent clocks and bibs; athlete IDs and tags remain stable. */
export type SprintRound = "quarterfinal" | "semifinal" | "final";
export interface SprintEntry {
  athleteId: string;
  bib: number;
  /** Reviewed finish order (e.g. photo finish); never inferred from bib or seed. */
  place?: number;
  status?: "DNS" | "DNF" | "DSQ";
  /** Undefined follows live results; an operator can pin direct/time qualification or exclusion. */
  qualification?: "Q" | "q" | false;
}
export interface SprintHeat {
  id: string;
  round: SprintRound;
  number: number;
  plannedStart: string;
  /** Exclusive end of the signal window. Windows may overlap for different athletes. */
  end: string;
  /** Actual common gun time, explicitly recorded by an operator. */
  gun?: string;
  /** Operator-visible estimate; confirm or correct it before treating elapsed times as official. */
  gunEstimated?: boolean;
  /** Optional reference to the selected physical pulse; voiding it retracts this start. */
  gunEventId?: string;
  entries: SprintEntry[];
}
export interface SprintClass {
  cat: string;
  /** Exclusive end of prologue evidence; heat readings cannot repair a missing prologue finish. */
  prologueEnd: string;
  heats: SprintHeat[];
}
export interface SprintConfig { classes: SprintClass[] }
