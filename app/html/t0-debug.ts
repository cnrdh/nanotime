import { html, LitElement, type PropertyValueMap } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { customElement, property, state } from "lit/decorators.js";
import { consume } from "@lit/context";
import {
  context,
  raceContext,
  type T0AppContext,
  type T0RaceContext,
} from "./context.ts";
import { fetchT0 } from "../helpers/t0api.ts";
import { formatDurationHhMmSs } from "../helpers/duration.ts";
import { t } from "../helpers/language.ts";
import { chipCheck, raceSearchBox } from "./filter_bar.ts";
import type { Race, Starter } from "t0/server/types.ts";
import {
  type GateKind,
  isLegacyRawChunkRef,
  resolveGateChannel,
  signalDevice,
  type TimeSignalEvent,
} from "t0/server/timing/signal_event.ts";
import {
  clockFromNs,
  resolveStationInfo,
} from "t0/server/timing/reduce_race.ts";
import { resolveStartNs } from "t0/server/timing/engine.ts";
import { parseEmitText } from "t0/server/ingest/emit/parse.ts";
import type { RaceStateMachine } from "../timing/race_machine.ts";
import {
  classifyDebugEvent,
  DEBUG_LOG_LEVEL_RANK,
  DEBUG_LOG_LEVELS,
  type DebugLogLevel,
  type DebugPhase,
  meetsLogLevel,
  resolveRaceWindowNs,
} from "../timing/debug_classify.ts";

