/**
 * interactive.ts — GitHub → Codeberg sync wizard
 */
import * as p from "@clack/prompts";
import { Spinner } from "../utils/spinner.ts";
import kleur from "kleur";
import { GitHubClient, type GHRepo } from "../api/github.ts";
import { CodebergClient } from "../api/codeberg.ts";
import { syncBatch, formatSyncSummary, type SyncMode } from "../core/sync.ts";
import { resolveGhToken, resolveCodebergToken } from "../utils/resolve-token.ts";
import { log } from "../utils/logger.ts";
import { applyFilters, type Config } from "../utils/config.ts";
import { renderTable } from "../utils/table.ts";

function repoLabel(r: GHRepo): string {
  const tags: string[] = [];
  if (r.private)  tags.push(kleur.red("private"));
  if (r.fork)     tags.push(kleur.yellow("fork"));
  if (r.archived) tags.push(kleur.gray("archived"));
  if (r.language) tags.push(kleur.cyan(r.language));
  return r.full_name + (tags.length ? "  " + tags.join("  ") : "");
}

function repoHint(r: GHRepo): string {
  const mb     = r.size ? Math.round(r.size / 102.4) / 10 + "MB" : "?";
  const pushed = r.pushed_at ? new Date(r.pushed_at).toLocaleDateString() : "never";
  return `${r.stargazers_count} stars  ${r.forks_count} forks  ${mb}  pushed ${pushed}`;
}

