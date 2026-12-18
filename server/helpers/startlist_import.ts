import type { Race, Starter, StarterStatusFlag } from "../types.ts";

export interface StarterInput {
  id?: string;
  bib?: number | string | null;
  gn?: string;
  fn?: string;
  name?: string;
  firstName?: string;
  lastName?: string;
  startplanned?: string;
  startTime?: string;
  start?: string;
  cat?: string;
  class?: string;
  group?: string;
  course?: string;
  club?: string;
  team?: string;
  gender?: string;
  country?: string;
  born?: string;
  year?: number | string | null;
  emiTag?: string | number | null;
  emitag?: string | number | null;
  tag?: string | number | null;
  tag1?: string | number | null;
  tag2?: string | number | null;
  tags?: Array<string | number> | string;
  status?: string | null;
}

export interface NormalizedStarterFields {
  bib?: number;
  gn: string;
  fn: string;
  club?: string;
  team?: string;
  born?: string;
  gender: string;
  country?: string;
  startplanned: string;
  status?: StarterStatusFlag;
  cat: string;
  group?: string;
  tag1?: string;
  tag2?: string;
  year?: number;
  tags: string[];
}

export interface DuplicateBibEntry {
  id?: string;
  bib: number;
  gn: string;
  fn: string;
  cat: string;
  club?: string;
  startplanned?: string;
  emiTag?: string;
}

export interface DuplicateBibConflict {
  bib: number;
  source: "existing" | "batch";
  existing: DuplicateBibEntry;
  incoming: DuplicateBibEntry;
}

export interface ParsedImportResult {
  ok: boolean;
  starters: StarterInput[];
  errors: string[];
}

const MAX_BIB = 999_999;

const strVal = (v: unknown): string => {
  if (typeof v === "string") return v;
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return "";
};

const pad2 = (n: number): string => String(n).padStart(2, "0");

export const parseBibValue = (
  raw: unknown,
): { ok: true; bib: number | undefined } | { ok: false; error: string } => {
  if (raw === undefined || raw === null) {
    return { ok: true, bib: undefined };
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "") return { ok: true, bib: undefined };
    if (!/^\d+$/.test(trimmed)) {
      return { ok: false, error: `Invalid bib "${trimmed}"` };
    }
    const n = Number(trimmed);
    if (!Number.isSafeInteger(n) || n < 0 || n > MAX_BIB) {
      return {
        ok: false,
        error: `Bib must be an integer between 0 and ${MAX_BIB}`,
      };
    }
    return { ok: true, bib: n };
  }
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw < 0 || raw > MAX_BIB) {
      return {
        ok: false,
        error: `Bib must be an integer between 0 and ${MAX_BIB}`,
      };
    }
    return { ok: true, bib: raw };
  }
  return { ok: false, error: "Bib must be a non-negative integer" };
};

export const normalizeStartPlanned = (
  raw: unknown,
): { ok: true; startplanned: string } | { ok: false; error: string } => {
  if (raw === undefined || raw === null) {
    return { ok: true, startplanned: "" };
  }
  if (typeof raw !== "string") {
    return { ok: false, error: "Start time must be a string (HH:MM or HH:MM:SS)" };
  }
  const trimmed = raw.trim();
  if (trimmed === "") {
    return { ok: true, startplanned: "" };
  }
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(trimmed);
  if (!match) {
    return {
      ok: false,
      error: `Invalid start time "${trimmed}" (expected H:MM or HH:MM:SS)`,
    };
  }
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = match[3] !== undefined ? Number(match[3]) : 0;
  if (hours > 23 || minutes > 59 || seconds > 59) {
    return {
      ok: false,
      error: `Start time out of range "${trimmed}"`,
    };
  }
  return {
    ok: true,
    startplanned: `${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}`,
  };
};

export interface StarterImportDefaults {
  defaultCat?: string;
  defaultStartPlanned?: string;
  defaultGroup?: string;
}