interface DebugRowItem {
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

type DebugSortKey =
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

const rowClockNs = (row: DebugRowItem): bigint => {
  try {
    return BigInt(row.event.ns);
  } catch {
    return 0n;
  }
};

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

const shortEventId = (ev: TimeSignalEvent): string => {
  const m = ev.id.match(/^emit:[^:]+:(\d+)$/);
  if (m) return m[1];
  const mLegacy = ev.id.match(/^emit:(\d+)$/);
  if (mLegacy) return mLegacy[1];
  return ev.id.length > 10 ? ev.id.slice(-8) : ev.id;
};

const describeGateChannel = (
  ch: { gate: GateKind; state: "trigger" | "release" },
): string => {
  const gateKind = ch.gate === "start"
    ? "Start gate"
    : ch.gate === "finish"
    ? "Finish gate"
    : "Aux gate";
  return `${gateKind} ${ch.state}`;
};

const extractEmitColumns = (
  ev: TimeSignalEvent,
): { code: string; seq: string } => {
  let code = "code" in ev && ev.code !== undefined ? String(ev.code) : "";
  let seq = "seq" in ev && ev.seq !== undefined ? String(ev.seq) : "";
  if (
    (!code || !seq) &&
    (ev.src === "emit" || ev.src === "gate" || ev.src === "photocell") &&
    ev.raw &&
    !isLegacyRawChunkRef(ev.raw)
  ) {
    try {
      const parsed = parseEmitText(ev.raw) as unknown as Record<string, unknown>;
      if (!code && typeof parsed.C === "number" && Number.isSafeInteger(parsed.C)) {
        code = String(parsed.C);
      }
      if (!seq && typeof parsed.M === "number" && Number.isSafeInteger(parsed.M)) {
        seq = String(parsed.M);
      }
    } catch {
      // Ignore parse errors on malformed raw lines
    }
  }
  return { code, seq };
};

const shouldExpandByDefault = (row: DebugRowItem): boolean =>
  row.level === "error" || row.level === "warn";

const formatDelta = (deltaMs: number | null, used: string | null): string => {
  if (used) return formatDurationHhMmSs(used, 1);
  if (deltaMs === null || !Number.isFinite(deltaMs)) return "";
  const sign = deltaMs < 0 ? "-" : "+";
  const abs = Math.round(Math.abs(deltaMs));
  const ms = abs % 1000;
  const totalSec = Math.floor(abs / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const dd = (n: number) => String(n).padStart(2, "0");
  const base = h > 0 ? `${dd(h)}:${dd(m)}:${dd(s)}` : `${dd(m)}:${dd(s)}`;
  return `${sign}${base}.${String(ms).padStart(3, "0").slice(0, 1)}`;
};

const levelBadgeStyle = (level: DebugLogLevel): string => {
  switch (level) {
    case "error":
      return "color: var(--color-error);";
    case "warn":
      return "color: var(--color-warn);";
    case "info":
      return "color: var(--color-live);";
    default:
      return "color: var(--muted-foreground);";
  }
};

const phaseBadgeStyle = (phase: DebugPhase): string => {
  switch (phase) {
    case "unknown-chip":
    case "invalid":
      return "color: var(--color-error);";
    case "start":
    case "gate":
      return "color: var(--color-gate);";
    case "finish":
      return "color: var(--color-live);";
    default:
      return "color: var(--muted-foreground);";
  }
};

const shortServerTime = (z: string): string => {
  const m = z.match(/\b(\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/);
  return m ? m[1] : z;
};

const emitHighlights = (
  row: DebugRowItem,
  rawLine: string | null,
): string[] => {
  const parts: string[] = [];

  if (row.event.op === "raw" && row.event.reason) {
    parts.push(row.event.reason);
  }

  if (rawLine) {
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = parseEmitText(rawLine) as unknown as Record<string, unknown>;
    } catch {
      parsed = null;
    }
    if (parsed) {
      const str = (k: string): string | null => {
        const v = parsed[k];
        if (v === undefined || v === null) return null;
        if (typeof v === "number" && Number.isNaN(v)) return null;
        const s = String(v).trim();
        return s.length > 0 ? s : null;
      };

      const msgType = str("B");
      if (msgType && msgType !== "M" && msgType !== "P") {
        parts.push(`B:${msgType}`);
      }
      const tVal = str("T");
      if (tVal) parts.push(`T ${tVal}`);
      const dVal = str("D");
      if (dVal) parts.push(`D ${dVal}`);
      const oVal = str("O");
      if (oVal && oVal !== "0") parts.push(`O${oVal}`);
      const wVal = str("W");
      if (wVal) parts.push(`W ${wVal}`);
      const zVal = str("z");
      if (zVal) parts.push(`z ${shortServerTime(zVal)}`);

      const known = new Set([
        "B",
        "Y",
        "!",
        "M",
        "C",
        "N",
        "F",
        "E",
        "T",
        "D",
        "O",
        "W",
        "z",
      ]);
      for (const k of Object.keys(parsed)) {
        if (known.has(k)) continue;
        const extra = str(k);
        if (extra) parts.push(`${k} ${extra}`);
      }
      return parts;
    }
  }

  // Fallback compact highlights from RaceSignalEvent before raw chunk arrives
  const ev = row.event;
  if (ev.src !== "emit") {
    parts.push(`${ev.src} (${ev.op})`);
    if (ev.by) parts.push(ev.by);
  }
  if (ev.note) parts.push(ev.note);
  return parts;
};

const buildDebugRows = (
  race: Race,
  machine: RaceStateMachine,
  prevSeenIds: Set<string>,
  markNew: boolean,
): DebugRowItem[] => {
  const tz = machine.timeZone;
  const athletes = machine.getAthletes();
  const byId = new Map<string, Starter>();
  const byBib = new Map<number, Starter>();
  const byTag = new Map<string, Starter>();
  const byStartNs = new Map<bigint, Starter>();

  for (const a of athletes) {
    byId.set(a.id, a);
    if (a.bib !== undefined) byBib.set(a.bib, a);
    if (typeof a.start === "bigint" && !byStartNs.has(a.start)) {
      byStartNs.set(a.start, a);
    }
    for (const tag of a.tags ?? []) {
      const k = String(tag).trim();
      if (k && !byTag.has(k)) byTag.set(k, a);
    }
  }

  const raceWindow = resolveRaceWindowNs(race);
  const byFinishNs = new Map<string, bigint>();
  for (const [athId, res] of machine.getResults()) {
    if (!res.finish) continue;
    try {
      byFinishNs.set(
        athId,
        Temporal.ZonedDateTime.from(res.finish).epochNanoseconds,
      );
    } catch {
      // ignore unparseable finish timestamp
    }
  }

  const log = machine.signalLog;
  const rows: DebugRowItem[] = [];

  for (let i = log.length - 1; i >= 0; i--) {
    const ev = log[i];
    const isNew = markNew && !prevSeenIds.has(ev.id);
    const nsBig = BigInt(ev.ns);
    const clock = clockFromNs(nsBig, tz);

    if (ev.op === "start") {
      const dev = signalDevice(ev) ?? "";
      const st = dev ? resolveStationInfo(race, dev) : null;
      const { code, seq } = extractEmitColumns(ev);
      const matchedAth = (ev.athleteId ? byId.get(ev.athleteId) : undefined) ??
        (ev.bib !== undefined ? byBib.get(ev.bib) : undefined) ??
        (ev.tag ? byTag.get(ev.tag) : undefined) ??
        byStartNs.get(nsBig) ??
        null;
      const plannedStartNs = matchedAth
        ? resolveStartNs(race, { ...matchedAth, start: undefined }).startNs
        : null;
      const cls = classifyDebugEvent({
        event: ev,
        nsBig,
        window: raceWindow,
        athlete: matchedAth,
        athleteStartNs: plannedStartNs,
        athleteFinishNs: null,
        stationRole: "start",
      });
      rows.push({
        id: ev.id,
        isNew,
        level: cls.level,
        phase: cls.phase,
        timeText: clock,
        serial: dev || ev.src,
        code,
        stationName: st?.name ?? ev.src,
        seq,
        eventIdLabel: shortEventId(ev),
        chip: ev.tag ?? "",
        athlete: matchedAth,
        used: cls.used,
        deltaMs: cls.deltaMs,
        ...(ev.src === "gate"
          ? { gateChannel: { gate: "start" as const, state: "trigger" as const } }
          : {}),
        rawRef: ev.raw,
        event: ev,
      });
      continue;
    }

    if (ev.op === "gate") {
      const dev = signalDevice(ev) ?? "";
      const st = resolveStationInfo(race, dev);
      const { code, seq } = extractEmitColumns(ev);
      const matchedAth = byStartNs.get(nsBig) ?? null;
      const plannedStartNs = matchedAth
        ? resolveStartNs(race, { ...matchedAth, start: undefined }).startNs
        : null;
      const cls = classifyDebugEvent({
        event: ev,
        nsBig,
        window: raceWindow,
        athlete: matchedAth,
        athleteStartNs: plannedStartNs,
        athleteFinishNs: null,
        stationRole: st.role,
      });
      rows.push({
        id: ev.id,
        isNew,
        level: cls.level,
        phase: cls.phase,
        timeText: clock,
        serial: dev,
        code,
        stationName: st.name,
        seq,
        eventIdLabel: shortEventId(ev),
        chip: "",
        athlete: matchedAth,
        used: cls.used,
        deltaMs: cls.deltaMs,
        gateChannel: resolveGateChannel(ev),
        rawRef: ev.raw,
        event: ev,
      });
      continue;
    }

    if (ev.op === "pass") {
      const ath = (ev.athleteId ? byId.get(ev.athleteId) : undefined) ??
        (ev.bib !== undefined ? byBib.get(ev.bib) : undefined) ??
        (ev.tag ? byTag.get(ev.tag) : undefined) ??
        null;
      const dev = signalDevice(ev);
      const st = resolveStationInfo(race, dev, ev.station);
      const { code, seq } = extractEmitColumns(ev);
      const athleteStartNs = ath ? resolveStartNs(race, ath).startNs : null;
      const athleteFinishNs = ath ? byFinishNs.get(ath.id) ?? null : null;
      const cls = classifyDebugEvent({
        event: ev,
        nsBig,
        window: raceWindow,
        athlete: ath,
        athleteStartNs,
        athleteFinishNs,
        stationRole: st.role,
      });

      rows.push({
        id: ev.id,
        isNew,
        level: cls.level,
        phase: cls.phase,
        timeText: clock,
        serial: dev ?? ev.station ?? ev.src,
        code,
        stationName: st.name,
        seq,
        eventIdLabel: shortEventId(ev),
        chip: ev.tag ?? "",
        athlete: ath,
        used: cls.used,
        deltaMs: cls.deltaMs,
        rawRef: ev.raw,
        event: ev,
      });
      continue;
    }

    if (ev.op === "raw") {
      const dev = signalDevice(ev);
      const st = dev ? resolveStationInfo(race, dev) : null;
      const ath = ev.tag ? byTag.get(ev.tag) ?? null : null;
      const { code, seq } = extractEmitColumns(ev);
      const cls = classifyDebugEvent({
        event: ev,
        nsBig,
        window: raceWindow,
        athlete: ath,
        athleteStartNs: null,
        athleteFinishNs: null,
        stationRole: st?.role ?? "",
      });
      rows.push({
        id: ev.id,
        isNew,
        level: cls.level,
        phase: cls.phase,
        timeText: clock,
        serial: dev ?? "",
        code,
        stationName: st?.name ?? "",
        seq,
        eventIdLabel: shortEventId(ev),
        chip: ev.tag ?? "",
        athlete: ath,
        used: cls.used,
        deltaMs: cls.deltaMs,
        rawRef: ev.raw,
        event: ev,
      });
      continue;
    }

    const athId = "athleteId" in ev ? ev.athleteId : undefined;
    const ath = athId ? byId.get(athId) ?? null : null;
    const cls = classifyDebugEvent({
      event: ev,
      nsBig,
      window: raceWindow,
      athlete: ath,
      athleteStartNs: null,
      athleteFinishNs: null,
      stationRole: "",
    });
    rows.push({
      id: ev.id,
      isNew,
      level: cls.level,
      phase: cls.phase,
      timeText: clock,
      serial: ev.src,
      code: "",
      stationName: ev.op,
      seq: "",
      eventIdLabel: shortEventId(ev),
      chip: "",
      athlete: ath,
      used: cls.used,
      deltaMs: cls.deltaMs,
      rawRef: ev.raw,
      event: ev,
    });
  }

  return rows;
};

@customElement("t0-debug-details")
class T0DebugDetails extends LitElement {
  @property({ attribute: false })
  accessor row!: DebugRowItem;

  @property({ type: String })
  accessor lang = "nb";

  @property({ type: Boolean })
  accessor open = false;

  @property({ type: Number })
  accessor rawVersion = 0;

  @property({ attribute: false })
  accessor resolveRaw!: (
    row: DebugRowItem,
  ) => { line: string | null; loading: boolean };

  override createRenderRoot() {
    return this;
  }

  override render() {
    void this.rawVersion;
    const row = this.row;
    if (!row) return null;
    const ath = row.athlete;
    const gateSummary = row.gateChannel
      ? describeGateChannel(row.gateChannel)
      : "";
    const rawInfo = this.open || (!ath && !gateSummary)
      ? this.resolveRaw(row)
      : { line: null, loading: false };
    const highlights = !ath ? emitHighlights(row, rawInfo.line) : [];

    let panel = null;
    if (this.open) {
      const rawDisplay = rawInfo.line ??
        (rawInfo.loading ? "…" : JSON.stringify(row.event));
      panel = html`
        <div class="t0-debug-panel">
          <code class="t0-debug-raw-code">${rawDisplay}</code>
        </div>
      `;
    }

    const rawReason = row.event.op === "raw" ? row.event.reason : undefined;

    return html`
      <details
        class="t0-debug-details"
        ?open="${this.open}"
        @toggle="${(e: Event) => {
          const nextOpen = (e.currentTarget as HTMLDetailsElement).open;
          if (nextOpen === this.open) return;
          this.open = nextOpen;
          this.dispatchEvent(
            new CustomEvent("t0-debug-toggle", {
              detail: { id: row.id, open: nextOpen, rawRef: row.rawRef },
              bubbles: true,
            }),
          );
        }}"
      >
        <summary class="t0-debug-summary">
          ${ath
            ? html`
              <span>
                ${ath.bib !== undefined
                  ? html`<span class="t0-bib-badge mono" title="${t("athlete.bib", this.lang)} ${ath.bib}">${ath.bib}</span> `
                  : null}${ath.gn} ${ath.fn}
                <span class="text-muted-foreground">(${ath.cat})</span>
                ${gateSummary
                  ? html`<span class="text-muted-foreground"> · ${gateSummary}</span>`
                  : rawReason
                  ? html`<span class="text-muted-foreground"> · ${rawReason}</span>`
                  : null}
              </span>
            `
            : gateSummary
            ? html`<span class="text-muted-foreground">${gateSummary}${highlights.length > 0 ? ` · ${highlights.join(" · ")}` : ""}</span>`
            : html`<span class="text-muted-foreground">${highlights.join(" · ") || row.event.id}</span>`}
        </summary>
        ${panel}
      </details>
    `;
  }
}

@customElement("t0-debug")
export class T0Debug extends LitElement {
  @consume({ context, subscribe: true })
  @state()
  accessor context!: T0AppContext;

  @consume({ context: raceContext, subscribe: true })
  @state()
  accessor race!: T0RaceContext;

  #boundMachine: RaceStateMachine | null = null;
  #unsub: (() => void) | null = null;
  #lastVersion = -1;
  #seenIds = new Set<string>();
  #openIds = new Set<string>();
  #rawChunkCache = new Map<string, string[]>();
  #rawChunkInFlight = new Set<string>();
  #resolveRawBound = (row: DebugRowItem) => this.#resolveRawLine(row);

  @state()
  accessor #rows: DebugRowItem[] = [];

  @state()
  accessor #paused = false;

  @state()
  accessor #query = "";

  @state()
  accessor #logLevel: DebugLogLevel = "info";

  @state()
  accessor #phaseFilter = "";

  @state()
  accessor #chipFilter = "";

  @state()
  accessor #rawVersion = 0;

  @state()
  accessor #sortKey: DebugSortKey = "clock";

  @state()
  accessor #sortDir: "asc" | "desc" = "desc";

  #toggleSort(key: DebugSortKey) {
    if (this.#sortKey === key) {
      this.#sortDir = this.#sortDir === "asc" ? "desc" : "asc";
    } else {
      this.#sortKey = key;
      this.#sortDir = key === "clock" ? "desc" : "asc";
    }
  }

  get #filtersOpen(): boolean {
    return this.race?.filters?.filtersOpen ?? true;
  }
  set #filtersOpen(filtersOpen: boolean) {
    this.race?.updateFilters?.({ filtersOpen });
  }

  override createRenderRoot() {
    return this;
  }

  #syncFromMachine(machine: RaceStateMachine) {
    if (this.#paused && this.#rows.length > 0) return;
    if (this.#lastVersion === machine.version && this.#rows.length > 0) return;
    const markNew = this.#seenIds.size > 0 && machine.phase === "live";
    const rows = buildDebugRows(
      this.race as Race,
      machine,
      this.#seenIds,
      markNew,
    );
    for (const r of rows) {
      const isFirstSeen = !this.#seenIds.has(r.id);
      this.#seenIds.add(r.id);
      if (isFirstSeen && shouldExpandByDefault(r)) {
        this.#openIds.add(r.id);
        if (r.rawRef) {
          this.#ensureRawChunkLoaded(r.rawRef);
        }
      }
    }
    this.#rows = rows;
    this.#lastVersion = machine.version;
  }

  #bindMachine(machine: RaceStateMachine) {
    if (this.#boundMachine === machine) {
      this.#syncFromMachine(machine);
      return;
    }
    this.#unsub?.();
    this.#boundMachine = machine;
    this.#lastVersion = -1;
    this.#seenIds.clear();
    this.#openIds.clear();
    this.#rawChunkCache.clear();
    this.#rawChunkInFlight.clear();
    this.#chipFilter = "";
    this.#syncFromMachine(machine);
    this.#unsub = machine.subscribe(() => {
      if (this.#boundMachine === machine) {
        this.#syncFromMachine(machine);
      }
    });
  }

  override willUpdate(_p: PropertyValueMap<this>) {
    const machine = this.race?.machine;
    if (machine) {
      this.#bindMachine(machine);
    }
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.#unsub?.();
    this.#unsub = null;
    this.#boundMachine = null;
  }

  #ensureRawChunkLoaded(rawRef: string) {
    const match = rawRef.match(/^raw\/emit\/([\w.-]+)#L(\d+)$/);
    if (!match || !this.race?.id) return;
    const [, chunkName] = match;
    if (
      this.#rawChunkCache.has(chunkName) ||
      this.#rawChunkInFlight.has(chunkName)
    ) {
      return;
    }
    this.#rawChunkInFlight.add(chunkName);
    const raceId = this.race.id;
    void fetchT0(`/race/${raceId}/raw/emit/${chunkName}`)
      .then((res) => (res.ok ? res.text() : ""))
      .then((text) => {
        this.#rawChunkCache.set(chunkName, text ? text.split("\n") : []);
        this.#rawVersion++;
      })
      .catch(() => {
        this.#rawChunkCache.set(chunkName, []);
      })
      .finally(() => {
        this.#rawChunkInFlight.delete(chunkName);
      });
  }

  #resolveRawLine(row: DebugRowItem): { line: string | null; loading: boolean } {
    if (row.rawRef) {
      if (!isLegacyRawChunkRef(row.rawRef)) {
        return { line: row.rawRef, loading: false };
      }
      const match = row.rawRef.match(/^raw\/emit\/([\w.-]+)#L(\d+)$/);
      if (match) {
        const [, chunkName, lineStr] = match;
        const lines = this.#rawChunkCache.get(chunkName);
        if (lines) {
          const line = lines[Number(lineStr) - 1]?.trim();
          return { line: line || null, loading: false };
        }
        return { line: null, loading: this.#rawChunkInFlight.has(chunkName) };
      }
    }
    return { line: null, loading: false };
  }

  override render() {
    // Reference #rawVersion so Lit re-renders when lazy raw chunk text arrives
    void this.#rawVersion;

    const machine = this.race?.machine;
    const isLive = machine?.phase === "live";
    const isConnected = machine?.connected ?? false;
    const q = this.#query.trim().toLowerCase();

    const visible = this.#rows.filter((row) => {
      if (!meetsLogLevel(row.level, this.#logLevel)) {
        return false;
      }
      if (this.#phaseFilter && row.phase !== this.#phaseFilter) {
        return false;
      }
      if (this.#chipFilter && row.chip !== this.#chipFilter) {
        return false;
      }
      if (!q) return true;
      const hay = [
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
      return hay.includes(q);
    });

    if (this.#sortKey !== "clock" || this.#sortDir !== "desc") {
      visible.sort((a, b) =>
        compareDebugRows(a, b, this.#sortKey, this.#sortDir)
      );
    }

    const renderSortTh = (
      key: DebugSortKey,
      label: string,
      opts?: { num?: boolean; grow?: boolean; title?: string },
    ) => {
      const active = this.#sortKey === key;
      const ariaSort = active
        ? (this.#sortDir === "asc" ? "ascending" : "descending")
        : "none";
      const cls = [
        opts?.num ? "t0-col-num" : "",
        opts?.grow ? "t0-col-grow" : "",
      ].filter(Boolean).join(" ");
      return html`
        <th
          class="${cls}"
          aria-sort="${ariaSort}"
          title="${opts?.title ?? ""}"
        >
          <button
            type="button"
            class="t0-th-sort ${opts?.num ? "t0-th-sort-num" : ""} ${active ? "t0-th-sort-active" : ""}"
            @click="${() => this.#toggleSort(key)}"
          >
            <span>${label}</span>
            <span class="t0-th-sort-ind" aria-hidden="true">${active ? (this.#sortDir === "asc" ? "↑" : "↓") : "↕"}</span>
          </button>
        </th>
      `;
    };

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
    for (const r of this.#rows) {
      levelCounts[r.level]++;
      if (r.phase === "before") counts.before++;
      if (r.phase === "after") counts.after++;
      if (!meetsLogLevel(r.level, this.#logLevel)) continue;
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

    const togglePhase = (phase: string) => {
      const next = this.#phaseFilter === phase ? "" : phase;
      this.#phaseFilter = next;
      if ((next === "before" || next === "after") && this.#logLevel !== "debug") {
        this.#logLevel = "debug";
      }
      if (next !== "unknown-chip") {
        this.#chipFilter = "";
      }
    };

    const lang = this.context?.lang ?? "nb";
    const liveLabel = !isConnected
      ? t("debug.connecting", lang)
      : this.#paused
      ? t("debug.paused", lang)
      : t("debug.live", lang);
    const liveDotColor = !isConnected
      ? "var(--muted-foreground)"
      : this.#paused
      ? "var(--color-warn)"
      : "var(--color-live)";

    const activeFilters: string[] = [];
    if (this.#logLevel !== "info") {
      activeFilters.push(`${t("debug.colLevel", lang)}: ${this.#logLevel}`);
    }
    if (this.#phaseFilter === "before") {
      activeFilters.push(t("debug.before", lang));
    } else if (this.#phaseFilter === "after") {
      activeFilters.push(t("debug.after", lang));
    } else if (this.#phaseFilter === "start") {
      activeFilters.push("start");
    } else if (this.#phaseFilter === "unknown-chip") {
      activeFilters.push(t("debug.unknownChip", lang));
    } else if (this.#phaseFilter === "gate") {
      activeFilters.push(t("debug.gate", lang));
    } else if (this.#phaseFilter === "pass") {
      activeFilters.push(t("debug.pass", lang));
    } else if (this.#phaseFilter === "finish") {
      activeFilters.push(t("debug.finish", lang));
    } else if (this.#phaseFilter === "invalid") {
      activeFilters.push("invalid");
    }
    if (this.#chipFilter) {
      activeFilters.push(`#${this.#chipFilter}`);
    }

    return html`
      ${raceSearchBox({
        query: this.#query,
        placeholder: t("debug.filterPlaceholder", lang),
        activeFilters,
        filtersOpen: this.#filtersOpen,
        lang,
        onInput: (v) => {
          this.#query = v;
        },
        onClear: () => {
          this.#query = "";
        },
        onToggleFilters: () => {
          this.#filtersOpen = !this.#filtersOpen;
        },
      })}

      <div style="display: grid; gap: 0.65rem; margin-top: 0.55rem;">
        ${this.#filtersOpen
          ? html`
            <div
              class="t0-debug-pills mono"
              role="group"
              aria-label="${t("debug.colLevel", lang)}"
            >
              ${DEBUG_LOG_LEVELS.map((lvl) => {
                const pressed = this.#logLevel === lvl;
                return html`
                  <button
                    type="button"
                    class="t0-chip"
                    aria-pressed="${pressed}"
                    title="${t("debug.colLevel", lang)} ≥ ${lvl}"
                    @click="${() => {
                      this.#logLevel = lvl;
                      if (
                        lvl !== "debug" &&
                        (this.#phaseFilter === "before" ||
                          this.#phaseFilter === "after")
                      ) {
                        this.#phaseFilter = "";
                      }
                    }}"
                  >
                    <span style="${levelBadgeStyle(lvl)}">${lvl}</span>
                    <span class="text-muted-foreground">${levelCounts[lvl]}</span>
                    ${chipCheck(pressed)}
                  </button>
                `;
              })}
            </div>

            <div class="t0-debug-pills mono">
              ${isLive
                ? html`
                  <button
                    type="button"
                    class="t0-chip"
                    aria-pressed="${isConnected && !this.#paused}"
                    title="${this.#paused ? t("debug.clickToResume", lang) : t("debug.clickToPause", lang)}"
                    @click="${() => {
                      this.#paused = !this.#paused;
                      if (!this.#paused && machine) {
                        this.#lastVersion = -1;
                        this.#syncFromMachine(machine);
                      }
                    }}"
                  >
                    <span style="color: ${liveDotColor};">${isConnected ? "●" : "○"}</span>
                    <span>${liveLabel}</span>
                  </button>
                `
                : null}

              <button
                type="button"
                class="t0-chip"
                aria-pressed="${this.#phaseFilter === ""}"
                @click="${() => {
                  this.#phaseFilter = "";
                  this.#chipFilter = "";
                }}"
              >
                <span>${counts.total}</span>
                <span class="text-muted-foreground">${t("debug.events", lang)}</span>
              </button>

              ${counts.before > 0 || this.#phaseFilter === "before"
                ? html`
                  <button
                    type="button"
                    class="t0-chip"
                    aria-pressed="${this.#phaseFilter === "before"}"
                    @click="${() => togglePhase("before")}"
                  >
                    <span style="${phaseBadgeStyle("before")}">${counts.before}</span>
                    <span>${t("debug.before", lang)}</span>
                  </button>
                `
                : null}

              ${counts.after > 0 || this.#phaseFilter === "after"
                ? html`
                  <button
                    type="button"
                    class="t0-chip"
                    aria-pressed="${this.#phaseFilter === "after"}"
                    @click="${() => togglePhase("after")}"
                  >
                    <span style="${phaseBadgeStyle("after")}">${counts.after}</span>
                    <span>${t("debug.after", lang)}</span>
                  </button>
                `
                : null}

              ${counts.unknown > 0 || this.#phaseFilter === "unknown-chip"
                ? html`
                  <button
                    type="button"
                    class="t0-chip"
                    aria-pressed="${this.#phaseFilter === "unknown-chip"}"
                    @click="${() => togglePhase("unknown-chip")}"
                  >
                    <span style="${phaseBadgeStyle("unknown-chip")}">${counts.unknown}</span>
                    <span>${t("debug.unknownChip", lang)}</span>
                  </button>
                `
                : null}

              ${counts.start > 0 || this.#phaseFilter === "start"
                ? html`
                  <button
                    type="button"
                    class="t0-chip"
                    aria-pressed="${this.#phaseFilter === "start"}"
                    @click="${() => togglePhase("start")}"
                  >
                    <span style="${phaseBadgeStyle("start")}">${counts.start}</span>
                    <span>start</span>
                  </button>
                `
                : null}

              ${counts.gate > 0 || this.#phaseFilter === "gate"
                ? html`
                  <button
                    type="button"
                    class="t0-chip"
                    aria-pressed="${this.#phaseFilter === "gate"}"
                    @click="${() => togglePhase("gate")}"
                  >
                    <span style="${phaseBadgeStyle("gate")}">${counts.gate}</span>
                    <span>${t("debug.gate", lang)}</span>
                  </button>
                `
                : null}

              ${counts.pass > 0 || this.#phaseFilter === "pass"
                ? html`
                  <button
                    type="button"
                    class="t0-chip"
                    aria-pressed="${this.#phaseFilter === "pass"}"
                    @click="${() => togglePhase("pass")}"
                  >
                    <span>${counts.pass}</span>
                    <span>${t("debug.pass", lang)}</span>
                  </button>
                `
                : null}

              ${counts.finish > 0 || this.#phaseFilter === "finish"
                ? html`
                  <button
                    type="button"
                    class="t0-chip"
                    aria-pressed="${this.#phaseFilter === "finish"}"
                    @click="${() => togglePhase("finish")}"
                  >
                    <span style="${phaseBadgeStyle("finish")}">${counts.finish}</span>
                    <span>${t("debug.finish", lang)}</span>
                  </button>
                `
                : null}

              ${counts.invalid > 0 || this.#phaseFilter === "invalid"
                ? html`
                  <button
                    type="button"
                    class="t0-chip"
                    aria-pressed="${this.#phaseFilter === "invalid"}"
                    @click="${() => togglePhase("invalid")}"
                  >
                    <span style="${phaseBadgeStyle("invalid")}">${counts.invalid}</span>
                    <span>invalid</span>
                  </button>
                `
                : null}
            </div>

            ${this.#phaseFilter === "unknown-chip" && unknownChips.length > 0
              ? html`
                <div
                  class="t0-debug-pills mono"
                  role="group"
                  aria-label="${t("debug.colChip", lang)}"
                >
                  ${unknownChips.map(([chip, count]) => {
                    const pressed = this.#chipFilter === chip;
                    return html`
                      <button
                        type="button"
                        class="t0-chip"
                        aria-pressed="${pressed}"
                        @click="${() => {
                          this.#chipFilter = pressed ? "" : chip;
                        }}"
                      >
                        <span>${chip}</span>
                        <span class="text-muted-foreground">${count}</span>
                        ${chipCheck(pressed)}
                      </button>
                    `;
                  })}
                </div>
              `
              : null}
          `
          : null}

        <div class="t0-table-wrap">
          <table
            class="t0-table t0-debug-table mono text-xs"
            @t0-debug-toggle="${(
              e: CustomEvent<{ id: string; open: boolean; rawRef?: string }>,
            ) => {
              const { id, open, rawRef } = e.detail;
              if (open) {
                this.#openIds.add(id);
                if (rawRef) this.#ensureRawChunkLoaded(rawRef);
              } else {
                this.#openIds.delete(id);
              }
            }}"
          >
            <colgroup>
              <col class="t0-debug-col-clock" />
              <col class="t0-debug-col-level" />
              <col class="t0-debug-col-seq" />
              <col class="t0-debug-col-chip" />
              <col class="t0-debug-col-phase" />
              <col class="t0-debug-col-serial" />
              <col class="t0-debug-col-code" />
              <col class="t0-debug-col-id" />
              <col class="t0-debug-col-details" />
              <col class="t0-debug-col-delta" />
            </colgroup>
            <thead>
              <tr>
                ${renderSortTh("clock", t("debug.colClock", lang))}
                ${renderSortTh("level", t("debug.colLevel", lang))}
                ${renderSortTh("seq", "#", { num: true, title: "Emit unit sequence (M)" })}
                ${renderSortTh("chip", t("debug.colChip", lang), { num: true })}
                ${renderSortTh("phase", t("debug.colPhase", lang))}
                ${renderSortTh("serial", "Serial", { title: "Emit unit serial (Y)" })}
                ${renderSortTh("code", "Code", { num: true, title: "Emit post code (C)" })}
                ${renderSortTh("id", "ID", { num: true, title: "Event ID (!)" })}
                ${renderSortTh("details", t("athlete.details", lang), { grow: true })}
                ${renderSortTh("delta", `Δ ${t("debug.colDelta", lang)}`, { num: true })}
              </tr>
            </thead>
            <tbody>
              ${repeat(visible, (row) => row.id, (row) => {
                const isOpen = this.#openIds.has(row.id);
                return html`
                  <tr class="t0-table-row t0-debug-row ${row.isNew ? "t0-debug-row-new" : ""}">
                    <td class="t0-col-nowrap" style="font-variant-numeric: tabular-nums;">
                      ${row.timeText}
                    </td>
                    <td class="t0-col-nowrap" style="font-weight: 600; ${levelBadgeStyle(row.level)}">
                      ${row.level}
                    </td>
                    <td class="t0-col-num t0-col-nowrap text-muted-foreground" style="font-variant-numeric: tabular-nums;">
                      ${row.seq}
                    </td>
                    <td class="t0-col-num t0-col-nowrap" style="font-variant-numeric: tabular-nums;">
                      ${row.chip}
                    </td>
                    <td class="t0-col-nowrap" style="font-weight: 600; ${phaseBadgeStyle(row.phase)}">
                      ${row.phase}
                    </td>
                    <td class="t0-col-nowrap text-muted-foreground t0-debug-cell-clip" style="font-variant-numeric: tabular-nums;" title="${row.stationName || row.serial}">
                      ${row.serial}
                    </td>
                    <td class="t0-col-num t0-col-nowrap text-muted-foreground" style="font-variant-numeric: tabular-nums;" title="${row.stationName}">
                      ${row.code}
                    </td>
                    <td class="t0-col-num t0-col-nowrap text-muted-foreground" style="font-variant-numeric: tabular-nums;" title="${row.id}">
                      ${row.eventIdLabel}
                    </td>
                    <td class="t0-col-grow">
                      <t0-debug-details
                        .row="${row}"
                        .lang="${lang}"
                        .open="${isOpen}"
                        .rawVersion="${isOpen ? this.#rawVersion : 0}"
                        .resolveRaw="${this.#resolveRawBound}"
                      ></t0-debug-details>
                    </td>
                    <td class="t0-col-num t0-col-nowrap" style="font-variant-numeric: tabular-nums;">
                      ${formatDelta(row.deltaMs, row.used)}
                    </td>
                  </tr>
                `;
              })}
            </tbody>
          </table>
        </div>
      </div>
    `;
  }
}
