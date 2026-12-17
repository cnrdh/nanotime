import "../helpers/temporal_polyfill.ts";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { genId } from "../helpers/id.ts";
import { SqliteStorage } from "../storage/sqlite.ts";
import type { Org, Race } from "../types.ts";
import {
  applyEnvSelection,
  type CliEnv,
  DEFAULT_D1,
  DEFAULT_SQLITE,
  execRemoteD1,
  matchEnvArg,
  queryRemoteD1,
  REPO_ROOT,
  sqlString,
} from "./remote_cf.ts";

export type OrgAction = "list" | "create" | "add-operator" | "remove-operator";

export interface OrgCliConfig {
  action: OrgAction;
  env: CliEnv;
  sqlitePath: string;
  d1Name: string;
  json: boolean;
  /** For `create`: org name. For `add-operator` / `remove-operator`: org ID or name. */
  target?: string;
  id?: string;
  country?: string;
  adm1?: string;
  adm2?: string;
  operators: string[];
}

export interface OrgRemoteD1Hooks {
  query: <T = Record<string, unknown>>(d1Name: string, sql: string) => T[];
  exec: (d1Name: string, sql: string) => void;
}

const HELP = `Usage:
  nt org list [--env=production] [--json]
  nt org create <name> [--id <id>] [--country NO] [--adm1 <county>] [--adm2 <municipality>] [--operator <email>]... [--env=production]
  nt org add-operator <org-id-or-name> <email> [email...] [--env=production]
  nt org remove-operator <org-id-or-name> <email> [email...] [--env=production]

Options:
  --env <local|production>  Target environment (default: local SQLite; production = remote Cloudflare D1)
  --sqlite <path>           Local SQLite DB path (default: ${DEFAULT_SQLITE})
  --d1 <name>               Cloudflare D1 database name (default: ${DEFAULT_D1})
  --id <id>                 Explicit org ID when creating an org (default: generated ULID)
  --country <cc>            ISO-2 country code for create (default: NO)
  --adm1 <name>             Region / county for create
  --adm2 <name>             Municipality / city for create
  --operator <email>        Initial operator email for create (repeatable)
  --json                    Print machine-readable JSON output
  -h, --help                Show this help

Examples:
  nt org list
  nt org list --env=production
  nt org create "Tromsø Skiklubb Langrenn" --country NO --operator ops@tsl.no --env=production
  nt org add-operator "Tromsø Skiklubb Langrenn" timer@tsl.no --env=production
  nt org remove-operator 01m9abc... timer@tsl.no --env=production
`;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const normalizeOperatorEmail = (raw: string): string => {
  const email = raw.trim().toLowerCase();
  if (!EMAIL_RE.test(email)) {
    throw new Error(`Invalid operator email: "${raw}"`);
  }
  return email;
};

