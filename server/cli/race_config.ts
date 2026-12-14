#!/usr/bin/env node
import "../helpers/temporal_polyfill.ts";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { stringify } from "../helpers/json.ts";
import {
  publishRaceSnapshots,
  type R2BucketLike,
  type R2PutOptions,
} from "../storage/r2_snapshots.ts";
import { SqliteStorage } from "../storage/sqlite.ts";
import type { StorageBackend } from "../storage/types.ts";
import type { Race } from "../types.ts";

export const DEFAULT_RESOLUTION_MS = 100;

export interface ConfigFieldSchema {
  path: string;
  type: string;
  default?: string;
  description: string;
}

export const RACE_CONFIG_SCHEMA: readonly ConfigFieldSchema[] = [
  { path: "name", type: "string", description: "Race display title" },
  {
    path: "timing.resolutionMs",
    type: "integer (1..60000) | null",
    default: "100 (0.1s)",
    description:
      "Public display & tie-ranking time resolution in ms (also accepts 1s, 0.1s, 1ms, default via --set/--resolution)",
  },
  { path: "fis.codex", type: "string | null", description: "FIS competition codex number" },
  { path: "fis.discipline", type: "string | null", description: "Discipline (e.g. Interval Start, Sprint)" },
  { path: "fis.technique", type: "string | null", description: "Technique (C, F, P)" },
  { path: "fis.hd", type: "number | null", description: "Height Difference (m)" },
  { path: "fis.mc", type: "number | null", description: "Maximum Climb (m)" },
  { path: "fis.tc", type: "number | null", description: "Total Climb (m)" },
  { path: "fis.airTemp", type: "string | null", description: "Air temperature (e.g. -4 °C)" },
  { path: "fis.snowTemp", type: "string | null", description: "Snow temperature (e.g. -6 °C)" },
  { path: "fis.td", type: "string | null", description: "Technical Delegate name" },
  { path: "fis.tdNation", type: "string | null", description: "Technical Delegate nation (e.g. NOR)" },
  { path: "fis.chiefOfResults", type: "string | null", description: "Chief of Results / Race Secretary name" },
  { path: "fis.official", type: "boolean | null", description: "Official results flag (false shows Unofficial on PDF)" },
  { path: "active.from", type: "string (ISO ZDT)", description: "Race start window timestamp" },
  { path: "active.until", type: "string (ISO ZDT)", description: "Race end window timestamp" },
  { path: "active.timeZone", type: "string (IANA)", description: "Race timezone (e.g. Europe/Oslo)" },
  { path: "where", type: "object", description: "Venue & location metadata ({ venue: { id?, name } })" },
  { path: "orgs", type: "array", description: "Organizing clubs ([{ id?, name, country, ... }])" },
  { path: "eqEventId", type: "number | null", description: "External EQ Timing event ID" },
  { path: "dbUrl", type: "string | null", description: "Optional per-race DB/snapshot pointer" },
  { path: "timers", type: "array", description: "Timing stations / Emit serial definitions" },
  { path: "groups", type: "array", description: "Courses / distances / station split rules" },
  { path: "categories", type: "array", description: "Classes / age groups" },
  { path: "events", type: "array | null", description: "Legacy race group definitions" },
  { path: "tracks", type: "array | null", description: "Track definitions" },
];

const ALLOWED_TOP_KEYS = new Set([
  "name",
  "eqEventId",
  "dbUrl",
  "where",
  "orgs",
  "active",
  "timing",
  "fis",
  "timers",
  "events",
  "tracks",
  "groups",
  "categories",
]);

const ALLOWED_TIMING_KEYS = new Set(["resolutionMs"]);

const ALLOWED_FIS_KEYS = new Set([
  "codex",
  "discipline",
  "technique",
  "hd",
  "mc",
  "tc",
  "airTemp",
  "snowTemp",
  "td",
  "tdNation",
  "chiefOfResults",
  "official",
]);

const ALLOWED_ACTIVE_KEYS = new Set(["from", "until", "timeZone"]);

