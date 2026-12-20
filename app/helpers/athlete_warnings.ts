import type { Starter } from "../../server/types.ts";

export type AthleteWarningTranslateFn = (
  key:
    | "common.women"
    | "common.men"
    | "athleteWarn.genderClassMismatch"
    | "athleteWarn.missingGender"
    | "athleteWarn.missingClass",
  lang?: string,
  params?: Record<string, string | number>,
) => string;

export type AthleteWarningCode =
  | "gender-class-mismatch"
  | "missing-gender"
  | "missing-class";

export interface AthleteWarning {
  code: AthleteWarningCode;
  expectedGender?: "f" | "m";
  actualGender?: string;
  cat?: string;
}

const MIXED_OR_NEUTRAL_RE =
  /\b(?:mix|mixed|blandet|åpen|apen|open|felles|trim|mosjon|tur|arrangør|skole|uten\s+tid)\b|\b[gjkmhd]\s*\/\s*[gjkmhd]\b/i;

const FEMALE_WORD_RE =
  /\b(?:jenter?|kvinner?|damer?|women|woman|girls?|ladies|female)\b/i;
const FEMALE_PREFIX_RE =
  /^(?:J|K|D|F)(?:\s+\d|\d|\s+(?:sen|jun|vet|eld|yng|u\d))/i;

const MALE_WORD_RE =
  /\b(?:gutter?|menn|mann|herrer?|herre|men|man|boys?|male)\b/i;
const MALE_PREFIX_RE =
  /^(?:G|M|H)(?:\s+\d|\d|\s+(?:sen|jun|vet|eld|yng|u\d))/i;

/**
 * Infers the expected gender (`"f"` or `"m"`) from a race class name like
 * `"J 8 år"`, `"Kvinner senior"`, `"G15"`, or `"Menn junior"`.
 * Returns `null` for mixed, open, or neutral classes.
 */
export const inferGenderFromClass = (cat: string | undefined): "f" | "m" | null => {
  const trimmed = (cat ?? "").trim();
  if (!trimmed) return null;
  if (MIXED_OR_NEUTRAL_RE.test(trimmed)) return null;

  const isFemale = FEMALE_WORD_RE.test(trimmed) || FEMALE_PREFIX_RE.test(trimmed);
  const isMale = MALE_WORD_RE.test(trimmed) || MALE_PREFIX_RE.test(trimmed);

  if (isFemale && isMale) return null;
  if (isFemale) return "f";
  if (isMale) return "m";
  return null;
};

/**
 * Detects high-signal metadata anomalies on a starter record (such as a gender
 * that contradicts the class name, missing gender on a gendered class, or
 * missing class).
 */
export const detectAthleteWarnings = (starter: Starter): AthleteWarning[] => {
  const warnings: AthleteWarning[] = [];
  const cat = starter.cat?.trim() ?? "";
  const actualGender = starter.gender?.trim().toLowerCase() ?? "";

  if (!cat) {
    warnings.push({ code: "missing-class" });
    return warnings;
  }

  const expected = inferGenderFromClass(cat);
  if (expected) {
    if ((actualGender === "f" || actualGender === "m") && actualGender !== expected) {
      warnings.push({
        code: "gender-class-mismatch",
        expectedGender: expected,
        actualGender,
        cat,
      });
    } else if (!actualGender) {
      warnings.push({
        code: "missing-gender",
        expectedGender: expected,
        cat,
      });
    }
  }

  return warnings;
};

export const countAthletesWithWarnings = (
  athletes: readonly Starter[],
): number => {
  let count = 0;
  for (const ath of athletes) {
    if (detectAthleteWarnings(ath).length > 0) count++;
  }
  return count;
};

const genderLabel = (
  g: string | undefined,
  lang: string,
  translate: AthleteWarningTranslateFn,
): string => {
  switch (g) {
    case "f":
      return translate("common.women", lang);
    case "m":
      return translate("common.men", lang);
    default:
      return g || "—";
  }
};

export const formatAthleteWarning = (
  warning: AthleteWarning,
  lang: string,
  translate: AthleteWarningTranslateFn,
): string => {
  switch (warning.code) {
    case "gender-class-mismatch":
      return translate("athleteWarn.genderClassMismatch", lang, {
        actual: genderLabel(warning.actualGender, lang, translate),
        expected: genderLabel(warning.expectedGender, lang, translate),
        cat: warning.cat ?? "—",
      });
    case "missing-gender":
      return translate("athleteWarn.missingGender", lang, {
        expected: genderLabel(warning.expectedGender, lang, translate),
        cat: warning.cat ?? "—",
      });
    case "missing-class":
      return translate("athleteWarn.missingClass", lang);
  }
};
