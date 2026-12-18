import { html, LitElement, type PropertyValueMap, type TemplateResult } from "lit";
import { consume } from "@lit/context";
import { t0Icon } from "./icon.ts";
import { customElement, query, state } from "lit/decorators.js";
import type { Starter } from "t0/server/types.ts";
import { context, type T0AppContext, type T0RaceContext } from "./context.ts";
import { getNdjson } from "../helpers/t0api.ts";
import { countryName } from "../helpers/country.ts";
import { flagIcon, medalIcon } from "./badge_svg.ts";
import { athleteProfileHref } from "../helpers/links.ts";
import {
  formatDurationAtResolution,
  formatMsAtResolution,
  raceResolution,
  truncateMsToResolution,
} from "../helpers/duration.ts";
import { t } from "../helpers/language.ts";
import { canEditRace } from "../helpers/race_auth.ts";
import { racePhaseTab } from "./t0-race.ts";
import type {
  AthleteAuditEntry,
  ClientRunEntry,
} from "../timing/race_machine.ts";
import type { IdealResultSummary } from "t0/server/storage/types.ts";

interface AthletePassInfo {
  id?: string;
  name: string;
  role?: string;
  km?: number;
  elapsed?: string | null;
  pass?: {
    timer: string;
    tag: string;
    ns: string;
    z: string;
  };
}

interface AthleteSignalDebug {
  eventId?: string;
  timer: string;
  tag?: string;
  seq?: string | number;
  ns: string;
  time?: string;
  z?: string;
  preStart?: boolean;
  voided?: boolean;
  src?: string;
  by?: string;
  note?: string;
}

interface AthleteTimesResponse {
  id: string;
  status?: string | null;
  start?: string | null;
  finish?: string | null;
  used?: string | null;
  runs?: ClientRunEntry[];
  ideal?: IdealResultSummary;
  passes?: AthletePassInfo[];
  allSignals?: AthleteSignalDebug[];
}

const genderLabel = (gender: string | undefined, lang: string): string => {
  switch (gender) {
    case "f":
      return t("common.women", lang);
    case "m":
      return t("common.men", lang);
    case "x":
      return t("common.openGender", lang);
    default:
      return "";
  }
};

const isRankableGender = (gender: string | undefined): boolean =>
  gender === "f" || gender === "m" || gender === "x";

interface RankStanding {
  rank: number;
  total: number;
}

interface StationTimingRow {
  index: number;
  name: string;
  role: string;
  passingClock: string;
  km: number | null;
  legKm: number | null;
  cumMs: number | null;
  cumIso: string | null;
  legMs: number | null;
  rankTotal: RankStanding | null;
  rankGender: RankStanding | null;
  rankClass: RankStanding | null;
  legRankClass: RankStanding | null;
}

const fmtClock = (zdtStr?: string | null): string => {
  if (!zdtStr) return "—";
  try {
    return Temporal.ZonedDateTime.from(zdtStr).toPlainTime().toString().slice(0, 8);
  } catch {
    return String(zdtStr).slice(11, 19) || String(zdtStr);
  }
};

const fmtClockFine = (zdtStr?: string | null): string => {
  if (!zdtStr) return "—";
  try {
    const pt = Temporal.ZonedDateTime.from(zdtStr).toPlainTime();
    return pt.nanosecond !== 0 || pt.microsecond !== 0
      ? pt.toString()
      : pt.toString({ fractionalSecondDigits: 3 });
  } catch {
    return String(zdtStr).slice(11, 23) || String(zdtStr);
  }
};

const toMs = (iso?: string | null): number | null => {
  if (!iso) return null;
  try {
    const ms = Temporal.Duration.from(iso).total({ unit: "milliseconds" });
    return Number.isFinite(ms) && ms >= 0 ? ms : null;
  } catch {
    return null;
  }
};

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

const parseDecimal = (raw: string): number | null => {
  const n = Number(raw.replace(",", "."));
  return Number.isFinite(n) && n > 0 ? n : null;
};

/** Infer cumulative km per pass from explicit km, lap breakdown in group name (e.g. "5 km (3+2)"), or total group km. */
const inferPassKms = (
  race: T0RaceContext | null,
  athlete: Starter | null,
  passes: AthletePassInfo[],
): (number | null)[] => {
  const groupSpec = (race?.groups ?? []).find((g) => g.name === athlete?.group);
  const out: (number | null)[] = passes.map((p, i) => {
    if (typeof p.km === "number" && p.km > 0) return p.km;
    const specKm = groupSpec?.timers?.[i]?.km;
    if (typeof specKm === "number" && specKm > 0) return specKm;
    const nameMatch = p.name.match(/(\d+(?:[.,]\d+)?)\s*km/i);
    if (nameMatch) return parseDecimal(nameMatch[1]);
    return null;
  });

  const groupName = athlete?.group ?? "";
  // Lap breakdown e.g. "5 km (3+2)" or "7,5 km (2,5+2,5+2,5)"
  const lapsMatch = groupName.match(/\(([\d.,+\s]+)\)/);
  if (lapsMatch) {
    const parts = lapsMatch[1]
      .split("+")
      .map((s) => parseDecimal(s.trim()))
      .filter((n): n is number => n !== null);
    if (parts.length === passes.length && parts.length > 0) {
      let running = 0;
      for (let i = 0; i < parts.length; i++) {
        running += parts[i];
        if (out[i] === null) out[i] = Number(running.toFixed(2));
      }
    }
  }

  // Fallback for finish station: total distance from group name e.g. "10 km"
  const totalMatch = groupName.match(/(\d+(?:[.,]\d+)?)\s*km/i);
  if (totalMatch) {
    const totalKm = parseDecimal(totalMatch[1]);
    if (totalKm !== null) {
      const finIdx = passes.findIndex((p) => p.role === "finish");
      const targetIdx = finIdx >= 0 ? finIdx : passes.length - 1;
      if (targetIdx >= 0 && out[targetIdx] === null) {
        out[targetIdx] = totalKm;
      }
    }
  }

  return out;
};

