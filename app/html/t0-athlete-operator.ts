import "../css/operator-live.css";
import { html, LitElement, type PropertyValueMap } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import type { Starter, StarterStatusFlag } from "t0/server/types.ts";
import type { TimeSignalEvent } from "t0/server/timing/signal_event.ts";
import type { T0RaceContext } from "./context.ts";
import type { AthleteAuditEntry } from "../timing/race_machine.ts";
import {
  clockStringToEpochNs,
  collectRaceStations,
  formatNsClock,
  normalizeStatusFlagInput,
  nowClockString,
  postRaceSignal,
} from "../helpers/operator_signal.ts";

const STATUS_FLAGS: readonly StarterStatusFlag[] = [
  "DNS",
  "DNF",
  "DSQ",
  "LPD",
  "FIN",
];

const formatAuditSummary = (ev: TimeSignalEvent): string => {
  switch (ev.op) {
    case "pass":
      return [
        ev.station ? `station:${ev.station}` : "",
        ev.device ? `dev:${ev.device}` : ev.timer ? `timer:${ev.timer}` : "",
        ev.tag ? `#${ev.tag}` : "",
      ]
        .filter(Boolean)
        .join(" · ") || "pass";
    case "start":
      return "Start override";
    case "tag": {
      const parts: string[] = [];
      if (ev.add?.length) parts.push(`+${ev.add.join(", ")}`);
      if (ev.remove?.length) parts.push(`-${ev.remove.join(", ")}`);
      return parts.join(" ") || "tag";
    }
    case "flag":
      return ev.status ? `Flag: ${ev.status}` : "Flag cleared";
    default:
      return ev.op;
  }
};

@customElement("t0-athlete-operator")
export class T0AthleteOperator extends LitElement {
  @property({ attribute: false })
  accessor race: T0RaceContext | null = null;

  @property({ attribute: false })
  accessor athlete: Starter | null = null;

  @property({ type: String })
  accessor lang = "nb";

  @state()
  accessor #busy = false;

  @state()
  accessor #error = "";

  @state()
  accessor #flagAlias = "";

  @state()
  accessor #tagInput = "";

  @state()
  accessor #startClock = "";

  @state()
  accessor #startNote = "";

  @state()
  accessor #passStation = "finish";

  @state()
  accessor #passSrc: "manual" | "camera" = "manual";

  @state()
  accessor #passClock = "";

  @state()
  accessor #passNote = "";

  #lastAthleteId = "";

  override createRenderRoot() {
    return this;
  }

  override willUpdate(_changed: PropertyValueMap<this>) {
    const athId = this.athlete?.id ?? "";
    if (athId !== this.#lastAthleteId) {
      this.#lastAthleteId = athId;
      this.#error = "";
      this.#flagAlias = "";
      this.#tagInput = "";
      this.#startNote = "";
      this.#passNote = "";
      this.#passClock = "";
      const tz = this.race?.active?.timeZone || "Europe/Oslo";
      const ath = this.athlete;
      this.#startClock = ath?.start !== undefined && ath?.start !== null
        ? formatNsClock(ath.start, tz)
        : (ath?.startplanned ?? "");
      const stations = collectRaceStations(this.race, ath?.group);
      this.#passStation = stations.some((s) => s.value === "finish")
        ? "finish"
        : (stations[0]?.value ?? "finish");
    }
  }

  async #sendSignal(body: Record<string, unknown>): Promise<boolean> {
    const raceId = this.race?.id;
    if (!raceId || this.#busy) return false;
    this.#busy = true;
    this.#error = "";
    try {
      await postRaceSignal(raceId, body, {
        machine: this.race?.machine ?? null,
        dispatchTarget: this,
      });
      return true;
    } catch (err) {
      this.#error = err instanceof Error ? err.message : String(err);
      return false;
    } finally {
      this.#busy = false;
    }
  }

