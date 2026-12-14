/**
 * Fast, pure-BigInt nanosecond duration and DST-safe timezone formatters.
 *
 * Designed to match `Temporal.Instant.until(..., { largestUnit: "hours" })`
 * and `new Temporal.ZonedDateTime(ns, timeZone).toString()` byte-for-byte
 * while avoiding per-call `temporal-polyfill` overhead in Cloudflare Workers
 * and Safari/iOS hot loops (~50-300x faster under polyfill).
 */

const NS_PER_MS = 1_000_000n;
const NS_PER_SEC = 1_000_000_000n;
const NS_PER_HOUR = 3_600_000_000_000n;
const BUCKET_NS = 1_800_000_000_000n; // 30-minute UTC buckets
const MAX_OFFSET_CACHE_SIZE = 512;

interface OffsetEntry {
  offsetNs: bigint;
  offsetStr: string;
}

/**
 * Cache key: `${timeZone}\0${bucketIndex}` -> constant offset for the entire
 * 30-minute UTC bucket, or `null` if a DST transition occurs inside the bucket
 * (in which case callers fall back directly to `new Temporal.ZonedDateTime`).
 */
const offsetCache = new Map<string, OffsetEntry | null>();

const floorDiv = (a: bigint, b: bigint): bigint => {
  const q = a / b;
  const r = a % b;
  return r < 0n ? q - 1n : q;
};

const pad2 = (n: number): string => (n < 10 ? `0${n}` : `${n}`);
const pad3 = (n: number): string =>
  n < 10 ? `00${n}` : n < 100 ? `0${n}` : `${n}`;

const padYear = (y: number): string => {
  if (y >= 0 && y <= 9999) {
    return String(y).padStart(4, "0");
  }
  const sign = y < 0 ? "-" : "+";
  return `${sign}${String(Math.abs(y)).padStart(6, "0")}`;
};

const resolveVerifiedBucketOffset = (
  ns: bigint,
  timeZone: string,
): OffsetEntry | null => {
  const bucket = floorDiv(ns, BUCKET_NS);
  const key = `${timeZone}\0${bucket}`;
  if (offsetCache.has(key)) {
    return offsetCache.get(key) ?? null;
  }

  const startNs = bucket * BUCKET_NS;
  const endNs = startNs + BUCKET_NS - 1n;
  const z0 = new Temporal.ZonedDateTime(startNs, timeZone);
  const z1 = new Temporal.ZonedDateTime(endNs, timeZone);

  const entry: OffsetEntry | null =
    z0.offsetNanoseconds === z1.offsetNanoseconds && z0.offset === z1.offset
      ? { offsetNs: BigInt(z0.offsetNanoseconds), offsetStr: z0.offset }
      : null;

  if (offsetCache.size >= MAX_OFFSET_CACHE_SIZE) {
    offsetCache.clear();
  }
  offsetCache.set(key, entry);
  return entry;
};

/**
 * Exact byte-for-byte equivalent of:
 * `Temporal.Instant.fromEpochNanoseconds(startNs).until(Temporal.Instant.fromEpochNanoseconds(endNs), { largestUnit: "hours" }).toString()`
 */
export const formatIsoDurationNs = (diffNs: bigint): string => {
  if (diffNs === 0n) return "PT0S";
  const neg = diffNs < 0n;
  const abs = neg ? -diffNs : diffNs;
  const totalSec = abs / NS_PER_SEC;
  const subNs = abs % NS_PER_SEC;
  const h = totalSec / 3600n;
  const m = (totalSec % 3600n) / 60n;
  const s = totalSec % 60n;

  let out = neg ? "-PT" : "PT";
  if (h > 0n) out += `${h}H`;
  if (m > 0n) out += `${m}M`;
  if (s > 0n || subNs > 0n || (h === 0n && m === 0n)) {
    if (subNs > 0n) {
      const frac = String(subNs).padStart(9, "0").replace(/0+$/, "");
      out += `${s}.${frac}S`;
    } else {
      out += `${s}S`;
    }
  }
  return out;
};

/**
 * Exact byte-for-byte equivalent of `new Temporal.ZonedDateTime(ns, timeZone).toString()`
 * for standard ISO calendar instants.
 */
export const formatZdtIsoNs = (ns: bigint, timeZone: string): string => {
  const off = resolveVerifiedBucketOffset(ns, timeZone);
  if (!off) {
    return new Temporal.ZonedDateTime(ns, timeZone).toString();
  }
  const localNs = ns + off.offsetNs;
  const localSec = floorDiv(localNs, NS_PER_SEC);
  const subSecNs = localNs - localSec * NS_PER_SEC;
  const d = new Date(Number(localSec) * 1000);
  if (Number.isNaN(d.getTime())) {
    return new Temporal.ZonedDateTime(ns, timeZone).toString();
  }
  const datePart = `${padYear(d.getUTCFullYear())}-${pad2(d.getUTCMonth() + 1)}-${
    pad2(d.getUTCDate())
  }`;
  const timePart = `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${
    pad2(d.getUTCSeconds())
  }`;
  const fracPart = subSecNs > 0n
    ? `.${String(subSecNs).padStart(9, "0").replace(/0+$/, "")}`
    : "";
  return `${datePart}T${timePart}${fracPart}${off.offsetStr}[${timeZone}]`;
};

/**
 * Fast `HH:MM:SS.mmm` local wall-clock formatter (exact equivalent of reading
 * `hour`, `minute`, `second`, `millisecond` from `new Temporal.ZonedDateTime(ns, timeZone)`).
 */
