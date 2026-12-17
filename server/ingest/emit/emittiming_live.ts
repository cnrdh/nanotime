import type { EmitIncident } from "./types.ts";

export const EMITTIMING_BASE_URL = "http://emittiming.cloudapp.net";

export interface EmitTimingTagRow {
  serial: number;
  messageType: string;
  passTime: string;
  elapsed?: string;
  tag: number;
  code: number | null;
  seq: number | null;
  serverTime: string;
}

export interface EmitTimingStatusRow {
  serial: number;
  code: number | null;
  unitTime?: string;
  firmware?: string;
  serverTime: string;
  tagsToday: number;
  online: boolean;
}

const stripHtml = (s: string): string =>
  s
    .replace(/<[^>]*>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .trim();

const parseOptionalInt = (s: string | undefined): number | null => {
  if (!s) return null;
  const trimmed = s.trim();
  if (!/^-?\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) ? n : null;
};

const extractDivClass = (rowHtml: string, cls: string): string => {
  const re = new RegExp(
    `<div\\s+class=["']${cls}["'][^>]*>([\\s\\S]*?)<\\/div>`,
    "i",
  );
  const m = rowHtml.match(re);
  return m ? stripHtml(m[1]) : "";
};

const extractCells = (rowHtml: string): string[] => {
  const cells: string[] = [];
  const re = /<td\b[^>]*>([\s\S]*?)(?=<td\b|<\/tr>|$)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(rowHtml)) !== null) {
    cells.push(m[1]);
  }
  return cells;
};

/**
 * Parse `http://emittiming.cloudapp.net/tags.php` HTML rows into structured tag passes.
 */
export const parseEmitTimingTagsHtml = (html: string): EmitTimingTagRow[] => {
  const rows: EmitTimingTagRow[] = [];
  const trRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
  let m: RegExpExecArray | null;

  while ((m = trRe.exec(html)) !== null) {
    const tr = m[1];
    if (/<th\b/i.test(tr)) continue;

    const serial = parseOptionalInt(extractDivClass(tr, "Y"));
    const tag = parseOptionalInt(extractDivClass(tr, "N"));
    if (serial === null || tag === null || serial <= 0 || tag <= 0) continue;

    const messageType = extractDivClass(tr, "B") || "M";
    const passTime = extractDivClass(tr, "E");
    const elapsed = extractDivClass(tr, "T") || undefined;
    const code = parseOptionalInt(extractDivClass(tr, "C"));
    const seq = parseOptionalInt(extractDivClass(tr, "M"));
    const serverTime = extractDivClass(tr, "time");

    rows.push({
      serial,
      messageType,
      passTime,
      ...(elapsed ? { elapsed } : {}),
      tag,
      code,
      seq,
      serverTime,
    });
  }

  return rows;
};

/**
 * Parse `http://emittiming.cloudapp.net/status.php` HTML rows into structured unit status rows.
 */
export const parseEmitTimingStatusHtml = (
  html: string,
): EmitTimingStatusRow[] => {
  const rows: EmitTimingStatusRow[] = [];
  const trRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
  let m: RegExpExecArray | null;

  while ((m = trRe.exec(html)) !== null) {
    const tr = m[1];
    if (/<th\b/i.test(tr)) continue;

    const serial = parseOptionalInt(extractDivClass(tr, "Y"));
    if (serial === null || serial <= 0) continue;

    const code = parseOptionalInt(extractDivClass(tr, "C"));
    const unitTime = extractDivClass(tr, "W") || undefined;
    const firmware = extractDivClass(tr, "I") || undefined;
    const serverTime = extractDivClass(tr, "time");
    const online = /bgcolor=["']#ccffcc["']/i.test(tr);

    const cells = extractCells(tr);
    const lastCellText = cells.length > 0 ? stripHtml(cells[cells.length - 1]) : "";
    const tagsToday = parseOptionalInt(lastCellText) ?? 0;

    rows.push({
      serial,
      code,
      ...(unitTime ? { unitTime } : {}),
      ...(firmware ? { firmware } : {}),
      serverTime,
      tagsToday,
      online,
    });
  }

  return rows;
};

export interface FetchEmitTimingOptions {
  tags?: readonly number[];
  serials?: readonly number[];
  baseUrl?: string;
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
  /** Per-request timeout in milliseconds (default: 10000). Set 0 to disable. */
  timeoutMs?: number;
}

const DEFAULT_FETCH_TIMEOUT_MS = 10_000;

const combineFetchSignal = (
  signal: AbortSignal | undefined,
  timeoutMs: number | undefined,
): AbortSignal | undefined => {
  const ms = timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  if (ms <= 0 || typeof AbortSignal.timeout !== "function") {
    return signal;
  }
  const timeoutSignal = AbortSignal.timeout(ms);
  if (!signal) return timeoutSignal;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([signal, timeoutSignal]);
  }
  return signal;
};

