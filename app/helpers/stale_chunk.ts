const CHUNK_RELOAD_PREFIX = "nanotime:chunk-reload:";
export const CHUNK_RELOAD_COOLDOWN_MS = 15_000;

const CHUNK_ERROR_RE =
  /failed to fetch dynamically imported module|importing a module script failed|error loading dynamically imported module|unable to preload css|expected a javascript(?:-or-wasm)? module script|loading chunk [\w-]+ failed/i;

export const isChunkLoadError = (err: unknown): boolean => {
  if (!err) return false;
  const msg =
    err instanceof Error
      ? `${err.name}: ${err.message}`
      : typeof err === "string"
      ? err
      : String(err);
  return CHUNK_ERROR_RE.test(msg);
};

/**
 * Triggers a single full-page navigation to `targetHref` so a stale SPA tab
 * picks up freshly deployed Vite chunk hashes instead of looping on dead URLs.
 * Throttled via `sessionStorage` so genuinely offline users never enter a
 * reload loop. Returns `true` when navigation was initiated.
 */
export const recoverFromStaleChunk = (
  targetHref: string,
  opts?: {
    nowMs?: number;
    storage?: Pick<Storage, "getItem" | "setItem"> | null;
    navigate?: (href: string) => void;
  },
): boolean => {
  const now = opts?.nowMs ?? Date.now();
  const key = `${CHUNK_RELOAD_PREFIX}${targetHref}`;
  const storage =
    opts?.storage !== undefined
      ? opts.storage
      : (() => {
          try {
            return globalThis.sessionStorage ?? null;
          } catch {
            return null;
          }
        })();

  if (storage) {
    try {
      const prev = Number(storage.getItem(key) ?? "0");
      if (Number.isFinite(prev) && prev > 0 && now - prev < CHUNK_RELOAD_COOLDOWN_MS) {
        return false;
      }
      storage.setItem(key, String(now));
    } catch {
      // Storage unavailable (private mode / quota) -> fall through to error UI
      return false;
    }
  }

  const navigate =
    opts?.navigate ??
    ((href: string) => {
      globalThis.location?.assign(href);
    });
  navigate(targetHref);
  return true;
};
