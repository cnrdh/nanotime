const cp = (c: string) => (c.codePointAt(0) ?? 0) + 127397;
export const countryFlag = (country2: string) =>
  String.fromCodePoint(...[...country2.substring(0, 2).toUpperCase()].map(cp));
export const countryFromIoc = (c3: string) => {
  try {
    switch (c3.toUpperCase()) {
      case "DEN":
        return "DK";
      case "SWE":
        return "SE";
      case "SUI":
        return "CH";
      default:
        return c3.substring(0, 2);
    }
  } catch (_e) {
    console.error("Unknown country code", c3);
  }
  return "";
};

export const iocFlag = (c3: string) => countryFlag(countryFromIoc(c3));

const intlRegion = (lang: Intl.LocalesArgument) =>
  new Intl.DisplayNames(lang, { type: "region" });

const validCountry = (c: string) => /^[A-Z]{2}$/.test(c);
export const countryName = (c: string, lang) =>
  validCountry(c) ? intlRegion(lang).of(countryFromIoc(c)) : c;
