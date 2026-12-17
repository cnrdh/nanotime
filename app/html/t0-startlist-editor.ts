import "../css/operator-startlist.css";

import { html, LitElement, type PropertyValues } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import type { Starter } from "t0/server/types.ts";
import type { TimeSignalJson } from "t0/server/timing/signal_event.ts";
import {
  type DuplicateBibConflict,
  type DuplicateBibEntry,
  findDuplicateBibConflicts,
  type NormalizedStarterFields,
  normalizeStarterInput,
  parseStartlistText,
  type StarterInput,
} from "t0/server/helpers/startlist_import.ts";
import { apiUrl } from "../helpers/t0api.ts";
import type { T0RaceContext } from "./context.ts";

type EditorTab = "add" | "import";
type ImportFormatMode = "auto" | "csv" | "json";

export const deleteRaceStarter = async (
  raceId: string,
  athleteId: string,
  currentAthletes: readonly Starter[],
): Promise<Starter[]> => {
  const res = await fetch(
    apiUrl(
      `/race/${encodeURIComponent(raceId)}/athletes/${
        encodeURIComponent(athleteId)
      }`,
    ),
    {
      method: "DELETE",
      credentials: "same-origin",
    },
  );
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    error?: string;
  };
  if (!res.ok) {
    throw new Error(data.error || `Delete failed (HTTP ${res.status})`);
  }
  return currentAthletes.filter((a) => a.id !== athleteId);
};

const detectImportFormat = (
  mode: ImportFormatMode,
  text: string,
): "csv" | "json" => {
  switch (mode) {
    case "csv":
      return "csv";
    case "json":
      return "json";
    case "auto": {
      const trimmed = text.trim();
      return trimmed.startsWith("[") || trimmed.startsWith("{")
        ? "json"
        : "csv";
    }
  }
};

const renderConflictEntry = (
  entry: DuplicateBibEntry,
  label: string,
  lang: string,
) => {
  const fullName = `${entry.gn ?? ""} ${entry.fn ?? ""}`.trim() || "—";
  return html`
    <div class="t0-op-conflict-entry">
      <span class="t0-op-conflict-source">${label}</span>
      <strong>${fullName}</strong>
      <div class="t0-op-conflict-meta mono">
        <span>${lang === "nb" ? "Startnr" : "Bib"}: #${entry.bib}</span>
        <span>${lang === "nb" ? "Klasse" : "Class"}: ${entry.cat || "—"}</span>
        <span>${lang === "nb" ? "Klubb" : "Club"}: ${entry.club || "—"}</span>
        <span>${lang === "nb" ? "Starttid" : "Start"}: ${entry.startplanned || "—"}</span>
        <span>emiTag: ${entry.emiTag || "—"}</span>
      </div>
    </div>
  `;
};

const renderDuplicateConflicts = (
  conflicts: DuplicateBibConflict[],
  lang: string,
) => {
  if (conflicts.length === 0) return null;
  const heading = lang === "nb"
    ? `Duplikat startnummer (${conflicts.length}) — kan ikke lagre før konfliktene er løst`
    : `Duplicate bib conflict (${conflicts.length}) — resolve before saving`;

  return html`
    <div class="t0-op-alert" role="alert">
      <p class="t0-op-alert-title">${heading}</p>
      <div class="t0-op-conflict-list">
        ${conflicts.map((c) => {
          const existingLabel = c.source === "batch"
            ? (lang === "nb" ? "Første i import" : "First in import")
            : (lang === "nb" ? "Eksisterende deltaker" : "Existing starter");
          const incomingLabel = c.source === "batch"
            ? (lang === "nb" ? "Duplikat i import" : "Duplicate in import")
            : (lang === "nb" ? "Ny / oppdatert" : "Incoming");
          return html`
            <div class="t0-op-conflict-item">
              <div class="t0-op-conflict-bib mono">
                ${lang === "nb" ? "Startnummer" : "Bib"} #${c.bib}
              </div>
              <div class="t0-op-conflict-pair">
                ${renderConflictEntry(c.existing, existingLabel, lang)}
                ${renderConflictEntry(c.incoming, incomingLabel, lang)}
              </div>
            </div>
          `;
        })}
      </div>
    </div>
  `;
};

declare global {
  interface HTMLElementTagNameMap {
    "t0-startlist-editor": T0StartlistEditor;
  }
}

@customElement("t0-startlist-editor")
export class T0StartlistEditor extends LitElement {
  @property({ attribute: false })
  accessor race: T0RaceContext = {};

