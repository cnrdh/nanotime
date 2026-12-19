import { html, LitElement } from "lit";
import { customElement, property } from "lit/decorators.js";
import type { Starter } from "t0/server/types.ts";
import type { SprintConfig, SprintHeat, SprintEntry } from "t0/server/timing/sprint_types.ts";

@customElement("t0-sprint-editor")
export class T0SprintEditor extends LitElement {
  @property({ attribute: false }) accessor config: SprintConfig = { classes: [] };
  @property({ attribute: false }) accessor athletes: Starter[] = [];
  @property() accessor lang = "nb";
  override createRenderRoot() { return this; }
  #change(edit: (draft: SprintConfig) => void) {
    const draft = structuredClone(this.config); edit(draft);
    this.dispatchEvent(new CustomEvent("sprint-change", { detail: draft, bubbles: true, composed: true }));
  }
  override render() {
    const en = this.lang === "en";
    const label = (nb: string, english: string) => en ? english : nb;
    const roundName = (r: SprintHeat["round"]) => r === "quarterfinal" ? label("Kvartfinale", "Quarterfinal") : r === "semifinal" ? label("Semifinale", "Semifinal") : label("Finale", "Final");
    const cats = [...new Set(this.athletes.map(a => a.cat))].filter(c => !this.config.classes.some(x => x.cat === c));
    return html`<div class="grid gap-4">
      <p class="text-sm text-muted-foreground">${label("Prolog → 30 utøvere → 5 kvartfinaler → 2 semifinaler → finale. Topp 2 + de 2 raskeste på plass 3–4 går videre. Neste heat settes opp etter kontroll.", "Prologue → 30 athletes → 5 quarterfinals → 2 semifinals → final. Top 2 plus the 2 fastest in places 3–4 advance. Review before assigning the next heat.")}</p>
      ${this.config.classes.map((c, ci) => html`<section class="t0-setup-item-card grid gap-4">
        <div class="flex justify-between items-center gap-2"><h3 class="font-bold">${c.cat}</h3>
          <button type="button" class="t0-btn-secondary" @click=${() => this.#change(d => d.classes.splice(ci, 1))}>${label("Fjern klasse", "Remove class")}</button></div>
        <label class="t0-field"><span class="t0-label">${label("Prologen slutter før", "Prologue evidence ends before")}</span>
          <input type="time" step="0.001" class="t0-setup-input mono" .value=${c.prologueEnd}
            @change=${(e: Event) => this.#change(d => { d.classes[ci].prologueEnd = (e.target as HTMLInputElement).value; })}></label>
        ${c.heats.map((h, hi) => {
          const patch = (values: Partial<SprintHeat>) => this.#change(d => Object.assign(d.classes[ci].heats[hi], values));
          const entry = (i: number, values: Partial<SprintEntry>) => patch({ entries: h.entries.map((x, j) => j === i ? { ...x, ...values } : x) });
          return html`<details class="t0-setup-item-card" open>
            <summary class="font-medium">${roundName(h.round)} ${h.number} · ${h.plannedStart || "—"} · ${h.entries.length}/6</summary>
            <div class="grid gap-4 mt-4">
              <div class="t0-setup-grid-2">
                <label class="t0-field"><span class="t0-label">${label("Runde", "Round")}</span><select class="t0-setup-input" .value=${h.round} @change=${(e: Event) => patch({ round: (e.target as HTMLSelectElement).value as SprintHeat["round"] })}>
                  ${(["quarterfinal", "semifinal", "final"] as const).map(r => html`<option value=${r}>${roundName(r)}</option>`)}</select></label>
                <label class="t0-field"><span class="t0-label">Heat</span><input class="t0-setup-input" type="number" min="1" max="5" .value=${String(h.number)} @change=${(e: Event) => patch({ number: Number((e.target as HTMLInputElement).value) })}></label>
                ${(["plannedStart", "end", "gun"] as const).map(field => html`<label class="t0-field"><span class="t0-label">${field === "plannedStart" ? label("Planlagt start", "Scheduled start") : field === "end" ? label("Siste mulige målpassering (før)", "Finish window ends before") : label("Faktisk skuddtid (felles)", "Actual gun time (shared)")}</span>
                  <input type="time" step="0.001" class="t0-setup-input mono" .value=${h[field] ?? ""} .placeholder=${field === "gun" ? h.plannedStart : ""} @change=${(e: Event) => patch({ [field]: (e.target as HTMLInputElement).value, ...(field === "gun" ? { gunEventId: undefined, gunEstimated: undefined } : {}) })}></label>`)}
              </div>
              <p class="text-xs text-muted-foreground">${label("Planlagt start gir ingen heattid. Registrer skuddet for å beregne resultater. Plass er kun for kontrollert målrekkefølge; la feltet stå tomt for tidsrekkefølge.", "The scheduled start does not create a heat time. Record the gun to calculate results. Place is for reviewed finish order; leave blank to rank by time.")}</p>
              ${h.entries.map((x, i) => html`<div class="grid gap-2 t0-setup-item-card">
                <label class="t0-field"><span class="t0-label">${label("Utøver", "Athlete")}</span><select class="t0-setup-input" .value=${x.athleteId} @change=${(e: Event) => entry(i, { athleteId: (e.target as HTMLSelectElement).value })}>
                  <option value="">${label("Velg utøver", "Select athlete")}</option>
                  ${this.athletes.filter(a => a.cat === c.cat).map(a => html`<option value=${a.id}>${a.bib} · ${a.gn} ${a.fn}</option>`)}</select></label>
                <div class="t0-setup-grid-2">
                  <label class="t0-field"><span class="t0-label">${label("Startnummer i heat", "Heat bib")}</span><input type="number" min="1" class="t0-setup-input mono" .value=${String(x.bib || "")} @change=${(e: Event) => entry(i, { bib: Number((e.target as HTMLInputElement).value) })}></label>
                  <label class="t0-field"><span class="t0-label">${label("Kontrollert plass", "Reviewed place")}</span><input type="number" min="1" max="6" class="t0-setup-input mono" .value=${String(x.place ?? "")} @change=${(e: Event) => entry(i, { place: Number((e.target as HTMLInputElement).value) || undefined })}></label>
                  <label class="t0-field"><span class="t0-label">Status</span><select class="t0-setup-input" .value=${x.status ?? ""} @change=${(e: Event) => entry(i, { status: ((e.target as HTMLSelectElement).value || undefined) as SprintEntry["status"] })}><option value="">${label("Automatisk", "Automatic")}</option>${["DNS", "DNF", "DSQ"].map(s => html`<option>${s}</option>`)}</select></label>
                </div>
                <button type="button" class="t0-btn-secondary" @click=${() => patch({ entries: h.entries.filter((_, j) => j !== i) })}>${label("Fjern utøver", "Remove athlete")}</button>
              </div>`)}
              <div class="flex flex-wrap gap-2"><button type="button" class="t0-btn-secondary" ?disabled=${h.entries.length >= 6} @click=${() => patch({ entries: [...h.entries, { athleteId: "", bib: 0 }] })}>${label("Legg til utøver", "Add athlete")}</button>
              <button type="button" class="t0-btn-secondary" @click=${() => this.#change(d => d.classes[ci].heats.splice(hi, 1))}>${label("Fjern heat", "Remove heat")}</button></div>
            </div>
          </details>`;
        })}
        <button type="button" class="t0-btn-secondary" ?disabled=${c.heats.length >= 8} @click=${() => this.#change(d => {
          const round = c.heats.length < 5 ? "quarterfinal" : c.heats.length < 7 ? "semifinal" : "final";
          d.classes[ci].heats.push({ id: crypto.randomUUID(), round, number: c.heats.filter(h => h.round === round).length + 1, plannedStart: "", end: "", entries: [] });
        })}>${label("Legg til heat", "Add heat")}</button>
      </section>`)}
      <label class="t0-field"><span class="t0-label">${label("Legg til sprintklasse", "Add sprint class")}</span><select class="t0-setup-input" .value=${""} @change=${(e: Event) => {
        const cat = (e.target as HTMLSelectElement).value;
        if (cat) this.#change(d => d.classes.push({ cat, prologueEnd: "", heats: [] }));
      }}><option value="">${label("Velg klasse", "Select class")}</option>${cats.map(c => html`<option>${c}</option>`)}</select></label>
    </div>`;
  }
}
