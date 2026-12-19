import type { Starter } from "../../server/types.ts";
import type { GateKind, TimeSignalEvent } from "../../server/timing/signal_event.ts";
import { DEBUG_LOG_LEVEL_RANK, meetsLogLevel, type DebugLogLevel, type DebugPhase } from "../timing/debug_classify.ts";

export interface DebugRowItem {
  id: string;
  isNew: boolean;
  level: DebugLogLevel;
  phase: DebugPhase;
  timeText: string;
  serial: string;
  code: string;
  stationName: string;
  seq: string;
  eventIdLabel: string;
  chip: string;
  athlete: Starter | null;
  used: string | null;
  deltaMs: number | null;
  gateChannel?: { gate: GateKind; state: "trigger" | "release" };
  rawRef?: string;
  event: TimeSignalEvent;
}

export type DebugSortKey =
  | "clock"
  | "level"
  | "seq"
  | "chip"
  | "phase"
  | "serial"
  | "code"
  | "id"
  | "details"
  | "delta";

const compareNullableNum = (
  a: number | null,
  b: number | null,
  dir: 1 | -1,
): number => {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return (a - b) * dir;
};

const compareNullableStr = (
  a: string,
  b: string,
  dir: 1 | -1,
): number => {
  const ea = a.trim();
  const eb = b.trim();
  if (!ea && !eb) return 0;
  if (!ea) return 1;
  if (!eb) return -1;
  return ea.localeCompare(eb, undefined, { numeric: true }) * dir;
};

const parseOptionalNum = (s: string): number | null => {
  const t = s.trim();
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
};

const rowDetailsSortKey = (row: DebugRowItem): string => {
  if (row.athlete) {
    return `${row.athlete.gn ?? ""} ${row.athlete.fn ?? ""} ${row.athlete.bib ?? ""}`.trim();
  }
  if (row.gateChannel) return describeGateChannel(row.gateChannel);
  return row.event.note || row.stationName || row.event.id;
};

const rowClockNs = (row: DebugRowItem): bigint => row.event.ns;

const compareDebugRows = (
  a: DebugRowItem,
  b: DebugRowItem,
  key: DebugSortKey,
  dir: "asc" | "desc",
): number => {
  const mult: 1 | -1 = dir === "asc" ? 1 : -1;
  let cmp = 0;
  switch (key) {
    case "clock": {
      const na = rowClockNs(a);
      const nb = rowClockNs(b);
      cmp = na < nb ? -1 * mult : na > nb ? 1 * mult : 0;
      break;
    }
    case "level":
      cmp = (DEBUG_LOG_LEVEL_RANK[a.level] - DEBUG_LOG_LEVEL_RANK[b.level]) *
        mult;
      break;
    case "seq":
      cmp = compareNullableNum(parseOptionalNum(a.seq), parseOptionalNum(b.seq), mult);
      break;
    case "chip":
      cmp = compareNullableNum(parseOptionalNum(a.chip), parseOptionalNum(b.chip), mult);
      break;
    case "phase":
      cmp = compareNullableStr(a.phase, b.phase, mult);
      break;
    case "serial":
      cmp = compareNullableStr(a.serial, b.serial, mult);
      break;
    case "code":
      cmp = compareNullableNum(parseOptionalNum(a.code), parseOptionalNum(b.code), mult);
      break;
    case "id":
      cmp = compareNullableNum(
        parseOptionalNum(a.eventIdLabel),
        parseOptionalNum(b.eventIdLabel),
        mult,
      ) || compareNullableStr(a.eventIdLabel, b.eventIdLabel, mult);
      break;
    case "details":
      cmp = compareNullableStr(rowDetailsSortKey(a), rowDetailsSortKey(b), mult);
      break;
    case "delta":
      cmp = compareNullableNum(a.deltaMs, b.deltaMs, mult);
      break;
  }
  if (cmp !== 0) return cmp;
  // Deterministic secondary tie-break by timestamp descending
  const na = rowClockNs(a);
  const nb = rowClockNs(b);
  return na < nb ? 1 : na > nb ? -1 : 0;
};

export const describeGateChannel = (
  ch: { gate: GateKind; state: "trigger" | "release" },
): string => {
  const gateKind = ch.gate === "start"
    ? "Start gate"
    : ch.gate === "finish"
    ? "Finish gate"
    : "Aux gate";
  return `${gateKind} ${ch.state}`;
};

