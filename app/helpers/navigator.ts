import {
  defaultLang,
  defaultNorwegian,
  knownLanguages,
  sami,
} from "./language.ts";

export const LANG_STORAGE_KEY = "nanotime:lang";

/** Maps legacy, regional, or closely related BCP-47 subtags to a supported locale. */
const LANGUAGE_ALIASES: Record<string, string> = {
  no: defaultNorwegian,
  iw: "he",
  bs: "hr",
  me: "sr",
  mo: "ro",
  lb: "de",
  rm: "de",
  fo: "da",
  gl: "es",
  eu: "es",
  prs: "fa",
  tg: "fa",
};

export const resolveLanguageTag = (tag: string | null | undefined): string | null => {
  if (!tag) return null;
  const cleaned = tag.trim().toLowerCase();
  if (!cleaned) return null;
  const base = cleaned.split(/[-_]/)[0];
  if (knownLanguages.has(base)) return base;
  if (base in LANGUAGE_ALIASES) return LANGUAGE_ALIASES[base];
  if (sami.has(base)) return "se";
  return null;
};

export const getBrowserLang = (nav: Navigator = navigator): string => {
  const langs = nav.languages?.length
    ? nav.languages
    : [nav.language].filter(Boolean);

  for (const entry of langs) {
    const matched = resolveLanguageTag(entry);
    if (matched) return matched;
  }
  return defaultLang;
};

export const getSavedLang = (): string | null => {
  try {
    return resolveLanguageTag(globalThis.localStorage?.getItem(LANG_STORAGE_KEY));
  } catch {
    return null;
  }
};

export const saveLang = (lang: string): void => {
  try {
    globalThis.localStorage?.setItem(LANG_STORAGE_KEY, lang);
  } catch {
    // ignore storage errors (private mode, etc.)
  }
};

export const getLang = (nav: Navigator = navigator): string => {
  try {
    const paramLang = resolveLanguageTag(
      new URLSearchParams(globalThis.location?.search ?? "").get("lang"),
    );
    if (paramLang) return paramLang;
  } catch {
    // ignore
  }
  return getSavedLang() ?? getBrowserLang(nav);
};
