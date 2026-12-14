const dd = (n: number) => String(n).padStart(2, "0");

/** Default public display & tie-ranking resolution: 1/10 s (0.1 s). */
export const DEFAULT_PUBLIC_RESOLUTION = 10;

export const VALID_RESOLUTIONS = [
  1,
  10,
  100,
  1_000,
  10_000,
  100_000,
  1_000_000,
  10_000_000,
  100_000_000,
  1_000_000_000,
] as const;

const VALID_RESOLUTION_SET = new Set<number>(VALID_RESOLUTIONS);

const legacyMsToResolution = (ms: number): number => {
  if (!Number.isFinite(ms) || ms <= 0) return DEFAULT_PUBLIC_RESOLUTION;
  if (ms >= 1000) return 1;
  if (ms >= 100) return 10;
  if (ms >= 10) return 100;
  return 1_000;
};

/**
 * Resolve a race's public timing resolution as subsecond integer fraction (ticks/sec):
 * `1` (1s), `10` (0.1s, default), `100` (0.01s), `1000` (1ms), `1e6` (1µs), `1e9` (1ns).
 */
export const raceResolution = (
  race?: { timing?: { resolution?: number; resolutionMs?: number } } | null,
): number => {
  const raw = race?.timing?.resolution;
  if (typeof raw === "number" && VALID_RESOLUTION_SET.has(raw)) {
    return raw;
  }
  const legacyMs = race?.timing?.resolutionMs;
  if (typeof legacyMs === "number" && Number.isFinite(legacyMs) && legacyMs >= 1) {
    return legacyMsToResolution(legacyMs);
  }
  return DEFAULT_PUBLIC_RESOLUTION;
};

/** Number of fractional second digits (`0..9`) for a resolution (`1..1e9`). */
export const decimalsForResolution = (resolution: number): number => {
  if (!VALID_RESOLUTION_SET.has(resolution)) return 1;
  return Math.round(Math.log10(resolution));
};

/** Step size in nanoseconds for a resolution (`1..1e9`). */
export const stepNsForResolution = (resolution: number): bigint => {
  const eff = VALID_RESOLUTION_SET.has(resolution)
    ? resolution
    : DEFAULT_PUBLIC_RESOLUTION;
  return 1_000_000_000n / BigInt(eff);
};

/** Truncate nanoseconds toward zero to the race's public resolution (FIS ICR 325.4). */
export const truncateNsToResolution = (
  ns: bigint,
  resolution = DEFAULT_PUBLIC_RESOLUTION,
): bigint => {
  const step = stepNsForResolution(resolution);
  return (ns / step) * step;
};

/** Truncate milliseconds to the race's public resolution (supports sub-ms float for >1000). */
export const truncateMsToResolution = (
  ms: number,
  resolution = DEFAULT_PUBLIC_RESOLUTION,
): number => {
  const eff = VALID_RESOLUTION_SET.has(resolution)
    ? resolution
    : DEFAULT_PUBLIC_RESOLUTION;
  if (eff <= 1_000) {
    const stepMs = 1_000 / eff;
    return Math.floor(ms / stepMs) * stepMs;
  }
  const scale = eff / 1_000;
  return Math.floor(ms * scale) / scale;
};

/** Convert a `Temporal.Duration` to exact total nanoseconds (`bigint`). */
export const durationToNs = (
  dur: Temporal.Duration | Temporal.DurationLike | string,
): bigint => {
  const d = dur instanceof Temporal.Duration
    ? dur
    : Temporal.Duration.from(dur);
  const r = d.round({
    largestUnit: "seconds",
    smallestUnit: "nanosecond",
    roundingMode: "trunc",
  });
  return (
    BigInt(r.seconds) * 1_000_000_000n +
    BigInt(r.milliseconds) * 1_000_000n +
    BigInt(r.microseconds) * 1_000n +
    BigInt(r.nanoseconds)
  );
};

export const formatDurationHhMmSs = (
  dur: Temporal.Duration | Temporal.DurationLike | string | null | undefined,
  ndec = 0,
) => {
  if (!dur) {
    return "";
  }
  const d = dur instanceof Temporal.Duration
    ? dur
    : Temporal.Duration.from(dur);
  const show = d.round({
    largestUnit: "hours",
    smallestUnit: "nanosecond",
    roundingMode: "trunc",
  });
  const { hours, minutes, seconds, milliseconds, microseconds, nanoseconds } = show;

  const hh = hours > 0 ? dd(hours) : null;
  const mm = dd(minutes);
  const ss = dd(seconds);
  const base = [hh, mm, ss].filter((s) => s !== null).join(":");

  if (ndec <= 0) {
    return base;
  }
  const subsec9 =
    String(milliseconds).padStart(3, "0") +
    String(microseconds).padStart(3, "0") +
    String(nanoseconds).padStart(3, "0");
  const frac = subsec9.slice(0, Math.min(9, ndec));
  return `${base}.${frac}`;
};

export const formatNsAtResolution = (
  ns: bigint,
  resolution = DEFAULT_PUBLIC_RESOLUTION,
): string => {
  if (ns < 0n) return "";
  const trunc = truncateNsToResolution(ns, resolution);
  const totalSec = Number(trunc / 1_000_000_000n);
  const remNs = Number(trunc % 1_000_000_000n);
  const ms = Math.floor(remNs / 1_000_000);
  const us = Math.floor((remNs % 1_000_000) / 1_000);
  const n = remNs % 1_000;
  return formatDurationHhMmSs(
    Temporal.Duration.from({
      seconds: totalSec,
      milliseconds: ms,
      microseconds: us,
      nanoseconds: n,
    }),
    decimalsForResolution(resolution),
  );
};

export const formatDurationAtResolution = (
  dur: Temporal.Duration | Temporal.DurationLike | string | null | undefined,
  resolution = DEFAULT_PUBLIC_RESOLUTION,
): string => {
  if (!dur) return "";
  const ns = durationToNs(dur);
  if (ns < 0n) return "";
  return formatNsAtResolution(ns, resolution);
};

export const formatMsAtResolution = (
  ms: number | null,
  resolution = DEFAULT_PUBLIC_RESOLUTION,
): string => {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return "—";
  const ns = BigInt(Math.round(ms * 1_000_000));
  return formatNsAtResolution(ns, resolution);
};
