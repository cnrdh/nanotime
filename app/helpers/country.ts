const cp = (c: string) => (c.codePointAt(0) ?? 0) + 127397;
export const countryFlag = (country2: string) =>
  String.fromCodePoint(...[...country2.substring(0, 2).toUpperCase()].map(cp));

const IOC_TO_ISO2: Record<string, string> = {
  AND: "AD",
  AUS: "AU",
  AUT: "AT",
  BEL: "BE",
  BLR: "BY",
  BUL: "BG",
  CAN: "CA",
  CHN: "CN",
  CRO: "HR",
  CZE: "CZ",
  DEN: "DK",
  ESP: "ES",
  EST: "EE",
  FIN: "FI",
  FRA: "FR",
  GBR: "GB",
  GER: "DE",
  GRE: "GR",
  HUN: "HU",
  IRL: "IE",
  ISL: "IS",
  ITA: "IT",
  JPN: "JP",
  KAZ: "KZ",
  KOR: "KR",
  LAT: "LV",
  LIE: "LI",
  LTU: "LT",
  LUX: "LU",
  NED: "NL",
  NOR: "NO",
  NZL: "NZ",
  POL: "PL",
  POR: "PT",
  ROU: "RO",
  RUS: "RU",
  SLO: "SI",
  SRB: "RS",
  SUI: "CH",
  SVK: "SK",
  SWE: "SE",
  TUR: "TR",
  UKR: "UA",
  USA: "US",
};

export const countryFromIoc = (c3: string) => {
  try {
    const up = c3.trim().toUpperCase();
    if (!up) return "";
    if (up.length === 2) return up;
    return IOC_TO_ISO2[up] ?? up.substring(0, 2);
  } catch (_e) {
    console.error("Unknown country code", c3);
  }
  return "";
};

export const iocFlag = (c3: string) => countryFlag(countryFromIoc(c3));

const intlRegion = (lang: Intl.LocalesArgument) =>
  new Intl.DisplayNames(lang, { type: "region" });

const validCountry = (c: string) => /^[A-Z]{2}$/.test(c);
export const countryName = (c: string, lang: Intl.LocalesArgument) => {
  const iso2 = countryFromIoc(c);
  return validCountry(iso2) ? intlRegion(lang).of(iso2) : c;
};
