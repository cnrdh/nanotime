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
  compact: boolean;
  lang: string;
  resolution: number;
  /** Taken from the full heat, before display filters are applied. */
  leaderNs: bigint | null;
  openAthlete: (row: SprintRow) => void;
  qualification: (row: SprintRow) => TemplateResult | null;
}

/** Heat-specific times with the same card, bib, flag and table styles as ordinary results. */
export function sprintRows({ heat, rows, compact, lang, resolution, leaderNs, openAthlete, qualification }: SprintRowsOptions) {
  if (!rows.length) return null;
  const label = (nb: string, en: string) => lang === "en" ? en : nb;
  const showQualification = heat.round !== "final";
  const rank = (row: SprintRow) => html`<span class="t0-sprint-rank mono text-muted-foreground" title=${row.place == null ? "" : `${row.place}.`} aria-label=${row.place == null ? "" : `${row.place}.`}>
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
  const times = (row: SprintRow) => {
    const used = row.result?.usedNs;
    const diff = used != null && leaderNs != null && row.place != null && row.place > 1
      ? truncateNsToResolution(used, resolution) - truncateNsToResolution(leaderNs, resolution) : 0n;
    return html`<div class="t0-sprint-times mono">
      <span class=${diff > 0n ? "t0-result-time-sub" : used == null ? "text-muted-foreground" : ""}>
        ${used != null ? formatNsAtResolution(used, resolution) : ["DNS", "DNF", "DSQ"].includes(row.status) ? row.status : "—"}
      </span>
      ${diff > 0n ? html`<span class="t0-result-behind text-xs" title=${label("Bak vinneren av heatet", "Behind the heat winner")}>+${formatNsAtResolution(diff, resolution)}</span>` : null}
    </div>`;
  };

  if (compact) return html`<div class="t0-sprint-compact-wrap">
    <table class="t0-table t0-compact-table t0-sprint-compact">
      <colgroup>
        <col class="t0-sprint-col-rank"><col>
        <col class="t0-sprint-col-time">
        ${showQualification ? html`<col class="t0-sprint-col-qualify">` : null}
        <col class="t0-sprint-col-open">
      </colgroup>
      <thead><tr>
        <th scope="col">${label("Pl.", "Pos.")}</th><th scope="col">${label("Utøver", "Athlete")}</th>
        <th scope="col" class="t0-col-num">${label("Tid", "Time")}</th>
        ${showQualification ? html`<th scope="col" class="t0-col-num"><span class="sr-only">${label("Kvalifisering", "Qualification")}</span></th>` : null}
        <th scope="col"><span class="sr-only">${t("athlete.details", lang)}</span></th>
      </tr></thead>
      <tbody>${rows.map(row => html`<tr class="t0-table-row t0-sprint-row" @click=${(e: MouseEvent) => openRow(e, row)} ?data-qualified=${!!row.qualification}>
        <td>${rank(row)}</td>
        <td class="t0-sprint-identity">
          <div class="t0-sprint-compact-name">${bib(row)}${name(row)}</div>
          <div class="t0-sprint-meta t0-sprint-compact-meta text-xs text-muted-foreground">
            <span class="t0-sprint-club" title=${club(row)}>${flagIcon(row.athlete.country)} ${club(row)}</span>${tags(row)}
          </div>
        </td>
        <td class="t0-col-num">${times(row)}</td>
        ${showQualification ? html`<td class="t0-col-num">${qualification(row)}</td>` : null}
        <td class="t0-sprint-open-cell">${open(row)}</td>
      </tr>`)}</tbody>
    </table>
  </div>`;

  return html`<ol class="t0-athlete-list t0-sprint-cards text-sm sm:text-base">
    ${rows.map(row => html`<li class="t0-athlete-card t0-sprint-row" @click=${(e: MouseEvent) => openRow(e, row)} ?data-qualified=${!!row.qualification}>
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
