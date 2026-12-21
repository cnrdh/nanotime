import { genId } from "../../helpers/id.ts";
import type { StorageBackend } from "../../storage/types.ts";
import type { EmitStation, Race, Starter } from "../../types.ts";
import { emitBaseV1 } from "../emit/incidents_api.ts";
import { type EqEventInput, raceFromEqEvent, eqStationWarnings } from "./race_from_eq.ts";

export interface EqEtappeDeltakerInput {
  Starttid?: Date | string | null;
}

export interface EqContestantInput {
  Utover?: {
    UID?: number | string | null;
    Fornavn?: string | null;
    Etternavn?: string | null;
    Kjonn?: string | null;
    Land?: { ISO2?: string | null } | null;
    Klubbnavn?: string | null;
  } | null;
  Startnummer?: number | null;
  Pulje?: { Navn?: string | null } | null;
  Klasse?: { Navn?: string | null; Kjonn?: string | null } | null;
  KlubbTeamFormatert?: string | null;
  Chips?: string | null;
  Chip1?: string | number | null;
  Chip2?: string | number | null;
  Status?: { Navn?: string | null; Visible?: boolean | null } | null;
  EtappeDeltaker?: Record<string, EqEtappeDeltakerInput> | null;
  Region?: { Navn?: string | null } | null;
}

export interface EqMetadataClient {
  getEvent(eventId: number): Promise<EqEventInput>;
  getContestants(eventId: number): Promise<Record<string, EqContestantInput>>;
}

export class FetchEqMetadataClient implements EqMetadataClient {
  #fetchFn: typeof fetch;
  #baseUrl: string;

  constructor(
    fetchFn: typeof fetch = fetch,
    baseUrl = "https://live.eqtiming.com",
  ) {
    this.#fetchFn = fetchFn;
    this.#baseUrl = baseUrl.replace(/\/+$/, "");
  }

  async getEvent(eventId: number): Promise<EqEventInput> {
    const url = `${this.#baseUrl}/api/Event/${eventId}`;
    const res = await this.#fetchFn(url);
    if (!res.ok) {
      throw new Error(
        `EQ Event HTTP ${res.status} ${res.statusText} for ${url}`,
      );
    }
    return (await res.json()) as EqEventInput;
  }

  async getContestants(
    eventId: number,
  ): Promise<Record<string, EqContestantInput>> {
    const url = `${this.#baseUrl}/api/Contestants/${eventId}`;
    const res = await this.#fetchFn(url);
    if (!res.ok) {
      throw new Error(
        `EQ Contestants HTTP ${res.status} ${res.statusText} for ${url}`,
      );
    }
    return (await res.json()) as Record<string, EqContestantInput>;
  }
}

const parsePlannedStartTime = (
  raw: unknown,
  timeZone = "Europe/Oslo",
): string => {
  if (raw instanceof Date) {
    if (Number.isNaN(raw.getTime())) return "";
    return Temporal.Instant.fromEpochMilliseconds(raw.getTime())
      .toZonedDateTimeISO(timeZone)
      .toPlainTime()
      .round({ smallestUnit: "second", roundingMode: "trunc" })
      .toString();
  }
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("0001-01-01")) return "";

  const normalized = trimmed.replace(" ", "T");
  // When Starttid carries an explicit UTC Z or offset, convert to the race's local timezone first!
  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(normalized)) {
    try {
      return Temporal.Instant.from(normalized)
        .toZonedDateTimeISO(timeZone)
        .toPlainTime()
        .round({ smallestUnit: "second", roundingMode: "trunc" })
        .toString();
    } catch {
      return "";
    }
  }
  try {
    return Temporal.PlainTime.from(normalized)
      .round({ smallestUnit: "second", roundingMode: "trunc" })
      .toString();
  } catch {
    return "";
  }
};

const hasNonZeroSubsecond = (raw: unknown): boolean => {
  if (typeof raw !== "string") return false;
  const m = raw.trim().match(/\.(\d+)/);
  return Boolean(m && /[1-9]/.test(m[1]));
};

const contestantHasGateStarttid = (contestant: EqContestantInput): boolean => {
  for (const et of Object.values(contestant.EtappeDeltaker ?? {})) {
    if (et?.Starttid !== undefined && et?.Starttid !== null) {
      return hasNonZeroSubsecond(et.Starttid);
    }
  }
  return false;
};

