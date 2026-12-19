#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import {
  hasProductionEnvArg,
  resolveWranglerCmd,
  wranglerEnv,
} from "./remote_cf.ts";

const cliDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(cliDir, "../..");

const HELP = `nt — Nanotime CLI

Usage:
  nt <command> [subcommand] [options]

Commands (all default to --env=local; pass --env=production for Cloudflare D1/R2/Worker):
  nt dev [opts]                         Start local dev servers (Node API + Vite app, or --cf)
  nt race repair <command>             Plan, simulate, apply or rollback reviewed local timing repairs
  nt race list [--env=production]       List races (local SQLite, or production D1)
  nt race config <id> [--env=production] Get/set race config via JSON (--json, --get, --set, --schema)
  nt race delete <id> [--env=production] Permanently delete a race (local SQLite, + D1/R2 in prod)
  nt org <subcommand> [--env=production] Manage orgs & operators (list | create | add-operator | remove-operator)
  nt emit poll [--env=production]       Poll Emit API into local SQLite, or trigger Worker in prod
  nt emit discover <race-id> [opts]     Discover stations from startlist tags or planned starts
  nt wrangler <args...>                 Run Wrangler with repo-local XDG_CONFIG_HOME (.wrangler/xdg)
  nt flag [--env=production] [opts]     Get or set athlete flags (DNS/DNF/DSQ/LPD/FIN)
  nt dnf [race-id] [--env=production]   Find highly likely DNF athletes (started/splits, no finish)
  nt tag racing-chips <race-id>         Discover racing chips and identify their bearers
  nt tag find-from-startgate <race-id>  Suggest likely chips for athletes without reads (from start-gate timing)
  nt prune [--delete --env=production]  Preview & delete out-of-range signals/raw incidents
  nt r2 seed [--env=production]         Seed per-race snapshots to local dir/R2, or EU R2 in prod
  nt d1 export [opts]                   Export local SQLite to D1 SQL dump
  nt eq import <id> [--env=production]  Import race (metadata, startlist, Emit) from EQ Timing
  nt eq verify [opts]                   Compare Nanotime results against EQ Timing
  nt elitetiming import <id>            Import a race (startlist + splits) from EliteTiming/NSF
  nt elitetiming verify [opts]          Compare Nanotime results against EliteTiming/NSF

Examples:
  nt race list --env=production
  nt race config --schema
  nt race config 01m9kc47jfktztms0x6rgpv8h7 --set timing.resolution=1 --env=production
  nt race delete 01m9ntfpvqad5n15c4fk35ezmk --env=production
  nt org add-operator "Tromsø Skiklubb Langrenn" timer@club.no --env=production
  nt eq import 85443 --env=production
  nt emit poll --eq-event 85443 --match-start-gate
  nt emit poll --env=production --once
  nt emit discover 01m9zqa0b2t4059d5ynjw670w1 --live
  nt wrangler whoami
  nt wrangler login
  nt flag --race 01m9kc47jfktztms0x6rgpv8h7 --bib 25 --set DNS --env=production
  nt dnf 01m9kc47jfktztms0x6rgpv8h7 --env=production
  nt tag find-from-startgate 01m9zqa0b2t4059d5ynjw670w1
  nt prune --delete --env=production
  nt r2 seed --env=production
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
      if (sub === "repair") return { script: resolve(cliDir, "repair_race.ts"), cwd: repoRoot, envFile: true, rest: tail };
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
    case "org":
      return {
        script: resolve(cliDir, "org.ts"),
        cwd: repoRoot,
        rest: [sub, ...tail].filter((x): x is string => x !== undefined),
      };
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
      if (sub === "import") {
        return {
          script: resolve(cliDir, "import_eq.ts"),
          cwd: repoRoot,
          rest: tail,
        };
      }
      if (sub === "verify") {
        return {
          script: resolve(cliDir, "verify_eq.ts"),
          cwd: resolve(repoRoot, "server"),
          rest: tail,
        };
      }
      throw new Error(
        `Unknown eq subcommand: ${sub ?? "(none)"}. Try: nt eq import <id> | nt eq verify --help`,
      );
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
    case "dnf":
      return {
        script: resolve(cliDir, "find_dnf.ts"),
        cwd: repoRoot,
        rest: [sub, ...tail].filter((x): x is string => x !== undefined),
      };
    case "tag":
      if (sub === "racing-chips") return { script: resolve(cliDir, "racing_chips.ts"), cwd: repoRoot, rest: tail };
      if (sub === "find-from-startgate") {
        return {
          script: resolve(cliDir, "suggest_chips.ts"),
          cwd: repoRoot,
          rest: tail,
        };
      }
      throw new Error(
        `Unknown tag subcommand: ${sub ?? "(none)"}. Try: nt tag find-from-startgate <race-id> --help | nt tag racing-chips --help`,
      );
    case "prune":
      return {
        script: resolve(cliDir, "prune.ts"),
        cwd: repoRoot,
        rest: [sub, ...tail].filter((x): x is string => x !== undefined),
      };
    case "emit":
      switch (sub) {
        case "poll":
          if (tail[0] === "remote" || hasProductionEnvArg(tail)) {
            const rest = tail[0] === "remote" ? tail.slice(1) : tail;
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
        case "discover":
          return {
            script: resolve(cliDir, "emit_discover.ts"),
            cwd: repoRoot,
            rest: tail,
          };
        default:
          throw new Error(
            `Unknown emit subcommand: ${sub ?? "(none)"}. Try: nt emit poll --help | nt emit discover --help`,
          );
      }
    case "poll": {
      const allArgs = [sub, ...tail].filter((x): x is string => x !== undefined);
      if (sub === "remote" || hasProductionEnvArg(allArgs)) {
        const rest = sub === "remote" ? tail : allArgs;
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
        rest: allArgs,
      };
    }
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
    case "wrangler": {
      const rest = [sub, ...tail].filter((x): x is string => x !== undefined);
      const w = resolveWranglerCmd(rest);
      const res = spawnSync(w.cmd, w.args, {
        cwd: repoRoot,
        env: wranglerEnv(),
        stdio: "inherit",
      });
      process.exit(res.status ?? 1);
    }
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
