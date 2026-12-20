/** MinDate is an Emit server-local timestamp, not a receiver clock or UTC. */
export const DEFAULT_EMIT_OVERLAP_MS = 120_000;

export function emitPlainDateTime(value: string): Temporal.PlainDateTime {
  if (/^\d{8}(\d{6})?$/.test(value)) {
    const v = value.padEnd(14, "0");
    value = `${v.slice(0, 4)}-${v.slice(4, 6)}-${v.slice(6, 8)}T${v.slice(8, 10)}:${v.slice(10, 12)}:${v.slice(12, 14)}`;
  }
  return Temporal.PlainDateTime.from(value.length === 10 ? `${value}T00:00:00` : value);
}

export function compactEmitMinDate(value: string): string {
  return emitPlainDateTime(value).toString({ smallestUnit: "second", roundingMode: "floor" }).replace(/[-:T]/g, "");
}

export function normalizeEmitTimeUrl(value: string): string {
  const url = new URL(value);
  const from = url.searchParams.get("MinDate");
  if (from) url.searchParams.set("MinDate", compactEmitMinDate(from));
  return url.href;
}

/** Only advance after the entire chain, including both tag and gate pages, drains. */
export function overlapEmitTimeUrl(value: string, latest: string | undefined, overlapMs: number): string {
  const url = new URL(normalizeEmitTimeUrl(value));
  if (!latest) return url.href;
  const floor = url.searchParams.get("MinDate");
  let cutoff = emitPlainDateTime(latest).subtract({ milliseconds: overlapMs });
  if (floor && Temporal.PlainDateTime.compare(cutoff, emitPlainDateTime(floor)) < 0) cutoff = emitPlainDateTime(floor);
  url.searchParams.set("MinDate", compactEmitMinDate(cutoff.toString()));
  url.searchParams.delete("f"); // Actually reread the overlapping time range.
  return url.href;
}

/** Name, tag and heat edits do not invalidate already ingested history. */
export function raceEmitPollScope(raceId: string, from: string, until?: string): string {
  return JSON.stringify(["emit-time-v1", raceId,
    /^https?:\/\//i.test(from) ? normalizeEmitTimeUrl(from) : compactEmitMinDate(from), until ?? null]);
}

interface ParsedEmitUrlCursor {
  minDate: string;
  hasF: boolean;
  idMmin: number;
  idPmin: number;
  idRmin: number;
}

function parseUrlCursor(rawUrl: string): ParsedEmitUrlCursor | null {
  try {
    const u = new URL(rawUrl);
    const minDateRaw = u.searchParams.get("MinDate") ?? "";
    const minDate = minDateRaw ? compactEmitMinDate(minDateRaw) : "";
    const f = u.searchParams.get("f");
    if (!f) return { minDate, hasF: false, idMmin: 0, idPmin: 0, idRmin: 0 };
    const decoded = atob(f.trim());
    const params = new URLSearchParams(decoded);
    const idMmin = Number(params.get("idMmin") ?? "");
    const idPmin = Number(params.get("idPmin") ?? "");
    const idRmin = Number(params.get("idRmin") ?? "0");
    if (!Number.isSafeInteger(idMmin) || !Number.isSafeInteger(idPmin) || !Number.isSafeInteger(idRmin)) {
      return { minDate, hasF: true, idMmin: -1, idPmin: -1, idRmin: -1 };
    }
    return { minDate, hasF: true, idMmin, idPmin, idRmin };
  } catch {
    return null;
  }
}

/**
 * Compare two Emit continuation URLs monotonically.
 * Returns  1 if `a` is strictly ahead of `b`,
 *         -1 if `b` is strictly ahead of `a`,
 *          0 if equal or incomparable (e.g. non-numeric opaque `f` token or conflicting MinDate/f).
 */
export function compareEmitCursorUrls(a: string, b: string): -1 | 0 | 1 {
  if (a === b) return 0;
  const pa = parseUrlCursor(a);
  const pb = parseUrlCursor(b);
  if (!pa || !pb) return 0;
  if (pa.hasF && pb.hasF && pa.idMmin >= 0 && pb.idMmin >= 0) {
    const aGeB = pa.idMmin >= pb.idMmin && pa.idPmin >= pb.idPmin && pa.idRmin >= pb.idRmin;
    const bGeA = pb.idMmin >= pa.idMmin && pb.idPmin >= pa.idPmin && pb.idRmin >= pa.idRmin;
    if (aGeB && !bGeA) return 1;
    if (bGeA && !aGeB) return -1;
    if (aGeB && bGeA && pa.minDate !== pb.minDate) {
      return pa.minDate > pb.minDate ? 1 : -1;
    }
    return 0;
  }
  if (pa.minDate === pb.minDate) {
    if (pa.hasF && !pb.hasF) return 1;
    if (!pa.hasF && pb.hasF) return -1;
    return 0;
  }
  if (!pa.hasF && !pb.hasF) {
    return pa.minDate > pb.minDate ? 1 : -1;
  }
  if (pa.hasF && pa.minDate > pb.minDate) return 1;
  if (pb.hasF && pb.minDate > pa.minDate) return -1;
  return 0;
}