export const HELP = `Usage: nt race config <raceId> [options]
       nt race config --schema [--json]

Inspect or update per-race configuration using JSON merge patches (RFC 7396) or
dot-path assignments. Raw archives, signal chunks, and Debug always retain full precision.

Options:
  --json                 Output pure JSON to stdout (pipeable to jq)
  --schema               Print available editable config keys & types (no <raceId> needed)
  --get <path>           Read a specific field (e.g. timing.resolutionMs, fis, active.timeZone)
  --set <json|k=v|->     Deep-merge a JSON object patch, set dot-path key=value, or "-" for stdin
                         (repeatable; set a key to null to delete/reset it)
  --file <path.json>     Read a JSON merge patch from a file
  --resolution <val>     Shorthand for timing.resolutionMs (1s, 0.1s, 0.01s, 1ms, or "default")
  --resolution-ms <ms>   Alias for --resolution
  --sqlite <path>        Local SQLite DB path (default: server/t0.db)
  --remote               Also sync updated race metadata to remote D1 + remote R2 meta.json
  --d1 <name>            Cloudflare D1 database name for --remote (default: nanotime)
  --bucket <name>        Cloudflare R2 bucket name for --remote (default: nanotime)
  --jurisdiction <j>     Cloudflare R2 jurisdiction for --remote (default: eu)
  --dry-run              Preview changes without writing to SQLite, D1, or R2
  -h, --help             Show this help

Examples:
  nt race config --schema
  nt race config 01m9kc47jfktztms0x6rgpv8h7 --json
  nt race config 01m9kc47jfktztms0x6rgpv8h7 --get timing.resolutionMs
  nt race config 01m9kc47jfktztms0x6rgpv8h7 --set '{"timing":{"resolutionMs":1000},"fis":{"td":"Ola Nordmann"}}' --remote
  nt race config 01m9kc47jfktztms0x6rgpv8h7 --set timing.resolutionMs=1s --set fis.official=true --remote
  echo '{"timing":{"resolutionMs":null}}' | nt race config 01m9kc47jfktztms0x6rgpv8h7 --set - --remote
  nt race config 01m9kc47jfktztms0x6rgpv8h7 --resolution 1s --remote
`;

export interface RaceConfigOpts {
  raceId: string;
  /** `undefined` = not specified; `null` = reset to default; `number` = explicit ms. */
  resolutionMs?: number | null;
  json: boolean;
  schema: boolean;
  getPath?: string;
  setArgs: string[];
  patchFile?: string;
  sqlite: string;
  remote: boolean;
  d1: string;
  bucket: string;
  jurisdiction: string;
  dryRun: boolean;
  help: boolean;
}

export const parseResolutionValue = (raw: string): number | null => {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) {
    throw new Error("Empty resolution value");
  }
  if (trimmed === "default" || trimmed === "reset" || trimmed === "none" || trimmed === "null") {
    return null;
  }

  let ms: number;
  if (trimmed.endsWith("ms")) {
    const n = Number(trimmed.slice(0, -2));
    if (!Number.isFinite(n)) {
      throw new Error(`Invalid resolution value: ${raw}`);
    }
    ms = n;
  } else if (trimmed.endsWith("s")) {
    const n = Number(trimmed.slice(0, -1));
    if (!Number.isFinite(n)) {
      throw new Error(`Invalid resolution value: ${raw}`);
    }
    ms = Math.round(n * 1000);
  } else {
    const n = Number(trimmed);
    if (!Number.isFinite(n)) {
      throw new Error(
        `Invalid resolution value: "${raw}". Use e.g. 1s, 0.1s, 0.01s, 1ms, or 1000.`,
      );
    }
    ms = n;
  }

  if (!Number.isInteger(ms) || ms < 1 || ms > 60_000) {
    throw new Error(
      `Resolution must be an integer between 1ms and 60000ms (got "${raw}" -> ${ms}ms).`,
    );
  }
  return ms;
};

export const formatResolutionLabel = (resolutionMs?: number): string => {
  const eff = typeof resolutionMs === "number" && Number.isFinite(resolutionMs) && resolutionMs >= 1
    ? Math.floor(resolutionMs)
    : DEFAULT_RESOLUTION_MS;
  const secStr = eff >= 1000 && eff % 1000 === 0
    ? `${eff / 1000}s`
    : eff >= 10
    ? `${eff / 1000}s`
    : `${eff}ms`;
  const suffix = resolutionMs === undefined ? " (default)" : "";
  return `${eff}ms (${secStr})${suffix}`;
};

