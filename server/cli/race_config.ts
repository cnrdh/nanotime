#!/usr/bin/env node
import { parseSprintConfig, validateSprintRace } from "../timing/sprint_config.ts";
import "../helpers/temporal_polyfill.ts";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  parseRunsUpdate,
} from "../api/race_setup_handler.ts";
import { stringify } from "../helpers/json.ts";
import {
  publishRaceSnapshots,
  type R2BucketLike,
} from "../storage/r2_snapshots.ts";
import { InMemoryStorage } from "../storage/memory.ts";
import { SqliteStorage } from "../storage/sqlite.ts";
import type { StorageBackend } from "../storage/types.ts";
import {
  normalizeRaceDiscipline,
  normalizeRaceSport,
  type Race,
  type SignalChunk,
} from "../types.ts";
import {
  applyEnvSelection,
  type CliEnv,
  createWranglerR2Bucket as createSharedWranglerR2Bucket,
  DEFAULT_BUCKET,
  DEFAULT_D1,
  DEFAULT_JURISDICTION,
  DEFAULT_SQLITE,
  execRemoteD1,
  matchEnvArg,
  queryRemoteD1,
  sqlString,
} from "./remote_cf.ts";

export const DEFAULT_RESOLUTION = 10;

export const VALID_RESOLUTIONS = [
  1,
  10,
  100,
  1_000,
  10_000,
  100_000,
  1_000_000,
  10_000_000,
  100_000_000,
  1_000_000_000,
] as const;

const VALID_RESOLUTION_SET = new Set<number>(VALID_RESOLUTIONS);

export interface JsonSchemaNode {
  $schema?: string;
  $id?: string;
  title?: string;
  description?: string;
  type?: string | readonly string[];
  enum?: readonly unknown[];
  default?: unknown;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  additionalProperties?: boolean;
  properties?: Record<string, JsonSchemaNode>;
  items?: JsonSchemaNode;
}

/**
 * Standard JSON Schema (Draft 2020-12) for editable `Race` configuration.
 * Single source of truth for `--schema`, `--schema --json`, and patch validation.
 */
