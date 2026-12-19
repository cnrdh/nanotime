import { durationToNs, raceResolution } from "../../app/helpers/duration.ts";
import type { RaceResultRecord } from "../storage/types.ts";
import type { Race, Starter } from "../types.ts";

export type EqStatus =
  | "FIN"
  | "STARTED"
  | "DNS"
  | "DNF"
  | "DSQ"
  | "UNKNOWN";

export interface EqResultRow {
  bib?: number;
  athleteId?: string;
  name?: string;
  status: EqStatus;
  elapsedMs: number | null;
  elapsedFormatted?: string | null;
}

export interface EqResultsSource {
  fetchEqResults(eventId: string | number): Promise<EqResultRow[]>;
}

export class FetchEqResultsSource implements EqResultsSource {
  #fetchFn: typeof fetch;
  #baseUrl: string;

  constructor(
    fetchFn: typeof fetch = fetch,
    baseUrl = "https://live.eqtiming.com",
  ) {
    this.#fetchFn = fetchFn;
    this.#baseUrl = baseUrl.replace(/\/+$/, "");
  }

  async fetchEqResults(eventId: string | number): Promise<EqResultRow[]> {
    // 1. Fetch Event metadata to discover all EtappeUIDs for /api/Result/Total
    const eventUrl = `${this.#baseUrl}/api/Event/${eventId}`;
    const eventRes = await this.#fetchFn(eventUrl);
    if (eventRes.ok) {
      const eventData = asRecord(await eventRes.json());
      const etappeIds = new Set<number>();
      const puljer = asRecord(eventData?.Puljer);
      if (puljer) {
        for (const pulje of Object.values(puljer)) {
          const p = asRecord(pulje);
          if (typeof p?.EtappeUID === "number" && p.EtappeUID > 0) {
            etappeIds.add(p.EtappeUID);
          }
        }
      }
      const etapper = asRecord(eventData?.Etapper);
      if (etapper) {
        for (const etappe of Object.values(etapper)) {
          const e = asRecord(etappe);
          if (typeof e?.UID === "number" && e.UID > 0) {
            etappeIds.add(e.UID);
          }
        }
      }

      if (etappeIds.size > 0) {
        const byKey = new Map<string, EqResultRow>();
        for (const etappeId of etappeIds) {
          let page = 1;
          let totalPages = 1;
          do {
            const totalUrl =
              `${this.#baseUrl}/api/Result/Total/${eventId}/${etappeId}?count=1000&page=${page}`;
            const res = await this.#fetchFn(totalUrl);
            if (!res.ok) {
              throw new Error(
                `EQ Result/Total HTTP ${res.status} ${res.statusText} for ${totalUrl}`,
              );
            }
            const payload = await res.json();
            const obj = asRecord(payload);
            if (typeof obj?.TotalPages === "number" && obj.TotalPages > 1) {
              totalPages = obj.TotalPages;
            }
            for (const row of parseEqResultsPayload(payload)) {
              const key = row.athleteId ??
                (row.bib !== undefined ? `bib:${row.bib}` : "");
              if (key && !byKey.has(key)) {
                byKey.set(key, row);
              }
            }
            page++;
          } while (page <= totalPages);
        }

        // Merge any Contestants not present in Result/Total (e.g. DNS/unstarted)
        const contestantsUrl = `${this.#baseUrl}/api/Contestants/${eventId}`;
        const contestantsRes = await this.#fetchFn(contestantsUrl);
        if (contestantsRes.ok) {
          const contestantRows = parseEqResultsPayload(
            await contestantsRes.json(),
          );
          for (const row of contestantRows) {
            const key = row.athleteId ??
              (row.bib !== undefined ? `bib:${row.bib}` : "");
            if (key && !byKey.has(key)) {
              byKey.set(key, row);
            }
          }
        }

        return [...byKey.values()];
      }
    }

    // Fallback: /api/Contestants/{eventId}
    const url = `${this.#baseUrl}/api/Contestants/${eventId}`;
    const res = await this.#fetchFn(url);
    if (!res.ok) {
      throw new Error(
        `EQ Contestants HTTP ${res.status} ${res.statusText} for ${url}`,
      );
    }
    const raw = await res.json();
    return parseEqResultsPayload(raw);
  }
}