const resolveDefaultClockStr = (
  raw: unknown,
  timeZone: string,
): string | undefined => {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    const plain = normalizeStartPlanned(trimmed);
    if ("startplanned" in plain && plain.startplanned) {
      return plain.startplanned;
    }
    try {
      if (trimmed.includes("[")) {
        const zdt = Temporal.ZonedDateTime.from(trimmed).withTimeZone(
          timeZone,
        );
        return `${pad2(zdt.hour)}:${pad2(zdt.minute)}:${pad2(zdt.second)}`;
      }
      if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(trimmed)) {
        const zdt = Temporal.Instant.from(trimmed).toZonedDateTimeISO(
          timeZone,
        );
        return `${pad2(zdt.hour)}:${pad2(zdt.minute)}:${pad2(zdt.second)}`;
      }
      const pdt = Temporal.PlainDateTime.from(trimmed.replace(" ", "T"));
      return `${pad2(pdt.hour)}:${pad2(pdt.minute)}:${pad2(pdt.second)}`;
    } catch {
      return undefined;
    }
  }
  try {
    if (raw instanceof Temporal.ZonedDateTime) {
      const zdt = raw.withTimeZone(timeZone);
      return `${pad2(zdt.hour)}:${pad2(zdt.minute)}:${pad2(zdt.second)}`;
    }
    if (typeof raw === "object") {
      const like = raw as Temporal.ZonedDateTimeLike;
      const zdt = Temporal.ZonedDateTime.from({
        ...like,
        timeZone: like.timeZone ?? timeZone,
      }).withTimeZone(timeZone);
      return `${pad2(zdt.hour)}:${pad2(zdt.minute)}:${pad2(zdt.second)}`;
    }
  } catch {
    return undefined;
  }
  return undefined;
};

export const raceStarterImportDefaults = (
  race?: Partial<
    Pick<
      Race,
      "competition" | "startType" | "runs" | "categories" | "groups" | "active"
    >
  > | null,
): StarterImportDefaults => {
  if (!race) return {};
  const defaults: StarterImportDefaults = {};

  if (race.competition === "ideal") {
    defaults.defaultCat = race.categories?.[0]?.name?.trim() || "Idealtid";
  }

  if (race.competition === "ideal" || race.startType === "mass") {
    const timeZone = race.active?.timeZone || "Europe/Oslo";
    const fromRun = resolveDefaultClockStr(race.runs?.[0]?.start, timeZone);
    const fromActive = resolveDefaultClockStr(race.active?.from, timeZone);
    const defaultStartPlanned = fromRun ?? fromActive;
    if (defaultStartPlanned) {
      defaults.defaultStartPlanned = defaultStartPlanned;
    }
    if (race.groups?.length === 1 && race.groups[0].name?.trim()) {
      defaults.defaultGroup = race.groups[0].name.trim();
    }
  }

  return defaults;
};

export const normalizeGender = (
  raw: unknown,
): { ok: true; gender: string } | { ok: false; error: string } => {
  if (raw === undefined || raw === null) {
    return { ok: true, gender: "" };
  }
  const norm = strVal(raw).trim().toLowerCase();
  switch (norm) {
    case "":
      return { ok: true, gender: "" };
    case "f":
    case "k":
    case "w":
    case "female":
      return { ok: true, gender: "f" };
    case "m":
    case "male":
      return { ok: true, gender: "m" };
    case "x":
    case "open":
    case "mixed":
    case "alle":
      return { ok: true, gender: "x" };
    default:
      return { ok: false, error: `Invalid gender "${norm}"` };
  }
};

export const normalizeStarterStatus = (
  raw: unknown,
):
  | { ok: true; status: StarterStatusFlag | undefined }
  | { ok: false; error: string } => {
  if (raw === undefined || raw === null) {
    return { ok: true, status: undefined };
  }
  const norm = strVal(raw).trim().toUpperCase();
  switch (norm) {
    case "":
      return { ok: true, status: undefined };
    case "COM":
    case "FIN":
      return { ok: true, status: "FIN" };
    case "DNS":
    case "DNF":
    case "DSQ":
    case "LPD":
      return { ok: true, status: norm };
    default:
      return {
        ok: false,
        error: `Invalid status "${norm}" (expected DNS, DNF, DSQ, LPD, or FIN)`,
      };
  }
};

