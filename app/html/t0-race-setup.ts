import { html, LitElement, type PropertyValues } from "lit";
import { customElement, state } from "lit/decorators.js";
import { consume } from "@lit/context";
import "../css/operator-setup.css";
import {
  context,
  raceContext,
  type T0AppContext,
  type T0RaceContext,
} from "./context.ts";
import { raceResolution, VALID_RESOLUTIONS } from "../helpers/duration.ts";
import { t0Icon } from "./icon.ts";
import type {
  EmitStation,
  Group,
  GroupTimerSpec,
  Race,
  Timer,
} from "t0/server/types.ts";

type StationRole = "start" | "pass" | "finish";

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

const copy = (lang: string) => {
  const isNo = lang === "nb" || lang === "nn" || lang === "no";
  return isNo
    ? {
      title: "Rennoppsett",
      subtitle: "Konfigurer renndetaljer, Emit-stasjoner, løyper og mellomtider.",
      detailsTitle: "Renndetaljer",
      detailsSub: "Grunnleggende informasjon, tidsvindu og oppløsning for tidtaking.",
      raceName: "Navn på renn",
      venue: "Arena / sted",
      startDate: "Startdato",
      startTime: "Starttid",
      endDate: "Sluttdato",
      endTime: "Sluttid",
      timeZone: "Tidssone",
      resolution: "Tidsoppløsning",
      stationsTitle: "Emit-stasjoner",
      stationsSub: "Registrer serienummer, postkode og rolle for hver stasjon.",
      addStation: "Legg til stasjon",
      noStations: "Ingen Emit-stasjoner lagt til ennå.",
      stationName: "Navn",
      stationSerial: "Serienummer",
      stationCode: "Postkode",
      stationRole: "Rolle",
      remove: "Fjern",
      coursesTitle: "Løyper og mellomtider",
      coursesSub: "Definer løyper, antall runder, mellomtider (km) og tilknyttede stasjoner.",
      addCourse: "Legg til løype",
      noCourses: "Ingen løyper lagt til ennå.",
      courseName: "Løypenavn",
      rounds: "Runder",
      splitsHeading: "Mellomtider og mål",
      addSplit: "Legg til punkt",
      noSplits: "Ingen tidtakingspunkter lagt til for denne løypen.",
      splitName: "Punktnavn",
      splitKm: "Km",
      splitRole: "Rolle",
      splitStations: "Emit-stasjoner",
      noStationsHint: "Legg til Emit-stasjoner over for å knytte dem hit.",
      roleStart: "Start",
      rolePass: "Passering",
      roleFinish: "Mål",
      save: "Lagre endringer",
      saving: "Lagrer…",
      reset: "Tilbakestill",
      saved: "Endringene er lagret.",
      errNameRequired: "Navn på renn må fylles ut.",
      errTimeZone: "Ugyldig IANA-tidssone.",
      errWindow: "Ugyldig start- eller sluttdato/-tid.",
      errWindowOrder: "Sluttidspunktet må være etter eller likt starttidspunktet.",
      errStationSerial: "Alle stasjoner må ha et gyldig positivt serienummer.",
      errStationCode: "Alle stasjoner må ha en gyldig postkode (0–65535).",
      errStationDup: "To stasjoner kan ikke ha samme serienummer og postkode.",
      errCourseName: "Alle løyper må ha et navn.",
      errRounds: "Runder må være et heltall >= 1.",
      errSplitName: "Alle mellomtider/punkter må ha et navn.",
      errSplitKm: "Km må være et gyldig tall >= 0.",
      errSaveFailed: "Kunne ikke lagre rennoppsettet.",
    }
    : {
      title: "Race setup",
      subtitle: "Configure race details, Emit stations, courses, and split points.",
      detailsTitle: "Race details",
      detailsSub: "Core event metadata, active window, and timing resolution.",
      raceName: "Race name",
      venue: "Venue",
      startDate: "Start date",
      startTime: "Start time",
      endDate: "End date",
      endTime: "End time",
      timeZone: "Time zone",
      resolution: "Timing resolution",
      stationsTitle: "Emit stations",
      stationsSub: "Configure unit serial number, post code, and role for each station.",
      addStation: "Add station",
      noStations: "No Emit stations configured yet.",
      stationName: "Name",
      stationSerial: "Serial",
      stationCode: "Code",
      stationRole: "Role",
      remove: "Remove",
      coursesTitle: "Courses & splits",
      coursesSub: "Define courses, lap counts, split distances (km), and linked stations.",
      addCourse: "Add course",
      noCourses: "No courses configured yet.",
      courseName: "Course name",
      rounds: "Rounds",
      splitsHeading: "Splits & finish",
      addSplit: "Add split",
      noSplits: "No split points configured for this course.",
      splitName: "Split name",
      splitKm: "Km",
      splitRole: "Role",
      splitStations: "Emit stations",
      noStationsHint: "Add Emit stations above to assign them to this split.",
      roleStart: "Start",
      rolePass: "Pass",
      roleFinish: "Finish",
      save: "Save changes",
      saving: "Saving…",
      reset: "Reset",
      saved: "Race setup saved.",
      errNameRequired: "Race name is required.",
      errTimeZone: "Invalid IANA time zone.",
      errWindow: "Invalid start or end date/time.",
      errWindowOrder: "End time must be after or equal to start time.",
      errStationSerial: "Each station requires a positive integer serial.",
      errStationCode: "Each station requires an integer code between 0 and 65535.",
      errStationDup: "Two stations cannot share the same serial and code.",
      errCourseName: "Each course requires a name.",
      errRounds: "Rounds must be a whole number >= 1.",
      errSplitName: "Each split point requires a name.",
      errSplitKm: "Km must be a non-negative number.",
      errSaveFailed: "Could not save race setup.",
    };
};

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
  accessor #savedMessage = "";

  #seededRaceId: string | null = null;
  #uidSeq = 0;

  protected override createRenderRoot() {
    return this;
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
  }

  #seedFromRace(race: T0RaceContext | Race) {
    this.#seededRaceId = race.id ?? null;
    const tz = race.active?.timeZone || "Europe/Oslo";
    const fromParts = parseActiveDateTime(race.active?.from, tz);
    const untilParts = parseActiveDateTime(race.active?.until, tz);

    this.#name = race.name ?? "";
    this.#venue = race.where?.venue?.name ?? "";
    this.#timeZone = tz;
    this.#fromDate = fromParts.date;
    this.#fromTime = fromParts.time;
    this.#untilDate = untilParts.date || fromParts.date;
    this.#untilTime = untilParts.time || "23:59:00";
    this.#resolution = raceResolution(race);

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
        via: es.via || "emittiming",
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
  }

  #addStation = () => {
    this.#savedMessage = "";
    this.#stations = [
      ...this.#stations,
      {
        uid: this.#nextUid("st"),
        id: "",
        name: "",
        serial: "",
        code: "",
        role: "pass",
        via: "emittiming",
        aliases: [],
      },
    ];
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
    this.#savedMessage = "";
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
    this.#migrateSplitIds(prevStations, this.#stations);
  }

  #updateStation(uid: string, patch: Partial<StationDraft>) {
    this.#savedMessage = "";
    const prevStations = this.#stations;
    const editingSerialOrCode = patch.serial !== undefined || patch.code !== undefined;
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
  }

  #addCourse = () => {
    this.#savedMessage = "";
    this.#courses = [
      ...this.#courses,
      {
        uid: this.#nextUid("grp"),
        name: "",
        rounds: "",
        splits: [],
      },
    ];
  };

  #removeCourse(uid: string) {
    this.#savedMessage = "";
    this.#courses = this.#courses.filter((c) => c.uid !== uid);
  }

  #updateCourse(uid: string, patch: Partial<CourseDraft>) {
    this.#savedMessage = "";
    this.#courses = this.#courses.map((c) =>
      c.uid === uid ? { ...c, ...patch } : c
    );
  }

  #addSplit(courseUid: string) {
    this.#savedMessage = "";
    this.#courses = this.#courses.map((c) =>
      c.uid === courseUid
        ? {
          ...c,
          splits: [
            ...c.splits,
            {
              uid: this.#nextUid("sp"),
              name: "",
              km: "",
              role: "pass",
              ids: [],
            },
          ],
        }
        : c
    );
  }

  #removeSplit(courseUid: string, splitUid: string) {
    this.#savedMessage = "";
    this.#courses = this.#courses.map((c) =>
      c.uid === courseUid
        ? { ...c, splits: c.splits.filter((sp) => sp.uid !== splitUid) }
        : c
    );
  }

  #updateSplit(courseUid: string, splitUid: string, patch: Partial<SplitDraft>) {
    this.#savedMessage = "";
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
  }

  #stationMatchSet(
    station: StationDraft,
    canonicalId: string,
    serialCounts: Map<string, number>,
  ): Set<string> {
    const out = new Set<string>();
    const serial = station.serial.trim();
    const code = station.code.trim();
    const isUniqueSerial = Boolean(serial) && (serialCounts.get(serial) ?? 0) === 1;
    const bareAllowed = isUniqueSerial || (Boolean(serial) && canonicalId === serial);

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

  #onReset = () => {
    if (!this.race?.id) return;
    this.#savedMessage = "";
    this.#seedFromRace(this.race);
  };

  #onSubmit = async (e: SubmitEvent) => {
    e.preventDefault();
    if (this.#submitting || !this.race?.id) return;

    const lang = this.context?.lang ?? "nb";
    const msg = copy(lang);
    this.#error = "";
    this.#savedMessage = "";

    const name = this.#name.trim();
    if (!name || name.length > 160) {
      this.#error = msg.errNameRequired;
      return;
    }

    const tz = this.#timeZone.trim();
    if (!isValidTimeZone(tz)) {
      this.#error = msg.errTimeZone;
      return;
    }

    const fromZdtStr = toZonedIsoString(this.#fromDate, this.#fromTime, tz);
    const untilZdtStr = toZonedIsoString(this.#untilDate, this.#untilTime, tz);
    if (!fromZdtStr || !untilZdtStr) {
      this.#error = msg.errWindow;
      return;
    }

    if (
      Temporal.Instant.compare(
        Temporal.ZonedDateTime.from(fromZdtStr).toInstant(),
        Temporal.ZonedDateTime.from(untilZdtStr).toInstant(),
      ) > 0
    ) {
      this.#error = msg.errWindowOrder;
      return;
    }

    const stationMeta = computeCanonicalStationIds(this.#stations);
    const canonicalIds = stationMeta.ids;
    const seenStationPairs = new Set<string>();
    const emitTimers: EmitStation[] = [];
    const stationNormalizers: Array<{ matchSet: Set<string>; canonicalId: string }> = [];

    for (const st of this.#stations) {
      const serial = Number(st.serial.trim());
      if (!Number.isSafeInteger(serial) || serial <= 0) {
        this.#error = msg.errStationSerial;
        return;
      }
      const code = Number(st.code.trim());
      if (!Number.isInteger(code) || code < 0 || code > 65535) {
        this.#error = msg.errStationCode;
        return;
      }
      const pairKey = `${serial}:${code}`;
      if (seenStationPairs.has(pairKey)) {
        this.#error = msg.errStationDup;
        return;
      }
      seenStationPairs.add(pairKey);

      const id = canonicalIds.get(st.uid) ?? String(serial);
      stationNormalizers.push({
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
        via: st.via || "emittiming",
        ...(stationName ? { name: stationName } : {}),
        ...(st.required !== undefined ? { required: st.required } : {}),
      });
    }

    const validNonEmitIds = new Set(
      this.#nonEmitTimers.map((tm) => tm.id).filter(Boolean),
    );

    const groups: Group[] = [];
    for (const c of this.#courses) {
      const courseName = c.name.trim();
      if (!courseName) {
        this.#error = msg.errCourseName;
        return;
      }
      let rounds: number | undefined;
      if (c.rounds.trim() !== "") {
        const parsedRounds = Number(c.rounds.trim());
        if (!Number.isInteger(parsedRounds) || parsedRounds < 1) {
          this.#error = msg.errRounds;
          return;
        }
        rounds = parsedRounds;
      }

      const groupTimers: GroupTimerSpec[] = [];
      for (const sp of c.splits) {
        const spName = sp.name.trim();
        if (!spName) {
          this.#error = msg.errSplitName;
          return;
        }
        let km: number | undefined;
        if (sp.km.trim() !== "") {
          const parsedKm = Number(sp.km.trim().replace(",", "."));
          if (!Number.isFinite(parsedKm) || parsedKm < 0) {
            this.#error = msg.errSplitKm;
            return;
          }
          km = parsedKm;
        }
        const normalizedIds: string[] = [];
        for (const rawId of sp.ids) {
          if (!rawId) continue;
          let matchedId: string | null = null;
          for (const norm of stationNormalizers) {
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

    const existingVenueId = this.race.where?.venue?.id;
    const payload = {
      name,
      where: {
        venue: {
          ...(existingVenueId ? { id: existingVenueId } : {}),
          name: this.#venue.trim(),
        },
      },
      active: {
        from: fromZdtStr,
        until: untilZdtStr,
        timeZone: tz,
      },
      timing: {
        resolution: this.#resolution,
      },
      timers: [...emitTimers, ...this.#nonEmitTimers],
      groups,
    };

    this.#submitting = true;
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
        this.#error = data.error || data.message || msg.errSaveFailed;
        return;
      }

      this.#seedFromRace(data.race);
      this.#savedMessage = msg.saved;
      this.dispatchEvent(
        new CustomEvent("t0-race-updated", {
          bubbles: true,
          composed: true,
          detail: { race: data.race },
        }),
      );
    } catch {
      this.#error = msg.errSaveFailed;
    } finally {
      this.#submitting = false;
    }
  };

  override render() {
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

    return html`
      <form class="t0-setup-form" @submit="${this.#onSubmit}" novalidate>
        <section class="t0-surface-card t0-setup-section">
          <header class="t0-sheet-header">
            <h2 class="t0-page-title">${msg.title}</h2>
            <p class="text-sm text-muted-foreground">${msg.subtitle}</p>
          </header>
        </section>

        <!-- 1. Race Details -->
        <section class="t0-surface-card t0-setup-section">
          <div class="t0-setup-section-head">
            <div>
              <h3 class="t0-section-heading">${msg.detailsTitle}</h3>
              <p class="t0-setup-section-sub">${msg.detailsSub}</p>
            </div>
          </div>

          <div class="t0-setup-grid-2">
            <div class="t0-field">
              <label class="t0-label" for="t0-setup-name">${msg.raceName}</label>
              <input
                id="t0-setup-name"
                name="name"
                type="text"
                class="t0-setup-input"
                required
                maxlength="160"
                .value="${this.#name}"
                @input="${(e: InputEvent) => {
                  this.#savedMessage = "";
                  this.#name = (e.target as HTMLInputElement).value;
                }}"
              />
            </div>

            <div class="t0-field">
              <label class="t0-label" for="t0-setup-venue">${msg.venue}</label>
              <input
                id="t0-setup-venue"
                name="venue"
                type="text"
                class="t0-setup-input"
                maxlength="160"
                .value="${this.#venue}"
                @input="${(e: InputEvent) => {
                  this.#savedMessage = "";
                  this.#venue = (e.target as HTMLInputElement).value;
                }}"
              />
            </div>
          </div>

          <div class="t0-setup-window-grid">
            <div class="t0-field">
              <label class="t0-label" for="t0-setup-from-date">${msg.startDate}</label>
              <input
                id="t0-setup-from-date"
                name="fromDate"
                type="date"
                class="t0-setup-input"
                required
                .value="${this.#fromDate}"
                @input="${(e: InputEvent) => {
                  this.#savedMessage = "";
                  this.#fromDate = (e.target as HTMLInputElement).value;
                }}"
              />
            </div>

            <div class="t0-field">
              <label class="t0-label" for="t0-setup-from-time">${msg.startTime}</label>
              <input
                id="t0-setup-from-time"
                name="fromTime"
                type="time"
                step="1"
                class="t0-setup-input"
                required
                .value="${this.#fromTime}"
                @input="${(e: InputEvent) => {
                  this.#savedMessage = "";
                  this.#fromTime = (e.target as HTMLInputElement).value;
                }}"
              />
            </div>

            <div class="t0-field">
              <label class="t0-label" for="t0-setup-until-date">${msg.endDate}</label>
              <input
                id="t0-setup-until-date"
                name="untilDate"
                type="date"
                class="t0-setup-input"
                required
                .value="${this.#untilDate}"
                @input="${(e: InputEvent) => {
                  this.#savedMessage = "";
                  this.#untilDate = (e.target as HTMLInputElement).value;
                }}"
              />
            </div>

            <div class="t0-field">
              <label class="t0-label" for="t0-setup-until-time">${msg.endTime}</label>
              <input
                id="t0-setup-until-time"
                name="untilTime"
                type="time"
                step="1"
                class="t0-setup-input"
                required
                .value="${this.#untilTime}"
                @input="${(e: InputEvent) => {
                  this.#savedMessage = "";
                  this.#untilTime = (e.target as HTMLInputElement).value;
                }}"
              />
            </div>
          </div>

          <div class="t0-setup-grid-2">
            <div class="t0-field">
              <label class="t0-label" for="t0-setup-tz">${msg.timeZone}</label>
              <input
                id="t0-setup-tz"
                name="timeZone"
                type="text"
                list="t0-setup-tz-list"
                class="t0-setup-input mono"
                required
                .value="${this.#timeZone}"
                @input="${(e: InputEvent) => {
                  this.#savedMessage = "";
                  this.#timeZone = (e.target as HTMLInputElement).value;
                }}"
              />
              <datalist id="t0-setup-tz-list">
                ${COMMON_TIMEZONES.map((tz) => html`<option value="${tz}"></option>`)}
              </datalist>
            </div>

            <div class="t0-field">
              <label class="t0-label" for="t0-setup-resolution">${msg.resolution}</label>
              <select
                id="t0-setup-resolution"
                name="resolution"
                class="t0-setup-select"
                .value="${String(this.#resolution)}"
                @change="${(e: Event) => {
                  this.#savedMessage = "";
                  this.#resolution = Number((e.target as HTMLSelectElement).value);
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
          </div>
        </section>

        <!-- 2. Emit Stations -->
        <section class="t0-surface-card t0-setup-section">
          <div class="t0-setup-section-head">
            <div>
              <h3 class="t0-section-heading">${msg.stationsTitle}</h3>
              <p class="t0-setup-section-sub">${msg.stationsSub}</p>
            </div>
            <button
              type="button"
              class="t0-btn-secondary"
              @click="${this.#addStation}"
            >
              ${t0Icon("plus")}
              <span>${msg.addStation}</span>
            </button>
          </div>

          ${this.#stations.length === 0
            ? html`<p class="t0-setup-empty">${msg.noStations}</p>`
            : html`
              <div class="t0-setup-list">
                ${this.#stations.map((st, idx) =>
                  html`
                    <div class="t0-setup-station-row">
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
                              name: (e.target as HTMLInputElement).value,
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
                              serial: (e.target as HTMLInputElement).value,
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
                              code: (e.target as HTMLInputElement).value,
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
                                (e.target as HTMLSelectElement).value,
                              ),
                            })}"
                        >
                          <option value="start" ?selected="${st.role === "start"}">
                            ${msg.roleStart}
                          </option>
                          <option value="pass" ?selected="${st.role === "pass"}">
                            ${msg.rolePass}
                          </option>
                          <option value="finish" ?selected="${st.role === "finish"}">
                            ${msg.roleFinish}
                          </option>
                        </select>
                      </div>

                      <div class="t0-setup-remove-cell">
                        <button
                          type="button"
                          class="t0-setup-btn-danger"
                          @click="${() => this.#removeStation(st.uid)}"
                        >
                          ${msg.remove}
                        </button>
                      </div>
                    </div>
                  `
                )}
              </div>
            `}
        </section>

        <!-- 3. Courses & Splits -->
        <section class="t0-surface-card t0-setup-section">
          <div class="t0-setup-section-head">
            <div>
              <h3 class="t0-section-heading">${msg.coursesTitle}</h3>
              <p class="t0-setup-section-sub">${msg.coursesSub}</p>
            </div>
            <button
              type="button"
              class="t0-btn-secondary"
              @click="${this.#addCourse}"
            >
              ${t0Icon("plus")}
              <span>${msg.addCourse}</span>
            </button>
          </div>

          ${this.#courses.length === 0
            ? html`<p class="t0-setup-empty">${msg.noCourses}</p>`
            : html`
              <div class="t0-setup-list">
                ${this.#courses.map((course, cIdx) =>
                  html`
                    <div class="t0-setup-course-card">
                      <div class="t0-setup-course-head">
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
                                name: (e.target as HTMLInputElement).value,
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
                                rounds: (e.target as HTMLInputElement).value,
                              })}"
                          />
                        </div>

                        <div>
                          <button
                            type="button"
                            class="t0-setup-btn-danger"
                            @click="${() => this.#removeCourse(course.uid)}"
                          >
                            ${msg.remove}
                          </button>
                        </div>
                      </div>

                      <div class="t0-setup-splits-wrap">
                        <div class="t0-setup-section-head">
                          <span class="t0-label">${msg.splitsHeading}</span>
                          <button
                            type="button"
                            class="t0-btn-secondary"
                            @click="${() => this.#addSplit(course.uid)}"
                          >
                            ${t0Icon("plus")}
                            <span>${msg.addSplit}</span>
                          </button>
                        </div>

                        ${course.splits.length === 0
                          ? html`<p class="t0-setup-empty">${msg.noSplits}</p>`
                          : course.splits.map((sp, sIdx) =>
                            html`
                              <div class="t0-setup-split-card">
                                <div class="t0-setup-split-row">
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
                                      @input="${(e: InputEvent) =>
                                        this.#updateSplit(course.uid, sp.uid, {
                                          name: (e.target as HTMLInputElement).value,
                                        })}"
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
                                      @input="${(e: InputEvent) =>
                                        this.#updateSplit(course.uid, sp.uid, {
                                          km: (e.target as HTMLInputElement).value,
                                        })}"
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
                                        this.#updateSplit(course.uid, sp.uid, {
                                          role: normalizeRole(
                                            (e.target as HTMLSelectElement).value,
                                          ),
                                        })}"
                                    >
                                      <option value="start" ?selected="${sp.role === "start"}">
                                        ${msg.roleStart}
                                      </option>
                                      <option value="pass" ?selected="${sp.role === "pass"}">
                                        ${msg.rolePass}
                                      </option>
                                      <option value="finish" ?selected="${sp.role === "finish"}">
                                        ${msg.roleFinish}
                                      </option>
                                    </select>
                                  </div>

                                  <div class="t0-setup-remove-cell">
                                    <button
                                      type="button"
                                      class="t0-setup-btn-danger"
                                      @click="${() =>
                                        this.#removeSplit(course.uid, sp.uid)}"
                                    >
                                      ${msg.remove}
                                    </button>
                                  </div>
                                </div>

                                <div class="t0-field">
                                  <span class="t0-label">${msg.splitStations}</span>
                                  ${this.#stations.length === 0
                                    ? html`
                                      <span class="text-xs text-muted-foreground">
                                        ${msg.noStationsHint}
                                      </span>
                                    `
                                    : html`
                                      <div class="t0-setup-station-checks">
                                        ${this.#stations.map((st) => {
                                          const cid = canonicalIds.get(st.uid) ?? st.uid;
                                          const checked = this.#isStationChecked(
                                            sp,
                                            st,
                                            cid,
                                            serialCounts,
                                          );
                                          const labelParts = [
                                            st.name.trim() || st.role,
                                            st.serial.trim()
                                              ? `#${st.serial.trim()}${st.code.trim() ? `:${st.code.trim()}` : ""}`
                                              : "",
                                          ].filter(Boolean);
                                          return html`
                                            <label class="t0-setup-station-check">
                                              <input
                                                type="checkbox"
                                                .checked="${checked}"
                                                @change="${(e: Event) =>
                                                  this.#toggleSplitStation(
                                                    course.uid,
                                                    sp,
                                                    st,
                                                    cid,
                                                    serialCounts,
                                                    (e.target as HTMLInputElement).checked,
                                                  )}"
                                              />
                                              <span class="mono">
                                                ${labelParts.join(" · ")}
                                              </span>
                                            </label>
                                          `;
                                        })}
                                      </div>
                                    `}
                                </div>
                              </div>
                            `
                          )}
                      </div>
                    </div>
                  `
                )}
              </div>
            `}
        </section>

        ${this.#error
          ? html`<p class="t0-form-error" role="alert">${this.#error}</p>`
          : null}
        ${this.#savedMessage
          ? html`<p class="t0-setup-status-ok" role="status">${this.#savedMessage}</p>`
          : null}

        <div class="t0-setup-actions-bar">
          <button
            type="submit"
            class="t0-btn-primary"
            ?disabled="${this.#submitting}"
          >
            ${this.#submitting ? msg.saving : msg.save}
          </button>
          <button
            type="button"
            class="t0-btn-secondary"
            ?disabled="${this.#submitting}"
            @click="${this.#onReset}"
          >
            ${msg.reset}
          </button>
        </div>
      </form>
    `;
  }
}
