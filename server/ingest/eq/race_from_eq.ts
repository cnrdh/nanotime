import {
  type Category,
  type EmitStation,
  type Group,
  type GroupTimerSpec,
  type Race,
} from "../../types.ts";
import { emitBaseV1 } from "../emit/incidents_api.ts";

export interface EqAliasInput {
  Value?: string | null;
}

export interface EqStasjonsOppsettInput {
  EtappeUID?: number | null;
  Er_stopp?: boolean | null;
  Er_start?: boolean | null;
  Navn?: string | null;
  Sortering?: number | null;
  Km?: number | null;
}

export interface EqStationInput {
  Alias?: string | null;
  Aliases?: EqAliasInput[] | null;
  Navn?: string | null;
  StasjonsOppsett?: Record<string, EqStasjonsOppsettInput> | null;
}

export interface EqKlasserInput {
  Navn: string;
  AlderFom?: number;
  AlderTom?: number;
  Kjonn?: string;
}

export interface EqPuljerInput {
  EtappeUID?: number | null;
  Navn?: string | null;
}

export interface EqEventInput {
  UID?: number;
  Navn?: string;
  TidsSone?: string;
  Arrangor?: string;
  Sted?: string;
  Land?: { ISO2?: string | null } | null;
  ForsteStart?: Date | string | null;
  StartTid?: Date | string | null;
  StoppTid?: Date | string | null;
  ArrangementStartDato?: Date | string | null;
  ArrangementStoppDato?: Date | string | null;
  Dato?: Date | string | null;
  Klasser?: Record<string, EqKlasserInput> | null;
  Puljer?: Record<string, EqPuljerInput> | null;
  Stasjoner?: Record<string, EqStationInput> | null;
  Disiplin?: { Navn?: string | null; Kode?: string | null } | null;
  Gren?: { Navn?: string | null; Kode?: string | null } | null;
}

const mapEqDisciplineToken = (raw: string | null | undefined): string | null => {
  const token = (raw ?? "").trim().toLowerCase();
  if (!token) return null;
  switch (token) {
    case "c":
    case "cl":
    case "kl":
    case "classic":
    case "classical":
    case "klassisk":
      return "Classical";
    case "f":
    case "ft":
    case "free":
    case "freestyle":
    case "fristil":
    case "friteknikk":
    case "skate":
    case "skøyting":
      return "Freestyle";
    case "p":
    case "skiathlon":
    case "duathlon":
    case "skibytte":
    case "pursuit":
      return "Skiathlon";
    case "sp":
    case "sprint":
      return "Sprint";
    case "relay":
    case "stafett":
      return "Relay";
    default:
      return null;
  }
};

const matchEqDisciplineHint = (raw: string | null | undefined): string | null => {
  const text = (raw ?? "").trim().toLowerCase();
  if (!text) return null;
  switch (true) {
    case text.includes("skiathlon") || text.includes("skibytte") || text.includes("duathlon"):
      return "Skiathlon";
    case text.includes("stafett") || text.includes("relay") || text.includes("lagsprint") || text.includes("team sprint"):
      return "Relay";
    case text.includes("sprint"):
      return "Sprint";
    case text.includes("fristil") || text.includes("freestyle") || text.includes("friteknikk") || text.includes("skøyting") || text.includes("skate") || /\((?:f|ft)\)/.test(text):
      return "Freestyle";
    case text.includes("klassisk") || text.includes("classical") || text.includes("classic") || /\((?:c|k|cl|kl)\)/.test(text):
      return "Classical";
    default:
      return null;
  }
};

export const resolveEqDiscipline = (eq: EqEventInput): string | undefined => {
  for (const hint of [
    eq.Disiplin?.Kode,
    eq.Disiplin?.Navn,
    eq.Gren?.Kode,
    eq.Gren?.Navn,
  ]) {
    const mapped = mapEqDisciplineToken(hint);
    if (mapped) return mapped;
  }
  for (const hint of [eq.Disiplin?.Navn, eq.Gren?.Navn, eq.Navn]) {
    const matched = matchEqDisciplineHint(hint);
    if (matched) return matched;
  }
  return undefined;
};

const serialCodeGlobalRegex = /(?<serial>[0-9]{9})(?<code>[0-9]{3})/g;

const isFinishCode = (code: number) => code === 248;

