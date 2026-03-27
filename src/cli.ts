#!/usr/bin/env bun
import kleur from "kleur";
import { loadConfig, saveConfig, configPath } from "./utils/config.ts";
import { resolveGhToken, resolveCodebergToken } from "./utils/resolve-token.ts";
import { log } from "./utils/logger.ts";
import { renderInfoBox, renderTable } from "./utils/table.ts";
import { listStoredKeys, keychainSource } from "./utils/keychain.ts";
import { runSetup } from "./ui/setup.ts";
import { runInteractive } from "./ui/interactive.ts";
import { runPull } from "./ui/pull.ts";
import { runStatus } from "./ui/status.ts";
import { runSyncOne } from "./ui/repo.ts";
import { runCbManage } from "./ui/cb.ts";
import { runFilters, addExcludedOwner, removeExcludedOwner } from "./ui/filters.ts";
import { gitExists } from "./utils/git.ts";
import { ghCliAvailable, listGhAccounts } from "./utils/gh-auth.ts";

// Read version from package.json — single source of truth, no hardcoding
// Bun compile supports static JSON imports natively
import pkg from "../package.json";
const VERSION: string = pkg.version;

const USAGE = `
${kleur.bold().cyan("iceberg")} ${kleur.gray("v" + VERSION)} — GitHub ↔ Codeberg sync

${kleur.bold("USAGE")}
  iceberg [command] [options]

${kleur.bold("COMMANDS")}
  ${kleur.cyan("setup")}                       Configure tokens (auto-detects gh CLI)
  ${kleur.cyan("sync")}                        Interactive GitHub → Codeberg wizard
  ${kleur.cyan("sync <owner/repo>")}            Sync a single GitHub repo to Codeberg
  ${kleur.cyan("pull")}                        Interactive Codeberg → GitHub wizard
  ${kleur.cyan("status")}                      Bidirectional sync status (both platforms)
  ${kleur.cyan("status <filter>")}             Filter status by owner or name substring
  ${kleur.cyan("repos")}                       Manage your Codeberg repositories
  ${kleur.cyan("filters")}                     Manage global repo filters
  ${kleur.cyan("filters add <owner>")}          Exclude an owner/org from all views
  ${kleur.cyan("filters remove <owner>")}       Re-include an owner/org
  ${kleur.cyan("config")}                      Show current configuration
  ${kleur.cyan("config set <key> <value>")}     Set a config value
  ${kleur.cyan("auth")}                        Show auth status (GitHub + Codeberg)
  ${kleur.cyan("help")}                        Show this help

${kleur.bold("SYNC DIRECTIONS")}
  ${kleur.green("GitHub → Codeberg")}   ${kleur.gray("iceberg sync [repo]  —  migrate or clone-push")}
  ${kleur.yellow("Codeberg → GitHub")}   ${kleur.gray("iceberg pull         —  clone-push (requires git)")}

${kleur.bold("SYNC MODES")}  (--mode flag or interactive prompt)
  ${kleur.yellow("migrate")}      Server-side clone via Codeberg migrate API ${kleur.green("(recommended)")}
                 No local git needed. Supports issues, wiki, releases.
                 Note: codeberg.org disabled pull mirrors — this is a snapshot.
                 Re-run with --overwrite to refresh.
  ${kleur.yellow("clone-push")}   Bare-clone locally → git push --mirror. Requires git.
  ${kleur.yellow("push-mirror")}  Configure push-mirror remote on each repo.

${kleur.bold("SECURITY")}
  Tokens are stored in the ${kleur.green("OS keychain")} (macOS Keychain / libsecret / Windows Credential Manager).
  The config file ${kleur.gray("(~/.config/iceberg/config.json)")} contains ${kleur.underline("no secrets")}.
  Env overrides: ${kleur.gray("CODEBERG_TOKEN")}  ${kleur.gray("GH_TOKEN")}  ${kleur.gray("GITHUB_TOKEN")}

${kleur.bold("OPTIONS")}
  --mode <mode>       migrate | clone-push | push-mirror
  --overwrite         Re-migrate even if repo already exists
  --verbose, -v       Extra debug output
  --version           Print version

${kleur.bold("EXAMPLES")}
  iceberg setup
  iceberg sync
  iceberg sync thuvasooriya/aerospace --mode migrate
  iceberg pull
  iceberg status
  iceberg status thuvasooriya
  iceberg repos
  iceberg filters add awg-fyp-copy
  iceberg config set defaults.visibility public
  iceberg config set filters.excludeForks true
  iceberg auth

${kleur.bold("CONFIG KEYS")}  (use with 'config set')
  defaults.visibility        all | public | private
  defaults.mirrorInterval    8h | 24h | 168h
  defaults.syncOnCommit      true | false
  defaults.migrateIssues     true | false
  defaults.migrateWiki       true | false
  defaults.migrateReleases   true | false
  filters.excludeForks       true | false
  filters.excludeArchived    true | false
`.trim();

