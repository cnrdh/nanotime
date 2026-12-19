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
