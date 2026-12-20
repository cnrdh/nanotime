import "../css/operator-live.css";
import { html, LitElement, type PropertyValueMap } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import type { Starter, StarterStatusFlag } from "t0/server/types.ts";
import type { TimeSignalEvent } from "t0/server/timing/signal_event.ts";
import type { T0RaceContext } from "./context.ts";
import type { AthleteAuditEntry } from "../timing/race_machine.ts";
import { type MessageKey, t } from "../helpers/language.ts";
import { t0Icon, type IconName } from "./icon.ts";
import { apiUrl } from "../helpers/t0api.ts";
import {
  clockStringToEpochNs,
  collectRaceStations,
  formatNsClock,
  nowClockString,
  postRaceSignal,
} from "../helpers/operator_signal.ts";

export type AthleteOpTask = "meta" | "flag" | "chips" | "pass" | "start" | "audit";

const STATUS_FLAGS: readonly StarterStatusFlag[] = [
  "DNS",
  "DNF",
  "DSQ",
  "LPD",
  "FIN",
];

type AthleteOpKey = Exclude<
  Extract<MessageKey, `athleteOp.${string}`> extends `athleteOp.${infer K}` ? K
    : never,
  "auditZero" | "auditOne" | "auditMany"
>;

const copy = (
  lang: string,
): Readonly<Record<AthleteOpKey, string>> & { auditCount: (n: number) => string } =>
  new Proxy(
    {
      auditCount: (n: number) =>
        n === 0
          ? t("athleteOp.auditZero", lang)
          : n === 1
          ? t("athleteOp.auditOne", lang)
          : t("athleteOp.auditMany", lang, { count: n }),
    } as Record<AthleteOpKey, string> & { auditCount: (n: number) => string },
    {
      get: (target, prop) =>
        prop === "auditCount"
          ? target.auditCount
          : t(`athleteOp.${String(prop)}` as MessageKey, lang),
    },
  );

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

  @property({ type: String })
  accessor requestedTask: AthleteOpTask | null = null;

  @property({ type: Number })
  accessor requestedTaskSeq = 0;

  @state()
  accessor #activeTask: AthleteOpTask | null = null;

  @state()
  accessor #busy = false;

  @state()
  accessor #error = "";

  @state()
  accessor #metaSaved = false;

  @state()
  accessor #metaGn = "";

  @state()
  accessor #metaFn = "";

  @state()
  accessor #metaBib = "";

  @state()
  accessor #metaGender: "" | "f" | "m" = "";

  @state()
  accessor #metaCat = "";

  @state()
  accessor #metaGroup = "";

  @state()
  accessor #metaClub = "";

  @state()
  accessor #metaTeam = "";

  @state()
  accessor #metaCountry = "";

  @state()
  accessor #metaBorn = "";

  @state()
  accessor #metaStartPlanned = "";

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
  #lastRequestedSeq = 0;

  override createRenderRoot() {
    return this;
  }

  #syncMetaFromAthlete(ath: Starter | null) {
    this.#metaGn = ath?.gn ?? "";
    this.#metaFn = ath?.fn ?? "";
    this.#metaBib = ath?.bib !== undefined && ath?.bib !== null ? String(ath.bib) : "";
    const g = ath?.gender?.trim().toLowerCase() ?? "";
    this.#metaGender = g === "f" || g === "m" ? g : "";
    this.#metaCat = ath?.cat ?? "";
    this.#metaGroup = ath?.group ?? "";
    this.#metaClub = ath?.club ?? "";
    this.#metaTeam = ath?.team ?? "";
    this.#metaCountry = ath?.country ?? "";
    this.#metaBorn = ath?.born
      ? String(ath.born)
      : ath?.year !== undefined && ath?.year !== null
      ? String(ath.year)
      : "";
    this.#metaStartPlanned = ath?.startplanned ?? "";
    this.#metaSaved = false;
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
      this.#syncMetaFromAthlete(ath);
      this.#startClock = ath?.start !== undefined && ath?.start !== null
        ? formatNsClock(ath.start, tz)
        : (ath?.startplanned ?? "");
      const stations = collectRaceStations(this.race, ath?.group);
      this.#passStation = stations.some((s) => s.value === "finish")
        ? "finish"
        : (stations[0]?.value ?? "finish");
    }
    if (this.requestedTaskSeq !== this.#lastRequestedSeq) {
      this.#lastRequestedSeq = this.requestedTaskSeq;
      if (this.requestedTask) {
        this.#activeTask = this.requestedTask;
        if (this.requestedTask === "meta") {
          this.#syncMetaFromAthlete(this.athlete);
        }
      }
    }
  }

  #toggleTask(task: AthleteOpTask) {
    this.#error = "";
    this.#metaSaved = false;
    const next = this.#activeTask === task ? null : task;
    this.#activeTask = next;
    if (next === "meta") {
      this.#syncMetaFromAthlete(this.athlete);
    }
  }

  async #saveMetadata(e: SubmitEvent) {
    e.preventDefault();
    const raceId = this.race?.id;
    const ath = this.athlete;
    if (!raceId || !ath?.id || this.#busy) return;
    const msg = copy(this.lang);
    const gn = this.#metaGn.trim();
    const fn = this.#metaFn.trim();
    if (!gn && !fn) {
      this.#error = msg.errMetaName;
      return;
    }

    this.#busy = true;
    this.#error = "";
    this.#metaSaved = false;
    try {
      const bornRaw = this.#metaBorn.trim();
      const isFourDigitYear = /^\d{4}$/.test(bornRaw);
      const payload: Record<string, unknown> = {
        gn,
        fn,
        bib: this.#metaBib.trim(),
        gender: this.#metaGender,
        cat: this.#metaCat.trim(),
        group: this.#metaGroup.trim(),
        club: this.#metaClub.trim(),
        team: this.#metaTeam.trim(),
        country: this.#metaCountry.trim(),
        born: bornRaw,
        year: isFourDigitYear ? Number(bornRaw) : "",
        startplanned: this.#metaStartPlanned.trim(),
      };
      const res = await fetch(
        apiUrl(
          `/race/${encodeURIComponent(raceId)}/athletes/${
            encodeURIComponent(ath.id)
          }`,
        ),
        {
          method: "PATCH",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        },
      );
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        starter?: Starter;
      };
      if (!res.ok || !data.starter) {
        this.#error = data.error || msg.errMetaSave;
        return;
      }
      const updated = data.starter;
      const baseAthletes = this.race?.athletes ?? [];
      const nextAthletes = baseAthletes.map((a) =>
        a.id === updated.id ? { ...a, ...updated } : a
      );
      this.dispatchEvent(
        new CustomEvent("t0-startlist-updated", {
          bubbles: true,
          composed: true,
          detail: { athletes: nextAthletes },
        }),
      );
      this.#metaSaved = true;
    } catch {
      this.#error = msg.errMetaSave;
    } finally {
      this.#busy = false;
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
      ? tags.map((tag) => `#${tag}`).join(" ")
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
      ? `${msg.auditCount(auditEntries.length)} ${formatNsClock(auditEntries[0].event.ns, tz)}`
      : "";

    const knownCats = [
      ...new Set([
        ...(race.categories ?? []).map((c) => c.name).filter(Boolean),
        ...(race.athletes ?? []).map((a) => a.cat).filter(Boolean),
      ]),
    ].sort((a, b) => a.localeCompare(b, this.lang));
    const knownGroups = [
      ...new Set([
        ...(race.groups ?? []).map((g) => g.name).filter(Boolean),
        ...(race.athletes ?? []).map((a) => a.group).filter(Boolean),
      ]),
    ].sort((a, b) => a.localeCompare(b, this.lang));
    const metaSummary = [
      liveAth.bib !== undefined ? `#${liveAth.bib}` : "",
      liveAth.cat || "",
      liveAth.club || "",
    ].filter(Boolean).join(" ");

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
          <!-- 0. Edit athlete metadata -->
          ${this.#renderTaskCard({
            task: "meta",
            icon: "pencil",
            title: msg.editMetaTitle,
            summary: metaSummary,
            body: () => html`
              <form class="t0-oplive-task-form" @submit="${this.#saveMetadata}" novalidate>
                <div class="t0-oplive-form-grid-2">
                  <label class="t0-oplive-field">
                    <span class="t0-oplive-field-label">${msg.firstName}</span>
                    <input
                      type="text"
                      class="t0-oplive-input"
                      .value="${this.#metaGn}"
                      ?disabled="${this.#busy}"
                      @input="${(e: InputEvent) => {
                        this.#metaGn = (e.target as HTMLInputElement).value;
                        this.#metaSaved = false;
                      }}"
                    />
                  </label>
                  <label class="t0-oplive-field">
                    <span class="t0-oplive-field-label">${msg.lastName}</span>
                    <input
                      type="text"
                      class="t0-oplive-input"
                      .value="${this.#metaFn}"
                      ?disabled="${this.#busy}"
                      @input="${(e: InputEvent) => {
                        this.#metaFn = (e.target as HTMLInputElement).value;
                        this.#metaSaved = false;
                      }}"
                    />
                  </label>
                </div>

                <div class="t0-oplive-form-grid-2">
                  <label class="t0-oplive-field">
                    <span class="t0-oplive-field-label">${msg.bib}</span>
                    <input
                      type="text"
                      inputmode="numeric"
                      class="t0-oplive-input t0-oplive-input-mono"
                      .value="${this.#metaBib}"
                      ?disabled="${this.#busy}"
                      @input="${(e: InputEvent) => {
                        this.#metaBib = (e.target as HTMLInputElement).value;
                        this.#metaSaved = false;
                      }}"
                    />
                  </label>
                  <label class="t0-oplive-field">
                    <span class="t0-oplive-field-label">${msg.gender}</span>
                    <select
                      class="t0-oplive-select"
                      .value="${this.#metaGender}"
                      ?disabled="${this.#busy}"
                      @change="${(e: Event) => {
                        const v = (e.target as HTMLSelectElement).value;
                        this.#metaGender = v === "f" || v === "m" ? v : "";
                        this.#metaSaved = false;
                      }}"
                    >
                      <option value="">${msg.genderUnset}</option>
                      <option value="f">${t("common.women", this.lang)}</option>
                      <option value="m">${t("common.men", this.lang)}</option>
                    </select>
                  </label>
                </div>

                <div class="t0-oplive-form-grid-2">
                  <label class="t0-oplive-field">
                    <span class="t0-oplive-field-label">${msg.classLabel}</span>
                    <input
                      type="text"
                      list="t0-ath-meta-cats"
                      class="t0-oplive-input"
                      .value="${this.#metaCat}"
                      ?disabled="${this.#busy}"
                      @input="${(e: InputEvent) => {
                        this.#metaCat = (e.target as HTMLInputElement).value;
                        this.#metaSaved = false;
                      }}"
                    />
                  </label>
                  <label class="t0-oplive-field">
                    <span class="t0-oplive-field-label">${msg.courseLabel}</span>
                    <input
                      type="text"
                      list="t0-ath-meta-groups"
                      class="t0-oplive-input"
                      .value="${this.#metaGroup}"
                      ?disabled="${this.#busy}"
                      @input="${(e: InputEvent) => {
                        this.#metaGroup = (e.target as HTMLInputElement).value;
                        this.#metaSaved = false;
                      }}"
                    />
                  </label>
                </div>

                <div class="t0-oplive-form-grid-2">
                  <label class="t0-oplive-field">
                    <span class="t0-oplive-field-label">${msg.club}</span>
                    <input
                      type="text"
                      class="t0-oplive-input"
                      .value="${this.#metaClub}"
                      ?disabled="${this.#busy}"
                      @input="${(e: InputEvent) => {
                        this.#metaClub = (e.target as HTMLInputElement).value;
                        this.#metaSaved = false;
                      }}"
                    />
                  </label>
                  <label class="t0-oplive-field">
                    <span class="t0-oplive-field-label">${msg.team}</span>
                    <input
                      type="text"
                      class="t0-oplive-input"
                      .value="${this.#metaTeam}"
                      ?disabled="${this.#busy}"
                      @input="${(e: InputEvent) => {
                        this.#metaTeam = (e.target as HTMLInputElement).value;
                        this.#metaSaved = false;
                      }}"
                    />
                  </label>
                </div>

                <div class="t0-oplive-form-grid-2">
                  <label class="t0-oplive-field">
                    <span class="t0-oplive-field-label">${msg.country}</span>
                    <input
                      type="text"
                      class="t0-oplive-input"
                      .value="${this.#metaCountry}"
                      ?disabled="${this.#busy}"
                      @input="${(e: InputEvent) => {
                        this.#metaCountry = (e.target as HTMLInputElement).value;
                        this.#metaSaved = false;
                      }}"
                    />
                  </label>
                  <label class="t0-oplive-field">
                    <span class="t0-oplive-field-label">${msg.born}</span>
                    <input
                      type="text"
                      inputmode="numeric"
                      class="t0-oplive-input t0-oplive-input-mono"
                      .value="${this.#metaBorn}"
                      ?disabled="${this.#busy}"
                      @input="${(e: InputEvent) => {
                        this.#metaBorn = (e.target as HTMLInputElement).value;
                        this.#metaSaved = false;
                      }}"
                    />
                  </label>
                </div>

                <label class="t0-oplive-field">
                  <span class="t0-oplive-field-label">${msg.plannedStart}</span>
                  <input
                    type="text"
                    class="t0-oplive-input t0-oplive-input-mono"
                    placeholder="HH:MM:SS"
                    .value="${this.#metaStartPlanned}"
                    ?disabled="${this.#busy}"
                    @input="${(e: InputEvent) => {
                      this.#metaStartPlanned = (e.target as HTMLInputElement).value;
                      this.#metaSaved = false;
                    }}"
                  />
                </label>

                <datalist id="t0-ath-meta-cats">
                  ${knownCats.map((c) => html`<option value="${c}"></option>`)}
                </datalist>
                <datalist id="t0-ath-meta-groups">
                  ${knownGroups.map((g) => html`<option value="${g}"></option>`)}
                </datalist>

                <div class="t0-oplive-form-actions">
                  <button
                    type="submit"
                    class="t0-oplive-btn-primary"
                    ?disabled="${this.#busy}"
                  >
                    ${this.#busy ? msg.saving : msg.saveMeta}
                  </button>
                  ${this.#metaSaved
                    ? html`<span class="text-xs text-muted-foreground" style="align-self: center;">${msg.saved}</span>`
                    : null}
                </div>
              </form>
            `,
          })}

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