export const formatClockMsNs = (ns: bigint, timeZone: string): string => {
  const off = resolveVerifiedBucketOffset(ns, timeZone);
  if (!off) {
    const z = new Temporal.ZonedDateTime(ns, timeZone);
    return `${pad2(z.hour)}:${pad2(z.minute)}:${pad2(z.second)}.${
      pad3(z.millisecond)
    }`;
  }
  const localNs = ns + off.offsetNs;
  const localMs = floorDiv(localNs, NS_PER_MS);
  const d = new Date(Number(localMs));
  if (Number.isNaN(d.getTime())) {
    const z = new Temporal.ZonedDateTime(ns, timeZone);
    return `${pad2(z.hour)}:${pad2(z.minute)}:${pad2(z.second)}.${
      pad3(z.millisecond)
    }`;
  }
  return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${
    pad2(d.getUTCSeconds())
  }.${pad3(d.getUTCMilliseconds())}`;
};

/**
 * Fast Emit-format wall clock (`HH:MM:SS.mmm`) + server timestamp (`YYYY-MM-DD HH:MM:SS`).
 */
export const formatEmitClockAndServerTs = (
  ns: bigint,
  timeZone: string,
): { clock: string; serverTs: string } => {
  const off = resolveVerifiedBucketOffset(ns, timeZone);
  if (!off) {
    const z = new Temporal.ZonedDateTime(ns, timeZone);
    return {
      clock: `${pad2(z.hour)}:${pad2(z.minute)}:${pad2(z.second)}.${
        pad3(z.millisecond)
      }`,
      serverTs: `${padYear(z.year)}-${pad2(z.month)}-${pad2(z.day)} ${
        pad2(z.hour)
      }:${pad2(z.minute)}:${pad2(z.second)}`,
    };
  }
  const localNs = ns + off.offsetNs;
  const localMs = floorDiv(localNs, NS_PER_MS);
  const d = new Date(Number(localMs));
  if (Number.isNaN(d.getTime())) {
    const z = new Temporal.ZonedDateTime(ns, timeZone);
    return {
      clock: `${pad2(z.hour)}:${pad2(z.minute)}:${pad2(z.second)}.${
        pad3(z.millisecond)
      }`,
      serverTs: `${padYear(z.year)}-${pad2(z.month)}-${pad2(z.day)} ${
        pad2(z.hour)
      }:${pad2(z.minute)}:${pad2(z.second)}`,
    };
  }
  const hh = pad2(d.getUTCHours());
  const mm = pad2(d.getUTCMinutes());
  const ss = pad2(d.getUTCSeconds());
  return {
    clock: `${hh}:${mm}:${ss}.${pad3(d.getUTCMilliseconds())}`,
    serverTs: `${padYear(d.getUTCFullYear())}-${pad2(d.getUTCMonth() + 1)}-${
      pad2(d.getUTCDate())
    } ${hh}:${mm}:${ss}`,
  };
};

// Re-export constant for tests if needed
export const FAST_TIME_NS_PER_HOUR = NS_PER_HOUR;

/**
 * Cache key: `${timeZone}\0${year}-${month}-${day}` -> exact epoch ns of local
 * `00:00:00` when the entire calendar day has a constant UTC offset, or `null`
 * on DST transition days (falling back directly to `Temporal`).
 */
const dayMidnightCache = new Map<string, bigint | null>();

const isValidCalendarDate = (
  year: number,
  month: number,
  day: number,
): boolean => {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day
  );
};

/**
 * Exact byte-for-byte equivalent of:
 * `Temporal.PlainDateTime.from({ year, month, day, hour, minute, second, millisecond }).toZonedDateTime(timeZone).epochNanoseconds`
 * Returns `null` on invalid date/time fields.
 */
export const localDateTimeToEpochNs = (
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  millisecond: number,
  timeZone: string,
  extraNs = 0n,
): bigint | null => {
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day) ||
    !Number.isInteger(hour) ||
    !Number.isInteger(minute) ||
    !Number.isInteger(second) ||
    !Number.isInteger(millisecond) ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59 ||
    millisecond < 0 ||
    millisecond > 999 ||
    !isValidCalendarDate(year, month, day)
  ) {
    return null;
  }

  const key = `${timeZone}\0${year}-${month}-${day}`;
  let midnightNs: bigint | null;
  if (dayMidnightCache.has(key)) {
    midnightNs = dayMidnightCache.get(key) ?? null;
  } else {
    try {
      const z0 = Temporal.PlainDateTime.from({
        year,
        month,
        day,
        hour: 0,
        minute: 0,
        second: 0,
      }).toZonedDateTime(timeZone);
      const z1 = Temporal.PlainDateTime.from({
        year,
        month,
        day,
        hour: 23,
        minute: 59,
        second: 59,
        millisecond: 999,
      }).toZonedDateTime(timeZone);
      midnightNs =
        z0.offsetNanoseconds === z1.offsetNanoseconds && z0.offset === z1.offset
          ? z0.epochNanoseconds
          : null;
      if (dayMidnightCache.size >= MAX_OFFSET_CACHE_SIZE) {
        dayMidnightCache.clear();
      }
      dayMidnightCache.set(key, midnightNs);
    } catch {
      return null;
    }
  }

  if (midnightNs !== null) {
    const timeMs =
      ((hour * 3600 + minute * 60 + second) * 1000 + millisecond);
    return midnightNs + BigInt(timeMs) * NS_PER_MS + extraNs;
  }

  try {
    return (
      Temporal.PlainDateTime.from(
        { year, month, day, hour, minute, second, millisecond },
        { overflow: "reject" },
      ).toZonedDateTime(timeZone).epochNanoseconds + extraNs
    );
  } catch {
    return null;
  }
};
