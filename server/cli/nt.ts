#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const cliDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(cliDir, "../..");

const HELP = `nt — Nanotime CLI

Usage:
  nt <command> [subcommand] [options]

Commands (all default to local SQLite; pass --remote for production D1/R2/Worker):
  nt dev [opts]                   Start local dev servers (Node API + Vite app, or --cf)
  nt race list [--remote]         List races (local SQLite, or remote D1 with --remote)
  nt race config <id> [--remote]  Get/set race config via JSON (--json, --get, --set, --schema)
  nt race delete <id> [--remote]  Permanently delete a race (local SQLite, + D1/R2 with --remote)
  nt emit poll [--remote]         Poll Emit API into local SQLite, or trigger Worker with --remote
  nt flag [--remote] [opts]       Get or set athlete flags (DNS/DNF/DSQ/LPD/COM)
  nt prune [--delete --remote]    Preview & delete out-of-range signals/raw incidents
  nt r2 seed [--remote]           Seed per-race snapshots to local dir/R2, or EU R2 with --remote
  nt d1 export [opts]             Export local SQLite to D1 SQL dump
  nt eq verify [opts]             Compare Nanotime results against EQ Timing
  nt elitetiming import <id>      Import a race (startlist + splits) from EliteTiming/NSF
  nt elitetiming verify [opts]    Compare Nanotime results against EliteTiming/NSF

Examples:
  nt race list --remote
  nt race config --schema
  nt race config 01m9kc47jfktztms0x6rgpv8h7 --set timing.resolution=1 --remote
  nt race delete 01m9ntfpvqad5n15c4fk35ezmk --remote
  nt emit poll --eq-event 85443 --match-start-gate
  nt emit poll --remote --once
  nt flag --race 01m9kc47jfktztms0x6rgpv8h7 --bib 25 --set DNS --remote
  nt prune --delete --remote
  nt r2 seed --remote
`;

interface Route {
  script: string;
  cwd: string;
  envFile?: boolean;
  rest: string[];
}

const resolveRoute = (argv: string[]): Route | null => {
  const [cmd, sub, ...tail] = argv;
  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
    return null;
  }

  switch (cmd) {
    case "dev":
      return {
        script: resolve(cliDir, "dev.ts"),
        cwd: repoRoot,
        rest: [sub, ...tail].filter((x): x is string => x !== undefined),
      };
    case "race":
      if (sub === "list") {
        return {
          script: resolve(cliDir, "race_list.ts"),
          cwd: repoRoot,
          rest: tail,
        };
      }
      if (sub === "config") {
        return {
          script: resolve(cliDir, "race_config.ts"),
          cwd: repoRoot,
          rest: tail,
        };
      }
      if (sub === "delete") {
        return {
          script: resolve(cliDir, "race_delete.ts"),
          cwd: repoRoot,
          rest: tail,
        };
      }
      throw new Error(
        `Unknown race subcommand: ${sub ?? "(none)"}. Try: nt race list | nt race config <id> | nt race delete <id>`,
      );
    case "elitetiming":
    case "nsf":
      if (sub === "import") {
        return {
          script: resolve(repoRoot, "server/ingest/elite/import_nsftiming.ts"),
          cwd: repoRoot,
          envFile: true,
          rest: tail,
        };
      }
      if (sub === "verify") {
        return {
          script: resolve(cliDir, "verify_elitetiming.ts"),
          cwd: repoRoot,
          envFile: true,
          rest: tail,
        };
      }
      throw new Error(
        `Unknown ${cmd} subcommand: ${sub ?? "(none)"}. Try: nt elitetiming import <id> | nt elitetiming verify --help`,
      );
    case "eq":
      if (sub === "verify") {
        return {
          script: resolve(cliDir, "verify_eq.ts"),
          cwd: resolve(repoRoot, "server"),
          rest: tail,
        };
      }
      throw new Error(`Unknown eq subcommand: ${sub ?? "(none)"}. Try: nt eq verify --help`);
    case "verify":
      return {
        script: resolve(cliDir, "verify_eq.ts"),
        cwd: resolve(repoRoot, "server"),
        rest: sub === "eq" ? tail : [sub, ...tail].filter((x): x is string => x !== undefined),
      };
    case "flag":
      return {
        script: resolve(cliDir, "set_flag.ts"),
        cwd: resolve(repoRoot, "server"),
        rest: [sub, ...tail].filter((x): x is string => x !== undefined),
      };
    case "prune":
      return {
        script: resolve(cliDir, "prune.ts"),
        cwd: repoRoot,
        rest: [sub, ...tail].filter((x): x is string => x !== undefined),
      };
    case "emit":
      if (sub === "poll") {
        if (tail[0] === "remote" || tail.includes("--remote")) {
          const rest = tail[0] === "remote"
            ? tail.slice(1)
            : tail.filter((a) => a !== "--remote");
          return {
            script: resolve(cliDir, "trigger_remote_poll.ts"),
            cwd: repoRoot,
            envFile: true,
            rest,
          };
        }
        return {
          script: resolve(cliDir, "poll_race.ts"),
          cwd: resolve(repoRoot, "server"),
          rest: tail,
        };
      }
      throw new Error(`Unknown emit subcommand: ${sub ?? "(none)"}. Try: nt emit poll --help`);
    case "poll":
      if (sub === "remote" || [sub, ...tail].includes("--remote")) {
        const rest = sub === "remote"
          ? tail
          : [sub, ...tail].filter((x): x is string => x !== undefined && x !== "--remote");
        return {
          script: resolve(cliDir, "trigger_remote_poll.ts"),
          cwd: repoRoot,
          envFile: true,
          rest,
        };
      }
      return {
        script: resolve(cliDir, "poll_race.ts"),
        cwd: resolve(repoRoot, "server"),
        rest: [sub, ...tail].filter((x): x is string => x !== undefined),
      };
    case "r2":
      if (sub === "seed") {
        return {
          script: resolve(cliDir, "seed_r2.ts"),
          cwd: repoRoot,
          rest: tail,
        };
      }
      throw new Error(`Unknown r2 subcommand: ${sub ?? "(none)"}. Try: nt r2 seed --help`);
    case "d1":
      if (sub === "export") {
        return {
          script: resolve(cliDir, "export_sqlite_to_d1.ts"),
          cwd: repoRoot,
          rest: tail,
        };
      }
      throw new Error(`Unknown d1 subcommand: ${sub ?? "(none)"}. Try: nt d1 export --help`);
    default:
      throw new Error(`Unknown command: ${cmd}. Run "nt --help" for usage.`);
  }
};

try {
  const route = resolveRoute(process.argv.slice(2));
  if (!route) {
    console.log(HELP);
    process.exit(0);
  }
  const nodeArgs = [
    ...(route.envFile ? ["--env-file-if-exists=.env"] : []),
    route.script,
    ...route.rest,
  ];
  const res = spawnSync(process.execPath, nodeArgs, {
    cwd: route.cwd,
    stdio: "inherit",
  });
  process.exit(res.status ?? 1);
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