// ── Arg parsing ─────────────────────────────────────────────────────────────

interface Args {
  command:    string;
  positional: string[];
  flags: {
    mode?:     string;
    overwrite: boolean;
    verbose:   boolean;
    version:   boolean;
    help:      boolean;
  };
}

function parseArgs(argv: string[]): Args {
  const args = argv.slice(2);
  const flags: Args["flags"] = { overwrite: false, verbose: false, version: false, help: false };
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if      (a === "--version")              flags.version   = true;
    else if (a === "--help" || a === "-h")   flags.help      = true;
    else if (a === "--overwrite")            flags.overwrite = true;
    else if (a === "--verbose" || a === "-v") flags.verbose  = true;
    else if (a === "--mode" && args[i + 1]) flags.mode = args[++i] as string;
    else if (!a.startsWith("-"))            positional.push(a);
  }
  const command = positional.shift() ?? "";
  return { command, positional, flags };
}

async function requireConfig() {
  const c = await loadConfig();
  if (!c) {
    log.error("Not configured. Run 'iceberg setup' first.");
    process.exit(1);
  }
  // Validate tokens are accessible
  try {
    await resolveGhToken(c);
  } catch (err) {
    log.error("GitHub token not available: " + (err instanceof Error ? err.message : String(err)));
    log.info("Run 'iceberg setup' to reconfigure.");
    process.exit(1);
  }
  try {
    await resolveCodebergToken(c);
  } catch (err) {
    log.error("Codeberg token not available: " + (err instanceof Error ? err.message : String(err)));
    log.info("Run 'iceberg setup' to reconfigure.");
    process.exit(1);
  }
  return c;
}

// ── Main ────────────────────────────────────────────────────────────────────