export const parseOrgCliArgs = (argv: string[]): OrgCliConfig => {
  let action: OrgAction | undefined;
  let envSelection: CliEnv | undefined;
  let sqlitePath = DEFAULT_SQLITE;
  let d1Name = DEFAULT_D1;
  let json = false;
  let id: string | undefined;
  let country: string | undefined;
  let adm1: string | undefined;
  let adm2: string | undefined;
  const operators: string[] = [];
  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === "-h" || tok === "--help") {
      console.log(HELP);
      process.exit(0);
    }

    const envMatch = matchEnvArg(argv, i);
    if (envMatch) {
      envSelection = applyEnvSelection(envSelection, envMatch.env);
      i += envMatch.consumed - 1;
      continue;
    }

    switch (tok) {
      case "--remote":
        envSelection = applyEnvSelection(envSelection, "production");
        break;
      case "--json":
        json = true;
        break;
      case "--sqlite":
        sqlitePath = argv[++i] ?? "";
        break;
      case "--d1":
        d1Name = argv[++i] ?? "";
        break;
      case "--id":
        id = argv[++i]?.trim();
        break;
      case "--country":
        country = argv[++i]?.trim().toUpperCase().slice(0, 2);
        break;
      case "--adm1":
        adm1 = argv[++i]?.trim();
        break;
      case "--adm2":
        adm2 = argv[++i]?.trim();
        break;
      case "--operator":
      case "--email": {
        const val = argv[++i];
        if (!val || val.startsWith("-")) {
          throw new Error(`Missing email value for ${tok}`);
        }
        operators.push(normalizeOperatorEmail(val));
        break;
      }
      default:
        if (tok.startsWith("--sqlite=")) {
          sqlitePath = tok.slice("--sqlite=".length);
        } else if (tok.startsWith("--d1=")) {
          d1Name = tok.slice("--d1=".length);
        } else if (tok.startsWith("--id=")) {
          id = tok.slice("--id=".length).trim();
        } else if (tok.startsWith("--country=")) {
          country = tok.slice("--country=".length).trim().toUpperCase().slice(0, 2);
        } else if (tok.startsWith("--adm1=")) {
          adm1 = tok.slice("--adm1=".length).trim();
        } else if (tok.startsWith("--adm2=")) {
          adm2 = tok.slice("--adm2=".length).trim();
        } else if (tok.startsWith("--operator=")) {
          operators.push(normalizeOperatorEmail(tok.slice("--operator=".length)));
        } else if (tok.startsWith("--email=")) {
          operators.push(normalizeOperatorEmail(tok.slice("--email=".length)));
        } else if (tok.startsWith("-")) {
          throw new Error(`Unknown option: ${tok}`);
        } else if (!action) {
          switch (tok) {
            case "list":
            case "ls":
              action = "list";
              break;
            case "create":
            case "add":
              action = "create";
              break;
            case "add-operator":
            case "grant":
              action = "add-operator";
              break;
            case "remove-operator":
            case "rm-operator":
            case "revoke":
              action = "remove-operator";
              break;
            default:
              throw new Error(
                `Unknown org subcommand: "${tok}". Expected: list | create | add-operator | remove-operator`,
              );
          }
        } else {
          positionals.push(tok);
        }
        break;
    }
  }

  const resolvedAction: OrgAction = action ?? "list";
  const env: CliEnv = envSelection ?? "local";

  let target: string | undefined;
  switch (resolvedAction) {
    case "list":
      if (positionals.length > 0) {
        throw new Error(`Unexpected arguments for org list: ${positionals.join(" ")}`);
      }
      break;
    case "create":
      target = positionals[0]?.trim();
      if (!target) {
        throw new Error("Missing organization name. Usage: nt org create <name>");
      }
      if (positionals.length > 1) {
        for (const extra of positionals.slice(1)) {
          operators.push(normalizeOperatorEmail(extra));
        }
      }
      break;
    case "add-operator":
    case "remove-operator":
      target = positionals[0]?.trim();
      if (!target) {
        throw new Error(
          `Missing org ID or name. Usage: nt org ${resolvedAction} <org-id-or-name> <email>`,
        );
      }
      for (const emailArg of positionals.slice(1)) {
        operators.push(normalizeOperatorEmail(emailArg));
      }
      if (operators.length === 0) {
        throw new Error(
          `Missing operator email. Usage: nt org ${resolvedAction} <org-id-or-name> <email>`,
        );
      }
      break;
  }

  return {
    action: resolvedAction,
    env,
    sqlitePath,
    d1Name,
    json,
    target,
    id,
    country,
    adm1,
    adm2,
    operators: [...new Set(operators)].sort(),
  };
};

interface OrgStoreAdapter {
  listOrgs(): Promise<Org[]>;
  listRaces(): Promise<Race[]>;
  saveOrg(org: Org): Promise<void>;
  close(): Promise<void>;
}

const createOrgStoreAdapter = (
  cfg: OrgCliConfig,
  remoteD1?: OrgRemoteD1Hooks,
): OrgStoreAdapter => {
  if (cfg.env === "production") {
    const query = remoteD1?.query ?? queryRemoteD1;
    const exec = remoteD1?.exec ?? execRemoteD1;
    return {
      listOrgs(): Promise<Org[]> {
        const rows = query<{ data: string }>(
          cfg.d1Name,
          "SELECT data FROM orgs ORDER BY id ASC;",
        );
        return Promise.resolve(rows.map((r) => JSON.parse(r.data) as Org));
      },
      listRaces(): Promise<Race[]> {
        const rows = query<{ data: string }>(
          cfg.d1Name,
          "SELECT data FROM races ORDER BY id DESC LIMIT 500;",
        );
        return Promise.resolve(rows.map((r) => JSON.parse(r.data) as Race));
      },
      saveOrg(org: Org): Promise<void> {
        const sql =
          `INSERT INTO orgs (id, data) VALUES (${sqlString(org.id)}, ${sqlString(JSON.stringify(org))}) ` +
          `ON CONFLICT(id) DO UPDATE SET data = excluded.data;`;
        exec(cfg.d1Name, sql);
        return Promise.resolve();
      },
      close(): Promise<void> {
        return Promise.resolve();
      },
    };
  }

  const resolvedPath = cfg.sqlitePath === ":memory:"
    ? ":memory:"
    : resolve(REPO_ROOT, cfg.sqlitePath);
  const storage = new SqliteStorage(resolvedPath);
  return {
    listOrgs: () => storage.listOrgs(),
    listRaces: () => storage.listRaces({ limit: 500, reverse: true }),
    saveOrg: (org) => storage.saveOrg(org),
    close: () => storage.close(),
  };
};