export const starterFromEqContestant = (
  contestant: EqContestantInput,
  timeZone = "Europe/Oslo",
): Starter | null => {
  if (!contestant || typeof contestant !== "object") return null;
  if (contestant.Status && contestant.Status.Visible === false) return null;

  const utover = contestant.Utover;
  if (!utover || utover.UID === undefined || utover.UID === null) {
    return null;
  }

  const id = String(utover.UID);

  // HARD INVARIANT: Only extract planned start time (`Starttid`) from
  // `EtappeDeltaker`. Never read or copy EQ actual/result timing fields
  // (`Fullfort`, `BekreftetTid`, `Tid`, `MalTid`, `TidFormatert`, `Passeringer`,
  // `Resultat`, etc.) into starter or result records.
  const etappeEntries = Object.values(contestant.EtappeDeltaker ?? {});
  let startplanned = "";
  for (const et of etappeEntries) {
    const parsed = parsePlannedStartTime(et?.Starttid, timeZone);
    if (parsed) {
      startplanned = parsed;
      break;
    }
  }

  const tagCandidates: unknown[] = [
    ...(typeof contestant.Chips === "string"
      ? contestant.Chips.split(";")
      : []),
    contestant.Chip1,
    contestant.Chip2,
  ];
  const tags = [
    ...new Set(
      tagCandidates
        .map((t) =>
          typeof t === "string" || typeof t === "number"
            ? String(t).trim()
            : ""
        )
        .filter((t) => t.length > 0 && t !== "0"),
    ),
  ];

  const starter: Starter & { region?: string } = {
    id,
    type: "athlete",
    gn: utover.Fornavn ?? "",
    fn: utover.Etternavn ?? "",
    country: utover.Land?.ISO2 ?? "",
    club: contestant.KlubbTeamFormatert ?? utover.Klubbnavn ?? "",
    region: contestant.Region?.Navn ?? "",
    gender: contestant.Klasse?.Kjonn ?? utover.Kjonn ?? "",
    group: contestant.Pulje?.Navn ?? "",
    cat: contestant.Klasse?.Navn ?? "",
    startplanned,
    tags,
  };

  if (
    typeof contestant.Startnummer === "number" &&
    Number.isFinite(contestant.Startnummer) &&
    contestant.Startnummer > 0
  ) {
    starter.bib = contestant.Startnummer;
  }

  return starter;
};

export interface IngestEqMetadataParams {
  eventId: number;
  raceId?: string;
  storage: StorageBackend;
  client?: EqMetadataClient;
  onlyWithBib?: boolean;
}

export interface IngestEqMetadataResult {
  race: Race;
  starters: Starter[];
  emitStations: EmitStation[];
  warnings: string[];
}

export const ingestEqMetadata = async (
  params: IngestEqMetadataParams,
): Promise<IngestEqMetadataResult> => {
  const {
    eventId,
    raceId = genId(),
    storage,
    client = new FetchEqMetadataClient(),
    onlyWithBib = false,
  } = params;

  const [eqEvent, contestantsMap] = await Promise.all([
    client.getEvent(eventId),
    client.getContestants(eventId),
  ]);

  const existingRace = await storage.getRace(raceId);
  const incomingRace = raceFromEqEvent(eqEvent, raceId);
  const race: Race = {
    ...incomingRace,
    ...(existingRace?.public !== undefined ? { public: existingRace.public } : {}),
    ...(existingRace?.timing !== undefined ? { timing: existingRace.timing } : {}),
    ...(existingRace?.signalChunks !== undefined
      ? { signalChunks: existingRace.signalChunks }
      : {}),
    ...(existingRace?.dbUrl !== undefined ? { dbUrl: existingRace.dbUrl } : {}),
  };
  await storage.saveRace(race);

  const raceTimeZone = race.active?.timeZone || "Europe/Oslo";
  const existingAthletes = await storage.listRaceAthletes(race.id);
  const existingById = new Map(existingAthletes.map((a) => [a.id, a]));

  const starters: Starter[] = [];
  for (const contestant of Object.values(contestantsMap ?? {})) {
    const incoming = starterFromEqContestant(contestant, raceTimeZone);
    if (!incoming) continue;
    if (onlyWithBib && (!incoming.bib || incoming.bib <= 0)) continue;
    const existing = existingById.get(incoming.id);
    if (existing) {
      const mergedTags = [
        ...new Set([...(incoming.tags ?? []), ...(existing.tags ?? [])]),
      ];
      // EQ Timing overwrites EtappeDeltaker.Starttid with the actual start-gate
      // timestamp (with fractional ms) once an athlete starts. Never clobber an
      // existing planned start time once the athlete has started or when EQ's
      // incoming Starttid already carries sub-second gate precision.
      const keepPlannedStart = Boolean(existing.startplanned) && (
        (existing.start !== undefined && existing.start !== null) ||
        contestantHasGateStarttid(contestant)
      );
      starters.push({
        ...incoming,
        tags: mergedTags,
        ...(keepPlannedStart ? { startplanned: existing.startplanned } : {}),
        ...(existing.start !== undefined && existing.start !== null
          ? { start: existing.start }
          : {}),
        ...(existing.finish !== undefined && existing.finish !== null
          ? { finish: existing.finish }
          : {}),
        ...(existing.status && !incoming.status
          ? { status: existing.status }
          : {}),
      });
    } else {
      starters.push(incoming);
    }
  }

  starters.sort((a, b) =>
    (a.bib ?? Number.MAX_SAFE_INTEGER) - (b.bib ?? Number.MAX_SAFE_INTEGER) ||
    a.id.localeCompare(b.id)
  );

  await storage.saveRaceAthletes(race.id, starters);

  const savedRace = (await storage.getRace(race.id)) ?? race;
  const emitStations = (savedRace.timers ?? []).filter(
    (t): t is EmitStation =>
      t.type === "emit" &&
      t.via === emitBaseV1 &&
      typeof (t as Partial<EmitStation>).serial === "number",
  );

  return {
    race: savedRace,
    starters,
    emitStations,
    warnings: eqStationWarnings(eqEvent),
  };
};
