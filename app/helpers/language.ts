import enMessages from "../locales/en.json" with { type: "json" };
import nbMessages from "../locales/nb.json" with { type: "json" };

export interface LanguageOption {
  code: string;
  label: string;
  rtl?: boolean;
}

export const SUPPORTED_LANGUAGES: readonly LanguageOption[] = [
  { code: "nb", label: "Norsk bokmål" },
  { code: "nn", label: "Norsk nynorsk" },
  { code: "en", label: "English" },
  { code: "se", label: "Davvisámegiella" },
  { code: "sv", label: "Svenska" },
  { code: "fi", label: "Suomi" },
  { code: "da", label: "Dansk" },
  { code: "is", label: "Íslenska" },
  { code: "de", label: "Deutsch" },
  { code: "fr", label: "Français" },
  { code: "it", label: "Italiano" },
  { code: "es", label: "Español" },
  { code: "pt", label: "Português" },
  { code: "nl", label: "Nederlands" },
  { code: "ca", label: "Català" },
  { code: "pl", label: "Polski" },
  { code: "cs", label: "Čeština" },
  { code: "sk", label: "Slovenčina" },
  { code: "sl", label: "Slovenščina" },
  { code: "hu", label: "Magyar" },
  { code: "ro", label: "Română" },
  { code: "et", label: "Eesti" },
  { code: "lv", label: "Latviešu" },
  { code: "lt", label: "Lietuvių" },
  { code: "hr", label: "Hrvatski" },
  { code: "sr", label: "Српски" },
  { code: "bg", label: "Български" },
  { code: "el", label: "Ελληνικά" },
  { code: "sq", label: "Shqip" },
  { code: "mk", label: "Македонски" },
  { code: "uk", label: "Українська" },
  { code: "ru", label: "Русский" },
  { code: "be", label: "Беларуская" },
  { code: "tr", label: "Türkçe" },
  { code: "ka", label: "ქართული" },
  { code: "hy", label: "Հայերեն" },
  { code: "az", label: "Azərbaycan" },
  { code: "kk", label: "Қазақша" },
  { code: "ky", label: "Кыргызча" },
  { code: "uz", label: "Oʻzbekcha" },
  { code: "mn", label: "Монгол" },
  { code: "ja", label: "日本語" },
  { code: "ko", label: "한국어" },
  { code: "zh", label: "中文" },
  { code: "fa", label: "فارسی", rtl: true },
  { code: "he", label: "עברית", rtl: true },
  { code: "ar", label: "العربية", rtl: true },
  { code: "hi", label: "हिन्दी" },
  { code: "th", label: "ไทย" },
  { code: "sw", label: "Kiswahili" },
];

const en = "en";
const nb = "nb";
export const norwegian = new Set(["no", "nn", nb]);
export const scandi = new Set([...norwegian, "sv", "da"]);
export const sami = new Set(["se", "sma", "smj", "smn", "sms"]);
export const defaultNorwegian = nb;
export const defaultLang = en;
export const knownLanguages = new Set(SUPPORTED_LANGUAGES.map((l) => l.code));
export const rtlLanguages = new Set(
  SUPPORTED_LANGUAGES.filter((l) => l.rtl).map((l) => l.code),
);

export const isRtlLanguage = (lang: string): boolean => rtlLanguages.has(lang);

type NestedMessages = {
  [key: string]: string | NestedMessages;
};

type DotKeys<T, Prefix extends string = ""> = T extends string
  ? Prefix
  : {
      [K in keyof T & string]: DotKeys<
        T[K],
        Prefix extends "" ? K : `${Prefix}.${K}`
      >;
    }[keyof T & string];

export type MessageKey = DotKeys<typeof enMessages>;

const flattenMessages = (
  obj: NestedMessages,
  prefix = "",
  out = new Map<string, string>(),
): Map<string, string> => {
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (typeof v === "string") {
      out.set(key, v);
    } else if (v && typeof v === "object") {
      flattenMessages(v, key, out);
    }
  }
  return out;
};

const dictionaries = new Map<string, Map<string, string>>([
  [en, flattenMessages(enMessages)],
  [nb, flattenMessages(nbMessages)],
]);

const localeLoaders = import.meta.glob<{ default: NestedMessages }>([
  "../locales/*.json",
  "!../locales/en.json",
  "!../locales/nb.json",
]);

const inflightLoads = new Map<string, Promise<void>>();

export const loadLocale = async (lang: string): Promise<void> => {
  if (!lang || dictionaries.has(lang)) return;
  const existing = inflightLoads.get(lang);
  if (existing) return existing;

  const loader = localeLoaders[`../locales/${lang}.json`];
  if (!loader) return;

  const promise = loader()
    .then((mod) => {
      const data = mod.default ?? (mod as unknown as NestedMessages);
      dictionaries.set(lang, flattenMessages(data));
    })
    .catch((err) => {
      console.warn(`[i18n] Failed to load locale "${lang}":`, err);
    })
    .finally(() => {
      inflightLoads.delete(lang);
    });

  inflightLoads.set(lang, promise);
  return promise;
};

const interpolate = (
  template: string,
  params?: Record<string, string | number>,
): string => {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, name) =>
    name in params ? String(params[name]) : match,
  );
};

const fallbackDictFor = (lang: string): Map<string, string> => {
  const exact = dictionaries.get(lang);
  if (exact) return exact;
  if (lang === "nn" || lang === "se") {
    return dictionaries.get(defaultNorwegian) ?? dictionaries.get(defaultLang)!;
  }
  return dictionaries.get(defaultLang)!;
};

export const t = (
  key: MessageKey,
  lang: string = defaultLang,
  params?: Record<string, string | number>,
): string => {
  const dict = fallbackDictFor(lang);
  const norwegianFallback =
    lang === "nn" || lang === "se"
      ? dictionaries.get(defaultNorwegian)?.get(key)
      : undefined;
  const raw = dict.get(key) ??
    norwegianFallback ??
    dictionaries.get(defaultLang)!.get(key) ??
    key;
  return interpolate(raw, params);
};
