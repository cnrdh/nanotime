import "../css/sprint.css";
import { canEditRace } from "../helpers/race_auth.ts";
import type { Race } from "t0/server/types.ts";
import { html, LitElement } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { consume } from "@lit/context";
import { context, raceContext, type T0AppContext, type T0RaceContext } from "./context.ts";
import { raceResolution } from "../helpers/duration.ts";
import { formatClockMsNs } from "t0/server/helpers/fast_time.ts";
import type { SprintRound, SprintEntry, SprintHeat } from "t0/server/timing/sprint_types.ts";
import { sprintRows } from "./sprint_rows.ts";
import { t0Icon } from "./icon.ts";
import { filterSprintResults } from "../helpers/sprint_filter.ts";
import type { SprintClassResult } from "t0/server/timing/sprint.ts";

/** Shared heat board on results and startlists. Prologue remains in the normal views. */
@customElement("t0-sprint")
export class T0Sprint extends LitElement {
  @consume({ context: raceContext, subscribe: true }) @state() accessor race!: T0RaceContext;
  @consume({ context, subscribe: true }) @state() accessor context!: T0AppContext;
  @property({ attribute: false }) accessor visibleClasses: SprintClassResult[] | undefined;
  @state() accessor #saving = "";
  @state() accessor #editingStart = "";
  @state() accessor #heatExpansion = new Map<string, boolean>();
  @state() accessor #error = "";
  #isHeatOpen(heat: Pick<SprintHeat, "id" | "round">): boolean {
    return this.#heatExpansion.get(heat.id) ?? heat.round === "final";
  }
  async #saveStart(heatId: string, gun: string | null, expectedGun: string | null) {
    if (await this.#patchRace(heatId, { sprintHeatStart: { heatId, gun, expectedGun } })) this.#editingStart = "";
  }
  async #saveQualification(heatId: string, athleteId: string, qualification: SprintEntry["qualification"] | null, expectedQualification: SprintEntry["qualification"] | null) {
    await this.#patchRace(heatId, { sprintQualification: { heatId, athleteId, qualification, expectedQualification } });
  }
  async #patchRace(heatId: string, patch: Record<string, unknown>): Promise<boolean> {
    this.#saving = heatId; this.#error = "";
    try {
      const res = await fetch(`/api/race/${encodeURIComponent(this.race.id!)}`, {
        method: "PATCH", credentials: "same-origin", headers: { "content-type": "application/json" },
        body: JSON.stringify(patch),
      });
      const data = await res.json() as { race?: Race; error?: string };
      if (!res.ok || !data.race) throw new Error(data.error || "Could not save heat");
      this.dispatchEvent(new CustomEvent("t0-race-updated", { detail: { race: data.race }, bubbles: true, composed: true }));
      return true;
    } catch (error) { this.#error = error instanceof Error ? error.message : String(error); return false; }
    finally { this.#saving = ""; }
  }
  override createRenderRoot() { return this; }
  override render() {
    const en = this.context?.lang === "en", label = (nb: string, english: string) => en ? english : nb;
    const canEdit = canEditRace(this.context?.auth?.user, this.race);
    const state = this.race?.machine?.getSprintResults();
    const resolution = raceResolution(this.race);
    const compact = this.race?.filters?.viewMode === "compact";
    const roundName = (round: SprintRound) => round === "quarterfinal" ? label("Kvartfinaler", "Quarterfinals") : round === "semifinal" ? label("Semifinaler", "Semifinals") : label("Finale", "Final");
    const heatName = (round: SprintRound, number: number) => round === "final"
      ? label("Finale", "Final")
      : `${round === "quarterfinal" ? label("Kvartfinale", "Quarterfinal") : label("Semifinale", "Semifinal")} ${number}`;
    const qualificationHelp = (qualification: "Q" | "q", manual: boolean) => `${qualification === "Q"
      ? label("Q: topp 2 i heatet", "Q: top 2 in the heat")
      : label("q: videre på tid fra plass 3–4", "q: time qualifier from places 3–4")}. ${manual
      ? label("Manuelt kvalifisert.", "Manually qualified.")
      : label("Foreløpig til målrekkefølgen er kontrollert.", "Provisional until finish order is reviewed.")}`;
    const fullHeats = new Map(state?.classes.flatMap(c => c.heats.map(h => [h.heat.id, h] as const)) ?? []);
    const classes = this.visibleClasses ?? filterSprintResults(state?.classes ?? [], this.race?.athletes ?? [], this.race?.filters, this.race?.geoIndex);
    return html`<div class="grid gap-6 py-4">
      ${this.#error ? html`<p role="alert" class="t0-form-error">${this.#error}</p>` : null}
      ${!classes.length ? html`<p>${state?.classes.length ? label("Ingen heat samsvarer med filtrene.", "No heats match the filters.") : label("Ingen heat satt opp ennå. Legg til sprintklasser og heat i innstillingene.", "No heats configured yet. Add sprint classes and heats in settings.")}</p>` : null}
      ${classes.map(c => html`<section class="grid gap-4"><h2 class="text-xl font-bold">${c.cat}</h2>
        ${(["final", "semifinal", "quarterfinal"] as const).map(round => {
          const heats = c.heats.filter(h => h.heat.round === round).sort((a, b) => a.heat.number - b.heat.number);
          if (!heats.length) return null;
          const qualification = c.qualifications.find(q => q.round === round);
          return html`<section class="grid gap-3"><div class="flex flex-wrap items-baseline gap-3"><h3 class="font-bold">${roundName(round)}</h3>
            ${qualification ? html`<span class="text-xs text-muted-foreground">${qualification.automatic.length + qualification.luckyLosers.length}/${round === "quarterfinal" ? 12 : 6} ${label("videre · foreløpig", "qualifying · provisional")}
              ${qualification.issues.some(i => i.startsWith("finish-order:") || i === "lucky-loser-tie") ? html` · ${label("Lik tid – kontroller kvalifisering", "Tied times – review qualification")}` : null}
              ${qualification.issues.some(i => i === "too-many-lucky-losers" || i.startsWith("too-many-direct:")) || qualification.automatic.length + qualification.luckyLosers.length > (round === "quarterfinal" ? 12 : 6) ? html` · ${label("For mange kvalifiserte", "Too many qualifiers")}` : null}</span>` : null}</div>
            <div class=${`t0-sprint-heats grid gap-4${round === "final" ? "" : " lg:grid-cols-2"}`}>${heats.map(({ heat, gunNs, rows, issues }) => html`<article class="t0-sprint-heat grid gap-3">
              <header class="t0-sprint-heat-header">
                <button type="button" class="t0-sprint-heat-toggle" aria-expanded=${this.#isHeatOpen(heat)} aria-controls=${`rows-${heat.id}`}
                  @click=${() => {
                    const open = !this.#isHeatOpen(heat);
                    this.#heatExpansion = new Map(this.#heatExpansion).set(heat.id, open);
                    if (!open && this.#editingStart === heat.id) this.#editingStart = "";
                  }}>
                  ${t0Icon("chevron-down", { class: "t0-sprint-chevron" })}
                  <strong>${heatName(round, heat.number)}</strong>
                  <span class="t0-sprint-clock text-sm text-muted-foreground" title=${`${label("Planlagt start", "Scheduled start")}: ${heat.plannedStart}`}>
                  ${t0Icon("clock")}
                  <span class="mono">${gunNs === null ? heat.plannedStart : formatClockMsNs(gunNs, this.race?.active?.timeZone ?? "Europe/Oslo")}</span>
                  ${gunNs === null || heat.gunEstimated ? html`<span class="text-xs">${gunNs === null ? label("planlagt", "scheduled") : label("antatt", "estimated")}</span>` : null}
                  </span>
                </button>
                ${canEdit ? html`<button type="button" class="t0-sprint-edit" aria-label=${`${label("Endre starttid", "Edit start time")} · ${heatName(round, heat.number)}`}
                  aria-expanded=${this.#editingStart === heat.id} aria-controls=${`start-${heat.id}`} ?disabled=${!!this.#saving}
                  @click=${async () => {
                    this.#editingStart = this.#editingStart === heat.id ? "" : heat.id;
                    if (this.#editingStart) {
                      this.#heatExpansion = new Map(this.#heatExpansion).set(heat.id, true);
                      await this.updateComplete; this.querySelector<HTMLInputElement>('form input[name="gun"]')?.focus();
                    }
                  }}>${this.#editingStart === heat.id ? label("Lukk", "Close") : label("Endre", "Edit")}</button>` : null}
              </header>
              ${canEdit && this.#editingStart === heat.id ? html`<form id=${`start-${heat.id}`} class="t0-sprint-start-editor flex flex-wrap gap-2 items-end" @submit=${(e: SubmitEvent) => {
                e.preventDefault(); const value = String(new FormData(e.currentTarget as HTMLFormElement).get("gun") ?? "");
                if (value) void this.#saveStart(heat.id, value, heat.gun ?? null);
              }}>
                <label class="t0-field"><span class="t0-label">${heat.gun ? label("Felles starttid", "Shared start time") : label("Foreslått starttid", "Suggested start time")}</span>
                  <input name="gun" type="time" step="0.001" class="t0-sprint-input mono" .value=${heat.gun ?? heat.plannedStart} ?disabled=${!!this.#saving}></label>
                <button type="submit" class="t0-btn-primary" ?disabled=${!!this.#saving}>${label("Lagre start", "Save start")}</button>
                <button type="button" class="t0-btn-secondary" ?disabled=${!!this.#saving} @click=${() => {
                  const now = Temporal.Now.zonedDateTimeISO(this.race?.active?.timeZone ?? "Europe/Oslo").toPlainTime().toString({ fractionalSecondDigits: 3 });
                  void this.#saveStart(heat.id, now, heat.gun ?? null);
                }}>${label("Start nå", "Start now")}</button>
                ${heat.gun ? html`<button type="button" class="t0-btn-secondary" ?disabled=${!!this.#saving} @click=${() => this.#saveStart(heat.id, null, heat.gun!)}>${label("Nullstill / tjuvstart", "Clear / false start")}</button>` : null}
              </form>` : null}
              ${rows.length ? html`<div id=${`rows-${heat.id}`}>
                ${sprintRows({
                  heat, rows: rows.filter(row => this.#isHeatOpen(heat) || row.qualification),
                  compact, lang: this.context?.lang ?? "nb", resolution,
                  leaderNs: fullHeats.get(heat.id)?.rows.find(row => row.place === 1)?.result?.usedNs ?? null,
                  openAthlete: row => this.dispatchEvent(new CustomEvent("t0-open-athlete", {
                    bubbles: true, composed: true,
                    detail: { athlete: row.athlete, rank: row.place, sprintHeatId: heat.id },
                  })),
                  qualification: row => {
                    const override = heat.entries.find(e => e.athleteId === row.athlete.id)?.qualification;
                    const fullName = `${row.athlete.gn} ${row.athlete.fn}`;
                    return canEdit && round !== "final" ? html`<div class="t0-sprint-qualification">
                    <button type="button" class="t0-sprint-qualify" role="switch" aria-checked=${!!row.qualification}
                      aria-label=${`${label("Kvalifisert", "Qualified")} · ${fullName}`}
                      title=${row.qualification ? qualificationHelp(row.qualification, override !== undefined) : override === undefined ? label("Automatisk", "Automatic") : label("Manuelt valg", "Manual choice")}
                      ?disabled=${!!this.#saving || ["DNS", "DNF", "DSQ"].includes(row.status)}
                      @click=${() => this.#saveQualification(heat.id, row.athlete.id, row.qualification ? false : (row.place === 3 || row.place === 4 ? "q" : "Q"), override ?? null)}>
                      <span class="mono">${row.qualification ?? ""}</span><span class="t0-sprint-switch-track" aria-hidden="true"></span>
                    </button>
                    ${override !== undefined ? html`<button type="button" class="t0-sprint-auto" ?disabled=${!!this.#saving}
                      aria-label=${`${label("Bruk automatisk kvalifisering", "Restore automatic qualification")} · ${fullName}`}
                      title=${label("Manuelt valg – trykk for å følge resultatene igjen", "Manual choice – click to follow live results again")}
                      @click=${() => this.#saveQualification(heat.id, row.athlete.id, null, override)}>Auto</button>` : null}
                  </div>` : row.qualification ? html`<strong class="mono text-sm" title=${qualificationHelp(row.qualification, row.qualificationSource === "operator")}>${row.qualification}</strong>` : null;
                  },
                })}
                ${!this.#isHeatOpen(heat) && !rows.some(r => r.qualification) ? html`<p class="text-xs text-muted-foreground">${round === "final" ? label("Vis resultater", "Show results") : qualification?.ready ? label("Ingen kvalifiserte i utvalget", "No qualifiers in this selection") : label("Ingen kvalifiserte ennå · åpne heatet", "No qualifiers yet · expand the heat")}</p>` : null}
              </div>` : html`<p id=${`rows-${heat.id}`} class="text-sm text-muted-foreground">${label("Startfelt ikke satt opp", "Start field not assigned")}</p>`}
              ${this.#isHeatOpen(heat) && (issues.includes("incomplete-finish-order") || issues.includes("finish-order-gap")) ? html`<p class="text-sm">${label("Målrekkefølgen må kontrolleres", "Finish order needs review")}</p>` : null}
            </article>`)}</div>
          </section>`;
        })}
      </section>`)}
    </div>`;
  }
}

export const sprintViewSwitch = (heats: boolean, lang: string, change: (value: boolean) => void) => html`
  <div class="t0-sprint-nav" role="group" aria-label="Sprint">
    <button type="button" class="t0-sprint-nav-item" aria-pressed=${!heats} @click=${() => change(false)}>${lang === "en" ? "Prologue" : "Prolog"}</button>
    <button type="button" class="t0-sprint-nav-item" aria-pressed=${heats} @click=${() => change(true)}>Heat</button>
  </div>`;

export const sprintResultsNav = (id: string, page: "prologue" | "finals", lang: string) => html`
  <nav class="t0-facet-group t0-sprint-results-nav" aria-label=${lang === "en" ? "Sprint results" : "Sprintresultater"}>
    <a class="t0-chip" aria-current=${page === "prologue" ? "page" : "false"} href=${`/race/${encodeURIComponent(id)}/results/prologue`}>${lang === "en" ? "Prologue" : "Prolog"}</a>
    <a class="t0-chip" aria-current=${page === "finals" ? "page" : "false"} href=${`/race/${encodeURIComponent(id)}/results/finals`}>${lang === "en" ? "Finals" : "Finaler"}</a>
  </nav>`;