export const parseRaceConfigArgs = (argv: string[]): RaceConfigOpts => {
  const opts: RaceConfigOpts = {
    raceId: "",
    json: false,
    schema: false,
    setArgs: [],
    sqlite: "server/t0.db",
    remote: false,
    d1: "nanotime",
    bucket: "nanotime",
    jurisdiction: "eu",
    dryRun: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") {
      opts.help = true;
      return opts;
    } else if (a === "--json") {
      opts.json = true;
    } else if (a === "--schema" || a === "--keys") {
      opts.schema = true;
    } else if (a === "--get") {
      const val = argv[++i];
      if (!val) throw new Error("Missing value for --get");
      opts.getPath = val.trim();
    } else if (a === "--set") {
      const val = argv[++i];
      if (val === undefined) throw new Error("Missing value for --set");
      opts.setArgs.push(val);
    } else if (a === "--file") {
      const val = argv[++i];
      if (!val) throw new Error("Missing value for --file");
      opts.patchFile = val;
    } else if (a === "--resolution" || a === "--resolution-ms") {
      const val = argv[++i];
      if (val === undefined) {
        throw new Error(`Missing value for ${a}`);
      }
      opts.resolutionMs = parseResolutionValue(val);
    } else if (a === "--race") {
      const val = argv[++i];
      if (!val) throw new Error("Missing value for --race");
      opts.raceId = val.trim();
    } else if (a === "--sqlite") {
      const val = argv[++i];
      if (!val) throw new Error("Missing value for --sqlite");
      opts.sqlite = val;
    } else if (a === "--d1") {
      const val = argv[++i];
      if (!val) throw new Error("Missing value for --d1");
      opts.d1 = val;
    } else if (a === "--bucket") {
      const val = argv[++i];
      if (!val) throw new Error("Missing value for --bucket");
      opts.bucket = val;
    } else if (a === "--jurisdiction") {
      opts.jurisdiction = argv[++i] ?? "";
    } else if (a === "--remote") {
      opts.remote = true;
    } else if (a === "--dry-run") {
      opts.dryRun = true;
    } else if (!a.startsWith("-") && !opts.raceId) {
      opts.raceId = a.trim();
    } else {
      throw new Error(`Unknown option: ${a}`);
    }
  }

  if (opts.schema) {
    return opts;
  }

  if (!opts.raceId) {
    throw new Error(
      "Missing <raceId>. Usage: nt race config <raceId> [--json] [--get <path>] [--set <json|k=v>] [--remote] (or --schema)",
    );
  }
  if (!/^[a-zA-Z0-9_-]+$/.test(opts.raceId)) {
    throw new Error(`Invalid race ID: ${opts.raceId}`);
  }
  return opts;
};

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const parseDotPathValue = (path: string, raw: string): unknown => {
  if (path === "timing.resolutionMs") {
    return parseResolutionValue(raw);
  }
  const trimmed = raw.trim();
  if (trimmed === "null") return null;
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (
    trimmed.startsWith("{") ||
    trimmed.startsWith("[") ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      throw new Error(`Invalid JSON value for ${path}: ${raw}`);
    }
  }
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    const n = Number(trimmed);
    if (Number.isFinite(n)) return n;
  }
  return raw;
};

const setNested = (
  target: Record<string, unknown>,
  path: string,
  value: unknown,
): void => {
  const parts = path.split(".").map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) {
    throw new Error(`Invalid config path: "${path}"`);
  }
  let cur: Record<string, unknown> = target;
  for (let i = 0; i < parts.length - 1; i++) {
    const k = parts[i];
    if (k === "__proto__" || k === "constructor" || k === "prototype") {
      throw new Error(`Disallowed config path segment: ${k}`);
    }
    if (!isPlainObject(cur[k])) {
      cur[k] = {};
    }
    cur = cur[k] as Record<string, unknown>;
  }
  const leaf = parts[parts.length - 1];
  if (leaf === "__proto__" || leaf === "constructor" || leaf === "prototype") {
    throw new Error(`Disallowed config path segment: ${leaf}`);
  }
  cur[leaf] = value;
};

export const getPathValue = (obj: unknown, path: string): unknown => {
  const parts = path.split(".").map((p) => p.trim()).filter(Boolean);
  let cur: unknown = obj;
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== "object") {
      return undefined;
    }
    if (Array.isArray(cur)) {
      const idx = Number(part);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) {
        return undefined;
      }
      cur = cur[idx];
    } else {
      cur = (cur as Record<string, unknown>)[part];
    }
  }
  return cur;
};

