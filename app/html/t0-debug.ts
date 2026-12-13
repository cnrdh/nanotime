import { html, LitElement, type PropertyValueMap } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { customElement, state } from "lit/decorators.js";
import { consume } from "@lit/context";
import {
  context,
  raceContext,
  type T0AppContext,
  type T0RaceContext,
} from "./context.ts";
import { apiUrl } from "../helpers/t0api.ts";
import { formatDurationHhMmSs } from "../helpers/duration.ts";
import { t } from "../helpers/language.ts";
import type { Starter } from "t0/server/types.ts";

interface DebugEventPayload {
  MessageType: string;
  debugPhase: "pre-start" | "pass" | "finish" | "unknown-chip" | "gate" | "raw";
  Id: number;
  UnitId: number;
  PostCode: number;
  IncidentNumber: number;
  TransponderNumber: number | null;
  IncidentTimeStamp: string;
  OriginalMessage: string;
  time: string;
  used: string | null;
  deltaMs: number | null;
  station: { id: string; name: string; role: string };
  athlete: Starter | null;
}

const formatDelta = (deltaMs: number | null, used: string | null): string => {
  if (used) return formatDurationHhMmSs(used, 1);
  if (deltaMs === null || !Number.isFinite(deltaMs)) return "—";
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

const phaseBadgeStyle = (phase: DebugEventPayload["debugPhase"]): string => {
  switch (phase) {
    case "pre-start":
      return "color: var(--color-warn);";
    case "unknown-chip":
      return "color: var(--color-error);";
    case "gate":
      return "color: var(--color-gate);";
    case "finish":
      return "color: var(--color-live);";
    default:
      return "color: var(--muted-foreground);";
  }
};

@customElement("t0-debug")
export class T0Debug extends LitElement {
  @consume({ context, subscribe: true })
  @state()
  accessor context!: T0AppContext;

  @consume({ context: raceContext, subscribe: true })
  @state()
  accessor race!: T0RaceContext;

  #src: EventSource | null = null;
  #received = new Set<string>();
  #buffer: { id: string; isNew: boolean; payload: DebugEventPayload }[] = [];
  #flushTimer: ReturnType<typeof setTimeout> | null = null;
  #initialBurstDone = false;
  #burstTimer: ReturnType<typeof setTimeout> | null = null;

  @state()
  accessor #events: { id: string; isNew: boolean; payload: DebugEventPayload }[] = [];

  @state()
  accessor #connected = false;

  @state()
  accessor #paused = false;

  @state()
  accessor #query = "";

  @state()
  accessor #phaseFilter = "";

  @state()
  accessor #expandedIds = new Set<string>();

  #toggleRaw(id: string) {
    const next = new Set(this.#expandedIds);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    this.#expandedIds = next;
  }

  override createRenderRoot() {
    return this;
  }

  override willUpdate(_p: PropertyValueMap<this>) {
    if (this.race?.id && !this.#src) {
      this.#connect();
    }
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    if (this.#flushTimer !== null) {
      clearTimeout(this.#flushTimer);
      this.#flushTimer = null;
    }
    if (this.#burstTimer !== null) {
      clearTimeout(this.#burstTimer);
      this.#burstTimer = null;
    }
    this.#src?.close();
    this.#src = null;
  }

  #scheduleFlush() {
    if (this.#flushTimer !== null) return;
    this.#flushTimer = setTimeout(() => {
      this.#flushTimer = null;
      if (this.#buffer.length > 0) {
        const batch = this.#buffer.reverse();
        this.#buffer = [];
        this.#events = [...batch, ...this.#events];
      }
    }, 50);
  }

  #connect() {
    this.#src?.close();
    if (this.#burstTimer !== null) {
      clearTimeout(this.#burstTimer);
      this.#burstTimer = null;
    }
    this.#received.clear();
    this.#buffer = [];
    this.#events = [];
    this.#initialBurstDone = false;

    const url = apiUrl(`/live/${this.race.id}?debug=1`);
    const src = new EventSource(url);
    this.#src = src;

    src.onopen = () => {
      this.#connected = true;
      if (this.#burstTimer === null) {
        this.#burstTimer = setTimeout(() => {
          this.#initialBurstDone = true;
          this.#burstTimer = null;
        }, 600);
      }
    };
    src.onerror = () => {
      this.#connected = false;
    };
    src.onmessage = ({ data, lastEventId }) => {
      const evId = lastEventId || `${Date.now()}-${Math.random()}`;
      if (this.#received.has(evId)) return;
      this.#received.add(evId);

      const payload = JSON.parse(data) as DebugEventPayload;
      if (!this.#paused) {
        this.#buffer.push({ id: evId, isNew: this.#initialBurstDone, payload });
        this.#scheduleFlush();
      }
    };
  }

  override render() {
    const q = this.#query.trim().toLowerCase();
    const visible = this.#events.filter(({ payload }) => {
      if (this.#phaseFilter && payload.debugPhase !== this.#phaseFilter) {
        return false;
      }
      if (!q) return true;
      const hay = [
        payload.debugPhase,
        payload.TransponderNumber,
        payload.UnitId,
        payload.PostCode,
        payload.station?.name,
        payload.athlete?.bib,
        payload.athlete?.gn,
        payload.athlete?.fn,
        payload.OriginalMessage,
      ]
        .filter((v) => v !== null && v !== undefined)
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });

    const counts = {
      total: this.#events.length,
      preStart: 0,
      unknown: 0,
      gate: 0,
      pass: 0,
      finish: 0,
    };
    for (const e of this.#events) {
      switch (e.payload.debugPhase) {
        case "pre-start":
          counts.preStart++;
          break;
        case "unknown-chip":
          counts.unknown++;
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
      }
    }

    const togglePhase = (phase: string) => {
      this.#phaseFilter = this.#phaseFilter === phase ? "" : phase;
    };

    const lang = this.context?.lang ?? "nb";
    const liveLabel = !this.#connected
      ? t("debug.connecting", lang)
      : this.#paused
      ? t("debug.paused", lang)
      : t("debug.live", lang);
    const liveDotColor = !this.#connected
      ? "var(--muted-foreground)"
      : this.#paused
      ? "var(--color-warn)"
      : "var(--color-live)";

    return html`
      <div style="display: grid; gap: 0.75rem;">
        <div
          style="display: grid; grid-template-columns: 1fr auto; align-items: start; gap: 0.5rem;"
        >
          <div class="t0-debug-pills mono">
            <button
              type="button"
              class="t0-chip"
              aria-pressed="${this.#connected && !this.#paused}"
              title="${this.#paused ? t("debug.clickToResume", lang) : t("debug.clickToPause", lang)}"
              @click="${() => {
                if (!this.#connected) {
                  this.#connect();
                } else {
                  this.#paused = !this.#paused;
                }
              }}"
            >
              <span style="color: ${liveDotColor};">${this.#connected ? "●" : "○"}</span>
              <span>${liveLabel}</span>
            </button>

            <button
              type="button"
              class="t0-chip"
              aria-pressed="${this.#phaseFilter === ""}"
              @click="${() => {
                this.#phaseFilter = "";
              }}"
            >
              <span>${counts.total}</span>
              <span class="text-muted-foreground">${t("debug.events", lang)}</span>
            </button>

            <button
              type="button"
              class="t0-chip"
              aria-pressed="${this.#phaseFilter === "pre-start"}"
              @click="${() => togglePhase("pre-start")}"
            >
              <span style="${phaseBadgeStyle("pre-start")}">${counts.preStart}</span>
              <span>${t("debug.preStart", lang)}</span>
            </button>

            <button
              type="button"
              class="t0-chip"
              aria-pressed="${this.#phaseFilter === "unknown-chip"}"
              @click="${() => togglePhase("unknown-chip")}"
            >
              <span style="${phaseBadgeStyle("unknown-chip")}">${counts.unknown}</span>
              <span>${t("debug.unknownChip", lang)}</span>
            </button>

            <button
              type="button"
              class="t0-chip"
              aria-pressed="${this.#phaseFilter === "gate"}"
              @click="${() => togglePhase("gate")}"
            >
              <span style="${phaseBadgeStyle("gate")}">${counts.gate}</span>
              <span>${t("debug.gate", lang)}</span>
            </button>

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
          </div>

          <button
            type="button"
            class="t0-chip mono"
            style="height: 1.55rem; padding: 0 0.55rem; font-size: 0.72rem;"
            @click="${() => this.#connect()}"
          >
            ${t("debug.reconnect", lang)}
          </button>
        </div>

        <input
          type="search"
          class="t0-filter-select"
          style="min-height: 2.35rem; font-size: 0.85rem;"
          placeholder="${t("debug.filterPlaceholder", lang)}"
          .value="${this.#query}"
          @input="${(e: Event) => {
            this.#query = (e.target as HTMLInputElement).value;
          }}"
        />

        <div style="display: grid; gap: 0.25rem; overflow-x: auto;">
          <div
            class="mono text-xs text-muted-foreground t0-debug-grid"
            style="padding: 0.4rem 0.6rem; font-weight: 500;"
          >
            <span>${t("debug.colClock", lang)}</span>
            <span>${t("debug.colPhase", lang)}</span>
            <span>${t("debug.colStation", lang)}</span>
            <span>${t("debug.colChip", lang)}</span>
            <span>${t("debug.colAthlete", lang)}</span>
            <span style="justify-self: end;">${t("debug.colDelta", lang)}</span>
          </div>

          ${repeat(visible, (item) => item.id, ({ id, isNew, payload }) => {
            const ath = payload.athlete;
            const expanded = this.#expandedIds.has(id);
            return html`
              <div
                class="mono text-xs t0-debug-card ${isNew ? "t0-debug-row-new" : ""}"
                data-expanded="${expanded}"
              >
                <div
                  class="t0-debug-grid t0-debug-row-trigger"
                  role="button"
                  tabindex="0"
                  aria-expanded="${expanded}"
                  title="${t("debug.colRaw", lang)}"
                  @click="${() => this.#toggleRaw(id)}"
                  @keydown="${(e: KeyboardEvent) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      this.#toggleRaw(id);
                    }
                  }}"
                >
                  <span style="font-variant-numeric: tabular-nums; white-space: nowrap;">
                    ${payload.IncidentTimeStamp || payload.time.slice(11, 23)}
                  </span>
                  <span style="font-weight: 600; white-space: nowrap; ${phaseBadgeStyle(payload.debugPhase)}">
                    ${payload.debugPhase}
                  </span>
                  <span
                    class="text-muted-foreground"
                    title="${payload.station.name} (${payload.PostCode})"
                    style="min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;"
                  >
                    ${payload.station.name} (${payload.PostCode})
                  </span>
                  <span style="white-space: nowrap;">${payload.TransponderNumber ?? "—"}</span>
                  <span style="min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">
                    ${ath
                      ? html`
                        ${ath.gn} ${ath.fn}
                        ${ath.bib !== undefined
                          ? html`<span class="t0-bib-badge mono" title="${t("athlete.bib", lang)} ${ath.bib}">${ath.bib}</span>`
                          : null}
                        <span class="text-muted-foreground">(${ath.cat})</span>
                      `
                      : html`<span class="text-muted-foreground">${t("debug.unlinked", lang)}</span>`}
                  </span>
                  <span style="justify-self: end; font-variant-numeric: tabular-nums; white-space: nowrap;">
                    ${formatDelta(payload.deltaMs, payload.used)}
                  </span>
                </div>
                ${expanded
                  ? html`
                    <div class="t0-debug-raw text-muted-foreground">
                      <span class="t0-debug-raw-label">${t("debug.colRaw", lang)}:</span>
                      <code>${payload.OriginalMessage}</code>
                    </div>
                  `
                  : null}
              </div>
            `;
          })}
        </div>
      </div>
    `;
  }
}
