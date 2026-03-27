/**
 * pull.ts — Codeberg → GitHub sync wizard
 *
 * Mirrors the interactive.ts flow but in the reverse direction:
 * fetches Codeberg repos, lets user select them, pushes to GitHub.
 */
import * as p from "@clack/prompts";
import { Spinner } from "../utils/spinner.ts";
import kleur from "kleur";
import { GitHubClient } from "../api/github.ts";
import { CodebergClient, type CBRepo } from "../api/codeberg.ts";
import { pullBatch, formatSyncSummary } from "../core/sync.ts";
import { resolveGhToken, resolveCodebergToken } from "../utils/resolve-token.ts";
import { log } from "../utils/logger.ts";
import type { Config } from "../utils/config.ts";
import { renderTable } from "../utils/table.ts";

export async function runPull(config: Config): Promise<void> {
  const ghToken= await resolveGhToken(config);
  const cbToken= await resolveCodebergToken(config);
  const gh      = new GitHubClient(ghToken);
  const cb      = new CodebergClient(cbToken, config.codeberg.baseUrl);

  log.header("iceberg — Codeberg → GitHub Sync");
  p.intro(kleur.bold().yellow("Sync Codeberg → GitHub"));

  const spinner = new Spinner();
  spinner.start("Fetching Codeberg repositories...");
  let cbRepos: CBRepo[] = [];
  try {
    cbRepos = await cb.listUserRepos((n) => spinner.message(`Fetching... ${n} repos`));
    spinner.stop(`Fetched ${kleur.bold(String(cbRepos.length))} Codeberg repositories`);
  } catch (err) {
    spinner.fail("Failed: " + (err instanceof Error ? err.message : String(err)));
    p.cancel("Cannot continue."); return;
  }

  if (!cbRepos.length) { p.outro("No Codeberg repositories found."); return; }

  // Check existing GH repos
  spinner.start("Checking GitHub...");
  let ghNames = new Set<string>();
  let ghLogin = "";
  try {
    const [ghRepos, ghUser] = await Promise.all([
      gh.listRepos({ visibility: "all", affiliation: "owner" }),
      gh.getAuthenticatedUser(),
    ]);
    ghNames = new Set(ghRepos.map((r) => r.name.toLowerCase()));
    ghLogin = ghUser.login;
    spinner.stop(`GitHub has ${kleur.bold(String(ghRepos.length))} repos  (logged in as ${kleur.bold(ghLogin)})`);
  } catch {
    spinner.stop(kleur.gray("Could not fetch GitHub repos (continuing)"));
  }

  // Filter selection
  const filterChoice = await p.select({
    message: "Which Codeberg repos to sync to GitHub?",
    options: [
      { value: "missing",  label: `Only missing  ${kleur.green("(recommended)")}`, hint: "CB repos not yet on GitHub" },
      { value: "all",      label: `All (${cbRepos.length})` },
      { value: "public",   label: "Only public" },
      { value: "private",  label: "Only private" },
      { value: "pick",     label: "Let me pick manually" },
    ],
  });
  if (p.isCancel(filterChoice)) { p.cancel("Cancelled."); return; }

  let selected = cbRepos;
  if (filterChoice === "missing")     selected = cbRepos.filter((r) => !ghNames.has(r.name.toLowerCase()));
  else if (filterChoice === "public") selected = cbRepos.filter((r) => !r.private);
  else if (filterChoice === "private")selected = cbRepos.filter((r) => r.private);
  else if (filterChoice === "pick") {
    const picked = await p.multiselect<string>({
      message: "Select repos (space to toggle, enter to confirm):",
      options: cbRepos.map((r) => ({
        value: r.full_name,
        label: r.full_name + (r.private ? "  " + kleur.red("private") : ""),
        hint:  ghNames.has(r.name.toLowerCase())
          ? kleur.gray("already on GitHub")
          : (r.description ?? ""),
      })),
      required: true,
    });
    if (p.isCancel(picked)) { p.cancel("Cancelled."); return; }
    const s = new Set(picked as string[]);
    selected = cbRepos.filter((r) => s.has(r.full_name));
  }
  if (!selected.length) { p.outro("No repos selected."); return; }

  // Visibility override
  const visChoice = await p.select<string>({
    message: "Destination visibility on GitHub:",
    options: [
      { value: "match",   label: "Match source  " + kleur.green("(recommended)") },
      { value: "private", label: "Force private" },
      { value: "public",  label: "Force public"  },
    ],
  });
  if (p.isCancel(visChoice)) { p.cancel("Cancelled."); return; }

  const overwrite = await p.confirm({
    message: "Force-push to repos already on GitHub?",
    initialValue: false,
  });
  if (p.isCancel(overwrite)) { p.cancel("Cancelled."); return; }

  // Preview table
  log.blank();
  console.log(renderTable(
    selected.slice(0, 12).map((r) => ({
      name: kleur.bold(r.full_name),
      vis:  r.private ? kleur.red("private") : kleur.gray("public"),
      onGH: ghNames.has(r.name.toLowerCase()) ? kleur.yellow("exists") : kleur.gray("new"),
      desc: (r.description ?? "").slice(0, 36),
    })),
    [
      { header: "REPO",        key: "name", width: Math.max(20, ...selected.map((r) => r.full_name.length)) },
      { header: "VIS",         key: "vis",  width: 8 },
      { header: "ON GITHUB",   key: "onGH", width: 10 },
      { header: "DESCRIPTION", key: "desc", width: 36 },
    ],
    {
      title:  `Syncing ${selected.length} repo${selected.length !== 1 ? "s" : ""} → GitHub`,
      footer: selected.length > 12 ? `… and ${selected.length - 12} more` : undefined,
    },
  ));
  log.blank();

  const confirm = await p.confirm({ message: "Proceed with sync?", initialValue: true });
  if (p.isCancel(confirm) || !confirm) { p.cancel("Aborted."); return; }

  log.blank();
  const visOverride = visChoice === "private" ? true : visChoice === "public" ? false : undefined;
  const cbBase      = (config.codeberg.baseUrl ?? "https://codeberg.org").replace(/\/$/, "");

  const pullSpinner = new Spinner();
  pullSpinner.start(`Syncing 0 / ${selected.length}...`);

  const results = await pullBatch(
    selected,
    {
      mode:        "clone-push",  // only mode that works for CB→GH
      direction:   "cb-to-gh",
      ghToken,
      cbToken,
      cbUsername:  config.codeberg.username ?? "",
      ghUsername:  ghLogin,
      cbBaseUrl:   cbBase,
      private:     visOverride,
      overwrite:   overwrite as boolean,
    },
    (done, total, result) => {
      const icon = result.status === "created" ? kleur.green("✓")
                 : result.status === "updated" ? kleur.cyan("↑")
                 : result.status === "skipped" ? kleur.gray("─")
                 : kleur.red("✗");
      pullSpinner.message(`${done}/${total}  ${icon} ${result.repo}`);
    },
  );

  pullSpinner.stop(`Done: ${selected.length} repos processed`);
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
      { header: "RESULT", key: "stat", width: 10 },
      { header: "COUNT",  key: "val",  width: 6, align: "right" },
    ],
    { title: "Pull Summary" },
  ));

  if (summary.failedRepos.length > 0) {
    log.blank();
    log.warn("Failed repos:");
    for (const r of summary.failedRepos) {
      log.error(`  ${r.repo}: ${r.message ?? "unknown error"}`);
    }
  }

  p.outro(kleur.green("✓ Pull complete.") + kleur.gray("  Run 'iceberg status' to verify."));
}
