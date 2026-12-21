import "../css/watch-upload.css";
import "./t0-segment-performance.ts";
import type { SegmentTimingDetail } from "./t0-segment-performance.ts";
import { buildFinishPerformance } from "../helpers/segment_performance.ts";
import {
  type DeviceLogErrorCode,
  DeviceLogParseError,
  MAX_DEVICE_LOG_BYTES,
  type ParsedDeviceLog,
  parseDeviceLogJson,
} from "../helpers/device_log.ts";
import {
  deleteWatchLog,
  getWatchLog,
  saveWatchLog,
  type WatchLogRecord,
} from "../helpers/device_log_store.ts";
import { html, LitElement, type PropertyValueMap, type TemplateResult } from "lit";
import { consume } from "@lit/context";
import { t0Icon } from "./icon.ts";
import { customElement, query, state } from "lit/decorators.js";
import type { Starter, TagGuess } from "t0/server/types.ts";
import { context, type T0AppContext, type T0RaceContext } from "./context.ts";
import { getNdjson } from "../helpers/t0api.ts";
import { countryName } from "../helpers/country.ts";
import { flagIcon, medalIcon } from "./badge_svg.ts";
import {
  formatDurationAtResolution,
  raceResolution,
} from "../helpers/duration.ts";
import { t } from "../helpers/language.ts";
import { canEditRace } from "../helpers/race_auth.ts";
import {
  detectAthleteWarnings,
  formatAthleteWarning,
} from "../helpers/athlete_warnings.ts";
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
  percentile?: number | null;
  finishers?: number;
}

type StationTimingRow = SegmentTimingDetail;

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

const fmtRankSummary = (s: RankStanding, lang: string): TemplateResult => {
  const m = medal(s.rank);
  const base = s.total > 0 ? `${s.rank}. / ${s.total}` : `${s.rank}.`;
  return html`${m ? `${m} ` : ""}${base}${s.percentile != null
    ? html` <span class="t0-standing-percentile" title="${t("athlete.percentileNote", lang, { count: s.finishers ?? 0 })}">(P${Math.round(s.percentile)})</span>`
    : null}`;
};

const mapWatchErrorMessage = (
  code: DeviceLogErrorCode,
  lang: string,
): string => {
  switch (code) {
    case "empty":
      return t("watch.errEmpty", lang);
    case "too_large":
      return t("watch.errTooLarge", lang, {
        maxMb: Math.round(MAX_DEVICE_LOG_BYTES / (1024 * 1024)),
      });
    case "invalid_json":
      return t("watch.errInvalidJson", lang);
    case "not_object":
      return t("watch.errNotObject", lang);
    case "missing_device_log":
      return t("watch.errMissingDeviceLog", lang);
    case "missing_header":
      return t("watch.errMissingHeader", lang);
    case "missing_samples":
      return t("watch.errMissingSamples", lang);
    case "unusable_empty":
      return t("watch.errUnusableEmpty", lang);
    default:
      return t("watch.errInvalidJson", lang);
  }
};

const formatWatchDuration = (totalSec: number): string => {
  const safe = Math.max(0, Math.round(totalSec));
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
};

@customElement("t0-athlete-dialog")
export class T0AthleteDialog extends LitElement {
  @consume({ context, subscribe: true })
  @state()
  accessor context!: T0AppContext;

  @query("dialog")
  accessor #dialog!: HTMLDialogElement;

  @query("#t0-watch-file-input")
  accessor #watchFileInput!: HTMLInputElement;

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
  accessor #requestedOpTask: "meta" | null = null;

  @state()
  accessor #requestedOpTaskSeq = 0;

