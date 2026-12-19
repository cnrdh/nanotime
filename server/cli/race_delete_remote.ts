import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT, resolveWranglerCmd, wranglerEnv } from "./remote_cf.ts";

type Credentials =
  | { type: "oauth" | "api_token"; token: string }
  | { type: "api_key"; key: string; email: string };

interface Envelope<T> {
  success: boolean;
  result: T;
  errors?: { code?: number; message?: string }[];
  result_info?: { cursor?: string; is_truncated?: boolean; total_count?: number };
}

export interface D1Result {
  success: boolean;
  results: Record<string, unknown>[];
  meta?: { changes?: number };
}

export interface RaceDeleteRemote {
  query(sql: string): Promise<D1Result[]>;
  listKeys(prefix: string): Promise<string[]>;
  deleteKeys(prefix: string, keys: string[]): Promise<number>;
}

// Let Wrangler refresh OAuth and handle keychain/profile selection. Never log or
// persist its output, including child-process errors which can contain stdout.
const readCredentials = (): Credentials => {
  const w = resolveWranglerCmd(["auth", "token", "--json"]);
  try {
    const raw = execFileSync(w.cmd, w.args, {
      cwd: REPO_ROOT,
      env: { ...wranglerEnv(), WRANGLER_SEND_METRICS: "false" },
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      timeout: 30_000,
    });
    const auth = JSON.parse(raw) as Credentials;
    if ((auth.type === "oauth" || auth.type === "api_token") && auth.token) return auth;
    if (auth.type === "api_key" && auth.key && auth.email) return auth;
  } catch {
    // Do not propagate credentials accidentally attached to subprocess errors.
  }
  throw new Error("Cannot read Cloudflare credentials. Run nt wrangler login; this command requires Wrangler auth token --json support.");
};

export const cloudflareApi = (auth: Credentials, fetchImpl: typeof fetch = fetch) => {
  const authHeaders: Record<string, string> = auth.type === "api_key"
    ? { "X-Auth-Key": auth.key, "X-Auth-Email": auth.email }
    : { Authorization: `Bearer ${auth.token}` };
  return async <T>(path: string, init: RequestInit = {}): Promise<Envelope<T>> => {
    if (!path.startsWith("/accounts")) throw new Error("Invalid Cloudflare API path");
    const response = await fetchImpl(`https://api.cloudflare.com/client/v4${path}`, {
      ...init,
      headers: { ...authHeaders, "Content-Type": "application/json", ...init.headers },
      signal: AbortSignal.timeout(30_000),
      redirect: "error",
    });
    let body: Envelope<T>;
    try {
      body = await response.json() as Envelope<T>;
    } catch {
      throw new Error(`Cloudflare ${init.method ?? "GET"} ${path}: invalid response (HTTP ${response.status})`);
    }
    if (!response.ok || body.success !== true || body.result == null) {
      const secrets = auth.type === "api_key" ? [auth.key, auth.email] : [auth.token];
      const detail = (body.errors ?? []).map((e) => `${e.code ?? "error"}: ${e.message ?? "request failed"}`).join("; ");
      const safeDetail = secrets.reduce((text, secret) => secret ? text.replaceAll(secret, "[redacted]") : text, detail).slice(0, 1000);
      throw new Error(`Cloudflare ${init.method ?? "GET"} ${path} failed (HTTP ${response.status})${safeDetail ? `: ${safeDetail}` : ""}. No complete success confirmed; retry to inspect remaining data.`);
    }
    return body;
  };
};

type Api = ReturnType<typeof cloudflareApi>;

