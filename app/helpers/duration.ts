const dd = (n: number) => String(n).padStart(2, "0");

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
