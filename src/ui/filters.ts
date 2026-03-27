import * as p from "@clack/prompts";
import kleur from "kleur";
import { loadConfig, saveConfig, type Config } from "../utils/config.ts";
import { log } from "../utils/logger.ts";

export async function runFilters(): Promise<void> {
  const config = await loadConfig();
  if (!config) { log.error("Not configured. Run 'iceberg setup' first."); return; }

  log.header("iceberg — Filter Management");
  log.blank();

  const f = config.filters;

  log.table([
    ["Excluded owners:",   f.excludeOwners.length  ? f.excludeOwners.join(", ")   : kleur.gray("(none)")],
    ["Excluded patterns:", f.excludePatterns.length ? f.excludePatterns.join(", ") : kleur.gray("(none)")],
    ["Exclude forks:",     f.excludeForks    ? kleur.yellow("yes") : kleur.gray("no")],
    ["Exclude archived:",  f.excludeArchived ? kleur.yellow("yes") : kleur.gray("no")],
  ]);
  log.blank();

  const action = await p.select({
    message: "What would you like to do?",
    options: [
      { value: "add-owner",    label: "Add an excluded owner/org" },
      { value: "remove-owner", label: "Remove an excluded owner/org" },
      { value: "add-pattern",  label: "Add a name pattern to exclude  (supports * wildcard)" },
      { value: "remove-pattern", label: "Remove a name pattern" },
      { value: "toggle-forks",    label: f.excludeForks    ? "Stop excluding forks"    : "Exclude all forked repos" },
      { value: "toggle-archived", label: f.excludeArchived ? "Stop excluding archived" : "Exclude all archived repos" },
      { value: "clear",        label: kleur.red("Clear all filters") },
      { value: "done",         label: "Done" },
    ],
  });
  if (p.isCancel(action) || action === "done") { p.outro("No changes."); return; }

  const filters = { ...config.filters };

  if (action === "add-owner") {
    const input = await p.text({
      message:     "Owner/org login to exclude:",
      placeholder: "e.g. my-org or someuser",
      validate:    (v) => (v !== undefined && v.trim().length < 1 ? "Required" : undefined),
    });
    if (p.isCancel(input)) return;
    const owner = (input as string).trim().toLowerCase();
    if (!filters.excludeOwners.includes(owner)) {
      filters.excludeOwners = [...filters.excludeOwners, owner];
      log.success(`Added excluded owner: ${owner}`);
    } else {
      log.warn(`${owner} is already in the exclusion list.`);
    }
  }

  else if (action === "remove-owner") {
    if (!filters.excludeOwners.length) { log.warn("No owners to remove."); return; }
    const pick = await p.multiselect<string>({
      message:  "Select owners to remove:",
      options:  filters.excludeOwners.map((o) => ({ value: o, label: o })),
      required: true,
    });
    if (p.isCancel(pick)) return;
    const removing = new Set(pick as string[]);
    filters.excludeOwners = filters.excludeOwners.filter((o) => !removing.has(o));
    log.success(`Removed: ${[...removing].join(", ")}`);
  }

  else if (action === "add-pattern") {
    const input = await p.text({
      message:     "Name pattern to exclude:",
      placeholder: "e.g. .github  or  test-*  or  *.old  (case-insensitive, * = wildcard)",
      validate:    (v) => (v !== undefined && v.trim().length < 1 ? "Required" : undefined),
    });
    if (p.isCancel(input)) return;
    const pat = (input as string).trim().toLowerCase();
    if (!filters.excludePatterns.includes(pat)) {
      filters.excludePatterns = [...filters.excludePatterns, pat];
      log.success(`Added pattern: ${pat}`);
    } else {
      log.warn(`Pattern "${pat}" already exists.`);
    }
  }

  else if (action === "remove-pattern") {
    if (!filters.excludePatterns.length) { log.warn("No patterns to remove."); return; }
    const pick = await p.multiselect<string>({
      message:  "Select patterns to remove:",
      options:  filters.excludePatterns.map((p) => ({ value: p, label: p })),
      required: true,
    });
    if (p.isCancel(pick)) return;
    const removing = new Set(pick as string[]);
    filters.excludePatterns = filters.excludePatterns.filter((p) => !removing.has(p));
    log.success(`Removed: ${[...removing].join(", ")}`);
  }

  else if (action === "toggle-forks") {
    filters.excludeForks = !filters.excludeForks;
    log.success(`Exclude forks: ${filters.excludeForks ? "enabled" : "disabled"}`);
  }

  else if (action === "toggle-archived") {
    filters.excludeArchived = !filters.excludeArchived;
    log.success(`Exclude archived: ${filters.excludeArchived ? "enabled" : "disabled"}`);
  }

  else if (action === "clear") {
    const confirm = await p.confirm({ message: "Clear ALL filters?", initialValue: false });
    if (p.isCancel(confirm) || !confirm) { p.cancel("Aborted."); return; }
    filters.excludeOwners   = [];
    filters.excludePatterns = [];
    filters.excludeForks    = false;
    filters.excludeArchived = false;
    log.success("All filters cleared.");
  }

  const updated: Config = { ...config, filters };
  await saveConfig(updated);
  p.outro(kleur.green("✓ Filters saved"));
}

/** Non-interactive: add an owner to the exclusion list */
export async function addExcludedOwner(owner: string): Promise<void> {
  const config = await loadConfig();
  if (!config) { log.error("Not configured."); return; }
  const o = owner.trim().toLowerCase();
  if (config.filters.excludeOwners.includes(o)) {
    log.warn(`${o} already excluded.`); return;
  }
  config.filters.excludeOwners.push(o);
  await saveConfig(config);
  log.success(`Excluded owner added: ${o}`);
}

/** Non-interactive: remove an owner from the exclusion list */
export async function removeExcludedOwner(owner: string): Promise<void> {
  const config = await loadConfig();
  if (!config) { log.error("Not configured."); return; }
  const o = owner.trim().toLowerCase();
  const before = config.filters.excludeOwners.length;
  config.filters.excludeOwners = config.filters.excludeOwners.filter((x) => x !== o);
  if (config.filters.excludeOwners.length === before) {
    log.warn(`${o} was not in the exclusion list.`); return;
  }
  await saveConfig(config);
  log.success(`Excluded owner removed: ${o}`);
}