export const splitStarterName = (
  gnRaw: unknown,
  fnRaw: unknown,
  nameRaw: unknown,
): { ok: true; gn: string; fn: string } | { ok: false; error: string } => {
  let gn = strVal(gnRaw).trim();
  let fn = strVal(fnRaw).trim();
  const fullName = strVal(nameRaw).trim();
  if (!gn && !fn && fullName) {
    const match = /^(.*\S)\s+(\S+)$/.exec(fullName);
    if (match) {
      gn = match[1].trim();
      fn = match[2].trim();
    } else {
      gn = fullName;
      fn = "";
    }
  }
  if (!gn && !fn) {
    return {
      ok: false,
      error: "Athlete name (gn/fn or name) is required",
    };
  }
  return { ok: true, gn, fn };
};

export const normalizeTagList = (
  raw: Pick<StarterInput, "emiTag" | "emitag" | "tag" | "tag1" | "tag2" | "tags">,
): string[] => {
  const seen = new Set<string>();
  const pushTag = (val: unknown) => {
    const s = strVal(val).trim();
    if (s && !seen.has(s)) {
      seen.add(s);
    }
  };
  pushTag(raw.emiTag);
  pushTag(raw.emitag);
  pushTag(raw.tag);
  pushTag(raw.tag1);
  pushTag(raw.tag2);
  if (Array.isArray(raw.tags)) {
    for (const item of raw.tags) {
      pushTag(item);
    }
  } else if (typeof raw.tags === "string") {
    for (const part of raw.tags.split(/[,;|]/)) {
      pushTag(part);
    }
  }
  return [...seen];
};

export const normalizeStarterInput = (
  raw: StarterInput,
  index?: number,
  defaults?: StarterImportDefaults,
):
  | { ok: true; value: NormalizedStarterFields }
  | { ok: false; error: string } => {
  const prefix = index !== undefined ? `Row ${index + 1}: ` : "";
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: `${prefix}Athlete entry must be an object` };
  }

  const nameRes = splitStarterName(
    raw.gn ?? raw.firstName,
    raw.fn ?? raw.lastName,
    raw.name,
  );
  if ("error" in nameRes) {
    return { ok: false, error: `${prefix}${nameRes.error}` };
  }

  const bibRes = parseBibValue(raw.bib);
  if ("error" in bibRes) {
    return { ok: false, error: `${prefix}${bibRes.error}` };
  }

  const startCandidate = raw.startplanned !== undefined
    ? raw.startplanned
    : raw.startTime !== undefined
    ? raw.startTime
    : typeof raw.start === "string"
    ? raw.start
    : undefined;
  const startRes = normalizeStartPlanned(startCandidate);
  if ("error" in startRes) {
    return { ok: false, error: `${prefix}${startRes.error}` };
  }

  const genderRes = normalizeGender(raw.gender);
  if ("error" in genderRes) {
    return { ok: false, error: `${prefix}${genderRes.error}` };
  }

  const statusRes = normalizeStarterStatus(raw.status);
  if ("error" in statusRes) {
    return { ok: false, error: `${prefix}${statusRes.error}` };
  }

  let year: number | undefined;
  if (raw.year !== undefined && raw.year !== null) {
    const yearStr = strVal(raw.year).trim();
    if (yearStr !== "") {
      if (!/^\d+$/.test(yearStr)) {
        return { ok: false, error: `${prefix}Invalid birth year "${yearStr}"` };
      }
      const parsedYear = Number(yearStr);
      if (!Number.isSafeInteger(parsedYear) || parsedYear < 1850 || parsedYear > 2100) {
        return { ok: false, error: `${prefix}Birth year out of range "${yearStr}"` };
      }
      year = parsedYear;
    }
  }

  const born = strVal(raw.born).trim();
  if (year === undefined && /^\d{4}$/.test(born)) {
    const bornYear = Number(born);
    if (bornYear >= 1850 && bornYear <= 2100) {
      year = bornYear;
    }
  }

  const cat = strVal(raw.cat ?? raw.class).trim() ||
    defaults?.defaultCat?.trim() ||
    "";
  const club = strVal(raw.club).trim();
  const team = strVal(raw.team).trim();
  const group = strVal(raw.group ?? raw.course).trim() ||
    defaults?.defaultGroup?.trim() ||
    "";
  const country = strVal(raw.country).trim();
  const tags = normalizeTagList(raw);

  let startplanned = startRes.startplanned;
  if (!startplanned && defaults?.defaultStartPlanned?.trim()) {
    const defStart = normalizeStartPlanned(defaults.defaultStartPlanned);
    startplanned = "startplanned" in defStart
      ? defStart.startplanned
      : defaults.defaultStartPlanned.trim();
  }

  const value: NormalizedStarterFields = {
    gn: nameRes.gn,
    fn: nameRes.fn,
    gender: genderRes.gender,
    startplanned,
    cat,
    tags,
  };

  if (bibRes.bib !== undefined) value.bib = bibRes.bib;
  if (club) value.club = club;
  if (team) value.team = team;
  if (born) value.born = born;
  if (country) value.country = country;
  if (group) value.group = group;
  if (year !== undefined) value.year = year;
  if (statusRes.status !== undefined) value.status = statusRes.status;
  if (tags.length > 0) value.tag1 = tags[0];
  if (tags.length > 1) value.tag2 = tags[1];

  return { ok: true, value };
};

