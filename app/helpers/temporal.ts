let pending: Promise<void> | null = null;

/**
 * Lazily loads `temporal-polyfill/global` ONLY when `globalThis.Temporal` is
 * missing (e.g. iOS Safari). Zero network or bundle cost on browsers with
 * native Temporal support.
 */
export const ensureTemporal = (): Promise<void> => {
  if (typeof globalThis.Temporal !== "undefined") {
    return Promise.resolve();
  }
  if (!pending) {
    pending = import("temporal-polyfill/global")
      .then(() => undefined)
      .catch((err) => {
        pending = null;
        throw err;
      });
  }
  return pending;
};
