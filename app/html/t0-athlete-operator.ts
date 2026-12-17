import "../css/operator-live.css";
import { html, LitElement, type PropertyValueMap } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import type { Starter, StarterStatusFlag } from "t0/server/types.ts";
import type { TimeSignalEvent } from "t0/server/timing/signal_event.ts";
import type { T0RaceContext } from "./context.ts";
import type { AthleteAuditEntry } from "../timing/race_machine.ts";
import { t0Icon, type IconName } from "./icon.ts";
import {
  clockStringToEpochNs,
  collectRaceStations,
  formatNsClock,
  nowClockString,
  postRaceSignal,
} from "../helpers/operator_signal.ts";

type AthleteOpTask = "flag" | "chips" | "pass" | "start" | "audit";

const STATUS_FLAGS: readonly StarterStatusFlag[] = [
  "DNS",
  "DNF",
  "DSQ",
  "LPD",
  "FIN",
];

const copy = (lang: string) => {
  const isNo = lang === "nb" || lang === "nn" || lang === "no";
  return isNo
    ? {
      panelTitle: "Operatørhandlinger",
      badge: "Operatør",
      flagTitle: "Sett statusflagg",
      flagNone: "Ingen",
      clear: "Fjern",
      chipsTitle: "Administrer brikker (emiTag)",
      noChips: "Ingen brikker koblet",
      linkChipLabel: "Koble brikke-ID",
      linkChipPlaceholder: "f.eks. 4100007",
      link: "Koble",
      remove: "Fjern",
      passTitle: "Registrer manuell / kameratid",
      passSummary: "Mål eller mellomtid",
      station: "Stasjon",
      source: "Kilde",
      clock: "Klokkeslett (TT:MM:SS.sss)",
      nowPlaceholder: "Nå hvis tom",
      now: "Nå",
      noteOptional: "Merknad (valgfri)",
      notePassPlaceholder: "Målfoto…",
      recordPass: "Registrer tid",
      startTitle: "Overstyr starttid",
      startPlanned: "Planlagt",
      noteStartPlaceholder: "Årsak…",
      setStart: "Sett starttid",
      auditTitle: "Signalhistorikk og annullering",
      auditCount: (n: number) =>
        n === 0 ? "Ingen hendelser" : n === 1 ? "1 hendelse" : `${n} hendelser`,
      noAudit: "Ingen registrerte signaler ennå.",
      voidBtn: "Annuller",
      voided: "annullert",
      errTagRequired: "Skriv inn brikke-ID for å koble.",
      errStartClock: "Ugyldig starttid (forventet TT:MM:SS eller TT:MM:SS.sss).",
      errPassClock: "Ugyldig klokkeslett (forventet TT:MM:SS eller TT:MM:SS.sss).",
    }
    : {
      panelTitle: "Operator actions",
      badge: "Operator",
      flagTitle: "Set status flag",
      flagNone: "None",
      clear: "Clear",
      chipsTitle: "Manage chips (emiTag)",
      noChips: "No chips linked",
      linkChipLabel: "Link chip / tag ID",
      linkChipPlaceholder: "e.g. 4100007",
      link: "Link",
      remove: "Remove",
      passTitle: "Record manual / camera time",
      passSummary: "Finish or split",
      station: "Station",
      source: "Source",
      clock: "Clock (HH:MM:SS.sss)",
      nowPlaceholder: "Now if blank",
      now: "Now",
      noteOptional: "Note (optional)",
      notePassPlaceholder: "Photo finish…",
      recordPass: "Record time",
      startTitle: "Override start time",
      startPlanned: "Planned",
      noteStartPlaceholder: "Reason…",
      setStart: "Set start",
      auditTitle: "Signal history & void",
      auditCount: (n: number) =>
        n === 0 ? "No events" : n === 1 ? "1 event" : `${n} events`,
      noAudit: "No audit signals recorded yet.",
      voidBtn: "Void",
      voided: "voided",
      errTagRequired: "Enter a chip / tag ID to link.",
      errStartClock: "Invalid start time (expected HH:MM:SS or HH:MM:SS.sss).",
      errPassClock: "Invalid pass time (expected HH:MM:SS or HH:MM:SS.sss).",
    };
};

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
  accessor #activeTask: AthleteOpTask | null = null;

  @state()
  accessor #busy = false;

  @state()
  accessor #error = "";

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
      this.#activeTask = null;
      this.#error = "";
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

  #toggleTask(task: AthleteOpTask) {
    this.#error = "";
    this.#activeTask = this.#activeTask === task ? null : task;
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

  async #addTag(e: SubmitEvent) {
    e.preventDefault();
    if (!this.athlete?.id) return;
    const msg = copy(this.lang);
    const tag = this.#tagInput.trim();
    if (!tag) {
      this.#error = msg.errTagRequired;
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
    const msg = copy(this.lang);
    const ns = clockStringToEpochNs(this.#startClock, this.race);
    if (!ns) {
      this.#error = msg.errStartClock;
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
    const msg = copy(this.lang);
    const tz = this.race.active?.timeZone || "Europe/Oslo";
    const clock = this.#passClock.trim() || nowClockString(tz);
    const ns = clockStringToEpochNs(clock, this.race);
    if (!ns) {
      this.#error = msg.errPassClock;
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

  #renderTaskCard(opts: {
    task: AthleteOpTask;
    icon: IconName;
    title: string;
    summary: string;
    body: () => unknown;
  }) {
    const isOpen = this.#activeTask === opts.task;
    return html`
      <div class="t0-oplive-task${isOpen ? " t0-oplive-task-open" : ""}">
        <button
          type="button"
          class="t0-oplive-task-trigger"
          aria-expanded="${isOpen}"
          @click="${() => this.#toggleTask(opts.task)}"
        >
          <span class="t0-oplive-task-icon">${t0Icon(opts.icon)}</span>
          <span class="t0-oplive-task-meta">
            <span class="t0-oplive-task-title">${opts.title}</span>
            ${opts.summary
              ? html`<span class="t0-oplive-task-summary mono">${opts.summary}</span>`
              : null}
          </span>
          <span class="t0-oplive-task-chevron" aria-hidden="true">
            ${t0Icon("chevron-down")}
          </span>
        </button>
        ${isOpen
          ? html`<div class="t0-oplive-task-body">${opts.body()}</div>`
          : null}
      </div>
    `;
  }

  override render() {
    const ath = this.athlete;
    const race = this.race;
    if (!ath || !race?.id) return null;

    const msg = copy(this.lang);
    const tz = race.active?.timeZone || "Europe/Oslo";
    const machine = race.machine;
    const liveAth = machine?.getAthlete(ath.id) ?? ath;
    const currentStatus = liveAth.status ?? null;
    const tags = liveAth.tags ?? [];
    const stations = collectRaceStations(race, liveAth.group);
    const auditEntries: AthleteAuditEntry[] =
      machine?.getAthleteAuditEntries(ath.id) ?? [];

    const chipsSummary = tags.length > 0
      ? tags.map((tag) => `#${tag}`).join(" · ")
      : "";
    const startSummary = liveAth.start !== undefined && liveAth.start !== null
      ? formatNsClock(liveAth.start, tz)
      : (liveAth.startplanned || "");
    const latestPass = auditEntries.find((e) => !e.voided && e.event.op === "pass");
    const passSummary = liveAth.finish !== undefined && liveAth.finish !== null
      ? formatNsClock(liveAth.finish, tz)
      : latestPass
      ? formatNsClock(latestPass.event.ns, tz)
      : "";
    const auditSummary = auditEntries.length > 0
      ? `${msg.auditCount(auditEntries.length)} · ${formatNsClock(auditEntries[0].event.ns, tz)}`
      : "";

    return html`
      <section class="t0-oplive-panel" aria-label="${msg.panelTitle}">
        <div class="t0-oplive-header">
          <h3 class="t0-oplive-title">${msg.panelTitle}</h3>
          <span class="t0-oplive-badge">${msg.badge}</span>
        </div>

        ${this.#error
          ? html`<p class="t0-oplive-error" role="alert">${this.#error}</p>`
          : null}

        <div class="t0-oplive-tasks">
          <!-- 1. Set status flag -->
          ${this.#renderTaskCard({
            task: "flag",
            icon: "flag",
            title: msg.flagTitle,
            summary: currentStatus ?? "",
            body: () => html`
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
                  ?disabled="${this.#busy || currentStatus === null}"
                  @click="${() => this.#setFlag(null)}"
                >
                  ${msg.clear}
                </button>
              </div>
            `,
          })}

          <!-- 2. Manage chips (emiTag) -->
          ${this.#renderTaskCard({
            task: "chips",
            icon: "building-broadcast-tower",
            title: msg.chipsTitle,
            summary: chipsSummary,
            body: () => html`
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
                            ${msg.remove}
                          </button>
                        </div>
                      `
                    )}
                  </div>
                `
                : html`
                  <span class="text-xs text-muted-foreground">${msg.noChips}</span>
                `}
              <form class="t0-oplive-inline-2" @submit="${this.#addTag}">
                <div class="t0-oplive-field">
                  <label class="t0-oplive-field-label" for="t0-op-tag-add">
                    ${msg.linkChipLabel}
                  </label>
                  <input
                    id="t0-op-tag-add"
                    type="text"
                    class="t0-oplive-input t0-oplive-input-mono"
                    placeholder="${msg.linkChipPlaceholder}"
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
                  ${msg.link}
                </button>
              </form>
            `,
          })}

          <!-- 3. Record manual / camera time -->
          ${this.#renderTaskCard({
            task: "pass",
            icon: "activity",
            title: msg.passTitle,
            summary: passSummary,
            body: () => html`
              <form class="t0-oplive-task-form" @submit="${this.#submitPass}">
                <div class="t0-oplive-form-grid-2">
                  <div class="t0-oplive-field">
                    <label class="t0-oplive-field-label" for="t0-op-pass-station">
                      ${msg.station}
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
                      ${msg.source}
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
                </div>
                <div class="t0-oplive-form-grid-2">
                  <div class="t0-oplive-field">
                    <label class="t0-oplive-field-label" for="t0-op-pass-clock">
                      ${msg.clock}
                    </label>
                    <div class="t0-oplive-clock-group">
                      <input
                        id="t0-op-pass-clock"
                        type="text"
                        class="t0-oplive-input t0-oplive-input-mono"
                        placeholder="${msg.nowPlaceholder}"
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
                        ${msg.now}
                      </button>
                    </div>
                  </div>
                  <div class="t0-oplive-field">
                    <label class="t0-oplive-field-label" for="t0-op-pass-note">
                      ${msg.noteOptional}
                    </label>
                    <input
                      id="t0-op-pass-note"
                      type="text"
                      class="t0-oplive-input"
                      placeholder="${msg.notePassPlaceholder}"
                      .value="${this.#passNote}"
                      @input="${(e: InputEvent) => {
                        this.#passNote = (e.target as HTMLInputElement).value;
                      }}"
                    />
                  </div>
                </div>
                <div class="t0-oplive-form-actions">
                  <button
                    type="submit"
                    class="t0-oplive-btn-primary"
                    ?disabled="${this.#busy}"
                  >
                    ${msg.recordPass}
                  </button>
                </div>
              </form>
            `,
          })}

          <!-- 4. Override start time -->
          ${this.#renderTaskCard({
            task: "start",
            icon: "clock",
            title: msg.startTitle,
            summary: startSummary,
            body: () => html`
              <form class="t0-oplive-task-form" @submit="${this.#submitStartOverride}">
                <div class="t0-oplive-form-grid-2">
                  <div class="t0-oplive-field">
                    <label class="t0-oplive-field-label" for="t0-op-start-clock">
                      ${msg.clock}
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
                        ${msg.now}
                      </button>
                    </div>
                  </div>
                  <div class="t0-oplive-field">
                    <label class="t0-oplive-field-label" for="t0-op-start-note">
                      ${msg.noteOptional}
                    </label>
                    <input
                      id="t0-op-start-note"
                      type="text"
                      class="t0-oplive-input"
                      placeholder="${msg.noteStartPlaceholder}"
                      .value="${this.#startNote}"
                      @input="${(e: InputEvent) => {
                        this.#startNote = (e.target as HTMLInputElement).value;
                      }}"
                    />
                  </div>
                </div>
                <div class="t0-oplive-form-actions">
                  <button
                    type="submit"
                    class="t0-oplive-btn-primary"
                    ?disabled="${this.#busy}"
                  >
                    ${msg.setStart}
                  </button>
                </div>
              </form>
            `,
          })}

          <!-- 5. Signal history & void -->
          ${this.#renderTaskCard({
            task: "audit",
            icon: "history",
            title: msg.auditTitle,
            summary: auditSummary,
            body: () =>
              auditEntries.length === 0
                ? html`
                  <span class="text-xs text-muted-foreground">${msg.noAudit}</span>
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
                          <span class="t0-oplive-audit-summary text-muted-foreground">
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
                                ${msg.voidBtn}
                              </button>
                            `
                            : html`
                              <span class="text-xs text-muted-foreground">
                                ${voided ? msg.voided : ""}
                              </span>
                            `}
                        </div>
                      `;
                    })}
                  </div>
                `,
          })}
        </div>
      </section>
    `;
  }
}