const deepMergePatch = (
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> => {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    if (v === null) {
      delete out[k];
    } else if (isPlainObject(v) && isPlainObject(out[k])) {
      const merged = deepMergePatch(out[k] as Record<string, unknown>, v);
      if (Object.keys(merged).length === 0) {
        delete out[k];
      } else {
        out[k] = merged;
      }
    } else if (isPlainObject(v)) {
      const cleaned = deepMergePatch({}, v);
      if (Object.keys(cleaned).length === 0) {
        delete out[k];
      } else {
        out[k] = cleaned;
      }
    } else {
      out[k] = v;
    }
  }
  return out;
};

export const buildPatchFromOpts = (
  opts: RaceConfigOpts,
  readStdin: () => string = () => readFileSync(0, "utf8"),
): Record<string, unknown> | null => {
  const patches: Record<string, unknown>[] = [];

  if (opts.patchFile) {
    const text = readFileSync(resolve(opts.patchFile), "utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      throw new Error(
        `Invalid JSON in ${opts.patchFile}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!isPlainObject(parsed)) {
      throw new Error(`Patch file ${opts.patchFile} must contain a JSON object`);
    }
    patches.push(parsed);
  }

  for (const raw of opts.setArgs) {
    const trimmed = raw.trim();
    if (trimmed === "-") {
      const text = readStdin().trim();
      if (!text) throw new Error("Empty JSON input from stdin for --set -");
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch (err) {
        throw new Error(
          `Invalid JSON from stdin: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (!isPlainObject(parsed)) {
        throw new Error("JSON patch from stdin must be a JSON object");
      }
      patches.push(parsed);
    } else if (trimmed.startsWith("{")) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch (err) {
        throw new Error(
          `Invalid JSON in --set: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (!isPlainObject(parsed)) {
        throw new Error("--set JSON value must be a JSON object");
      }
      patches.push(parsed);
    } else {
      const eqIdx = raw.indexOf("=");
      if (eqIdx <= 0) {
        throw new Error(
          `Invalid --set argument "${raw}". Pass a JSON object ('{"timing":{"resolutionMs":1000}}'), key=value ('timing.resolutionMs=1s'), or '-' for stdin.`,
        );
      }
      const keyPath = raw.slice(0, eqIdx).trim();
      const rawVal = raw.slice(eqIdx + 1);
      const obj: Record<string, unknown> = {};
      setNested(obj, keyPath, parseDotPathValue(keyPath, rawVal));
      patches.push(obj);
    }
  }

  if (opts.resolutionMs !== undefined) {
    patches.push({ timing: { resolutionMs: opts.resolutionMs } });
  }

  if (patches.length === 0) return null;

  let combined: Record<string, unknown> = {};
  for (const p of patches) {
    combined = mergePatchObjects(combined, p);
  }
  return combined;
};

/** Combine multiple patches while preserving explicit `null` deletions. */
const mergePatchObjects = (
  a: Record<string, unknown>,
  b: Record<string, unknown>,
): Record<string, unknown> => {
  const out: Record<string, unknown> = { ...a };
  for (const [k, v] of Object.entries(b)) {
    if (isPlainObject(v) && isPlainObject(out[k])) {
      out[k] = mergePatchObjects(out[k] as Record<string, unknown>, v);
    } else {
      out[k] = v;
    }
  }
  return out;
};

export const validateRaceConfigPatch = (
  patch: Record<string, unknown>,
  raceId: string,
): void => {
  for (const [k, v] of Object.entries(patch)) {
    if (k === "id") {
      if (v !== raceId) {
        throw new Error(`Cannot change race id (expected "${raceId}", got "${String(v)}")`);
      }
      continue;
    }
    if (k === "signalChunks") {
      throw new Error(
        `Cannot edit "signalChunks" via race config (managed by signal chunk ingest).`,
      );
    }
    if (!ALLOWED_TOP_KEYS.has(k)) {
      throw new Error(
        `Unknown race config key "${k}". Run "nt race config --schema" to see valid keys (${[...ALLOWED_TOP_KEYS].join(", ")}).`,
      );
    }

    if (k === "name" && (typeof v !== "string" || !v.trim())) {
      throw new Error(`"name" must be a non-empty string`);
    }
    if (k === "eqEventId" && v !== null && (typeof v !== "number" || !Number.isInteger(v))) {
      throw new Error(`"eqEventId" must be an integer or null`);
    }
    if (k === "dbUrl" && v !== null && typeof v !== "string") {
      throw new Error(`"dbUrl" must be a string or null`);
    }
    if (k === "timing" && v !== null) {
      if (!isPlainObject(v)) {
        throw new Error(`"timing" must be an object or null`);
      }
      for (const [tk, tv] of Object.entries(v)) {
        if (!ALLOWED_TIMING_KEYS.has(tk)) {
          throw new Error(
            `Unknown key "timing.${tk}". Valid timing keys: ${[...ALLOWED_TIMING_KEYS].join(", ")}`,
          );
        }
        if (tk === "resolutionMs" && tv !== null) {
          if (typeof tv === "string") {
            v.resolutionMs = parseResolutionValue(tv);
          } else if (
            typeof tv !== "number" ||
            !Number.isInteger(tv) ||
            tv < 1 ||
            tv > 60_000
          ) {
            throw new Error(
              `"timing.resolutionMs" must be an integer between 1 and 60000 (or null to reset)`,
            );
          }
        }
      }
    }
    if (k === "fis" && v !== null) {
      if (!isPlainObject(v)) {
        throw new Error(`"fis" must be an object or null`);
      }
      for (const [fk, fv] of Object.entries(v)) {
        if (!ALLOWED_FIS_KEYS.has(fk)) {
          throw new Error(
            `Unknown key "fis.${fk}". Valid fis keys: ${[...ALLOWED_FIS_KEYS].join(", ")}`,
          );
        }
        if (fv === null) continue;
        if (fk === "hd" || fk === "mc" || fk === "tc") {
          if (typeof fv !== "number" || !Number.isFinite(fv)) {
            throw new Error(`"fis.${fk}" must be a number or null`);
          }
        } else if (fk === "official") {
          if (typeof fv !== "boolean") {
            throw new Error(`"fis.official" must be a boolean or null`);
          }
        } else if (typeof fv !== "string") {
          throw new Error(`"fis.${fk}" must be a string or null`);
        }
      }
    }
    if (k === "active" && v !== null) {
      if (!isPlainObject(v)) {
        throw new Error(`"active" must be an object`);
      }
      for (const [ak, av] of Object.entries(v)) {
        if (!ALLOWED_ACTIVE_KEYS.has(ak)) {
          throw new Error(
            `Unknown key "active.${ak}". Valid active keys: ${[...ALLOWED_ACTIVE_KEYS].join(", ")}`,
          );
        }
        if (typeof av !== "string" || !av.trim()) {
          throw new Error(`"active.${ak}" must be a non-empty string`);
        }
      }
    }
    if (
      (k === "orgs" || k === "timers" || k === "groups" || k === "categories") &&
      !Array.isArray(v)
    ) {
      throw new Error(`"${k}" must be an array`);
    }
  }
};

export const formatSchemaText = (): string => {
  const padPath = Math.max(...RACE_CONFIG_SCHEMA.map((f) => f.path.length)) + 2;
  const padType = Math.max(...RACE_CONFIG_SCHEMA.map((f) => f.type.length)) + 2;
  const lines = [
    "Editable race config keys (use with --get <path> or --set '<json>' / --set <path>=<value>):",
    "",
    `${"PATH".padEnd(padPath)}${"TYPE".padEnd(padType)}DESCRIPTION`,
    `${"-".repeat(padPath - 2)}  ${"-".repeat(padType - 2)}  ${"-".repeat(40)}`,
  ];
  for (const f of RACE_CONFIG_SCHEMA) {
    const def = f.default ? ` [default: ${f.default}]` : "";
    lines.push(`${f.path.padEnd(padPath)}${f.type.padEnd(padType)}${f.description}${def}`);
  }
  return lines.join("\n");
};

const toPlainRaceJson = (race: Race): Record<string, unknown> =>
  JSON.parse(stringify(race)) as Record<string, unknown>;

const formatSqlString = (raw: string): string => {
  if (!raw.includes("\n") && !raw.includes("\r")) {
    return `'${raw.replace(/'/g, "''")}'`;
  }
  const parts: string[] = [];
  let buf = "";
  for (const ch of raw) {
    if (ch === "\n") {
      if (buf.length > 0) {
        parts.push(`'${buf.replace(/'/g, "''")}'`);
        buf = "";
      }
      parts.push("char(10)");
    } else if (ch === "\r") {
      if (buf.length > 0) {
        parts.push(`'${buf.replace(/'/g, "''")}'`);
        buf = "";
      }
      parts.push("char(13)");
    } else {
      buf += ch;
    }
  }
  if (buf.length > 0) {
    parts.push(`'${buf.replace(/'/g, "''")}'`);
  }
  return parts.join(" || ");
};