export const RACE_CONFIG_JSON_SCHEMA: JsonSchemaNode = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://nanotime.app/schemas/race-config.schema.json",
  title: "Nanotime Race Config",
  description:
    "Editable per-race configuration patch (RFC 7396 JSON Merge Patch; null deletes optional keys).",
  type: "object",
  additionalProperties: false,
  properties: {
    name: {
      type: "string",
      minLength: 1,
      description: "Race display title",
    },
    sport: {
      type: ["string", "null"],
      minLength: 1,
      maxLength: 64,
      description: 'Optional sport (e.g. "Langrenn", "Skiskyting")',
    },
    discipline: {
      type: ["string", "null"],
      minLength: 1,
      maxLength: 64,
      description: 'Optional discipline (e.g. "Classical", "Freestyle", "Sprint")',
    },
    public: {
      type: ["boolean", "null"],
      description: "Public visibility flag (false = offline draft)",
    },
    links: {
      type: ["array", "null"],
      description: "External links displayed on the race Info view",
      items: { type: "object" },
    },
    competition: {
      type: ["string", "null"],
      enum: ["standard", "ideal", "sprint", null],
      description: 'Competition format: "standard" (fastest time) | "ideal" (Ideal-time)',
    },
    sprint: { type: ["object", "null"], description: "Sprint classes, prologue cutoffs, heat rosters and recorded gun times" },
    startType: {
      type: ["string", "null"],
      enum: ["mass", "individual", null],
      description: 'Start format: "mass" | "individual"',
    },
    runs: {
      type: ["array", "null"],
      description: "Configured run windows for multi-run / Ideal-time races",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          run: {
            type: "integer",
            minimum: 1,
            description: "1-based sequential run number",
          },
          label: {
            type: ["string", "null"],
            description: 'Optional display label (e.g. "Run 1", "Runde 1")',
          },
          start: {
            type: "string",
            minLength: 1,
            description: "Local wall-clock HH:MM[:SS] or ISO ZonedDateTime",
          },
          end: {
            type: ["string", "null"],
            description: "Optional explicit window end (HH:MM[:SS] or ISO ZDT)",
          },
          durationMinutes: {
            type: ["number", "null"],
            description: "Optional max window length in minutes from start",
          },
          minElapsedSeconds: {
            type: ["number", "null"],
            minimum: 0,
            description: "Optional per-run minimum elapsed seconds after start",
          },
        },
      },
    },
    timing: {
      type: ["object", "null"],
      description: "Timing display and tie-ranking configuration",
      additionalProperties: false,
      properties: {
        resolution: {
          type: ["integer", "null"],
          enum: [...VALID_RESOLUTIONS, null],
          default: DEFAULT_RESOLUTION,
          description:
            "Public display & tie-ranking precision as ticks/sec: 1 (1s), 10 (0.1s), 100 (0.01s), 1000 (1ms), 1e6 (1µs), 1e9 (1ns)",
        },
        minElapsedSeconds: {
          type: ["number", "null"],
          minimum: 0,
          description:
            "Minimum elapsed seconds after run/race start before a passing is valid (default: 2 for ideal, 0 for standard)",
        },
        bucketResolutionMs: {
          type: ["integer", "null"],
          minimum: 1,
          description:
            "Grouping bucket size in ms for Ideal-time races (default: 1000)",
        },
      },
    },
    fis: {
      type: ["object", "null"],
      description: "FIS competition metadata shown on official PDF headers & footers",
      additionalProperties: false,
      properties: {
        codex: { type: ["string", "null"], description: "FIS competition codex number" },
        discipline: {
          type: ["string", "null"],
          description: "Discipline (e.g. Interval Start, Sprint)",
        },
        technique: { type: ["string", "null"], description: "Technique (C, F, P)" },
        hd: { type: ["number", "null"], description: "Height Difference (m)" },
        mc: { type: ["number", "null"], description: "Maximum Climb (m)" },
        tc: { type: ["number", "null"], description: "Total Climb (m)" },
        airTemp: { type: ["string", "null"], description: "Air temperature (e.g. -4 °C)" },
        snowTemp: { type: ["string", "null"], description: "Snow temperature (e.g. -6 °C)" },
        td: { type: ["string", "null"], description: "Technical Delegate name" },
        tdNation: {
          type: ["string", "null"],
          description: "Technical Delegate nation (e.g. NOR)",
        },
        chiefOfResults: {
          type: ["string", "null"],
          description: "Chief of Results / Race Secretary name",
        },
        official: {
          type: ["boolean", "null"],
          description: "Official results flag (false marks PDF as Unofficial)",
        },
      },
    },
    active: {
      type: "object",
      description: "Active race time window & timezone",
      additionalProperties: false,
      properties: {
        from: { type: "string", minLength: 1, description: "Race start window (ISO ZDT)" },
        until: { type: "string", minLength: 1, description: "Race end window (ISO ZDT)" },
        timeZone: {
          type: "string",
          minLength: 1,
          description: "IANA timezone (e.g. Europe/Oslo)",
        },
      },
    },
    where: {
      type: "object",
      description: "Venue & location metadata ({ venue: { id?, name } })",
      additionalProperties: true,
    },
    orgs: {
      type: "array",
      description: "Organizing clubs ([{ id?, name, country, ... }])",
      items: { type: "object" },
    },
    eqEventId: {
      type: ["integer", "null"],
      description: "External EQ Timing event ID",
    },
    dbUrl: {
      type: ["string", "null"],
      description: "Optional per-race storage/snapshot pointer",
    },
    timers: {
      type: "array",
      description: "Timing stations / Emit serial definitions",
      items: { type: "object" },
    },
    groups: {
      type: "array",
      description: "Courses / distances / station split rules",
      items: { type: "object" },
    },
    categories: {
      type: "array",
      description: "Classes / age groups",
      items: { type: "object" },
    },
    events: {
      type: ["array", "null"],
      description: "Legacy race group definitions",
      items: { type: "object" },
    },
    tracks: {
      type: ["array", "null"],
      description: "Track definitions",
      items: { type: "object" },
    },
  },
};

