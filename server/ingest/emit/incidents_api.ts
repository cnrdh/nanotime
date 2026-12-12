import type { EmitIncident, EmitIncidentApiV1 } from "./types.ts";

export const base = "https://api.emit.se";

export const emitBaseV1 = new URL("/v1", base).href;

export const incidentsUrl = (
  serial: number,
  params = new URLSearchParams(),
) => {
  const url = new URL(`/v1/incidents/${serial}`, base);
  for (const [k, v] of params) {
    url.searchParams.set(k, v);
  }
  return url;
};

export const fetchIncidents = async (
  serial: number,
  params = new URLSearchParams(),
) => await fetch(incidentsUrl(serial, params));

// recursive incidents generator
export async function* incidents(
  url: string | URL,
  prev?: URL,
  recursion = 0,
): AsyncGenerator<EmitIncident> {
  const current = new URL(url);
  const res = await fetch(current);
  if (!res.ok) {
    throw res.statusText;
  } else {
    const data = await res.json() as EmitIncidentApiV1;
    if (data) {
      const { Incidents, NextRequest } = data;
      const next = new URL(NextRequest);
      if (Incidents.length > 0) {
        yield* Incidents;
      } else if (
        Incidents.length === 0 &&
        (next.href === current.href || next.href === prev?.href)
      ) {
        return;
      }
      yield* incidents(next, current, ++recursion);
    }
  }
}

// Incident examples
const startM = {
  "MessageType": "PortMessage",
  "OriginalMessage":
    "!6372528\tY876200564\tBP\tF0-1 12:00:45.735\tC248\tM15\tW12:00:45.747\tz2026-02-08 12:00:45\t",
  "Id": 6372528,
  "UnitId": 876200564,
  "Port": "start",
  "PortStatus": 1,
  "IncidentTimeStamp": "12:00:45.735",
  "PostCode": 248,
  "IncidentNumber": 15,
  "ServerTimeStamp": "2026-02-08T12:00:45",
};

const finishM = {
  "MessageType": "PortMessage",
  "OriginalMessage":
    "!6372614\tY876200564\tBP\tF1-1 12:05:20.120\tC248\tM40\tW12:05:20.132\tz2026-02-08 12:05:19\t",
  "Id": 6372614,
  "UnitId": 876200564,
  "Port": "finish",
  "PortStatus": 1,
  "IncidentTimeStamp": "12:05:20.120",
  "PostCode": 248,
  "IncidentNumber": 40,
  "ServerTimeStamp": "2026-02-08T12:05:19",
};

const tagPassM = {
  "MessageType": "TagPassMessage",
  "OriginalMessage":
    "!27651811\tY876200564\tBM\tE12:05:19.751\tT01:55:48.373\tD 02-14\tN2\tC248\tO0\tM39\tz2026-02-08 12:05:19\t",
  "Id": 27651811,
  "UnitId": 876200564,
  "IncidentTimeStamp": "12:05:19.751",
  "TransponderNumber": 2,
  "PostCode": 248,
  "IncidentNumber": 39,
  "ServerTimeStamp": "2026-02-08T12:05:19",
};

const finishMCorrupt = {
  "MessageType": "PortMessage",
  "OriginalMessage":
    "!6372647\tY876200564\tBP\tF1-0 ��:07:00.515\tC248\tM61\tW12:07:00.586\tz2026-02-08 12:06:59\t",
  "Id": 6372647,
  "UnitId": 876200564,
  "Port": "finish",
  "PortStatus": 0,
  "IncidentTimeStamp": "��:07:00.515",
  "PostCode": 248,
  "IncidentNumber": 61,
  "ServerTimeStamp": "2026-02-08T12:06:59",
};

const finishWeirdW = {
  "MessageType": "PortMessage",
  "OriginalMessage":
    "!6374215\tY876200564\tBP\tF1-0 13:03:45.364\tC248\tM458\tW13:0\tz2026-02-08 13:03:45\t",
  "Id": 6374215,
  "UnitId": 876200564,
  "Port": "finish",
  "PortStatus": 0,
  "IncidentTimeStamp": "13:03:45.364",
  "PostCode": 248,
  "IncidentNumber": 458,
  "ServerTimeStamp": "2026-02-08T13:03:45",
};