  @property({ type: String })
  accessor lang = "nb";

  @property({ type: String })
  accessor mode: "create" | "edit" = "create";

  @property({ type: String })
  accessor initialTab: EditorTab = "add";

  @property({ attribute: false })
  accessor starter: Starter | null = null;

  @state()
  accessor #activeTab: EditorTab = "add";

  @state()
  accessor #bib = "";

  @state()
  accessor #gn = "";

  @state()
  accessor #fn = "";

  @state()
  accessor #startplanned = "";

  @state()
  accessor #cat = "";

  @state()
  accessor #club = "";

  @state()
  accessor #emiTag = "";

  @state()
  accessor #gender = "";

  @state()
  accessor #group = "";

  @state()
  accessor #status = "";

  @state()
  accessor #bulkFormat: ImportFormatMode = "auto";

  @state()
  accessor #bulkText = "";

  @state()
  accessor #bulkFileName = "";

  @state()
  accessor #submitting = false;

  @state()
  accessor #error = "";

  @state()
  accessor #success = "";

  @state()
  accessor #conflicts: DuplicateBibConflict[] = [];

  #editInitialEmiTag = "";

  override createRenderRoot() {
    return this;
  }

  override willUpdate(changed: PropertyValues) {
    if (this.mode === "create" && changed.has("initialTab")) {
      this.#activeTab = this.initialTab;
      this.#clearMessages();
    }
    if (this.mode === "edit" && changed.has("starter") && this.starter) {
      const s = this.starter;
      this.#bib = s.bib !== undefined && s.bib !== null ? String(s.bib) : "";
      this.#gn = s.gn ?? "";
      this.#fn = s.fn ?? "";
      this.#startplanned = s.startplanned ?? "";
      this.#cat = s.cat ?? "";
      this.#club = s.club ?? "";
      const initialEmiTag = s.tag1?.trim() || s.tags?.[0]?.trim() || "";
      this.#emiTag = initialEmiTag;
      this.#editInitialEmiTag = initialEmiTag;
      this.#gender = s.gender ?? "";
      this.#group = s.group ?? "";
      this.#status = s.status ?? "";
      this.#error = "";
      this.#success = "";
      this.#conflicts = [];
    }
  }

