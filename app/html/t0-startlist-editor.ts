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
  raceStarterImportDefaults,
  type ReconciledRowStatus,
  reconcileIncomingStarters,
  type StarterInput,
} from "t0/server/helpers/startlist_import.ts";
import { apiUrl } from "../helpers/t0api.ts";
import type { T0RaceContext } from "./context.ts";
import { t0Icon } from "./icon.ts";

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
  accessor #draggingFile = false;

  @state()
  accessor #showRawText = false;

  @state()
  accessor #showAllPreview = false;

  @state()
  accessor #confirmDelete = false;

  @state()
  accessor #deleting = false;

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
      this.#confirmDelete = false;
      this.#deleting = false;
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
    toInsert: NormalizedStarterFields[];
    unchanged: NormalizedStarterFields[];
    rowStatuses: ReconciledRowStatus[];
    parseErrors: string[];
    conflicts: DuplicateBibConflict[];
    withBib: number;
    withStart: number;
    withTag: number;
    classCount: number;
  } {
    const format = detectImportFormat(this.#bulkFormat, this.#bulkText);
    if (!this.#bulkText.trim()) {
      return {
        format,
        normalized: [],
        toInsert: [],
        unchanged: [],
        rowStatuses: [],
        parseErrors: [],
        conflicts: [],
        withBib: 0,
        withStart: 0,
        withTag: 0,
        classCount: 0,
      };
    }
    const parsed = parseStartlistText(format, this.#bulkText);
    if (!parsed.ok) {
      return {
        format,
        normalized: [],
        toInsert: [],
        unchanged: [],
        rowStatuses: [],
        parseErrors: parsed.errors,
        conflicts: [],
        withBib: 0,
        withStart: 0,
        withTag: 0,
        classCount: 0,
      };
    }
    const normalized: NormalizedStarterFields[] = [];
    const errors: string[] = [];
    const defaults = raceStarterImportDefaults(this.race);
    for (let i = 0; i < parsed.starters.length; i++) {
      const res = normalizeStarterInput(parsed.starters[i], i, defaults);
      if ("value" in res && res.ok) normalized.push(res.value);
      else if ("error" in res) errors.push(res.error);
    }
    const reconciled = reconcileIncomingStarters(
      this.race?.athletes ?? [],
      normalized,
    );
    let withBib = 0;
    let withStart = 0;
    let withTag = 0;
    const classes = new Set<string>();
    for (const s of normalized) {
      if (s.bib !== undefined) withBib++;
      if (s.startplanned) withStart++;
      if (s.tags.length > 0 || s.tag1) withTag++;
      if (s.cat) classes.add(s.cat);
    }
    return {
      format,
      normalized,
      toInsert: reconciled.toInsert,
      unchanged: reconciled.unchanged,
      rowStatuses: reconciled.rowStatuses,
      parseErrors: errors,
      conflicts: reconciled.conflicts,
      withBib,
      withStart,
      withTag,
      classCount: classes.size,
    };
  }

  async #loadFile(file: File) {
    this.#clearMessages();
    this.#bulkFileName = file.name;
    this.#showRawText = false;
    this.#showAllPreview = false;
    const text = await file.text();
    this.#bulkText = text;
    const lowerName = file.name.toLowerCase();
    if (lowerName.endsWith(".json") || lowerName.endsWith(".ndjson")) {
      this.#bulkFormat = "json";
    } else if (lowerName.endsWith(".csv") || lowerName.endsWith(".tsv")) {
      this.#bulkFormat = "csv";
    } else {
      this.#bulkFormat = "auto";
    }
  }

  async #onFileSelected(e: Event) {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    await this.#loadFile(file);
    input.value = "";
  }

  #onDragOver = (e: DragEvent) => {
    e.preventDefault();
    if (!this.#draggingFile) this.#draggingFile = true;
  };

  #onDragLeave = (e: DragEvent) => {
    const current = e.currentTarget as HTMLElement | null;
    const related = e.relatedTarget as Node | null;
    if (current && related && current.contains(related)) return;
    this.#draggingFile = false;
  };

  #onFileDrop = async (e: DragEvent) => {
    e.preventDefault();
    this.#draggingFile = false;
    const file = e.dataTransfer?.files?.[0];
    if (!file) return;
    await this.#loadFile(file);
  };

  #onDeleteStarter = async () => {
    const raceId = this.race?.id;
    const starter = this.starter;
    if (!raceId || !starter || this.#deleting || this.#submitting) return;
    this.#deleting = true;
    this.#error = "";
    try {
      const nextAthletes = await deleteRaceStarter(
        raceId,
        starter.id,
        this.race?.athletes ?? [],
      );
      this.#confirmDelete = false;
      this.#emitStartlistUpdated(nextAthletes);
      this.dispatchEvent(
        new CustomEvent("t0-edit-done", { bubbles: true, composed: true }),
      );
    } catch (err) {
      this.#error = err instanceof Error ? err.message : String(err);
    } finally {
      this.#deleting = false;
    }
  };

  #onSubmitSingle = async (e: SubmitEvent) => {
    e.preventDefault();
    if (this.#submitting) return;
    const raceId = this.race?.id;
    if (!raceId) return;

    this.#clearMessages();
    const rawInput = this.#buildFormInput();
    const defaults = this.mode === "create"
      ? raceStarterImportDefaults(this.race)
      : undefined;
    const norm = normalizeStarterInput(rawInput, undefined, defaults);
    if (!norm.ok) {
      this.#error = "error" in norm ? norm.error : "Invalid starter input";
      return;
    }

    const existing = this.race?.athletes ?? [];
    if (this.mode === "edit") {
      const localConflicts = findDuplicateBibConflicts(
        existing,
        [norm.value],
        this.starter?.id,
      );
      if (localConflicts.length > 0) {
        this.#conflicts = localConflicts;
        return;
      }
    } else {
      const reconciled = reconcileIncomingStarters(existing, [norm.value]);
      if (reconciled.conflicts.length > 0) {
        this.#conflicts = reconciled.conflicts;
        return;
      }
      if (reconciled.unchanged.length > 0 && reconciled.toInsert.length === 0) {
        this.#success = this.lang === "nb"
          ? "Deltakeren finnes allerede (identisk) — ingen endring."
          : "Starter already exists (identical) — no change.";
        return;
      }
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
        unchanged?: number;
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
      const addedCount = data.athletes.length;
      const unchangedCount = data.unchanged ?? 0;
      this.#bulkText = "";
      this.#bulkFileName = "";
      this.#showRawText = false;
      this.#showAllPreview = false;
      this.#success = this.lang === "nb"
        ? unchangedCount > 0
          ? `Importerte ${addedCount} nye deltakere (${unchangedCount} identiske uendret)`
          : `Importerte ${addedCount} deltakere`
        : unchangedCount > 0
        ? `Imported ${addedCount} new starters (${unchangedCount} identical unchanged)`
        : `Imported ${addedCount} starters`;
      if (addedCount > 0) {
        this.#emitStartlistUpdated([
          ...(this.race?.athletes ?? []),
          ...data.athletes,
        ]);
      }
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
            placeholder="${nb ? "Fornavn" : "First name"}"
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
            placeholder="${nb ? "Etternavn" : "Last name"}"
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
            placeholder="${nb ? "Klubbnavn" : "Club name"}"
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
            placeholder="${nb ? "Brikkenummer" : "Tag ID"}"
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
            <option value="x">${nb ? "Åpen (x)" : "Open (x)"}</option>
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
    const hasInput = Boolean(this.#bulkText.trim());
    const parsedOk = hasInput && analysis.parseErrors.length === 0 &&
      analysis.normalized.length > 0;
    const PREVIEW_LIMIT = 8;
    const visibleRows = this.#showAllPreview
      ? analysis.normalized
      : analysis.normalized.slice(0, PREVIEW_LIMIT);
    const hiddenCount = Math.max(0, analysis.normalized.length - visibleRows.length);
    const statusLabel = (st: ReconciledRowStatus) => {
      switch (st) {
        case "new":
          return nb ? "Ny" : "New";
        case "unchanged":
          return nb ? "Identisk" : "Identical";
        case "conflict":
          return nb ? "Konflikt" : "Conflict";
      }
    };

    const showTextarea = !this.#bulkFileName || this.#showRawText;
    const canSubmit = parsedOk && previewConflicts.length === 0 &&
      analysis.toInsert.length > 0;
    const submitLabel = this.#submitting
      ? (nb ? "Importerer…" : "Importing…")
      : parsedOk && analysis.toInsert.length === 0 && analysis.unchanged.length > 0 &&
          previewConflicts.length === 0
      ? (nb
        ? `Allerede oppdatert (${analysis.unchanged.length} identiske)`
        : `Already up to date (${analysis.unchanged.length} identical)`)
      : parsedOk && analysis.toInsert.length > 0
      ? (nb
        ? `Importer ${analysis.toInsert.length} deltakere`
        : `Import ${analysis.toInsert.length} starters`)
      : (nb ? "Importer deltakere" : "Import starters");

    return html`
      <form class="t0-op-form" @submit="${this.#onSubmitBulk}">
        <label
          class="t0-op-dropzone${this.#draggingFile ? " t0-op-dropzone-dragging" : ""}${this.#bulkFileName ? " t0-op-dropzone-loaded" : ""}"
          @dragenter="${this.#onDragOver}"
          @dragover="${this.#onDragOver}"
          @dragleave="${this.#onDragLeave}"
          @drop="${(e: DragEvent) => void this.#onFileDrop(e)}"
        >
          <input
            type="file"
            accept=".csv,.tsv,.json,.ndjson,.txt,text/csv,text/tab-separated-values,application/json,application/x-ndjson,text/plain"
            class="t0-op-file-hidden"
            @change="${(e: Event) => void this.#onFileSelected(e)}"
          />
          <span class="t0-op-dropzone-icon">
            ${t0Icon(this.#bulkFileName ? "table" : "plus")}
          </span>
          ${this.#bulkFileName
            ? html`
              <span class="t0-op-dropzone-meta">
                <strong class="mono">${this.#bulkFileName}</strong>
                <span class="text-xs text-muted-foreground">
                  ${nb ? "Slipp ny fil eller klikk for å bytte" : "Drop a new file or click to replace"}
                </span>
              </span>
            `
            : html`
              <span class="t0-op-dropzone-meta">
                <strong>
                  ${nb
                    ? "Slipp CSV- eller JSON-fil her, eller klikk for å velge"
                    : "Drop a CSV or JSON file here, or click to choose"}
                </strong>
                <span class="mono text-xs text-muted-foreground">.csv · .tsv · .json · .ndjson · .txt</span>
              </span>
            `}
        </label>

        ${hasInput
          ? html`
            <div
              class="t0-op-report ${analysis.parseErrors.length > 0 || previewConflicts.length > 0
                ? "t0-op-report-err"
                : "t0-op-report-ok"}"
            >
              <div class="t0-op-report-head">
                <strong>
                  ${analysis.parseErrors.length > 0
                    ? (nb
                      ? `Tolkningsfeil (${analysis.parseErrors.length})`
                      : `Parse error (${analysis.parseErrors.length})`)
                    : nb
                    ? `✓ Tolket fint — ${analysis.normalized.length} deltakere (${analysis.format.toUpperCase()})`
                    : `✓ Parsed fine — ${analysis.normalized.length} starters (${analysis.format.toUpperCase()})`}
                </strong>
                ${this.#bulkFileName
                  ? html`<span class="mono text-xs text-muted-foreground">${this.#bulkFileName}</span>`
                  : null}
              </div>

              ${analysis.parseErrors.length > 0
                ? html`
                  <div class="t0-op-report-errors">
                    ${analysis.parseErrors.slice(0, 5).map((err) => html`<div>${err}</div>`)}
                    ${analysis.parseErrors.length > 5
                      ? html`<div class="text-xs text-muted-foreground">+${analysis.parseErrors.length - 5} …</div>`
                      : null}
                  </div>
                `
                : html`
                  <div class="t0-op-report-stats mono">
                    <span class="t0-op-stat-pill t0-op-stat-new">
                      +${analysis.toInsert.length} ${nb ? "nye" : "new"}
                    </span>
                    ${analysis.unchanged.length > 0
                      ? html`
                        <span class="t0-op-stat-pill">
                          ${analysis.unchanged.length} ${nb ? "identiske" : "identical"}
                        </span>
                      `
                      : null}
                    ${previewConflicts.length > 0
                      ? html`
                        <span class="t0-op-stat-pill t0-op-stat-conflict">
                          ${previewConflicts.length} ${nb ? "konflikt" : "conflict"}
                        </span>
                      `
                      : null}
                    <span class="t0-op-stat-pill">${analysis.withBib} ${nb ? "startnr" : "bib"}</span>
                    <span class="t0-op-stat-pill">${analysis.withStart} ${nb ? "starttid" : "start"}</span>
                    <span class="t0-op-stat-pill">${analysis.withTag} emiTag</span>
                    ${analysis.classCount > 0
                      ? html`<span class="t0-op-stat-pill">${analysis.classCount} ${nb ? "klasser" : "classes"}</span>`
                      : null}
                  </div>
                `}
            </div>

            ${parsedOk
              ? html`
                <div class="t0-op-preview-wrap">
                  <table class="t0-op-preview-table">
                    <thead>
                      <tr>
                        <th>${nb ? "Nr" : "Bib"}</th>
                        <th>${nb ? "Navn" : "Name"}</th>
                        <th>${nb ? "Klasse" : "Class"}</th>
                        <th>${nb ? "Klubb" : "Club"}</th>
                        <th>${nb ? "Start" : "Start"}</th>
                        <th>emiTag</th>
                        <th></th>
                      </tr>
                    </thead>
                    <tbody>
                      ${visibleRows.map((row, idx) => {
                        const status = analysis.rowStatuses[idx] ?? "new";
                        const tag = row.tag1 || row.tags[0] || "";
                        return html`
                          <tr class="t0-op-preview-row-${status}">
                            <td class="mono">${row.bib !== undefined ? row.bib : "—"}</td>
                            <td>${`${row.gn} ${row.fn}`.trim()}</td>
                            <td class="text-muted-foreground">${row.cat || "—"}</td>
                            <td class="text-muted-foreground">${row.club || "—"}</td>
                            <td class="mono">${row.startplanned || "—"}</td>
                            <td class="mono">${tag || "—"}</td>
                            <td style="text-align: right;">
                              <span class="t0-op-status-pill t0-op-status-${status}">
                                ${statusLabel(status)}
                              </span>
                            </td>
                          </tr>
                        `;
                      })}
                    </tbody>
                  </table>
                  ${hiddenCount > 0 || (this.#showAllPreview && analysis.normalized.length > PREVIEW_LIMIT)
                    ? html`
                      <button
                        type="button"
                        class="t0-op-preview-more"
                        @click="${() => {
                          this.#showAllPreview = !this.#showAllPreview;
                        }}"
                      >
                        ${this.#showAllPreview
                          ? (nb ? `Vis kun første ${PREVIEW_LIMIT}` : `Show first ${PREVIEW_LIMIT}`)
                          : (nb
                            ? `Vis alle ${analysis.normalized.length} (+${hiddenCount})`
                            : `Show all ${analysis.normalized.length} (+${hiddenCount})`)}
                      </button>
                    `
                    : null}
                </div>
              `
              : null}
          `
          : null}

        ${showTextarea
          ? html`
            <div class="t0-op-field t0-op-field-wide">
              <label class="t0-op-label">
                ${nb ? "Lim inn CSV eller JSON" : "Paste CSV or JSON"}
              </label>
              <textarea
                name="bulkText"
                class="t0-op-textarea"
                placeholder="bib,gn,fn,startplanned,cat,club,emiTag&#10;101,Example,Skier,10:00:00,K Senior,Example club,1234567"
                .value="${this.#bulkText}"
                @input="${(e: InputEvent) => {
                  this.#clearMessages();
                  this.#bulkText = (e.target as HTMLTextAreaElement).value;
                }}"
              ></textarea>
            </div>
          `
          : html`
            <div class="t0-op-actions">
              <button
                type="button"
                class="t0-op-btn-secondary"
                @click="${() => {
                  this.#showRawText = true;
                }}"
              >
                ${nb ? "Vis / rediger råtekst" : "Show / edit raw text"}
              </button>
              <button
                type="button"
                class="t0-op-btn-secondary"
                @click="${() => {
                  this.#bulkText = "";
                  this.#bulkFileName = "";
                  this.#showRawText = false;
                  this.#showAllPreview = false;
                  this.#clearMessages();
                }}"
              >
                ${nb ? "Tøm" : "Clear"}
              </button>
            </div>
          `}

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
            ?disabled="${this.#submitting || !canSubmit}"
          >
            ${submitLabel}
          </button>
        </div>
      </form>
    `;
  }

  override render() {
    const nb = this.lang === "nb";

    if (this.mode === "edit") {
      const s = this.starter;
      const hasSignals = Boolean(
        s &&
          (s.start !== undefined ||
            s.finish !== undefined ||
            (this.race?.machine?.getAthleteAuditEntries(s.id).length ?? 0) > 0),
      );
      const displayName = s
        ? `${s.bib !== undefined ? `#${s.bib} ` : ""}${`${s.gn ?? ""} ${s.fn ?? ""}`.trim()}`
        : "";
      return html`
        <section class="t0-op-panel t0-op-inline-edit">
          <form class="t0-op-form" @submit="${this.#onSubmitSingle}">
            ${this.#renderStarterFields(true)}
            ${renderDuplicateConflicts(this.#conflicts, this.lang)}
            ${this.#error
              ? html`<p class="t0-op-alert" role="alert">${this.#error}</p>`
              : null}
            <div class="t0-op-edit-actions">
              <div class="t0-op-actions">
                <button
                  type="submit"
                  class="t0-op-btn-primary"
                  ?disabled="${this.#submitting || this.#deleting}"
                >
                  ${this.#submitting
                    ? (nb ? "Lagrer…" : "Saving…")
                    : (nb ? "Lagre endringer" : "Save changes")}
                </button>
                <button
                  type="button"
                  class="t0-op-btn-secondary"
                  ?disabled="${this.#submitting || this.#deleting}"
                  @click="${() => {
                    this.#confirmDelete = false;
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
              ${!this.#confirmDelete
                ? html`
                  <button
                    type="button"
                    class="t0-op-btn-danger"
                    ?disabled="${this.#submitting || this.#deleting}"
                    @click="${() => {
                      this.#confirmDelete = true;
                    }}"
                  >
                    ${nb ? "Slett deltaker" : "Delete athlete"}
                  </button>
                `
                : null}
            </div>

            ${this.#confirmDelete
              ? html`
                <div class="t0-op-delete-confirm" role="alert">
                  <div class="t0-op-delete-confirm-text">
                    <strong>
                      ${nb
                        ? `Slette ${displayName}?`
                        : `Delete ${displayName}?`}
                    </strong>
                    ${hasSignals
                      ? html`
                        <span class="text-xs">
                          ${nb
                            ? "Advarsel: Deltakeren har registrerte tidssignaler."
                            : "Warning: This athlete has recorded timing signals."}
                        </span>
                      `
                      : null}
                  </div>
                  <div class="t0-op-actions">
                    <button
                      type="button"
                      class="t0-op-btn-danger"
                      ?disabled="${this.#deleting}"
                      @click="${this.#onDeleteStarter}"
                    >
                      ${this.#deleting
                        ? (nb ? "Sletter…" : "Deleting…")
                        : (nb ? "Bekreft sletting" : "Confirm delete")}
                    </button>
                    <button
                      type="button"
                      class="t0-op-btn-secondary"
                      ?disabled="${this.#deleting}"
                      @click="${() => {
                        this.#confirmDelete = false;
                      }}"
                    >
                      ${nb ? "Avbryt" : "Cancel"}
                    </button>
                  </div>
                </div>
              `
              : null}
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