const medal = (rank: number): string =>
  rank === 1 ? "🥇" : rank === 2 ? "🥈" : rank === 3 ? "🥉" : "";

const fmtRankBadge = (
  rank: number | null | undefined,
  allowMedal = false,
): TemplateResult | string => {
  if (!rank) return "—";
  if (allowMedal && rank >= 1 && rank <= 3) {
    return medalIcon(rank) ?? String(rank);
  }
  return String(rank);
};

const fmtRankSummary = (s: RankStanding): string => {
  const m = medal(s.rank);
  const base = s.total > 0 ? `${s.rank}. / ${s.total}` : `${s.rank}.`;
  return m ? `${m} ${base}` : base;
};

const computeStanding = (
  entries: { id: string; ms: number }[],
  targetId: string,
  resolution: number,
): RankStanding | null => {
  if (entries.length === 0) return null;
  const sorted = [...entries].sort((a, b) => a.ms - b.ms);
  const idx = sorted.findIndex((e) => e.id === targetId);
  if (idx < 0) return null;
  const targetTrunc = truncateMsToResolution(sorted[idx].ms, resolution);
  // Competition ranking (1, 1, 3) for ties at the race's public resolution
  let rank = idx + 1;
  while (
    rank > 1 &&
    truncateMsToResolution(sorted[rank - 2].ms, resolution) === targetTrunc
  ) {
    rank--;
  }
  return { rank, total: sorted.length };
};

@customElement("t0-athlete-dialog")
export class T0AthleteDialog extends LitElement {
  @consume({ context, subscribe: true })
  @state()
  accessor context!: T0AppContext;

  @query("dialog")
  accessor #dialog!: HTMLDialogElement;

  @state()
  accessor #race: T0RaceContext | null = null;

  @state()
  accessor #athlete: Starter | null = null;

  @state()
  accessor #lang = "nb";

  @state()
  accessor #rankClass: RankStanding | null = null;

  @state()
  accessor #rankGender: RankStanding | null = null;

  @state()
  accessor #rankTotal: RankStanding | null = null;

  @state()
  accessor #stationRows: StationTimingRow[] = [];

  @state()
  accessor #loading = false;

  @state()
  accessor #debugOpen = false;

  @state()
  accessor #timesData: AthleteTimesResponse | null = null;

  @state()
  accessor #operatorReady = false;

  @state()
  accessor #voidBusyId = "";

  #operatorLoadPromise: Promise<void> | null = null;

  override createRenderRoot() {
    return this;
  }