export const HELP = `Usage: nt race config <raceId> [options]
       nt race config --schema [--json]

Inspect or update per-race configuration using JSON merge patches (RFC 7396) or
dot-path assignments. Raw archives, signal chunks, and Debug always retain full precision.

Options:
  --json                 Output pure JSON to stdout (pipeable to jq)
  --schema               Print available editable config keys & types (no <raceId> needed)
  --get <path>           Read a specific field (e.g. timing.resolution, fis, active.timeZone)
  --set <json|k=v|->     Deep-merge a JSON object patch, set dot-path key=value, or "-" for stdin
                         (repeatable; set a key to null to delete/reset it)
  --file <path.json>     Read a JSON merge patch from a file
  --resolution <val>     Shorthand for timing.resolution: 1, 10, 100, 1000, 1e6, 1e9 (or 1s, 0.1s, 1ms, 1us, 1ns, 1e-9, default)
  --env <env>            Target environment: local (default) | production
  --sqlite <path>        Local SQLite DB path (default: server/t0.db)
  --d1 <name>            Cloudflare D1 database name for production (default: nanotime)
  --bucket <name>        Cloudflare R2 bucket name for production (default: nanotime)
  --jurisdiction <j>     Cloudflare R2 jurisdiction for production (default: eu)
  --dry-run              Preview changes without writing to SQLite, D1, or R2
  -h, --help             Show this help

Examples:
  nt race config --schema
  nt race config --schema --json
  nt race config 01m9kc47jfktztms0x6rgpv8h7 --json
  nt race config 01m9kc47jfktztms0x6rgpv8h7 --env=production --get timing.resolution
  nt race config 01m9kc47jfktztms0x6rgpv8h7 --set '{"timing":{"resolution":1},"fis":{"td":"Ola Nordmann"}}' --env=production
  nt race config 01m9kc47jfktztms0x6rgpv8h7 --set timing.resolution=1e9 --set fis.official=true --env=production
  echo '{"timing":{"resolution":null}}' | nt race config 01m9kc47jfktztms0x6rgpv8h7 --set - --env=production
  nt race config 01m9kc47jfktztms0x6rgpv8h7 --resolution 1 --env=production
`;

export interface RaceConfigOpts {
  raceId: string;
  env: CliEnv;
  /** `undefined` = not specified; `null` = reset to default; `number` = ticks/sec (`1..1e9`). */
  resolution?: number | null;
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

const normalizeResolutionNumber = (n: number, raw: string | number): number => {
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(
      `Invalid resolution "${raw}". Use an integer fraction 1, 10, 100, 1000, 1e6, 1e9 (or 1s, 0.1s, 1ms, 1us, 1ns, 1e-9).`,
    );
  }
  const candidate = n < 1 ? Math.round(1 / n) : Math.round(n);
  const exact = n < 1
    ? Math.abs(1 / candidate - n) / n < 1e-9
    : Math.abs(candidate - n) < 1e-9;
  if (!exact || !VALID_RESOLUTION_SET.has(candidate)) {
    throw new Error(
      `Resolution must be a power-of-10 fraction from 1 (1s) to 1e9 (1ns) (got "${raw}").`,
    );
  }
  return candidate;
};

