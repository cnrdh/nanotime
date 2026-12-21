import "../helpers/temporal_polyfill.ts";
import { writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

export interface ExportD1Config {
  sqlitePath: string;
  outPath: string;
  help: boolean;
}

interface TableExportSpec {
  name: string;
  columns: string[];
  textCastColumns?: Set<string>;
}

const TABLES: TableExportSpec[] = [
  {
    name: "orgs",
    columns: ["id", "data"],
  },
  {
    name: "races",
    columns: ["id", "data"],
  },
  {
    name: "race_athletes",
    columns: ["race_id", "athlete_id", "data"],
  },
  {
    name: "incidents",
    columns: [
      "unit_id",
      "year",
      "month",
      "day",
      "id",
      "incident_number",
      "post_code",
      "message_type",
      "original_message",
      "server_timestamp",
      "incident_timestamp",
      "transponder_number",
    ],
  },
  {
    name: "poll_checkpoints",
    columns: [
      "serial",
      "next_request",
      "next_set",
      "last_incident_id",
      "last_incident_number",
      "updated_at",
    ],
  },
  {
    name: "scoped_poll_checkpoints",
    columns: ["scope", "serial", "data"],
  },
  {
    name: "race_tag_signals",
    columns: ["race_id", "tag", "timer", "seq", "ns", "id", "code", "elapsed_ns"],
    textCastColumns: new Set(["seq", "ns", "elapsed_ns"]),
  },
  {
    name: "race_gate_signals",
    columns: [
      "race_id",
      "timer",
      "id",
      "prefix_0",
      "prefix_1",
      "ns",
      "code",
      "seq",
      "matched_athlete_id",
      "deviation_ns",
    ],
    textCastColumns: new Set(["ns", "seq", "deviation_ns"]),
  },
  {
    name: "race_results",
    columns: ["race_id", "athlete_id", "data"],
  },
  {
    name: "race_signal_cursors",
    columns: ["race_id", "cursor"],
  },
  {
    name: "race_signal_chunks",
    columns: [
      "race_id",
      "seq",
      "name",
      "line_count",
      "from_ns",
      "until_ns",
      "raw_name",
      "created_at",
    ],
    textCastColumns: new Set(["from_ns", "until_ns"]),
  },
  {
    name: "race_events",
    columns: ["race_id", "id", "ns", "at", "op", "by", "src", "data"],
    textCastColumns: new Set(["ns"]),
  },
  {
    name: "global_athletes",
    columns: [
      "ulid",
      "canonical_name",
      "gn",
      "fn",
      "normalized_name",
      "birth_year",
      "gender",
      "club",
      "country",
      "merged_into_ulid",
      "created_at",
      "updated_at",
    ],
  },
  {
    name: "athlete_race_links",
    columns: [
      "race_id",
      "local_athlete_id",
      "athlete_ulid",
      "source",
      "match_confidence",
      "gn",
      "fn",
      "club",
      "birth_year",
      "gender",
      "country",
      "tags_json",
      "created_at",
      "updated_at",
    ],
  },
  {
    name: "athlete_external_bindings",
    columns: [
      "id",
      "athlete_ulid",
      "provider",
      "external_id",
      "external_label",
      "status",
      "submitted_by_user_id",
      "submitted_by_email",
      "submitted_by_name",
      "note",
      "reviewed_by_email",
      "reviewed_at",
      "created_at",
      "updated_at",
    ],
  },
  {
    name: "app_notifications",
    columns: [
      "id",
      "audience_role",
      "event_type",
      "actor_email",
      "actor_name",
      "athlete_ulid",
      "binding_id",
      "provider",
      "external_id",
      "message_data",
      "read_by_json",
      "dismissed_by_json",
      "created_at",
    ],
  },
];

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
  return parts.length > 0 ? parts.join(" || ") : "''";
};

const formatSqlValue = (val: unknown, forceText: boolean): string => {
  if (val === null || val === undefined) {
    return "NULL";
  }
  if (forceText) {
    return formatSqlString(String(val));
  }
  if (typeof val === "bigint") {
    return val.toString();
  }
  if (typeof val === "number") {
    return Number.isFinite(val) ? String(val) : "NULL";
  }
  return formatSqlString(String(val));
};

