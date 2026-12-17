import "../css/operator-live.css";
import { html, LitElement, type PropertyValueMap } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import type { Starter } from "t0/server/types.ts";
import type { T0RaceContext } from "./context.ts";
import { t0Icon } from "./icon.ts";
import {
  clockStringToEpochNs,
  collectRaceStations,
  nowClockString,
  postRaceSignal,
} from "../helpers/operator_signal.ts";

const copy = (lang: string) => {
  const isNo = lang === "nb" || lang === "nn" || lang === "no";
  return isNo
    ? {
      ariaLabel: "Registrer manuell eller kameratid",
      title: "Registrer manuell / kameratid",
      summary: "Mål- eller mellomtid for valgt deltaker",
      badge: "Operatør",
      athleteLabel: "Deltaker / startnr.",
      athletePlaceholder: "Velg deltaker…",
      station: "Stasjon",
      source: "Kilde",
      clock: "Klokkeslett (TT:MM:SS.sss)",
      nowPlaceholder: "Nå hvis tom",
      now: "Nå",
      punch: "Registrer",
      errSelectAthlete: "Velg en deltaker før du registrerer tid.",
      errInvalidClock: "Ugyldig klokkeslett (forventet TT:MM:SS eller TT:MM:SS.sss).",
    }
    : {
      ariaLabel: "Record manual or camera time",
      title: "Record manual / camera time",
      summary: "Punch a finish or split pass for any starter",
      badge: "Operator",
      athleteLabel: "Athlete / Bib",
      athletePlaceholder: "Select athlete / bib…",
      station: "Station",
      source: "Source",
      clock: "Clock (HH:MM:SS.sss)",
      nowPlaceholder: "Now if blank",
      now: "Now",
      punch: "Record",
      errSelectAthlete: "Select an athlete / bib before recording.",
      errInvalidClock: "Invalid clock time (expected HH:MM:SS or HH:MM:SS.sss).",
    };
};

@customElement("t0-live-operator")
export class T0LiveOperator extends LitElement {
  @property({ attribute: false })
  accessor race: T0RaceContext | null = null;

  @property({ type: String })
  accessor lang = "nb";

  @state()
  accessor #open = false;

  @state()
  accessor #athleteId = "";

  @state()
  accessor #station = "finish";

  @state()
  accessor #src: "manual" | "camera" = "manual";

  @state()
  accessor #clock = "";

  @state()
  accessor #busy = false;

  @state()
  accessor #error = "";

  #lastRaceId = "";

  override createRenderRoot() {
    return this;
  }

  override willUpdate(_changed: PropertyValueMap<this>) {
    const raceId = this.race?.id ?? "";
    if (raceId !== this.#lastRaceId) {
      this.#lastRaceId = raceId;
      this.#open = false;
      this.#athleteId = "";
      this.#clock = "";
      this.#error = "";
      const stations = collectRaceStations(this.race);
      this.#station = stations.some((s) => s.value === "finish")
        ? "finish"
        : (stations[0]?.value ?? "finish");
    }
  }