export const parseResolutionValue = (raw: string | number): number | null => {
  if (typeof raw === "number") {
    return normalizeResolutionNumber(raw, raw);
  }
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) {
    throw new Error("Empty resolution value");
  }
  if (trimmed === "default" || trimmed === "reset" || trimmed === "none" || trimmed === "null") {
    return null;
  }

  let ticksPerSec: number;
  if (trimmed.endsWith("ns")) {
    const n = Number(trimmed.slice(0, -2));
    if (!Number.isFinite(n) || n <= 0) throw new Error(`Invalid resolution value: ${raw}`);
    ticksPerSec = 1_000_000_000 / n;
  } else if (trimmed.endsWith("us") || trimmed.endsWith("µs")) {
    const n = Number(trimmed.slice(0, -2));
    if (!Number.isFinite(n) || n <= 0) throw new Error(`Invalid resolution value: ${raw}`);
    ticksPerSec = 1_000_000 / n;
  } else if (trimmed.endsWith("ms")) {
    const n = Number(trimmed.slice(0, -2));
    if (!Number.isFinite(n) || n <= 0) throw new Error(`Invalid resolution value: ${raw}`);
    ticksPerSec = 1_000 / n;
  } else if (trimmed.endsWith("s")) {
    const n = Number(trimmed.slice(0, -1));
    if (!Number.isFinite(n) || n <= 0) throw new Error(`Invalid resolution value: ${raw}`);
    ticksPerSec = 1 / n;
  } else {
    const n = Number(trimmed);
    if (!Number.isFinite(n) || n <= 0) {
      throw new Error(
        `Invalid resolution "${raw}". Use 1, 10, 100, 1000, 1e6, 1e9 (or 1s, 0.1s, 1ms, 1us, 1ns, 1e-9).`,
      );
    }
    return normalizeResolutionNumber(n, raw);
  }

  return normalizeResolutionNumber(ticksPerSec, raw);
};

export const formatResolutionLabel = (resolution?: number): string => {
  const eff = typeof resolution === "number" && VALID_RESOLUTION_SET.has(resolution)
    ? resolution
    : DEFAULT_RESOLUTION;
  let unit: string;
  if (eff === 1) unit = "1s";
  else if (eff < 1_000) unit = `${1 / eff}s`;
  else if (eff < 1_000_000) unit = `${1_000 / eff}ms`;
  else if (eff < 1_000_000_000) unit = `${1_000_000 / eff}µs`;
  else unit = "1ns";
  const suffix = resolution === undefined ? " (default)" : "";
  return `${eff} (${unit})${suffix}`;
};

