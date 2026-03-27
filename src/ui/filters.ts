import * as p from "@clack/prompts";
import kleur from "kleur";
import { loadConfig, saveConfig, type Config } from "../utils/config.ts";
import { GitHubClient } from "../api/github.ts";
import { CodebergClient } from "../api/codeberg.ts";
import { resolveGhToken, resolveCodebergToken } from "../utils/resolve-token.ts";
import { log } from "../utils/logger.ts";
import { Spinner } from "../utils/spinner.ts";

// ─── helpers ──────────────────────────────────────────────────────────────────

/** Deduplicated, sorted list of all owner logins across GH + CB repos */
async function fetchAllOwners(config: Config): Promise<string[]> {
  const ghToken = await resolveGhToken(config);
  const cbToken = await resolveCodebergToken(config);
  const gh = new GitHubClient(ghToken);
  const cb = new CodebergClient(cbToken, config.codeberg.baseUrl);

  const spinner = new Spinner("Fetching repo owners...");
  spinner.start();
  try {
    const [ghRepos, cbRepos] = await Promise.all([
      gh.listRepos({ visibility: "all", affiliation: "owner,collaborator,organization_member" }),
      cb.listUserRepos(),
    ]);
    spinner.clear();
    const owners = new Set<string>();
    for (const r of ghRepos) owners.add(r.owner.login.toLowerCase());
    for (const r of cbRepos) owners.add(r.owner.login.toLowerCase());
    return [...owners].sort();
  } catch (e) {
    spinner.fail("Could not fetch owners: " + (e instanceof Error ? e.message : String(e)));
    return [];
  }
}

/** Compact filter summary printed after every change */
function printFilterSummary(f: Config["filters"]): void {
  const row = (label: string, val: string) =>
    console.log("  " + kleur.gray(label.padEnd(20)) + val);

  console.log();
  console.log(kleur.bold("  Current filters"));
  console.log(kleur.gray("  " + "─".repeat(40)));
  row("Excluded owners:",
    f.excludeOwners.length
      ? f.excludeOwners.map((o) => kleur.yellow(o)).join(kleur.gray(", "))
      : kleur.gray("none"),
  );
  row("Excluded patterns:",
    f.excludePatterns.length
      ? f.excludePatterns.map((x) => kleur.yellow(x)).join(kleur.gray(", "))
      : kleur.gray("none"),
  );
  row("Exclude forks:",    f.excludeForks    ? kleur.yellow("yes") : kleur.gray("no"));
  row("Exclude archived:", f.excludeArchived ? kleur.yellow("yes") : kleur.gray("no"));
  console.log();
}

// ─── sub-flows ────────────────────────────────────────────────────────────────

/**
 * Unified owner exclusion manager.
 * Fetches all real owner names, renders a multiselect pre-checked with the
 * currently-excluded set, plus a "＋ Add manually" sentinel for unlisted names.
 * Saving diffs old vs new and reports added/removed in one step.
 */
async function manageOwners(config: Config): Promise<void> {
  const allOwners = await fetchAllOwners(config);
  const excludedSet = new Set(config.filters.excludeOwners);

  const options = allOwners.map((o) => ({
    value: o,
    label: o,
    hint:  excludedSet.has(o) ? kleur.yellow("excluded") : kleur.gray("included"),
  }));
  options.push({ value: "__add__", label: kleur.cyan("＋ Add owner manually"), hint: "" });

  const pick = await p.multiselect<string>({
    message:       "Select owners to EXCLUDE  (space = toggle, enter = save)",
    options,
    initialValues: config.filters.excludeOwners,
    required:      false,
  });
  if (p.isCancel(pick)) return;

  let chosen = (pick as string[]).filter((v) => v !== "__add__");

  // handle manual entry sentinel
  if ((pick as string[]).includes("__add__")) {
    const manual = await p.text({
      message:     "Owner/org login to exclude:",
      placeholder: "e.g. my-org or someuser",
      validate:    (v) => (v !== undefined && v.trim().length < 1 ? "Required" : undefined),
    });
    if (!p.isCancel(manual) && (manual as string).trim()) {
      const m = (manual as string).trim().toLowerCase();
      if (!chosen.includes(m)) chosen.push(m);
    }
  }

  const added   = chosen.filter((o) => !excludedSet.has(o));
  const removed = [...excludedSet].filter((o) => !chosen.includes(o));

  config.filters.excludeOwners = chosen;
  await saveConfig(config);

  if (added.length)   log.success(`Now excluded: ${added.join(", ")}`);
  if (removed.length) log.success(`Re-included:  ${removed.join(", ")}`);
  if (!added.length && !removed.length) log.info("No changes to excluded owners.");
}

/**
 * Unified pattern manager.
 * Existing patterns shown as multiselect (pre-checked = active).
 * Unchecking removes. Selecting "＋ Add new" appends a new pattern.
 * Both operations are committed together in one save.
 */