  override connectedCallback() {
    super.connectedCallback();
    document?.addEventListener("t0-operator-signal-applied", this.#handleSignalApplied);
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    document?.removeEventListener("t0-operator-signal-applied", this.#handleSignalApplied);
  }

  override willUpdate(_changed: PropertyValueMap<this>) {
    this.#maybeLoadOperator();
  }

  #canEdit(): boolean {
    return canEditRace(this.context?.auth?.user, this.#race);
  }

  #maybeLoadOperator() {
    if (!this.#canEdit() || this.#operatorReady || this.#operatorLoadPromise) {
      return;
    }
    this.#operatorLoadPromise = import("./t0-athlete-operator.ts")
      .then(() => {
        this.#operatorReady = true;
      })
      .catch((err) => {
        this.#operatorLoadPromise = null;
        console.error("[t0-athlete-dialog] Failed to load operator tools:", err);
      });
  }

  #handleSignalApplied = () => {
    if (!this.#dialog?.open || !this.#race?.id || !this.#athlete?.id) return;
    const race = this.#race;
    const machine = race.machine;
    if (machine?.hydrated || machine?.hasSignalSource) {
      const latestAth = machine.getAthlete(this.#athlete.id) ?? this.#athlete;
      this.#athlete = latestAth;
      const allRows: AthleteTimesResponse[] = [...machine.getResults().values()];
      const merged: AthleteTimesResponse | null = machine.getAthleteResult(latestAth.id);
      this.#timesData = merged;
      this.#computeAllStats(race, latestAth, allRows, merged);
      this.#loading = false;
      this.requestUpdate();
      return;
    }
    void this.#loadTimesFallback(race, this.#athlete, true);
  };

  #computeAllStats(
    race: T0RaceContext,
    athlete: Starter,
    allRaceTimes: AthleteTimesResponse[],
    singleData: AthleteTimesResponse | null,
  ) {
    const athletes = race.athletes ?? [];
    const sameGroup = athlete.group
      ? athletes.filter((a) => a.group === athlete.group)
      : athletes;
    const sameGroupIds = new Set(sameGroup.map((a) => a.id));
    const hasGender = isRankableGender(athlete.gender);
    const sameGenderIds = new Set(
      hasGender
        ? sameGroup
          .filter((a) => a.gender === athlete.gender)
          .map((a) => a.id)
        : [],
    );
    const sameClassIds = new Set(
      sameGroup
        .filter((a) => a.cat === athlete.cat)
        .map((a) => a.id),
    );

    const groupRows = allRaceTimes.filter((r) => sameGroupIds.has(r.id));
    const genderRows = allRaceTimes.filter((r) => sameGenderIds.has(r.id));
    const classRows = allRaceTimes.filter((r) => sameClassIds.has(r.id));

    const toFinishList = (rows: AthleteTimesResponse[]) =>
      rows
        .map((r) => ({ id: r.id, ms: toMs(r.used) }))
        .filter((r): r is { id: string; ms: number } => r.ms !== null);

    const resolution = raceResolution(race);
    const totalFin = computeStanding(
      toFinishList(groupRows),
      athlete.id,
      resolution,
    );
    const genderFin = sameGenderIds.size > 0
      ? computeStanding(toFinishList(genderRows), athlete.id, resolution)
      : null;
    const classFin = computeStanding(
      toFinishList(classRows),
      athlete.id,
      resolution,
    );

    this.#rankTotal = totalFin
      ? { rank: totalFin.rank, total: sameGroupIds.size }
      : null;
    this.#rankGender = genderFin
      ? { rank: genderFin.rank, total: sameGenderIds.size }
      : null;
    this.#rankClass = classFin
      ? { rank: classFin.rank, total: sameClassIds.size }
      : (allRaceTimes.length > 0 ? null : this.#rankClass);

    const passes = singleData?.passes ?? [];
    const kms = inferPassKms(race, athlete, passes);

    // Helper to get pass ms at station index i for any athlete row
    const passMsAt = (row: AthleteTimesResponse, idx: number, name: string): number | null => {
      const p = row.passes?.[idx];
      if (p && p.name === name) return toMs(p.elapsed);
      const fallback = (row.passes ?? []).find((x) => x.name === name);
      return toMs(fallback?.elapsed);
    };

    const legMsAt = (row: AthleteTimesResponse, idx: number, name: string, prevName: string | null): number | null => {
      const curr = passMsAt(row, idx, name);
      if (curr === null) return null;
      if (idx === 0) return curr;
      const prev = prevName !== null ? passMsAt(row, idx - 1, prevName) : null;
      if (prev === null || curr <= prev) return null;
      return curr - prev;
    };

    const rows: StationTimingRow[] = [];
    for (let i = 0; i < passes.length; i++) {
      const p = passes[i];
      const prevName = i > 0 ? passes[i - 1].name : null;
      const cumMs = toMs(p.elapsed);
      const prevCumMs = i > 0 ? toMs(passes[i - 1].elapsed) : 0;
      const legMs = cumMs !== null && prevCumMs !== null && cumMs > prevCumMs
        ? cumMs - prevCumMs
        : i === 0
        ? cumMs
        : null;

      const km = kms[i];
      const prevKm = i > 0 ? kms[i - 1] : 0;
      const legKm = km !== null && prevKm !== null && km > prevKm
        ? Number((km - prevKm).toFixed(2))
        : i === 0
        ? km
        : null;

      const collectCum = (subset: AthleteTimesResponse[]) =>
        subset
          .map((r) => ({ id: r.id, ms: passMsAt(r, i, p.name) }))
          .filter((x): x is { id: string; ms: number } => x.ms !== null);

      const collectLeg = (subset: AthleteTimesResponse[]) =>
        subset
          .map((r) => ({ id: r.id, ms: legMsAt(r, i, p.name, prevName) }))
          .filter((x): x is { id: string; ms: number } => x.ms !== null);

      rows.push({
        index: i,
        name: p.name,
        role: p.role,
        passingClock: fmtClock(p.pass?.z),
        km,
        legKm,
        cumMs,
        cumIso: p.elapsed,
        legMs,
        rankTotal: computeStanding(
          collectCum(groupRows),
          athlete.id,
          resolution,
        ),
        rankGender: sameGenderIds.size > 0
          ? computeStanding(collectCum(genderRows), athlete.id, resolution)
          : null,
        rankClass: computeStanding(
          collectCum(classRows),
          athlete.id,
          resolution,
        ),
        legRankClass: computeStanding(
          collectLeg(classRows),
          athlete.id,
          resolution,
        ),
      });
    }

    this.#stationRows = rows;
  }

  async #loadTimesFallback(
    race: T0RaceContext,
    athlete: Starter,
    bustCache = false,
  ) {
    if (!race.id || !athlete.id) return;
    const qs = bustCache ? `?t=${Date.now()}` : "";
    try {
      const [singleRows, allRows] = await Promise.all([
        getNdjson<AthleteTimesResponse>(`times/${race.id}/${athlete.id}${qs}`),
        getNdjson<AthleteTimesResponse>(`times/${race.id}${qs}`),
      ]);
      const fromAll = allRows.find((r) => r.id === athlete.id) ?? null;
      const single = singleRows[0] ?? null;
      const merged: AthleteTimesResponse | null = fromAll
        ? {
          ...single,
          ...fromAll,
          start: fromAll.start ?? single?.start ?? null,
          finish: fromAll.finish ?? single?.finish ?? null,
        }
        : single;
      this.#timesData = merged;
      this.#computeAllStats(race, athlete, allRows, merged);
    } catch {
      this.#timesData = null;
    } finally {
      this.#loading = false;
    }
  }

  async open(
    race: T0RaceContext,
    athlete: Starter,
    lang = "nb",
    rank: number | null = null,
  ) {
    this.#race = race;
    const machine = race.machine;
    const initialAth = (machine?.hydrated && athlete.id
      ? machine.getAthlete(athlete.id)
      : undefined) ?? athlete;
    this.#athlete = initialAth;
    this.#lang = lang;
    this.#rankClass = rank !== null ? { rank, total: 0 } : null;
    this.#rankGender = null;
    this.#rankTotal = null;
    this.#stationRows = [];
    this.#debugOpen = false;
    this.#timesData = null;
    this.#loading = true;
    this.#maybeLoadOperator();
    await this.updateComplete;
    if (this.#dialog && !this.#dialog.open) {
      this.#dialog.showModal();
    }

    if (race.id && initialAth.id) {
      if (machine?.hydrated) {
        const allRows: AthleteTimesResponse[] = [...machine.getResults().values()];
        const merged: AthleteTimesResponse | null = machine.getAthleteResult(initialAth.id);
        this.#timesData = merged;
        this.#computeAllStats(race, initialAth, allRows, merged);
        this.#loading = false;
        return;
      }
      await this.#loadTimesFallback(race, initialAth, this.#canEdit());
    } else {
      this.#loading = false;
    }
  }

  close() {
    if (this.#dialog?.open) {
      this.#dialog.close();
    }
  }

  #handleBackdropClick(e: MouseEvent) {
    if (e.target === this.#dialog) {
      this.close();
    }
  }