export const formatExportHelp = (): string =>
  `Export local SQLite database to Cloudflare D1-compatible SQL seed file

Usage:
  node cli/export_sqlite_to_d1.ts [--sqlite-path <path>] [--out <path>]

Options:
  --sqlite <path>       Source SQLite database (default: server/t0.db, env: T0_SQLITE_PATH)
  --sqlite-path <path>  Alias for --sqlite
  --out <path>          Output SQL file (default: ./d1_seed.sql)
  -h, --help            Show this help text
`;

export const parseExportArgs = (
  args: string[],
  env: Record<string, string | undefined> =
    typeof process !== "undefined" && process.env ? process.env : {},
): ExportD1Config => {
  const config: ExportD1Config = {
    sqlitePath: env.T0_SQLITE_PATH?.trim() || "server/t0.db",
    outPath: "./d1_seed.sql",
    help: false,
  };

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === "-h" || token === "--help") {
      config.help = true;
      continue;
    }
    const eqIdx = token.indexOf("=");
    const flag = eqIdx >= 0 ? token.slice(0, eqIdx) : token;
    const inlineVal = eqIdx >= 0 ? token.slice(eqIdx + 1) : undefined;

    const takeValue = (): string => {
      if (inlineVal !== undefined) return inlineVal;
      const next = args[++i];
      if (next === undefined) throw new Error(`Missing value for ${flag}`);
      return next;
    };

    switch (flag) {
      case "--sqlite":
      case "--sqlite-path":
        config.sqlitePath = takeValue().trim();
        break;
      case "--out":
        config.outPath = takeValue().trim();
        break;
      default:
        throw new Error(`Unknown CLI argument: "${token}"`);
    }
  }
  return config;
};

export const exportSqliteToD1Sql = (sqlitePath: string): {
  sql: string;
  counts: Record<string, number>;
} => {
  const db = new DatabaseSync(
    sqlitePath,
    { readBigInts: true, readOnly: true } as unknown as ConstructorParameters<
      typeof DatabaseSync
    >[1],
  );

  try {
    const existingTables = new Set(
      (
        db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all() as Array<{ name: string }>
      ).map((r) => r.name),
    );

    const lines: string[] = [
      `-- Nanotime D1 seed exported from ${sqlitePath} at ${Temporal.Now.instant().toString()}`,
      `-- 64-bit ns, seq, and deviation_ns columns are cast to TEXT strings.`,
      "",
    ];
    const counts: Record<string, number> = {};

    for (const table of TABLES) {
      if (!existingTables.has(table.name)) {
        counts[table.name] = 0;
        continue;
      }
      const colsSql = table.columns.join(", ");
      // Pre-upgrade databases have no chip counter column yet.
      const existingColumns = new Set((db.prepare(`PRAGMA table_info(${table.name})`).all() as { name: string }[]).map(c => c.name));
      const selectCols = table.columns.map(c => c === "elapsed_ns" && !existingColumns.has(c) ? "NULL AS elapsed_ns" : c).join(", ");
      const rows = db
        .prepare(`SELECT ${selectCols} FROM ${table.name}`)
        .all() as Array<Record<string, unknown>>;

      counts[table.name] = rows.length;
      if (rows.length === 0) continue;

      lines.push(`-- ${table.name} (${rows.length} rows)`);
      for (const row of rows) {
        const vals = table.columns.map((col) =>
          formatSqlValue(row[col], table.textCastColumns?.has(col) ?? false)
        );
        lines.push(
          `INSERT OR REPLACE INTO ${table.name} (${colsSql}) VALUES (${vals.join(", ")});`,
        );
      }
      lines.push("");
    }

    return { sql: lines.join("\n"), counts };
  } finally {
    db.close();
  }
};

const isMain = typeof process !== "undefined" && process.argv[1]
  ? pathToFileURL(process.argv[1]).href === import.meta.url
  : false;

if (isMain) {
  try {
    const config = parseExportArgs(process.argv.slice(2));
    if (config.help) {
      console.log(formatExportHelp());
    } else {
      const { sql, counts } = exportSqliteToD1Sql(config.sqlitePath);
      await writeFile(config.outPath, sql, "utf8");
      const total = Object.values(counts).reduce((a, b) => a + b, 0);
      console.log(
        JSON.stringify({
          event: "d1_export_complete",
          sqlitePath: config.sqlitePath,
          outPath: config.outPath,
          totalRows: total,
          counts,
        }),
      );
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