const mapCsvHeaderToField = (header: string): keyof StarterInput | null => {
  const norm = header.trim().toLowerCase().replace(/[\s_-]+/g, "");
  switch (norm) {
    case "bib":
    case "startnr":
    case "startno":
    case "nr":
    case "no":
    case "startnummer":
      return "bib";
    case "gn":
    case "firstname":
    case "fornavn":
    case "givenname":
      return "gn";
    case "fn":
    case "lastname":
    case "etternavn":
    case "surname":
    case "familyname":
      return "fn";
    case "name":
    case "navn":
    case "fullname":
      return "name";
    case "startplanned":
    case "start":
    case "starttime":
    case "starttid":
      return "startplanned";
    case "cat":
    case "class":
    case "klasse":
    case "category":
      return "cat";
    case "group":
    case "course":
    case "distanse":
    case "distance":
    case "pulje":
    case "heat":
      return "group";
    case "club":
    case "klubb":
      return "club";
    case "team":
    case "lag":
    case "lagnavn":
      return "team";
    case "gender":
    case "kjonn":
    case "kjønn":
    case "sex":
      return "gender";
    case "country":
    case "nation":
    case "land":
      return "country";
    case "born":
      return "born";
    case "year":
    case "fodt":
    case "født":
    case "yob":
      return "year";
    case "emitag":
    case "emitagid":
    case "tag":
    case "chip":
    case "brikke":
    case "chipno":
      return "emiTag";
    case "tag1":
    case "chip1":
      return "tag1";
    case "tag2":
    case "chip2":
      return "tag2";
    case "tags":
      return "tags";
    case "status":
      return "status";
    default:
      return null;
  }
};

const detectCsvDelimiter = (rawText: string): "," | ";" | "\t" => {
  const text = rawText
    .replace(/^\uFEFF/, "")
    .replace(/^(?:[ \t]*\r?\n|[ \t]*\r)+/, "");
  let inQuotes = false;
  let commaCount = 0;
  let semiCount = 0;
  let tabCount = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      if (inQuotes && text[i + 1] === '"') {
        i++;
        continue;
      }
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && (ch === "\n" || ch === "\r")) {
      break;
    }
    if (!inQuotes) {
      switch (ch) {
        case ",":
          commaCount++;
          break;
        case ";":
          semiCount++;
          break;
        case "\t":
          tabCount++;
          break;
      }
    }
  }
  if (tabCount > semiCount && tabCount > commaCount) return "\t";
  if (semiCount > commaCount && semiCount >= tabCount) return ";";
  return ",";
};