const parseFractionalMs = (rawFrac: string | undefined): number => {
  if (!rawFrac) return 0;
  const digits = rawFrac.replace(/\D/g, "");
  if (!digits) return 0;
  const padded = digits.padEnd(3, "0").slice(0, 3);
  return Number(padded);
};

export const parseEqElapsedMs = (raw: unknown): number | null => {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw >= 0 ? raw : null;
  }
  if (typeof raw !== "string") return null;

  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (/^-?P/i.test(trimmed)) {
    try {
      const ms = Temporal.Duration.from(trimmed).total({
        unit: "milliseconds",
      });
      return Number.isFinite(ms) && ms >= 0 ? ms : null;
    } catch {
      return null;
    }
  }

  // Matches HH:MM:SS(.sss|,sss), MM:SS(.sss|,sss), or SS(.sss|,sss)
  const hmsMatch = trimmed.match(
    /^(\d+):(\d{1,2}):(\d{1,2})(?:[.,](\d+))?$/,
  );
  if (hmsMatch) {
    const hours = Number(hmsMatch[1]);
    const minutes = Number(hmsMatch[2]);
    const seconds = Number(hmsMatch[3]);
    const ms = parseFractionalMs(hmsMatch[4]);
    return ((hours * 3600 + minutes * 60 + seconds) * 1000) + ms;
  }

  const msMatch = trimmed.match(/^(\d+):(\d{1,2})(?:[.,](\d+))?$/);
  if (msMatch) {
    const minutes = Number(msMatch[1]);
    const seconds = Number(msMatch[2]);
    const ms = parseFractionalMs(msMatch[3]);
    return ((minutes * 60 + seconds) * 1000) + ms;
  }

  const secMatch = trimmed.match(/^(\d+)(?:[.,](\d+))?$/);
  if (secMatch) {
    const seconds = Number(secMatch[1]);
    const ms = parseFractionalMs(secMatch[2]);
    return (seconds * 1000) + ms;
  }

  return null;
};

const parseTemporalPoint = (raw: unknown): Temporal.Instant | null => {
  if (raw instanceof Date) {
    if (Number.isNaN(raw.getTime())) return null;
    return Temporal.Instant.fromEpochMilliseconds(raw.getTime());
  }
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("0001-01-01")) return null;
  const normalized = trimmed.replace(" ", "T");
  try {
    if (normalized.includes("[")) {
      return Temporal.ZonedDateTime.from(normalized).toInstant();
    }
    if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(normalized)) {
      return Temporal.Instant.from(normalized);
    }
    // Plain date-time or time-only: treat as UTC instant on dummy/parsed date for diffing
    if (/^\d{4}-\d{2}-\d{2}T/.test(normalized)) {
      return Temporal.PlainDateTime.from(normalized)
        .toZonedDateTime("UTC")
        .toInstant();
    }
    const plainTime = Temporal.PlainTime.from(normalized);
    return Temporal.PlainDate.from("1970-01-01")
      .toPlainDateTime(plainTime)
      .toZonedDateTime("UTC")
      .toInstant();
  } catch {
    return null;
  }
};

const normalizeStatus = (raw: unknown): EqStatus => {
  if (typeof raw !== "string") return "UNKNOWN";
  const upper = raw.trim().toUpperCase();
  if (upper === "FIN" || upper === "FINISHED" || upper === "FULLFORT") {
    return "FIN";
  }
  if (upper === "STARTED" || upper === "RUNNING") return "STARTED";
  if (upper === "DNS" || upper === "IKKE STARTET") return "DNS";
  if (upper === "DNF" || upper === "BRUTT") return "DNF";
  if (upper === "DSQ" || upper === "DISKVALIFISERT") return "DSQ";
  return "UNKNOWN";
};