export async function runInteractive(config: Config): Promise<void> {
  const ghToken= await resolveGhToken(config);
  const cbToken= await resolveCodebergToken(config);
  const gh      = new GitHubClient(ghToken);
  const cb      = new CodebergClient(cbToken, config.codeberg.baseUrl);

  log.header("iceberg — GitHub → Codeberg Sync");
  p.intro(kleur.bold().cyan("Sync GitHub → Codeberg"));

  const spinner = new Spinner();
  spinner.start("Fetching GitHub repositories...");
  let repos: GHRepo[] = [];
  try {
    repos = await gh.listRepos({
      visibility:   config.defaults.visibility,
      affiliation:  "owner,collaborator,organization_member",
      onProgress:   (n) => spinner.message(`Fetching... ${n} repos`),
    });
    // Apply global filters
    const raw = repos.length;
    repos = applyFilters(repos, config.filters);
    const hidden = raw - repos.length;
    spinner.stop(
      `Fetched ${kleur.bold(String(repos.length))} repositories` +
      (hidden > 0 ? kleur.gray(`  (${hidden} filtered)`) : ""),
    );
  } catch (err) {
    spinner.fail("Failed: " + (err instanceof Error ? err.message : String(err)));
    p.cancel("Cannot continue."); return;
  }

  if (!repos.length) { p.outro("No repositories found."); return; }

  // Rate limit check
  try {
    const rl = await gh.getRateLimit();
    if (rl.remaining < 100) log.warn(`GitHub rate limit low: ${rl.remaining}/${rl.limit} remaining`);
  } catch {}

  // Check existing CB repos for "already synced" hints
  spinner.start("Checking Codeberg...");
  let cbNames = new Set<string>();
  try {
    const cbRepos = await cb.listUserRepos();
    cbNames = new Set(cbRepos.map((r) => r.name.toLowerCase()));
    spinner.stop(`Codeberg has ${kleur.bold(String(cbRepos.length))} repos`);
  } catch {
    spinner.stop(kleur.gray("Could not fetch Codeberg repos (continuing)"));
  }

  // Filter selection
  const filterChoice = await p.select({
    message: "Which repositories to sync?",
    options: [
      { value: "missing", label: `Only missing  ${kleur.green("(recommended)")}`, hint: "Repos not yet on Codeberg" },
      { value: "all",     label: `All (${repos.length})` },
      { value: "owned",   label: "Only repos I own" },
      { value: "public",  label: "Only public" },
      { value: "private", label: "Only private" },
      { value: "pick",    label: "Let me pick manually" },
    ],
  });
  if (p.isCancel(filterChoice)) { p.cancel("Cancelled."); return; }

  let selected = repos;
  if (filterChoice === "missing")       selected = repos.filter((r) => !cbNames.has(r.name.toLowerCase()));
  else if (filterChoice === "owned")    selected = repos.filter((r) => r.owner.login === config.github.username);
  else if (filterChoice === "public")   selected = repos.filter((r) => !r.private);
  else if (filterChoice === "private")  selected = repos.filter((r) => r.private);
  else if (filterChoice === "pick") {
    const picked = await p.multiselect<string>({
      message: "Select repos (space to toggle, enter to confirm):",
      options: repos.map((r) => ({
        value: r.full_name,
        label: repoLabel(r),
        hint:  cbNames.has(r.name.toLowerCase())
          ? kleur.gray("already on Codeberg") + "  " + repoHint(r)
          : repoHint(r),
      })),
      required: true,
    });
    if (p.isCancel(picked)) { p.cancel("Cancelled."); return; }
    const s = new Set(picked as string[]);
    selected = repos.filter((r) => s.has(r.full_name));
  }
  if (!selected.length) { p.outro("No repos selected."); return; }

  // Skip archived?
  const numArchived = selected.filter((r) => r.archived).length;
  if (numArchived > 0) {
    const skip = await p.confirm({
      message: `${numArchived} archived repo(s) selected. Skip them?`,
      initialValue: true,
    });
    if (!p.isCancel(skip) && skip) selected = selected.filter((r) => !r.archived);
  }

  // Sync mode
  const mode = await p.select<SyncMode>({
    message: "Sync mode:",
    options: [
      {
        value: "migrate",
        label: "Migrate  " + kleur.green("(recommended)"),
        hint:  "Server-side clone via Codeberg API — fast, no local git needed",
      },
      {
        value: "clone-push",
        label: "Clone-push",
        hint:  "Bare-clone locally, push mirror to Codeberg — requires git",
      },
      {
        value: "push-mirror",
        label: "Push-mirror",
        hint:  "Configure Codeberg push-mirror remote on each repo",
      },
    ],
  });
  if (p.isCancel(mode)) { p.cancel("Cancelled."); return; }

  // Visibility override
  const visChoice = await p.select<string>({
    message: "Destination visibility:",
    options: [
      { value: "match", label: "Match source  " + kleur.green("(recommended)"), hint: "private stays private, public stays public" },
      { value: "private", label: "Force private" },
      { value: "public",  label: "Force public" },
    ],
  });
  if (p.isCancel(visChoice)) { p.cancel("Cancelled."); return; }

  const overwrite = await p.confirm({
    message: `Re-migrate repos already on Codeberg?`,
    initialValue: false,
  });
  if (p.isCancel(overwrite)) { p.cancel("Cancelled."); return; }

  // Preview table
  log.blank();
  console.log(renderTable(
    selected.slice(0, 12).map((r) => ({
      name:   kleur.bold(r.full_name),
      vis:    r.private ? kleur.red("private") : kleur.gray("public"),
      size:   r.size ? Math.round(r.size / 1024) + " MB" : "?",
      pushed: r.pushed_at ? new Date(r.pushed_at).toLocaleDateString() : "─",
    })),
    [
      { header: "REPO",   key: "name",   width: Math.max(20, ...selected.map((r) => r.full_name.length)) },
      { header: "VIS",    key: "vis",    width: 8 },
      { header: "SIZE",   key: "size",   width: 8, align: "right" },
      { header: "PUSHED", key: "pushed", width: 12, align: "right" },
    ],
    {
      title:  `Syncing ${selected.length} repo${selected.length !== 1 ? "s" : ""} → Codeberg`,
      footer: selected.length > 12 ? `… and ${selected.length - 12} more` : undefined,
    },
  ));
  log.blank();

  const confirm = await p.confirm({ message: `Proceed with sync?`, initialValue: true });
  if (p.isCancel(confirm) || !confirm) { p.cancel("Aborted."); return; }

  // Run sync
  log.blank();
  const visOverride = visChoice === "private" ? true : visChoice === "public" ? false : undefined;
  const cbUsername  = config.codeberg.username ?? "";

  const syncSpinner = new Spinner();
  syncSpinner.start(`Syncing 0 / ${selected.length}...`);

  const results = await syncBatch(
    selected,
    {
      mode:              mode as SyncMode,
      ghToken,
      cbToken,
      cbUsername,
      cbBaseUrl:         config.codeberg.baseUrl,
      private:           visOverride,
      overwrite:         overwrite as boolean,
      migrateIssues:     config.defaults.migrateIssues,
      migratePRs:        config.defaults.migratePRs,
      migrateWiki:       config.defaults.migrateWiki,
      migrateReleases:   config.defaults.migrateReleases,
      migrateLabels:     config.defaults.migrateLabels,
      migrateMilestones: config.defaults.migrateMilestones,
    },
    (done, total, result) => {
      const icon = result.status === "created" ? kleur.green("✓")
                 : result.status === "updated" ? kleur.cyan("↑")
                 : result.status === "skipped" ? kleur.gray("─")
                 : kleur.red("✗");
      syncSpinner.message(`${done}/${total}  ${icon} ${result.repo}`);
    },
  );

  syncSpinner.stop(`Done: ${selected.length} repos processed`);
  log.blank();

  const summary = formatSyncSummary(results);
  console.log(renderTable(
    [
      { stat: kleur.green("Created"),  val: String(summary.created) },
      { stat: kleur.cyan("Updated"),   val: String(summary.updated) },
      { stat: kleur.gray("Skipped"),   val: String(summary.skipped) },
      { stat: summary.failed > 0 ? kleur.red("Failed") : "Failed", val: String(summary.failed) },
    ],
    [
      { header: "RESULT",  key: "stat", width: 10 },
      { header: "COUNT",   key: "val",  width: 6, align: "right" },
    ],
    { title: "Sync Summary" },
  ));

  if (summary.failedRepos.length > 0) {
    log.blank();
    log.warn("Failed repos:");
    for (const r of summary.failedRepos) {
      log.error(`  ${r.repo}: ${r.message ?? "unknown error"}`);
    }
  }

  p.outro(kleur.green("✓ Sync complete.") + kleur.gray("  Run 'iceberg status' to verify."));
}