const parseRfc4180Rows = (
  text: string,
  delimiter: "," | ";" | "\t",
): { ok: true; rows: string[][] } | { ok: false; error: string } => {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let atFieldStart = true;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (atFieldStart && ch === '"') {
      inQuotes = true;
      atFieldStart = false;
      continue;
    }

    if (ch === delimiter) {
      row.push(field);
      field = "";
      atFieldStart = true;
      continue;
    }

    if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") {
        i++;
      }
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      atFieldStart = true;
      continue;
    }

    field += ch;
    atFieldStart = false;
  }

  if (inQuotes) {
    return { ok: false, error: "Unterminated quoted field in CSV" };
  }

  if (!atFieldStart || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return { ok: true, rows };
};

const parseCsvStartlist = (rawText: string): ParsedImportResult => {
  const cleaned = rawText.replace(/^\uFEFF/, "");
  if (!cleaned.trim()) {
    return { ok: true, starters: [], errors: [] };
  }
  const delimiter = detectCsvDelimiter(cleaned);
  const parsedRows = parseRfc4180Rows(cleaned, delimiter);
  if ("error" in parsedRows) {
    return { ok: false, starters: [], errors: [parsedRows.error] };
  }

  const nonEmptyRows = parsedRows.rows.filter((r) =>
    r.some((cell) => cell.trim() !== "")
  );
  if (nonEmptyRows.length === 0) {
    return { ok: true, starters: [], errors: [] };
  }

  const headers = nonEmptyRows[0].map((h) => mapCsvHeaderToField(h));
  if (!headers.some((h) => h !== null)) {
    return {
      ok: false,
      starters: [],
      errors: [
        "CSV header must contain at least one recognized column (e.g. bib, gn, fn, name, cat, club, startplanned, emiTag)",
      ],
    };
  }

  const starters: StarterInput[] = [];
  for (let rIdx = 1; rIdx < nonEmptyRows.length; rIdx++) {
    const cells = nonEmptyRows[rIdx];
    const item: StarterInput = {};
    for (let cIdx = 0; cIdx < headers.length; cIdx++) {
      const field = headers[cIdx];
      if (!field) continue;
      const val = (cells[cIdx] ?? "").trim();
      if (val === "") continue;
      (item as Record<string, unknown>)[field] = val;
    }
    starters.push(item);
  }

  return { ok: true, starters, errors: [] };
};

const extractJsonStarterArray = (parsed: unknown): unknown[] | null => {
  if (Array.isArray(parsed)) return parsed;
  if (!parsed || typeof parsed !== "object") return null;
  const obj = parsed as Record<string, unknown>;
  if (Array.isArray(obj.athletes)) return obj.athletes;
  if (Array.isArray(obj.starters)) return obj.starters;
  return null;
};

const parseJsonStartlist = (rawText: string): ParsedImportResult => {
  const cleaned = rawText.replace(/^\uFEFF/, "").trim();
  if (!cleaned) {
    return { ok: true, starters: [], errors: [] };
  }

  let parsed: unknown;
  let jsonErr: unknown = null;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    jsonErr = err;
  }

  if (jsonErr !== null) {
    const lines = cleaned.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length > 0) {
      const ndjsonStarters: StarterInput[] = [];
      let allPlainObjects = true;
      for (const line of lines) {
        try {
          const row = JSON.parse(line);
          if (!row || typeof row !== "object" || Array.isArray(row)) {
            allPlainObjects = false;
            break;
          }
          ndjsonStarters.push(row as StarterInput);
        } catch {
          allPlainObjects = false;
          break;
        }
      }
      if (allPlainObjects) {
        return { ok: true, starters: ndjsonStarters, errors: [] };
      }
    }
    const msg = jsonErr instanceof Error ? jsonErr.message : "Invalid JSON";
    return { ok: false, starters: [], errors: [`Invalid JSON: ${msg}`] };
  }

  const list = extractJsonStarterArray(parsed);
  if (!list) {
    return {
      ok: false,
      starters: [],
      errors: [
        "JSON must be an array or an object with an athletes or starters array",
      ],
    };
  }

  const errors: string[] = [];
  const starters: StarterInput[] = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      errors.push(`Row ${i + 1}: expected an athlete object`);
      continue;
    }
    starters.push(item as StarterInput);
  }

  return {
    ok: errors.length === 0,
    starters: errors.length === 0 ? starters : [],
    errors,
  };
};