const parseBib = (raw: unknown): number | undefined => {
  if (typeof raw === "number") {
    return Number.isInteger(raw) && raw >= 0 ? raw : undefined;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
    }
  }
  return undefined;
};

const normalizeArrayRow = (item: unknown): EqResultRow | null => {
  if (!item || typeof item !== "object" || Array.isArray(item)) return null;
  const obj = item as Record<string, unknown>;

  const bib = parseBib(obj.bib ?? obj.Bib ?? obj.Startnummer);

  const athleteIdRaw = obj.athleteId ?? obj.id ?? obj.Id;
  const athleteId =
    typeof athleteIdRaw === "string" || typeof athleteIdRaw === "number"
      ? String(athleteIdRaw)
      : undefined;

  const nameRaw = obj.name ?? obj.Name;
  const name = typeof nameRaw === "string" && nameRaw.trim()
    ? nameRaw.trim()
    : undefined;

  const elapsedFormatted = typeof obj.elapsedFormatted === "string"
    ? obj.elapsedFormatted
    : typeof obj.TidFormatert === "string"
    ? obj.TidFormatert
    : null;

  let elapsedMs: number | null = null;
  if (typeof obj.elapsedMs === "number" && Number.isFinite(obj.elapsedMs)) {
    elapsedMs = obj.elapsedMs;
  } else if (obj.elapsedMs === null) {
    elapsedMs = null;
  } else if (typeof obj.elapsedMs === "string") {
    elapsedMs = parseEqElapsedMs(obj.elapsedMs);
  } else if (typeof obj.elapsedIso === "string") {
    elapsedMs = parseEqElapsedMs(obj.elapsedIso);
  } else if (elapsedFormatted) {
    elapsedMs = parseEqElapsedMs(elapsedFormatted);
  }

  let status = normalizeStatus(obj.status ?? obj.Status);
  if (status === "UNKNOWN" && elapsedMs !== null) {
    status = "FIN";
  }

  return {
    ...(bib !== undefined ? { bib } : {}),
    ...(athleteId !== undefined ? { athleteId } : {}),
    ...(name !== undefined ? { name } : {}),
    status,
    elapsedMs,
    elapsedFormatted,
  };
};

const asRecord = (val: unknown): Record<string, unknown> | null =>
  val !== null && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;

