import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { R2BucketLike, R2PutOptions } from "../storage/r2_snapshots.ts";

const cliDir = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(cliDir, "../..");
export const LOCAL_WRANGLER_XDG_DIR = join(REPO_ROOT, ".wrangler", "xdg");

/**
 * Build a subprocess env for Wrangler using a repo-local `XDG_CONFIG_HOME`
 * (`.wrangler/xdg`, gitignored under `.wrangler/`) so nanotime's Cloudflare
 * OAuth login stays isolated from other terminals/projects.
 *
 * Honors explicit overrides (`NANOTIME_WRANGLER_XDG_CONFIG_HOME`, or a custom
 * `XDG_CONFIG_HOME` that differs from the OS default `$HOME/.config`).
 */
export const wranglerEnv = (
  baseEnv: NodeJS.ProcessEnv = process.env,
  opts?: { ensureDir?: boolean },
): NodeJS.ProcessEnv => {
  const defaultGlobalXdg = baseEnv.HOME ? resolve(baseEnv.HOME, ".config") : "";
  const inheritedXdg = baseEnv.XDG_CONFIG_HOME?.trim();
  const explicitOverride = baseEnv.NANOTIME_WRANGLER_XDG_CONFIG_HOME?.trim() ||
    (inheritedXdg &&
        (!defaultGlobalXdg || resolve(inheritedXdg) !== defaultGlobalXdg)
      ? inheritedXdg
      : "");
  const xdg = explicitOverride || LOCAL_WRANGLER_XDG_DIR;
  if (opts?.ensureDir !== false) {
    mkdirSync(xdg, { recursive: true });
  }
  return {
    ...baseEnv,
    XDG_CONFIG_HOME: xdg,
  };
};

export const resolveWranglerCmd = (
  args: string[],
): { cmd: string; args: string[] } => {
  const localBin = join(REPO_ROOT, "node_modules", ".bin", "wrangler");
  if (existsSync(localBin)) {
    return { cmd: localBin, args };
  }
  return { cmd: "npx", args: ["wrangler", ...args] };
};

export const DEFAULT_D1 = "nanotime";
export const DEFAULT_BUCKET = "nanotime";
export const DEFAULT_JURISDICTION = "eu";
export const DEFAULT_SQLITE = "server/t0.db";
export const DEFAULT_REMOTE_ORIGIN = "https://nanotime.app";

export type CliEnv = "local" | "production";

export const parseCliEnv = (raw: string): CliEnv => {
  const norm = raw.trim().toLowerCase();
  if (norm === "local" || norm === "dev" || norm === "development") {
    return "local";
  }
  if (norm === "production" || norm === "prod") {
    return "production";
  }
  throw new Error(`Invalid --env "${raw}". Expected: local | production`);
};

export const matchEnvArg = (
  argv: string[],
  idx: number,
): { env: CliEnv; consumed: number } | null => {
  const tok = argv[idx];
  if (tok === "--env" || tok === "-e") {
    const val = argv[idx + 1];
    if (!val || val.startsWith("-")) {
      throw new Error(`Missing value for ${tok}. Expected: local | production`);
    }
    return { env: parseCliEnv(val), consumed: 2 };
  }
  if (tok.startsWith("--env=")) {
    return { env: parseCliEnv(tok.slice("--env=".length)), consumed: 1 };
  }
  if (tok.startsWith("-e=")) {
    return { env: parseCliEnv(tok.slice("-e=".length)), consumed: 1 };
  }
  return null;
};

export const hasProductionEnvArg = (argv: string[]): boolean => {
  for (let i = 0; i < argv.length; i++) {
    const m = matchEnvArg(argv, i);
    if (m) {
      if (m.env === "production") return true;
      i += m.consumed - 1;
    } else if (argv[i] === "--remote") {
      return true;
    }
  }
  return false;
};

/** Helper to detect conflicting env flags (e.g. --env=local with --env=production / --remote). */
export const applyEnvSelection = (
  current: CliEnv | undefined,
  next: CliEnv,
): CliEnv => {
  if (current !== undefined && current !== next) {
    throw new Error(`Conflicting environment options: "${current}" vs "${next}"`);
  }
  return next;
};