  async #openEditMetadata() {
    this.#requestedOpTask = "meta";
    this.#requestedOpTaskSeq += 1;
    await this.updateComplete;
    this.querySelector("t0-athlete-operator")?.scrollIntoView({
      behavior: "smooth",
      block: "nearest",
    });
  }

  @state()
  accessor #voidBusyId = "";

  @state()
  accessor #guessBusy = false;

  @state()
  accessor #guessError = "";

  @state()
  accessor #watchRecord: WatchLogRecord | null = null;

  @state()
  accessor #watchParsed: ParsedDeviceLog | null = null;

  @state()
  accessor #watchLoading = false;

  @state()
  accessor #watchUploading = false;

  @state()
  accessor #watchDragOver = false;

  @state()
  accessor #watchError = "";

  #watchLoadSeq = 0;

  #guessRequestIds = new Map<string, string>();

  async #reviewGuess(guess: TagGuess, accept: boolean) {
    if (!this.#canEdit() || !this.#race?.id || !this.#athlete || this.#guessBusy) return;
    const raceId = this.#race.id, athleteId = this.#athlete.id;
    const key = JSON.stringify([raceId, athleteId, guess.tag, guess.gateEventId, guess.readEventId, accept]);
    const id = this.#guessRequestIds.get(key) ?? crypto.randomUUID();
    this.#guessRequestIds.set(key, id);
    this.#guessBusy = true; this.#guessError = "";
    try {
      const { postRaceSignal } = await import("../helpers/operator_signal.ts");
      await postRaceSignal(raceId, { id, op: "tag", athleteId, guessTag: guess.tag,
        ...(accept ? { add: [guess.tag] } : { remove: [guess.tag] }),
        note: `${accept ? "Confirmed" : "Rejected"} startgate tag guess`,
      }, this.#race.machine);
      this.#guessRequestIds.delete(key);
    } catch (err) {
      this.#guessError = err instanceof Error ? err.message : String(err);
    } finally {
      this.#guessBusy = false;
    }
  }

  #renderTagGuesses(lang: string) {
    const guesses = this.#athlete?.tagGuesses ?? [];
    if (!guesses.length) return null;
    return html`<div class="t0-tag-guesses" aria-label="${t("tagGuess.suggestions", lang, { count: guesses.length })}">
      ${guesses.map(g => html`<div class="t0-tag-guess">
        <div><strong class="mono">${g.tag}${g.applied ? " *" : ""}</strong>
          <span class="t0-tag-guess-pill">${t(g.applied ? "tagGuess.guessed" : "tagGuess.suggested", lang)}</span>
          <div class="text-xs text-muted-foreground">${t("tagGuess.startDiff", lang)}
            <span class="mono">${g.diffMs >= 0 ? "+" : ""}${(g.diffMs / 1000).toFixed(3)} s</span>
            ${g.offsetMs ? html` · ${t("tagGuess.readerOffset", lang)} ${(g.offsetMs / 1000).toFixed(3)} s` : null}
            · ${t(g.supported ? "tagGuess.courseSupported" : "tagGuess.needsReview", lang)}
          </div>
        </div>
        ${this.#canEdit() ? html`<div class="t0-tag-guess-actions">
          <button class="t0-btn-secondary" type="button" ?disabled="${this.#guessBusy}" @click="${() => this.#reviewGuess(g, true)}">${t("tagGuess.confirm", lang)}</button>
          <button class="t0-btn-secondary" type="button" ?disabled="${this.#guessBusy}" @click="${() => this.#reviewGuess(g, false)}">${t("tagGuess.reject", lang)}</button>
        </div>` : null}
      </div>`)}
      ${this.#guessError ? html`<p role="alert">${this.#guessError}</p>` : null}
    </div>`;
  }

  #operatorLoadPromise: Promise<void> | null = null;
  #unsubscribeMachine: (() => void) | null = null;
  #comparisonRows: AthleteTimesResponse[] = [];
  #sprintHeatId: string | null = null;

  #sprintHeat() {
    return this.#sprintHeatId ? this.#race?.machine?.getSprintResults()?.classes
      .flatMap(c => c.heats).find(h => h.heat.id === this.#sprintHeatId) : undefined;
  }

  #comparisonAthletes(): readonly Starter[] {
    if (this.#sprintHeatId) return this.#sprintHeat()?.rows.map(row => row.athlete) ?? [];
    return this.#race?.machine?.getAthletes() ?? this.#race?.athletes ?? [];
  }

  /** Heat clocks, bibs and comparison field must never fall back to prologue data. */
  #timingRows(): AthleteTimesResponse[] {
    if (!this.#sprintHeatId) return [...(this.#race?.machine?.getResults().values() ?? [])];
    const zone = this.#race?.active?.timeZone ?? "Europe/Oslo";
    const clock = (ns: bigint | null | undefined) => ns == null ? null
      : Temporal.Instant.fromEpochNanoseconds(ns).toZonedDateTimeISO(zone).toString();
    return this.#sprintHeat()?.rows.map(({ athlete, result, status }) => ({
      id: athlete.id, status, start: clock(result?.startNs), finish: clock(result?.finishNs),
      used: result?.usedDurationIso ?? null,
      passes: result?.passes.map(p => ({
        id: p.id, name: p.name, role: p.role, km: p.km, elapsed: p.elapsedIso,
        ...(p.ns != null ? { pass: { timer: p.timer ?? "", tag: p.tag ?? "", ns: p.ns.toString(), z: clock(p.ns)! } } : {}),
      })) ?? [],
    })) ?? [];
  }

  override createRenderRoot() {
    return this;
  }

  override connectedCallback() {
    super.connectedCallback();
    document?.addEventListener("t0-operator-signal-applied", this.#handleSignalApplied);
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.#unsubscribeMachine?.();
    this.#unsubscribeMachine = null;
    document?.removeEventListener("t0-operator-signal-applied", this.#handleSignalApplied);
  }

  override willUpdate(_changed: PropertyValueMap<this>) {
    this.#maybeLoadOperator();
  }

  #canEdit(): boolean {
    return !this.#sprintHeatId && canEditRace(this.context?.auth?.user, this.#race);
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
      const latestAth = this.#sprintHeatId
        ? this.#sprintHeat()?.rows.find(r => r.athlete.id === this.#athlete!.id)?.athlete ?? this.#athlete
        : machine.getAthlete(this.#athlete.id) ?? this.#athlete;
      this.#athlete = latestAth;
      const allRows = this.#timingRows();
      const merged = allRows.find(r => r.id === latestAth.id) ?? null;
      this.#timesData = merged;
      this.#computeAllStats(race, latestAth, allRows, merged);
      this.#loading = false;
      this.requestUpdate();
      return;
    }
    if (!this.#sprintHeatId) void this.#loadTimesFallback(race, this.#athlete, true);
  };

  #computeAllStats(
    race: T0RaceContext,
    athlete: Starter,
    allRaceTimes: AthleteTimesResponse[],
    singleData: AthleteTimesResponse | null,
  ) {
    this.#comparisonRows = allRaceTimes;
    const athletes = this.#comparisonAthletes();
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

    const excludedIds = new Set(athletes
      .filter(a => ["DNS", "DNF", "DSQ", "LPD"].includes(a.status ?? ""))
      .map(a => a.id));
    const eligibleRows = allRaceTimes.filter(r => !excludedIds.has(r.id));
    const groupRows = eligibleRows.filter(r => sameGroupIds.has(r.id));
    const genderRows = eligibleRows.filter(r => sameGenderIds.has(r.id));
    const classRows = eligibleRows.filter(r => sameClassIds.has(r.id));
    const resolution = raceResolution(race);
    const totalFin = buildFinishPerformance(groupRows, athlete.id, resolution);
    const genderFin = hasGender ? buildFinishPerformance(genderRows, athlete.id, resolution) : null;
    const classFin = buildFinishPerformance(classRows, athlete.id, resolution);

    // Keep registered-field counts in the placing; percentiles use valid finishers.
    this.#rankTotal = totalFin
      ? { ...totalFin, finishers: totalFin.total, total: sameGroupIds.size }
      : null;
    this.#rankGender = genderFin
      ? { ...genderFin, finishers: genderFin.total, total: sameGenderIds.size }
      : null;
    this.#rankClass = classFin
      ? { ...classFin, finishers: classFin.total, total: sameClassIds.size }
      : (allRaceTimes.length > 0 ? null : this.#rankClass);

    if (this.#sprintHeatId) {
      const place = this.#sprintHeat()?.rows.find(row => row.athlete.id === athlete.id)?.place;
      for (const standing of [this.#rankClass, this.#rankGender, this.#rankTotal]) {
        if (standing && place != null) standing.rank = place;
      }
    }
    const passes = singleData?.passes ?? [];
    const kms = inferPassKms(race, athlete, passes);

    this.#stationRows = passes.map((p, i) => {
      const km = kms[i];
      const prevKm = i > 0 ? kms[i - 1] : 0;
      const legKm = km !== null && prevKm !== null && km > prevKm
        ? Number((km - prevKm).toFixed(2))
        : i === 0 ? km : null;
      return { index: i, km, legKm, cumMs: toMs(p.elapsed) };
    });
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
    sprintHeatId: string | null = null,
  ) {
    this.#unsubscribeMachine?.();
    this.#unsubscribeMachine = null;
    this.#comparisonRows = [];
    this.#race = race;
    this.#sprintHeatId = sprintHeatId;
    const machine = race.machine;
    const initialAth = (sprintHeatId
      ? this.#sprintHeat()?.rows.find(row => row.athlete.id === athlete.id)?.athlete
      : machine?.hydrated ? machine.getAthlete(athlete.id) : undefined) ?? athlete;
    this.#athlete = initialAth;
    this.#guessError = "";
    this.#lang = lang;
    this.#rankClass = rank !== null ? { rank, total: 0 } : null;
    this.#rankGender = null;
    this.#rankTotal = null;
    this.#stationRows = [];
    this.#debugOpen = false;
    this.#timesData = null;
    this.#loading = true;
    this.#watchRecord = null;
    this.#watchParsed = null;
    this.#watchError = "";
    this.#watchUploading = false;
    this.#watchDragOver = false;
    this.#watchLoading = Boolean(race.id && initialAth.id);
    if (race.id && initialAth.id) {
      void this.#loadStoredWatchLog(race.id, initialAth.id, lang);
    }
    this.#maybeLoadOperator();
    await this.updateComplete;
    if (this.#dialog && !this.#dialog.open) {
      this.#dialog.showModal();
    }
    this.#unsubscribeMachine = machine?.subscribe(this.#handleSignalApplied) ?? null;

    if (race.id && initialAth.id) {
      if (machine?.hydrated) {
        const allRows = this.#timingRows();
        const merged = allRows.find(r => r.id === initialAth.id) ?? null;
        this.#timesData = merged;
        this.#computeAllStats(race, initialAth, allRows, merged);
        this.#loading = false;
        return;
      }
      if (!this.#sprintHeatId) await this.#loadTimesFallback(race, initialAth, this.#canEdit());
      else this.#loading = false;
    } else {
      this.#loading = false;
    }
  }

  close() {
    if (this.#dialog?.open) {
      this.#dialog.close();
    }
  }

  async #loadStoredWatchLog(
    raceId: string,
    athleteId: string,
    lang: string,
  ) {
    const seq = ++this.#watchLoadSeq;
    this.#watchLoading = true;
    this.#watchError = "";
    try {
      const stored = await getWatchLog(raceId, athleteId);
      if (seq !== this.#watchLoadSeq) return;
      if (stored) {
        this.#watchRecord = stored;
        this.#watchParsed = parseDeviceLogJson(stored.rawText);
      } else {
        this.#watchRecord = null;
        this.#watchParsed = null;
      }
    } catch (err) {
      if (seq !== this.#watchLoadSeq) return;
      this.#watchRecord = null;
      this.#watchParsed = null;
      this.#watchError = err instanceof DeviceLogParseError
        ? mapWatchErrorMessage(err.code, this.context?.lang || lang)
        : t("watch.errReadFailed", this.context?.lang || lang);
    } finally {
      if (seq === this.#watchLoadSeq) {
        this.#watchLoading = false;
      }
    }
  }

  async #handleWatchFile(file: File | undefined) {
    const raceId = this.#race?.id ?? "";
    const athleteId = this.#athlete?.id ?? "";
    const lang = this.context?.lang || this.#lang;
    if (!file || !raceId || !athleteId || this.#watchUploading) return;

    this.#watchUploading = true;
    this.#watchError = "";
    try {
      if (file.size === 0) {
        this.#watchError = mapWatchErrorMessage("empty", lang);
        return;
      }
      if (file.size > MAX_DEVICE_LOG_BYTES) {
        this.#watchError = mapWatchErrorMessage("too_large", lang);
        return;
      }
      const rawText = await file.text();
      const parsed = parseDeviceLogJson(rawText);
      const saved = await saveWatchLog({
        raceId,
        athleteId,
        fileName: file.name,
        byteLength: file.size,
        rawText,
      });
      this.#watchRecord = saved;
      this.#watchParsed = parsed;
    } catch (err) {
      if (err instanceof DeviceLogParseError) {
        this.#watchError = mapWatchErrorMessage(err.code, lang);
      } else {
        this.#watchError = t("watch.errSaveFailed", lang);
      }
    } finally {
      this.#watchUploading = false;
      if (this.#watchFileInput) this.#watchFileInput.value = "";
    }
  }

  async #removeWatchLog() {
    const raceId = this.#race?.id ?? "";
    const athleteId = this.#athlete?.id ?? "";
    if (!raceId || !athleteId) return;
    await deleteWatchLog(raceId, athleteId);
    this.#watchRecord = null;
    this.#watchParsed = null;
    this.#watchError = "";
  }

  #openWatchSheet(hideUnpairedIdeal: boolean) {
    const raceId = this.#race?.id ?? "";
    const ath = this.#athlete;
    if (!raceId || !ath?.id) return;
    this.dispatchEvent(
      new CustomEvent("t0-open-watch-sheet", {
        bubbles: true,
        composed: true,
        detail: {
          raceId,
          athleteId: ath.id,
          athlete: ath,
          timesData: this.#timesData,
          hideUnpairedIdeal,
        },
      }),
    );
  }

  #renderWatchSection(lang: string, hideUnpairedIdeal: boolean) {
    const parsed = this.#watchParsed;
    const record = this.#watchRecord;

    return html`
      <section class="t0-watch-upload" aria-label="${t("watch.sectionTitle", lang)}">
        <div class="t0-watch-upload-head">
          <h3>${t("watch.sectionTitle", lang)}</h3>
          <p>${t("watch.sectionSubtitle", lang)}</p>
        </div>

        <input
          id="t0-watch-file-input"
          class="t0-watch-file-input"
          type="file"
          accept=".json,application/json"
          @change="${(e: Event) => {
            const input = e.currentTarget as HTMLInputElement;
            void this.#handleWatchFile(input.files?.[0]);
          }}"
        />

        ${this.#watchLoading
          ? html`<span class="text-xs text-muted-foreground">${t("watch.uploading", lang)}</span>`
          : parsed && record
          ? html`
            <div class="t0-watch-file-meta mono">
              <span>${record.fileName}</span>
            </div>
            <div class="t0-watch-summary-grid">
              <div class="t0-watch-stat-chip">
                <span class="t0-watch-stat-label">${t("watch.device", lang)}</span>
                <span class="t0-watch-stat-value">${parsed.device.name || "—"}</span>
              </div>
              <div class="t0-watch-stat-chip">
                <span class="t0-watch-stat-label">${t("watch.distance", lang)}</span>
                <span class="t0-watch-stat-value mono">${parsed.header.distanceKm.toFixed(2)} ${t("watch.unitKm", lang)}</span>
              </div>
              <div class="t0-watch-stat-chip">
                <span class="t0-watch-stat-label">${t("watch.duration", lang)}</span>
                <span class="t0-watch-stat-value mono">${formatWatchDuration(parsed.durationSec)}</span>
              </div>
              <div class="t0-watch-stat-chip">
                <span class="t0-watch-stat-label">${t("watch.ascent", lang)}</span>
                <span class="t0-watch-stat-value mono">${parsed.header.ascentM !== null
                  ? `${Math.round(parsed.header.ascentM)} ${t("watch.unitM", lang)}`
                  : "—"}</span>
              </div>
              <div class="t0-watch-stat-chip">
                <span class="t0-watch-stat-label">${t("watch.samples", lang)}</span>
                <span class="t0-watch-stat-value mono">${parsed.channelAvailability.totalSamples}</span>
              </div>
            </div>
            <div class="t0-watch-actions">
              <button
                type="button"
                class="t0-btn-primary"
                @click="${() => this.#openWatchSheet(hideUnpairedIdeal)}"
              >
                ${t0Icon("activity")}
                <span>${t("watch.openAnalysis", lang)}</span>
              </button>
              <button
                type="button"
                class="t0-btn-secondary"
                ?disabled="${this.#watchUploading}"
                @click="${() => this.#watchFileInput?.click()}"
              >
                ${t0Icon("pencil")}
                <span>${t("watch.replace", lang)}</span>
              </button>
              <button
                type="button"
                class="t0-btn-secondary"
                ?disabled="${this.#watchUploading}"
                @click="${() => void this.#removeWatchLog()}"
              >
                ${t0Icon("trash")}
                <span>${t("watch.remove", lang)}</span>
              </button>
            </div>
          `
          : html`
            <div
              class="t0-watch-dropzone"
              data-dragover="${this.#watchDragOver}"
              @dragover="${(e: DragEvent) => {
                e.preventDefault();
                this.#watchDragOver = true;
              }}"
              @dragleave="${() => {
                this.#watchDragOver = false;
              }}"
              @drop="${(e: DragEvent) => {
                e.preventDefault();
                this.#watchDragOver = false;
                void this.#handleWatchFile(e.dataTransfer?.files?.[0]);
              }}"
              @click="${() => this.#watchFileInput?.click()}"
            >
              <span class="t0-watch-dropzone-icon">${t0Icon("upload")}</span>
              <p class="t0-watch-dropzone-hint">
                ${this.#watchUploading ? t("watch.uploading", lang) : t("watch.dropHint", lang)}
              </p>
              <button
                type="button"
                class="t0-btn-secondary"
                ?disabled="${this.#watchUploading}"
                @click="${(e: Event) => {
                  e.stopPropagation();
                  this.#watchFileInput?.click();
                }}"
              >
                ${t0Icon("upload")}
                <span>${t("watch.chooseFile", lang)}</span>
              </button>
            </div>
          `}

        ${this.#watchError
          ? html`<p class="t0-watch-error" role="alert">${this.#watchError}</p>`
          : null}
      </section>
    `;
  }

  #handleBackdropClick(e: MouseEvent) {
    const rect = this.#dialog?.getBoundingClientRect();
    if (e.target === this.#dialog && rect && (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom)) {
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
          ? `${ev.station}${ev.tag ? ` #${ev.tag}` : ""}`
          : this.#timerName(String(ev.timer ?? ""));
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
    const status = this.#sprintHeatId ? td?.status ?? "" : ath?.status ?? td?.status ?? "";
    const warnings = ath ? detectAthleteWarnings(ath) : [];
    const heat = this.#sprintHeat()?.heat;
    const heatLabel = heat ? heat.round === "final" ? (lang === "en" ? "Final" : "Finale")
      : `${heat.round === "semifinal" ? (lang === "en" ? "Semifinal" : "Semifinale") : (lang === "en" ? "Quarterfinal" : "Kvartfinale")} ${heat.number}` : "";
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
        class="t0-dialog t0-athlete-sheet"
        aria-label="${ath ? `${ath.gn} ${ath.fn}` : t("athlete.details", lang)}"
        @click="${this.#handleBackdropClick}"
        @close="${() => {
          this.#unsubscribeMachine?.();
          this.#unsubscribeMachine = null;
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
                  <h2 class="text-xl sm:text-2xl font-medium" style="margin: 0; letter-spacing: -0.02em;">
                    ${ath.gn} <span class="font-bold">${ath.fn}</span>
                  </h2>
                  ${heatLabel ? html`<span class="text-sm text-muted-foreground">${heatLabel}</span>` : null}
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

              ${warnings.length > 0
                ? html`
                  <section class="t0-athlete-warnings" role="status" aria-label="${t("athleteWarn.title", lang)}">
                    <div class="t0-athlete-warnings-head">
                      <span class="t0-athlete-warnings-icon" aria-hidden="true">${t0Icon("alert-triangle")}</span>
                      <span class="t0-athlete-warnings-title">${t("athleteWarn.title", lang)}</span>
                      ${canEdit && this.#operatorReady
                        ? html`
                          <button
                            type="button"
                            class="t0-btn-secondary"
                            @click="${() => void this.#openEditMetadata()}"
                          >
                            ${t0Icon("pencil")}
                            <span>${t("athleteWarn.fixAction", lang)}</span>
                          </button>
                        `
                        : null}
                    </div>
                    <ul class="t0-athlete-warnings-list">
                      ${warnings.map((w) => html`<li>${formatAthleteWarning(w, lang, t)}</li>`)}
                    </ul>
                  </section>
                `
                : null}

              <!-- Metadata grouped by topic -->
              <div class="t0-athlete-metadata">
                <section class="t0-athlete-meta-group" aria-label="${t("athlete.personSection", lang)}">
                  <dl class="t0-dialog-meta">
                    ${ath.cat
                      ? metaItem(t("common.class", lang), html`
                          <a
                            href="/race/${raceId}/${targetTab}?${new URLSearchParams({
                              ...(ath.gender === "f" || ath.gender === "m"
                                ? { gender: ath.gender }
                                : {}),
                              cat: ath.cat,
                            }).toString()}"
                            class="t0-athlete-meta-link"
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
                        `)
                      : null}
                    ${ath.group
                      ? metaItem(t("common.distance", lang), html`
                          <a
                            href="/race/${raceId}/${targetTab}?${new URLSearchParams({
                              group: ath.group,
                            }).toString()}"
                            class="t0-athlete-meta-link"
                            title="${targetTabLabel}: ${ath.group}"
                            @click="${(e: Event) =>
                              navigateFilter(e, {
                                group: ath.group,
                                gender: "",
                                cat: "",
                              })}"
                          >${ath.group}</a>
                        `)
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
                  </dl>
                </section>
                <section class="t0-athlete-meta-group" aria-label="${t("athlete.timingSection", lang)}">
                  <dl class="t0-dialog-meta">
                    ${metaItem(
                      t("athlete.plannedStart", lang),
                      heat?.plannedStart ?? (ath.startplanned || "—"),
                      true,
                    )}
                    ${!hideUnpairedIdeal && status !== "DNS" && td?.start
                      ? metaItem(
                        t("athlete.startTime", lang),
                        fmtClockFine(td.start),
                        true,
                      )
                      : null}
                    ${!hideUnpairedIdeal && status !== "DNS" && td?.finish
                      ? metaItem(
                        t("athlete.finishTime", lang),
                        fmtClockFine(td.finish),
                        true,
                      )
                      : null}
                    ${!hideUnpairedIdeal && status !== "DNS" && !isIdeal && td?.used
                      ? metaItem(t("athlete.raceTime", lang), formatDurationAtResolution(td.used, resolution), true)
                      : null}
                    ${isIdeal && ideal ? html`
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
                    ` : null}
                    ${metaItem(
                      t("athlete.chips", lang),
                      (ath.tags ?? []).join(", ") || "—",
                      true,
                    )}
                  </dl>
                  ${this.#renderTagGuesses(lang)}
                </section>
                <section class="t0-athlete-meta-group t0-athlete-standings" aria-label="${t("athlete.standingsSection", lang)}">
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
                      `
                      : !hideUnpairedIdeal
                      ? html`
                        ${this.#rankClass !== null
                          ? metaItem(
                            ath.cat
                              ? t("athlete.classWithName", lang, { cat: ath.cat })
                              : t("athlete.classRank", lang),
                            fmtRankSummary(this.#rankClass, lang),
                            true,
                          )
                          : null}
                        ${this.#rankGender !== null && isRankableGender(ath.gender)
                          ? metaItem(
                            `${genderLabel(ath.gender, lang)}${ath.group ? ` ${ath.group}` : ""}`,
                            fmtRankSummary(this.#rankGender, lang),
                            true,
                          )
                          : null}
                        ${this.#rankTotal !== null
                          ? metaItem(
                            ath.group
                              ? t("athlete.overallWithGroup", lang, { group: ath.group })
                              : t("athlete.overallRank", lang),
                            fmtRankSummary(this.#rankTotal, lang),
                            true,
                            ath.group
                              ? t("athlete.rankAcrossGroup", lang, { group: ath.group })
                              : undefined,
                          )
                          : null}
                      `
                      : null}
                  </dl>
                </section>
              </div>

              <!-- Segment chart / Ideal breakdown -->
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
                  : isIdeal
                  ? null
                  : html`<t0-segment-performance
                      .athlete="${ath}"
                      .athletes="${this.#comparisonAthletes()}"
                      .results="${this.#comparisonRows}"
                      .target="${td}"
                      .details="${stationRows}"
                      .resolution="${resolution}"
                      .lang="${lang}"
                    ></t0-segment-performance>`}
              </section>

              <!-- Sport Watch DeviceLog Upload & Summary -->
              ${this.#renderWatchSection(lang, hideUnpairedIdeal)}

              <!-- Operator Controls (lazy-loaded only when authenticated & authorized) -->
              ${canEdit && this.#operatorReady && this.#race
                ? html`
                  <t0-athlete-operator
                    .race="${this.#race}"
                    .athlete="${ath}"
                    .lang="${lang}"
                    .requestedTask="${this.#requestedOpTask}"
                    .requestedTaskSeq="${this.#requestedOpTaskSeq}"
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
