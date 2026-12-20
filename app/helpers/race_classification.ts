import enMessages from "../locales/en.json" with { type: "json" };
import nbMessages from "../locales/nb.json" with { type: "json" };
import type { Race } from "../../server/types.ts";

export type RaceSportMessageKey = "race.sport.langrenn";

export type RaceDisciplineMessageKey =
  | "race.discipline.classical"
  | "race.discipline.freestyle"
  | "race.discipline.skiathlon"
  | "race.discipline.sprint"
  | "race.discipline.relay";

export type RaceClassificationMessageKey =
  | "race.sport"
  | "race.discipline"
  | RaceSportMessageKey
  | RaceDisciplineMessageKey;

export type RaceClassificationTranslateFn = (
  key: RaceClassificationMessageKey,
  lang?: string,
) => string;

export const normalizeRaceSport = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
};

export const normalizeRaceDiscipline = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
};

const stripRacePrefix = (key: RaceClassificationMessageKey): string =>
  key.slice("race.".length);

const defaultTranslate: RaceClassificationTranslateFn = (key, lang = "en") => {
  const shortKey = stripRacePrefix(key) as keyof typeof enMessages.race;
  switch (lang) {
    case "nb":
    case "nn":
    case "no":
    case "se":
      return nbMessages.race[shortKey] ?? enMessages.race[shortKey] ?? key;
    default:
      return enMessages.race[shortKey] ?? key;
  }
};

export const raceSportMessageKey = (
  value: unknown,
): RaceSportMessageKey | null => {
  const normalized = normalizeRaceSport(value);
  if (!normalized) return null;
  switch (normalized.toLowerCase()) {
    case "langrenn":
    case "cross-country":
    case "cross country":
    case "xc":
      return "race.sport.langrenn";
    default:
      return null;
  }
};

export const raceDisciplineMessageKey = (
  value: unknown,
): RaceDisciplineMessageKey | null => {
  const normalized = normalizeRaceDiscipline(value);
  if (!normalized) return null;
  switch (normalized.toLowerCase()) {
    case "classical":
    case "classic":
    case "klassisk":
      return "race.discipline.classical";
    case "freestyle":
    case "free":
    case "fristil":
    case "skating":
    case "skate":
      return "race.discipline.freestyle";
    case "skiathlon":
    case "pursuit":
    case "duathlon":
      return "race.discipline.skiathlon";
    case "sprint":
      return "race.discipline.sprint";
    case "relay":
    case "stafett":
      return "race.discipline.relay";
    default:
      return null;
  }
};

export const localizeRaceSport = (
  value: unknown,
  lang = "nb",
  translate: RaceClassificationTranslateFn = defaultTranslate,
): string | undefined => {
  const normalized = normalizeRaceSport(value);
  if (!normalized) return undefined;
  const key = raceSportMessageKey(normalized);
  return key ? translate(key, lang) : normalized;
};

export const localizeRaceDiscipline = (
  value: unknown,
  lang = "nb",
  translate: RaceClassificationTranslateFn = defaultTranslate,
): string | undefined => {
  const normalized = normalizeRaceDiscipline(value);
  if (!normalized) return undefined;
  const key = raceDisciplineMessageKey(normalized);
  return key ? translate(key, lang) : normalized;
};

export const raceClassificationParts = (
  race: Pick<Race, "sport" | "discipline">,
  lang = "nb",
  translate: RaceClassificationTranslateFn = defaultTranslate,
): string[] => {
  const sport = localizeRaceSport(race.sport, lang, translate);
  const discipline = localizeRaceDiscipline(race.discipline, lang, translate);
  return [sport, discipline].filter((part): part is string => Boolean(part));
};

export const formatRaceClassification = (
  race: Pick<Race, "sport" | "discipline">,
  lang = "nb",
  translate: RaceClassificationTranslateFn = defaultTranslate,
): string => raceClassificationParts(race, lang, translate).join(", ");

export const formatRaceClassificationLabel = (
  race: Pick<Race, "sport" | "discipline">,
  lang = "nb",
  translate: RaceClassificationTranslateFn = defaultTranslate,
): string => {
  const sport = localizeRaceSport(race.sport, lang, translate);
  const discipline = localizeRaceDiscipline(race.discipline, lang, translate);
  const parts: string[] = [];
  if (sport) parts.push(`${translate("race.sport", lang)}: ${sport}`);
  if (discipline) parts.push(`${translate("race.discipline", lang)}: ${discipline}`);
  return parts.join(", ");
};
