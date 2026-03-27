import * as p from "@clack/prompts";
import { Spinner } from "../utils/spinner.ts";
import kleur from "kleur";
import { GitHubClient } from "../api/github.ts";
import { CodebergClient } from "../api/codeberg.ts";
import { syncRepo, type SyncMode, type SyncOptions } from "../core/sync.ts";
import { resolveGhToken, resolveCodebergToken } from "../utils/resolve-token.ts";
import { log } from "../utils/logger.ts";
import { renderInfoBox } from "../utils/table.ts";
import type { Config } from "../utils/config.ts";

export async function runSyncOne(
  config: Config,
  repoArg?: string,
  modeArg?: string,
  opts: { overwrite?: boolean; verbose?: boolean } = {},
): Promise<void> {
  const ghToken= await resolveGhToken(config);
  const cbToken= await resolveCodebergToken(config);
  const gh      = new GitHubClient(ghToken);
  const cb      = new CodebergClient(cbToken, config.codeberg.baseUrl);
  log.header("iceberg — Single Repo Sync  (GitHub → Codeberg)");

  // Resolve owner + repo name
  let owner = "";
  let repoName = "";
  if (repoArg) {
    if (repoArg.includes("/")) {
      const parts = repoArg.split("/");
      owner    = parts[0] ?? "";
      repoName = parts[1] ?? "";
    } else {
      owner    = config.github.username ?? "";
      repoName = repoArg;
    }
  } else {
    const input = await p.text({
      message:  "GitHub repo (owner/name or just name):",
      validate: (v) => (v !== undefined && v.trim().length < 1 ? "Required" : undefined),
    });
    if (p.isCancel(input)) { p.cancel("Cancelled."); return; }
    const val = (input as string) ?? "";
    if (val.includes("/")) {
      const parts = val.split("/");
      owner    = parts[0] ?? "";
      repoName = parts[1] ?? "";
    } else {
      owner    = config.github.username ?? "";
      repoName = val;
    }
  }

  const spinner = new Spinner();
  spinner.start(`Fetching ${owner}/${repoName}...`);
  let ghRepo;
  try {
    ghRepo = await gh.getRepo(owner, repoName);
    spinner.stop(`Found: ${kleur.bold(ghRepo.full_name)}  ${ghRepo.private ? kleur.red("private") : kleur.gray("public")}`);
  } catch (err) {
    spinner.fail("Not found: " + (err instanceof Error ? err.message : String(err)));
    return;
  }

  const cbOwner = config.codeberg.username ?? owner;
  spinner.start("Checking Codeberg...");
  const existing = await cb.getRepo(cbOwner, repoName);
  spinner.stop(existing
    ? `Codeberg: ${kleur.cyan("exists")} → ${existing.html_url}`
    : `Codeberg: ${kleur.yellow("not found")} — will create`);

  log.blank();
  console.log(renderInfoBox([
    ["Repo",        ghRepo.full_name],
    ["Description", ghRepo.description ?? "(none)"],
    ["Visibility",  ghRepo.private ? kleur.red("private") : kleur.green("public")],
    ["Branch",      ghRepo.default_branch],
    ["Language",    ghRepo.language ?? "(none)"],
    ["Stars",       String(ghRepo.stargazers_count)],
    ["Size",        Math.round(ghRepo.size / 102.4) / 10 + " MB"],
    ["Pushed",      ghRepo.pushed_at ? new Date(ghRepo.pushed_at).toLocaleDateString() : "never"],
    ["Topics",      ghRepo.topics?.join(", ") || "(none)"],
    ["On Codeberg", existing ? kleur.green("✓ " + existing.html_url) : kleur.yellow("not yet")],
  ], { title: "Repository Info" }));
  log.blank();

  // Mode
  let mode: SyncMode;
  if (modeArg && ["migrate", "clone-push", "push-mirror"].includes(modeArg)) {
    mode = modeArg as SyncMode;
  } else {
    const m = await p.select<SyncMode>({
      message: "Sync mode:",
      options: [
        { value: "migrate",     label: "Migrate  " + kleur.green("(recommended)"), hint: "Server-side clone via Codeberg API" },
        { value: "clone-push",  label: "Clone + push",  hint: "Local bare clone → push mirror" },
        { value: "push-mirror", label: "Push mirror",   hint: "Codeberg push-mirror remote" },
      ],
    });
    if (p.isCancel(m)) { p.cancel("Cancelled."); return; }
    mode = m as SyncMode;
  }

  // Overwrite logic
  let overwrite = opts.overwrite ?? false;
  if (existing && !overwrite) {
    const action = await p.select({
      message: "Repo already on Codeberg. What to do?",
      options: [
        { value: "update",    label: "Trigger sync / update" },
        { value: "overwrite", label: kleur.yellow("Re-migrate (re-clone from scratch)") },
        { value: "skip",      label: kleur.gray("Skip") },
      ],
    });
    if (p.isCancel(action) || action === "skip") { p.cancel("Skipped."); return; }
    overwrite = action === "overwrite";
  }

  spinner.start(`Syncing ${ghRepo.name} via ${mode}...`);
  const result = await syncRepo(ghRepo, {
    mode,
    ghToken,
    cbToken,
    cbUsername:        cbOwner,
    cbBaseUrl:         config.codeberg.baseUrl,
    mirrorInterval:    config.defaults.mirrorInterval,
    syncOnCommit:      config.defaults.syncOnCommit,
    migrateIssues:     config.defaults.migrateIssues,
    migratePRs:        config.defaults.migratePRs,
    migrateWiki:       config.defaults.migrateWiki,
    migrateReleases:   config.defaults.migrateReleases,
    destOwner:         cbOwner,
    overwrite,
    verbose:           opts.verbose,
  } satisfies SyncOptions);

  if (result.status === "created" || result.status === "updated") {
    spinner.stop(kleur.green(`✓ ${result.status}: ${result.destUrl ?? "done"}`));
  } else if (result.status === "skipped") {
    spinner.stop(kleur.gray(`─ skipped: ${result.message}`));
  } else {
    spinner.fail(`✗ failed: ${result.message}`);
  }
}
