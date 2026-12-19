import { sprintOrderConflicts } from "../helpers/sprint_order.ts";
import { repeat } from "lit/directives/repeat.js";
import { html, type TemplateResult } from "lit";
import type { SprintRow } from "t0/server/timing/sprint.ts";
import type { SprintHeat } from "t0/server/timing/sprint_types.ts";
import { formatNsAtResolution, truncateNsToResolution } from "../helpers/duration.ts";
import { countryName } from "../helpers/country.ts";
import { t } from "../helpers/language.ts";
import { flagIcon, medalIcon } from "./badge_svg.ts";
import { t0Icon } from "./icon.ts";
import { tagBadge } from "./tag_badge.ts";

interface SprintRowsOptions {
  heat: SprintHeat;
  rows: readonly SprintRow[];
  /** Full heat, before filtering/collapsing rows. */
  allRows: readonly SprintRow[];
  compact: boolean;
  lang: string;
  resolution: number;
  /** Taken from the full heat, before display filters are applied. */
  leaderNs: bigint | null;
  openAthlete: (row: SprintRow) => void;
  placeInput?: (row: SprintRow) => TemplateResult;
  qualification: (row: SprintRow) => TemplateResult | null;
}

/** Heat-specific times with the same card, bib, flag and table styles as ordinary results. */
export function sprintRows({ heat, rows, allRows, compact, lang, resolution, leaderNs, openAthlete, qualification, placeInput }: SprintRowsOptions) {
  if (!rows.length) return null;
  const label = (nb: string, en: string) => lang === "en" ? en : nb;
  const conflicts = sprintOrderConflicts(heat, allRows, resolution);
  const showQualification = heat.round !== "final";
  const rank = (row: SprintRow) => placeInput ? placeInput(row) : html`<span class="t0-sprint-rank mono text-muted-foreground" title=${row.place == null ? "" : `${row.place}.`} aria-label=${row.place == null ? "" : `${row.place}.`}>
    ${heat.round === "final" && row.place != null && row.place <= 3 ? medalIcon(row.place) : row.place ?? "—"}
  </span>`;
  const name = (row: SprintRow) => html`<button type="button" class="t0-sprint-name" aria-haspopup="dialog" @click=${() => openAthlete(row)} title=${`${row.athlete.gn} ${row.athlete.fn}`}>
    ${row.athlete.gn} <span class="font-bold">${row.athlete.fn}</span>
  </button>`;
  const open = (row: SprintRow) => html`<button type="button" class="t0-sprint-open" aria-haspopup="dialog"
    aria-label=${`${t("athlete.details", lang)} · ${row.athlete.gn} ${row.athlete.fn}`}
    @click=${() => openAthlete(row)}>${t0Icon("chevron-down")}</button>`;
  const openRow = (e: MouseEvent, row: SprintRow) => {
    if (!(e.target as Element).closest("button, a, input")) openAthlete(row);
  };
  const bib = (row: SprintRow) => row.athlete.bib === undefined ? null : html`<span class="t0-bib-badge mono" title=${`${t("athlete.bib", lang)} ${row.athlete.bib}`}>${row.athlete.bib}</span>`;
  const club = (row: SprintRow) => {
    const a = row.athlete;
    return [a.club, a.team].filter(Boolean).join(" / ") || (a.country ? countryName(a.country, lang) : "");
  };
  const tags = (row: SprintRow) => tagBadge(row.athlete, lang, { passes: row.result?.passes.map(p => ({ pass: { tag: p.tag } })) });
  const gapNs = (row: SprintRow) => row.result?.usedNs != null && leaderNs != null && row.place != null && row.place > 1
    ? truncateNsToResolution(row.result.usedNs, resolution) - truncateNsToResolution(leaderNs, resolution) : 0n;
  const elapsed = (row: SprintRow) => {
    const used = row.result?.usedNs;
    const conflict = conflicts.get(row.athlete.id);
    const explanation = conflict ? label(
      `Kontrollert plass ${conflict.place}. Registrert tid stemmer ikke med målrekkefølgen mot ${conflict.conflictingBibs.map(bib => `#${bib}`).join(", ")}.`,
      `Reviewed place ${conflict.place}. Recorded time disagrees with the finish order relative to ${conflict.conflictingBibs.map(bib => `#${bib}`).join(", ")}.`,
    ) : "";
    return html`<span class=${gapNs(row) > 0n ? "t0-result-time-sub" : used == null ? "text-muted-foreground" : ""}>
      ${used != null ? formatNsAtResolution(used, resolution) : ["DNS", "DNF", "DSQ"].includes(row.status) ? row.status : "—"}${conflict ? html`<span class="t0-sprint-time-warning" role="img" title=${explanation} aria-label=${explanation}>!</span>` : null}
    </span>`;
  };
  const behind = (row: SprintRow) => gapNs(row) > 0n
    ? html`<span class="t0-result-behind" title=${label("Bak vinneren av heatet", "Behind the heat winner")}>+${formatNsAtResolution(gapNs(row), resolution)}</span>` : null;
  const times = (row: SprintRow) => html`<div class="t0-sprint-times mono">${elapsed(row)}
    ${gapNs(row) > 0n ? html`<span class="text-xs">${behind(row)}</span>` : null}
  </div>`;

  if (compact) return html`<div class="t0-sprint-compact-wrap">
    <table class=${`t0-table t0-compact-table t0-sprint-compact${heat.entries.some(e => e.qualification !== undefined) ? " t0-sprint-pinned-qualification" : ""}${placeInput ? " t0-sprint-editable-places" : ""}`}>
      <colgroup>
        <col class="t0-sprint-col-rank"><col>
        <col class="t0-sprint-col-club"><col class="t0-sprint-col-behind"><col class="t0-sprint-col-time">
        ${showQualification ? html`<col class="t0-sprint-col-qualify">` : null}
        <col class="t0-sprint-col-open">
      </colgroup>
      <thead><tr>
        <th scope="col">${label("Pl.", "Pos.")}</th><th scope="col">${label("Utøver", "Athlete")}</th>
        <th scope="col" class="t0-sprint-compact-club">${label("Klubb", "Club")}</th>
        <th scope="col" class="t0-col-num t0-sprint-compact-behind">${label("Bak", "Behind")}</th>
        <th scope="col" class="t0-col-num">${label("Tid", "Time")}</th>
        ${showQualification ? html`<th scope="col" class="t0-col-num"><span class="sr-only">${label("Kvalifisering", "Qualification")}</span></th>` : null}
        <th scope="col"><span class="sr-only">${t("athlete.details", lang)}</span></th>
      </tr></thead>
      <tbody>${repeat(rows, row => row.athlete.id, row => html`<tr class="t0-table-row t0-sprint-row" @click=${(e: MouseEvent) => openRow(e, row)} ?data-qualified=${!!row.qualification}>
        <td>${rank(row)}</td>
        <td class="t0-sprint-identity">
          <div class="t0-sprint-compact-name">${bib(row)}${name(row)}${tags(row)}</div>
        </td>
        <td class="t0-sprint-compact-club text-xs text-muted-foreground" title=${club(row)}>${flagIcon(row.athlete.country)} ${club(row)}</td>
        <td class="t0-col-num t0-sprint-compact-behind mono">${behind(row)}</td>
        <td class="t0-col-num mono" title=${gapNs(row) > 0n ? `${label("Bak vinneren av heatet", "Behind the heat winner")}: +${formatNsAtResolution(gapNs(row), resolution)}` : ""}>${elapsed(row)}</td>
        ${showQualification ? html`<td class="t0-col-num">${qualification(row)}</td>` : null}
        <td class="t0-sprint-open-cell">${open(row)}</td>
      </tr>`)}</tbody>
    </table>
  </div>`;

  return html`<ol class=${`t0-athlete-list t0-sprint-cards text-sm sm:text-base${placeInput ? " t0-sprint-editable-places" : ""}`}>
    ${repeat(rows, row => row.athlete.id, row => html`<li class="t0-athlete-card t0-sprint-row" @click=${(e: MouseEvent) => openRow(e, row)} ?data-qualified=${!!row.qualification}>
      ${rank(row)}
      <div class="t0-sprint-identity">
        <div class="text-sm sm:text-base font-medium">${name(row)}</div>
        <div class="t0-sprint-meta text-xs sm:text-sm text-muted-foreground">
          ${bib(row)}<span>${flagIcon(row.athlete.country)} ${club(row)}</span>${tags(row)}
        </div>
      </div>
      <div class="t0-sprint-row-actions"><div class="t0-sprint-row-result">${times(row)}${qualification(row)}</div>${open(row)}</div>
    </li>`)}
  </ol>`;
}
