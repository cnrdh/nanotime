import { html, LitElement, type PropertyValueMap } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { ref } from "lit/directives/ref.js";
import {
  VirtualizerController,
  defaultRangeExtractor,
  type Range,
} from "@tanstack/lit-virtual";
import {
  DebugView,
  describeGateChannel,
  type DebugRowItem,
  type DebugSortKey,
} from "../helpers/debug_view.ts";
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
  isLegacyRawChunkRef,
  resolveGateChannel,
  signalTimer,
  stringifyTimeSignal,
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
  DEBUG_LOG_LEVELS,
  type DebugLogLevel,
  type DebugPhase,
  resolveRaceWindowNs,
} from "../timing/debug_classify.ts";

const shortEventId = (ev: TimeSignalEvent): string => {
  const m = ev.id.match(/^emit:[^:]+:(\d+)$/);
  if (m) return m[1];
  const mLegacy = ev.id.match(/^emit:(\d+)$/);
  if (mLegacy) return mLegacy[1];
  return ev.id.length > 10 ? ev.id.slice(-8) : ev.id;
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

const hasExpandableDebugDetails = (
  row: DebugRowItem,
  rawLine: string | null,
): boolean => {
  if (rawLine || row.rawRef) return true;
  const ev = row.event;
  if (ev.note || ev.by) return true;
  switch (ev.op) {
    case "raw":
    case "tag":
    case "flag":
    case "void":
      return true;
    case "pass":
      return Boolean(ev.station && ev.timer && ev.station !== ev.timer);
    default:
      return false;
  }
};

const shouldExpandByDefault = (row: DebugRowItem): boolean =>
  (row.level === "error" || row.level === "warn") &&
  hasExpandableDebugDetails(row, null);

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
    const nsBig = ev.ns;
    const clock = clockFromNs(nsBig, tz);

    if (ev.op === "start") {
      const timer = signalTimer(ev) ?? "";
      const st = timer ? resolveStationInfo(race, timer) : null;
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
        serial: timer || ev.src,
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
      const timer = signalTimer(ev) ?? "";
      const st = resolveStationInfo(race, timer);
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
        serial: timer,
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
      const timer = signalTimer(ev);
      const st = resolveStationInfo(race, timer, ev.station);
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
        serial: timer ?? ev.station ?? ev.src,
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
      const timer = signalTimer(ev);
      const st = timer ? resolveStationInfo(race, timer) : null;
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
        serial: timer ?? "",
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

  flushForPrint() { this.performUpdate(); }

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
    const expandable = hasExpandableDebugDetails(row, rawInfo.line);
    const rawReason = row.event.op === "raw" ? row.event.reason : undefined;

    const summaryContent = ath
      ? html`
        <span>
          ${ath.bib !== undefined
            ? html`<span class="t0-bib-badge mono" title="${t("athlete.bib", this.lang)} ${ath.bib}">${ath.bib}</span> `
            : null}${ath.gn} ${ath.fn}
          <span class="text-muted-foreground">(${ath.cat})</span>
          ${gateSummary
            ? html`<span class="text-muted-foreground"> ${gateSummary}</span>`
            : rawReason
            ? html`<span class="text-muted-foreground"> ${rawReason}</span>`
            : null}
        </span>
      `
      : gateSummary
      ? html`<span class="text-muted-foreground">${gateSummary}${highlights.length > 0 ? ` ${highlights.join(" ")}` : ""}</span>`
      : html`<span class="text-muted-foreground">${highlights.join(" ") || row.event.id}</span>`;

    if (!expandable) {
      return html`<div class="t0-debug-summary-plain">${summaryContent}</div>`;
    }

    let panel = null;
    if (this.open) {
      const rawDisplay = rawInfo.line ??
        (rawInfo.loading ? "…" : stringifyTimeSignal(row.event));
      panel = html`
        <div class="t0-debug-panel">
          <code class="t0-debug-raw-code">${rawDisplay}</code>
        </div>
      `;
    }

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
        <summary class="t0-debug-summary">${summaryContent}</summary>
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

  #view = new DebugView();
  #visible: DebugRowItem[] = [];
  #filterKey = "";
  #focusedId: string | null = null;
  #focusedIndex = -1;
  #rowGap = 3.52;
  #measureRows = false;
  #printing = false;
  #printScroll = 0;
  #restoreScroll: number | null = null;
  #printMql: MediaQueryList | null = null;
  #resizeObserver: ResizeObserver | null = null;
  #observedTable: HTMLTableElement | null = null;
  #lastWidth = 0;
  #layoutFrame = 0;
  #viewport = new VirtualizerController<HTMLElement, HTMLTableRowElement, string>(this, {
    count: 0,
    getScrollElement: () => this.closest<HTMLElement>(".t0-race-sheet-body"),
    estimateSize: () => 36,
    overscan: 20,
    gap: this.#rowGap,
    // Preserve fractional row heights so table spacing stays aligned while scrolling.
    measureElement: (row, entry) => entry?.borderBoxSize?.[0]?.blockSize ?? row.getBoundingClientRect().height,
    // The global page style enables smooth scroll; measurement corrections must be instant.
    scrollToFn: (top, { adjustments = 0, behavior }, instance) => instance.scrollElement?.scrollTo({
      top: top + adjustments,
      behavior: behavior === "smooth" ? "smooth" : "instant",
    }),
    rangeExtractor: range => this.#rangeWithFocus(range),
  });

  #rangeWithFocus(range: Range): number[] {
    const indexes = defaultRangeExtractor(range);
    if (this.#focusedIndex >= 0 && !indexes.includes(this.#focusedIndex)) {
      indexes.push(this.#focusedIndex);
      indexes.sort((a, b) => a - b);
    }
    return indexes;
  }

  #measureRow = (element?: Element) => {
    if (!this.#printing) this.#viewport.getVirtualizer().measureElement((element as HTMLTableRowElement | undefined) ?? null);
  };

  #scheduleLayout = () => {
    if (!this.#layoutFrame) this.#layoutFrame = requestAnimationFrame(() => {
      this.#layoutFrame = 0;
      if (this.isConnected) this.#updateLayout();
    });
  };

  #updateLayout() {
    const table = this.querySelector<HTMLTableElement>(".t0-debug-table");
    const head = table?.tHead;
    if (!table || !head || this.#printing) return;
    const headRect = head.getBoundingClientRect();
    const firstRow = table.tBodies[0]?.rows[0];
    // Native tables may round CSS border-spacing, so use the actual gap.
    const gap = firstRow
      ? firstRow.getBoundingClientRect().top - headRect.bottom
      : Number.parseFloat(getComputedStyle(table).borderSpacing.split(" ").at(-1)!) || 0;
    const width = table.getBoundingClientRect().width;
    const scrollElement = this.#viewport.getVirtualizer().scrollElement;
    const margin = headRect.bottom - (scrollElement?.getBoundingClientRect().top ?? 0)
      + (scrollElement?.scrollTop ?? 0) + gap;
    if (this.#observedTable !== table) {
      this.#resizeObserver?.disconnect();
      this.#resizeObserver = new ResizeObserver(this.#scheduleLayout);
      this.#resizeObserver.observe(table);
      this.#resizeObserver.observe(head);
      this.#observedTable = table;
    }
    this.#rowGap = gap;
    const virtualizer = this.#viewport.getVirtualizer();
    this.#viewport.setOptions({ scrollMargin: margin, gap });
    if (this.#lastWidth && Math.abs(width - this.#lastWidth) > 1) virtualizer.measure();
    this.#lastWidth = width;
  }

  #handleFocus = () => {
    const row = (document.activeElement as Element | null)?.closest<HTMLTableRowElement>("tr[data-event-id]");
    const id = row && this.contains(row) ? row.dataset.eventId! : null;
    if (id === this.#focusedId) return;
    this.#focusedId = id;
    this.#focusedIndex = id ? this.#visible.findIndex(r => r.id === id) : -1;
    // A new extractor reference invalidates the cached virtual range.
    this.#viewport.setOptions({ rangeExtractor: range => this.#rangeWithFocus(range) });
    this.requestUpdate();
  };

  #beforePrint = () => {
    if (this.#printing) return;
    this.#printScroll = this.#viewport.getVirtualizer().scrollElement?.scrollTop ?? 0;
    // Disabling the virtualizer clears its measurements; restore them after printing.
    this.#viewport.setOptions({
      initialMeasurementsCache: this.#viewport.getVirtualizer().takeSnapshot(),
    });
    this.#printing = true;
    this.requestUpdate();
    this.performUpdate();
    for (const details of this.querySelectorAll<T0DebugDetails>("t0-debug-details")) details.flushForPrint();
  };

  #afterPrint = () => {
    if (!this.#printing) return;
    this.#printing = false;
    this.#restoreScroll = this.#printScroll;
    this.requestUpdate();
  };

  #printChanged = (event: MediaQueryListEvent) => {
    if (event.matches) this.#beforePrint();
    else this.#afterPrint();
  };

  override connectedCallback() {
    super.connectedCallback();
    window.addEventListener("beforeprint", this.#beforePrint);
    window.addEventListener("afterprint", this.#afterPrint);
    window.addEventListener("resize", this.#scheduleLayout);
    document.addEventListener("focusin", this.#handleFocus);
    document.addEventListener("focusout", this.#handleFocus);
    this.#printMql = window.matchMedia("print");
    this.#printMql.addEventListener("change", this.#printChanged);
  }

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
    if (this.#lastVersion === machine.version) return;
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
    if (machine) this.#bindMachine(machine);
    const filters = {
      query: this.#query, level: this.#logLevel, phase: this.#phaseFilter,
      chip: this.#chipFilter, sortKey: this.#sortKey, sortDir: this.#sortDir,
    };
    const key = JSON.stringify(filters);
    const visible = this.#view.select(this.#rows, filters);
    if (visible !== this.#visible) {
      const virtualizer = this.#viewport.getVirtualizer();
      const reading = (virtualizer.scrollElement?.scrollTop ?? 0) > virtualizer.options.scrollMargin + 4;
      const changedFilters = key !== this.#filterKey;
      this.#visible = visible;
      this.#focusedIndex = this.#focusedId ? visible.findIndex(r => r.id === this.#focusedId) : -1;
      if (changedFilters && reading) this.#restoreScroll = 0;
      this.#filterKey = key;
      this.#viewport.setOptions({
        count: visible.length,
        rangeExtractor: range => this.#rangeWithFocus(range),
        getItemKey: index => visible[index].id,
        estimateSize: index => this.#openIds.has(visible[index].id) ? 84 : 36,
        // Preserve the current event on live prepends/rebuilds, but follow new events at the top.
        anchorTo: !changedFilters && reading ? "end" : "start",
      });
      this.#measureRows = true;
    }
    this.#viewport.setOptions({ enabled: !this.#printing });
  }

  override updated() {
    this.#updateLayout();
    if (this.#measureRows && !this.#printing) {
      this.#measureRows = false;
      for (const row of this.querySelectorAll<HTMLTableRowElement>("tr[data-index]")) this.#measureRow(row);
    }
    if (this.#restoreScroll !== null && !this.#printing) {
      const top = this.#restoreScroll;
      this.#restoreScroll = null;
      this.#viewport.getVirtualizer().scrollToOffset(top);
    }
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    window.removeEventListener("beforeprint", this.#beforePrint);
    window.removeEventListener("afterprint", this.#afterPrint);
    window.removeEventListener("resize", this.#scheduleLayout);
    document.removeEventListener("focusin", this.#handleFocus);
    document.removeEventListener("focusout", this.#handleFocus);
    this.#printMql?.removeEventListener("change", this.#printChanged);
    this.#resizeObserver?.disconnect();
    this.#resizeObserver = null;
    this.#observedTable = null;
    if (this.#layoutFrame) cancelAnimationFrame(this.#layoutFrame);
    this.#layoutFrame = 0;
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
    const machine = this.#boundMachine;
    void fetchT0(`/race/${raceId}/raw/emit/${chunkName}`)
      .then((res) => (res.ok ? res.text() : ""))
      .then((text) => {
        if (machine === this.#boundMachine) this.#rawChunkCache.set(chunkName, text ? text.split("\n") : []);
      })
      .catch(() => {
        if (machine === this.#boundMachine) this.#rawChunkCache.set(chunkName, []);
      })
      .finally(() => {
        if (machine !== this.#boundMachine) return;
        this.#rawChunkInFlight.delete(chunkName);
        this.#rawVersion++;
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
        this.#ensureRawChunkLoaded(row.rawRef);
        return { line: null, loading: this.#rawChunkInFlight.has(chunkName) };
      }
    }
    return { line: null, loading: false };
  }

  #spacer(height: number) {
    return height > 0.5 ? html`
      <tr class="t0-debug-spacer" aria-hidden="true" role="presentation">
        <td colspan="10" style="height: ${height}px;"></td>
      </tr>
    ` : null;
  }

  override render() {
    // Reference #rawVersion so Lit re-renders when lazy raw chunk text arrives
    void this.#rawVersion;

    const machine = this.race?.machine;
    const isLive = machine?.phase === "live";
    const isConnected = machine?.connected ?? false;
    const visible = this.#visible;
    const virtualizer = this.#viewport.getVirtualizer();
    const items = this.#printing
      ? visible.map((row, index) => ({ key: row.id, index, start: 0, end: 0 }))
      : virtualizer.getVirtualItems();
    const margin = virtualizer.options.scrollMargin;
    const totalSize = virtualizer.getTotalSize();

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

    const { levelCounts, counts, unknownChips } = this.#view.summarize(this.#rows, this.#logLevel);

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

        <div class="t0-table-wrap t0-debug-table-wrap">
          <table
            class="t0-table t0-debug-table mono text-xs"
            aria-rowcount="${visible.length + 1}"
            aria-colcount="10"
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
              ${repeat(items, item => item.key, (item, position) => {
                const row = visible[item.index];
                const isOpen = this.#openIds.has(row.id);
                const previousEnd = items[position - 1]?.end ?? margin - this.#rowGap;
                const padding = this.#printing ? 0 : item.start - previousEnd - this.#rowGap;
                return html`
                  ${this.#spacer(padding)}
                  <tr
                    class="t0-table-row t0-debug-row ${row.isNew ? "t0-debug-row-new" : ""}"
                    data-index="${item.index}"
                    data-event-id="${row.id}"
                    aria-rowindex="${item.index + 2}"
                    ${ref(this.#measureRow)}
                  >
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
                        .rawVersion="${this.#rawVersion}"
                        .resolveRaw="${this.#resolveRawBound}"
                      ></t0-debug-details>
                    </td>
                    <td class="t0-col-num t0-col-nowrap" style="font-variant-numeric: tabular-nums;">
                      ${formatDelta(row.deltaMs, row.used)}
                    </td>
                  </tr>
                `;
              })}
              ${this.#printing || !items.length ? null : this.#spacer(totalSize + margin - items.at(-1)!.end - this.#rowGap)}
            </tbody>
          </table>
        </div>
      </div>
    `;
  }
}