export const fetchEmitTimingTags = async (
  opts: FetchEmitTimingOptions = {},
): Promise<EmitTimingTagRow[]> => {
  const baseUrl = (opts.baseUrl ?? EMITTIMING_BASE_URL).replace(/\/+$/, "");
  const fetchFn = opts.fetchFn ?? globalThis.fetch;
  const params = new URLSearchParams();

  if (opts.serials && opts.serials.length > 0) {
    params.set("Y", opts.serials.join(","));
  }
  if (opts.tags && opts.tags.length > 0) {
    params.set("N", opts.tags.join(","));
  }

  const hasBody = [...params.keys()].length > 0;
  const headers: Record<string, string> = {
    connection: "close",
    ...(hasBody ? { "content-type": "application/x-www-form-urlencoded" } : {}),
  };
  const res = await fetchFn(`${baseUrl}/tags.php`, {
    method: hasBody ? "POST" : "GET",
    headers,
    body: hasBody ? params.toString() : undefined,
    signal: combineFetchSignal(opts.signal, opts.timeoutMs),
  });

  if (!res.ok) {
    await res.body?.cancel?.().catch(() => {});
    throw new Error(`emittiming tags.php HTTP ${res.status} ${res.statusText}`);
  }
  const html = await res.text();
  return parseEmitTimingTagsHtml(html);
};

export const fetchEmitTimingStatus = async (
  opts: Omit<FetchEmitTimingOptions, "tags"> = {},
): Promise<EmitTimingStatusRow[]> => {
  const baseUrl = (opts.baseUrl ?? EMITTIMING_BASE_URL).replace(/\/+$/, "");
  const fetchFn = opts.fetchFn ?? globalThis.fetch;
  const params = new URLSearchParams();

  if (opts.serials && opts.serials.length > 0) {
    params.set("Y", opts.serials.join(","));
  }

  const hasBody = [...params.keys()].length > 0;
  const headers: Record<string, string> = {
    connection: "close",
    ...(hasBody ? { "content-type": "application/x-www-form-urlencoded" } : {}),
  };
  const res = await fetchFn(`${baseUrl}/status.php`, {
    method: hasBody ? "POST" : "GET",
    headers,
    body: hasBody ? params.toString() : undefined,
    signal: combineFetchSignal(opts.signal, opts.timeoutMs),
  });

  if (!res.ok) {
    await res.body?.cancel?.().catch(() => {});
    throw new Error(`emittiming status.php HTTP ${res.status} ${res.statusText}`);
  }
  const html = await res.text();
  return parseEmitTimingStatusHtml(html);
};

/**
 * Converts a live `emittiming.cloudapp.net/tags.php` HTML pass row into an
 * `EmitIncident` compatible with `processIncidentIntoSignals()`.
 *
 * Because `race_tag_signals` is keyed by `(race_id, tag, timer, seq)` using the
 * Emit unit's own incident sequence `M`, signals ingested from HTML deduplicate
 * automatically with canonical `api.emit.se` incidents.
 */
export const emitTimingRowToIncident = (
  row: EmitTimingTagRow,
): EmitIncident | null => {
  if (!row.passTime?.trim() || !row.serverTime?.trim()) return null;
  const seq = row.seq ?? 0;
  // Positive deterministic synthetic ID (never written to emit_incidents table)
  const syntheticId = Math.max(
    1,
    ((row.serial % 100_000) * 100_000 + (seq % 100_000)) || 1,
  );
  const parts = [
    `!${syntheticId}`,
    `Y${row.serial}`,
    `B${row.messageType || "M"}`,
    `E${row.passTime.trim()}`,
  ];
  if (row.elapsed?.trim()) parts.push(`T${row.elapsed.trim()}`);
  parts.push(`N${row.tag}`);
  if (row.code !== null && Number.isInteger(row.code)) {
    parts.push(`C${row.code}`);
  }
  parts.push(`M${seq}`);
  parts.push(`z${row.serverTime.trim()}`);

  return {
    Id: syntheticId,
    UnitId: row.serial,
    MessageType: row.messageType === "P" ? "PortMessage" : "TagPassMessage",
    OriginalMessage: `${parts.join("\t")}\t`,
    IncidentTimeStamp: row.passTime.trim(),
    TransponderNumber: row.tag,
    PostCode: row.code ?? 0,
    IncidentNumber: seq,
    ServerTimeStamp: row.serverTime.trim().replace(" ", "T"),
  };
};