/** Safe SQL string literal with newline preservation for SQLite / D1 `--file` execution. */
export const sqlString = (raw: string): string => {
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

export const sqlNullableString = (val: string | undefined | null): string =>
  val === undefined || val === null ? "NULL" : sqlString(String(val));

/**
 * Execute a SQL statement/script against remote Cloudflare D1 via `--file`
 * (avoids shell/CLI arg length limits and quoting issues).
 */
export const execRemoteD1 = (
  d1Name: string,
  sql: string,
): void => {
  const tmpDir = mkdtempSync(join(tmpdir(), "nanotime-d1-"));
  try {
    const sqlFile = join(tmpDir, "exec.sql");
    writeFileSync(sqlFile, sql.endsWith("\n") ? sql : `${sql}\n`, "utf8");
    const w = resolveWranglerCmd([
      "d1",
      "execute",
      d1Name,
      "--remote",
      "--file",
      sqlFile,
    ]);
    execFileSync(w.cmd, w.args, {
      cwd: REPO_ROOT,
      env: wranglerEnv(),
      stdio: "pipe",
    });
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
};

/**
 * Query remote Cloudflare D1 via `--json --file` and return the flattened rows.
 */
export const queryRemoteD1 = <T = Record<string, unknown>>(
  d1Name: string,
  sql: string,
): T[] => {
  const tmpDir = mkdtempSync(join(tmpdir(), "nanotime-d1q-"));
  try {
    const sqlFile = join(tmpDir, "query.sql");
    writeFileSync(sqlFile, sql.endsWith("\n") ? sql : `${sql}\n`, "utf8");
    const w = resolveWranglerCmd([
      "d1",
      "execute",
      d1Name,
      "--remote",
      "--json",
      "--file",
      sqlFile,
    ]);
    const rawOut = execFileSync(w.cmd, w.args, {
      cwd: REPO_ROOT,
      env: wranglerEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
    });
    const parsed = JSON.parse(rawOut) as Array<{ results?: T[] }>;
    const rows: T[] = [];
    for (const block of parsed) {
      if (Array.isArray(block.results)) {
        rows.push(...block.results);
      }
    }
    return rows;
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
};

export const toR2UploadBuffer = (
  value: string | ArrayBuffer | ArrayBufferView | ReadableStream,
): Buffer => {
  if (typeof value === "string") return Buffer.from(value, "utf8");
  if (value instanceof ArrayBuffer) return Buffer.from(new Uint8Array(value));
  if (ArrayBuffer.isView(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  return Buffer.from(String(value), "utf8");
};

export const createWranglerR2Bucket = (opts: {
  bucket: string;
  jurisdiction: string;
  remote: boolean;
  tmpDir: string;
  log?: (line: string) => void;
}): R2BucketLike => ({
  async put(
    key: string,
    value: string | ArrayBuffer | ArrayBufferView | ReadableStream,
    putOpts?: R2PutOptions,
  ) {
    const buf = toR2UploadBuffer(value);
    const bytes = buf.byteLength;
    const ct = putOpts?.httpMetadata?.contentType ?? "application/octet-stream";
    const cc = putOpts?.httpMetadata?.cacheControl ?? "";

    const tmpFile = join(opts.tmpDir, key.replace(/[^\w.-]/g, "_"));
    writeFileSync(tmpFile, buf);
    const args = [
      "r2",
      "object",
      "put",
      `${opts.bucket}/${key}`,
      "--file",
      tmpFile,
      "--content-type",
      ct,
      opts.remote ? "--remote" : "--local",
    ];
    if (cc) args.push("--cache-control", cc);
    if (opts.jurisdiction) args.push("--jurisdiction", opts.jurisdiction);

    const w = resolveWranglerCmd(args);
    execFileSync(w.cmd, w.args, {
      cwd: REPO_ROOT,
      env: wranglerEnv(),
      stdio: "pipe",
    });
    opts.log?.(`[r2${opts.remote ? ":rem" : ":loc"}] ${key} (${bytes} B)`);
  },
  async get() {
    return null;
  },
});

export const deleteRemoteR2Object = (opts: {
  bucket: string;
  jurisdiction: string;
  key: string;
}): void => {
  const args = [
    "r2",
    "object",
    "delete",
    `${opts.bucket}/${opts.key}`,
    "--remote",
  ];
  if (opts.jurisdiction) args.push("--jurisdiction", opts.jurisdiction);
  const w = resolveWranglerCmd(args);
  execFileSync(w.cmd, w.args, {
    cwd: REPO_ROOT,
    env: wranglerEnv(),
    stdio: "pipe",
  });
};