export const parseRaceConfigArgs = (argv: string[]): RaceConfigOpts => {
  let envSel: CliEnv | undefined;
  const opts: RaceConfigOpts = {
    raceId: "",
    env: "local",
    json: false,
    schema: false,
    setArgs: [],
    sqlite: DEFAULT_SQLITE,
    remote: false,
    d1: DEFAULT_D1,
    bucket: DEFAULT_BUCKET,
    jurisdiction: DEFAULT_JURISDICTION,
    dryRun: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const envMatch = matchEnvArg(argv, i);
    if (envMatch) {
      envSel = applyEnvSelection(envSel, envMatch.env);
      i += envMatch.consumed - 1;
      continue;
    }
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
    } else if (a === "--resolution") {
      const val = argv[++i];
      if (val === undefined) {
        throw new Error(`Missing value for ${a}`);
      }
      opts.resolution = parseResolutionValue(val);
    } else if (a === "--resolution-ms") {
      const val = argv[++i];
      if (val === undefined) {
        throw new Error(`Missing value for ${a}`);
      }
      const trimmed = val.trim().toLowerCase();
      opts.resolution = trimmed === "default" || trimmed === "reset" || trimmed === "none" || trimmed === "null"
        ? null
        : parseResolutionValue(/^\d/.test(trimmed) && !/[a-zµ]$/.test(trimmed) ? `${trimmed}ms` : trimmed);
    } else if (a === "--race" || a === "--race-id") {
      const val = argv[++i];
      if (!val) throw new Error(`Missing value for ${a}`);
      opts.raceId = val.trim();
    } else if (a === "--sqlite" || a === "--sqlite-path") {
      const val = argv[++i];
      if (!val) throw new Error(`Missing value for ${a}`);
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
      envSel = applyEnvSelection(envSel, "production");
    } else if (a === "--local") {
      envSel = applyEnvSelection(envSel, "local");
    } else if (a === "--dry-run") {
      opts.dryRun = true;
    } else if (!a.startsWith("-") && !opts.raceId) {
      opts.raceId = a.trim();
    } else {
      throw new Error(`Unknown option: ${a}`);
    }
  }

  opts.env = envSel ?? "local";
  opts.remote = opts.env === "production";

  if (opts.schema) {
    return opts;
  }

  if (!opts.raceId) {
    throw new Error(
      "Missing <raceId>. Usage: nt race config <raceId> [--env=production] [--json] [--get <path>] [--set <json|k=v>] (or --schema)",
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
  if (path === "timing.resolution") {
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

  if (opts.resolution !== undefined) {
    patches.push({ timing: { resolution: opts.resolution } });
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

const matchesJsonType = (value: unknown, expected: string): boolean => {
  switch (expected) {
    case "null":
      return value === null;
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "array":
      return Array.isArray(value);
    case "object":
      return isPlainObject(value);
    default:
      return true;
  }
};

export const validateNodeAgainstSchema = (
  value: unknown,
  node: JsonSchemaNode,
  path: string,
): void => {
  const types = node.type === undefined
    ? []
    : Array.isArray(node.type)
    ? node.type
    : [node.type];

  if (types.length > 0 && !types.some((t) => matchesJsonType(value, t))) {
    throw new Error(`"${path}" must match type ${types.join(" | ")}`);
  }

  if (node.enum && !node.enum.includes(value)) {
    throw new Error(`"${path}" must be one of: ${node.enum.filter((x) => x !== null).join(", ")} (or null)`);
  }

  if (value === null || value === undefined) return;

  if (typeof value === "string") {
    const trimmedLen = value.trim().length;
    if (node.minLength !== undefined && trimmedLen < node.minLength) {
      throw new Error(`"${path}" must be a non-empty string`);
    }
    if (node.maxLength !== undefined && trimmedLen > node.maxLength) {
      throw new Error(`"${path}" must be at most ${node.maxLength} characters`);
    }
  }

  if (typeof value === "number") {
    if (node.minimum !== undefined && value < node.minimum) {
      throw new Error(`"${path}" must be >= ${node.minimum}`);
    }
    if (node.maximum !== undefined && value > node.maximum) {
      throw new Error(`"${path}" must be <= ${node.maximum}`);
    }
  }

  if (isPlainObject(value) && node.properties) {
    for (const [k, v] of Object.entries(value)) {
      const childPath = path ? `${path}.${k}` : k;
      const childNode = node.properties[k];
      if (!childNode) {
        if (node.additionalProperties === false) {
          const valid = Object.keys(node.properties).join(", ");
          throw new Error(
            `Unknown key "${childPath}". Valid keys: ${valid} (see "nt race config --schema").`,
          );
        }
        continue;
      }
      if (childPath === "timing.resolution" && (typeof v === "string" || (typeof v === "number" && v > 0 && v < 1))) {
        value[k] = parseResolutionValue(v);
      }
      validateNodeAgainstSchema(value[k], childNode, childPath);
    }
  }

  if (Array.isArray(value) && node.items) {
    for (let i = 0; i < value.length; i++) {
      validateNodeAgainstSchema(value[i], node.items, `${path}[${i}]`);
    }
  }
};

export const validateRaceConfigPatch = (
  patch: Record<string, unknown>,
  raceId: string,
  active?: Race["active"],
): void => {
  const sanitized: Record<string, unknown> = { ...patch };
  if ("id" in sanitized) {
    if (sanitized.id !== raceId) {
      throw new Error(`Cannot change race id (expected "${raceId}", got "${String(sanitized.id)}")`);
    }
    delete sanitized.id;
  }
  if ("signalChunks" in sanitized) {
    throw new Error(
      `Cannot edit "signalChunks" via race config (managed by signal chunk ingest).`,
    );
  }
  validateNodeAgainstSchema(sanitized, RACE_CONFIG_JSON_SCHEMA, "");
  if (typeof sanitized.sport === "string") {
    sanitized.sport = sanitized.sport.trim();
  }
  if (typeof sanitized.discipline === "string") {
    sanitized.discipline = sanitized.discipline.trim();
  }
  if (Array.isArray(sanitized.runs)) {
    sanitized.runs = parseRunsUpdate(sanitized.runs, active);
  }
  // Copy back any coerced values (e.g. timing.resolutionMs "1s" -> 1000)
  for (const [k, v] of Object.entries(sanitized)) {
    patch[k] = v;
  }
};

const flattenSchemaRows = (
  node: JsonSchemaNode,
  prefix = "",
): { path: string; type: string; description: string }[] => {
  const rows: { path: string; type: string; description: string }[] = [];
  if (!node.properties) return rows;
  for (const [k, child] of Object.entries(node.properties)) {
    const p = prefix ? `${prefix}.${k}` : k;
    if (child.properties) {
      rows.push(...flattenSchemaRows(child, p));
    } else {
      const types = child.type === undefined
        ? "any"
        : Array.isArray(child.type)
        ? child.type.join(" | ")
        : child.type;
      const nonNullEnum = child.enum?.filter((x) => x !== null) ?? [];
      const range = nonNullEnum.length > 0
        ? nonNullEnum.every((x) => typeof x === "number")
          ? ` (1..1e9)`
          : ` (${nonNullEnum.map(String).join("|")})`
        : child.minimum !== undefined && child.maximum !== undefined
        ? ` (${child.minimum}..${child.maximum})`
        : child.minimum !== undefined
        ? ` (>= ${child.minimum})`
        : "";
      const def = child.default !== undefined ? ` [default: ${String(child.default)}]` : "";
      rows.push({
        path: p,
        type: `${types}${range}`,
        description: `${child.description ?? ""}${def}`,
      });
    }
  }
  return rows;
};

export const formatSchemaText = (): string => {
  const rows = flattenSchemaRows(RACE_CONFIG_JSON_SCHEMA);
  const padPath = Math.max(...rows.map((r) => r.path.length)) + 2;
  const padType = Math.max(...rows.map((r) => r.type.length)) + 2;
  const lines = [
    "Editable race config keys (pass --schema --json for JSON Schema Draft 2020-12):",
    "",
    `${"PATH".padEnd(padPath)}${"TYPE".padEnd(padType)}DESCRIPTION`,
    `${"-".repeat(padPath - 2)}  ${"-".repeat(padType - 2)}  ${"-".repeat(40)}`,
  ];
  for (const r of rows) {
    lines.push(`${r.path.padEnd(padPath)}${r.type.padEnd(padType)}${r.description}`);
  }
  return lines.join("\n");
};

const toPlainRaceJson = (race: Race): Record<string, unknown> =>
  JSON.parse(stringify(race)) as Record<string, unknown>;

const defaultReadRemoteD1 = (
  raceId: string,
  opts: RaceConfigOpts,
): { race: Race | null; chunks: SignalChunk[] } => {
  const rows = queryRemoteD1<{ data: string }>(
    opts.d1,
    `SELECT data FROM races WHERE id = ${sqlString(raceId)};`,
  );
  if (rows.length === 0) return { race: null, chunks: [] };
  const race = JSON.parse(rows[0].data) as Race;
  let chunks: SignalChunk[] = [];
  try {
    const chunkRows = queryRemoteD1<{
      seq: number;
      name: string;
      line_count: number;
      from_ns: string | null;
      until_ns: string | null;
      raw_name: string | null;
      created_at: string;
    }>(
      opts.d1,
      `SELECT seq, name, line_count, from_ns, until_ns, raw_name, created_at FROM race_signal_chunks WHERE race_id = ${sqlString(raceId)} ORDER BY seq ASC;`,
    );
    chunks = chunkRows.map((c) => ({
      seq: Number(c.seq),
      name: c.name,
      lines: Number(c.line_count),
      ...(c.from_ns ? { fromNs: c.from_ns } : {}),
      ...(c.until_ns ? { untilNs: c.until_ns } : {}),
      ...(c.raw_name ? { raw: c.raw_name } : {}),
      ...(c.created_at ? { createdAt: c.created_at } : {}),
    }));
  } catch {
    // older D1 schema without race_signal_chunks
  }
  return { race, chunks };
};

const defaultSyncRemoteD1 = (
  race: Race,
  opts: RaceConfigOpts,
  log: (line: string) => void,
): void => {
  const dataJson = stringify(race);
  const sql = `INSERT INTO races (id, data) VALUES (${sqlString(race.id)}, ${sqlString(dataJson)}) ON CONFLICT(id) DO UPDATE SET data = excluded.data;`;
  execRemoteD1(opts.d1, sql);
  log(`[d1:rem] Updated races(${race.id}) in ${opts.d1}`);
};

export interface RunRaceConfigDeps {
  storage?: StorageBackend;
  log?: (line: string) => void;
  readStdin?: () => string;
  readRemoteD1?: (
    raceId: string,
    opts: RaceConfigOpts,
  ) =>
    | Promise<{ race: Race | null; chunks?: SignalChunk[] }>
    | { race: Race | null; chunks?: SignalChunk[] };
  syncRemoteD1?: (race: Race, opts: RaceConfigOpts) => Promise<void> | void;
  remoteR2Bucket?: R2BucketLike;
}

export interface RunRaceConfigResult {
  race?: Race;
  changed: boolean;
  previousResolution?: number;
  nextResolution?: number;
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
      log(JSON.stringify(RACE_CONFIG_JSON_SCHEMA, null, 2));
    } else {
      log(formatSchemaText());
    }
    return { changed: false, syncedD1: false, syncedR2Keys: [] };
  }

  const sqliteAbs = resolve(opts.sqlite || DEFAULT_SQLITE);
  const hasLocalDb = Boolean(deps.storage) || existsSync(sqliteAbs);
  const ownsStorage = !deps.storage && hasLocalDb;
  const storage: StorageBackend | null = deps.storage ??
    (hasLocalDb ? new SqliteStorage(sqliteAbs) : null);
  const tmpDir = mkdtempSync(join(tmpdir(), "nanotime-race-config-"));

  try {
    const patch = buildPatchFromOpts(opts, deps.readStdin);
    let race: Race | null = null;
    let localHasRace = false;
    let remoteChunks: SignalChunk[] = [];

    if (opts.remote && !patch) {
      // Remote read: always read directly from remote D1 so --remote reflects production!
      const rem = deps.readRemoteD1
        ? await deps.readRemoteD1(opts.raceId, opts)
        : defaultReadRemoteD1(opts.raceId, opts);
      race = rem.race;
      remoteChunks = rem.chunks ?? [];
      if (!race) {
        throw new Error(`Race not found in remote D1 (${opts.d1}): ${opts.raceId}`);
      }
    } else {
      if (storage) {
        race = await storage.getRace(opts.raceId);
        localHasRace = Boolean(race);
      }
      if (!race && opts.remote) {
        const rem = deps.readRemoteD1
          ? await deps.readRemoteD1(opts.raceId, opts)
          : defaultReadRemoteD1(opts.raceId, opts);
        race = rem.race;
        remoteChunks = rem.chunks ?? [];
      }
      if (!race) {
        throw new Error(
          opts.remote
            ? `Race not found in ${opts.sqlite} or remote D1 (${opts.d1}): ${opts.raceId}`
            : `Race not found in ${opts.sqlite}: ${opts.raceId}`,
        );
      }
    }

    const prevRes = race.timing?.resolution ??
      (race.timing?.resolutionMs ? parseResolutionValue(`${race.timing.resolutionMs}ms`) ?? undefined : undefined);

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
        const sport = normalizeRaceSport(race.sport);
        const discipline = normalizeRaceDiscipline(race.discipline);
        log(`Source:      ${opts.remote ? `D1 (${opts.d1}, remote)` : `SQLite (${opts.sqlite})`}`);
        log(`Race:        ${race.id}`);
        log(`Name:        ${race.name}`);
        if (sport !== undefined) {
          log(`Sport:       ${sport}`);
        }
        if (discipline !== undefined) {
          log(`Discipline:  ${discipline}`);
        }
        log(`Date:        ${dateStr}`);
        log(`Resolution:  ${formatResolutionLabel(prevRes)}`);
        if (race.competition) {
          log(`Competition: ${race.competition}`);
        }
        if (race.startType) {
          log(`Start type:  ${race.startType}`);
        }
        if (race.runs && race.runs.length > 0) {
          log(`Runs:        ${race.runs.length}`);
        }
        if (race.fis && Object.keys(race.fis).length > 0) {
          log(`FIS:         ${stringify(race.fis)}`);
        }
        log(`Tip:         Pass --json for full race JSON, --get <path>, or --schema for all editable keys.`);
      }
      return {
        race,
        changed: false,
        previousResolution: prevRes,
        nextResolution: prevRes,
        syncedD1: false,
        syncedR2Keys: [],
      };
    }

    const effectiveActive = isPlainObject(patch.active)
      ? (patch.active as unknown as Race["active"])
      : race.active;
    validateRaceConfigPatch(patch, race.id, effectiveActive);

    const beforePlain = toPlainRaceJson(race);
    // Drop legacy timing.resolutionMs once timing.resolution is explicitly updated
    const effectivePatch = isPlainObject(patch.timing)
      ? { ...patch, timing: { resolutionMs: null, ...patch.timing } }
      : patch;
    const mergedPlain = deepMergePatch(beforePlain, effectivePatch);
    // Preserve explicit null on dbUrl if requested
    if (patch.dbUrl === null) {
      delete mergedPlain.dbUrl;
    }

    const updatedRace = mergedPlain as unknown as Race;
    if (updatedRace.runs !== undefined) {
      updatedRace.runs = parseRunsUpdate(updatedRace.runs, updatedRace.active);
    }
    if (updatedRace.sprint) updatedRace.sprint = parseSprintConfig(updatedRace.sprint, updatedRace,
      storage && localHasRace ? await storage.listRaceAthletes(updatedRace.id) : undefined);
    validateSprintRace(updatedRace);
    const nextRes = updatedRace.timing?.resolution;
    const changed = JSON.stringify(beforePlain) !== JSON.stringify(mergedPlain);

    infoLog(`Race:        ${race.id} (${updatedRace.name})`);
    if (prevRes !== nextRes) {
      infoLog(`Resolution:  ${formatResolutionLabel(prevRes)} -> ${formatResolutionLabel(nextRes)}`);
    } else {
      infoLog(`Patched:     ${Object.keys(patch).join(", ")}`);
    }

    if (opts.dryRun) {
      const targets = [
        ...(localHasRace ? [`SQLite (${opts.sqlite})`] : []),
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
        previousResolution: prevRes,
        nextResolution: nextRes,
        syncedD1: false,
        syncedR2Keys: [],
      };
    }

    if (storage && localHasRace) {
      await storage.saveRace(updatedRace);
      infoLog(`[sqlite] Saved race ${race.id} in ${opts.sqlite}`);
    }

    let syncedD1 = false;
    let syncedR2Keys: string[] = [];

    if (opts.remote) {
      if (deps.syncRemoteD1) {
        await deps.syncRemoteD1(updatedRace, opts);
      } else {
        defaultSyncRemoteD1(updatedRace, opts, infoLog);
      }
      syncedD1 = true;

      const bucket = deps.remoteR2Bucket ??
        createSharedWranglerR2Bucket({
          bucket: opts.bucket || DEFAULT_BUCKET,
          jurisdiction: opts.jurisdiction ?? DEFAULT_JURISDICTION,
          remote: true,
          tmpDir,
          log: infoLog,
        });

      let pubStorage: StorageBackend;
      if (storage && localHasRace) {
        pubStorage = storage;
      } else {
        const mem = new InMemoryStorage();
        await mem.saveRace(updatedRace);
        if (remoteChunks.length > 0) {
          await mem.replaceRaceSignalChunks(updatedRace.id, remoteChunks);
        }
        pubStorage = mem;
      }

      const pubRes = await publishRaceSnapshots(updatedRace, pubStorage, bucket, {
        only: ["meta"],
        persistManifest: false,
      });
      syncedR2Keys = pubRes.written;
    } else {
      infoLog(
        `Note: local SQLite updated only. Pass --env=production to publish to production D1 + R2 meta.json.`,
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
      previousResolution: prevRes,
      nextResolution: nextRes,
      syncedD1,
      syncedR2Keys,
    };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
    if (ownsStorage && storage) {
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