const parseContestantEntry = (
  fallbackKey: string,
  rawEntry: unknown,
): EqResultRow | null => {
  const entry = asRecord(rawEntry);
  if (!entry) return null;

  const statusObj = asRecord(entry.Status);
  if (statusObj && statusObj.Visible === false) {
    return null;
  }

  const utover = asRecord(entry.Utover);
  const athleteId =
    utover && utover.UID !== undefined && utover.UID !== null
      ? String(utover.UID)
      : fallbackKey;

  const bib = parseBib(entry.Startnummer);

  const fullName = utover
    ? (typeof utover.NavnFormatert === "string" && utover.NavnFormatert.trim()
      ? utover.NavnFormatert.trim()
      : [utover.Fornavn, utover.Etternavn]
        .filter((part): part is string =>
          typeof part === "string" && part.trim().length > 0
        )
        .map((part) => part.trim())
        .join(" ") || undefined)
    : undefined;

  const etappeMap = asRecord(entry.EtappeDeltaker);
  const etappeEntries = etappeMap
    ? Object.values(etappeMap).map(asRecord).filter((e): e is Record<string, unknown> => e !== null)
    : [];

  // Prefer non-empty fields from EtappeDeltaker entries, then top-level contestant
  const sources = [...etappeEntries, entry];

  let elapsedMs: number | null = null;
  let elapsedFormatted: string | null = null;

  for (const src of sources) {
    if (typeof src.TidFormatert === "string" && src.TidFormatert.trim()) {
      elapsedFormatted = src.TidFormatert.trim();
      break;
    }
    if (typeof src.BekreftetTid === "string" && src.BekreftetTid.trim()) {
      elapsedFormatted = src.BekreftetTid.trim();
      break;
    }
  }

  for (const src of sources) {
    const candidates = [src.BekreftetTid, src.Tid, src.TidFormatert];
    for (const candidate of candidates) {
      if (typeof candidate === "boolean") continue;
      const parsed = parseEqElapsedMs(candidate);
      if (parsed !== null) {
        elapsedMs = parsed;
        break;
      }
    }
    if (elapsedMs !== null) break;
  }

  // Fallback: compute MalTid - Starttid if both timestamps exist
  if (elapsedMs === null) {
    for (const src of sources) {
      const startInstant = parseTemporalPoint(src.Starttid);
      const finishInstant = parseTemporalPoint(src.MalTid);
      if (startInstant && finishInstant) {
        const diffMs = finishInstant.epochMilliseconds -
          startInstant.epochMilliseconds;
        if (diffMs >= 0) {
          elapsedMs = diffMs;
          break;
        }
      }
    }
  }

  const hasFlag = (key: string): boolean =>
    sources.some((src) => src[key] === true);

  const statusText = typeof statusObj?.Navn === "string"
    ? statusObj.Navn.trim()
    : "";

  let status: EqStatus = "UNKNOWN";
  if (hasFlag("DSQ") || /dsq|disk/i.test(statusText)) {
    status = "DSQ";
  } else if (hasFlag("DNS") || /dns|ikke\s*startet/i.test(statusText)) {
    status = "DNS";
  } else if (hasFlag("DNF") || /dnf|brutt/i.test(statusText)) {
    status = "DNF";
  } else if (hasFlag("Fullfort") || elapsedMs !== null) {
    status = "FIN";
  } else if (sources.some((src) => parseTemporalPoint(src.Starttid) !== null)) {
    status = "STARTED";
  }

  return {
    ...(bib !== undefined ? { bib } : {}),
    athleteId,
    ...(fullName !== undefined ? { name: fullName } : {}),
    status,
    elapsedMs,
    elapsedFormatted,
  };
};

const parseResultTotalItem = (rawItem: unknown): EqResultRow | null => {
  const item = asRecord(rawItem);
  if (!item) return null;
  const deltaker = asRecord(item.Deltaker);
  if (!deltaker) return null;

  const utover = asRecord(deltaker.Utover);
  const athleteId =
    utover && utover.UID !== undefined && utover.UID !== null
      ? String(utover.UID)
      : deltaker.UID !== undefined && deltaker.UID !== null
      ? String(deltaker.UID)
      : undefined;

  const bib = parseBib(deltaker.Startnummer);
  const name = utover
    ? (typeof utover.NavnFormatert === "string" && utover.NavnFormatert.trim()
      ? utover.NavnFormatert.trim()
      : [utover.Fornavn, utover.Etternavn]
        .filter((p): p is string => typeof p === "string" && p.trim().length > 0)
        .map((p) => p.trim())
        .join(" ") || undefined)
    : undefined;

  const statusText = typeof item.StatusTekst === "string"
    ? item.StatusTekst.trim().toUpperCase()
    : "";
  const formatted = typeof item.Formatert === "string" && item.Formatert.trim()
    ? item.Formatert.trim()
    : null;

  const stasjonsOppsett = asRecord(item.StasjonsOppsett);
  const isFinishStation = stasjonsOppsett?.Er_stopp === true;

  let elapsedMs: number | null = null;
  if (
    typeof item.AkkumulertTid === "number" &&
    Number.isFinite(item.AkkumulertTid) &&
    item.AkkumulertTid > 0
  ) {
    elapsedMs = item.AkkumulertTid;
  } else if (
    typeof item.DisplayTid === "number" &&
    Number.isFinite(item.DisplayTid) &&
    item.DisplayTid > 0
  ) {
    elapsedMs = item.DisplayTid;
  } else if (formatted) {
    elapsedMs = parseEqElapsedMs(formatted);
  }

  let status: EqStatus = "UNKNOWN";
  if (statusText === "DSQ" || statusText === "DISKVALIFISERT") {
    status = "DSQ";
  } else if (statusText === "DNS" || statusText === "IKKE STARTET") {
    status = "DNS";
  } else if (statusText === "DNF" || statusText === "BRUTT") {
    status = "DNF";
  } else if (
    (statusText === "TIME" || isFinishStation) && elapsedMs !== null
  ) {
    status = "FIN";
  } else if (elapsedMs !== null) {
    status = "FIN";
  } else if (statusText === "STARTET" || statusText === "STARTED") {
    status = "STARTED";
  }

  return {
    ...(bib !== undefined ? { bib } : {}),
    ...(athleteId !== undefined ? { athleteId } : {}),
    ...(name !== undefined ? { name } : {}),
    status,
    elapsedMs: status === "FIN" ? elapsedMs : null,
    elapsedFormatted: status === "FIN" ? formatted : null,
  };
};

