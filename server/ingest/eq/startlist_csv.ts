// import { parse } from "@std/csv";
// import { deprecatedSaveRaceAthlete } from "../../kv/athlete.ts";
// import { getRace, saveRace } from "../../kv/race.ts";
// import { Race } from "../../types.ts";

// // const expected =
// //   `distanse;startnummer;seeding;deltakeruid;utoveruid;fornavn;etternavn;stafettlagnavn;klubb;klubb2;team;krets;lagnavn;yob;kjonn;land;starttid;klasse;pulje;regtidspunkt;etteranmeldt;eranonym;eranonymmanueltsatt;emitagid;company;uci;chip1;chip2;antdeltatt;`;

// const plus1 = (value: string, countmap: Map<string, number>) =>
//   countmap.set(
//     value,
//     1 + (countmap.get(value) ?? 0),
//   );

// const eqkeymap = new Map([
//   ["fornavn", "gn"],
//   ["etternavn", "fn"],
//   ["startnummer", "bib"],
//   ["chip1", "tag1"],
//   ["chip2", "tag2"],
//   ["klasse", "cat"],
//   ["klubb", "club"],
//   ["team", "team"],
//   ["yob", "born"],
//   ["pulje", "group"],
//   ["land", "country"],
//   ["kjonn", "gender"],
//   ["starttid", "startplanned"],
// ]);

// const countryMap = {
//   "NOR": "NO",
//   "SUI": "CH",
//   "FRA": "FR",
//   "FIN": "FI",
//   "DEN": "DK",
// };
// const isoCode = (country: string) => countryMap?.[country] ?? country;

// const value = (k: string, v: string) => {
//   const numbers = new Set(["bib"]);
//   const uppercase = new Set(["gender"]);
//   if (numbers.has(k)) {
//     return Number(v);
//   }
//   if (uppercase.has(k)) {
//     v = v.toUpperCase();
//   }
//   return v === "" ? undefined : v.trim();
// };

// const createFill =
//   (keymap: Map<string, string>) =>
//   (athlete: Map<string, A>, _k: string, _v: string) => {
//     if (keymap.has(_k)) {
//       const k = keymap.get(_k)!;
//       const v = value(k, _v);
//       athlete.set(k, v);
//     }
//     return athlete;
//   };

// const mapper = (eq: Record<string, string>) => {
//   const athlete = new Map();
//   const fill = createFill(eqkeymap);
//   Object.entries(eq).map(([_k, _v]) => fill(athlete, _k, _v));
//   return athlete;
// };

// export const AthleteMapFromEqStartlistCsv = (text: string, race: Race) => {
//   const parsed = parse(text, { skipFirstRow: true, separator: ";" });
//   return parsed.map(mapper);
// };

// const importStartlist = async (text: string, race: Race) => {
//   const countries = new Map();
//   const cats = new Map();
//   const groups = new Map();
//   const parsed = AthleteMapFromEqStartlistCsv(text, race);

//   const bibs = new Set();
//   const tags = new Set();
//   for await (const athlete of parsed) {
//     const bib = athlete.get("bib");

//     if (bibs.has(bib)) {
//       throw `Bib is not unique: ${JSON.stringify([...athlete])}`;
//     }
//     bibs.add(bib);

//     const tag1 = athlete.get("tag1");
//     const tag2 = athlete.get("tag2");
//     if (tags.has(tag1) || tags.has(tag2)) {
//       throw `Tag# is not unique: ${JSON.stringify([...athlete])}`;
//     }
//     tag1 && tags.add(tag1);
//     tag2 && tags.add(tag2);

//     plus1(athlete.get("cat"), cats);
//     plus1(athlete.get("group"), groups);

//     athlete.set("competition", athlete.get("group"));
//     const ioc = athlete.get("country") ?? "";
//     if (!ioc) {
//       console.warn(athlete);
//     }
//     const iso = isoCode(ioc);
//     athlete.set("country", iso);
//     athlete.set("ioc", ioc);
//     console.warn(iso, ioc);
//     plus1(athlete.get("country"), countries);

//     await deprecatedSaveRaceAthlete(race, athlete);
//   }
//   race.stats = {
//     athletes: parsed.length,
//     tags: tags.size,
//     categories: [...cats],
//     groups: [...groups],
//     countries: [...countries],
//   };
//   await saveRace(race);
// };

// if (import.meta.main && Deno.args.length > 1) {
//   const [action, id, file] = Deno.args;
//   const race = await getRace(id);
//   if (race) {
//     switch (action) {
//       // $ deno run -A ingest/eq/startlist.ts import-csv 01kf32s1hybv9xmj8w15gyy599 _data/2025/sonerenn_2025-02.csv
//       case "import-csv":
//         importStartlist(await Deno.readTextFile(file), race);
//         break;
//     }
//   }
// }