  #clearMessages() {
    this.#error = "";
    this.#success = "";
    this.#conflicts = [];
  }

  #buildFormInput(): StarterInput {
    return {
      bib: this.#bib.trim() === "" ? undefined : this.#bib.trim(),
      gn: this.#gn,
      fn: this.#fn,
      startplanned: this.#startplanned,
      cat: this.#cat,
      club: this.#club,
      emiTag: this.#emiTag.trim(),
      gender: this.#gender,
      group: this.#group,
      ...(this.mode === "edit" ? { status: this.#status } : {}),
    };
  }

  #resetAddForm() {
    this.#bib = "";
    this.#gn = "";
    this.#fn = "";
    this.#startplanned = "";
    this.#cat = "";
    this.#club = "";
    this.#emiTag = "";
    this.#gender = "";
    this.#group = "";
    this.#status = "";
  }

  #emitStartlistUpdated(athletes: Starter[], tagEvent?: TimeSignalJson) {
    this.dispatchEvent(
      new CustomEvent("t0-startlist-updated", {
        bubbles: true,
        composed: true,
        detail: {
          athletes,
          ...(tagEvent ? { tagEvent } : {}),
        },
      }),
    );
  }

  #analyzeBulkInput(): {
    format: "csv" | "json";
    normalized: NormalizedStarterFields[];
    parseErrors: string[];
    conflicts: DuplicateBibConflict[];
  } {
    const format = detectImportFormat(this.#bulkFormat, this.#bulkText);
    if (!this.#bulkText.trim()) {
      return { format, normalized: [], parseErrors: [], conflicts: [] };
    }
    const parsed = parseStartlistText(format, this.#bulkText);
    if (!parsed.ok) {
      return {
        format,
        normalized: [],
        parseErrors: parsed.errors,
        conflicts: [],
      };
    }
    const normalized: NormalizedStarterFields[] = [];
    const errors: string[] = [];
    for (let i = 0; i < parsed.starters.length; i++) {
      const res = normalizeStarterInput(parsed.starters[i], i);
      if ("value" in res && res.ok) normalized.push(res.value);
      else if ("error" in res) errors.push(res.error);
    }
    const conflicts = findDuplicateBibConflicts(
      this.race?.athletes ?? [],
      normalized,
    );
    return { format, normalized, parseErrors: errors, conflicts };
  }

  async #onFileSelected(e: Event) {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    this.#clearMessages();
    this.#bulkFileName = file.name;
    const text = await file.text();
    this.#bulkText = text;
    if (file.name.toLowerCase().endsWith(".json")) {
      this.#bulkFormat = "json";
    } else if (file.name.toLowerCase().endsWith(".csv")) {
      this.#bulkFormat = "csv";
    } else {
      this.#bulkFormat = "auto";
    }
  }

  #onSubmitSingle = async (e: SubmitEvent) => {
    e.preventDefault();
    if (this.#submitting) return;
    const raceId = this.race?.id;
    if (!raceId) return;

    this.#clearMessages();
    const rawInput = this.#buildFormInput();
    const norm = normalizeStarterInput(rawInput);
    if (!norm.ok) {
      this.#error = "error" in norm ? norm.error : "Invalid starter input";
      return;
    }

    const existing = this.race?.athletes ?? [];
    const excludeId = this.mode === "edit" ? this.starter?.id : undefined;
    const localConflicts = findDuplicateBibConflicts(
      existing,
      [norm.value],
      excludeId,
    );
    if (localConflicts.length > 0) {
      this.#conflicts = localConflicts;
      return;
    }

    this.#submitting = true;
    try {
      if (this.mode === "edit" && this.starter) {
        const nextEmiTag = this.#emiTag.trim();
        const patchBody: Record<string, unknown> = {
          bib: norm.value.bib ?? null,
          gn: norm.value.gn,
          fn: norm.value.fn,
          startplanned: norm.value.startplanned,
          cat: norm.value.cat,
          club: norm.value.club ?? "",
          group: norm.value.group ?? "",
          gender: norm.value.gender,
          status: norm.value.status ?? null,
        };
        if (nextEmiTag !== this.#editInitialEmiTag) {
          patchBody.emiTag = nextEmiTag;
        }
        const res = await fetch(
          apiUrl(
            `/race/${encodeURIComponent(raceId)}/athletes/${
              encodeURIComponent(this.starter.id)
            }`,
          ),
          {
            method: "PATCH",
            credentials: "same-origin",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(patchBody),
          },
        );
        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          error?: string;
          code?: string;
          conflicts?: DuplicateBibConflict[];
          starter?: Starter;
          tagEvent?: TimeSignalJson;
        };
        if (res.status === 409 && Array.isArray(data.conflicts)) {
          this.#conflicts = data.conflicts;
          return;
        }
        if (!res.ok || !data.starter) {
          this.#error = data.error || `Save failed (HTTP ${res.status})`;
          return;
        }
        const updatedStarter = data.starter;
        const nextAthletes = existing.map((a) =>
          a.id === updatedStarter.id ? updatedStarter : a
        );
        this.#emitStartlistUpdated(nextAthletes, data.tagEvent);
        this.dispatchEvent(
          new CustomEvent("t0-edit-done", { bubbles: true, composed: true }),
        );
      } else {
        const res = await fetch(
          apiUrl(`/race/${encodeURIComponent(raceId)}/athletes`),
          {
            method: "POST",
            credentials: "same-origin",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ starter: rawInput }),
          },
        );
        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          error?: string;
          code?: string;
          conflicts?: DuplicateBibConflict[];
          athletes?: Starter[];
        };
        if (res.status === 409 && Array.isArray(data.conflicts)) {
          this.#conflicts = data.conflicts;
          return;
        }
        if (!res.ok || !Array.isArray(data.athletes)) {
          this.#error = data.error || `Add failed (HTTP ${res.status})`;
          return;
        }
        this.#resetAddForm();
        this.#success = this.lang === "nb"
          ? `La til ${data.athletes.length} deltaker`
          : `Added ${data.athletes.length} starter`;
        this.#emitStartlistUpdated([...existing, ...data.athletes]);
      }
    } catch (err) {
      this.#error = err instanceof Error ? err.message : String(err);
    } finally {
      this.#submitting = false;
    }
  };

  #onSubmitBulk = async (e: SubmitEvent) => {
    e.preventDefault();
    if (this.#submitting) return;
    const raceId = this.race?.id;
    if (!raceId) return;

    this.#clearMessages();
    const analysis = this.#analyzeBulkInput();
    if (analysis.parseErrors.length > 0) {
      this.#error = analysis.parseErrors[0];
      return;
    }
    if (analysis.normalized.length === 0) {
      this.#error = this.lang === "nb"
        ? "Lim inn eller velg en fil med minst én deltaker."
        : "Paste CSV/JSON or choose a file with at least one athlete.";
      return;
    }
    if (analysis.conflicts.length > 0) {
      this.#conflicts = analysis.conflicts;
      return;
    }

    this.#submitting = true;
    try {
      const res = await fetch(
        apiUrl(`/race/${encodeURIComponent(raceId)}/athletes`),
        {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            format: analysis.format,
            text: this.#bulkText,
          }),
        },
      );
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        code?: string;
        conflicts?: DuplicateBibConflict[];
        added?: number;
        athletes?: Starter[];
      };
      if (res.status === 409 && Array.isArray(data.conflicts)) {
        this.#conflicts = data.conflicts;
        return;
      }
      if (!res.ok || !Array.isArray(data.athletes)) {
        this.#error = data.error || `Import failed (HTTP ${res.status})`;
        return;
      }
      this.#bulkText = "";
      this.#bulkFileName = "";
      this.#success = this.lang === "nb"
        ? `Importerte ${data.athletes.length} deltakere`
        : `Imported ${data.athletes.length} starters`;
      this.#emitStartlistUpdated([
        ...(this.race?.athletes ?? []),
        ...data.athletes,
      ]);
    } catch (err) {
      this.#error = err instanceof Error ? err.message : String(err);
    } finally {
      this.#submitting = false;
    }
  };

  #renderStarterFields(isEdit: boolean) {
    const nb = this.lang === "nb";
    const groupOptions = (this.race?.groups ?? [])
      .map((g) => g.name)
      .filter(Boolean);

    return html`
      <div class="t0-op-fields-grid">
        <div class="t0-op-field">
          <label class="t0-op-label">${nb ? "Startnr" : "Bib"}</label>
          <input
            name="bib"
            type="number"
            min="0"
            max="999999"
            step="1"
            class="t0-op-input mono"
            placeholder="101"
            .value="${this.#bib}"
            @input="${(e: InputEvent) => {
              this.#bib = (e.target as HTMLInputElement).value;
            }}"
          />
        </div>

        <div class="t0-op-field">
          <label class="t0-op-label">${nb ? "Fornavn" : "First name"}</label>
          <input
            name="gn"
            type="text"
            required
            class="t0-op-input"
            placeholder="${nb ? "Martine" : "Ada"}"
            .value="${this.#gn}"
            @input="${(e: InputEvent) => {
              this.#gn = (e.target as HTMLInputElement).value;
            }}"
          />
        </div>

        <div class="t0-op-field">
          <label class="t0-op-label">${nb ? "Etternavn" : "Last name"}</label>
          <input
            name="fn"
            type="text"
            class="t0-op-input"
            placeholder="${nb ? "Nitteberg" : "Lovelace"}"
            .value="${this.#fn}"
            @input="${(e: InputEvent) => {
              this.#fn = (e.target as HTMLInputElement).value;
            }}"
          />
        </div>

        <div class="t0-op-field">
          <label class="t0-op-label">${nb ? "Starttid" : "Start time"}</label>
          <input
            name="startplanned"
            type="text"
            class="t0-op-input mono"
            placeholder="10:00:00"
            .value="${this.#startplanned}"
            @input="${(e: InputEvent) => {
              this.#startplanned = (e.target as HTMLInputElement).value;
            }}"
          />
        </div>

        <div class="t0-op-field">
          <label class="t0-op-label">${nb ? "Klasse" : "Class"}</label>
          <input
            name="cat"
            type="text"
            class="t0-op-input"
            placeholder="K Senior"
            .value="${this.#cat}"
            @input="${(e: InputEvent) => {
              this.#cat = (e.target as HTMLInputElement).value;
            }}"
          />
        </div>

        <div class="t0-op-field">
          <label class="t0-op-label">${nb ? "Klubb" : "Club"}</label>
          <input
            name="club"
            type="text"
            class="t0-op-input"
            placeholder="Tromsø SK"
            .value="${this.#club}"
            @input="${(e: InputEvent) => {
              this.#club = (e.target as HTMLInputElement).value;
            }}"
          />
        </div>

        <div class="t0-op-field">
          <label class="t0-op-label">${nb ? "Brikke (emiTag)" : "Chip (emiTag)"}</label>
          <input
            name="emiTag"
            type="text"
            class="t0-op-input mono"
            placeholder="4383071"
            .value="${this.#emiTag}"
            @input="${(e: InputEvent) => {
              this.#emiTag = (e.target as HTMLInputElement).value;
            }}"
          />
        </div>

        <div class="t0-op-field">
          <label class="t0-op-label">${nb ? "Kjønn" : "Gender"}</label>
          <select
            name="gender"
            class="t0-op-select"
            .value="${this.#gender}"
            @change="${(e: Event) => {
              this.#gender = (e.target as HTMLSelectElement).value;
            }}"
          >
            <option value="">${nb ? "Ikke oppgitt" : "Unspecified"}</option>
            <option value="f">${nb ? "Kvinne (f)" : "Women (f)"}</option>
            <option value="m">${nb ? "Mann (m)" : "Men (m)"}</option>
          </select>
        </div>

        ${groupOptions.length > 0 || isEdit
          ? html`
            <div class="t0-op-field">
              <label class="t0-op-label">${nb ? "Distanse / løype" : "Course"}</label>
              <input
                name="group"
                type="text"
                list="t0-op-course-list"
                class="t0-op-input"
                placeholder="5 km"
                .value="${this.#group}"
                @input="${(e: InputEvent) => {
                  this.#group = (e.target as HTMLInputElement).value;
                }}"
              />
              <datalist id="t0-op-course-list">
                ${groupOptions.map((g) => html`<option value="${g}"></option>`)}
              </datalist>
            </div>
          `
          : null}

        ${isEdit
          ? html`
            <div class="t0-op-field">
              <label class="t0-op-label">Status</label>
              <select
                name="status"
                class="t0-op-select"
                .value="${this.#status}"
                @change="${(e: Event) => {
                  this.#status = (e.target as HTMLSelectElement).value;
                }}"
              >
                <option value="">${nb ? "Aktiv (ingen)" : "Active (none)"}</option>
                <option value="DNS">DNS</option>
                <option value="DNF">DNF</option>
                <option value="DSQ">DSQ</option>
                <option value="LPD">LPD</option>
                <option value="FIN">FIN</option>
              </select>
            </div>
          `
          : null}
      </div>
    `;
  }

  #renderBulkImport() {
    const nb = this.lang === "nb";
    const analysis = this.#analyzeBulkInput();
    const previewConflicts = analysis.conflicts.length > 0
      ? analysis.conflicts
      : this.#conflicts;

    return html`
      <form class="t0-op-form" @submit="${this.#onSubmitBulk}">
        <div class="t0-op-fields-grid">
          <div class="t0-op-field">
            <label class="t0-op-label">${nb ? "Format" : "Format"}</label>
            <select
              name="format"
              class="t0-op-select"
              .value="${this.#bulkFormat}"
              @change="${(e: Event) => {
                this.#bulkFormat = (e.target as HTMLSelectElement)
                  .value as ImportFormatMode;
              }}"
            >
              <option value="auto">${nb ? "Auto (CSV / JSON)" : "Auto-detect"}</option>
              <option value="csv">CSV (, ; tab)</option>
              <option value="json">JSON</option>
            </select>
          </div>

          <div class="t0-op-field">
            <label class="t0-op-label">${nb ? "Last opp fil (.csv, .json, .txt)" : "Upload file (.csv, .json, .txt)"}</label>
            <input
              type="file"
              accept=".csv,.json,.txt,text/csv,application/json,text/plain"
              class="t0-op-file-input"
              @change="${(e: Event) => void this.#onFileSelected(e)}"
            />
          </div>
        </div>

        <div class="t0-op-field t0-op-field-wide">
          <label class="t0-op-label">
            ${nb
              ? "Lim inn CSV (med overskrifter som bib, gn, fn, startplanned, cat, club, emiTag) eller JSON"
              : "Paste CSV (headers e.g. bib, gn, fn, startplanned, cat, club, emiTag) or JSON"}
          </label>
          <textarea
            name="bulkText"
            class="t0-op-textarea"
            placeholder="bib,gn,fn,startplanned,cat,club,emiTag&#10;101,Ada,Lovelace,10:00:00,K Senior,Tromsø SK,4383071"
            .value="${this.#bulkText}"
            @input="${(e: InputEvent) => {
              this.#clearMessages();
              this.#bulkText = (e.target as HTMLTextAreaElement).value;
            }}"
          ></textarea>
        </div>

        ${this.#bulkText.trim()
          ? html`
            <div class="t0-op-preview-bar">
              <span>
                ${analysis.parseErrors.length > 0
                  ? analysis.parseErrors[0]
                  : nb
                  ? `Klar til import (${analysis.format.toUpperCase()}): ${analysis.normalized.length} deltakere${this.#bulkFileName ? ` · ${this.#bulkFileName}` : ""}`
                  : `Ready to import (${analysis.format.toUpperCase()}): ${analysis.normalized.length} starters${this.#bulkFileName ? ` · ${this.#bulkFileName}` : ""}`}
              </span>
              <span class="mono">
                ${analysis.conflicts.length > 0
                  ? (nb
                    ? `${analysis.conflicts.length} duplikat(er)`
                    : `${analysis.conflicts.length} duplicate(s)`)
                  : ""}
              </span>
            </div>
          `
          : null}

        ${renderDuplicateConflicts(previewConflicts, this.lang)}

        ${this.#error
          ? html`<p class="t0-op-alert" role="alert">${this.#error}</p>`
          : null}

        ${this.#success
          ? html`<p class="t0-op-success">${this.#success}</p>`
          : null}

        <div class="t0-op-actions">
          <button
            type="submit"
            class="t0-op-btn-primary"
            ?disabled="${this.#submitting}"
          >
            ${this.#submitting
              ? (nb ? "Importerer…" : "Importing…")
              : (nb ? "Importer deltakere" : "Import starters")}
          </button>
        </div>
      </form>
    `;
  }

  override render() {
    const nb = this.lang === "nb";

    if (this.mode === "edit") {
      return html`
        <section class="t0-op-panel t0-op-inline-edit">
          <form class="t0-op-form" @submit="${this.#onSubmitSingle}">
            ${this.#renderStarterFields(true)}
            ${renderDuplicateConflicts(this.#conflicts, this.lang)}
            ${this.#error
              ? html`<p class="t0-op-alert" role="alert">${this.#error}</p>`
              : null}
            <div class="t0-op-actions">
              <button
                type="submit"
                class="t0-op-btn-primary"
                ?disabled="${this.#submitting}"
              >
                ${this.#submitting
                  ? (nb ? "Lagrer…" : "Saving…")
                  : (nb ? "Lagre endringer" : "Save changes")}
              </button>
              <button
                type="button"
                class="t0-op-btn-secondary"
                @click="${() => {
                  this.dispatchEvent(
                    new CustomEvent("t0-edit-cancel", {
                      bubbles: true,
                      composed: true,
                    }),
                  );
                }}"
              >
                ${nb ? "Avbryt" : "Cancel"}
              </button>
            </div>
          </form>
        </section>
      `;
    }

    return html`
      <section class="t0-op-panel">
        <header class="t0-op-header">
          <h2 class="t0-op-title">
            ${nb ? "Administrer startliste" : "Manage start list"}
          </h2>
          <div class="t0-op-mode-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              class="t0-op-btn-secondary"
              aria-selected="${this.#activeTab === "add"}"
              aria-pressed="${this.#activeTab === "add"}"
              @click="${() => {
                this.#clearMessages();
                this.#activeTab = "add";
              }}"
            >
              ${nb ? "Legg til deltaker" : "Add athlete"}
            </button>
            <button
              type="button"
              role="tab"
              class="t0-op-btn-secondary"
              aria-selected="${this.#activeTab === "import"}"
              aria-pressed="${this.#activeTab === "import"}"
              @click="${() => {
                this.#clearMessages();
                this.#activeTab = "import";
              }}"
            >
              ${nb ? "Masseimport CSV / JSON" : "Bulk import CSV / JSON"}
            </button>
          </div>
        </header>

        ${this.#activeTab === "import"
          ? this.#renderBulkImport()
          : html`
            <form class="t0-op-form" @submit="${this.#onSubmitSingle}">
              ${this.#renderStarterFields(false)}
              ${renderDuplicateConflicts(this.#conflicts, this.lang)}
              ${this.#error
                ? html`<p class="t0-op-alert" role="alert">${this.#error}</p>`
                : null}
              ${this.#success
                ? html`<p class="t0-op-success">${this.#success}</p>`
                : null}
              <div class="t0-op-actions">
                <button
                  type="submit"
                  class="t0-op-btn-primary"
                  ?disabled="${this.#submitting}"
                >
                  ${this.#submitting
                    ? (nb ? "Legger til…" : "Adding…")
                    : (nb ? "Legg til deltaker" : "Add athlete")}
                </button>
              </div>
            </form>
          `}
      </section>
    `;
  }
}
