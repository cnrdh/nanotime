import "./t0-sprint-editor.ts";
import "./t0-live-operator.ts";
import type { T0SprintEditor } from "./t0-sprint-editor.ts";
import { type MessageKey, t } from "../helpers/language.ts";
import { supportsStartGateTagGuessing } from "t0/server/timing/tag_guess.ts";
import { html, LitElement, type PropertyValues } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { consume } from "@lit/context";
import "../css/operator-setup.css";
import {
  context,
  raceContext,
  type T0AppContext,
  type T0RaceContext,
} from "./context.ts";
import { raceResolution, VALID_RESOLUTIONS } from "../helpers/duration.ts";
import {
  clearBrowserEmitFetchCache,
  fetchRaceTimingInBrowser,
} from "../helpers/emit_browser_fetch.ts";
import { defaultRaceLinks, safeExternalHref } from "../helpers/race_links.ts";
import { t0Icon } from "./icon.ts";
import type {
  CompetitionType,
  EmitStation,
  Group,
  GroupTimerSpec,
  Race,
  RaceLink,
  RaceRunConfig,
  StartType,
  Timer,
} from "t0/server/types.ts";

type StationRole = "start" | "pass" | "finish";
type SetupTask =
  | "athletes"
  | "competition"
  | "name"
  | "where"
  | "when"
  | "links"
  | "stations"
  | "fetch"
  | "courses"
  | "resolution";

interface RunDraft {
  uid: string;
  run: number;
  label: string;
  start: string;
  end: string;
  durationMinutes: string;
  minElapsedSeconds: string;
}

interface TimingFetchSummary {
  complete?: boolean;
  pendingSerials?: number[];
  serials: number[];
  pages: number;
  fetched: number;
  inserted: number;
  errors: string[];
}

interface LinkDraft {
  uid: string;
  label: string;
  href: string;
  title: string;
  hreflang: string;
}

const EMIT_API_VIA = "https://api.emit.se/v1";

interface StationDraft {
  uid: string;
  id: string;
  name: string;
  serial: string;
  code: string;
  role: StationRole;
  via: string;
  required?: boolean;
  aliases: string[];
}

interface SplitDraft {
  uid: string;
  id?: string;
  rule?: string;
  name: string;
  km: string;
  role: StationRole;
  ids: string[];
}

interface CourseDraft {
  uid: string;
  name: string;
  rounds: string;
  track?: number;
  splits: SplitDraft[];
}

const COMMON_TIMEZONES = [
  "Europe/Oslo",
  "Europe/Stockholm",
  "Europe/Copenhagen",
  "Europe/Helsinki",
  "Europe/Zurich",
  "Europe/Berlin",
  "Europe/Vienna",
  "Europe/Paris",
  "Europe/London",
  "UTC",
] as const;

const BASE_RESOLUTIONS = [1, 10, 100, 1_000, 1_000_000, 1_000_000_000] as const;

const resolutionLabel = (res: number): string => {
  switch (res) {
    case 1:
      return "1s";
    case 10:
      return "0.1s";
    case 100:
      return "0.01s";
    case 1_000:
      return "1ms";
    case 10_000:
      return "0.1ms";
    case 100_000:
      return "10µs";
    case 1_000_000:
      return "1µs";
    case 10_000_000:
      return "100ns";
    case 100_000_000:
      return "10ns";
    case 1_000_000_000:
      return "1ns";
    default:
      return `${res} Hz`;
  }
};

const normalizeRole = (role: string | undefined): StationRole => {
  switch (role) {
    case "start":
      return "start";
    case "finish":
      return "finish";
    default:
      return "pass";
  }
};

const parseActiveDateTime = (
  raw: unknown,
  timeZone: string,
): { date: string; time: string } => {
  if (!raw) return { date: "", time: "" };
  const s = String(raw).trim();
  try {
    const zdt = Temporal.ZonedDateTime.from(s).withTimeZone(timeZone);
    return {
      date: zdt.toPlainDate().toString(),
      time: zdt.toPlainTime().toString({ smallestUnit: "second" }),
    };
  } catch {
    try {
      const zdt = Temporal.Instant.from(s).toZonedDateTimeISO(timeZone);
      return {
        date: zdt.toPlainDate().toString(),
        time: zdt.toPlainTime().toString({ smallestUnit: "second" }),
      };
    } catch {
      const m = s.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2})?)/);
      if (m) {
        return {
          date: m[1],
          time: m[2].length === 5 ? `${m[2]}:00` : m[2],
        };
      }
      return { date: "", time: "" };
    }
  }
};

