import { html, LitElement, type PropertyValues } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import type { Starter } from "t0/server/types.ts";
import { t } from "../helpers/language.ts";
import { buildSegmentPerformance, formatSegmentTime, type SegmentPerformance, type SegmentResult, type SegmentScope } from "../helpers/segment_performance.ts";

export interface SegmentTimingDetail {
  index: number;
  km: number | null;
  legKm: number | null;
  cumMs: number | null;
}

const fmtSpeedPace = (
  km: number | null,
  ms: number | null,
): { kmh: string; minkm: string } | null => {
  if (!km || km <= 0 || !ms || ms <= 0) return null;
  const hours = ms / 3_600_000;
  const kmh = km / hours;
  if (!Number.isFinite(kmh) || kmh < 0.5 || kmh > 80) return null;
  const secPerKm = Math.round((ms / 1000) / km);
  const pm = Math.floor(secPerKm / 60);
  const ps = secPerKm % 60;
  return {
    kmh: `${kmh.toFixed(1)}`,
    minkm: `${String(pm).padStart(2, "0")}:${String(ps).padStart(2, "0")}`,
  };
};

@customElement("t0-segment-performance")
export class T0SegmentPerformance extends LitElement {
  @property({ attribute: false }) accessor athlete: Starter | null = null;
  @property({ attribute: false }) accessor athletes: Starter[] = [];
  @property({ attribute: false }) accessor results: SegmentResult[] = [];
  @property({ attribute: false }) accessor target: SegmentResult | null = null;
  @property({ attribute: false }) accessor details: SegmentTimingDetail[] = [];
  @property({ type: Number }) accessor resolution = 10;
  @property({ type: String }) override accessor lang = "nb";
  @state() accessor scope: SegmentScope = "class";
  @state() accessor selected = 0;
  #segments: SegmentPerformance[] = [];

  override createRenderRoot() { return this; }

  override willUpdate(changed: PropertyValues) {
    if (changed.has("athlete") && (changed.get("athlete") as Starter | null)?.id !== this.athlete?.id) {
      this.scope = this.athlete?.cat ? "class" : "group";
      this.selected = 0;
    }
    if (["athlete", "athletes", "results", "target", "scope", "resolution"].some(key => changed.has(key))) {
      this.#segments = this.athlete && this.target ? buildSegmentPerformance({
        athlete: this.athlete, athletes: this.athletes, results: this.results,
        target: this.target, scope: this.scope, resolution: this.resolution,
      }) : [];
      this.selected = Math.min(this.selected, Math.max(0, this.#segments.length - 1));
    }
  }