export const parseStartlistText = (
  format: "csv" | "json",
  text: string,
): ParsedImportResult => {
  switch (format) {
    case "csv":
      return parseCsvStartlist(text);
    case "json":
      return parseJsonStartlist(text);
    default:
      return {
        ok: false,
        starters: [],
        errors: [`Unsupported import format "${String(format)}"`],
      };
  }
};

type ConflictCandidate = {
  id?: string;
  bib?: number;
  gn: string;
  fn: string;
  cat: string;
  club?: string;
  team?: string;
  born?: string;
  gender?: string;
  country?: string;
  group?: string;
  startplanned?: string;
  status?: StarterStatusFlag;
  year?: number;
  tags?: string[];
  tag1?: string;
  tag2?: string;
};

const canonicalTags = (entry: ConflictCandidate): string[] => {
  const seen = new Set<string>();
  if (Array.isArray(entry.tags)) {
    for (const t of entry.tags) {
      const s = String(t).trim();
      if (s) seen.add(s);
    }
  }
  if (seen.size === 0) {
    if (entry.tag1?.trim()) seen.add(entry.tag1.trim());
    if (entry.tag2?.trim()) seen.add(entry.tag2.trim());
  }
  return [...seen].sort();
};

const normStr = (v: string | undefined | null): string => (v ?? "").trim();

export const areStartersIdentical = (
  a: ConflictCandidate,
  b: ConflictCandidate,
): boolean => {
  if ((a.bib ?? undefined) !== (b.bib ?? undefined)) return false;
  if (normStr(a.gn) !== normStr(b.gn)) return false;
  if (normStr(a.fn) !== normStr(b.fn)) return false;
  if (normStr(a.cat) !== normStr(b.cat)) return false;
  if (normStr(a.club) !== normStr(b.club)) return false;
  if (normStr(a.team) !== normStr(b.team)) return false;
  if (normStr(a.born) !== normStr(b.born)) return false;
  if (normStr(a.gender).toLowerCase() !== normStr(b.gender).toLowerCase()) {
    return false;
  }
  if (normStr(a.country).toUpperCase() !== normStr(b.country).toUpperCase()) {
    return false;
  }
  if (normStr(a.group) !== normStr(b.group)) return false;
  if (normStr(a.startplanned) !== normStr(b.startplanned)) return false;
  if ((a.status ?? "") !== (b.status ?? "")) return false;
  if ((a.year ?? undefined) !== (b.year ?? undefined)) return false;

  const tagsA = canonicalTags(a);
  const tagsB = canonicalTags(b);
  if (tagsA.length !== tagsB.length) return false;
  for (let i = 0; i < tagsA.length; i++) {
    if (tagsA[i] !== tagsB[i]) return false;
  }
  return true;
};

export type ReconciledRowStatus = "new" | "unchanged" | "conflict";

export interface ReconcileImportResult {
  toInsert: NormalizedStarterFields[];
  unchanged: NormalizedStarterFields[];
  conflicts: DuplicateBibConflict[];
  rowStatuses: ReconciledRowStatus[];
}

/**
 * Reconciles incoming normalized starters against the existing roster and
 * within the same batch. Identical entries (same bib & identical fields, or
 * identical bib-less entries) are accepted as `unchanged` (no conflict);
 * differing entries sharing a bib are reported as `conflicts`.
 */