  async #setFlag(status: StarterStatusFlag | null) {
    if (!this.athlete?.id) return;
    await this.#sendSignal({
      op: "flag",
      athleteId: this.athlete.id,
      status,
      src: "operator",
    });
  }

  async #submitFlagAlias(e: SubmitEvent) {
    e.preventDefault();
    if (!this.athlete?.id) return;
    const raw = this.#flagAlias.trim();
    if (!raw) return;
    const upper = raw.toUpperCase();
    if (upper === "CLEAR" || upper === "NULL") {
      const ok = await this.#sendSignal({
        op: "flag",
        athleteId: this.athlete.id,
        status: null,
        src: "operator",
      });
      if (ok) this.#flagAlias = "";
      return;
    }
    const normalized = normalizeStatusFlagInput(raw);
    if (!normalized) {
      this.#error = "Flag must be DNS, DNF, DSQ, LPD, FIN (or COM)";
      return;
    }
    const ok = await this.#sendSignal({
      op: "flag",
      athleteId: this.athlete.id,
      status: normalized,
      src: "operator",
    });
    if (ok) this.#flagAlias = "";
  }

  async #addTag(e: SubmitEvent) {
    e.preventDefault();
    if (!this.athlete?.id) return;
    const tag = this.#tagInput.trim();
    if (!tag) {
      this.#error = "Enter a chip / tag ID to link";
      return;
    }
    const ok = await this.#sendSignal({
      op: "tag",
      athleteId: this.athlete.id,
      add: [tag],
      src: "operator",
    });
    if (ok) this.#tagInput = "";
  }

  async #removeTag(tag: string) {
    if (!this.athlete?.id || !tag) return;
    await this.#sendSignal({
      op: "tag",
      athleteId: this.athlete.id,
      remove: [tag],
      src: "operator",
    });
  }

  async #submitStartOverride(e: SubmitEvent) {
    e.preventDefault();
    if (!this.athlete?.id || !this.race) return;
    const ns = clockStringToEpochNs(this.#startClock, this.race);
    if (!ns) {
      this.#error = "Invalid start time (expected HH:MM:SS or HH:MM:SS.sss)";
      return;
    }
    const note = this.#startNote.trim();
    const ok = await this.#sendSignal({
      op: "start",
      athleteId: this.athlete.id,
      ...(this.athlete.bib !== undefined ? { bib: this.athlete.bib } : {}),
      ns,
      src: "operator",
      ...(note ? { note } : {}),
    });
    if (ok) this.#startNote = "";
  }

  async #submitPass(e: SubmitEvent) {
    e.preventDefault();
    if (!this.athlete?.id || !this.race) return;
    const tz = this.race.active?.timeZone || "Europe/Oslo";
    const clock = this.#passClock.trim() || nowClockString(tz);
    const ns = clockStringToEpochNs(clock, this.race);
    if (!ns) {
      this.#error = "Invalid pass time (expected HH:MM:SS or HH:MM:SS.sss)";
      return;
    }
    const note = this.#passNote.trim();
    const ok = await this.#sendSignal({
      op: "pass",
      athleteId: this.athlete.id,
      ...(this.athlete.bib !== undefined ? { bib: this.athlete.bib } : {}),
      station: this.#passStation || "finish",
      src: this.#passSrc,
      ns,
      ...(note ? { note } : {}),
    });
    if (ok) {
      this.#passNote = "";
      this.#passClock = "";
    }
  }

  async #voidEntry(eventId: string) {
    if (!eventId) return;
    await this.#sendSignal({
      op: "void",
      target: eventId,
      src: "operator",
    });
  }

  override render() {
    const ath = this.athlete;
    const race = this.race;
    if (!ath || !race?.id) return null;

    const tz = race.active?.timeZone || "Europe/Oslo";
    const machine = race.machine;
    const liveAth = machine?.getAthlete(ath.id) ?? ath;
    const currentStatus = liveAth.status ?? null;
    const tags = liveAth.tags ?? [];
    const stations = collectRaceStations(race, liveAth.group);
    const auditEntries: AthleteAuditEntry[] =
      machine?.getAthleteAuditEntries(ath.id) ?? [];

    return html`
      <section class="t0-oplive-panel" aria-label="Operator actions">
        <div class="t0-oplive-header">
          <h3 class="t0-oplive-title">Operator Actions</h3>
          <span class="t0-oplive-badge">Operator</span>
        </div>

        ${this.#error
          ? html`<p class="t0-oplive-error" role="alert">${this.#error}</p>`
          : null}

        <!-- 1. Status Flags -->
        <div class="t0-oplive-section">
          <span class="t0-oplive-label">Status Flag</span>
          <div class="t0-oplive-flags-grid">
            ${STATUS_FLAGS.map((flag) =>
              html`
                <button
                  type="button"
                  class="t0-oplive-btn"
                  aria-pressed="${currentStatus === flag}"
                  ?disabled="${this.#busy}"
                  @click="${() => this.#setFlag(flag)}"
                >
                  ${flag}
                </button>
              `
            )}
            <button
              type="button"
              class="t0-oplive-btn"
              ?disabled="${this.#busy}"
              @click="${() => this.#setFlag(null)}"
            >
              Clear
            </button>
          </div>
          <form class="t0-oplive-alias-row" @submit="${this.#submitFlagAlias}">
            <div class="t0-oplive-field">
              <label class="t0-oplive-field-label" for="t0-op-flag-alias">
                Flag / alias (COM → FIN)
              </label>
              <input
                id="t0-op-flag-alias"
                type="text"
                class="t0-oplive-input t0-oplive-input-mono"
                placeholder="DNS / DNF / DSQ / LPD / FIN / COM"
                .value="${this.#flagAlias}"
                @input="${(e: InputEvent) => {
                  this.#flagAlias = (e.target as HTMLInputElement).value;
                }}"
              />
            </div>
            <button
              type="submit"
              class="t0-oplive-btn"
              ?disabled="${this.#busy}"
            >
              Apply
            </button>
          </form>
        </div>

        <!-- 2. Chip / Tag Link & Remove -->
        <div class="t0-oplive-section">
          <span class="t0-oplive-label">Chips / Tags</span>
          ${tags.length > 0
            ? html`
              <div class="t0-oplive-tag-list">
                ${tags.map((tag) =>
                  html`
                    <div class="t0-oplive-tag-row">
                      <span class="t0-oplive-tag-pill mono" title="${tag}">
                        #${tag}
                      </span>
                      <button
                        type="button"
                        class="t0-oplive-btn-danger"
                        ?disabled="${this.#busy}"
                        @click="${() => this.#removeTag(tag)}"
                      >
                        Remove
                      </button>
                    </div>
                  `
                )}
              </div>
            `
            : html`
              <span class="text-xs text-muted-foreground">No chips linked</span>
            `}
          <form class="t0-oplive-inline-2" @submit="${this.#addTag}">
            <div class="t0-oplive-field">
              <label class="t0-oplive-field-label" for="t0-op-tag-add">
                Link chip / tag
              </label>
              <input
                id="t0-op-tag-add"
                type="text"
                class="t0-oplive-input t0-oplive-input-mono"
                placeholder="e.g. 4100007"
                .value="${this.#tagInput}"
                @input="${(e: InputEvent) => {
                  this.#tagInput = (e.target as HTMLInputElement).value;
                }}"
              />
            </div>
            <button
              type="submit"
              class="t0-oplive-btn-primary"
              ?disabled="${this.#busy}"
            >
              Link
            </button>
          </form>
        </div>

        <!-- 3. Override Start Time -->
        <form class="t0-oplive-section" @submit="${this.#submitStartOverride}">
          <span class="t0-oplive-label">Override Start Time</span>
          <div class="t0-oplive-start-grid">
            <div class="t0-oplive-field">
              <label class="t0-oplive-field-label" for="t0-op-start-clock">
                Clock (HH:MM:SS.sss)
              </label>
              <div class="t0-oplive-clock-group">
                <input
                  id="t0-op-start-clock"
                  type="text"
                  class="t0-oplive-input t0-oplive-input-mono"
                  placeholder="HH:MM:SS.sss"
                  .value="${this.#startClock}"
                  @input="${(e: InputEvent) => {
                    this.#startClock = (e.target as HTMLInputElement).value;
                  }}"
                />
                <button
                  type="button"
                  class="t0-oplive-btn"
                  ?disabled="${this.#busy}"
                  @click="${() => {
                    this.#startClock = nowClockString(tz);
                  }}"
                >
                  Now
                </button>
              </div>
            </div>
            <div class="t0-oplive-field">
              <label class="t0-oplive-field-label" for="t0-op-start-note">
                Note (optional)
              </label>
              <input
                id="t0-op-start-note"
                type="text"
                class="t0-oplive-input"
                placeholder="Reason…"
                .value="${this.#startNote}"
                @input="${(e: InputEvent) => {
                  this.#startNote = (e.target as HTMLInputElement).value;
                }}"
              />
            </div>
            <button
              type="submit"
              class="t0-oplive-btn-primary"
              ?disabled="${this.#busy}"
            >
              Set Start
            </button>
          </div>
        </form>

        <!-- 4. Manual / Camera Finish or Split -->
        <form class="t0-oplive-section" @submit="${this.#submitPass}">
          <span class="t0-oplive-label">Manual / Camera Finish or Split</span>
          <div class="t0-oplive-pass-grid">
            <div class="t0-oplive-field">
              <label class="t0-oplive-field-label" for="t0-op-pass-station">
                Station
              </label>
              <select
                id="t0-op-pass-station"
                class="t0-oplive-select"
                .value="${this.#passStation}"
                @change="${(e: Event) => {
                  this.#passStation = (e.target as HTMLSelectElement).value;
                }}"
              >
                ${stations.map((s) =>
                  html`<option value="${s.value}">${s.label}</option>`
                )}
              </select>
            </div>
            <div class="t0-oplive-field">
              <label class="t0-oplive-field-label" for="t0-op-pass-src">
                Source
              </label>
              <select
                id="t0-op-pass-src"
                class="t0-oplive-select"
                .value="${this.#passSrc}"
                @change="${(e: Event) => {
                  const val = (e.target as HTMLSelectElement).value;
                  this.#passSrc = val === "camera" ? "camera" : "manual";
                }}"
              >
                <option value="manual">manual</option>
                <option value="camera">camera</option>
              </select>
            </div>
            <div class="t0-oplive-field">
              <label class="t0-oplive-field-label" for="t0-op-pass-clock">
                Clock (HH:MM:SS.sss)
              </label>
              <div class="t0-oplive-clock-group">
                <input
                  id="t0-op-pass-clock"
                  type="text"
                  class="t0-oplive-input t0-oplive-input-mono"
                  placeholder="Now if blank"
                  .value="${this.#passClock}"
                  @input="${(e: InputEvent) => {
                    this.#passClock = (e.target as HTMLInputElement).value;
                  }}"
                />
                <button
                  type="button"
                  class="t0-oplive-btn"
                  ?disabled="${this.#busy}"
                  @click="${() => {
                    this.#passClock = nowClockString(tz);
                  }}"
                >
                  Now
                </button>
              </div>
            </div>
            <div class="t0-oplive-field">
              <label class="t0-oplive-field-label" for="t0-op-pass-note">
                Note (optional)
              </label>
              <input
                id="t0-op-pass-note"
                type="text"
                class="t0-oplive-input"
                placeholder="Photo finish…"
                .value="${this.#passNote}"
                @input="${(e: InputEvent) => {
                  this.#passNote = (e.target as HTMLInputElement).value;
                }}"
              />
            </div>
            <button
              type="submit"
              class="t0-oplive-btn-primary"
              ?disabled="${this.#busy}"
            >
              Record Pass
            </button>
          </div>
        </form>

        <!-- 5. Audit Log & Void -->
        <div class="t0-oplive-section">
          <span class="t0-oplive-label">
            Signal Audit (${auditEntries.length})
          </span>
          ${auditEntries.length === 0
            ? html`
              <span class="text-xs text-muted-foreground">
                No audit signals recorded yet
              </span>
            `
            : html`
              <div class="t0-oplive-audit-list">
                ${auditEntries.map(({ event, voided }) => {
                  const canVoid = !voided &&
                    (event.op === "pass" ||
                      event.op === "start" ||
                      event.op === "tag" ||
                      event.op === "flag");
                  return html`
                    <div
                      class="t0-oplive-audit-row mono ${voided
                        ? "t0-oplive-audit-row-voided"
                        : ""}"
                      title="${[event.src, event.by, event.note, event.id]
                        .filter(Boolean)
                        .join(" · ")}"
                    >
                      <span>${formatNsClock(event.ns, tz)}</span>
                      <span class="t0-oplive-op-pill">${event.op}</span>
                      <span
                        class="text-muted-foreground"
                        style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap;"
                      >
                        ${formatAuditSummary(event)}
                      </span>
                      <span class="text-xs text-muted-foreground">
                        ${event.by ?? event.src}
                      </span>
                      ${canVoid
                        ? html`
                          <button
                            type="button"
                            class="t0-oplive-btn-danger"
                            ?disabled="${this.#busy}"
                            @click="${() => this.#voidEntry(event.id)}"
                          >
                            Void
                          </button>
                        `
                        : html`
                          <span class="text-xs text-muted-foreground">
                            ${voided ? "voided" : ""}
                          </span>
                        `}
                    </div>
                  `;
                })}
              </div>
            `}
        </div>
      </section>
    `;
  }
}