  #timerName(timerId: string): string {
    const match = (this.#race?.timers ?? []).find(
      (t) => String(t.id) === String(timerId),
    );
    return match?.name ? `${match.name} (${timerId})` : timerId;
  }

  async #voidSignalById(eventId: string) {
    const raceId = this.#race?.id;
    if (!raceId || !eventId || !this.#canEdit() || this.#voidBusyId) return;
    this.#voidBusyId = eventId;
    try {
      const { postRaceSignal } = await import("../helpers/operator_signal.ts");
      await postRaceSignal(
        raceId,
        { op: "void", target: eventId, src: "operator" },
        { machine: this.#race?.machine ?? null, dispatchTarget: this },
      );
    } catch (err) {
      console.error("[t0-athlete-dialog] Failed to void signal:", err);
    } finally {
      this.#voidBusyId = "";
    }
  }

  #formatAuditClock(ns: bigint | string): string {
    const tz = this.#race?.active?.timeZone || "Europe/Oslo";
    try {
      const big = typeof ns === "bigint" ? ns : BigInt(String(ns));
      const pt = Temporal.Instant.fromEpochNanoseconds(big)
        .toZonedDateTimeISO(tz)
        .toPlainTime();
      return pt.nanosecond !== 0 || pt.microsecond !== 0
        ? pt.toString()
        : pt.toString({ fractionalSecondDigits: 3 });
    } catch {
      return String(ns);
    }
  }

  #auditSummary(entry: AthleteAuditEntry): string {
    const ev = entry.event;
    switch (ev.op) {
      case "pass":
        return ev.station
          ? `${ev.station}${ev.tag ? ` · #${ev.tag}` : ""}`
          : this.#timerName(String(ev.device ?? ev.timer ?? ""));
      case "start":
        return ev.tag ? `Start (#${ev.tag})` : "Start override";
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
  }

  override render() {
    const ath = this.#athlete;
    const lang = this.context?.lang || this.#lang;
    const td = this.#timesData;
    const stationRows = this.#stationRows;
    const allSignals = td?.allSignals ?? [];
    const canEdit = this.#canEdit();
    const auditEntries: AthleteAuditEntry[] =
      canEdit && ath?.id && this.#race?.machine
        ? this.#race.machine.getAthleteAuditEntries(ath.id)
        : [];
    const debugCount = auditEntries.length > 0 ? auditEntries.length : allSignals.length;
    const status = ath?.status ?? td?.status ?? "";
    const isIdeal = this.#race?.competition === "ideal";
    const ideal = td?.ideal;
    const isPairedIdeal = Boolean(ideal);
    const hideUnpairedIdeal = isIdeal && !isPairedIdeal && !canEdit;
    const explicitFlags = new Set(["DNS", "DNF", "DSQ", "LPD", "FIN", "COM"]);
    const nonFinishFlags = new Set(["DNS", "DNF", "DSQ", "LPD"]);
    const resolution = raceResolution(this.#race);
    const displayResult = hideUnpairedIdeal
      ? (nonFinishFlags.has(status) ? status : "")
      : isIdeal && ideal
      ? `${ideal.diffFormatted} s`
      : td?.used
      ? formatDurationAtResolution(td.used, resolution)
      : explicitFlags.has(status)
      ? (status === "FIN" || status === "COM" ? t("common.completed", lang) : status)
      : "";

    const targetTab = racePhaseTab(this.#race, canEdit);
    const targetTabLabel = targetTab === "startlist"
      ? t("nav.startlist", lang)
      : targetTab === "live"
      ? t("nav.live", lang)
      : t("nav.results", lang);
    const raceId = this.#race?.id ?? "";
    const navigateFilter = (
      e: Event,
      detail: { gender?: "" | "f" | "m"; group?: string; cat?: string },
    ) => {
      e.preventDefault();
      this.close();
      this.dispatchEvent(
        new CustomEvent("t0-navigate-filter", {
          bubbles: true,
          composed: true,
          detail: { ...detail, tab: targetTab },
        }),
      );
    };

    return html`
      <dialog
        class="t0-dialog"
        @click="${this.#handleBackdropClick}"
        @close="${() => {
          this.dispatchEvent(
            new CustomEvent("t0-close-athlete", {
              bubbles: true,
              composed: true,
            }),
          );
        }}"
      >
        ${ath
          ? html`
            <div class="t0-dialog-inner">
              <!-- Header -->
              <header
                style="display: grid; grid-template-columns: 1fr auto auto; align-items: start; gap: 1rem;"
              >
                <div style="display: grid; gap: 0.35rem;">
                  <h2 class="text-xl sm:text-2xl font-bold" style="margin: 0; letter-spacing: -0.02em;">
                    <a
                      href="${athleteProfileHref(ath)}"
                      style="text-decoration: none; color: inherit;"
                      @click="${() => this.close()}"
                    >${ath.gn} ${ath.fn}</a>
                  </h2>
                  <div
                    class="text-sm text-muted-foreground"
                    style="display: inline-grid; grid-auto-flow: column; justify-content: start; gap: 0.5rem;"
                  >
                    ${ath.cat
                      ? html`
                        <a
                          href="/race/${raceId}/${targetTab}?${new URLSearchParams({
                            ...(ath.gender === "f" || ath.gender === "m"
                              ? { gender: ath.gender }
                              : {}),
                            cat: ath.cat,
                          }).toString()}"
                          class="t0-dialog-link"
                          title="${targetTabLabel}: ${ath.cat}"
                          @click="${(e: Event) =>
                            navigateFilter(e, {
                              cat: ath.cat,
                              gender: ath.gender === "f" || ath.gender === "m"
                                ? ath.gender
                                : "",
                              group: "",
                            })}"
                        >${ath.cat}</a>
                      `
                      : null}
                    ${ath.group
                      ? html`
                        <a
                          href="/race/${raceId}/${targetTab}?${new URLSearchParams({
                            group: ath.group,
                          }).toString()}"
                          class="t0-dialog-link"
                          title="${targetTabLabel}: ${ath.group}"
                          @click="${(e: Event) =>
                            navigateFilter(e, {
                              group: ath.group,
                              gender: "",
                              cat: "",
                            })}"
                        >${ath.group}</a>
                      `
                      : null}
                  </div>
                </div>

                ${displayResult
                  ? html`
                    <span
                      class="mono text-xl sm:text-2xl font-semibold"
                      style="font-variant-numeric: tabular-nums; padding-top: 0.1rem;"
                    >
                      ${displayResult}
                    </span>
                  `
                  : html`<span></span>`}

                <button
                  type="button"
                  class="t0-clear-btn"
                  aria-label="${t("common.close", lang)}"
                  @click="${() => this.close()}"
                >
                  ×
                </button>
              </header>

              <!-- Metadata -->
              <section style="display: grid; gap: 0.5rem;">
                <dl class="t0-dialog-meta">
                  ${isIdeal && ideal
                    ? html`
                      ${ideal.rank !== null
                        ? metaItem(
                          t("ideal.rankLabel", lang),
                          fmtRankBadge(ideal.rank, true),
                          true,
                        )
                        : null}
                      ${metaItem(
                        t("ideal.bucketLabel", lang),
                        `<${ideal.bucketSeconds} s`,
                        true,
                      )}
                      ${metaItem(
                        t("ideal.diffLabel", lang),
                        `${ideal.diffFormatted} s`,
                        true,
                      )}
                    `
                    : !hideUnpairedIdeal
                    ? html`
                      ${this.#rankClass !== null
                        ? metaItem(
                          ath.cat
                            ? t("athlete.classWithName", lang, { cat: ath.cat })
                            : t("athlete.classRank", lang),
                          fmtRankSummary(this.#rankClass),
                          true,
                        )
                        : null}
                      ${this.#rankGender !== null && isRankableGender(ath.gender)
                        ? metaItem(
                          `${genderLabel(ath.gender, lang)}${ath.group ? ` ${ath.group}` : ""}`,
                          fmtRankSummary(this.#rankGender),
                          true,
                        )
                        : null}
                      ${this.#rankTotal !== null
                        ? metaItem(
                          ath.group
                            ? t("athlete.overallWithGroup", lang, { group: ath.group })
                            : t("athlete.overallRank", lang),
                          fmtRankSummary(this.#rankTotal),
                          true,
                          ath.group
                            ? t("athlete.rankAcrossGroup", lang, { group: ath.group })
                            : undefined,
                        )
                        : null}
                    `
                    : null}
                  ${ath.bib !== undefined
                    ? metaItem(
                      t("athlete.bib", lang),
                      String(ath.bib),
                      true,
                    )
                    : null}
                  ${metaItem(t("athlete.club", lang), ath.club || "—")}
                  ${ath.team
                    ? metaItem(t("athlete.team", lang), ath.team)
                    : null}
                  ${ath.year || ath.born
                    ? metaItem(
                      t("athlete.born", lang),
                      String(ath.year ?? ath.born),
                      true,
                    )
                    : null}
                  ${ath.country
                    ? metaItem(
                      t("athlete.country", lang),
                      html`${flagIcon(ath.country)} ${countryName(ath.country, lang) || ath.country}`,
                    )
                    : null}
                  ${metaItem(
                    t("athlete.plannedStart", lang),
                    ath.startplanned || "—",
                    true,
                  )}
                  ${!hideUnpairedIdeal && td?.start
                    ? metaItem(
                      t("athlete.startTime", lang),
                      fmtClockFine(td.start),
                      true,
                    )
                    : null}
                  ${!hideUnpairedIdeal && td?.finish
                    ? metaItem(
                      t("athlete.finishTime", lang),
                      fmtClockFine(td.finish),
                      true,
                    )
                    : null}
                  ${metaItem(
                    t("athlete.chips", lang),
                    (ath.tags ?? []).join(", ") || "—",
                    true,
                  )}
                </dl>
              </section>

              <!-- Split Times / Ideal Breakdown -->
              <section style="display: grid; gap: 0.45rem;">
                ${this.#loading
                  ? html`<span class="text-xs text-muted-foreground">…</span>`
                  : hideUnpairedIdeal
                  ? html`<span class="text-xs text-muted-foreground">—</span>`
                  : isIdeal && ideal
                  ? html`
                    <div class="t0-ideal-runs-grid">
                      <div class="t0-ideal-run-box">
                        <span class="text-xs text-muted-foreground">${t("ideal.run1", lang)}</span>
                        <span class="mono text-base font-semibold" style="font-variant-numeric: tabular-nums;">
                          ${ideal.run1.used}
                        </span>
                        <span class="mono text-xs text-muted-foreground" style="font-variant-numeric: tabular-nums;">
                          @ ${ideal.run1.finishClock}
                        </span>
                      </div>
                      <div class="t0-ideal-run-box">
                        <span class="text-xs text-muted-foreground">${t("ideal.run2", lang)}</span>
                        <span class="mono text-base font-semibold" style="font-variant-numeric: tabular-nums;">
                          ${ideal.run2.used}
                        </span>
                        <span class="mono text-xs text-muted-foreground" style="font-variant-numeric: tabular-nums;">
                          @ ${ideal.run2.finishClock}
                        </span>
                      </div>
                    </div>
                  `
                  : isIdeal && canEdit && td?.runs && td.runs.length > 0
                  ? html`
                    <div class="t0-ideal-runs-grid">
                      ${td.runs.map((r) => html`
                        <div class="t0-ideal-run-box">
                          <span class="text-xs text-muted-foreground">${r.label || `${t("ideal.colRuns", lang)} ${r.run}`}</span>
                          <span class="mono text-base font-semibold" style="font-variant-numeric: tabular-nums;">
                            ${r.used ? formatDurationAtResolution(r.used, resolution) : "—"}
                          </span>
                          ${r.finish
                            ? html`<span class="mono text-xs text-muted-foreground">@ ${fmtClock(r.finish)}</span>`
                            : null}
                        </div>
                      `)}
                    </div>
                  `
                  : stationRows.length === 0
                  ? html`<span class="text-xs text-muted-foreground">—</span>`
                  : html`
                    <div class="t0-splits-table">
                      <div class="t0-splits-head">
                        <span title="${ath.group
                          ? t("athlete.rankAcrossGroup", lang, { group: ath.group })
                          : t("athlete.overallRankDistance", lang)}">
                          ${t("athlete.colTot", lang)}
                        </span>
                        <span title="${t("athlete.genderRank", lang)}">
                          ${t("athlete.colGen", lang)}
                        </span>
                        <span title="${t("athlete.classRank", lang)}">
                          ${t("athlete.colCls", lang)}
                        </span>
                        <span>${t("athlete.colPoint", lang)}</span>
                        <span style="justify-self: end;">${t("athlete.colTime", lang)}</span>
                        <span style="justify-self: end;">${t("athlete.colSplit", lang)}</span>
                      </div>

                      ${stationRows.map((row) => {
                        const cumPace = fmtSpeedPace(row.km, row.cumMs);
                        const legPace = fmtSpeedPace(row.legKm, row.legMs);
                        const isFin = row.role === "finish";
                        return html`
                          <div class="t0-splits-row text-sm">
                            <span
                              class="mono text-xs text-muted-foreground"
                              title="${row.rankTotal ? `${row.rankTotal.rank} / ${row.rankTotal.total}` : ""}"
                            >
                              ${fmtRankBadge(row.rankTotal?.rank, isFin)}
                            </span>
                            <span
                              class="mono text-xs text-muted-foreground"
                              title="${row.rankGender ? `${row.rankGender.rank} / ${row.rankGender.total}` : ""}"
                            >
                              ${fmtRankBadge(row.rankGender?.rank, isFin)}
                            </span>
                            <span
                              class="mono text-sm font-semibold"
                              title="${row.rankClass ? `${row.rankClass.rank} / ${row.rankClass.total}` : ""}"
                            >
                              ${fmtRankBadge(row.rankClass?.rank, isFin)}
                            </span>

                            <div style="display: grid; gap: 0.1rem; min-width: 0;">
                              <span class="font-medium">${row.name}</span>
                              <div
                                class="mono text-xs text-muted-foreground"
                                style="display: inline-grid; grid-auto-flow: column; justify-content: start; gap: 0.5rem; font-variant-numeric: tabular-nums;"
                              >
                                <span>${row.passingClock}</span>
                                ${row.km !== null ? html`<span>${row.km} km</span>` : null}
                              </div>
                            </div>

                            <div style="display: grid; justify-items: end; gap: 0.1rem;">
                              <span class="mono text-sm sm:text-base font-medium" style="font-variant-numeric: tabular-nums;">
                                ${row.cumIso ? formatDurationAtResolution(row.cumIso, resolution) : "—"}
                              </span>
                              ${cumPace
                                ? html`
                                  <div
                                    class="mono text-xs text-muted-foreground"
                                    style="display: inline-grid; grid-auto-flow: column; gap: 0.45rem; font-variant-numeric: tabular-nums;"
                                  >
                                    <span>${cumPace.kmh} ${t("athlete.speedUnit", lang)}</span>
                                    <span>${cumPace.minkm} /km</span>
                                  </div>
                                `
                                : null}
                            </div>

                            <div style="display: grid; justify-items: end; gap: 0.1rem;">
                              <div
                                style="display: inline-grid; grid-auto-flow: column; align-items: center; gap: 0.35rem;"
                              >
                                <span class="mono text-sm sm:text-base" style="font-variant-numeric: tabular-nums;">
                                  ${formatMsAtResolution(row.legMs, resolution)}
                                </span>
                                ${row.legRankClass
                                  ? html`
                                    <span
                                      class="t0-splits-rank-pill mono"
                                      title="${t("athlete.legRankInClass", lang)}: ${row.legRankClass.rank} / ${row.legRankClass.total}"
                                    >
                                      ${fmtRankBadge(row.legRankClass.rank)}
                                    </span>
                                  `
                                  : null}
                              </div>
                              ${legPace
                                ? html`
                                  <div
                                    class="mono text-xs text-muted-foreground"
                                    style="display: inline-grid; grid-auto-flow: column; gap: 0.45rem; font-variant-numeric: tabular-nums;"
                                  >
                                    <span>${legPace.kmh} ${t("athlete.speedUnit", lang)}</span>
                                    <span>${legPace.minkm} /km</span>
                                  </div>
                                `
                                : null}
                            </div>
                          </div>
                        `;
                      })}
                    </div>
                  `}
              </section>

              <!-- Operator Controls (lazy-loaded only when authenticated & authorized) -->
              ${canEdit && this.#operatorReady && this.#race
                ? html`
                  <t0-athlete-operator
                    .race="${this.#race}"
                    .athlete="${ath}"
                    .lang="${lang}"
                  ></t0-athlete-operator>
                `
                : null}

              <!-- Debug: Gated behind bug icon (hidden for unpaired public Ideal athletes) -->
              ${!hideUnpairedIdeal
                ? html`
                  <section style="display: grid; gap: 0.5rem;">
                <button
                  type="button"
                  aria-expanded="${this.#debugOpen}"
                  title="${t("athlete.debugAllPasses", lang, { count: debugCount })}"
                  style="display: inline-grid; grid-auto-flow: column; align-items: center; gap: 0.4rem; justify-self: start; padding: 0.3rem 0.45rem; border-radius: var(--radius); border: 0; background: transparent; color: var(--muted-foreground); cursor: pointer;"
                  @click="${() => {
                    this.#debugOpen = !this.#debugOpen;
                  }}"
                >
                  ${t0Icon("bug")}
                  <span class="mono text-xs">${debugCount}</span>
                </button>

                ${this.#debugOpen
                  ? (this.#loading
                    ? html`<span class="text-xs text-muted-foreground">…</span>`
                    : auditEntries.length > 0
                    ? html`
                      <div class="t0-oplive-audit-list">
                        ${auditEntries.map((entry) => {
                          const { event, voided } = entry;
                          const canVoid = canEdit && !voided &&
                            (event.op === "pass" ||
                              event.op === "start" ||
                              event.op === "tag" ||
                              event.op === "flag");
                          const metaTitle = [event.src, event.by, event.note, event.id]
                            .filter(Boolean)
                            .join(" · ");
                          return html`
                            <div
                              class="t0-oplive-audit-row mono ${voided
                                ? "t0-oplive-audit-row-voided"
                                : ""}"
                              title="${metaTitle}"
                            >
                              <span style="font-variant-numeric: tabular-nums;">
                                ${this.#formatAuditClock(event.ns)}
                              </span>
                              <span class="t0-oplive-op-pill">${event.op}</span>
                              <span
                                class="text-muted-foreground"
                                style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap;"
                              >
                                ${this.#auditSummary(entry)}
                              </span>
                              <span class="text-muted-foreground">
                                ${event.by ?? event.src}
                              </span>
                              ${canVoid
                                ? html`
                                  <button
                                    type="button"
                                    class="t0-oplive-btn-danger"
                                    ?disabled="${this.#voidBusyId === event.id}"
                                    @click="${() => this.#voidSignalById(event.id)}"
                                  >
                                    Void
                                  </button>
                                `
                                : html`
                                  <span style="font-weight: 600; color: var(--destructive);">
                                    ${voided ? "void" : ""}
                                  </span>
                                `}
                            </div>
                          `;
                        })}
                      </div>
                    `
                    : allSignals.length === 0
                    ? html`
                      <span class="mono text-xs text-muted-foreground">
                        ${t("athlete.noRecordedPasses", lang)}
                      </span>
                    `
                    : html`
                      <div style="display: grid; gap: 0.25rem;">
                        ${allSignals.map((sig) => {
                          const sigTime = sig.z ?? sig.time;
                          let isPreStart = Boolean(sig.preStart);
                          if (sig.preStart === undefined && td?.start && sig.ns) {
                            try {
                              const startNs = Temporal.ZonedDateTime.from(td.start).epochNanoseconds;
                              isPreStart = BigInt(sig.ns) <= startNs;
                            } catch {
                              // ignore unparseable start
                            }
                          }
                          const badgeLabel = sig.voided
                            ? "void"
                            : isPreStart
                            ? t("debug.preStart", lang)
                            : t("debug.pass", lang);
                          const badgeColor = sig.voided
                            ? "var(--destructive)"
                            : isPreStart
                            ? "oklch(0.82 0.16 80)"
                            : "oklch(0.76 0.16 162)";
                          const metaTitle = [sig.src, sig.by, sig.note].filter(Boolean).join(" · ");
                          const canVoidSig = canEdit && !sig.voided && Boolean(sig.eventId);
                          return html`
                            <div
                              class="mono text-xs"
                              title="${metaTitle}"
                              style="display: grid; grid-template-columns: ${canVoidSig
                                ? "11ch minmax(0, 1fr) auto auto 5rem"
                                : "11ch minmax(0, 1fr) auto auto"}; gap: 0.75rem; align-items: center; padding: 0.45rem 0.65rem; border-radius: var(--radius); border: 1px solid var(--border); background: var(--background); ${sig.voided ? "opacity: 0.55; text-decoration: line-through;" : ""}"
                            >
                              <span style="font-variant-numeric: tabular-nums;">
                                ${fmtClockFine(sigTime)}
                              </span>
                              <span class="text-muted-foreground" style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">
                                ${this.#timerName(sig.timer)}
                              </span>
                              <span class="text-muted-foreground">
                                ${sig.tag ? `#${sig.tag}` : (sig.src ?? "")}
                              </span>
                              <span style="font-weight: 600; color: ${badgeColor};">
                                ${badgeLabel}
                              </span>
                              ${canVoidSig
                                ? html`
                                  <button
                                    type="button"
                                    class="t0-oplive-btn-danger"
                                    ?disabled="${this.#voidBusyId === sig.eventId}"
                                    @click="${() => sig.eventId && this.#voidSignalById(sig.eventId)}"
                                  >
                                    Void
                                  </button>
                                `
                                : null}
                            </div>
                          `;
                        })}
                      </div>
                    `)
                  : null}
              </section>
                `
                : null}
            </div>
          `
          : null}
      </dialog>
    `;
  }
}

const metaItem = (
  label: string,
  value: string | TemplateResult,
  mono = false,
  title?: string,
) =>
  html`
    <div style="display: grid; gap: 0.1rem;" title="${title ?? ""}">
      <dt class="text-xs text-muted-foreground">${label}</dt>
      <dd class="${mono ? "mono" : ""} text-sm" style="margin: 0;">${value}</dd>
    </div>
  `;
