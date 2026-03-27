import kleur from "kleur";
import { GitHubClient, type GHRepo } from "../api/github.ts";
import { CodebergClient, type CBRepo } from "../api/codeberg.ts";
import { resolveGhToken, resolveCodebergToken } from "../utils/resolve-token.ts";
import { log } from "../utils/logger.ts";
import { applyFilters, type Config } from "../utils/config.ts";
import { renderTable, renderInfoBox } from "../utils/table.ts";
import { Spinner } from "../utils/spinner.ts";

// ── Types ──────────────────────────────────────────────────────────────────

/**
 * Where a repo lives — encodes both existence and freshness in one value.
 *
 *   github   repo is on GitHub only, never synced to Codeberg
 *   synced   on both, Codeberg is up to date
 *   stale    on both, GitHub has commits Codeberg doesn't reflect yet
 *   unknown  on both, but timestamps are missing so we can't tell
 *   berg     repo is on Codeberg only (not on GitHub)
 */
export type SyncState = "github" | "synced" | "stale" | "unknown" | "berg";

export interface RepoEntry {
  name:   string;
  owner:  string;
  state:  SyncState;
  ghRepo: GHRepo | null;
  cbRepo: CBRepo | null;
}

// ── Main ───────────────────────────────────────────────────────────────────

export async function runStatus(config: Config, filter?: string): Promise<void> {
  const ghToken = await resolveGhToken(config);
  const cbToken = await resolveCodebergToken(config);
  const gh = new GitHubClient(ghToken);
  const cb = new CodebergClient(cbToken, config.codeberg.baseUrl);

  const spinner = new Spinner("Fetching repositories...");
  spinner.start();
  let ghRepos: GHRepo[] = [];
  let cbRepos: CBRepo[] = [];
  try {
    [ghRepos, cbRepos] = await Promise.all([
      gh.listRepos({
        visibility:  config.defaults.visibility,
        affiliation: "owner,collaborator,organization_member",
      }),
      cb.listUserRepos(),
    ]);
    spinner.clear();
  } catch (err) {
    spinner.fail("Fetch failed: " + (err instanceof Error ? err.message : String(err)));
    return;
  }

  // Apply global filters
  const filteredGh = applyFilters(ghRepos, config.filters);
  const excluded   = ghRepos.length - filteredGh.length;
  ghRepos = filteredGh;

  // Build lookup maps
  const cbOwner  = (config.codeberg.username ?? "").toLowerCase();
  const cbByName = new Map<string, CBRepo>();
  for (const r of cbRepos) {
    cbByName.set(r.name.toLowerCase(), r);
    cbByName.set(`${r.owner.login.toLowerCase()}/${r.name.toLowerCase()}`, r);
  }
  const ghByName = new Map<string, GHRepo>();
  for (const r of ghRepos) {
    ghByName.set(r.name.toLowerCase(), r);
    ghByName.set(r.full_name.toLowerCase(), r);
  }

  // ── Build unified entry list ───────────────────────────────────────────
  const entries = new Map<string, RepoEntry>();

  for (const r of ghRepos) {
    if (filter && !r.full_name.toLowerCase().includes(filter.toLowerCase())) continue;
    const cbRepo = cbByName.get(`${cbOwner}/${r.name.toLowerCase()}`)
                ?? cbByName.get(r.name.toLowerCase())
                ?? null;
    entries.set(r.full_name, {
      name:   r.name,
      owner:  r.owner.login,
      state:  cbRepo ? computeState(r, cbRepo) : "github",
      ghRepo: r,
      cbRepo,
    });
  }

  for (const r of cbRepos) {
    if (filter && !r.name.toLowerCase().includes(filter.toLowerCase())) continue;
    const ghRepo = ghByName.get(r.name.toLowerCase()) ?? null;
    if (!ghRepo) {
      entries.set(`(cb-only)/${r.name}`, {
        name:   r.name,
        owner:  r.owner.login,
        state:  "berg",
        ghRepo: null,
        cbRepo: r,
      });
    }
  }

  const all = Array.from(entries.values());

  // ── Stats ──────────────────────────────────────────────────────────────
  const counts = {
    ghOnly:  all.filter((e) => e.state === "github").length,
    synced:  all.filter((e) => e.state === "synced").length,
    stale:   all.filter((e) => e.state === "stale").length,
    unknown: all.filter((e) => e.state === "unknown").length,
    cbOnly:  all.filter((e) => e.state === "berg").length,
  };
  const onBoth = counts.synced + counts.stale + counts.unknown;

  log.blank();
  console.log(renderInfoBox([
    ["GitHub repos",    `${ghRepos.length}${excluded > 0 ? kleur.gray(`  (${excluded} filtered)`) : ""}`],
    ["Codeberg repos",  String(cbRepos.length)],
    ["On both",         kleur.green(String(onBoth))],
    ["GitHub only",     counts.ghOnly  > 0 ? kleur.yellow(String(counts.ghOnly))  : String(counts.ghOnly)],
    ["Codeberg only",   counts.cbOnly  > 0 ? kleur.cyan(String(counts.cbOnly))    : String(counts.cbOnly)],
    ["Stale",           counts.stale   > 0 ? kleur.red(String(counts.stale))      : String(counts.stale)],
    ["Auth (GitHub)",   config.github.source === "gh-cli"
      ? kleur.green("gh CLI") + kleur.gray(` (${config.github.ghUser ?? config.github.username})`)
      : kleur.gray("manual PAT → keychain")],
    ["Auth (Codeberg)", kleur.green("keychain")],
  ], { title: "iceberg status" }));
  log.blank();

  if (!all.length) {
    log.dim("No repos match" + (filter ? ` filter "${filter}"` : "") + ".");
    return;
  }

  // ── Sort: gh-only → stale → unknown → synced → cb-only ────────────────
  const stateOrder: Record<SyncState, number> = {
    "github": 0,
    "stale":   1,
    "unknown": 2,
    "synced":  3,
    "berg": 4,
  };
  all.sort((a, b) => {
    const sd = stateOrder[a.state] - stateOrder[b.state];
    return sd !== 0 ? sd : a.name.localeCompare(b.name);
  });

  // ── Group by owner ─────────────────────────────────────────────────────
  const byOwner = new Map<string, RepoEntry[]>();
  for (const e of all) {
    const grp = byOwner.get(e.owner) ?? [];
    grp.push(e);
    byOwner.set(e.owner, grp);
  }

  // ── Render per-owner tables ────────────────────────────────────────────
  for (const [owner, group] of byOwner) {
    // namePad: floor wide enough for the longest name + all 3 badges worst-case
    // " · pvt · frk · axv" = 19 chars. Table auto-expands beyond this if needed.
    const namePad = Math.max(24, ...group.map((e) => e.name.length + 1));

    const rows = group.map((e) => ({
      name:   repoName(e),
      sync:   syncStateLabel(e.state),
      pushed: pushedLabel(e),
    }));

    console.log(renderTable(rows, [
      { header: "REPO",   key: "name",   width: namePad        },
      { header: "SYNC",   key: "sync",   width: 8, align: "center" },
      { header: "PUSHED", key: "pushed", width: 9, align: "right" },
    ], {
      title:   `${owner}/  (${group.length} repo${group.length !== 1 ? "s" : ""})`,
      padding: 1,
    }));
    log.blank();
  }

  // ── Footer hints ───────────────────────────────────────────────────────
  if (excluded > 0)
    log.dim(`${excluded} repos hidden by filters — run 'iceberg filters' to manage.`);
  if (counts.ghOnly > 0)
    log.dim(`${counts.ghOnly} GitHub-only — run 'iceberg sync' to copy to Codeberg.`);
  if (counts.cbOnly > 0)
    log.dim(`${counts.cbOnly} Codeberg-only — run 'iceberg pull' to copy to GitHub.`);
  if (counts.stale > 0)
    log.dim(`${counts.stale} stale — run 'iceberg sync' and re-sync those repos.`);
}