export interface DebugFilters {
  query: string;
  level: DebugLogLevel;
  phase: string;
  chip: string;
  sortKey: DebugSortKey;
  sortDir: "asc" | "desc";
}

/** Cache projections by immutable row snapshot and filter values, never viewport position. */
export class DebugView {
  #rows?: readonly DebugRowItem[];
  #key = "";
  #visible: DebugRowItem[] = [];
  #searchText = new WeakMap<DebugRowItem, string>();
  #summaryRows?: readonly DebugRowItem[];
  #summaryLevel?: DebugLogLevel;
  #summary?: ReturnType<typeof summarizeDebugRows>;

  select(rows: readonly DebugRowItem[], filters: DebugFilters): DebugRowItem[] {
    const q = filters.query.trim().toLowerCase();
    const key = JSON.stringify([q, filters.level, filters.phase, filters.chip, filters.sortKey, filters.sortDir]);
    if (this.#rows === rows && this.#key === key) return this.#visible;
    const visible = rows.filter((row) => {
      if (!meetsLogLevel(row.level, filters.level)) {
        return false;
      }
      if (filters.phase && row.phase !== filters.phase) {
        return false;
      }
      if (filters.chip && row.chip !== filters.chip) {
        return false;
      }
      if (!q) return true;
      let hay = this.#searchText.get(row);
      if (hay === undefined) {
        hay = [
          row.level,
          row.phase,
          row.timeText,
          row.serial,
          row.code,
          row.stationName,
          row.seq,
          row.eventIdLabel,
          row.chip,
          row.athlete?.bib,
          row.athlete?.gn,
          row.athlete?.fn,
          row.athlete?.cat,
          row.gateChannel ? describeGateChannel(row.gateChannel) : "",
          row.event.by,
          row.event.note,
          row.rawRef,
        ]
          .filter((v) => v !== null && v !== undefined && v !== "")
          .join(" ")
          .toLowerCase();
        this.#searchText.set(row, hay);
      }
      return hay.includes(q);
    });

    if (filters.sortKey !== "clock" || filters.sortDir !== "desc") {
      visible.sort((a, b) =>
        compareDebugRows(a, b, filters.sortKey, filters.sortDir)
      );
    }

    this.#rows = rows;
    this.#key = key;
    return this.#visible = visible;
  }

  summarize(rows: readonly DebugRowItem[], level: DebugLogLevel) {
    if (this.#summaryRows !== rows || this.#summaryLevel !== level) {
      this.#summaryRows = rows;
      this.#summaryLevel = level;
      this.#summary = summarizeDebugRows(rows, level);
    }
    return this.#summary!;
  }
}

const summarizeDebugRows = (rows: readonly DebugRowItem[], level: DebugLogLevel) => {
  const levelCounts: Record<DebugLogLevel, number> = {
    error: 0,
    warn: 0,
    info: 0,
    debug: 0,
  };
  const counts = {
    total: 0,
    before: 0,
    after: 0,
    start: 0,
    unknown: 0,
    gate: 0,
    pass: 0,
    finish: 0,
    invalid: 0,
  };
  const unknownChipCounts = new Map<string, number>();
  for (const r of rows) {
    levelCounts[r.level]++;
    if (r.phase === "before") counts.before++;
    if (r.phase === "after") counts.after++;
    if (!meetsLogLevel(r.level, level)) continue;
    counts.total++;
    switch (r.phase) {
      case "start":
        counts.start++;
        break;
      case "unknown-chip":
        counts.unknown++;
        if (r.chip) {
          unknownChipCounts.set(
            r.chip,
            (unknownChipCounts.get(r.chip) ?? 0) + 1,
          );
        }
        break;
      case "gate":
        counts.gate++;
        break;
      case "pass":
        counts.pass++;
        break;
      case "finish":
        counts.finish++;
        break;
      case "invalid":
        counts.invalid++;
        break;
    }
  }

  const unknownChips = [...unknownChipCounts.entries()].sort((a, b) =>
    b[1] - a[1] || Number(a[0]) - Number(b[0]) || a[0].localeCompare(b[0])
  );

  return { levelCounts, counts, unknownChips };
};