const isValidTimeZone = (tz: string): boolean => {
  if (!tz) return false;
  try {
    new Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};

const normalizeTimePart = (raw: string): string | null => {
  const trimmed = raw.trim();
  const m = trimmed.match(/^(\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  const ss = Number(m[3] ?? "0");
  if (hh > 23 || mm > 59 || ss > 59) return null;
  return `${m[1]}:${m[2]}:${String(ss).padStart(2, "0")}`;
};

const addMinutesToClock = (raw: string, addMin: number): string => {
  const norm = normalizeTimePart(raw);
  if (!norm) return "18:35:00";
  const [hh, mm, ss] = norm.split(":").map(Number);
  const totalSec =
    (((hh * 3600 + mm * 60 + ss + addMin * 60) % 86400) + 86400) % 86400;
  const nh = Math.floor(totalSec / 3600);
  const nm = Math.floor((totalSec % 3600) / 60);
  const ns = totalSec % 60;
  return `${String(nh).padStart(2, "0")}:${String(nm).padStart(2, "0")}:${
    String(ns).padStart(2, "0")
  }`;
};

const isValidRunTimeInput = (raw: string): boolean => {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (normalizeTimePart(trimmed) !== null) return true;
  return /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(trimmed);
};

const toZonedIsoString = (
  dateStr: string,
  timeStr: string,
  timeZone: string,
): string | null => {
  const date = dateStr.trim();
  const time = normalizeTimePart(timeStr);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !time) return null;
  try {
    const pdt = Temporal.PlainDateTime.from(`${date}T${time}`);
    return pdt.toZonedDateTime(timeZone).toString();
  } catch {
    return null;
  }
};

const computeCanonicalStationIds = (
  stations: StationDraft[],
): { ids: Map<string, string>; serialCounts: Map<string, number> } => {
  const serialCounts = new Map<string, number>();
  for (const s of stations) {
    const serial = s.serial.trim();
    if (!serial) continue;
    serialCounts.set(serial, (serialCounts.get(serial) ?? 0) + 1);
  }
  const ids = new Map<string, string>();
  for (const s of stations) {
    const serial = s.serial.trim();
    const code = s.code.trim();
    if (!serial) {
      ids.set(s.uid, s.id || s.uid);
      continue;
    }
    const count = serialCounts.get(serial) ?? 1;
    if (count > 1) {
      ids.set(s.uid, code ? `${serial}:${code}` : s.uid);
    } else {
      ids.set(s.uid, serial);
    }
  }
  return { ids, serialCounts };
};

type RaceSetupKey = Extract<MessageKey, `raceSetup.${string}`> extends
  `raceSetup.${infer K}` ? K
  : never;

const copy = (lang: string): Readonly<Record<RaceSetupKey, string>> =>
  new Proxy({} as Record<RaceSetupKey, string>, {
    get: (_target, prop) =>
      t(`raceSetup.${String(prop)}` as MessageKey, lang),
  });

declare global {
  interface HTMLElementTagNameMap {
    "t0-race-setup": T0RaceSetup;
  }
}

@customElement("t0-race-setup")
export class T0RaceSetup extends LitElement {
  @consume({ context, subscribe: true })
  @state()
  accessor context!: T0AppContext;

  @consume({ context: raceContext, subscribe: true })
  @state()
  accessor race!: T0RaceContext;

  @property()
  accessor section: "event" | "timing" | "all" = "all";

  @state()
  accessor #name = "";

  @state()
  accessor #venue = "";

  @state()
  accessor #timeZone = "Europe/Oslo";

  @state()
  accessor #fromDate = "";

  @state()
  accessor #fromTime = "";

  @state()
  accessor #untilDate = "";

  @state()
  accessor #untilTime = "";

  @state()
  accessor #resolution = 10;

  @state()
  accessor #guessTags = true;

  @state()
  accessor #competition: CompetitionType = "standard";

  @state()
  accessor #startType: StartType = "individual";

  @state()
  accessor #runs: RunDraft[] = [];

  @state()
  accessor #minElapsedSeconds = "";

  @state()
  accessor #bucketResolutionMs = "";

  @state()
  accessor #stations: StationDraft[] = [];

  @state()
  accessor #nonEmitTimers: Timer[] = [];

  @state()
  accessor #courses: CourseDraft[] = [];

  @state()
  accessor #submitting = false;

  @state()
  accessor #error = "";

  @state()
  accessor #savingTask: SetupTask | null = null;

  @state()
  accessor #savedTask: SetupTask | null = null;

  @state()
  accessor #activeTask: SetupTask | null = null;

  @state()
  accessor #athleteMode: "add" | "import" | null = null;

  @state()
  accessor #editorLoaded = typeof customElements !== "undefined" &&
    Boolean(customElements.get("t0-startlist-editor"));

  @state()
  accessor #editingStationUid: string | null = null;

  @state()
  accessor #editingCourseUid: string | null = null;

  @state()
  accessor #editingSplitUid: string | null = null;

  @state()
  accessor #isPublic = true;

  @state()
  accessor #links: LinkDraft[] = [];

  @state()
  accessor #linksCustom = false;

  @state()
  accessor #editingLinkUid: string | null = null;

  @state()
  accessor #visError = "";

  @state()
  accessor #fetchingTiming = false;

  @state()
  accessor #autoFetch = false;

  @state()
  accessor #lastFetchAt = "";

  @state()
  accessor #lastFetchSummary: TimingFetchSummary | null = null;

  @state()
  accessor #fetchError = "";

  #seededRaceId: string | null = null;
  #uidSeq = 0;
  #editorImportStarted = false;
  #dirtyTasks = new Set<SetupTask>();
  #taskVersions = new Map<SetupTask, number>();
  #pendingSave: Promise<boolean> | null = null;
  #pendingVisibility: Promise<void> | null = null;
  #savedFlashTimer: ReturnType<typeof setTimeout> | null = null;
  #autoFetchTimer: ReturnType<typeof setInterval> | null = null;
  #fetchAbort: AbortController | null = null;

  #onVisibilityChange = () => {
    if (document.hidden) {
      this.#fetchAbort?.abort();
      this.#fetchAbort = null;
      return;
    }
    if (this.#autoFetch && !this.#fetchingTiming && this.isConnected) {
      void this.#fetchTimingOnce();
    }
  };

  protected override createRenderRoot() {
    return this;
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.#stopAutoFetch();
    if (this.#savedFlashTimer !== null) {
      clearTimeout(this.#savedFlashTimer);
      this.#savedFlashTimer = null;
    }
    if (this.#activeTask && this.#dirtyTasks.has(this.#activeTask)) {
      void this.#saveTask(this.#activeTask);
    }
  }

  #stopAutoFetch() {
    this.#autoFetch = false;
    this.#fetchAbort?.abort();
    this.#fetchAbort = null;
    if (typeof document !== "undefined") {
      document.removeEventListener(
        "visibilitychange",
        this.#onVisibilityChange,
      );
    }
    if (this.#autoFetchTimer !== null) {
      clearInterval(this.#autoFetchTimer);
      this.#autoFetchTimer = null;
    }
  }

  #markDirty(task: SetupTask) {
    this.#dirtyTasks.add(task);
    this.#taskVersions.set(task, (this.#taskVersions.get(task) ?? 0) + 1);
    if (this.#savedTask === task) this.#savedTask = null;
  }

  #flashSaved(task: SetupTask) {
    this.#savedTask = task;
    if (this.#savedFlashTimer !== null) {
      clearTimeout(this.#savedFlashTimer);
    }
    this.#savedFlashTimer = setTimeout(() => {
      if (this.#savedTask === task) this.#savedTask = null;
      this.#savedFlashTimer = null;
    }, 1800);
  }

  #nextUid(prefix: string): string {
    this.#uidSeq += 1;
    return `${prefix}_${this.#uidSeq}`;
  }

  protected override willUpdate(changed: PropertyValues<this>) {
    super.willUpdate(changed);
    const raceId = this.race?.id;
    if (raceId && raceId !== this.#seededRaceId) {
      this.#seedFromRace(this.race);
    }
    if (changed.has("section") && changed.get("section") !== undefined) {
      if (this.#activeTask && this.#dirtyTasks.has(this.#activeTask)) {
        void this.#saveTask(this.#activeTask);
      }
      if (this.section !== "timing") {
        this.#stopAutoFetch();
      }
      this.#activeTask = null;
      this.#athleteMode = null;
      this.#error = "";
    }
  }

  #seedFromRace(race: T0RaceContext | Race) {
    this.#stopAutoFetch();
    this.#lastFetchAt = "";
    this.#lastFetchSummary = null;
    this.#fetchError = "";
    this.#seededRaceId = race.id ?? null;
    const tz = race.active?.timeZone || "Europe/Oslo";
    const fromParts = parseActiveDateTime(race.active?.from, tz);
    const untilParts = parseActiveDateTime(race.active?.until, tz);

    this.#name = race.name ?? "";
    this.#venue = race.where?.venue?.name ?? "";
    this.#isPublic = race.public !== false;
    this.#linksCustom = Array.isArray(race.links);
    this.#links = Array.isArray(race.links)
      ? race.links.map((l) => ({
        uid: this.#nextUid("lnk"),
        label: l.label ?? "",
        href: l.href ?? "",
        title: l.title ?? "",
        hreflang: l.hreflang ?? "",
      }))
      : [];
    this.#editingLinkUid = null;
    this.#timeZone = tz;
    this.#fromDate = fromParts.date;
    this.#fromTime = fromParts.time;
    this.#untilDate = untilParts.date || fromParts.date;
    this.#untilTime = untilParts.time || "23:59:00";
    this.#resolution = raceResolution(race);
    this.#guessTags = race.timing?.guessTagsFromStartGate !== false;
    this.#competition = race.competition ?? "standard";
    this.#startType = race.startType === "mass" ? "mass" : "individual";
    this.#minElapsedSeconds = race.timing?.minElapsedSeconds !== undefined
      ? String(race.timing.minElapsedSeconds)
      : "";
    this.#bucketResolutionMs = race.timing?.bucketResolutionMs !== undefined
      ? String(race.timing.bucketResolutionMs)
      : "";
    this.#runs = (race.runs ?? []).map((r, idx) => ({
      uid: this.#nextUid("run"),
      run: r.run ?? idx + 1,
      label: r.label ?? "",
      start: r.start ?? "",
      end: r.end ?? "",
      durationMinutes: r.durationMinutes !== undefined
        ? String(r.durationMinutes)
        : "",
      minElapsedSeconds: r.minElapsedSeconds !== undefined
        ? String(r.minElapsedSeconds)
        : "",
    }));

    const rawTimers = race.timers ?? [];
    const rawEmit: Partial<EmitStation>[] = [];
    const otherTimers: Timer[] = [];
    const seedSerialCounts = new Map<string, number>();
    for (const tm of rawTimers) {
      if (tm.type === "emit" || "serial" in tm) {
        const es = tm as Partial<EmitStation>;
        rawEmit.push(es);
        if (es.serial !== undefined) {
          const serialStr = String(es.serial);
          seedSerialCounts.set(
            serialStr,
            (seedSerialCounts.get(serialStr) ?? 0) + 1,
          );
        }
      } else {
        otherTimers.push(tm);
      }
    }
    const emitStations: StationDraft[] = rawEmit.map((es) => {
      const serialStr = es.serial !== undefined ? String(es.serial) : "";
      const codeStr = es.code !== undefined ? String(es.code) : "";
      const uniqueSerial = Boolean(serialStr) &&
        (seedSerialCounts.get(serialStr) ?? 0) === 1;
      const aliases = [
        es.id && (es.id !== serialStr || uniqueSerial) ? es.id : "",
        uniqueSerial ? serialStr : "",
        serialStr && codeStr ? `${serialStr}:${codeStr}` : "",
      ].filter(Boolean);
      return {
        uid: this.#nextUid("st"),
        id: es.id ?? (uniqueSerial ? serialStr : `${serialStr}:${codeStr}`),
        name: es.name ?? "",
        serial: serialStr,
        code: codeStr,
        role: normalizeRole(es.role),
        via: es.via || EMIT_API_VIA,
        ...(es.required !== undefined ? { required: es.required } : {}),
        aliases,
      };
    });
    this.#stations = emitStations;
    this.#nonEmitTimers = otherTimers;

    this.#courses = (race.groups ?? []).map((g) => ({
      uid: this.#nextUid("grp"),
      name: g.name ?? "",
      rounds: g.rounds !== undefined ? String(g.rounds) : "",
      ...(g.track !== undefined ? { track: g.track } : {}),
      splits: (g.timers ?? []).map((gt) => ({
        uid: this.#nextUid("sp"),
        ...(gt.id !== undefined ? { id: gt.id } : {}),
        ...(gt.rule !== undefined ? { rule: gt.rule } : {}),
        name: gt.name ?? "",
        km: gt.km !== undefined ? String(gt.km) : "",
        role: normalizeRole(gt.role),
        ids: [...(gt.ids ?? [])].map(String),
      })),
    }));

    this.#error = "";
    this.#dirtyTasks.clear();
  }

  #seedDefaultRuns(minCount: number) {
    const baseStart = normalizeTimePart(this.#fromTime) ?? "18:15:00";
    const next = [...this.#runs];
    while (next.length < minCount) {
      const idx = next.length;
      const prevStart = idx > 0 ? next[idx - 1].start : "";
      const start = idx === 0
        ? baseStart
        : addMinutesToClock(prevStart || baseStart, 20);
      next.push({
        uid: this.#nextUid("run"),
        run: idx + 1,
        label: `Start ${idx + 1}`,
        start,
        end: "",
        durationMinutes: this.#competition === "ideal" ? "14" : "",
        minElapsedSeconds: "",
      });
    }
    this.#runs = next.map((r, idx) => ({ ...r, run: idx + 1 }));
  }

  #setCompetition(next: CompetitionType) {
    if (this.#competition === next) return;
    this.#competition = next;
    if (next === "sprint") {
      this.#runs = [];
      this.#startType = "individual";
    }
    if (next === "ideal") {
      this.#startType = "mass";
      this.#resolution = 1000;
      if (!this.#minElapsedSeconds.trim()) {
        this.#minElapsedSeconds = "2";
      }
      if (!this.#bucketResolutionMs.trim()) {
        this.#bucketResolutionMs = "1000";
      }
      if (this.#runs.length < 2) {
        this.#seedDefaultRuns(2);
      }
    }
    this.#markDirty("competition");
  }

  #setStartType(next: StartType) {
    if (this.#startType === next) return;
    this.#startType = next;
    this.#markDirty("competition");
  }

  #toggleMultiRun() {
    if (this.#competition === "ideal") return;
    if (this.#runs.length >= 2) {
      this.#runs = this.#runs.slice(0, 1).map((r, idx) => ({
        ...r,
        run: idx + 1,
      }));
    } else {
      this.#seedDefaultRuns(2);
    }
    this.#markDirty("competition");
  }

  #addRun = () => {
    this.#seedDefaultRuns(this.#runs.length + 1);
    this.#markDirty("competition");
  };

  #removeRun(uid: string) {
    if (this.#competition === "ideal" && this.#runs.length <= 2) return;
    this.#runs = this.#runs
      .filter((r) => r.uid !== uid)
      .map((r, idx) => ({ ...r, run: idx + 1 }));
    this.#markDirty("competition");
  }

  #updateRun(uid: string, patch: Partial<RunDraft>) {
    this.#runs = this.#runs.map((r) => r.uid === uid ? { ...r, ...patch } : r);
    this.#markDirty("competition");
  }

  #addStation = () => {
    const uid = this.#nextUid("st");
    this.#stations = [
      ...this.#stations,
      {
        uid,
        id: "",
        name: "",
        serial: "",
        code: "",
        role: "pass",
        via: EMIT_API_VIA,
        aliases: [],
      },
    ];
    this.#editingStationUid = uid;
    this.#markDirty("stations");
  };

  #migrateSplitIds(
    prevStations: StationDraft[],
    nextStations: StationDraft[],
  ) {
    const prevMeta = computeCanonicalStationIds(prevStations);
    const nextMeta = computeCanonicalStationIds(nextStations);

    const rewriteRules: Array<{ matchSet: Set<string>; nextId: string }> = [];
    for (const prevSt of prevStations) {
      const nextId = nextMeta.ids.get(prevSt.uid);
      if (!nextId) continue;
      const prevId = prevMeta.ids.get(prevSt.uid) ?? prevSt.id;
      const matchSet = this.#stationMatchSet(
        prevSt,
        prevId,
        prevMeta.serialCounts,
      );
      rewriteRules.push({ matchSet, nextId });
    }

    this.#courses = this.#courses.map((c) => ({
      ...c,
      splits: c.splits.map((sp) => {
        const mapped = sp.ids.map((id) => {
          for (const rule of rewriteRules) {
            if (rule.matchSet.has(id)) return rule.nextId;
          }
          return id;
        });
        return { ...sp, ids: Array.from(new Set(mapped.filter(Boolean))) };
      }),
    }));
  }

  #removeStation(uid: string) {
    const prevStations = this.#stations;
    const prevMeta = computeCanonicalStationIds(prevStations);
    const removed = prevStations.find((s) => s.uid === uid);
    const removedIds = removed
      ? this.#stationMatchSet(
        removed,
        prevMeta.ids.get(removed.uid) ?? removed.id,
        prevMeta.serialCounts,
      )
      : new Set<string>();
    const nextStations = prevStations.filter((s) => s.uid !== uid);
    if (removedIds.size > 0) {
      this.#courses = this.#courses.map((c) => ({
        ...c,
        splits: c.splits.map((sp) => ({
          ...sp,
          ids: sp.ids.filter((id) => !removedIds.has(id)),
        })),
      }));
    }
    const nextMeta = computeCanonicalStationIds(nextStations);
    this.#stations = nextStations.map((s) => ({
      ...s,
      id: nextMeta.ids.get(s.uid) ?? s.id,
    }));
    if (this.#editingStationUid === uid) {
      this.#editingStationUid = null;
    }
    this.#migrateSplitIds(prevStations, this.#stations);
    if (this.#stations.length === 0) {
      this.#stopAutoFetch();
    }
    this.#markDirty("stations");
    void this.#saveTask("stations");
  }

  #updateStation(uid: string, patch: Partial<StationDraft>) {
    const prevStations = this.#stations;
    const editingSerialOrCode = patch.serial !== undefined ||
      patch.code !== undefined;
    const nextStations = prevStations.map((s) => {
      if (s.uid !== uid) return s;
      return {
        ...s,
        ...patch,
        ...(editingSerialOrCode ? { id: "", aliases: [] } : {}),
      };
    });
    if (editingSerialOrCode) {
      const nextMeta = computeCanonicalStationIds(nextStations);
      this.#stations = nextStations.map((s) => ({
        ...s,
        id: nextMeta.ids.get(s.uid) ?? s.id,
      }));
      this.#migrateSplitIds(prevStations, this.#stations);
    } else {
      this.#stations = nextStations;
    }
    this.#markDirty("stations");
  }

  #addCourse = () => {
    const uid = this.#nextUid("grp");
    this.#courses = [
      ...this.#courses,
      {
        uid,
        name: "",
        rounds: "",
        splits: [],
      },
    ];
    this.#editingCourseUid = uid;
    this.#editingSplitUid = null;
    this.#markDirty("courses");
  };

  #removeCourse(uid: string) {
    this.#courses = this.#courses.filter((c) => c.uid !== uid);
    if (this.#editingCourseUid === uid) {
      this.#editingCourseUid = null;
      this.#editingSplitUid = null;
    }
    this.#markDirty("courses");
    void this.#saveTask("courses");
  }

  #updateCourse(uid: string, patch: Partial<CourseDraft>) {
    this.#courses = this.#courses.map((c) =>
      c.uid === uid ? { ...c, ...patch } : c
    );
    this.#markDirty("courses");
  }

  #addSplit(courseUid: string) {
    const splitUid = this.#nextUid("sp");
    this.#courses = this.#courses.map((c) =>
      c.uid === courseUid
        ? {
          ...c,
          splits: [
            ...c.splits,
            {
              uid: splitUid,
              name: "",
              km: "",
              role: "pass",
              ids: [],
            },
          ],
        }
        : c
    );
    this.#editingSplitUid = splitUid;
    this.#markDirty("courses");
  }

  #removeSplit(courseUid: string, splitUid: string) {
    this.#courses = this.#courses.map((c) =>
      c.uid === courseUid
        ? { ...c, splits: c.splits.filter((sp) => sp.uid !== splitUid) }
        : c
    );
    if (this.#editingSplitUid === splitUid) {
      this.#editingSplitUid = null;
    }
    this.#markDirty("courses");
    void this.#saveTask("courses");
  }

  #updateSplit(
    courseUid: string,
    splitUid: string,
    patch: Partial<SplitDraft>,
  ) {
    this.#courses = this.#courses.map((c) =>
      c.uid === courseUid
        ? {
          ...c,
          splits: c.splits.map((sp) =>
            sp.uid === splitUid ? { ...sp, ...patch } : sp
          ),
        }
        : c
    );
    this.#markDirty("courses");
  }

  #stationMatchSet(
    station: StationDraft,
    canonicalId: string,
    serialCounts: Map<string, number>,
  ): Set<string> {
    const out = new Set<string>();
    const serial = station.serial.trim();
    const code = station.code.trim();
    const isUniqueSerial = Boolean(serial) &&
      (serialCounts.get(serial) ?? 0) === 1;
    const bareAllowed = isUniqueSerial ||
      (Boolean(serial) && canonicalId === serial);

    for (const alias of station.aliases) {
      if (!alias) continue;
      if (alias === serial && !bareAllowed) continue;
      out.add(alias);
    }
    if (station.id && (station.id !== serial || bareAllowed)) {
      out.add(station.id);
    }
    if (canonicalId) {
      out.add(canonicalId);
    }
    if (serial) {
      if (bareAllowed) {
        out.add(serial);
      }
      if (code) {
        out.add(`${serial}:${code}`);
      }
    }
    return out;
  }

  #isStationChecked(
    split: SplitDraft,
    station: StationDraft,
    canonicalId: string,
    serialCounts: Map<string, number>,
  ): boolean {
    const matchSet = this.#stationMatchSet(station, canonicalId, serialCounts);
    return split.ids.some((id) => matchSet.has(id));
  }

  #toggleSplitStation(
    courseUid: string,
    split: SplitDraft,
    station: StationDraft,
    canonicalId: string,
    serialCounts: Map<string, number>,
    checked: boolean,
  ) {
    const matchSet = this.#stationMatchSet(station, canonicalId, serialCounts);
    const cleaned = split.ids.filter((id) => !matchSet.has(id));
    const nextIds = checked ? [...cleaned, canonicalId] : cleaned;
    this.#updateSplit(courseUid, split.uid, { ids: nextIds });
  }

  async #patchRaceSlice(
    task: SetupTask,
    payload: Record<string, unknown>,
    errFallback: string,
  ): Promise<Race | null> {
    if (!this.race?.id) return null;
    this.#submitting = true;
    this.#savingTask = task;
    const version = this.#taskVersions.get(task);
    try {
      const res = await fetch(`/api/race/${encodeURIComponent(this.race.id)}`, {
        method: "PATCH",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        message?: string;
        race?: Race;
      };
      if (!res.ok || !data.race) {
        this.#error = data.error || data.message || errFallback;
        return null;
      }
      // A response only acknowledges the draft that was sent, not later typing.
      if (this.#taskVersions.get(task) === version) {
        this.#dirtyTasks.delete(task);
        this.#flashSaved(task);
      }
      this.#error = "";
      this.dispatchEvent(
        new CustomEvent("t0-race-updated", {
          bubbles: true,
          composed: true,
          detail: { race: data.race },
        }),
      );
      return data.race;
    } catch {
      this.#error = errFallback;
      return null;
    } finally {
      this.#submitting = false;
      if (this.#savingTask === task) this.#savingTask = null;
    }
  }

  #buildEmitStations(
    msg: ReturnType<typeof copy>,
  ):
    | {
      ok: true;
      emitTimers: EmitStation[];
      normalizers: Array<{ matchSet: Set<string>; canonicalId: string }>;
    }
    | { ok: false; error: string; badUid?: string } {
    const pruned = this.#stations.filter(
      (st) =>
        st.name.trim() !== "" || st.serial.trim() !== "" ||
        st.code.trim() !== "",
    );
    if (pruned.length !== this.#stations.length) {
      this.#stations = pruned;
      if (
        this.#editingStationUid &&
        !pruned.some((st) => st.uid === this.#editingStationUid)
      ) {
        this.#editingStationUid = null;
      }
    }
    const stationMeta = computeCanonicalStationIds(pruned);
    const canonicalIds = stationMeta.ids;
    const seenStationPairs = new Set<string>();
    const emitTimers: EmitStation[] = [];
    const normalizers: Array<{ matchSet: Set<string>; canonicalId: string }> =
      [];

    for (const st of pruned) {
      const serial = Number(st.serial.trim());
      if (!Number.isSafeInteger(serial) || serial <= 0) {
        return { ok: false, error: msg.errStationSerial, badUid: st.uid };
      }
      const code = Number(st.code.trim());
      if (!Number.isInteger(code) || code < 0 || code > 65535) {
        return { ok: false, error: msg.errStationCode, badUid: st.uid };
      }
      const pairKey = `${serial}:${code}`;
      if (seenStationPairs.has(pairKey)) {
        return { ok: false, error: msg.errStationDup, badUid: st.uid };
      }
      seenStationPairs.add(pairKey);

      const id = canonicalIds.get(st.uid) ?? String(serial);
      normalizers.push({
        matchSet: this.#stationMatchSet(st, id, stationMeta.serialCounts),
        canonicalId: id,
      });
      const stationName = st.name.trim();
      emitTimers.push({
        id,
        type: "emit",
        serial,
        code,
        role: st.role,
        via: st.via || EMIT_API_VIA,
        ...(stationName ? { name: stationName } : {}),
        ...(st.required !== undefined ? { required: st.required } : {}),
      });
    }
    return { ok: true, emitTimers, normalizers };
  }

  #buildCourses(
    msg: ReturnType<typeof copy>,
    normalizers: Array<{ matchSet: Set<string>; canonicalId: string }>,
  ): { ok: true; groups: Group[] } | { ok: false; error: string } {
    const prunedCourses = this.#courses
      .map((c) => ({
        ...c,
        splits: c.splits.filter(
          (sp) =>
            sp.name.trim() !== "" || sp.km.trim() !== "" || sp.ids.length > 0,
        ),
      }))
      .filter(
        (c) =>
          c.name.trim() !== "" || c.rounds.trim() !== "" || c.splits.length > 0,
      );
    if (prunedCourses.length !== this.#courses.length) {
      this.#courses = prunedCourses;
      if (
        this.#editingCourseUid &&
        !prunedCourses.some((c) => c.uid === this.#editingCourseUid)
      ) {
        this.#editingCourseUid = null;
        this.#editingSplitUid = null;
      }
    }

    const validNonEmitIds = new Set(
      this.#nonEmitTimers.map((tm) => tm.id).filter(Boolean),
    );
    const groups: Group[] = [];
    for (const c of prunedCourses) {
      const courseName = c.name.trim();
      if (!courseName) {
        this.#editingCourseUid = c.uid;
        return { ok: false, error: msg.errCourseName };
      }
      let rounds: number | undefined;
      if (c.rounds.trim() !== "") {
        const parsedRounds = Number(c.rounds.trim());
        if (!Number.isInteger(parsedRounds) || parsedRounds < 1) {
          this.#editingCourseUid = c.uid;
          return { ok: false, error: msg.errRounds };
        }
        rounds = parsedRounds;
      }

      const groupTimers: GroupTimerSpec[] = [];
      for (const sp of c.splits) {
        const spName = sp.name.trim();
        if (!spName) {
          this.#editingCourseUid = c.uid;
          this.#editingSplitUid = sp.uid;
          return { ok: false, error: msg.errSplitName };
        }
        let km: number | undefined;
        if (sp.km.trim() !== "") {
          const parsedKm = Number(sp.km.trim().replace(",", "."));
          if (!Number.isFinite(parsedKm) || parsedKm < 0) {
            this.#editingCourseUid = c.uid;
            this.#editingSplitUid = sp.uid;
            return { ok: false, error: msg.errSplitKm };
          }
          km = parsedKm;
        }
        const normalizedIds: string[] = [];
        for (const rawId of sp.ids) {
          if (!rawId) continue;
          let matchedId: string | null = null;
          for (const norm of normalizers) {
            if (norm.matchSet.has(rawId)) {
              matchedId = norm.canonicalId;
              break;
            }
          }
          if (matchedId) {
            normalizedIds.push(matchedId);
          } else if (validNonEmitIds.has(rawId)) {
            normalizedIds.push(rawId);
          }
        }
        const dedupIds = Array.from(new Set(normalizedIds));
        groupTimers.push({
          ...(sp.id !== undefined ? { id: sp.id } : {}),
          name: spName,
          role: sp.role,
          ids: dedupIds,
          ...(sp.rule !== undefined ? { rule: sp.rule } : {}),
          ...(km !== undefined ? { km } : {}),
        });
      }

      groups.push({
        name: courseName,
        ...(c.track !== undefined ? { track: c.track } : {}),
        ...(rounds !== undefined ? { rounds } : {}),
        timers: groupTimers,
      });
    }
    return { ok: true, groups };
  }

  /** Finish saves before the sheet changes tabs or closes. Failed drafts stay mounted. */
  async flushPendingChanges(): Promise<boolean> {
    if (this.#pendingVisibility) {
      await this.#pendingVisibility;
      if (this.#visError) return false;
    }
    if (this.#pendingSave && !await this.#pendingSave) return false;
    for (const task of this.#dirtyTasks) {
      if (!await this.#saveTask(task)) {
        this.#activeTask = task;
        return false;
      }
    }
    const schedule = this.querySelector<T0SprintEditor>("t0-sprint-editor");
    return schedule ? schedule.flushPendingChanges() : true;
  }

  #saveFieldOnBlur = (event: FocusEvent) => {
    const field = event.target;
    if (
      !(field instanceof Element) ||
      !field.matches("input, select, textarea") ||
      field.closest("t0-startlist-editor, t0-sprint-editor")
    ) return;
    const card = field.closest<HTMLElement>("[data-setup-task]");
    const nextTarget = event.relatedTarget;
    if (card && nextTarget instanceof Node && card.contains(nextTarget)) return;
    const task = card?.dataset.setupTask as SetupTask | undefined;
    if (task) void this.#saveTask(task);
  };

  async #saveTask(task: SetupTask): Promise<boolean> {
    // Serialize patches so an earlier response cannot overwrite a newer save.
    if (this.#pendingVisibility) await this.#pendingVisibility;
    while (this.#pendingSave) if (!await this.#pendingSave) return false;
    if (!this.#dirtyTasks.has(task)) return true;
    const pending = this.#saveTaskOnce(task);
    this.#pendingSave = pending;
    let saved: boolean;
    try {
      saved = await pending;
    } finally {
      if (this.#pendingSave === pending) this.#pendingSave = null;
    }
    if (!saved) return false;
    return this.#dirtyTasks.has(task) ? this.#saveTask(task) : true;
  }

  async #saveTaskOnce(task: SetupTask): Promise<boolean> {
    if (!this.race?.id || task === "athletes" || task === "fetch") return true;
    if (!this.#dirtyTasks.has(task)) return true;
    if (this.#submitting) return false;

    const lang = this.context?.lang ?? "nb";
    const msg = copy(lang);
    this.#error = "";

    switch (task) {
      case "name": {
        const name = this.#name.trim();
        if (!name || name.length > 160) {
          this.#error = msg.errNameRequired;
          return false;
        }
        const saved = await this.#patchRaceSlice(
          "name",
          { name },
          msg.errSaveFailed,
        );
        return saved !== null;
      }

      case "where": {
        const existingVenueId = this.race.where?.venue?.id;
        const saved = await this.#patchRaceSlice(
          "where",
          {
            where: {
              venue: {
                ...(existingVenueId ? { id: existingVenueId } : {}),
                name: this.#venue.trim(),
              },
            },
          },
          msg.errSaveFailed,
        );
        return saved !== null;
      }

      case "when": {
        const tz = this.#timeZone.trim();
        if (!isValidTimeZone(tz)) {
          this.#error = msg.errTimeZone;
          return false;
        }
        const fromZdtStr = toZonedIsoString(this.#fromDate, this.#fromTime, tz);
        const untilZdtStr = toZonedIsoString(
          this.#untilDate,
          this.#untilTime,
          tz,
        );
        if (!fromZdtStr || !untilZdtStr) {
          this.#error = msg.errWindow;
          return false;
        }
        if (
          Temporal.Instant.compare(
            Temporal.ZonedDateTime.from(fromZdtStr).toInstant(),
            Temporal.ZonedDateTime.from(untilZdtStr).toInstant(),
          ) > 0
        ) {
          this.#error = msg.errWindowOrder;
          return false;
        }
        const saved = await this.#patchRaceSlice(
          "when",
          {
            active: {
              from: fromZdtStr,
              until: untilZdtStr,
              timeZone: tz,
            },
          },
          msg.errSaveFailed,
        );
        return saved !== null;
      }

      case "links": {
        const pruned = this.#links.filter(
          (d) =>
            d.href.trim() !== "" ||
            d.label.trim() !== "" ||
            d.title.trim() !== "" ||
            d.hreflang.trim() !== "",
        );
        if (pruned.length !== this.#links.length) {
          this.#links = pruned;
          if (
            this.#editingLinkUid &&
            !pruned.some((d) => d.uid === this.#editingLinkUid)
          ) {
            this.#editingLinkUid = null;
          }
        }
        const links: RaceLink[] = [];
        for (const d of pruned) {
          const safe = safeExternalHref(d.href);
          if (!safe) {
            this.#error = msg.errLinkHref;
            this.#editingLinkUid = d.uid;
            return false;
          }
          const label = d.label.trim();
          const title = d.title.trim();
          const hreflang = d.hreflang.trim();
          links.push({
            href: safe,
            ...(label ? { label } : {}),
            ...(title ? { title } : {}),
            ...(hreflang ? { hreflang } : {}),
          });
        }
        const saved = await this.#patchRaceSlice(
          "links",
          { links },
          msg.errSaveFailed,
        );
        if (!saved) return false;
        this.#linksCustom = true;
        return true;
      }

      case "stations": {
        const built = this.#buildEmitStations(msg);
        if ("error" in built) {
          this.#error = built.error;
          if (built.badUid) this.#editingStationUid = built.badUid;
          return false;
        }
        const payload: Record<string, unknown> = {
          timers: [...built.emitTimers, ...this.#nonEmitTimers],
        };
        if (this.#courses.length > 0) {
          const builtCourses = this.#buildCourses(msg, built.normalizers);
          if ("groups" in builtCourses) {
            payload.groups = builtCourses.groups;
          }
        }
        const saved = await this.#patchRaceSlice(
          "stations",
          payload,
          msg.errSaveFailed,
        );
        return saved !== null;
      }

      case "courses": {
        const stationMeta = computeCanonicalStationIds(this.#stations);
        const normalizers = this.#stations.map((st) => {
          const id = stationMeta.ids.get(st.uid) ?? st.id;
          return {
            matchSet: this.#stationMatchSet(st, id, stationMeta.serialCounts),
            canonicalId: id,
          };
        });
        const builtCourses = this.#buildCourses(msg, normalizers);
        if ("error" in builtCourses) {
          this.#error = builtCourses.error;
          return false;
        }
        const saved = await this.#patchRaceSlice(
          "courses",
          { groups: builtCourses.groups },
          msg.errSaveFailed,
        );
        return saved !== null;
      }

      case "competition": {
        let minElapsedVal: number | undefined;
        if (this.#minElapsedSeconds.trim() !== "") {
          const parsed = Number(
            this.#minElapsedSeconds.trim().replace(",", "."),
          );
          if (!Number.isFinite(parsed) || parsed < 0) {
            this.#error = msg.errMinElapsed;
            return false;
          }
          minElapsedVal = parsed;
        }

        let bucketResVal: number | undefined;
        if (this.#bucketResolutionMs.trim() !== "") {
          const parsed = Number(this.#bucketResolutionMs.trim());
          if (!Number.isSafeInteger(parsed) || parsed < 1) {
            this.#error = msg.errBucketRes;
            return false;
          }
          bucketResVal = parsed;
        }

        if (this.#competition === "ideal" && this.#runs.length < 2) {
          this.#error = msg.errIdealMinRuns;
          return false;
        }

        const runsOut: RaceRunConfig[] = [];
        for (let i = 0; i < this.#runs.length; i++) {
          const r = this.#runs[i];
          const start = r.start.trim();
          if (!isValidRunTimeInput(start)) {
            this.#error = msg.errRunStart;
            return false;
          }
          const runCfg: RaceRunConfig = {
            run: i + 1,
            start,
          };
          const label = r.label.trim();
          if (label) runCfg.label = label;

          const end = r.end.trim();
          if (end) {
            if (!isValidRunTimeInput(end)) {
              this.#error = msg.errRunEnd;
              return false;
            }
            runCfg.end = end;
          }

          if (r.durationMinutes.trim() !== "") {
            const dur = Number(r.durationMinutes.trim().replace(",", "."));
            if (!Number.isFinite(dur) || dur <= 0) {
              this.#error = msg.errRunDuration;
              return false;
            }
            runCfg.durationMinutes = dur;
          }

          if (r.minElapsedSeconds.trim() !== "") {
            const me = Number(r.minElapsedSeconds.trim().replace(",", "."));
            if (!Number.isFinite(me) || me < 0) {
              this.#error = msg.errMinElapsed;
              return false;
            }
            runCfg.minElapsedSeconds = me;
          }

          runsOut.push(runCfg);
        }

        const timingPayload: Record<string, unknown> = {
          resolution: this.#resolution,
          guessTagsFromStartGate: this.#guessTags,
          minElapsedSeconds: minElapsedVal !== undefined ? minElapsedVal : null,
          bucketResolutionMs: bucketResVal !== undefined ? bucketResVal : null,
        };

        const isClearingSprint = this.race.competition === "sprint" &&
          this.#competition !== "sprint" &&
          Boolean(this.race.sprint);
        if (
          isClearingSprint &&
          typeof globalThis.confirm === "function" &&
          !globalThis.confirm(msg.confirmClearSprint)
        ) {
          this.#competition = "sprint";
          this.#dirtyTasks.delete("competition");
          return false;
        }

        const saved = await this.#patchRaceSlice(
          "competition",
          {
            competition: this.#competition,
            ...(isClearingSprint ? { sprint: null } : {}),
            startType: this.#startType,
            runs: runsOut.length > 0 ? runsOut : null,
            timing: timingPayload,
          },
          msg.errSaveFailed,
        );
        return saved !== null;
      }

      case "resolution": {
        const timingPayload: Record<string, unknown> = {
          ...(this.race.timing?.minElapsedSeconds !== undefined
            ? { minElapsedSeconds: this.race.timing.minElapsedSeconds }
            : {}),
          ...(this.race.timing?.bucketResolutionMs !== undefined
            ? { bucketResolutionMs: this.race.timing.bucketResolutionMs }
            : {}),
          resolution: this.#resolution,
          guessTagsFromStartGate: this.#guessTags,
        };
        const saved = await this.#patchRaceSlice(
          "resolution",
          { timing: timingPayload },
          msg.errSaveFailed,
        );
        return saved !== null;
      }

      default:
        return true;
    }
  }

  #fetchTimingOnce = async () => {
    if (!this.race?.id || this.#fetchingTiming) return;
    if (this.#dirtyTasks.has("stations")) {
      const ok = await this.#saveTask("stations");
      if (!ok) return;
      clearBrowserEmitFetchCache(this.race.id);
    }
    if (this.#dirtyTasks.has("when")) {
      const ok = await this.#saveTask("when");
      if (!ok) return;
      clearBrowserEmitFetchCache(this.race.id);
    }
    if (this.#stations.length === 0) return;

    const lang = this.context?.lang ?? "nb";
    const msg = copy(lang);
    const raceId = this.race.id;
    const ac = new AbortController();
    this.#fetchAbort?.abort();
    this.#fetchAbort = ac;
    this.#fetchingTiming = true;
    this.#fetchError = "";

    const MAX_ROUNDS = 5;
    try {
      let rounds = 0;
      do {
        rounds += 1;
        const knownEventIds = this.race.machine
          ? new Set(this.race.machine.signalLog.map((ev) => ev.id))
          : undefined;
        const summary = await fetchRaceTimingInBrowser({
          raceId,
          signal: ac.signal,
          maxPagesPerStation: 2,
          forceRefreshPlan: rounds === 1 && !this.#autoFetch,
          knownEventIds,
        });

        if (ac.signal.aborted || !this.isConnected || this.race.id !== raceId) {
          return;
        }

        const tz = this.#timeZone || this.race.active?.timeZone ||
          "Europe/Oslo";
        let clock = "";
        if (summary.polledAt) {
          try {
            clock = Temporal.Instant.from(summary.polledAt)
              .toZonedDateTimeISO(tz)
              .toPlainTime()
              .toString({ smallestUnit: "second" });
          } catch {
            clock = "";
          }
        }
        this.#lastFetchAt = clock || new Date().toTimeString().slice(0, 8);
        this.#lastFetchSummary = summary;
        this.#fetchError = summary.errors.join(" · ");

        if (
          (summary.inserted > 0 || summary.signalsInserted > 0) &&
          this.race.machine
        ) {
          await this.race.machine.refreshFromServer();
        }
      } while (
        rounds < MAX_ROUNDS &&
        !ac.signal.aborted &&
        this.isConnected &&
        this.race.id === raceId &&
        this.#lastFetchSummary?.complete === false &&
        !this.#fetchError &&
        this.#lastFetchSummary.pages > 0
      );
    } catch (err) {
      if (ac.signal.aborted) return;
      this.#fetchError = err instanceof Error && err.message
        ? err.message
        : msg.fetchFailed;
    } finally {
      if (this.#fetchAbort === ac) this.#fetchAbort = null;
      this.#fetchingTiming = false;
    }
  };

  #toggleAutoFetch = () => {
    if (this.#autoFetch) {
      this.#stopAutoFetch();
      return;
    }
    if (this.#stations.length === 0) return;
    this.#autoFetch = true;
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", this.#onVisibilityChange);
    }
    void this.#fetchTimingOnce();
    this.#autoFetchTimer = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      if (!this.#fetchingTiming) {
        void this.#fetchTimingOnce();
      }
    }, 10_000);
  };

  #onFormSubmit(task: SetupTask) {
    return async (e: SubmitEvent) => {
      e.preventDefault();
      const ok = await this.#saveTask(task);
      if (ok && this.#activeTask === task) {
        this.#activeTask = null;
      }
    };
  }

  #addLink = () => {
    const uid = this.#nextUid("lnk");
    this.#linksCustom = true;
    this.#links = [
      ...this.#links,
      { uid, label: "", href: "", title: "", hreflang: "" },
    ];
    this.#editingLinkUid = uid;
    this.#markDirty("links");
  };

  #prefillDefaultLinks = (lang: string) => {
    if (!this.race) return;
    this.#linksCustom = true;
    this.#links = defaultRaceLinks(this.race, lang).map((l) => ({
      uid: this.#nextUid("lnk"),
      label: l.label ?? "",
      href: l.href ?? "",
      title: l.title ?? "",
      hreflang: l.hreflang ?? "",
    }));
    this.#editingLinkUid = null;
    this.#markDirty("links");
    void this.#saveTask("links");
  };

  #updateLink(uid: string, patch: Partial<LinkDraft>) {
    this.#links = this.#links.map((l) =>
      l.uid === uid ? { ...l, ...patch } : l
    );
    this.#markDirty("links");
  }

  #removeLink(uid: string) {
    this.#linksCustom = true;
    this.#links = this.#links.filter((l) => l.uid !== uid);
    if (this.#editingLinkUid === uid) {
      this.#editingLinkUid = null;
    }
    this.#markDirty("links");
    void this.#saveTask("links");
  }

  #saveVisibility = async (nextPublic: boolean) => {
    if (this.#pendingVisibility) return this.#pendingVisibility;
    const pending = this.#saveVisibilityNow(nextPublic);
    this.#pendingVisibility = pending;
    try {
      await pending;
    } finally {
      if (this.#pendingVisibility === pending) this.#pendingVisibility = null;
    }
  };

  #saveVisibilityNow = async (nextPublic: boolean) => {
    if (this.#submitting || !this.race?.id) return;
    const lang = this.context?.lang ?? "nb";
    const msg = copy(lang);
    this.#visError = "";

    if (nextPublic && (!this.#name.trim() || !this.#fromDate.trim())) {
      this.#visError = msg.visNeedNameDate;
      return;
    }

    this.#submitting = true;
    try {
      const res = await fetch(`/api/race/${encodeURIComponent(this.race.id)}`, {
        method: "PATCH",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ public: nextPublic }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        message?: string;
        race?: Race;
      };
      if (!res.ok || !data.race) {
        this.#visError = data.error || data.message || msg.errSaveFailed;
        return;
      }
      this.#isPublic = data.race.public !== false;
      this.dispatchEvent(
        new CustomEvent("t0-race-updated", {
          bubbles: true,
          composed: true,
          detail: { race: data.race },
        }),
      );
    } catch {
      this.#visError = msg.errSaveFailed;
    } finally {
      this.#submitting = false;
    }
  };

  async #toggleTask(task: SetupTask) {
    const prev = this.#activeTask;
    if (prev && this.#dirtyTasks.has(prev)) {
      const ok = await this.#saveTask(prev);
      if (!ok) return;
    }
    this.#error = "";
    if (prev === task) {
      this.#activeTask = null;
      return;
    }
    this.#activeTask = task;
    if (task !== "athletes") {
      this.#athleteMode = null;
    }
  }

  #openAthleteMode(mode: "add" | "import") {
    this.#athleteMode = this.#athleteMode === mode ? null : mode;
    if (
      this.#athleteMode && !this.#editorLoaded && !this.#editorImportStarted
    ) {
      this.#editorImportStarted = true;
      void import("./t0-startlist-editor.ts")
        .then(() => {
          this.#editorLoaded = true;
        })
        .catch(() => {
          this.#editorImportStarted = false;
        });
    }
  }

  #roleLabel(role: StationRole, msg: ReturnType<typeof copy>): string {
    switch (role) {
      case "start":
        return msg.roleStart;
      case "finish":
        return msg.roleFinish;
      default:
        return msg.rolePass;
    }
  }

  #competitionLabel(
    comp: CompetitionType,
    msg: ReturnType<typeof copy>,
  ): string {
    switch (comp) {
      case "sprint":
        return "Sprint";
      case "ideal":
        return msg.compIdeal;
      case "standard":
      default:
        return msg.compStandard;
    }
  }

  #startTypeLabel(
    st: StartType,
    msg: ReturnType<typeof copy>,
  ): string {
    switch (st) {
      case "mass":
        return msg.startMass;
      case "individual":
      default:
        return msg.startIndividual;
    }
  }

  #renderTaskError() {
    return this.#error
      ? html`<p class="t0-form-error" role="alert">${this.#error}</p>`
      : null;
  }

  #renderTaskCard(opts: {
    task: SetupTask;
    icon: string;
    title: string;
    summary?: string;
    summaryMono?: boolean;
    hint?: string;
    body: () => unknown;
  }) {
    const isOpen = this.#activeTask === opts.task;
    const lang = this.context?.lang ?? "nb";
    const msg = copy(lang);
    const isSaving = this.#savingTask === opts.task;
    const isSaved = this.#savedTask === opts.task;
    return html`
      <section class="t0-task-card${isOpen
        ? " t0-task-card-open"
        : ""}" data-setup-task=${opts.task}>
        <button
          type="button"
          class="t0-task-trigger"
          aria-expanded="${isOpen}"
          @click="${() => void this.#toggleTask(opts.task)}"
        >
          <span class="t0-task-icon">${t0Icon(opts.icon)}</span>
          <span class="t0-task-meta">
            <span class="t0-task-title-row">
              <span class="t0-task-title">${opts.title}</span>
              ${opts.hint
                ? html`
                  <span class="t0-task-hint" title="${opts
                    .hint}" aria-label="${opts.hint}">
                    ${t0Icon("info-circle")}
                  </span>
                `
                : null}
              ${isSaving
                ? html`<span class="t0-task-status">${msg.saving}</span>`
                : isSaved
                ? html`<span class="t0-task-status t0-task-status-ok">✓ ${msg.saved}</span>`
                : null}
            </span>
            ${opts.summary
              ? html`
                <span
                  class="t0-task-summary${opts.summaryMono ? " mono" : ""}"
                  title="${opts.summary}"
                >
                  ${opts.summary}
                </span>
              `
              : null}
          </span>
          <span class="t0-task-chevron" aria-hidden="true">
            ${t0Icon("chevron-down")}
          </span>
        </button>
        ${isOpen ? html`<div class="t0-task-body">${opts.body()}</div>` : null}
      </section>
    `;
  }

  override render() {
    const canGuessTags = supportsStartGateTagGuessing({
      startType: this.#startType,
      competition: this.#competition,
      runs: this.#runs.map((r) => ({ run: r.run, start: r.start })),
    });
    if (!this.race?.id) return null;
    const lang = this.context?.lang ?? "nb";
    const msg = copy(lang);
    const stationMeta = computeCanonicalStationIds(this.#stations);
    const canonicalIds = stationMeta.ids;
    const serialCounts = stationMeta.serialCounts;

    const resolutionChoices: number[] = [...BASE_RESOLUTIONS];
    if (
      VALID_RESOLUTIONS.includes(
        this.#resolution as (typeof VALID_RESOLUTIONS)[number],
      ) &&
      !resolutionChoices.includes(this.#resolution)
    ) {
      resolutionChoices.push(this.#resolution);
      resolutionChoices.sort((a, b) => a - b);
    }

    const athletes = this.race.athletes ?? [];
    const athleteCount = athletes.length;
    const classCount = new Set(athletes.map((a) => a.cat).filter(Boolean)).size;
    const chipCount = athletes.filter(
      (a) => (a.tags?.length ?? 0) > 0 || Boolean(a.tag1),
    ).length;
    const athletesSummary = athleteCount > 0
      ? [
        `${athleteCount} ${t(athleteCount === 1 ? "info.starterSingular" : "info.starterPlural", lang)}`,
        classCount > 0
          ? `${classCount} ${t(classCount === 1 ? "info.classSingular" : "info.classPlural", lang)}`
          : "",
        chipCount > 0 ? `${chipCount} emiTag` : "",
      ]
        .filter(Boolean)
        .join(" · ")
      : "";

    const nameSummary = this.#name.trim();
    const whereSummary = this.#venue.trim();

    const fromClock = this.#fromTime ? this.#fromTime.slice(0, 5) : "";
    const untilClock = this.#untilTime ? this.#untilTime.slice(0, 5) : "";
    const dateRange =
      this.#fromDate && this.#untilDate && this.#untilDate !== this.#fromDate
        ? `${this.#fromDate} ${fromClock} – ${this.#untilDate} ${untilClock}`
          .trim()
        : [
          this.#fromDate,
          fromClock && untilClock ? `${fromClock}–${untilClock}` : fromClock,
        ]
          .filter(Boolean)
          .join(" ");
    const whenSummary = [dateRange, this.#timeZone].filter(Boolean).join(" · ");

    const effectiveLinks = this.#linksCustom
      ? this.#links
      : defaultRaceLinks(this.race, lang).map((l) => ({
        label: l.label ?? "",
        title: l.title ?? "",
        href: l.href ?? "",
      }));
    const linkLabels = effectiveLinks
      .map((l) => {
        const text = l.label.trim() || l.title.trim();
        if (text) return text;
        try {
          return new URL(l.href).host;
        } catch {
          return l.href.trim();
        }
      })
      .filter(Boolean);
    const linksSummary = linkLabels.length > 0
      ? linkLabels.length <= 4
        ? linkLabels.join(" · ")
        : `${linkLabels.slice(0, 4).join(" · ")} · +${linkLabels.length - 4}`
      : "";

    const stationCodes = this.#stations
      .map((st) => {
        const serial = st.serial.trim();
        const code = st.code.trim();
        if (serial && code !== "") return `${serial}:${code}`;
        if (serial) return serial;
        return st.name.trim() || this.#roleLabel(st.role, msg);
      })
      .filter(Boolean);
    const stationsSummary = stationCodes.length > 0
      ? stationCodes.length <= 4
        ? stationCodes.join(" · ")
        : `${stationCodes.slice(0, 4).join(" · ")} · +${
          stationCodes.length - 4
        }`
      : "";

    const signalCount = this.race.machine?.signalLog.length ?? 0;
    let fetchSummary = "";
    if (this.#autoFetch) {
      fetchSummary = [
        "Auto",
        this.#lastFetchAt,
        this.#lastFetchSummary
          ? this.#lastFetchSummary.inserted > 0
            ? `+${this.#lastFetchSummary.inserted}`
            : `${this.#lastFetchSummary.fetched}`
          : "",
      ]
        .filter(Boolean)
        .join(" · ");
    } else if (this.#lastFetchSummary) {
      fetchSummary = [
        this.#lastFetchAt,
        `${this.#lastFetchSummary.fetched} ${msg.fetchFetched}`,
        this.#lastFetchSummary.inserted > 0
          ? `+${this.#lastFetchSummary.inserted} ${msg.fetchNew}`
          : "",
      ]
        .filter(Boolean)
        .join(" · ");
    } else if (signalCount > 0) {
      fetchSummary = `${signalCount} ${msg.signals}`;
    } else if (this.#stations.length > 0) {
      fetchSummary = `${this.#stations.length} st`;
    }

    if (this.#lastFetchSummary?.complete === false) {
      fetchSummary += ` · ${msg.moreHistoryPending}`;
    }

    const courseLabels = this.#courses
      .map((c) => {
        const name = c.name.trim() || msg.courseName;
        const meta = [
          c.splits.length > 0 ? `${c.splits.length}` : "",
          c.rounds ? `${c.rounds}×` : "",
        ]
          .filter(Boolean)
          .join(", ");
        return meta ? `${name} (${meta})` : name;
      })
      .filter(Boolean);
    const coursesSummary = courseLabels.length > 0
      ? courseLabels.length <= 4
        ? courseLabels.join(" · ")
        : `${courseLabels.slice(0, 4).join(" · ")} · +${
          courseLabels.length - 4
        }`
      : "";

    const runCount = Math.max(1, this.#runs.length);
    const runWord = runCount === 1 ? msg.runSingular : msg.runPlural;
    const runStarts = this.#runs
      .map((r) => r.start.trim().slice(0, 5))
      .filter(Boolean)
      .join(", ");
    const sharedDur = this.#runs.length > 0 &&
        this.#runs[0].durationMinutes.trim() &&
        this.#runs.every(
          (r) =>
            r.durationMinutes.trim() === this.#runs[0].durationMinutes.trim(),
        )
      ? `${this.#runs[0].durationMinutes.trim()} min`
      : "";
    const runsMeta = runStarts
      ? `(${[runStarts, sharedDur].filter(Boolean).join(" · ")})`
      : "";
    const competitionSummary = [
      this.#competitionLabel(this.#competition, msg),
      this.#startTypeLabel(this.#startType, msg),
      `${runCount} ${runWord}${runsMeta ? ` ${runsMeta}` : ""}`,
    ].join(" · ");

    const showEvent = this.section !== "timing";
    const showTiming = this.section !== "event";

    return html`
      <div class="t0-setup-stack" @focusout=${this.#saveFieldOnBlur}>
        ${showEvent
          ? html`
            <!-- Details (name) -->
            ${this.#renderTaskCard({
              task: "name",
              icon: "flag",
              title: msg.nameTitle,
              summary: nameSummary,
              body: () =>
                html`
                  <form class="t0-setup-form" @submit="${this.#onFormSubmit(
                    "name",
                  )}" novalidate>
                    <div class="t0-field">
                      <label class="t0-label" for="t0-setup-name">${msg
                        .raceName}</label>
                      <input
                        id="t0-setup-name"
                        name="name"
                        type="text"
                        class="t0-setup-input"
                        required
                        maxlength="160"
                        .value="${this.#name}"
                        @input="${(e: InputEvent) => {
                          this.#name = (e.target as HTMLInputElement).value;
                          this.#markDirty("name");
                        }}"
                      />
                    </div>

                    ${this.#renderTaskError()}
                  </form>
                `,
            })}

              <!-- When -->
              ${this.#renderTaskCard({
                task: "when",
                icon: "calendar",
                title: msg.whenTitle,
                summary: whenSummary,
                body: () =>
                  html`
                    <form class="t0-setup-form" @submit="${this.#onFormSubmit(
                      "when",
                    )}" novalidate>
                      <div class="t0-setup-window-grid">
                        <div class="t0-field">
                          <label class="t0-label" for="t0-setup-from-date">${msg
                            .startDate}</label>
                          <input
                            id="t0-setup-from-date"
                            name="fromDate"
                            type="date"
                            class="t0-setup-input"
                            required
                            .value="${this.#fromDate}"
                            @input="${(e: InputEvent) => {
                              this.#fromDate =
                                (e.target as HTMLInputElement).value;
                              this.#markDirty("when");
                            }}"
                          />
                        </div>

                        <div class="t0-field">
                          <label class="t0-label" for="t0-setup-from-time">${msg
                            .startTime}</label>
                          <input
                            id="t0-setup-from-time"
                            name="fromTime"
                            type="time"
                            step="1"
                            class="t0-setup-input"
                            required
                            .value="${this.#fromTime}"
                            @input="${(e: InputEvent) => {
                              this.#fromTime =
                                (e.target as HTMLInputElement).value;
                              this.#markDirty("when");
                            }}"
                          />
                        </div>

                        <div class="t0-field">
                          <label class="t0-label" for="t0-setup-until-date">${msg
                            .endDate}</label>
                          <input
                            id="t0-setup-until-date"
                            name="untilDate"
                            type="date"
                            class="t0-setup-input"
                            required
                            .value="${this.#untilDate}"
                            @input="${(e: InputEvent) => {
                              this.#untilDate =
                                (e.target as HTMLInputElement).value;
                              this.#markDirty("when");
                            }}"
                          />
                        </div>

                        <div class="t0-field">
                          <label class="t0-label" for="t0-setup-until-time">${msg
                            .endTime}</label>
                          <input
                            id="t0-setup-until-time"
                            name="untilTime"
                            type="time"
                            step="1"
                            class="t0-setup-input"
                            required
                            .value="${this.#untilTime}"
                            @input="${(e: InputEvent) => {
                              this.#untilTime =
                                (e.target as HTMLInputElement).value;
                              this.#markDirty("when");
                            }}"
                          />
                        </div>
                      </div>

                      <div class="t0-field">
                        <label class="t0-label" for="t0-setup-tz">${msg
                          .timeZone}</label>
                        <input
                          id="t0-setup-tz"
                          name="timeZone"
                          type="text"
                          list="t0-setup-tz-list"
                          class="t0-setup-input mono"
                          required
                          .value="${this.#timeZone}"
                          @input="${(e: InputEvent) => {
                            this.#timeZone =
                              (e.target as HTMLInputElement).value;
                            this.#markDirty("when");
                          }}"
                        />
                        <datalist id="t0-setup-tz-list">
                          ${COMMON_TIMEZONES.map((tz) =>
                            html`<option value="${tz}"></option>`
                          )}
                        </datalist>
                      </div>

                      ${this.#renderTaskError()}
                    </form>
                  `,
              })}

              <!-- Where -->
              ${this.#renderTaskCard({
                task: "where",
                icon: "map-pin",
                title: msg.whereTitle,
                summary: whereSummary,
                body: () =>
                  html`
                    <form class="t0-setup-form" @submit="${this.#onFormSubmit(
                      "where",
                    )}" novalidate>
                      <div class="t0-field">
                        <label class="t0-label" for="t0-setup-venue">${msg
                          .venue}</label>
                        <input
                          id="t0-setup-venue"
                          name="venue"
                          type="text"
                          class="t0-setup-input"
                          maxlength="160"
                          .value="${this.#venue}"
                          @input="${(e: InputEvent) => {
                            this.#venue = (e.target as HTMLInputElement).value;
                            this.#markDirty("where");
                          }}"
                        />
                      </div>

                      ${this.#renderTaskError()}
                    </form>
                  `,
              })}

              <!-- Links -->
              ${this.#renderTaskCard({
                task: "links",
                icon: "external-link",
                title: msg.linksTitle,
                hint: msg.linksHint,
                summary: linksSummary,
                body: () =>
                  html`
                    <form class="t0-setup-form" @submit="${this.#onFormSubmit(
                      "links",
                    )}" novalidate>
                      <div class="t0-setup-actions-bar">
                        <button
                          type="button"
                          class="t0-btn-secondary"
                          @click="${this.#addLink}"
                        >
                          ${t0Icon("plus")}
                          <span>${msg.addLink}</span>
                        </button>
                        ${!this.#linksCustom
                          ? html`
                            <button
                              type="button"
                              class="t0-btn-secondary"
                              @click="${() => this.#prefillDefaultLinks(lang)}"
                            >
                              ${msg.prefillLinks}
                            </button>
                          `
                          : null}
                      </div>

                      ${this.#links.length > 0
                        ? html`
                          <div class="t0-setup-list">
                            ${this.#links.map((lnk, idx) => {
                              const isEditing =
                                this.#editingLinkUid === lnk.uid;
                              const primary = lnk.label.trim() ||
                                lnk.title.trim() || lnk.href.trim() ||
                                "https://…";
                              const meta = [
                                lnk.href.trim(),
                                lnk.hreflang.trim(),
                              ]
                                .filter(Boolean)
                                .join(" · ");
                              return html`
                                <div class="t0-setup-item-card">
                                  <div class="t0-setup-item-head">
                                    <div class="t0-setup-item-summary">
                                      <strong>${primary}</strong>
                                      <span class="mono text-xs text-muted-foreground">${meta}</span>
                                    </div>
                                    <div class="t0-setup-item-actions">
                                      <button
                                        type="button"
                                        class="t0-btn-secondary"
                                        @click="${async () => {
                                          if (isEditing) {
                                            const ok = await this.#saveTask(
                                              "links",
                                            );
                                            if (ok) this.#editingLinkUid = null;
                                          } else {
                                            this.#editingLinkUid = lnk.uid;
                                          }
                                        }}"
                                      >
                                        ${isEditing ? null : t0Icon("pencil")}
                                        <span>${isEditing ? msg.done : msg.edit}</span>
                                      </button>
                                      <button
                                        type="button"
                                        class="t0-setup-btn-danger"
                                        @click="${() =>
                                          this.#removeLink(lnk.uid)}"
                                      >
                                        ${msg.remove}
                                      </button>
                                    </div>
                                  </div>

                                  ${isEditing
                                    ? html`
                                      <div class="t0-setup-grid-2">
                                        <div class="t0-field">
                                          <label class="t0-label" for="t0-lnk-label-${idx}">
                                            ${msg.linkLabel}
                                          </label>
                                          <input
                                            id="t0-lnk-label-${idx}"
                                            type="text"
                                            class="t0-setup-input"
                                            .value="${lnk.label}"
                                            @input="${(e: InputEvent) =>
                                              this.#updateLink(lnk.uid, {
                                                label:
                                                  (e.target as HTMLInputElement)
                                                    .value,
                                              })}"
                                          />
                                        </div>

                                        <div class="t0-field">
                                          <label class="t0-label" for="t0-lnk-href-${idx}">
                                            ${msg.linkHref}
                                          </label>
                                          <input
                                            id="t0-lnk-href-${idx}"
                                            type="url"
                                            class="t0-setup-input mono"
                                            required
                                            placeholder="https://…"
                                            .value="${lnk.href}"
                                            @input="${(e: InputEvent) =>
                                              this.#updateLink(lnk.uid, {
                                                href:
                                                  (e.target as HTMLInputElement)
                                                    .value,
                                              })}"
                                          />
                                        </div>

                                        <div class="t0-field">
                                          <label class="t0-label" for="t0-lnk-title-${idx}">
                                            ${msg.linkTitle}
                                          </label>
                                          <input
                                            id="t0-lnk-title-${idx}"
                                            type="text"
                                            class="t0-setup-input"
                                            .value="${lnk.title}"
                                            @input="${(e: InputEvent) =>
                                              this.#updateLink(lnk.uid, {
                                                title:
                                                  (e.target as HTMLInputElement)
                                                    .value,
                                              })}"
                                          />
                                        </div>

                                        <div class="t0-field">
                                          <label class="t0-label" for="t0-lnk-lang-${idx}">
                                            ${msg.linkHreflang}
                                          </label>
                                          <input
                                            id="t0-lnk-lang-${idx}"
                                            type="text"
                                            class="t0-setup-input mono"
                                            placeholder="nb / en"
                                            .value="${lnk.hreflang}"
                                            @input="${(e: InputEvent) =>
                                              this.#updateLink(lnk.uid, {
                                                hreflang:
                                                  (e.target as HTMLInputElement)
                                                    .value,
                                              })}"
                                          />
                                        </div>
                                      </div>
                                    `
                                    : null}
                                </div>
                              `;
                            })}
                          </div>
                        `
                        : null}

                      ${this.#renderTaskError()}
                    </form>
                  `,
              })}

              <!-- Visibility switch -->
              <section class="t0-switch-card">
                <div class="t0-switch-row">
                  <span class="t0-task-icon">${t0Icon(this.#isPublic ? "world" : "lock")}</span>
                  <span class="t0-task-meta">
                    <span class="t0-task-title-row">
                      <span class="t0-task-title">${msg.visibilityLabel}</span>
                      <span
                        class="t0-task-hint"
                        title="${msg.publicHint}"
                        aria-label="${msg.publicHint}"
                      >
                        ${t0Icon("info-circle")}
                      </span>
                    </span>
                    <span class="t0-task-summary">
                      ${this.#isPublic ? msg.publicState : msg.privateState}
                    </span>
                  </span>
                  <button
                    type="button"
                    role="switch"
                    class="t0-switch"
                    aria-checked="${this.#isPublic}"
                    aria-label="${msg.visibilityLabel}"
                    ?disabled="${this.#submitting}"
                    @click="${() => this.#saveVisibility(!this.#isPublic)}"
                  >
                    <span class="t0-switch-thumb" aria-hidden="true"></span>
                  </button>
                </div>
                ${this.#visError
                  ? html`<p class="t0-form-error" role="alert">${this.#visError}</p>`
                  : null}
              </section>
          `
          : null}

        ${showTiming
          ? html`
            <t0-live-operator .race=${this
              .race} .lang=${lang}></t0-live-operator>
            ${this.#competition === "sprint"
              ? html`
                <details class="t0-task-card t0-sprint-settings"
                  @toggle=${async (e: Event) => {
                    const accordion = e.currentTarget as HTMLDetailsElement;
                    if (
                      !accordion.open &&
                      !await this.querySelector<T0SprintEditor>(
                        "t0-sprint-editor",
                      )?.flushPendingChanges()
                    ) accordion.open = true;
                  }}>
                  <summary class="t0-task-trigger">
                    <span class="t0-task-icon">${t0Icon("clock")}</span>
                    <span class="t0-task-meta"><span class="t0-task-title">Sprint</span>
                                <span class="t0-task-summary">${msg.sprintScheduledStarts}</span></span>
                    <span class="t0-task-chevron" aria-hidden="true">${t0Icon(
                      "chevron-down",
                    )}</span>
                  </summary>
                  <div class="t0-task-body">
                    <t0-sprint-editor .race=${this
                      .race} .lang=${this.context?.lang ??
                      "nb"}></t0-sprint-editor>
                  </div>
                </details>
              `
              : null}
            <!-- Competition & starts -->
            ${this.#renderTaskCard({
              task: "competition",
              icon: "trophy",
              title: msg.competitionTitle,
              hint: msg.competitionHint,
              summary: competitionSummary,
              body: () =>
                html`
                  <form class="t0-setup-form" @submit="${this.#onFormSubmit(
                    "competition",
                  )}" novalidate>
                    <div class="t0-setup-grid-2">
                      <div class="t0-field">
                        <span class="t0-label">${msg
                          .competitionTypeLabel}</span>
                        <div class="t0-setup-segmented" role="group" aria-label="${msg
                          .competitionTypeLabel}">
                          <button
                            type="button"
                            class="t0-setup-seg-btn"
                            aria-pressed="${this.#competition === "standard"}"
                            @click="${() => this.#setCompetition("standard")}"
                          >
                            ${msg.compStandard}
                          </button>
                          <button type="button" class="t0-setup-seg-btn" aria-pressed="${this
                            .#competition === "sprint"}"
                            @click="${() =>
                              this.#setCompetition("sprint")}">Sprint</button>
                          <button
                            type="button"
                            class="t0-setup-seg-btn"
                            aria-pressed="${this.#competition === "ideal"}"
                            @click="${() => this.#setCompetition("ideal")}"
                          >
                            ${msg.compIdeal}
                          </button>
                        </div>
                      </div>

                      <div class="t0-field">
                        <span class="t0-label">${msg.startTypeLabel}</span>
                        <div class="t0-setup-segmented" role="group" aria-label="${msg
                          .startTypeLabel}">
                          <button
                            type="button"
                            class="t0-setup-seg-btn"
                            aria-pressed="${this.#startType === "individual"}"
                            @click="${() => this.#setStartType("individual")}"
                          >
                            ${msg.startIndividual}
                          </button>
                          <button
                            type="button"
                            class="t0-setup-seg-btn"
                            aria-pressed="${this.#startType === "mass"}"
                            ?disabled="${this.#competition === "sprint"}"
                            @click="${() => this.#setStartType("mass")}"
                          >
                            ${msg.startMass}
                          </button>
                        </div>
                      </div>
                    </div>

                    ${this.#competition === "standard"
                      ? html`
                        <div class="t0-setup-toggle-row">
                          <label class="t0-label" for="t0-multiple-starts">${msg
                            .multiRunLabel}</label>
                          <button
                            type="button"
                            role="switch"
                            class="t0-switch"
                            aria-checked="${this.#runs.length >= 2}"
                            id="t0-multiple-starts"
                            aria-label="${msg.multiRunLabel}"
                            aria-describedby="t0-multiple-starts-help"
                            @click="${() => this.#toggleMultiRun()}"
                          >
                            <span class="t0-switch-thumb" aria-hidden="true"></span>
                          </button>
                        </div>
                        <p id="t0-multiple-starts-help"
                          class="text-xs text-muted-foreground">${msg
                            .multiRunHelp}</p>
                      `
                      : null}

                    ${this.#competition === "ideal"
                      ? html`
                        <div class="t0-setup-grid-2">
                          <div class="t0-field">
                            <label class="t0-label" for="t0-ideal-min-elapsed">
                              ${msg.minElapsedSecondsLabel}
                            </label>
                            <input
                              id="t0-ideal-min-elapsed"
                              type="number"
                              min="0"
                              step="any"
                              class="t0-setup-input mono"
                              placeholder="2"
                              .value="${this.#minElapsedSeconds}"
                              @input="${(e: InputEvent) => {
                                this.#minElapsedSeconds =
                                  (e.target as HTMLInputElement).value;
                                this.#markDirty("competition");
                              }}"
                            />
                          </div>

                          <div class="t0-field">
                            <label class="t0-label" for="t0-ideal-bucket-ms">
                              ${msg.bucketResolutionLabel}
                            </label>
                            <input
                              id="t0-ideal-bucket-ms"
                              type="number"
                              min="1"
                              step="1"
                              class="t0-setup-input mono"
                              placeholder="1000"
                              .value="${this.#bucketResolutionMs}"
                              @input="${(e: InputEvent) => {
                                this.#bucketResolutionMs =
                                  (e.target as HTMLInputElement).value;
                                this.#markDirty("competition");
                              }}"
                            />
                          </div>
                        </div>
                      `
                      : null}

                    ${this.#runs.length > 0 || this.#competition === "ideal"
                      ? html`
                        <div class="t0-setup-splits-wrap">
                          <div class="t0-setup-section-head">
                            <span class="t0-label">${msg.runsHeading}</span>
                            <button
                              type="button"
                              class="t0-btn-secondary"
                              @click="${this.#addRun}"
                            >
                              ${t0Icon("plus")}
                              <span>${msg.addRun}</span>
                            </button>
                          </div>

                          <div class="t0-setup-list">
                            ${this.#runs.map((r, rIdx) =>
                              html`
                                <div class="t0-setup-item-card">
                                  <div class="t0-setup-item-head">
                                    <div class="t0-setup-run-head">
                                      <span class="t0-setup-run-badge mono">${msg
                                        .runBadge} ${r.run}</span>
                                      <span class="mono text-xs text-muted-foreground">
                                        ${[
                                          r.start.trim(),
                                          r.durationMinutes.trim()
                                            ? `${r.durationMinutes.trim()} min`
                                            : r.end.trim(),
                                        ].filter(Boolean).join(" · ")}
                                      </span>
                                    </div>
                                    <div class="t0-setup-item-actions">
                                      <button
                                        type="button"
                                        class="t0-setup-btn-danger"
                                        ?disabled="${this.#competition ===
                                            "ideal" && this.#runs.length <= 2}"
                                        @click="${() => this.#removeRun(r.uid)}"
                                      >
                                        ${msg.remove}
                                      </button>
                                    </div>
                                  </div>

                                  <div class="t0-setup-run-fields">
                                    <div class="t0-field">
                                      <label class="t0-label" for="t0-run-label-${rIdx}">
                                        ${msg.runLabel}
                                      </label>
                                      <input
                                        id="t0-run-label-${rIdx}"
                                        type="text"
                                        class="t0-setup-input"
                                        placeholder="${msg.runBadge} ${r.run}"
                                        .value="${r.label}"
                                        @input="${(e: InputEvent) =>
                                          this.#updateRun(r.uid, {
                                            label:
                                              (e.target as HTMLInputElement)
                                                .value,
                                          })}"
                                      />
                                    </div>

                                    <div class="t0-field">
                                      <label class="t0-label" for="t0-run-start-${rIdx}">
                                        ${msg.runStart}
                                      </label>
                                      <input
                                        id="t0-run-start-${rIdx}"
                                        type="time"
                                        step="1"
                                        class="t0-setup-input mono"
                                        required
                                        .value="${r.start}"
                                        @input="${(e: InputEvent) =>
                                          this.#updateRun(r.uid, {
                                            start:
                                              (e.target as HTMLInputElement)
                                                .value,
                                          })}"
                                      />
                                    </div>

                                    <div class="t0-field">
                                      <label class="t0-label" for="t0-run-dur-${rIdx}">
                                        ${msg.runDuration}
                                      </label>
                                      <input
                                        id="t0-run-dur-${rIdx}"
                                        type="number"
                                        min="1"
                                        step="any"
                                        class="t0-setup-input mono"
                                        placeholder="14"
                                        .value="${r.durationMinutes}"
                                        @input="${(e: InputEvent) =>
                                          this.#updateRun(r.uid, {
                                            durationMinutes:
                                              (e.target as HTMLInputElement)
                                                .value,
                                            end: "",
                                          })}"
                                      />
                                    </div>

                                    <div class="t0-field">
                                      <label class="t0-label" for="t0-run-end-${rIdx}">
                                        ${msg.runEnd}
                                      </label>
                                      <input
                                        id="t0-run-end-${rIdx}"
                                        type="time"
                                        step="1"
                                        class="t0-setup-input mono"
                                        .value="${r.end}"
                                        @input="${(e: InputEvent) =>
                                          this.#updateRun(r.uid, {
                                            end:
                                              (e.target as HTMLInputElement)
                                                .value,
                                            durationMinutes: "",
                                          })}"
                                      />
                                    </div>

                                    <div class="t0-field">
                                      <label class="t0-label" for="t0-run-min-${rIdx}">
                                        ${msg.runMinElapsed}
                                      </label>
                                      <input
                                        id="t0-run-min-${rIdx}"
                                        type="number"
                                        min="0"
                                        step="any"
                                        class="t0-setup-input mono"
                                        placeholder="2"
                                        .value="${r.minElapsedSeconds}"
                                        @input="${(e: InputEvent) =>
                                          this.#updateRun(r.uid, {
                                            minElapsedSeconds:
                                              (e.target as HTMLInputElement)
                                                .value,
                                          })}"
                                      />
                                    </div>
                                  </div>
                                </div>
                              `
                            )}
                          </div>
                        </div>
                      `
                      : null}

                    ${this.#renderTaskError()}
                  </form>
                `,
            })}

            <!-- Manage athletes -->
            ${this.#renderTaskCard({
              task: "athletes",
              icon: "users",
              title: msg.athletesTitle,
              summary: athletesSummary,
              body: () =>
                html`
                  <div class="t0-setup-actions-bar">
                    <button
                      type="button"
                      class="${this.#athleteMode === "add"
                        ? "t0-btn-primary"
                        : "t0-btn-secondary"}"
                      @click="${() => this.#openAthleteMode("add")}"
                    >
                      ${t0Icon("plus")}
                      <span>${msg.addAthlete}</span>
                    </button>
                    <button
                      type="button"
                      class="${this.#athleteMode === "import"
                        ? "t0-btn-primary"
                        : "t0-btn-secondary"}"
                      @click="${() => this.#openAthleteMode("import")}"
                    >
                      <span>${msg.importAthletes}</span>
                    </button>
                  </div>
                  ${this.#athleteMode && this.#editorLoaded
                    ? html`
                      <div class="t0-setup-embedded-editor">
                        <t0-startlist-editor
                          .race="${this.race}"
                          .lang="${lang}"
                          .initialTab="${this.#athleteMode}"
                        ></t0-startlist-editor>
                      </div>
                    `
                    : null}
                `,
            })}

            <!-- Setup timer stations -->
            ${this.#renderTaskCard({
              task: "stations",
              icon: "building-broadcast-tower",
              title: msg.stationsTitle,
              hint: msg.stationsHint,
              summary: stationsSummary,
              summaryMono: true,
              body: () =>
                html`
                  <form class="t0-setup-form" @submit="${this.#onFormSubmit(
                    "stations",
                  )}" novalidate>
                    <div class="t0-setup-actions-bar">
                      <button
                        type="button"
                        class="t0-btn-secondary"
                        @click="${this.#addStation}"
                      >
                        ${t0Icon("plus")}
                        <span>${msg.addStation}</span>
                      </button>
                    </div>

                    ${this.#stations.length > 0
                      ? html`
                        <div class="t0-setup-list">
                          ${this.#stations.map((st, idx) => {
                            const isEditing =
                              this.#editingStationUid === st.uid;
                            const label = st.name.trim() ||
                              this.#roleLabel(st.role, msg);
                            const meta = [
                              st.serial.trim()
                                ? `${st.serial.trim()}${
                                  st.code.trim() !== ""
                                    ? `:${st.code.trim()}`
                                    : ""
                                }`
                                : "",
                              this.#roleLabel(st.role, msg),
                            ]
                              .filter(Boolean)
                              .join(" · ");

                            return html`
                              <div class="t0-setup-item-card">
                                <div class="t0-setup-item-head">
                                  <div class="t0-setup-item-summary">
                                    <strong>${label}</strong>
                                    <span class="mono text-xs text-muted-foreground">${meta}</span>
                                  </div>
                                  <div class="t0-setup-item-actions">
                                    <button
                                      type="button"
                                      class="t0-btn-secondary"
                                      @click="${async () => {
                                        if (isEditing) {
                                          const ok = await this.#saveTask(
                                            "stations",
                                          );
                                          if (ok) {
                                            this.#editingStationUid = null;
                                          }
                                        } else {
                                          this.#editingStationUid = st.uid;
                                        }
                                      }}"
                                    >
                                      ${isEditing ? null : t0Icon("pencil")}
                                      <span>${isEditing ? msg.done : msg.edit}</span>
                                    </button>
                                    <button
                                      type="button"
                                      class="t0-setup-btn-danger"
                                      @click="${() =>
                                        this.#removeStation(st.uid)}"
                                    >
                                      ${msg.remove}
                                    </button>
                                  </div>
                                </div>

                                ${isEditing
                                  ? html`
                                    <div class="t0-setup-station-fields">
                                      <div class="t0-field">
                                        <label class="t0-label" for="t0-st-name-${idx}">
                                          ${msg.stationName}
                                        </label>
                                        <input
                                          id="t0-st-name-${idx}"
                                          type="text"
                                          class="t0-setup-input"
                                          .value="${st.name}"
                                          @input="${(e: InputEvent) =>
                                            this.#updateStation(st.uid, {
                                              name:
                                                (e.target as HTMLInputElement)
                                                  .value,
                                            })}"
                                        />
                                      </div>

                                      <div class="t0-field">
                                        <label class="t0-label" for="t0-st-serial-${idx}">
                                          ${msg.stationSerial}
                                        </label>
                                        <input
                                          id="t0-st-serial-${idx}"
                                          type="number"
                                          min="1"
                                          step="1"
                                          class="t0-setup-input mono"
                                          required
                                          .value="${st.serial}"
                                          @input="${(e: InputEvent) =>
                                            this.#updateStation(st.uid, {
                                              serial:
                                                (e.target as HTMLInputElement)
                                                  .value,
                                            })}"
                                        />
                                      </div>

                                      <div class="t0-field">
                                        <label class="t0-label" for="t0-st-code-${idx}">
                                          ${msg.stationCode}
                                        </label>
                                        <input
                                          id="t0-st-code-${idx}"
                                          type="number"
                                          min="0"
                                          max="65535"
                                          step="1"
                                          class="t0-setup-input mono"
                                          required
                                          .value="${st.code}"
                                          @input="${(e: InputEvent) =>
                                            this.#updateStation(st.uid, {
                                              code:
                                                (e.target as HTMLInputElement)
                                                  .value,
                                            })}"
                                        />
                                      </div>

                                      <div class="t0-field">
                                        <label class="t0-label" for="t0-st-role-${idx}">
                                          ${msg.stationRole}
                                        </label>
                                        <select
                                          id="t0-st-role-${idx}"
                                          class="t0-setup-select"
                                          .value="${st.role}"
                                          @change="${(e: Event) =>
                                            this.#updateStation(st.uid, {
                                              role: normalizeRole(
                                                (e.target as HTMLSelectElement)
                                                  .value,
                                              ),
                                            })}"
                                        >
                                          <option value="start" ?selected="${st
                                            .role === "start"}">
                                            ${msg.roleStart}
                                          </option>
                                          <option value="pass" ?selected="${st
                                            .role === "pass"}">
                                            ${msg.rolePass}
                                          </option>
                                          <option value="finish" ?selected="${st
                                            .role === "finish"}">
                                            ${msg.roleFinish}
                                          </option>
                                        </select>
                                      </div>
                                    </div>
                                  `
                                  : null}
                              </div>
                            `;
                          })}
                        </div>
                      `
                      : null}

                    ${this.#renderTaskError()}
                  </form>
                `,
            })}

            <!-- Fetch timing -->
            ${this.#renderTaskCard({
              task: "fetch",
              icon: "activity",
              title: msg.fetchTitle,
              hint: msg.fetchHint,
              summary: fetchSummary,
              summaryMono: true,
              body: () =>
                html`
                  <div class="t0-setup-form">
                    <div class="t0-setup-fetch-bar">
                      <button
                        type="button"
                        class="t0-btn-primary"
                        ?disabled="${this.#fetchingTiming ||
                          this.#stations.length === 0}"
                        @click="${this.#fetchTimingOnce}"
                      >
                        ${t0Icon("activity")}
                        <span>${this.#fetchingTiming
                          ? msg.fetching
                          : msg.fetchNow}</span>
                      </button>

                      <label class="t0-setup-fetch-auto">
                        <span>${msg.fetchAuto}</span>
                        <button
                          type="button"
                          role="switch"
                          class="t0-switch"
                          aria-checked="${this.#autoFetch}"
                          aria-label="${msg.fetchAuto}"
                          ?disabled="${this.#stations.length === 0}"
                          @click="${this.#toggleAutoFetch}"
                        >
                          <span class="t0-switch-thumb" aria-hidden="true"></span>
                        </button>
                      </label>
                    </div>

                    ${this.#lastFetchSummary
                      ? html`
                        <p
                          class="t0-setup-fetch-report mono${this
                              .#lastFetchSummary.inserted > 0
                            ? " t0-setup-fetch-report-new"
                            : ""}"
                        >
                          ${[
                            this.#lastFetchAt,
                            `${this.#lastFetchSummary.serials.length} st`,
                            `${this.#lastFetchSummary.fetched} ${msg.fetchFetched}`,
                            `+${this.#lastFetchSummary.inserted} ${msg.fetchNew}`,
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </p>
                      `
                      : null}

                    ${this.#fetchError
                      ? html`<p class="t0-form-error" role="alert">${this.#fetchError}</p>`
                      : null}
                  </div>
                `,
            })}

            <!-- Courses & splits -->
            ${this.#renderTaskCard({
              task: "courses",
              icon: "route",
              title: msg.coursesTitle,
              hint: msg.coursesHint,
              summary: coursesSummary,
              body: () =>
                html`
                  <form class="t0-setup-form" @submit="${this.#onFormSubmit(
                    "courses",
                  )}" novalidate>
                    <div class="t0-setup-actions-bar">
                      <button
                        type="button"
                        class="t0-btn-secondary"
                        @click="${this.#addCourse}"
                      >
                        ${t0Icon("plus")}
                        <span>${msg.addCourse}</span>
                      </button>
                    </div>

                    ${this.#courses.length > 0
                      ? html`
                        <div class="t0-setup-list">
                          ${this.#courses.map((course, cIdx) => {
                            const courseOpen =
                              this.#editingCourseUid === course.uid;
                            const courseMeta = [
                              course.splits.length > 0
                                ? String(course.splits.length)
                                : "",
                              course.rounds ? `${course.rounds}×` : "",
                            ]
                              .filter(Boolean)
                              .join(" · ");
                            return html`
                              <div class="t0-setup-item-card">
                                <div class="t0-setup-item-head">
                                  <div class="t0-setup-item-summary">
                                    <strong>${course.name.trim() ||
                                      msg.courseName}</strong>
                                    ${courseMeta
                                      ? html`<span class="mono text-xs text-muted-foreground">${courseMeta}</span>`
                                      : null}
                                  </div>
                                  <div class="t0-setup-item-actions">
                                    <button
                                      type="button"
                                      class="t0-btn-secondary"
                                      @click="${async () => {
                                        if (courseOpen) {
                                          const ok = await this.#saveTask(
                                            "courses",
                                          );
                                          if (ok) {
                                            this.#editingCourseUid = null;
                                            this.#editingSplitUid = null;
                                          }
                                        } else {
                                          this.#editingCourseUid = course.uid;
                                          this.#editingSplitUid = null;
                                        }
                                      }}"
                                    >
                                      ${courseOpen ? null : t0Icon("pencil")}
                                      <span>${courseOpen ? msg.done : msg.edit}</span>
                                    </button>
                                    <button
                                      type="button"
                                      class="t0-setup-btn-danger"
                                      @click="${() =>
                                        this.#removeCourse(course.uid)}"
                                    >
                                      ${msg.remove}
                                    </button>
                                  </div>
                                </div>

                                ${courseOpen
                                  ? html`
                                    <div class="t0-setup-grid-2">
                                      <div class="t0-field">
                                        <label class="t0-label" for="t0-course-name-${cIdx}">
                                          ${msg.courseName}
                                        </label>
                                        <input
                                          id="t0-course-name-${cIdx}"
                                          type="text"
                                          class="t0-setup-input"
                                          required
                                          .value="${course.name}"
                                          @input="${(e: InputEvent) =>
                                            this.#updateCourse(course.uid, {
                                              name:
                                                (e.target as HTMLInputElement)
                                                  .value,
                                            })}"
                                        />
                                      </div>

                                      <div class="t0-field">
                                        <label class="t0-label" for="t0-course-rounds-${cIdx}">
                                          ${msg.rounds}
                                        </label>
                                        <input
                                          id="t0-course-rounds-${cIdx}"
                                          type="number"
                                          min="1"
                                          step="1"
                                          class="t0-setup-input mono"
                                          .value="${course.rounds}"
                                          @input="${(e: InputEvent) =>
                                            this.#updateCourse(course.uid, {
                                              rounds:
                                                (e.target as HTMLInputElement)
                                                  .value,
                                            })}"
                                        />
                                      </div>
                                    </div>

                                    <div class="t0-setup-splits-wrap">
                                      <div class="t0-setup-section-head">
                                        <span class="t0-label">${msg
                                          .splitsHeading}</span>
                                        <button
                                          type="button"
                                          class="t0-btn-secondary"
                                          @click="${() =>
                                            this.#addSplit(course.uid)}"
                                        >
                                          ${t0Icon("plus")}
                                          <span>${msg.addSplit}</span>
                                        </button>
                                      </div>

                                      ${course.splits.map((sp, sIdx) => {
                                        const splitOpen =
                                          this.#editingSplitUid === sp.uid;
                                        const spMeta = [
                                          sp.km ? `${sp.km} km` : "",
                                          this.#roleLabel(sp.role, msg),
                                          sp.ids.length > 0
                                            ? `${sp.ids.length} st`
                                            : "",
                                        ]
                                          .filter(Boolean)
                                          .join(" · ");
                                        return html`
                                          <div class="t0-setup-split-card">
                                            <div class="t0-setup-item-head">
                                              <div class="t0-setup-item-summary">
                                                <span>${sp.name.trim() ||
                                                  msg.splitName}</span>
                                                <span class="mono text-xs text-muted-foreground">${spMeta}</span>
                                              </div>
                                              <div class="t0-setup-item-actions">
                                                <button
                                                  type="button"
                                                  class="t0-btn-secondary"
                                                  @click="${async () => {
                                                    if (splitOpen) {
                                                      const ok = await this
                                                        .#saveTask("courses");
                                                      if (ok) {
                                                        this.#editingSplitUid =
                                                          null;
                                                      }
                                                    } else {
                                                      this.#editingSplitUid =
                                                        sp.uid;
                                                    }
                                                  }}"
                                                >
                                                  ${splitOpen ? null : t0Icon("pencil")}
                                                  <span>${splitOpen
                                                    ? msg.done
                                                    : msg.edit}</span>
                                                </button>
                                                <button
                                                  type="button"
                                                  class="t0-setup-btn-danger"
                                                  @click="${() =>
                                                    this.#removeSplit(
                                                      course.uid,
                                                      sp.uid,
                                                    )}"
                                                >
                                                  ${msg.remove}
                                                </button>
                                              </div>
                                            </div>

                                            ${splitOpen
                                              ? html`
                                                <div class="t0-setup-split-fields">
                                                  <div class="t0-field">
                                                    <label
                                                      class="t0-label"
                                                      for="t0-sp-name-${cIdx}-${sIdx}"
                                                    >
                                                      ${msg.splitName}
                                                    </label>
                                                    <input
                                                      id="t0-sp-name-${cIdx}-${sIdx}"
                                                      type="text"
                                                      class="t0-setup-input"
                                                      required
                                                      .value="${sp.name}"
                                                      @input="${(
                                                        e: InputEvent,
                                                      ) =>
                                                        this.#updateSplit(
                                                          course.uid,
                                                          sp.uid,
                                                          {
                                                            name:
                                                              (e.target as HTMLInputElement)
                                                                .value,
                                                          },
                                                        )}"
                                                    />
                                                  </div>

                                                  <div class="t0-field">
                                                    <label
                                                      class="t0-label"
                                                      for="t0-sp-km-${cIdx}-${sIdx}"
                                                    >
                                                      ${msg.splitKm}
                                                    </label>
                                                    <input
                                                      id="t0-sp-km-${cIdx}-${sIdx}"
                                                      type="number"
                                                      min="0"
                                                      step="any"
                                                      class="t0-setup-input mono"
                                                      .value="${sp.km}"
                                                      @input="${(
                                                        e: InputEvent,
                                                      ) =>
                                                        this.#updateSplit(
                                                          course.uid,
                                                          sp.uid,
                                                          {
                                                            km:
                                                              (e.target as HTMLInputElement)
                                                                .value,
                                                          },
                                                        )}"
                                                    />
                                                  </div>

                                                  <div class="t0-field">
                                                    <label
                                                      class="t0-label"
                                                      for="t0-sp-role-${cIdx}-${sIdx}"
                                                    >
                                                      ${msg.splitRole}
                                                    </label>
                                                    <select
                                                      id="t0-sp-role-${cIdx}-${sIdx}"
                                                      class="t0-setup-select"
                                                      .value="${sp.role}"
                                                      @change="${(e: Event) =>
                                                        this.#updateSplit(
                                                          course.uid,
                                                          sp.uid,
                                                          {
                                                            role: normalizeRole(
                                                              (e.target as HTMLSelectElement)
                                                                .value,
                                                            ),
                                                          },
                                                        )}"
                                                    >
                                                      <option value="start" ?selected="${sp
                                                        .role === "start"}">
                                                        ${msg.roleStart}
                                                      </option>
                                                      <option value="pass" ?selected="${sp
                                                        .role === "pass"}">
                                                        ${msg.rolePass}
                                                      </option>
                                                      <option value="finish" ?selected="${sp
                                                        .role === "finish"}">
                                                        ${msg.roleFinish}
                                                      </option>
                                                    </select>
                                                  </div>
                                                </div>

                                                ${this.#stations.length > 0
                                                  ? html`
                                                    <div class="t0-field">
                                                      <span class="t0-label">${msg
                                                        .splitStations}</span>
                                                      <div class="t0-setup-station-checks">
                                                        ${this.#stations.map(
                                                          (st) => {
                                                            const cid =
                                                              canonicalIds.get(
                                                                st.uid,
                                                              ) ?? st.uid;
                                                            const checked = this
                                                              .#isStationChecked(
                                                                sp,
                                                                st,
                                                                cid,
                                                                serialCounts,
                                                              );
                                                            const labelParts = [
                                                              st.name.trim() ||
                                                              st.role,
                                                              st.serial.trim()
                                                                ? `#${st.serial.trim()}${
                                                                  st.code.trim()
                                                                    ? `:${st.code.trim()}`
                                                                    : ""
                                                                }`
                                                                : "",
                                                            ].filter(Boolean);
                                                            return html`
                                                              <label class="t0-setup-station-check">
                                                                <input
                                                                  type="checkbox"
                                                                  .checked="${checked}"
                                                                  @change="${(
                                                                    e: Event,
                                                                  ) =>
                                                                    this
                                                                      .#toggleSplitStation(
                                                                        course
                                                                          .uid,
                                                                        sp,
                                                                        st,
                                                                        cid,
                                                                        serialCounts,
                                                                        (e.target as HTMLInputElement)
                                                                          .checked,
                                                                      )}"
                                                                />
                                                                <span class="mono">
                                                                  ${labelParts
                                                                    .join(
                                                                      " · ",
                                                                    )}
                                                                </span>
                                                              </label>
                                                            `;
                                                          },
                                                        )}
                                                      </div>
                                                    </div>
                                                  `
                                                  : null}
                                              `
                                              : null}
                                          </div>
                                        `;
                                      })}
                                    </div>
                                  `
                                  : null}
                              </div>
                            `;
                          })}
                        </div>
                      `
                      : null}

                    ${this.#renderTaskError()}
                  </form>
                `,
            })}

            <!-- Timing resolution -->
            ${this.#renderTaskCard({
              task: "resolution",
              icon: "clock",
              title: t("tagGuess.timingSettings", lang),
              summary: resolutionLabel(this.#resolution),
              body: () =>
                html`
                  <form class="t0-setup-form" @submit="${this.#onFormSubmit(
                    "resolution",
                  )}" novalidate>
                    <div class="t0-field">
                      <label class="t0-label" for="t0-setup-resolution">${msg
                        .resolution}</label>
                      <select
                        id="t0-setup-resolution"
                        name="resolution"
                        class="t0-setup-select"
                        .value="${String(this.#resolution)}"
                        @change="${(e: Event) => {
                          this.#resolution = Number(
                            (e.target as HTMLSelectElement).value,
                          );
                          this.#markDirty("resolution");
                          void this.#saveTask("resolution");
                        }}"
                      >
                        ${resolutionChoices.map((res) =>
                          html`
                            <option
                              value="${String(res)}"
                              ?selected="${this.#resolution === res}"
                            >
                              ${resolutionLabel(res)}
                            </option>
                          `
                        )}
                      </select>
                    </div>

                    <div class="t0-setup-toggle-row">
                      <label class="t0-label" for="t0-guess-tags">${t(
                        "tagGuess.setting",
                        lang,
                      )}</label>
                      <button id="t0-guess-tags" type="button" role="switch" class="t0-switch"
                        aria-checked="${this.#guessTags &&
                          canGuessTags}" aria-describedby="t0-guess-tags-help"
                        ?disabled="${this.#submitting || !canGuessTags}"
                        @click="${async () => {
                          const prev = this.#guessTags;
                          this.#guessTags = !prev;
                          this.#markDirty("resolution");
                          if (!await this.#saveTask("resolution")) {this
                              .#guessTags = prev;}
                        }}"><span class="t0-switch-thumb" aria-hidden="true"></span></button>
                    </div>
                    <p id="t0-guess-tags-help" class="text-xs text-muted-foreground">${t(
                      "tagGuess.settingHelp",
                      lang,
                    )}</p>
                    ${this.#renderTaskError()}
                  </form>
                `,
            })}
          `
          : null}
      </div>
    `;
  }
}
