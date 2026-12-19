import "../css/sprint.css";
import { html, LitElement } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import type { Race } from "t0/server/types.ts";
import type { SprintHeat } from "t0/server/timing/sprint_types.ts";

/** A flat schedule. Finish order and actual starts are edited beside the results. */
@customElement("t0-sprint-editor")
export class T0SprintEditor extends LitElement {
  @property({ attribute: false }) accessor race!: Race;
  @property() accessor lang = "nb";
  @state() accessor #drafts = new Map<string, { value: string; expected: string }>();
  @state() accessor #saving = "";
  @state() accessor #error = "";
  #pendingSave: Promise<boolean> | null = null;
  override createRenderRoot() { return this; }
  async flushPendingChanges(): Promise<boolean> {
    if (this.#pendingSave && !await this.#pendingSave) return false;
    while (this.#drafts.size) {
      const id = this.#drafts.keys().next().value!;
      const heat = this.race.sprint?.classes.flatMap(c => c.heats).find(h => h.id === id);
      if (!heat) {
        this.#error = this.lang === "en" ? "The heat changed. Reload its schedule." : "Heatet er endret. Last inn planen på nytt.";
        return false;
      }
      if (!await this.#save(heat)) return false;
    }
    return true;
  }
  async #save(heat: SprintHeat): Promise<boolean> {
    while (this.#pendingSave) if (!await this.#pendingSave) return false;
    if (!this.#drafts.has(heat.id)) return true;
    const pending = this.#saveOnce(heat);
    this.#pendingSave = pending;
    let saved: boolean;
    try { saved = await pending; }
    finally { if (this.#pendingSave === pending) this.#pendingSave = null; }
    if (!saved) return false;
    return this.#drafts.has(heat.id) ? this.#save(heat) : true;
  }
  async #saveOnce(heat: SprintHeat): Promise<boolean> {
    const draft = this.#drafts.get(heat.id)!;
    if (!draft.value) {
      this.#error = this.lang === "en" ? "Enter a scheduled start." : "Fyll inn planlagt start.";
      return false;
    }
    this.#saving = heat.id; this.#error = "";
    try {
      const res = await fetch(`/api/race/${encodeURIComponent(this.race.id)}`, {
        method: "PATCH", credentials: "same-origin", headers: { "content-type": "application/json" },
        body: JSON.stringify({ sprintHeatSchedule: { heatId: heat.id, plannedStart: draft.value, expectedPlannedStart: draft.expected } }),
      });
      const data = await res.json() as { race?: Race; error?: string };
      if (!res.ok || !data.race) throw new Error(data.error || "Could not save planned start");
      this.dispatchEvent(new CustomEvent("t0-race-updated", { detail: { race: data.race }, bubbles: true, composed: true }));
      if (this.#drafts.get(heat.id) === draft) this.#cancel(heat.id);
      else {
        // Typing during the request remains dirty, based on the newly saved time.
        const next = this.#drafts.get(heat.id)!;
        const saved = data.race.sprint?.classes.flatMap(c => c.heats).find(h => h.id === heat.id);
        this.#drafts = new Map(this.#drafts).set(heat.id, { ...next, expected: saved!.plannedStart });
      }
      return true;
    } catch (error) { this.#error = error instanceof Error ? error.message : String(error); return false; }
    finally { this.#saving = ""; }
  }
  #cancel(heatId: string) { const next = new Map(this.#drafts); next.delete(heatId); this.#drafts = next; }
  override render() {
    const label = (nb: string, en: string) => this.lang === "en" ? en : nb;
    const heatName = (h: SprintHeat) => h.round === "final" ? label("Finale", "Final")
      : `${h.round === "quarterfinal" ? label("Kvartfinale", "Quarterfinal") : label("Semifinale", "Semifinal")} ${h.number}`;
    const classes = this.race?.sprint?.classes ?? [];
    return html`<div class="t0-sprint-schedule grid gap-4">
      ${this.#error ? html`<p class="t0-form-error" role="alert">${this.#error}</p>` : null}
      ${classes.length ? classes.map(c => html`<section class="grid gap-2">
        <h3 class="font-medium">${c.cat}</h3>
        ${c.heats.map(heat => {
          const draft = this.#drafts.get(heat.id);
          return html`<div class="t0-sprint-schedule-row">
            <label for=${`schedule-${heat.id}`}>${heatName(heat)}</label>
            <input id=${`schedule-${heat.id}`} type="time" step="1" class="t0-sprint-input mono"
              aria-label=${`${label("Planlagt start", "Scheduled start")} · ${c.cat} · ${heatName(heat)}`}
              .value=${draft?.value ?? heat.plannedStart}
              @input=${(e: InputEvent) => {
                const value = (e.target as HTMLInputElement).value;
                this.#error = "";
                if (!this.#pendingSave && value === heat.plannedStart) this.#cancel(heat.id);
                else this.#drafts = new Map(this.#drafts).set(heat.id, { expected: draft?.expected ?? heat.plannedStart, value });
              }}
              @blur=${() => this.#save(heat)}
              @keydown=${(e: KeyboardEvent) => { if (e.key === "Enter") { e.preventDefault(); void this.#save(heat); } }}>
            ${this.#saving === heat.id ? html`<span class="t0-sprint-schedule-actions text-xs text-muted-foreground" role="status">${label("Lagrer…", "Saving…")}</span>` : null}
          </div>`;
        })}
      </section>`) : html`<p class="text-sm text-muted-foreground">${label("Ingen heat satt opp ennå.", "No heats configured yet.")}</p>`}
      <p class="text-xs text-muted-foreground">${label("Faktisk skuddtid endres ved heatet i resultatlisten.", "Edit the actual gun time beside the heat results.")}</p>
    </div>`;
  }
}
