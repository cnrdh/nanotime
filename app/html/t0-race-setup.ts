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
import { defaultRaceLinks, safeExternalHref } from "../helpers/race_links.ts";
import { t0Icon } from "./icon.ts";
import type {
  EmitStation,
  Group,
  GroupTimerSpec,
  Race,
  RaceLink,
  Timer,
} from "t0/server/types.ts";

type StationRole = "start" | "pass" | "finish";
type SetupTask =
  | "athletes"
  | "where"
  | "when"
  | "links"
  | "stations"
  | "courses"
  | "resolution";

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
      groupEvent: "Arrangement",
      groupTiming: "Tidtaking",
      publicLabel: "Offentlig",
      publicHint:
        "Kun operatører ser rennet når det er offline. Krever navn og dato for å publisere.",
      visNeedNameDate: "Fyll ut navn og dato før publisering.",
      athletesTitle: "Administrer deltakere",
      addAthlete: "Legg til deltaker",
      importAthletes: "Importer CSV / JSON",
      whereTitle: "Hvor",
      raceName: "Navn på renn",
      venue: "Arena / sted",
      whenTitle: "Når",
      startDate: "Startdato",
      startTime: "Starttid",
      endDate: "Sluttdato",
      endTime: "Sluttid",
      timeZone: "Tidssone",
      linksTitle: "Lenker",
      linksHint: "Vises på Info-siden (label, href, title, hreflang).",
      addLink: "Legg til lenke",
      prefillLinks: "Standardlenker",
      linkLabel: "Etikett (label)",
      linkHref: "URL (href)",
      linkTitle: "Tittel (title)",
      linkHreflang: "Språk (hreflang)",
      errLinkHref: "Alle lenker må ha en gyldig http://- eller https://-adresse.",
      stationsTitle: "Tidtakingsstasjoner",
      stationsHint: "Serienummer, postkode og rolle for hver Emit-stasjon.",
      addStation: "Legg til stasjon",
      stationName: "Navn",
      stationSerial: "Serienummer",
      stationCode: "Postkode",
      stationRole: "Rolle",
      edit: "Rediger",
      done: "Ferdig",
      remove: "Fjern",
      coursesTitle: "Løyper og mellomtider",
      coursesHint: "Løyper, runder, mellomtider (km) og tilknyttede stasjoner.",
      addCourse: "Legg til løype",
      courseName: "Løypenavn",
      rounds: "Runder",
      splitsHeading: "Mellomtider og mål",
      addSplit: "Legg til punkt",
      splitName: "Punktnavn",
      splitKm: "Km",
      splitRole: "Rolle",
      splitStations: "Emit-stasjoner",
      resolutionTitle: "Tidsoppløsning",
      resolution: "Oppløsning",
      roleStart: "Start",
      rolePass: "Passering",
      roleFinish: "Mål",
      save: "Lagre",
      saving: "Lagrer…",
      reset: "Tilbakestill",
      saved: "Lagret.",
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
      groupEvent: "Event",
      groupTiming: "Timing",
      publicLabel: "Public",
      publicHint:
        "Only operators see this race while offline. Requires name and date to publish.",
      visNeedNameDate: "Fill in race name and date before publishing.",
      athletesTitle: "Manage athletes",
      addAthlete: "Add athlete",
      importAthletes: "Import CSV / JSON",
      whereTitle: "Where",
      raceName: "Race name",
      venue: "Venue",
      whenTitle: "When",
      startDate: "Start date",
      startTime: "Start time",
      endDate: "End date",
      endTime: "End time",
      timeZone: "Time zone",
      linksTitle: "Links",
      linksHint: "Shown on the Info tab (label, href, title, hreflang).",
      addLink: "Add link",
      prefillLinks: "Default links",
      linkLabel: "Label",
      linkHref: "URL (href)",
      linkTitle: "Title",
      linkHreflang: "Language (hreflang)",
      errLinkHref: "Every link requires a valid http:// or https:// URL.",
      stationsTitle: "Setup timer stations",
      stationsHint: "Serial number, post code, and role for each Emit station.",
      addStation: "Add station",
      stationName: "Name",
      stationSerial: "Serial",
      stationCode: "Code",
      stationRole: "Role",
      edit: "Edit",
      done: "Done",
      remove: "Remove",
      coursesTitle: "Courses & splits",
      coursesHint: "Courses, lap counts, split distances (km), and linked stations.",
      addCourse: "Add course",
      courseName: "Course name",
      rounds: "Rounds",
      splitsHeading: "Splits & finish",
      addSplit: "Add split",
      splitName: "Split name",
      splitKm: "Km",
      splitRole: "Role",
      splitStations: "Emit stations",
      resolutionTitle: "Timing resolution",
      resolution: "Resolution",
      roleStart: "Start",
      rolePass: "Pass",
      roleFinish: "Finish",
      save: "Save",
      saving: "Saving…",
      reset: "Reset",
      saved: "Saved.",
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

  #seededRaceId: string | null = null;
  #uidSeq = 0;
  #editorImportStarted = false;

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
  }

  #addStation = () => {
    this.#savedMessage = "";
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
    if (this.#editingStationUid === uid) {
      this.#editingStationUid = null;
    }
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
  };

  #removeCourse(uid: string) {
    this.#savedMessage = "";
    this.#courses = this.#courses.filter((c) => c.uid !== uid);
    if (this.#editingCourseUid === uid) {
      this.#editingCourseUid = null;
      this.#editingSplitUid = null;
    }
  }

  #updateCourse(uid: string, patch: Partial<CourseDraft>) {
    this.#savedMessage = "";
    this.#courses = this.#courses.map((c) =>
      c.uid === uid ? { ...c, ...patch } : c
    );
  }

  #addSplit(courseUid: string) {
    this.#savedMessage = "";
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
  }

  #removeSplit(courseUid: string, splitUid: string) {
    this.#savedMessage = "";
    this.#courses = this.#courses.map((c) =>
      c.uid === courseUid
        ? { ...c, splits: c.splits.filter((sp) => sp.uid !== splitUid) }
        : c
    );
    if (this.#editingSplitUid === splitUid) {
      this.#editingSplitUid = null;
    }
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
        via: st.via || EMIT_API_VIA,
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

  #addLink = () => {
    this.#savedMessage = "";
    const uid = this.#nextUid("lnk");
    this.#linksCustom = true;
    this.#links = [
      ...this.#links,
      { uid, label: "", href: "", title: "", hreflang: "" },
    ];
    this.#editingLinkUid = uid;
  };

  #prefillDefaultLinks = (lang: string) => {
    if (!this.race) return;
    this.#savedMessage = "";
    this.#linksCustom = true;
    this.#links = defaultRaceLinks(this.race, lang).map((l) => ({
      uid: this.#nextUid("lnk"),
      label: l.label ?? "",
      href: l.href ?? "",
      title: l.title ?? "",
      hreflang: l.hreflang ?? "",
    }));
    this.#editingLinkUid = null;
  };

  #updateLink(uid: string, patch: Partial<LinkDraft>) {
    this.#savedMessage = "";
    this.#links = this.#links.map((l) =>
      l.uid === uid ? { ...l, ...patch } : l
    );
  }

  #removeLink(uid: string) {
    this.#savedMessage = "";
    this.#linksCustom = true;
    this.#links = this.#links.filter((l) => l.uid !== uid);
    if (this.#editingLinkUid === uid) {
      this.#editingLinkUid = null;
    }
  }

  #saveVisibility = async (nextPublic: boolean) => {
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

  #onSubmitLinks = async (e: SubmitEvent) => {
    e.preventDefault();
    if (this.#submitting || !this.race?.id) return;
    const lang = this.context?.lang ?? "nb";
    const msg = copy(lang);
    this.#error = "";
    this.#savedMessage = "";

    const links: RaceLink[] = [];
    for (const d of this.#links) {
      const safe = safeExternalHref(d.href);
      if (!safe) {
        this.#error = msg.errLinkHref;
        this.#editingLinkUid = d.uid;
        return;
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

    this.#submitting = true;
    try {
      const res = await fetch(`/api/race/${encodeURIComponent(this.race.id)}`, {
        method: "PATCH",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ links }),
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
      this.#linksCustom = true;
      this.#links = (data.race.links ?? []).map((l) => ({
        uid: this.#nextUid("lnk"),
        label: l.label ?? "",
        href: l.href ?? "",
        title: l.title ?? "",
        hreflang: l.hreflang ?? "",
      }));
      this.#editingLinkUid = null;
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

  #toggleTask(task: SetupTask) {
    this.#error = "";
    this.#savedMessage = "";
    if (this.#activeTask === task) {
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
    if (this.#athleteMode && !this.#editorLoaded && !this.#editorImportStarted) {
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

  #renderSaveBar(msg: ReturnType<typeof copy>) {
    return html`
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
    `;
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
    return html`
      <section class="t0-task-card${isOpen ? " t0-task-card-open" : ""}">
        <button
          type="button"
          class="t0-task-trigger"
          aria-expanded="${isOpen}"
          @click="${() => this.#toggleTask(opts.task)}"
        >
          <span class="t0-task-icon">${t0Icon(opts.icon)}</span>
          <span class="t0-task-meta">
            <span class="t0-task-title-row">
              <span class="t0-task-title">${opts.title}</span>
              ${opts.hint
                ? html`
                  <span class="t0-task-hint" title="${opts.hint}" aria-label="${opts.hint}">
                    ${t0Icon("info-circle")}
                  </span>
                `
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
            ${isOpen ? "−" : "+"}
          </span>
        </button>
        ${isOpen
          ? html`<div class="t0-task-body">${opts.body()}</div>`
          : null}
      </section>
    `;
  }

  override render() {
    if (!this.race?.id) return null;
    const lang = this.context?.lang ?? "nb";
    const isNo = lang === "nb" || lang === "nn" || lang === "no";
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
        `${athleteCount} ${isNo ? "deltakere" : "starters"}`,
        classCount > 0 ? `${classCount} ${isNo ? "klasser" : "classes"}` : "",
        chipCount > 0 ? `${chipCount} emiTag` : "",
      ]
        .filter(Boolean)
        .join(" · ")
      : "";

    const whereSummary = [this.#venue.trim(), this.#name.trim()]
      .filter(Boolean)
      .join(" · ");

    const fromClock = this.#fromTime ? this.#fromTime.slice(0, 5) : "";
    const untilClock = this.#untilTime ? this.#untilTime.slice(0, 5) : "";
    const dateRange = this.#fromDate && this.#untilDate && this.#untilDate !== this.#fromDate
      ? `${this.#fromDate} ${fromClock} – ${this.#untilDate} ${untilClock}`.trim()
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
        : `${stationCodes.slice(0, 4).join(" · ")} · +${stationCodes.length - 4}`
      : "";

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
        : `${courseLabels.slice(0, 4).join(" · ")} · +${courseLabels.length - 4}`
      : "";

    return html`
      <div class="t0-setup-stack">
        <!-- Public / Offline switch -->
        <section class="t0-switch-card">
          <div class="t0-switch-row">
            <span class="t0-task-icon">${t0Icon("world")}</span>
            <span class="t0-task-title-row">
              <span class="t0-task-title">${msg.publicLabel}</span>
              <span
                class="t0-task-hint"
                title="${msg.publicHint}"
                aria-label="${msg.publicHint}"
              >
                ${t0Icon("info-circle")}
              </span>
            </span>
            <button
              type="button"
              role="switch"
              class="t0-switch"
              aria-checked="${this.#isPublic}"
              aria-label="${msg.publicLabel}"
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

        <!-- Event tasks -->
        <div class="t0-setup-group">
          <!-- Manage athletes -->
          ${this.#renderTaskCard({
            task: "athletes",
            icon: "users",
            title: msg.athletesTitle,
            summary: athletesSummary,
            body: () => html`
              <div class="t0-setup-actions-bar">
                <button
                  type="button"
                  class="${this.#athleteMode === "add" ? "t0-btn-primary" : "t0-btn-secondary"}"
                  @click="${() => this.#openAthleteMode("add")}"
                >
                  ${t0Icon("plus")}
                  <span>${msg.addAthlete}</span>
                </button>
                <button
                  type="button"
                  class="${this.#athleteMode === "import" ? "t0-btn-primary" : "t0-btn-secondary"}"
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

          <!-- Where -->
          ${this.#renderTaskCard({
            task: "where",
            icon: "map-pin",
            title: msg.whereTitle,
            summary: whereSummary,
            body: () => html`
              <form class="t0-setup-form" @submit="${this.#onSubmit}" novalidate>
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

                ${this.#renderSaveBar(msg)}
              </form>
            `,
          })}

          <!-- When -->
          ${this.#renderTaskCard({
            task: "when",
            icon: "calendar",
            title: msg.whenTitle,
            summary: whenSummary,
            body: () => html`
              <form class="t0-setup-form" @submit="${this.#onSubmit}" novalidate>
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

                ${this.#renderSaveBar(msg)}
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
            body: () => html`
              <form class="t0-setup-form" @submit="${this.#onSubmitLinks}" novalidate>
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
                        const isEditing = this.#editingLinkUid === lnk.uid;
                        const primary = lnk.label.trim() || lnk.title.trim() || lnk.href.trim() || "https://…";
                        const meta = [lnk.href.trim(), lnk.hreflang.trim()]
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
                                  @click="${() => {
                                    this.#editingLinkUid = isEditing ? null : lnk.uid;
                                  }}"
                                >
                                  ${isEditing ? msg.done : msg.edit}
                                </button>
                                <button
                                  type="button"
                                  class="t0-setup-btn-danger"
                                  @click="${() => this.#removeLink(lnk.uid)}"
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
                                          label: (e.target as HTMLInputElement).value,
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
                                          href: (e.target as HTMLInputElement).value,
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
                                          title: (e.target as HTMLInputElement).value,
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
                                          hreflang: (e.target as HTMLInputElement).value,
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

                ${this.#renderSaveBar(msg)}
              </form>
            `,
          })}
        </div>

        <!-- Timing tasks -->
        <div class="t0-setup-group">
          <!-- Setup timer stations -->
          ${this.#renderTaskCard({
            task: "stations",
            icon: "building-broadcast-tower",
            title: msg.stationsTitle,
            hint: msg.stationsHint,
            summary: stationsSummary,
            summaryMono: true,
            body: () => html`
              <form class="t0-setup-form" @submit="${this.#onSubmit}" novalidate>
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
                        const isEditing = this.#editingStationUid === st.uid;
                        const label = st.name.trim() || this.#roleLabel(st.role, msg);
                        const meta = [
                          st.serial.trim()
                            ? `${st.serial.trim()}${st.code.trim() !== "" ? `:${st.code.trim()}` : ""}`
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
                                  @click="${() => {
                                    this.#editingStationUid = isEditing ? null : st.uid;
                                  }}"
                                >
                                  ${isEditing ? msg.done : msg.edit}
                                </button>
                                <button
                                  type="button"
                                  class="t0-setup-btn-danger"
                                  @click="${() => this.#removeStation(st.uid)}"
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
                                </div>
                              `
                              : null}
                          </div>
                        `;
                      })}
                    </div>
                  `
                  : null}

                ${this.#renderSaveBar(msg)}
              </form>
            `,
          })}

          <!-- Courses & splits -->
          ${this.#renderTaskCard({
            task: "courses",
            icon: "route",
            title: msg.coursesTitle,
            hint: msg.coursesHint,
            summary: coursesSummary,
            body: () => html`
              <form class="t0-setup-form" @submit="${this.#onSubmit}" novalidate>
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
                        const courseOpen = this.#editingCourseUid === course.uid;
                        const courseMeta = [
                          course.splits.length > 0 ? String(course.splits.length) : "",
                          course.rounds ? `${course.rounds}×` : "",
                        ]
                          .filter(Boolean)
                          .join(" · ");
                        return html`
                          <div class="t0-setup-item-card">
                            <div class="t0-setup-item-head">
                              <div class="t0-setup-item-summary">
                                <strong>${course.name.trim() || msg.courseName}</strong>
                                ${courseMeta
                                  ? html`<span class="mono text-xs text-muted-foreground">${courseMeta}</span>`
                                  : null}
                              </div>
                              <div class="t0-setup-item-actions">
                                <button
                                  type="button"
                                  class="t0-btn-secondary"
                                  @click="${() => {
                                    this.#editingCourseUid = courseOpen ? null : course.uid;
                                    this.#editingSplitUid = null;
                                  }}"
                                >
                                  ${courseOpen ? msg.done : msg.edit}
                                </button>
                                <button
                                  type="button"
                                  class="t0-setup-btn-danger"
                                  @click="${() => this.#removeCourse(course.uid)}"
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

                                  ${course.splits.map((sp, sIdx) => {
                                    const splitOpen = this.#editingSplitUid === sp.uid;
                                    const spMeta = [
                                      sp.km ? `${sp.km} km` : "",
                                      this.#roleLabel(sp.role, msg),
                                      sp.ids.length > 0 ? `${sp.ids.length} st` : "",
                                    ]
                                      .filter(Boolean)
                                      .join(" · ");
                                    return html`
                                      <div class="t0-setup-split-card">
                                        <div class="t0-setup-item-head">
                                          <div class="t0-setup-item-summary">
                                            <span>${sp.name.trim() || msg.splitName}</span>
                                            <span class="mono text-xs text-muted-foreground">${spMeta}</span>
                                          </div>
                                          <div class="t0-setup-item-actions">
                                            <button
                                              type="button"
                                              class="t0-btn-secondary"
                                              @click="${() => {
                                                this.#editingSplitUid = splitOpen ? null : sp.uid;
                                              }}"
                                            >
                                              ${splitOpen ? msg.done : msg.edit}
                                            </button>
                                            <button
                                              type="button"
                                              class="t0-setup-btn-danger"
                                              @click="${() => this.#removeSplit(course.uid, sp.uid)}"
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
                                            </div>

                                            ${this.#stations.length > 0
                                              ? html`
                                                <div class="t0-field">
                                                  <span class="t0-label">${msg.splitStations}</span>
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

                ${this.#renderSaveBar(msg)}
              </form>
            `,
          })}

          <!-- Timing resolution -->
          ${this.#renderTaskCard({
            task: "resolution",
            icon: "clock",
            title: msg.resolutionTitle,
            summary: resolutionLabel(this.#resolution),
            body: () => html`
              <form class="t0-setup-form" @submit="${this.#onSubmit}" novalidate>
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

                ${this.#renderSaveBar(msg)}
              </form>
            `,
          })}
        </div>
      </div>
    `;
  }
}