async function managePatterns(config: Config): Promise<void> {
  const existing = config.filters.excludePatterns;

  // If no patterns yet, skip straight to add
  let kept = [...existing];
  let addNew = existing.length === 0;

  if (existing.length > 0) {
    const options = existing.map((pat) => ({
      value: pat,
      label: pat,
      hint:  kleur.yellow("active"),
    }));
    options.push({ value: "__add__", label: kleur.cyan("＋ Add new pattern"), hint: "supports * wildcard" });

    const pick = await p.multiselect<string>({
      message:       "Active patterns  (uncheck to remove, ＋ to add)",
      options,
      initialValues: existing,
      required:      false,
    });
    if (p.isCancel(pick)) return;

    const selected = pick as string[];
    addNew = selected.includes("__add__");
    kept   = selected.filter((v) => v !== "__add__");

    const removed = existing.filter((p) => !kept.includes(p));
    if (removed.length) log.success(`Removed patterns: ${removed.join(", ")}`);
  }

  if (addNew) {
    const input = await p.text({
      message:     "Name pattern to exclude:",
      placeholder: "e.g. .github  or  test-*  or  *.old  (case-insensitive, * = wildcard)",
      validate:    (v) => (v !== undefined && v.trim().length < 1 ? "Required" : undefined),
    });
    if (!p.isCancel(input) && (input as string).trim()) {
      const pat = (input as string).trim().toLowerCase();
      if (!kept.includes(pat)) {
        kept.push(pat);
        log.success(`Added pattern: ${pat}`);
      } else {
        log.warn(`Pattern "${pat}" already exists.`);
      }
    }
  }

  config.filters.excludePatterns = kept;
  await saveConfig(config);
}

// ─── main ─────────────────────────────────────────────────────────────────────

export async function runFilters(): Promise<void> {
  const config = await loadConfig();
  if (!config) { log.error("Not configured. Run 'iceberg setup' first."); return; }

  log.header("iceberg — Filter Management");
  printFilterSummary(config.filters);

  while (true) {
    const f = config.filters;

    const action = await p.select({
      message: "What would you like to do?",
      options: [
        {
          value: "owners",
          label: "Manage excluded owners / orgs",
          hint: f.excludeOwners.length
            ? `${f.excludeOwners.length} excluded: ${f.excludeOwners.slice(0, 3).join(", ")}${f.excludeOwners.length > 3 ? " …" : ""}`
            : "none excluded",
        },
        {
          value: "patterns",
          label: "Manage excluded name patterns",
          hint: f.excludePatterns.length
            ? `${f.excludePatterns.length} active: ${f.excludePatterns.slice(0, 3).join(", ")}${f.excludePatterns.length > 3 ? " …" : ""}`
            : "none active  (supports * wildcard)",
        },
        {
          value: "toggle-forks",
          label: f.excludeForks ? "Stop excluding forked repos" : "Exclude all forked repos",
          hint:  f.excludeForks ? kleur.yellow("currently ON") : kleur.gray("currently off"),
        },
        {
          value: "toggle-archived",
          label: f.excludeArchived ? "Stop excluding archived repos" : "Exclude all archived repos",
          hint:  f.excludeArchived ? kleur.yellow("currently ON") : kleur.gray("currently off"),
        },
        { value: "clear", label: kleur.red("Clear ALL filters") },
        { value: "done",  label: "Done" },
      ],
    });
    if (p.isCancel(action) || action === "done") { p.outro("Done."); return; }

    if (action === "owners") {
      await manageOwners(config);
      printFilterSummary(config.filters);
      continue;
    }

    if (action === "patterns") {
      await managePatterns(config);
      printFilterSummary(config.filters);
      continue;
    }

    if (action === "toggle-forks") {
      config.filters.excludeForks = !config.filters.excludeForks;
      await saveConfig(config);
      log.success(`Exclude forks: ${config.filters.excludeForks ? kleur.yellow("enabled") : kleur.gray("disabled")}`);
      printFilterSummary(config.filters);
      continue;
    }

    if (action === "toggle-archived") {
      config.filters.excludeArchived = !config.filters.excludeArchived;
      await saveConfig(config);
      log.success(`Exclude archived: ${config.filters.excludeArchived ? kleur.yellow("enabled") : kleur.gray("disabled")}`);
      printFilterSummary(config.filters);
      continue;
    }

    if (action === "clear") {
      const confirm = await p.confirm({ message: "Clear ALL filters? This cannot be undone.", initialValue: false });
      if (p.isCancel(confirm) || !confirm) { p.cancel("Aborted."); continue; }
      config.filters = { excludeOwners: [], excludePatterns: [], excludeForks: false, excludeArchived: false };
      await saveConfig(config);
      log.success("All filters cleared.");
      printFilterSummary(config.filters);
      continue;
    }
  }
}

// ─── non-interactive helpers (used by CLI argument shortcuts) ─────────────────

export async function addExcludedOwner(owner: string): Promise<void> {
  const config = await loadConfig();
  if (!config) { log.error("Not configured."); return; }
  const o = owner.trim().toLowerCase();
  if (config.filters.excludeOwners.includes(o)) { log.warn(`${o} already excluded.`); return; }
  config.filters.excludeOwners.push(o);
  await saveConfig(config);
  log.success(`Excluded owner added: ${o}`);
}

export async function removeExcludedOwner(owner: string): Promise<void> {
  const config = await loadConfig();
  if (!config) { log.error("Not configured."); return; }
  const o = owner.trim().toLowerCase();
  const before = config.filters.excludeOwners.length;
  config.filters.excludeOwners = config.filters.excludeOwners.filter((x) => x !== o);
  if (config.filters.excludeOwners.length === before) { log.warn(`${o} was not in the exclusion list.`); return; }
  await saveConfig(config);
  log.success(`Excluded owner removed: ${o}`);
}