const extractSerialCodesFromStation = (
  station: EqStationInput,
): { serial: number; code: number }[] => {
  const candidates: string[] = [];
  if (typeof station.Alias === "string" && station.Alias.trim()) {
    candidates.push(station.Alias);
  }
  if (Array.isArray(station.Aliases)) {
    for (const alias of station.Aliases) {
      if (alias && typeof alias.Value === "string" && alias.Value.trim()) {
        candidates.push(alias.Value);
      }
    }
  }

  const seenPairs = new Set<string>();
  const out: { serial: number; code: number }[] = [];
  for (const text of candidates) {
    serialCodeGlobalRegex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = serialCodeGlobalRegex.exec(text)) !== null) {
      if (!match.groups) continue;
      const serial = Number(match.groups.serial);
      const code = Number(match.groups.code);
      if (!Number.isFinite(serial) || !Number.isFinite(code)) continue;
      const pairKey = `${serial}:${code}`;
      if (!seenPairs.has(pairKey)) {
        seenPairs.add(pairKey);
        out.push({ serial, code });
      }
    }
  }
  return out;
};

const toZonedDateTime = (
  val: unknown,
  timeZone: string,
): Temporal.ZonedDateTime | null => {
  if (!val) return null;
  if (val instanceof Temporal.ZonedDateTime) {
    return val;
  }
  if (val instanceof Date) {
    if (Number.isNaN(val.getTime())) return null;
    return Temporal.Instant.fromEpochMilliseconds(val.getTime())
      .toZonedDateTimeISO(timeZone);
  }
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!trimmed || trimmed.startsWith("0001-01-01")) return null;
    try {
      if (trimmed.includes("[")) {
        return Temporal.ZonedDateTime.from(trimmed);
      }
      if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(trimmed)) {
        return Temporal.Instant.from(trimmed).toZonedDateTimeISO(timeZone);
      }
      const normalized = trimmed.replace(" ", "T");
      return Temporal.PlainDateTime.from(normalized).toZonedDateTime(timeZone);
    } catch {
      try {
        return Temporal.ZonedDateTime.from(`${trimmed}[${timeZone}]`);
      } catch {
        return null;
      }
    }
  }
  return null;
};

// https://emit.no/wp-content/uploads/2021/03/ETS2-nor.pdf
export const raceFromEqEvent = (eq: EqEventInput, id: string): Race => {
  const timeZone = eq.TidsSone?.trim() || "Europe/Oslo";
  const where = { venue: { name: eq.Sted ?? "" } };
  const org = {
    name: eq.Arrangor ?? "",
    country: eq.Land?.ISO2 ?? "",
  };

  const from = toZonedDateTime(eq.ForsteStart, timeZone) ??
    toZonedDateTime(eq.StartTid, timeZone) ??
    toZonedDateTime(eq.ArrangementStartDato, timeZone) ??
    toZonedDateTime(eq.Dato, timeZone) ??
    Temporal.Now.zonedDateTimeISO(timeZone);

  const until = toZonedDateTime(eq.StoppTid, timeZone) ??
    toZonedDateTime(eq.ArrangementStoppDato, timeZone) ??
    from;

  const timers = extractTimerStations(eq);
  const groups = extractRaceGroupsWithTimers(eq);

  const discipline = resolveEqDiscipline(eq);

  return {
    id,
    ...(typeof eq.UID === "number" && eq.UID > 0 ? { eqEventId: eq.UID } : {}),
    name: eq.Navn ?? "",
    ...(discipline !== undefined ? { discipline } : {}),
    where,
    orgs: [org],
    active: { from, until, timeZone },
    timers,
    events: [],
    groups,
    categories: extractCats(eq),
  };
};

export const extractCats = (eq: EqEventInput): Category[] => {
  const klasser = eq.Klasser ?? {};
  return Object.values(klasser)
    .map(({ Navn, AlderFom, AlderTom, Kjonn }) => ({
      name: Navn,
      gender: Kjonn && ["m", "f"].includes(Kjonn) ? Kjonn : undefined,
      minage: AlderFom !== undefined && AlderFom >= 0 ? AlderFom : undefined,
      maxage: AlderTom === 99 ? undefined : AlderTom,
    }))
    .sort((a, b) =>
      a.gender && b.gender
        ? a.gender.localeCompare(b.gender)
        : a.gender
        ? -1
        : b.gender
        ? 1
        : 0
    )
    .sort((a, b) =>
      (a.minage ?? Number.MAX_SAFE_INTEGER) -
      (b.minage ?? Number.MAX_SAFE_INTEGER)
    );
};

/** Do not silently turn a race with an unsupported finish feed into a split-only race. */
export function eqStationWarnings(eq: EqEventInput): string[] {
  return Object.values(eq.Stasjoner ?? {}).flatMap(station => {
    if (!station || extractSerialCodesFromStation(station).length) return [];
    const finishes = Object.values(station.StasjonsOppsett ?? {}).filter(n => n?.Er_stopp);
    if (!finishes.length) return [];
    const aliases = [...new Set([station.Alias, ...(station.Aliases ?? []).map(a => a?.Value)]
      .filter((s): s is string => typeof s === "string" && !!s.trim()).map(s => s.trim()))];
    const name = station.Navn?.trim() || finishes[0].Navn?.trim() || "Finish";
    return [`EQ finish station "${name}" (${aliases.join(", ") || "no alias"}) has no supported Emit serial+code mapping. Its finish readings are not imported; polling intermediate stations cannot produce finish results.`];
  });
}