async function main() {
  const { command, positional, flags } = parseArgs(Bun.argv);

  if (flags.version) { console.log(`iceberg v${VERSION}`); process.exit(0); }
  if (flags.help || command === "help") { console.log(USAGE); process.exit(0); }

  switch (command) {

    // ── setup ─────────────────────────────────────────────────────────────
    case "setup": case "configure": case "init":
      await runSetup();
      break;

    // ── sync (GH → CB) ───────────────────────────────────────────────────
    case "sync": case "mirror": {
      const config = await requireConfig();
      const repoArg = positional[0];
      if (repoArg) {
        if (flags.mode === "clone-push" && !(await gitExists())) {
          log.error("clone-push mode requires git to be installed.");
          process.exit(1);
        }
        await runSyncOne(config, repoArg, flags.mode, {
          overwrite: flags.overwrite,
          verbose:   flags.verbose,
        });
      } else {
        await runInteractive(config);
      }
      break;
    }

    // ── pull (CB → GH) ───────────────────────────────────────────────────
    case "pull": case "ingest": {
      const config = await requireConfig();
      if (!(await gitExists())) {
        log.error("'iceberg pull' requires git to be installed (clone-push mode).");
        log.info("Install git: https://git-scm.com");
        process.exit(1);
      }
      await runPull(config);
      break;
    }

    // ── status ────────────────────────────────────────────────────────────
    case "status": case "list": case "ls":
      await runStatus(await requireConfig(), positional[0]);
      break;

    // ── repos (Codeberg management) ──────────────────────────────────────
    case "repos": case "cb": case "codeberg":
      await runCbManage(await requireConfig());
      break;

    // ── filters ───────────────────────────────────────────────────────────
    case "filters": case "filter": {
      const sub = positional[0];
      if (!sub) {
        await runFilters();
      } else if (sub === "add" && positional[1]) {
        await addExcludedOwner(positional[1]!);
      } else if (sub === "remove" && positional[1]) {
        await removeExcludedOwner(positional[1]!);
      } else if (sub === "list" || sub === "show") {
        const config = await loadConfig();
        if (!config) { log.warn("No config."); break; }
        log.header("iceberg — Active Filters");
        console.log(renderInfoBox([
          ["Excluded owners",   config.filters.excludeOwners.length
            ? config.filters.excludeOwners.join(", ")
            : kleur.gray("(none)")],
          ["Excluded patterns", config.filters.excludePatterns.length
            ? config.filters.excludePatterns.join(", ")
            : kleur.gray("(none)")],
          ["Exclude forks",     config.filters.excludeForks    ? kleur.yellow("yes") : kleur.gray("no")],
          ["Exclude archived",  config.filters.excludeArchived ? kleur.yellow("yes") : kleur.gray("no")],
        ], { title: "Filters" }));
      } else {
        log.error(`Unknown filters subcommand: ${sub}`);
        log.info("Usage: iceberg filters [add|remove|list] [owner]");
        process.exit(1);
      }
      break;
    }

    // ── auth ──────────────────────────────────────────────────────────────
    case "auth": {
      log.header("iceberg — Auth Status");
      const config = await loadConfig();
      const ghAvail = await ghCliAvailable();
      const storedKeys = await listStoredKeys();

      // GitHub side
      if (!ghAvail) {
        log.warn("gh CLI not installed. Install from: https://cli.github.com");
      } else {
        const accounts = await listGhAccounts();
        if (!accounts.length) {
          log.warn("gh CLI installed but not logged in. Run: gh auth login");
        } else {
          log.blank();
          for (const a of accounts) {
            const active = a.active ? kleur.green(" ✓ active") : "";
            console.log(`  ${kleur.bold(a.user)} @ ${kleur.cyan(a.hostname)}${active}`);
            console.log(`  ${kleur.gray("scopes: " + a.scopes.join(", "))}`);
          }
        }
      }

      // Keychain status
      log.blank();
      console.log(renderInfoBox([
        ["GitHub auth",       config?.github.source === "gh-cli"
          ? kleur.green("gh CLI") + kleur.gray(` (${config?.github.ghUser ?? config?.github.username} @ ${config?.github.hostname})`)
          : storedKeys.includes("github-token")
            ? kleur.green("keychain  ") + kleur.gray(keychainSource("github-token"))
            : kleur.red("not configured")],
        ["Codeberg auth",     storedKeys.includes("codeberg-token")
          ? kleur.green("keychain  ") + kleur.gray(keychainSource("codeberg-token"))
          : kleur.red("not configured")],
        ["Config file",       configPath()],
        ["Tokens in config",  kleur.green("none — all secrets in keychain")],
        ["CB username",       config?.codeberg.username ?? kleur.gray("(unknown)")],
        ["GH username",       config?.github.username   ?? kleur.gray("(unknown)")],
      ], { title: "Auth & Security" }));
      break;
    }

    // ── config ────────────────────────────────────────────────────────────
    case "config": case "show": {
      const sub = positional[0];

      if (sub === "set") {
        const key = positional[1];
        const val = positional[2];
        if (!key || val === undefined) {
          log.error("Usage: iceberg config set <key> <value>");
          process.exit(1);
        }
        const config = await loadConfig();
        if (!config) { log.error("No config. Run 'iceberg setup' first."); process.exit(1); }
        const parts = key.split(".");
        if (parts.length !== 2) { log.error("Key format: section.field  e.g. defaults.visibility"); process.exit(1); }
        const [section, field] = parts as [string, string];
        if (!(section in config)) { log.error(`Unknown section: ${section}`); process.exit(1); }
        const target = (config as unknown as Record<string, Record<string, unknown>>)[section]!;
        const parsed: unknown = val === "true" ? true : val === "false" ? false : val;
        target[field] = parsed;
        await saveConfig(config);
        log.success(`${key} = ${val}`);
        break;
      }

      if (sub === "get") {
        const key = positional[1];
        if (!key) { log.error("Usage: iceberg config get <key>"); process.exit(1); }
        const config = await loadConfig();
        if (!config) { log.error("No config."); process.exit(1); }
        const parts = key.split(".");
        if (parts.length !== 2) { log.error("Key format: section.field"); process.exit(1); }
        const [section, field] = parts as [string, string];
        const val = ((config as unknown as Record<string, Record<string, unknown>>)[section] ?? {})[field];
        console.log(val !== undefined ? String(val) : kleur.gray("(not set)"));
        break;
      }

      // iceberg config  (show everything)
      const config = await loadConfig();
      if (!config) { log.warn("No config. Run 'iceberg setup'."); process.exit(1); }
      const storedKeys = await listStoredKeys();
      console.log(renderInfoBox([
        ["Config file",       configPath()],
        ["GH auth",           config.github.source === "gh-cli"
          ? kleur.green("gh CLI") + kleur.gray(` (${config.github.ghUser ?? config.github.username} @ ${config.github.hostname})`)
          : kleur.gray("manual PAT → keychain")],
        ["GH username",       config.github.username ?? "(unknown)"],
        ["CB username",       config.codeberg.username ?? "(unknown)"],
        ["CB URL",            config.codeberg.baseUrl],
        ["Token storage",     storedKeys.length > 0
          ? kleur.green(keychainSource("codeberg-token"))
          : kleur.yellow("keychain not configured (run setup)")],
        ["Visibility filter", config.defaults.visibility],
        ["Mirror interval",   config.defaults.mirrorInterval],
        ["Sync on commit",    String(config.defaults.syncOnCommit)],
        ["Migrate issues",    String(config.defaults.migrateIssues)],
        ["Migrate wiki",      String(config.defaults.migrateWiki)],
        ["Migrate releases",  String(config.defaults.migrateReleases)],
      ], { title: "iceberg config" }));
      log.blank();
      console.log(renderInfoBox([
        ["Excluded owners",   config.filters.excludeOwners.length  ? config.filters.excludeOwners.join(", ")  : kleur.gray("(none)")],
        ["Excluded patterns", config.filters.excludePatterns.length ? config.filters.excludePatterns.join(", ") : kleur.gray("(none)")],
        ["Exclude forks",     config.filters.excludeForks    ? kleur.yellow("yes") : kleur.gray("no")],
        ["Exclude archived",  config.filters.excludeArchived ? kleur.yellow("yes") : kleur.gray("no")],
      ], { title: "Filters" }));
      break;
    }

    // ── bare invocation ───────────────────────────────────────────────────
    case "": {
      log.blank();
      console.log(kleur.bold().cyan("  iceberg") + kleur.gray(" v" + VERSION + " — GitHub ↔ Codeberg"));
      console.log(kleur.gray("  Run with --help for full usage"));
      log.blank();
      const config = await loadConfig();
      if (!config) {
        log.warn("Not configured.");
        log.info("Run 'iceberg setup' to get started.");
      } else {
        const storedKeys = await listStoredKeys();
        console.log(renderInfoBox([
          ["GitHub",    config.github.source === "gh-cli"
            ? kleur.green("gh CLI") + kleur.gray(` (${config.github.ghUser ?? config.github.username})`)
            : kleur.gray("manual PAT → keychain")],
          ["Codeberg",  kleur.cyan(config.codeberg.username ?? "?") + kleur.gray(" @ " + config.codeberg.baseUrl)],
          ["Tokens",    storedKeys.length > 0 ? kleur.green("✓ stored in OS keychain") : kleur.yellow("not in keychain (run setup)")],
          ["Filters",   config.filters.excludeOwners.length
            ? kleur.yellow(config.filters.excludeOwners.length + " owners excluded")
            : kleur.gray("none active")],
        ]));
        log.blank();
        log.dim("iceberg sync       — GitHub → Codeberg");
        log.dim("iceberg pull       — Codeberg → GitHub");
        log.dim("iceberg status     — bidirectional status");
        log.dim("iceberg repos      — manage Codeberg repos");
        log.dim("iceberg filters    — manage exclusion filters");
        log.dim("iceberg --help     — full help");
      }
      break;
    }

    // ── unknown ───────────────────────────────────────────────────────────
    default:
      log.error(`Unknown command: ${command}`);
      console.log();
      console.log(USAGE);
      process.exit(1);
  }
}

main().catch((err) => {
  log.error(err instanceof Error ? err.message : String(err));
  if (process.env.DEBUG) console.error(err instanceof Error ? err.stack ?? "" : "");
  process.exit(1);
});