export const createRaceDeleteRemote = (opts: {
  api: Api;
  accountId: string;
  databaseId: string;
  bucket: string;
  jurisdiction: string;
}): RaceDeleteRemote => {
  const base = `/accounts/${encodeURIComponent(opts.accountId)}`;
  const objectsPath = `${base}/r2/buckets/${encodeURIComponent(opts.bucket)}/objects`;
  const headers: Record<string, string> = opts.jurisdiction
    ? { "cf-r2-jurisdiction": opts.jurisdiction }
    : {};
  const checkPrefix = (prefix: string) => {
    if (!/^v0\/race\/[a-zA-Z0-9_-]+\/$/.test(prefix)) throw new Error("Invalid race object prefix");
  };
  const checkKeys = (prefix: string, keys: string[]) => {
    checkPrefix(prefix);
    if (keys.some((key) => typeof key !== "string" || !key.startsWith(prefix))) {
      throw new Error("Refusing R2 operation on a key outside the selected race");
    }
  };
  return {
    async query(sql) {
      // Multiple SQL statements are executed as one D1 batch.
      // https://developers.cloudflare.com/api/d1/methods/query/
      const { result } = await opts.api<D1Result[]>(
        `${base}/d1/database/${encodeURIComponent(opts.databaseId)}/query`,
        { method: "POST", body: JSON.stringify({ sql }) },
      );
      if (!Array.isArray(result) || result.length === 0 || result.some((r) => r.success !== true || !Array.isArray(r.results))) {
        throw new Error("D1 query did not return a complete successful result");
      }
      return result;
    },
    async listKeys(prefix) {
      checkPrefix(prefix);
      const keys = new Set<string>();
      const cursors = new Set<string>();
      let cursor: string | undefined;
      let startAfter: string | undefined;
      while (true) {
        const search = new URLSearchParams({ prefix, per_page: "1000" });
        if (cursor) search.set("cursor", cursor);
        else if (startAfter) search.set("start_after", startAfter);
        const page = await opts.api<{ key: string }[]>(`${objectsPath}?${search}`, { headers });
        if (!Array.isArray(page.result)) {
          throw new Error("Invalid R2 listing: cannot establish completeness");
        }
        const pageKeys = page.result.map((o) => o.key);
        checkKeys(prefix, pageKeys);
        pageKeys.forEach((key) => keys.add(key));
        if (page.result_info?.is_truncated === false) break;
        const nextCursor = page.result_info?.cursor;
        if (nextCursor) {
          if (cursors.has(nextCursor)) throw new Error("Incomplete R2 listing: repeated cursor");
          cursors.add(nextCursor);
          cursor = nextCursor;
        } else {
          if (page.result_info?.is_truncated) throw new Error("Incomplete R2 listing: missing cursor");
          // Production also returns legacy pages with no result_info, including
          // {success:true,result:[]} for an empty prefix. Continue by key until
          // an empty page; never assume a short page proves completeness.
          if (!pageKeys.length) break;
          const lastKey = pageKeys.reduce((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)) > 0 ? a : b);
          if (startAfter && Buffer.compare(Buffer.from(lastKey), Buffer.from(startAfter)) <= 0) {
            throw new Error("Incomplete R2 listing: start_after did not advance");
          }
          startAfter = lastKey;
          cursor = undefined;
        }
      }
      return [...keys];
    },
    async deleteKeys(prefix, keys) {
      checkKeys(prefix, keys);
      const unique = [...new Set(keys)];
      let deleted = 0;
      for (let offset = 0; offset < unique.length; offset += 1000) {
        const batch = unique.slice(offset, offset + 1000);
        // Explicit keys only: the deprecated prefix DELETE can empty a bucket.
        // HTTP 200 can still mean partial failure; cloudflareApi checks success.
        // https://developers.cloudflare.com/api/r2/objects/methods/bulk-delete/
        const { result } = await opts.api<{ key: string }[]>(objectsPath, {
          method: "DELETE",
          headers: { ...headers, "cf-r2-data-catalog-check": "true" },
          body: JSON.stringify(batch),
        });
        if (!Array.isArray(result)) throw new Error("R2 did not confirm the deleted keys; retry to inspect remaining data");
        const confirmed = new Set(result.map((o) => o.key));
        if (confirmed.size !== batch.length || batch.some((key) => !confirmed.has(key))) {
          throw new Error("R2 did not confirm every deletion; retry to inspect remaining data");
        }
        deleted += confirmed.size;
      }
      return deleted;
    },
  };
};

export const connectRaceDeleteRemote = async (opts: {
  d1: string;
  bucket: string;
  jurisdiction: string;
}): Promise<RaceDeleteRemote> => {
  // Use the existing TypeScript JSONC parser rather than stripping comments
  // with a regexp (which would corrupt URLs/string values in wrangler.jsonc).
  const { parseConfigFileTextToJson } = await import("typescript");
  const configPath = join(REPO_ROOT, "wrangler.jsonc");
  const parsed = parseConfigFileTextToJson(configPath, readFileSync(configPath, "utf8"));
  if (parsed.error) throw new Error("Cannot parse wrangler.jsonc");
  const config = parsed.config as {
    account_id?: string;
    d1_databases?: { database_name: string; binding: string; database_id: string }[];
  };
  const api = cloudflareApi(readCredentials());
  let accountId = config.account_id || process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!accountId) {
    const page = await api<{ id: string }[]>("/accounts?per_page=5");
    if (page.result.length !== 1 || (page.result_info?.total_count ?? 1) !== 1) {
      throw new Error("Set account_id in wrangler.jsonc or CLOUDFLARE_ACCOUNT_ID to select the Cloudflare account unambiguously.");
    }
    accountId = page.result[0].id;
  }
  if (!/^[a-fA-F0-9]{32}$/.test(accountId)) throw new Error("Invalid Cloudflare account ID");
  let databaseId = config.d1_databases?.find((d) => d.database_name === opts.d1 || d.binding === opts.d1 || d.database_id === opts.d1)?.database_id;
  if (!databaseId) {
    if (/^[a-fA-F0-9-]{36}$/.test(opts.d1)) databaseId = opts.d1;
    else {
      const page = await api<{ name: string; uuid: string }[]>(`/accounts/${accountId}/d1/database?name=${encodeURIComponent(opts.d1)}&per_page=100`);
      const matches = page.result.filter((d) => d.name === opts.d1);
      if (matches.length !== 1) throw new Error(`Cannot resolve D1 database: ${opts.d1}`);
      databaseId = matches[0].uuid;
    }
  }
  return createRaceDeleteRemote({ ...opts, api, accountId, databaseId });
};
