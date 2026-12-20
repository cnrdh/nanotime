export class RemoteRequestError extends Error {
  readonly status?: number;
  readonly retryAfterMs: number;
  constructor(message: string, status?: number, retryAfterMs = 0) {
    super(message);
    this.name = "RemoteRequestError";
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

const oneLine = (value: string) => value.replace(/[\x00-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 400);

/** Never dump a Cloudflare HTML error page or an unbounded response into the terminal. */
export const readRemoteJson = async (response: Response, maxBytes = 65_536): Promise<unknown> => {
  const reader = response.body?.getReader();
  const decoder = new TextDecoder();
  let body = "", bytes = 0, truncated = false;
  if (reader) {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > maxBytes) { truncated = true; await reader.cancel(); break; }
        body += decoder.decode(value, { stream: true });
      }
      body += decoder.decode();
    } finally { reader.releaseLock(); }
  }
  let data: unknown;
  try { if (!truncated) data = JSON.parse(body); } catch { /* Handled below. */ }
  const object = data && typeof data === "object" ? data as Record<string, unknown> : undefined;
  if (!response.ok || object?.ok === false) {
    const html = /<!doctype\s+html|<html[\s>]/i.test(body);
    const title = html ? body.match(/<title[^>]*>([^<]{1,200})<\/title>/i)?.[1] : undefined;
    const detail = typeof object?.error === "string" ? oneLine(object.error)
      : html ? oneLine(title || "Cloudflare returned an HTML error page")
      : oneLine(body) || response.statusText || "Empty error response";
    const ray = response.headers.get("cf-ray");
    const retry = response.headers.get("retry-after");
    const retryAfterMs = retry ? (/^\d+$/.test(retry) ? Number(retry) * 1000 : Math.max(0, Date.parse(retry) - Date.now())) : 0;
    throw new RemoteRequestError(`HTTP ${response.status}: ${detail}${ray ? ` [cf-ray ${oneLine(ray)}]` : ""}`,
      response.status, Number.isFinite(retryAfterMs) ? retryAfterMs : 0);
  }
  if (!object || object.ok !== true) {
    throw new RemoteRequestError(`HTTP ${response.status}: ${truncated ? "oversized" : "invalid"} JSON response`);
  }
  return object;
};

export const remoteRetryMs = (intervalMs: number, failures: number, retryAfterMs = 0): number =>
  Math.max(retryAfterMs, Math.min(60_000, Math.max(intervalMs, 1000) * 2 ** Math.min(failures, 10)));
