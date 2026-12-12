import { incidents, incidentsUrl } from "./incidents_api.ts";
import { k0_emit, saveIncident } from "nanotime/kv/emit.ts";
import { kv } from "nanotime/kv/kv.ts";

interface IngestEmitStationParams {
  serial: number;
  from?: string | Temporal.PlainDateTimeLike;
  until?: string | Temporal.PlainDateTimeLike;
}

export async function ingestEmitTimerIncidents(
  params: IngestEmitStationParams,
) {
  const { serial, from, until } = params;
  const MinDate = from ? String(from).substring(0, 19) : "";
  const urlParams = new URLSearchParams({ MinDate });
  const url = incidentsUrl(serial, urlParams);
  let c = 0;

  // Avoid unnecessary KV writes by checking against set of known values
  // FIXME Oops reads all timer station emit texts into memory, not "just" during the race…
  const known = new Set<string>();
  for await (
    const { value } of kv.list<string>({ prefix: [k0_emit, serial] })
  ) {
    known.add(value);
  }

  const untilPdt = until ? Temporal.PlainDateTime.from(until) : null;

  for await (const incident of incidents(url)) {
    const { OriginalMessage, ServerTimeStamp } = incident;
    const when = Temporal.PlainDateTime.from(ServerTimeStamp);

    if (untilPdt && Temporal.PlainDateTime.compare(when, untilPdt) > 0) {
      break;
    }

    if (false === known.has(OriginalMessage)) {
      await saveIncident(incident);
      ++c;
    }
  }
  //FIXME @todo After emit ingest, store "UnitStatus", NextRequest", "NextSet"?, LastSeq? LastId?
  console.warn(
    `Ingest Emit API incidents (count: ${c}, known: ${known.size})`,
    params,
  );
}