const findOrgByTarget = async (
  store: OrgStoreAdapter,
  target: string,
): Promise<{ org: Org; materializedFromRace: boolean } | null> => {
  const stored = await store.listOrgs();
  const byId = stored.find((o) => o.id === target);
  if (byId) return { org: byId, materializedFromRace: false };

  const targetLower = target.toLowerCase();
  const byName = stored.filter(
    (o) => o.name.trim().toLowerCase() === targetLower,
  );
  if (byName.length === 1) {
    return { org: byName[0], materializedFromRace: false };
  }
  if (byName.length > 1) {
    throw new Error(
      `Multiple organizations match "${target}": ${byName.map((o) => o.id).join(", ")}. Specify the org ID instead.`,
    );
  }

  // Fallback: materialize an organizer embedded on an existing race record
  const races = await store.listRaces();
  for (const race of races) {
    for (const raw of race.orgs ?? []) {
      const candidate = raw as Partial<Org> | undefined;
      if (!candidate?.name?.trim()) continue;
      const matchesId = Boolean(candidate.id && candidate.id === target);
      const matchesName =
        candidate.name.trim().toLowerCase() === targetLower;
      if (matchesId || matchesName) {
        return {
          org: {
            id: candidate.id?.trim() || genId(),
            name: candidate.name.trim(),
            country: candidate.country?.trim() || "NO",
            adm1: candidate.adm1?.trim() || "",
            adm2: candidate.adm2?.trim() || "",
            venues: Array.isArray(candidate.venues) ? candidate.venues : [],
          },
          materializedFromRace: true,
        };
      }
    }
  }

  return null;
};

const formatOrgTable = (orgs: Org[]): string => {
  if (orgs.length === 0) return "No organizations stored.";
  const rows = orgs.map((o) => ({
    id: o.id,
    name: o.name,
    country: o.country || "-",
    operators: o.operators?.length ? o.operators.join(", ") : "-",
  }));
  const idW = Math.max(2, ...rows.map((r) => r.id.length));
  const nameW = Math.max(4, ...rows.map((r) => r.name.length));
  const ccW = Math.max(2, ...rows.map((r) => r.country.length));
  const lines = [
    `${"ID".padEnd(idW)}  ${"NAME".padEnd(nameW)}  ${"CC".padEnd(ccW)}  OPERATORS`,
    `${"-".repeat(idW)}  ${"-".repeat(nameW)}  ${"-".repeat(ccW)}  ---------`,
    ...rows.map(
      (r) =>
        `${r.id.padEnd(idW)}  ${r.name.padEnd(nameW)}  ${r.country.padEnd(ccW)}  ${r.operators}`,
    ),
  ];
  return lines.join("\n");
};

export interface OrgCliResult {
  action: OrgAction;
  env: CliEnv;
  orgs?: Org[];
  org?: Org;
  added?: string[];
  removed?: string[];
  materializedFromRace?: boolean;
}