  async #onPunch(e: SubmitEvent) {
    e.preventDefault();
    const race = this.race;
    if (!race?.id || this.#busy) return;
    const msg = copy(this.lang);
    const athletes = race.athletes ?? [];
    const ath = athletes.find((a) => a.id === this.#athleteId);
    if (!ath) {
      this.#error = msg.errSelectAthlete;
      return;
    }

    const tz = race.active?.timeZone || "Europe/Oslo";
    const clock = this.#clock.trim() || nowClockString(tz);
    const ns = clockStringToEpochNs(clock, race);
    if (!ns) {
      this.#error = msg.errInvalidClock;
      return;
    }

    this.#busy = true;
    this.#error = "";
    try {
      await postRaceSignal(
        race.id,
        {
          op: "pass",
          athleteId: ath.id,
          ...(ath.bib !== undefined ? { bib: ath.bib } : {}),
          station: this.#station || "finish",
          src: this.#src,
          ns,
        },
        {
          machine: race.machine ?? null,
          dispatchTarget: this,
        },
      );
      this.#clock = "";
    } catch (err) {
      this.#error = err instanceof Error ? err.message : String(err);
    } finally {
      this.#busy = false;
    }
  }

  override render() {
    const race = this.race;
    if (!race?.id) return null;

    const msg = copy(this.lang);
    const tz = race.active?.timeZone || "Europe/Oslo";
    const athletes: Starter[] = [...(race.athletes ?? [])].sort(
      (a, b) =>
        (a.bib ?? 999_999) - (b.bib ?? 999_999) ||
        `${a.gn ?? ""} ${a.fn ?? ""}`.localeCompare(`${b.gn ?? ""} ${b.fn ?? ""}`),
    );
    const selectedAth = athletes.find((a) => a.id === this.#athleteId);
    const stations = collectRaceStations(race, selectedAth?.group);

    return html`
      <section
        class="t0-oplive-card${this.#open ? " t0-oplive-task-open" : ""}"
        aria-label="${msg.ariaLabel}"
      >
        <button
          type="button"
          class="t0-oplive-task-trigger t0-oplive-card-trigger"
          aria-expanded="${this.#open}"
          @click="${() => {
            this.#error = "";
            this.#open = !this.#open;
          }}"
        >
          <span class="t0-oplive-task-icon">${t0Icon("activity")}</span>
          <span class="t0-oplive-task-meta">
            <span class="t0-oplive-task-title">${msg.title}</span>
            <span class="t0-oplive-task-summary">${msg.summary}</span>
          </span>
          <span class="t0-oplive-badge">${msg.badge}</span>
          <span class="t0-oplive-task-chevron" aria-hidden="true">
            ${this.#open ? "−" : "+"}
          </span>
        </button>

        ${this.#open
          ? html`
            <form
              class="t0-oplive-task-body"
              @submit="${this.#onPunch}"
            >
              ${this.#error
                ? html`<p class="t0-oplive-error" role="alert">${this.#error}</p>`
                : null}

              <div class="t0-oplive-live-grid">
                <div class="t0-oplive-field">
                  <label class="t0-oplive-field-label" for="t0-live-op-athlete">
                    ${msg.athleteLabel}
                  </label>
                  <select
                    id="t0-live-op-athlete"
                    class="t0-oplive-select"
                    .value="${this.#athleteId}"
                    @change="${(e: Event) => {
                      this.#athleteId = (e.target as HTMLSelectElement).value;
                      this.#error = "";
                    }}"
                  >
                    <option value="">${msg.athletePlaceholder}</option>
                    ${athletes.map((a) => {
                      const bibPrefix = a.bib !== undefined ? `#${a.bib} ` : "";
                      const name = `${a.gn ?? ""} ${a.fn ?? ""}`.trim();
                      const catSuffix = a.cat ? ` (${a.cat})` : "";
                      return html`
                        <option value="${a.id}">${bibPrefix}${name}${catSuffix}</option>
                      `;
                    })}
                  </select>
                </div>

                <div class="t0-oplive-field">
                  <label class="t0-oplive-field-label" for="t0-live-op-station">
                    ${msg.station}
                  </label>
                  <select
                    id="t0-live-op-station"
                    class="t0-oplive-select"
                    .value="${this.#station}"
                    @change="${(e: Event) => {
                      this.#station = (e.target as HTMLSelectElement).value;
                    }}"
                  >
                    ${stations.map((s) =>
                      html`<option value="${s.value}">${s.label}</option>`
                    )}
                  </select>
                </div>

                <div class="t0-oplive-field">
                  <label class="t0-oplive-field-label" for="t0-live-op-src">
                    ${msg.source}
                  </label>
                  <select
                    id="t0-live-op-src"
                    class="t0-oplive-select"
                    .value="${this.#src}"
                    @change="${(e: Event) => {
                      const val = (e.target as HTMLSelectElement).value;
                      this.#src = val === "camera" ? "camera" : "manual";
                    }}"
                  >
                    <option value="manual">manual</option>
                    <option value="camera">camera</option>
                  </select>
                </div>

                <div class="t0-oplive-field">
                  <label class="t0-oplive-field-label" for="t0-live-op-clock">
                    ${msg.clock}
                  </label>
                  <div class="t0-oplive-clock-group">
                    <input
                      id="t0-live-op-clock"
                      type="text"
                      class="t0-oplive-input t0-oplive-input-mono"
                      placeholder="${msg.nowPlaceholder}"
                      .value="${this.#clock}"
                      @input="${(e: InputEvent) => {
                        this.#clock = (e.target as HTMLInputElement).value;
                      }}"
                    />
                    <button
                      type="button"
                      class="t0-oplive-btn"
                      ?disabled="${this.#busy}"
                      @click="${() => {
                        this.#clock = nowClockString(tz);
                      }}"
                    >
                      ${msg.now}
                    </button>
                  </div>
                </div>

                <button
                  type="submit"
                  class="t0-oplive-btn-primary"
                  ?disabled="${this.#busy}"
                >
                  ${msg.punch}
                </button>
              </div>
            </form>
          `
          : null}
      </section>
    `;
  }
}
