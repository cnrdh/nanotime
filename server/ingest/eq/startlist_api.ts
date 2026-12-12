import { Starter } from "../../types.ts";
import type { Contestant, EtappeDeltakerRecord } from "./types.ts";

export const contestantsUrl = (eventId: string | number) =>
  `https://live.eqtiming.com/api/Contestants/${eventId}`;

export async function* contestants(id: number | string) {
  const url = contestantsUrl(id);
  const r = await fetch(url);
  if (r.ok) {
    const uids = await r.json();
    for (const node of Object.values(uids)) {
      yield node as Contestant;
    }
  }
}

export async function* startersFromEqEvent(eventId: number) {
  for await (const contestant of contestants(eventId)) {
    const {
      Utover,
      KlubbTeamFormatert,
      Pulje,
      Chips,
      Klasse,
      Startnummer,
      Region,
      EtappeDeltaker,
      Status,
      ...X
    } = contestant;

    if (Status.Visible === true) {
      const id = String(Utover.UID);

      const et: EtappeDeltakerRecord | undefined = Object.values(
        EtappeDeltaker ?? {},
      ).at(0);
      const tags = Chips?.trim().split(";").filter((s: string) =>
        s?.length > 0
      ) ?? [];

      const startplanned = et?.Starttid &&
          !et.Starttid.startsWith("0001-01-01")
        ? Temporal.PlainTime.from(et.Starttid).round({
          smallestUnit: "second",
          roundingMode: "trunc",
        }).toString()
        : "";

      const starter: Starter = {
        id,
        bib: Startnummer,
        gn: Utover.Fornavn,
        fn: Utover.Etternavn,
        country: Utover.Land.ISO2,
        club: KlubbTeamFormatert,
        region: Region.Navn,
        gender: Klasse.Kjonn,
        group: Pulje.Navn,
        cat: Klasse.Navn,
        startplanned,
        type: "athlete",
        tags,
      };
      //console.warn(Startnummer, startplanned, et.Starttid);

      yield starter satisfies Starter;
    }
  }
}

if (import.meta.main) {
  // deno run -N ingest/eq/startlist_api.ts 80861 01kg7sce6qby6ea1ef8epm7bjv # Sonerenn

  const [_eq, _race] = Deno.args;
  const eventid = _eq ? Number(_eq) : null;
  if (eventid) {
    let c = 0;
    for await (const s of startersFromEqEvent(eventid)) {
      if (c++ === 0) {
        console.warn(s);
      }
    }
  }
}
