const dd = (n: number) => String(n).padStart(2, "0");

export const DEFAULT_PUBLIC_RESOLUTION_MS = 100;

export const raceResolutionMs = (
  race?: { timing?: { resolutionMs?: number } } | null,
): number => {
  const raw = race?.timing?.resolutionMs;
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 1) {
    return Math.floor(raw);
  }
  return DEFAULT_PUBLIC_RESOLUTION_MS;
};

export const decimalsForResolutionMs = (resolutionMs: number): number => {
  if (!Number.isFinite(resolutionMs) || resolutionMs <= 0) return 1;
  if (resolutionMs >= 1000) return 0;
  if (resolutionMs >= 100) return 1;
  if (resolutionMs >= 10) return 2;
  return 3;
};

export const truncateMsToResolution = (
  ms: number,
  resolutionMs = DEFAULT_PUBLIC_RESOLUTION_MS,
): number => {
  const step = Math.max(1, Math.floor(resolutionMs));
  return Math.floor(ms / step) * step;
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
    smallestUnit: "millisecond",
    roundingMode: "trunc",
  });
  const { hours, minutes, seconds, milliseconds } = show;

  const hh = hours > 0 ? dd(hours) : null;
  const mm = dd(minutes);
  const ss = dd(seconds);
  const base = [hh, mm, ss].filter((s) => s !== null).join(":");

  if (ndec <= 0) {
    return base;
  }
  const frac = String(milliseconds).padStart(3, "0").slice(0, Math.min(3, ndec));
  return `${base}.${frac}`;
};

export const formatDurationAtResolution = (
  dur: Temporal.Duration | Temporal.DurationLike | string | null | undefined,
  resolutionMs = DEFAULT_PUBLIC_RESOLUTION_MS,
): string => {
  if (!dur) return "";
  const d = dur instanceof Temporal.Duration
    ? dur
    : Temporal.Duration.from(dur);
  const ms = d.total({ unit: "milliseconds" });
  if (!Number.isFinite(ms) || ms < 0) return "";
  const truncMs = truncateMsToResolution(ms, resolutionMs);
  return formatDurationHhMmSs(
    Temporal.Duration.from({ milliseconds: truncMs }),
    decimalsForResolutionMs(resolutionMs),
  );
};

export const formatMsAtResolution = (
  ms: number | null,
  resolutionMs = DEFAULT_PUBLIC_RESOLUTION_MS,
): string => {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return "—";
  const truncMs = truncateMsToResolution(ms, resolutionMs);
  return formatDurationHhMmSs(
    Temporal.Duration.from({ milliseconds: truncMs }),
    decimalsForResolutionMs(resolutionMs),
  );
};