export const reconcileIncomingStarters = (
  existing: Starter[],
  incoming: NormalizedStarterFields[],
): ReconcileImportResult => {
  const existingByBib = new Map<number, Starter>();
  const existingNoBib: Starter[] = [];
  for (const s of existing) {
    if (s.bib === undefined || s.bib === null) {
      existingNoBib.push(s);
    } else if (!existingByBib.has(s.bib)) {
      existingByBib.set(s.bib, s);
    }
  }

  const batchByBib = new Map<number, NormalizedStarterFields>();
  const batchNoBib: NormalizedStarterFields[] = [];
  const toInsert: NormalizedStarterFields[] = [];
  const unchanged: NormalizedStarterFields[] = [];
  const conflicts: DuplicateBibConflict[] = [];
  const rowStatuses: ReconciledRowStatus[] = [];

  for (const item of incoming) {
    if (item.bib !== undefined && item.bib !== null) {
      const bib = item.bib;
      const existingMatch = existingByBib.get(bib);
      if (existingMatch) {
        if (areStartersIdentical(existingMatch, item)) {
          unchanged.push(item);
          rowStatuses.push("unchanged");
        } else {
          conflicts.push({
            bib,
            source: "existing",
            existing: toDuplicateBibEntry(existingMatch, bib),
            incoming: toDuplicateBibEntry(item, bib),
          });
          rowStatuses.push("conflict");
        }
        continue;
      }

      const batchMatch = batchByBib.get(bib);
      if (batchMatch) {
        if (areStartersIdentical(batchMatch, item)) {
          unchanged.push(item);
          rowStatuses.push("unchanged");
        } else {
          conflicts.push({
            bib,
            source: "batch",
            existing: toDuplicateBibEntry(batchMatch, bib),
            incoming: toDuplicateBibEntry(item, bib),
          });
          rowStatuses.push("conflict");
        }
        continue;
      }

      batchByBib.set(bib, item);
      toInsert.push(item);
      rowStatuses.push("new");
    } else {
      if (
        existingNoBib.some((ex) => areStartersIdentical(ex, item)) ||
        batchNoBib.some((b) => areStartersIdentical(b, item))
      ) {
        unchanged.push(item);
        rowStatuses.push("unchanged");
        continue;
      }
      batchNoBib.push(item);
      toInsert.push(item);
      rowStatuses.push("new");
    }
  }

  return { toInsert, unchanged, conflicts, rowStatuses };
};

const toDuplicateBibEntry = (
  entry: ConflictCandidate,
  bib: number,
): DuplicateBibEntry => {
  const emiTag = entry.tag1?.trim() ||
    (Array.isArray(entry.tags) && entry.tags.length > 0
      ? String(entry.tags[0]).trim()
      : "");
  return {
    ...(entry.id ? { id: entry.id } : {}),
    bib,
    gn: entry.gn,
    fn: entry.fn,
    cat: entry.cat,
    ...(entry.club ? { club: entry.club } : {}),
    ...(entry.startplanned ? { startplanned: entry.startplanned } : {}),
    ...(emiTag ? { emiTag } : {}),
  };
};

export const findDuplicateBibConflicts = (
  existing: Starter[],
  incoming: ConflictCandidate[],
  excludeId?: string,
): DuplicateBibConflict[] => {
  const existingByBib = new Map<number, Starter>();
  for (const s of existing) {
    if (excludeId !== undefined && s.id === excludeId) continue;
    if (s.bib === undefined || s.bib === null) continue;
    if (!existingByBib.has(s.bib)) {
      existingByBib.set(s.bib, s);
    }
  }

  const batchByBib = new Map<number, ConflictCandidate>();
  const conflicts: DuplicateBibConflict[] = [];

  for (const item of incoming) {
    if (item.bib === undefined || item.bib === null) continue;
    const bib = item.bib;
    const existingMatch = existingByBib.get(bib);
    if (existingMatch) {
      conflicts.push({
        bib,
        source: "existing",
        existing: toDuplicateBibEntry(existingMatch, bib),
        incoming: toDuplicateBibEntry(item, bib),
      });
      continue;
    }
    const batchMatch = batchByBib.get(bib);
    if (batchMatch) {
      conflicts.push({
        bib,
        source: "batch",
        existing: toDuplicateBibEntry(batchMatch, bib),
        incoming: toDuplicateBibEntry(item, bib),
      });
      continue;
    }
    batchByBib.set(bib, item);
  }

  return conflicts;
};