export const parseEqResultsPayload = (raw: unknown): EqResultRow[] => {
  if (Array.isArray(raw)) {
    return raw
      .map(normalizeArrayRow)
      .filter((r): r is EqResultRow => r !== null);
  }

  const obj = asRecord(raw);
  if (!obj) {
    throw new Error("EQ results payload must be an array or object map");
  }

  if (Array.isArray(obj.Items)) {
    return obj.Items
      .map(parseResultTotalItem)
      .filter((r): r is EqResultRow => r !== null);
  }
  if (Array.isArray(obj.rows)) {
    return obj.rows
      .map(normalizeArrayRow)
      .filter((r): r is EqResultRow => r !== null);
  }
  if (Array.isArray(obj.results)) {
    return obj.results
      .map(normalizeArrayRow)
      .filter((r): r is EqResultRow => r !== null);
  }

  const mapSource = asRecord(obj.Contestants) ?? obj;
  const rows: EqResultRow[] = [];
  for (const [key, val] of Object.entries(mapSource)) {
    const parsed = parseContestantEntry(key, val);
    if (parsed) {
      rows.push(parsed);
    }
  }
  return rows;
};

export type VerifyRowOutcome =
  | "within_tolerance"
  | "mismatched"
  | "missing_in_eq"
  | "missing_in_nanotime";

export interface EqVerifyComparisonRow {
  bib?: number;
  athleteId?: string;
  name?: string;
  nanotimeStatus: RaceResultRecord["status"] | null;
  eqStatus: EqStatus | null;
  nanotimeElapsedMs: number | null;
  eqElapsedMs: number | null;
  diffMs: number | null;
  absDiffMs: number | null;
  statusMatch: boolean;
  withinTolerance: boolean;
  outcome: VerifyRowOutcome;
}

export interface EqVerifySummary {
  total: number;
  matched: number;
  withinTolerance: number;
  mismatched: number;
  missingInNanotime: number;
  missingInEq: number;
  maxAbsDiffMs: number | null;
  meanAbsDiffMs: number | null;
}

export interface EqVerifyReport {
  raceId: string;
  raceName: string;
  toleranceMs: number;
  resolutionMs: number;
  summary: EqVerifySummary;
  rows: EqVerifyComparisonRow[];
}

const resolutionStepNs = (resolutionMs: number): bigint => {
  if (!Number.isFinite(resolutionMs) || resolutionMs < 0.000001) {
    throw new RangeError("resolutionMs must be finite and at least one nanosecond (0.000001 ms)");
  }
  return BigInt(Math.round(resolutionMs * 1_000_000));
};

const millisecondsToNs = (ms: number | null): bigint | null =>
  ms === null || !Number.isFinite(ms) ? null : BigInt(Math.round(ms * 1_000_000));