const createWranglerR2Bucket = (
  opts: RaceConfigOpts,
  tmpDir: string,
  log: (line: string) => void,
): R2BucketLike => ({
  async put(
    key: string,
    value: string | ArrayBuffer | ArrayBufferView | ReadableStream,
    putOpts?: R2PutOptions,
  ) {
    const text = typeof value === "string" ? value : String(value);
    const bytes = Buffer.byteLength(text, "utf8");
    const ct = putOpts?.httpMetadata?.contentType ?? "application/octet-stream";
    const cc = putOpts?.httpMetadata?.cacheControl ?? "";

    const tmpFile = join(tmpDir, key.replace(/[^\w.-]/g, "_"));
    writeFileSync(tmpFile, text, "utf8");
    const args = [
      "wrangler",
      "r2",
      "object",
      "put",
      `${opts.bucket}/${key}`,
      "--file",
      tmpFile,
      "--content-type",
      ct,
      "--remote",
    ];
    if (cc) args.push("--cache-control", cc);
    if (opts.jurisdiction) args.push("--jurisdiction", opts.jurisdiction);

    execFileSync("npx", args, { stdio: "pipe" });
    log(`[r2:rem] ${key} (${bytes} B)`);
  },
  async get() {
    return null;
  },
});

const defaultSyncRemoteD1 = (
  race: Race,
  opts: RaceConfigOpts,
  tmpDir: string,
  log: (line: string) => void,
): void => {
  const dataJson = stringify(race);
  const sql = `INSERT INTO races (id, data) VALUES (${formatSqlString(race.id)}, ${formatSqlString(dataJson)}) ON CONFLICT(id) DO UPDATE SET data = excluded.data;\n`;
  const sqlFile = join(tmpDir, `race_config_${race.id}.sql`);
  writeFileSync(sqlFile, sql, "utf8");
  execFileSync(
    "npx",
    ["wrangler", "d1", "execute", opts.d1, "--remote", "--file", sqlFile],
    { stdio: "pipe" },
  );
  log(`[d1:rem] Updated races(${race.id}) in ${opts.d1}`);
};