export const runOrgCli = async (
  cfg: OrgCliConfig,
  deps: {
    remoteD1?: OrgRemoteD1Hooks;
    log?: (line: string) => void;
  } = {},
): Promise<OrgCliResult> => {
  const log = deps.log ?? ((line: string) => console.log(line));
  const store = createOrgStoreAdapter(cfg, deps.remoteD1);

  try {
    switch (cfg.action) {
      case "list": {
        const orgs = (await store.listOrgs()).sort((a, b) =>
          a.name.localeCompare(b.name)
        );
        if (cfg.json) {
          log(JSON.stringify({ env: cfg.env, orgs }, null, 2));
        } else {
          log(formatOrgTable(orgs));
        }
        return { action: "list", env: cfg.env, orgs };
      }

      case "create": {
        const existing = await store.listOrgs();
        const name = cfg.target!;
        if (cfg.id) {
          const dupId = existing.find((o) => o.id === cfg.id);
          if (dupId) {
            throw new Error(`Organization with ID "${cfg.id}" already exists (${dupId.name})`);
          }
        }
        const dupName = existing.find(
          (o) => o.name.trim().toLowerCase() === name.toLowerCase(),
        );
        if (dupName) {
          throw new Error(
            `Organization "${dupName.name}" already exists (id: ${dupName.id}). Use "nt org add-operator ${dupName.id} <email>" to add operators.`,
          );
        }

        const org: Org = {
          id: cfg.id || genId(),
          name,
          country: cfg.country || "NO",
          adm1: cfg.adm1 ?? "",
          adm2: cfg.adm2 ?? "",
          venues: [],
          ...(cfg.operators.length > 0 ? { operators: cfg.operators } : {}),
        };
        await store.saveOrg(org);

        if (cfg.json) {
          log(JSON.stringify({ env: cfg.env, org }, null, 2));
        } else {
          const ops = org.operators?.length ? org.operators.join(", ") : "(none)";
          log(`Created org ${org.id} (${org.name}) [${cfg.env}] — operators: ${ops}`);
        }
        return { action: "create", env: cfg.env, org };
      }

      case "add-operator": {
        const found = await findOrgByTarget(store, cfg.target!);
        if (!found) {
          throw new Error(
            `Organization not found: "${cfg.target}". Run "nt org create" first or check "nt org list".`,
          );
        }
        const current = new Set(
          (found.org.operators ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean),
        );
        const added: string[] = [];
        for (const email of cfg.operators) {
          if (!current.has(email)) {
            current.add(email);
            added.push(email);
          }
        }
        const updated: Org = {
          ...found.org,
          operators: [...current].sort(),
        };
        await store.saveOrg(updated);

        if (cfg.json) {
          log(
            JSON.stringify(
              {
                env: cfg.env,
                org: updated,
                added,
                materializedFromRace: found.materializedFromRace,
              },
              null,
              2,
            ),
          );
        } else {
          const note = found.materializedFromRace ? " (materialized from race)" : "";
          const addedNote = added.length > 0
            ? `+${added.join(", ")}`
            : "already assigned";
          log(
            `Updated org ${updated.id} (${updated.name})${note} [${cfg.env}]: ${addedNote} -> operators: ${updated.operators?.join(", ") || "(none)"}`,
          );
        }
        return {
          action: "add-operator",
          env: cfg.env,
          org: updated,
          added,
          materializedFromRace: found.materializedFromRace,
        };
      }

      case "remove-operator": {
        const found = await findOrgByTarget(store, cfg.target!);
        if (!found) {
          throw new Error(`Organization not found: "${cfg.target}"`);
        }
        const current = new Set(
          (found.org.operators ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean),
        );
        const removed: string[] = [];
        for (const email of cfg.operators) {
          if (current.delete(email)) {
            removed.push(email);
          }
        }
        const nextOps = [...current].sort();
        const { operators: _prev, ...rest } = found.org;
        const updated: Org = nextOps.length > 0
          ? { ...rest, operators: nextOps }
          : rest;
        await store.saveOrg(updated);

        if (cfg.json) {
          log(JSON.stringify({ env: cfg.env, org: updated, removed }, null, 2));
        } else {
          const removedNote = removed.length > 0
            ? `-${removed.join(", ")}`
            : "not assigned";
          log(
            `Updated org ${updated.id} (${updated.name}) [${cfg.env}]: ${removedNote} -> operators: ${updated.operators?.join(", ") || "(none)"}`,
          );
        }
        return { action: "remove-operator", env: cfg.env, org: updated, removed };
      }
    }
  } finally {
    await store.close();
  }
};

const isDirectEntry =
  typeof process !== "undefined" &&
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectEntry) {
  try {
    const cfg = parseOrgCliArgs(process.argv.slice(2));
    await runOrgCli(cfg);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
