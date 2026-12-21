import { createContext } from "@lit/context";
import type { GeoFilter, GeoOrgIndex } from "../helpers/geo_filter.ts";
import type { Race, Starter } from "t0/server/types.ts";
import type { RaceStateMachine } from "../timing/race_machine.ts";

export interface AuthOrgSummary {
  id: string;
  name: string;
  country?: string;
  operators?: string[];
}

export interface AuthUser {
  sub: string;
  email: string;
  name: string;
  picture?: string;
  role: "admin" | "operator" | "viewer";
  canPoll: boolean;
  canCreateRace?: boolean;
  orgs?: AuthOrgSummary[];
  claimedAthleteUlids?: string[];
  unreadNotificationsCount?: number;
}

export interface AuthState {
  loaded: boolean;
  authenticated: boolean;
  configured: boolean;
  user: AuthUser | null;
  unreadNotificationsCount?: number;
}

export interface T0AppContext {
  lang: string;
  prefers?: {
    colorScheme: string;
  };
  auth?: AuthState;
}

export type ListViewMode = "cards" | "compact";

export interface RaceFilterState {
  query: string;
  gender: "" | "f" | "m";
  group: string;
  cat: string;
  /** Country / county / municipality / club / team selection (see geo_filter.ts). */
  geo?: GeoFilter;
  filtersOpen: boolean;
  viewMode: ListViewMode;
}

export interface T0RaceContext extends Partial<Race> {
  athletes?: Starter[];
  geoIndex?: GeoOrgIndex;
  athleteById?: Map<string, Starter>;
  filters?: RaceFilterState;
  updateFilters?: (patch: Partial<RaceFilterState>) => void;
  machine?: RaceStateMachine;
  machineVersion?: number;
}
export const context = createContext<T0AppContext>(Symbol.for("t0-app"));
export const raceContext = createContext<T0RaceContext>(Symbol.for("t0-race"));