const truncateElapsedNs = (ns: bigint | null, stepNs: bigint): bigint | null =>
  ns === null ? null : (ns / stepNs) * stepNs;

const millisecondsFromNs = (ns: bigint | null): number | null =>
  ns === null ? null : Number(ns) / 1_000_000;

export const applyTimeResolutionMs = (
  ms: number | null,
  resolutionMs: number,
): number | null => millisecondsFromNs(
  truncateElapsedNs(millisecondsToNs(ms), resolutionStepNs(resolutionMs)),
);

const getNanotimeElapsedNs = (result: RaceResultRecord): bigint | null => {
  if (result.usedNs !== null && result.usedNs !== undefined) {
    return result.usedNs;
  }
  if (result.usedDurationIso) {
    try {
      return durationToNs(result.usedDurationIso);
    } catch {
      return null;
    }
  }
  return null;
};

export const formatDurationMs = (ms: number | null): string => {
  if (ms === null || !Number.isFinite(ms)) return "-";
  const sign = ms < 0 ? "-" : "";
  const totalMs = Math.round(Math.abs(ms));
  const remMs = totalMs % 1000;
  const totalSeconds = Math.floor(totalMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const hh = String(hours).padStart(2, "0");
  const mm = String(minutes).padStart(2, "0");
  const ss = String(seconds).padStart(2, "0");
  const mmm = String(remMs).padStart(3, "0");
  return `${sign}${hh}:${mm}:${ss}.${mmm}`;
};

/**
 * Compare Nanotime results against EQ Timing.
 *
 * NOTE: EQ Timing may be configured to round UP (`Math.ceil`) to 1/10th of a
 * second on ranked classes while truncating (`Math.floor`) on unranked youth
 * classes, whereas Nanotime always truncates (`Math.floor`) per FIS ICR 317.1.
 * When comparing at `--resolution-ms 100` (or `1000` for `.901-.999` finishes),
 * this produces systematic `-100 ms` (or `-1000 ms`) diffs even when the
 * underlying millisecond elapsed times are identical.
 */
export const compareNanotimeVsEq = ({
  race,
  athletes,
  nanotimeResults,
  eqResults,
  toleranceMs = 0,
  resolutionMs,
}: {
  race: Pick<Race, "id" | "name" | "timing">;
  athletes?: Starter[];
  nanotimeResults: RaceResultRecord[];
  eqResults: EqResultRow[];
  toleranceMs?: number;
  resolutionMs?: number;
}): EqVerifyReport => {
  if (!Number.isFinite(toleranceMs) || toleranceMs < 0) {
    throw new RangeError("toleranceMs must be a non-negative finite number");
  }
  const effectiveResolutionMs = resolutionMs ?? 1000 / raceResolution(race);
  const stepNs = resolutionStepNs(effectiveResolutionMs);

  const athleteById = new Map<string, Starter>();
  for (const a of athletes ?? []) {
    athleteById.set(a.id, a);
  }

  const eqByBib = new Map<number, number[]>();
  const eqByAthleteId = new Map<string, number[]>();
  const consumedEqIndices = new Set<number>();

  eqResults.forEach((row, idx) => {
    if (row.bib !== undefined) {
      const list = eqByBib.get(row.bib) ?? [];
      list.push(idx);
      eqByBib.set(row.bib, list);
    }
    if (row.athleteId !== undefined) {
      const list = eqByAthleteId.get(row.athleteId) ?? [];
      list.push(idx);
      eqByAthleteId.set(row.athleteId, list);
    }
  });

  const claimEqRow = (
    bib: number | undefined,
    athleteId: string,
  ): EqResultRow | null => {
    if (bib !== undefined) {
      for (const idx of eqByBib.get(bib) ?? []) {
        if (!consumedEqIndices.has(idx)) {
          consumedEqIndices.add(idx);
          return eqResults[idx];
        }
      }
    }
    for (const idx of eqByAthleteId.get(athleteId) ?? []) {
      if (!consumedEqIndices.has(idx)) {
        consumedEqIndices.add(idx);
        return eqResults[idx];
      }
    }
    return null;
  };

  const rows: EqVerifyComparisonRow[] = [];

  for (const nt of nanotimeResults) {
    const starter = athleteById.get(nt.athleteId);
    const bib = nt.bib ?? starter?.bib;
    const starterName = starter
      ? [starter.gn, starter.fn].filter(Boolean).join(" ").trim() || undefined
      : undefined;
    const eq = claimEqRow(bib, nt.athleteId);
    const nanotimeElapsedNs = truncateElapsedNs(getNanotimeElapsedNs(nt), stepNs);
    const nanotimeElapsedMs = millisecondsFromNs(nanotimeElapsedNs);

    if (!eq) {
      rows.push({
        ...(bib !== undefined ? { bib } : {}),
        athleteId: nt.athleteId,
        ...(starterName !== undefined ? { name: starterName } : {}),
        nanotimeStatus: nt.status,
        eqStatus: null,
        nanotimeElapsedMs,
        eqElapsedMs: null,
        diffMs: null,
        absDiffMs: null,
        statusMatch: false,
        withinTolerance: false,
        outcome: "missing_in_eq",
      });
      continue;
    }

    const eqElapsedNs = truncateElapsedNs(millisecondsToNs(eq.elapsedMs), stepNs);
    const eqElapsedMs = millisecondsFromNs(eqElapsedNs);
    const diffMs = nanotimeElapsedNs !== null && eqElapsedNs !== null
      ? millisecondsFromNs(nanotimeElapsedNs - eqElapsedNs)
      : null;
    const absDiffMs = diffMs !== null ? Math.abs(diffMs) : null;
    const statusMatch = nt.status === eq.status;

    let withinTolerance = false;
    if (nt.status === "FIN" && eq.status === "FIN") {
      withinTolerance = absDiffMs !== null && absDiffMs <= toleranceMs;
    } else if (nt.status !== "FIN" && eq.status !== "FIN") {
      withinTolerance = statusMatch;
    }

    const name = starterName ?? eq.name;
    const resolvedBib = bib ?? eq.bib;

    rows.push({
      ...(resolvedBib !== undefined ? { bib: resolvedBib } : {}),
      athleteId: nt.athleteId,
      ...(name !== undefined ? { name } : {}),
      nanotimeStatus: nt.status,
      eqStatus: eq.status,
      nanotimeElapsedMs,
      eqElapsedMs,
      diffMs,
      absDiffMs,
      statusMatch,
      withinTolerance,
      outcome: withinTolerance ? "within_tolerance" : "mismatched",
    });
  }

  eqResults.forEach((eq, idx) => {
    if (consumedEqIndices.has(idx)) return;
    rows.push({
      ...(eq.bib !== undefined ? { bib: eq.bib } : {}),
      ...(eq.athleteId !== undefined ? { athleteId: eq.athleteId } : {}),
      ...(eq.name !== undefined ? { name: eq.name } : {}),
      nanotimeStatus: null,
      eqStatus: eq.status,
      nanotimeElapsedMs: null,
      eqElapsedMs: applyTimeResolutionMs(eq.elapsedMs, effectiveResolutionMs),
      diffMs: null,
      absDiffMs: null,
      statusMatch: false,
      withinTolerance: false,
      outcome: "missing_in_nanotime",
    });
  });

  rows.sort((a, b) =>
    (a.bib ?? Number.MAX_SAFE_INTEGER) - (b.bib ?? Number.MAX_SAFE_INTEGER) ||
    (a.athleteId ?? "").localeCompare(b.athleteId ?? "") ||
    (a.name ?? "").localeCompare(b.name ?? "")
  );

  let matched = 0;
  let withinTolerance = 0;
  let mismatched = 0;
  let missingInNanotime = 0;
  let missingInEq = 0;
  let absDiffCount = 0;
  let absDiffSum = 0;
  let maxAbsDiffMs: number | null = null;

  for (const row of rows) {
    switch (row.outcome) {
      case "within_tolerance":
        matched += 1;
        withinTolerance += 1;
        break;
      case "mismatched":
        matched += 1;
        mismatched += 1;
        break;
      case "missing_in_nanotime":
        missingInNanotime += 1;
        break;
      case "missing_in_eq":
        missingInEq += 1;
        break;
    }

    if (
      (row.outcome === "within_tolerance" || row.outcome === "mismatched") &&
      row.absDiffMs !== null
    ) {
      absDiffCount += 1;
      absDiffSum += row.absDiffMs;
      if (maxAbsDiffMs === null || row.absDiffMs > maxAbsDiffMs) {
        maxAbsDiffMs = row.absDiffMs;
      }
    }
  }

  return {
    raceId: race.id,
    raceName: race.name,
    toleranceMs,
    resolutionMs: effectiveResolutionMs,
    summary: {
      total: rows.length,
      matched,
      withinTolerance,
      mismatched,
      missingInNanotime,
      missingInEq,
      maxAbsDiffMs,
      meanAbsDiffMs: absDiffCount > 0 ? absDiffSum / absDiffCount : null,
    },
    rows,
  };
};

export const formatVerifyReport = (
  report: EqVerifyReport,
  opts: { showAll?: boolean } = {},
): string => {
  const { summary } = report;
  const showAll = opts.showAll ?? false;
  const rowsToShow = showAll
    ? report.rows
    : report.rows.filter(
      (r) => r.outcome !== "exact" && r.outcome !== "within_tolerance",
    );

  const lines: string[] = [
    `EQ Verification Report: ${report.raceName || report.raceId} (${report.raceId})`,
    `Tolerance: +/-${report.toleranceMs} ms | Resolution: ${report.resolutionMs} ms`,
    `Summary: total=${summary.total} matched=${summary.matched} withinTolerance=${summary.withinTolerance} mismatched=${summary.mismatched} missingInNanotime=${summary.missingInNanotime} missingInEq=${summary.missingInEq}`,
    `Timing Diffs: maxAbsDiffMs=${
      summary.maxAbsDiffMs !== null ? summary.maxAbsDiffMs.toFixed(1) : "-"
    } meanAbsDiffMs=${
      summary.meanAbsDiffMs !== null ? summary.meanAbsDiffMs.toFixed(1) : "-"
    }`,
    "",
  ];

  if (rowsToShow.length === 0) {
    lines.push("No mismatches or missing rows (pass --all to show all rows).");
    return lines.join("\n");
  }

  lines.push(
    "BIB  | ATHLETE   | NAME                 | NT_STAT | EQ_STAT | NT_TIME      | EQ_TIME      | DIFF_MS  | OUTCOME",
    "-----+-----------+----------------------+---------+---------+--------------+--------------+----------+--------------------",
  );

  for (const row of rowsToShow) {
    const bib = row.bib !== undefined ? String(row.bib).padStart(4) : "   -";
    const ath = (row.athleteId ?? "-").slice(0, 9).padEnd(9);
    const name = (row.name ?? "-").slice(0, 20).padEnd(20);
    const ntStat = (row.nanotimeStatus ?? "-").padEnd(7);
    const eqStat = (row.eqStatus ?? "-").padEnd(7);
    const ntTime = formatDurationMs(row.nanotimeElapsedMs).padEnd(12);
    const eqTime = formatDurationMs(row.eqElapsedMs).padEnd(12);
    const diff = row.diffMs !== null
      ? `${row.diffMs >= 0 ? "+" : ""}${row.diffMs.toFixed(1)}`.padStart(8)
      : "       -";
    lines.push(
      `${bib} | ${ath} | ${name} | ${ntStat} | ${eqStat} | ${ntTime} | ${eqTime} | ${diff} | ${row.outcome}`,
    );
  }

  return lines.join("\n");
};
