export const DEFAULT_POLL_INTERVAL_MS = 3000;

export const parsePollIntervalMs = (raw: string): number => {
  const value = raw.trim();
  const ms = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(ms) || ms < 500 || ms > 2_147_483_647) {
    throw new Error("--interval-ms must be a whole number between 500 and 2147483647");
  }
  return ms;
};