// ── Helpers ────────────────────────────────────────────────────────────────

/**
 * Derive a single SyncState from timestamps.
 * If Codeberg updated more than 1h behind the last GitHub push → stale.
 * If either timestamp is missing → unknown.
 * Otherwise → synced.
 */
function computeState(gh: GHRepo, cb: CBRepo): SyncState {
  const ghPush  = gh.pushed_at ? new Date(gh.pushed_at)  : null;
  const cbUpd   = cb.updated_at ? new Date(cb.updated_at) : null;
  if (!ghPush || !cbUpd) return "unknown";
  return ghPush.getTime() - cbUpd.getTime() > 3_600_000 ? "stale" : "synced";
}

/**
 * Repo name with inline badge tags appended after a middle dot (U+00B7).
 * Badges: pvt (red) · frk (yellow) · axv (gray)
 * Multiple badges are space-separated, each preceded by " · ".
 * All spacing is ASCII so column width stays stable.
 */
function repoName(e: RepoEntry): string {
  const isPrivate  = !!(e.ghRepo?.private  || e.cbRepo?.private);
  const isFork     = !!(e.ghRepo?.fork);
  const isArchived = !!(e.ghRepo?.archived || e.cbRepo?.archived);

  const badges: string[] = [];
  if (isPrivate)  badges.push(kleur.red("pvt"));
  if (isFork)     badges.push(kleur.yellow("frk"));
  if (isArchived) badges.push(kleur.gray("axv"));

  const dot = kleur.gray(" · ");
  const suffix = badges.length ? dot + badges.join(dot) : "";
  return kleur.bold(e.name) + suffix;
}

/** Single authoritative label — encodes both location and freshness */
function syncStateLabel(state: SyncState): string {
  switch (state) {
    case "github":  return kleur.yellow("github");
    case "synced":   return kleur.green("synced");
    case "stale":    return kleur.red("stale");
    case "unknown":  return kleur.gray("unknown");
    case "berg":  return kleur.cyan("berg");
  }
}

/**
 * Human-relative timestamp of last known activity.
 * Uses the most recent timestamp across both platforms.
 */
function pushedLabel(e: RepoEntry): string {
  const ghMs = e.ghRepo?.pushed_at  ? new Date(e.ghRepo.pushed_at).getTime()  : 0;
  const cbMs = e.cbRepo?.updated_at ? new Date(e.cbRepo.updated_at).getTime() : 0;
  const ms   = Math.max(ghMs, cbMs);
  if (!ms) return kleur.gray("—");

  const diff = Date.now() - ms;
  const m    = Math.floor(diff / 60_000);
  const h    = Math.floor(diff / 3_600_000);
  const d    = Math.floor(diff / 86_400_000);
  const w    = Math.floor(d / 7);
  const mo   = Math.floor(d / 30);
  const y    = Math.floor(d / 365);

  let label: string;
  if (m < 1)         label = "just now";
  else if (m < 60)   label = `${m}m ago`;
  else if (h < 24)   label = `${h}h ago`;
  else if (d < 7)    label = `${d}d ago`;
  else if (w < 5)    label = `${w}w ago`;
  else if (mo < 12)  label = `${mo}mo ago`;
  else               label = `${y}y ago`;

  // Fade out old/quiet repos
  if (mo >= 6 || y >= 1) return kleur.gray(label);
  return label;
}