  #label(s: SegmentPerformance) {
    return `${s.from ?? t("segment.start", this.lang)} → ${s.to}`;
  }

  #value(s: SegmentPerformance) {
    return s.percentile === null ? "—" : new Intl.NumberFormat(this.lang, { maximumFractionDigits: 1 }).format(s.percentile);
  }

  #distance(km: number | null | undefined) {
    return km === null || km === undefined ? "—"
      : `${new Intl.NumberFormat(this.lang, { maximumFractionDigits: 2 }).format(km)} km`;
  }

  #pace(s: SegmentPerformance) {
    const detail = this.details.find(d => d.index === s.index);
    // Convert only the short elapsed duration, never an epoch timestamp.
    return fmtSpeedPace(detail?.legKm ?? null, s.durationNs === null ? null : Number(s.durationNs) / 1_000_000);
  }

  #description(s: SegmentPerformance) {
    const detail = this.details.find(d => d.index === s.index);
    const pace = this.#pace(s);
    return [this.#label(s), this.#distance(detail?.legKm), formatSegmentTime(s.durationNs),
      ...(pace ? [`${pace.kmh} ${t("athlete.speedUnit", this.lang)}`, `${pace.minkm} /km`] : []),
      `${t("segment.percentile", this.lang)} ${this.#value(s)}`,
      t("segment.sample", this.lang, { count: s.total })].join(" · ");
  }

  #select(index: number, focus = false) {
    this.selected = index;
    if (focus) void this.updateComplete.then(() => this.querySelectorAll<HTMLButtonElement>(".t0-segment-column")[index]?.focus());
  }

  override render() {
    const segments = this.#segments, lang = this.lang;
    if (!segments.length) return null;
    const active = segments[this.selected];
    const detail = this.details.find(d => d.index === active.index);
    const legPace = this.#pace(active);
    // Use the complete course's finish, independent of the selected leg.
    const finishIndex = this.target?.passes?.reduce((last, p, index) => p.role === "finish" ? index : last, -1) ?? -1;
    const finishDetail = this.details.find(d => d.index === finishIndex);
    const overallPace = fmtSpeedPace(finishDetail?.km ?? null, finishDetail?.cumMs ?? null);
    const metric = (label: string, value: string) => html`<div><dt>${label}</dt><dd class="mono">${value}</dd></div>`;
    const cohort = this.scope === "class" ? this.athlete?.cat : this.scope === "gender"
      ? t(this.athlete?.gender === "f" ? "common.women" : this.athlete?.gender === "m" ? "common.men" : "common.openGender", lang)
      : this.athlete?.group || t("segment.group", lang);
    return html`
      <section class="t0-segment-performance" aria-label="${t("segment.title", lang)}">
        <div class="t0-segment-heading">
          <div><h3>${t("segment.title", lang)}</h3><p>${t("segment.scale", lang)}</p></div>
          <label class="t0-segment-scope">
            <span>${t("segment.compare", lang)}</span>
            <select aria-label="${t("segment.compare", lang)}" .value="${this.scope}" @change="${(e: Event) => { this.scope = (e.target as HTMLSelectElement).value as SegmentScope; }}">
              <option value="class" ?disabled="${!this.athlete?.cat}">${t("segment.class", lang)}</option>
              <option value="gender" ?disabled="${!this.athlete?.gender}">${t("segment.gender", lang)}</option>
              <option value="group">${t("segment.group", lang)}</option>
            </select>
          </label>
        </div>
        <p class="t0-segment-cohort">${cohort} · ${t("segment.sameCourse", lang)}</p>
        <div class="t0-segment-overall" aria-label="${t("segment.entireDistance", lang)}">
          <span>${t("segment.entireDistance", lang)}${finishDetail?.km != null ? html` · <span class="mono">${this.#distance(finishDetail.km)}</span>` : null}</span>
          <dl>
            ${metric(t("segment.averageSpeed", lang), overallPace ? `${overallPace.kmh} ${t("athlete.speedUnit", lang)}` : "—")}
            ${metric(t("segment.averagePace", lang), overallPace ? `${overallPace.minkm} /km` : "—")}
          </dl>
        </div>
        <div class="t0-segment-chart">
          <div class="t0-segment-axis mono" aria-hidden="true"><span>P100</span><span>P50</span><span>P0</span></div>
          <div class="t0-segment-scroll" role="group" aria-label="${t("segment.choose", lang)}">
            <div class="t0-segment-columns" style="--segment-count: ${segments.length};">
              ${segments.map((s, i) => html`
                <button type="button" class="t0-segment-column" aria-pressed="${i === this.selected}"
                  aria-label="${this.#description(s)}"
                  title="${this.#description(s)}"
                  @click="${() => this.#select(i)}"
                  @keydown="${(e: KeyboardEvent) => {
                    const next = e.key === "ArrowRight" ? Math.min(i + 1, segments.length - 1) : e.key === "ArrowLeft" ? Math.max(i - 1, 0) : e.key === "Home" ? 0 : e.key === "End" ? segments.length - 1 : null;
                    if (next !== null) { e.preventDefault(); this.#select(next, true); }
                  }}">
                  <span class="t0-segment-track" aria-hidden="true">
                    ${s.percentile === null
                      ? html`<span class="t0-segment-missing">—</span>`
                      : html`<span class="t0-segment-bar" style="height: max(3px, ${s.percentile}%);"></span>`}
                  </span>
                  <span class="t0-segment-number mono" aria-hidden="true">${i + 1}</span>
                </button>
              `)}
            </div>
          </div>
        </div>
        <div class="t0-segment-detail" aria-live="polite" aria-atomic="true">
          <div class="t0-segment-selected">
            <span class="t0-segment-index mono">${active.index + 1}</span>
            <strong>${this.#label(active)}</strong>
          </div>
          <dl class="t0-segment-leg-metrics">
            ${metric(t("segment.distance", lang), this.#distance(detail?.legKm))}
            ${metric(t("segment.time", lang), formatSegmentTime(active.durationNs))}
            ${metric(t("segment.speed", lang), legPace ? `${legPace.kmh} ${t("athlete.speedUnit", lang)}` : "—")}
            ${metric(t("segment.pace", lang), legPace ? `${legPace.minkm} /km` : "—")}
            ${metric(t("segment.percentile", lang), this.#value(active))}
          </dl>
          ${active.durationNs === null || active.rank === null || active.percentile === null
            ? html`<p>${active.durationNs === null ? t("segment.missing", lang) : active.rank === null ? t("segment.notRanked", lang) : t("segment.insufficient", lang)}</p>`
            : null}
        </div>
      </section>
    `;
  }
}
