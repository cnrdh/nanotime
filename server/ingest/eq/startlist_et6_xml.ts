// Working, but abandonen since data lacks group
// import { parse } from "@dbushell/xml-streamify";
// import type { Starter } from "../../types.ts";
// import { countryFromIoc } from "../../helpers/country.ts";
// import { genId } from "../../helpers/id.ts";

// export const et6Url = (eventId: string | number) =>
//   new URL(`https://live.eqtiming.com/api/Report/221?eventId=${eventId}`);

// interface Et6Start {
//   fornavn: string;
//   etternavn: string;
//   team: string;
//   startno: string | number;
//   klasse: string;
//   nasjon: string;
//   starttid: string; // "HH:mm:ss"
//   ecard: string;
//   ecard2: string;
// }
// export async function* et6Start(id: number | string) {
//   const url = et6Url(id); // const url = new URL("./startlist.xml", import.meta.url);
//   for await (const node of parse(url)) {
//     if (node.is("start")) {
//       yield node.attributes as unknown as Et6Start;
//     }
//   }
// }
// export async function* startersFromEqEvent(eventId: number | string) {
//   for await (const start of et6Start(eventId)) {
//     const {
//       fornavn,
//       etternavn,
//       team,
//       startno,
//       klasse,
//       nasjon,
//       starttid,
//       ecard,
//       ecard2,
//     } = start;
//     const tags = [ecard, ecard2].filter((t) => t !== "");
//     const bib = startno && startno !== "" ? Number(startno) : undefined;
//     const id = genId();
//     const gender = /^[FKJ]/ui.test(klasse) ? "f" : "m";
//     const starter: Starter = {
//       id,
//       type: "athlete",
//       bib,
//       gn: fornavn,
//       fn: etternavn,
//       team,
//       cat: klasse,
//       country: countryFromIoc(nasjon),
//       startplanned: starttid ?? undefined,
//       tags,
//       gender,
//     };
//     yield starter;
//   }
// }