export const extractTimerStations = (eq: EqEventInput): EmitStation[] => {
  const seen = new Set<string>();
  const result: EmitStation[] = [];

  for (const station of Object.values(eq.Stasjoner ?? {})) {
    if (!station) continue;
    const serialCodes = extractSerialCodesFromStation(station);
    if (serialCodes.length === 0) continue;

    const nestedList = station.StasjonsOppsett
      ? Object.values(station.StasjonsOppsett)
      : [];

    for (const { serial, code } of serialCodes) {
      const id = String(serial);
      if (seen.has(id)) continue;

      if (nestedList.length > 0) {
        const isFinish = isFinishCode(code) ||
          nestedList.some((n) => Boolean(n?.Er_stopp));
        const isStart = !isFinish &&
          nestedList.some((n) => Boolean(n?.Er_start));
        const role = isFinish ? "finish" : isStart ? "start" : "pass";
        const required = isFinish ? true : undefined;
        const firstNamed = nestedList.find((n) => n?.Navn?.trim())?.Navn?.trim();
        const name = firstNamed ||
          (typeof station.Navn === "string" && station.Navn.trim()) ||
          id;

        seen.add(id);
        result.push({
          id,
          type: "emit",
          name,
          serial,
          code,
          role,
          via: emitBaseV1,
          required,
        });
      } else {
        const isFinish = isFinishCode(code);
        const role = isFinish ? "finish" : "pass";
        const required = isFinish ? true : undefined;
        const name = (typeof station.Navn === "string" && station.Navn.trim()) ||
          id;

        seen.add(id);
        result.push({
          id,
          type: "emit",
          name,
          serial,
          code,
          role,
          via: emitBaseV1,
          required,
        });
      }
    }
  }

  return result.sort((a, b) =>
    a.role === b.role ? 0 : a.role === "finish" ? -1 : 1
  );
};

export const extractRaceGroupsWithTimers = (eq: EqEventInput): Group[] => {
  const etappeToNames = new Map<number, string[]>();

  for (const pulje of Object.values(eq.Puljer ?? {})) {
    if (!pulje || !pulje.EtappeUID || !pulje.Navn?.trim()) continue;
    const names = etappeToNames.get(pulje.EtappeUID) ?? [];
    const trimmed = pulje.Navn.trim();
    if (!names.includes(trimmed)) {
      names.push(trimmed);
    }
    etappeToNames.set(pulje.EtappeUID, names);
  }

  const etappeToPoints = new Map<
    number,
    {
      name: string;
      sort: number;
      ids: string[];
      role: "finish" | "pass";
      km?: number;
    }[]
  >();

  for (const station of Object.values(eq.Stasjoner ?? {})) {
    if (!station) continue;
    const serialCodes = extractSerialCodesFromStation(station);
    if (serialCodes.length === 0) continue;

    for (const nested of Object.values(station.StasjonsOppsett ?? {})) {
      if (!nested) continue;
      const etappe = nested.EtappeUID;
      const name = nested.Navn?.trim() ||
        (typeof station.Navn === "string" ? station.Navn.trim() : "");
      const sort = nested.Sortering ?? 9999;
      const km = typeof nested.Km === "number" && Number.isFinite(nested.Km) && nested.Km > 0
        ? nested.Km
        : undefined;

      if (etappe && name && etappeToNames.has(etappe)) {
        const list = etappeToPoints.get(etappe) ?? [];
        const isFinish = typeof nested.Er_stopp === "boolean"
          ? nested.Er_stopp
          : serialCodes.some(({ code }) => isFinishCode(code));
        const role = isFinish ? "finish" : "pass";
        const ids = serialCodes.map(({ serial, code }) => `${serial}:${code}`);
        list.push({
          name,
          sort,
          ids,
          role,
          ...(km !== undefined ? { km } : {}),
        });
        etappeToPoints.set(etappe, list);
      }
    }
  }

  const result: Group[] = [];

  for (const [etappe, names] of etappeToNames) {
    const points = [...(etappeToPoints.get(etappe) ?? [])].sort(
      (a, b) => a.sort - b.sort,
    );

    const timers: GroupTimerSpec[] = points.map((p) => ({
      name: p.name,
      rule: "first",
      role: p.role,
      ids: p.ids,
      ...(p.km !== undefined ? { km: p.km } : {}),
    }));

    for (const name of names) {
      result.push({ name, timers });
    }
  }

  return result;
};
