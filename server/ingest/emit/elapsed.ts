/** Emit's 24-bit millisecond counter measures time since the chip's last reset. */
export const MAX_EMIT_ELAPSED_NS = 16_777_215_000_000n;

export function parseEmitElapsedNs(value: unknown): bigint | undefined {
  if (typeof value !== "string") return;
  const match = /^(\d{2}):([0-5]\d):([0-5]\d)(?:\.(\d{1,3}))?$/.exec(value);
  if (!match) return;
  const milliseconds = ((BigInt(match[1]) * 60n + BigInt(match[2])) * 60n + BigInt(match[3])) * 1000n +
    BigInt((match[4] ?? "").padEnd(3, "0"));
  const ns = milliseconds * 1_000_000n;
  return ns <= MAX_EMIT_ELAPSED_NS ? ns : undefined;
}

export function formatEmitElapsedNs(ns: bigint): string {
  const ms = ns / 1_000_000n;
  const pad = (n: bigint, width = 2) => String(n).padStart(width, "0");
  return `${pad(ms / 3_600_000n)}:${pad(ms / 60_000n % 60n)}:${pad(ms / 1000n % 60n)}.${pad(ms % 1000n, 3)}`;
}