export interface RunRaceConfigDeps {
  storage?: StorageBackend;
  log?: (line: string) => void;
  readStdin?: () => string;
  syncRemoteD1?: (race: Race, opts: RaceConfigOpts) => Promise<void> | void;
  remoteR2Bucket?: R2BucketLike;
}

export interface RunRaceConfigResult {
  race?: Race;
  changed: boolean;
  previousResolutionMs?: number;
  nextResolutionMs?: number;
  syncedD1: boolean;
  syncedR2Keys: string[];
}

export const runRaceConfig = async (
  opts: RaceConfigOpts,
  deps: RunRaceConfigDeps = {},
): Promise<RunRaceConfigResult> => {
  const log = deps.log ?? console.log;
  const infoLog = opts.json ? () => {} : log;

  if (opts.schema) {
    if (opts.json) {
      log(JSON.stringify(RACE_CONFIG_SCHEMA, null, 2));
    } else {
      log(formatSchemaText());
    }
    return { changed: false, syncedD1: false, syncedR2Keys: [] };
  }

  const ownsStorage = !deps.storage;
  const storage = deps.storage ?? new SqliteStorage(resolve(opts.sqlite));
  const tmpDir = mkdtempSync(join(tmpdir(), "nanotime-race-config-"));

  try {
    const race = await storage.getRace(opts.raceId);
    if (!race) {
      throw new Error(`Race not found in ${opts.sqlite}: ${opts.raceId}`);
    }

    const prevRes = race.timing?.resolutionMs;
    const patch = buildPatchFromOpts(opts, deps.readStdin);

    // Inspect / --get mode
    if (!patch) {
      const plain = toPlainRaceJson(race);
      if (opts.getPath) {
        const val = getPathValue(plain, opts.getPath);
        if (opts.json) {
          log(JSON.stringify(val ?? null, null, 2));
        } else if (val === undefined) {
          log("");
        } else if (typeof val === "object" && val !== null) {
          log(JSON.stringify(val, null, 2));
        } else {
          log(String(val));
        }
      } else if (opts.json) {
        log(JSON.stringify(plain, null, 2));
      } else {
        const dateStr = String(race.active?.from ?? "").slice(0, 10) || "-";
        log(`Race:        ${race.id}`);
        log(`Name:        ${race.name}`);
        log(`Date:        ${dateStr}`);
        log(`Resolution:  ${formatResolutionLabel(prevRes)}`);
        if (race.fis && Object.keys(race.fis).length > 0) {
          log(`FIS:         ${stringify(race.fis)}`);
        }
        log(`Tip:         Pass --json for full race JSON, --get <path>, or --schema for all editable keys.`);
      }
      return {
        race,
        changed: false,
        previousResolutionMs: prevRes,
        nextResolutionMs: prevRes,
        syncedD1: false,
        syncedR2Keys: [],
      };
    }

    validateRaceConfigPatch(patch, race.id);

    const beforePlain = toPlainRaceJson(race);
    const mergedPlain = deepMergePatch(beforePlain, patch);
    // Preserve explicit null on dbUrl if requested
    if (patch.dbUrl === null) {
      delete mergedPlain.dbUrl;
    }

    const updatedRace = mergedPlain as unknown as Race;
    const nextRes = updatedRace.timing?.resolutionMs;
    const changed = JSON.stringify(beforePlain) !== JSON.stringify(mergedPlain);

    infoLog(`Race:        ${race.id} (${updatedRace.name})`);
    if (prevRes !== nextRes) {
      infoLog(`Resolution:  ${formatResolutionLabel(prevRes)} -> ${formatResolutionLabel(nextRes)}`);
    } else {
      infoLog(`Patched:     ${Object.keys(patch).join(", ")}`);
    }

    if (opts.dryRun) {
      const targets = [
        `SQLite (${opts.sqlite})`,
        ...(opts.remote
          ? [
            `D1 (${opts.d1}, remote)`,
            `R2 (${opts.bucket}/v0/race/${race.id}/meta.json, jurisdiction=${opts.jurisdiction || "default"}, remote)`,
          ]
          : []),
      ];
      infoLog(`[dry-run] Would update: ${targets.join(" + ")}`);
      if (opts.json) {
        log(
          JSON.stringify(
            {
              changed,
              dryRun: true,
              syncedD1: false,
              syncedR2Keys: [],
              race: mergedPlain,
            },
            null,
            2,
          ),
        );
      }
      return {
        race: updatedRace,
        changed,
        previousResolutionMs: prevRes,
        nextResolutionMs: nextRes,
        syncedD1: false,
        syncedR2Keys: [],
      };
    }

    await storage.saveRace(updatedRace);
    infoLog(`[sqlite] Saved race ${race.id} in ${opts.sqlite}`);

    let syncedD1 = false;
    let syncedR2Keys: string[] = [];

    if (opts.remote) {
      if (deps.syncRemoteD1) {
        await deps.syncRemoteD1(updatedRace, opts);
      } else {
        defaultSyncRemoteD1(updatedRace, opts, tmpDir, infoLog);
      }
      syncedD1 = true;

      const bucket = deps.remoteR2Bucket ??
        createWranglerR2Bucket(opts, tmpDir, infoLog);
      const pubRes = await publishRaceSnapshots(updatedRace, storage, bucket, {
        only: ["meta"],
        persistManifest: false,
      });
      syncedR2Keys = pubRes.written;
    } else {
      infoLog(
        `Note: local SQLite updated only. Pass --remote to publish to production D1 + R2 meta.json.`,
      );
    }

    if (opts.json) {
      log(
        JSON.stringify(
          {
            changed,
            dryRun: false,
            syncedD1,
            syncedR2Keys,
            race: mergedPlain,
          },
          null,
          2,
        ),
      );
    }

    return {
      race: updatedRace,
      changed,
      previousResolutionMs: prevRes,
      nextResolutionMs: nextRes,
      syncedD1,
      syncedR2Keys,
    };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
    if (ownsStorage) {
      await storage.close();
    }
  }
};

const isDirectRun = () =>
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectRun()) {
  try {
    const opts = parseRaceConfigArgs(process.argv.slice(2));
    if (opts.help) {
      console.log(HELP);
      process.exit(0);
    }
    await runRaceConfig(opts);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
