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
 * Where a repository exists:
 *   both     — on GitHub AND Codeberg (possibly in sync)
 *   gh-only  — only on GitHub (not yet mirrored)
 *   cb-only  — only on Codeberg (not on GitHub)
 */
export type RepoLocation = "both" | "gh-only" | "cb-only";

/**
 * Sync freshness for repos that exist on both sides.
 *   synced  — Codeberg is up-to-date (or is a live mirror)
 *   stale   — GitHub pushed >1h more recently than Codeberg last updated
 *   unknown — can't determine (no push timestamps)
 */
export type SyncStatus = "synced" | "stale" | "unknown";

export interface RepoEntry {
  name:          string;              // repo name (without owner prefix)
  owner:         string;              // GitHub owner (or CB owner for cb-only)
  location:      RepoLocation;
  syncStatus:    SyncStatus | null;   // null when location !== "both"
  mirrorEnabled: boolean;
  ghRepo:        GHRepo | null;
  cbRepo:        CBRepo | null;
}

// ── Main ───────────────────────────────────────────────────────────────────

export async function runStatus(config: Config, filter?: string): Promise<void> {
  const ghToken = await resolveGhToken(config);
  const cbToken = await resolveCodebergToken(config);
  const gh = new GitHubClient(ghToken);
  const cb = new CodebergClient(cbToken, config.codeberg.baseUrl);

  // Fetch both sides in parallel with a Braille spinner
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
    // Clear spinner — the info box below is the single authoritative summary
    spinner.clear();
  } catch (err) {
    spinner.fail("Fetch failed: " + (err instanceof Error ? err.message : String(err)));
    return;
  }

  // Apply global filters to GitHub side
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

  // Pass 1: all GitHub repos
  for (const r of ghRepos) {
    if (filter && !r.full_name.toLowerCase().includes(filter.toLowerCase())) continue;
    const cbRepo = cbByName.get(`${cbOwner}/${r.name.toLowerCase()}`)
                ?? cbByName.get(r.name.toLowerCase())
                ?? null;
    entries.set(r.full_name, {
      name:          r.name,
      owner:         r.owner.login,
      location:      cbRepo ? "both" : "gh-only",
      syncStatus:    cbRepo ? computeSyncStatus(r, cbRepo) : null,
      mirrorEnabled: cbRepo?.mirror ?? false,
      ghRepo:        r,
      cbRepo,
    });
  }

  // Pass 2: Codeberg-only repos
  for (const r of cbRepos) {
    if (filter && !r.name.toLowerCase().includes(filter.toLowerCase())) continue;
    const ghRepo = ghByName.get(r.name.toLowerCase()) ?? null;
    if (!ghRepo) {
      entries.set(`(cb-only)/${r.name}`, {
        name:          r.name,
        owner:         r.owner.login,
        location:      "cb-only",
        syncStatus:    null,
        mirrorEnabled: r.mirror ?? false,
        ghRepo:        null,
        cbRepo:        r,
      });
    }
  }

  const all = Array.from(entries.values());

  // ── Stats ──────────────────────────────────────────────────────────────
  const counts = {
    both:   all.filter((e) => e.location === "both").length,
    ghOnly: all.filter((e) => e.location === "gh-only").length,
    cbOnly: all.filter((e) => e.location === "cb-only").length,
    synced: all.filter((e) => e.syncStatus === "synced").length,
    stale:  all.filter((e) => e.syncStatus === "stale").length,
  };

  log.blank();
  console.log(renderInfoBox([
    ["GitHub repos",    `${ghRepos.length}${excluded > 0 ? kleur.gray(`  (${excluded} filtered)`) : ""}`],
    ["Codeberg repos",  String(cbRepos.length)],
    ["On both",         kleur.green(String(counts.both))],
    ["GitHub only",     counts.ghOnly > 0 ? kleur.yellow(String(counts.ghOnly)) : String(counts.ghOnly)],
    ["Codeberg only",   counts.cbOnly > 0 ? kleur.cyan(String(counts.cbOnly))   : String(counts.cbOnly)],
    ["Stale",           counts.stale  > 0 ? kleur.red(String(counts.stale))     : String(counts.stale)],
    ["Auth (GitHub)",   config.github.source === "gh-cli"
      ? kleur.green("gh CLI") + kleur.gray(` (${config.github.ghUser ?? config.github.username})`)
      : kleur.gray("manual PAT -> keychain")],
    ["Auth (Codeberg)", kleur.green("keychain")],
  ], { title: "iceberg status" }));
  log.blank();

  if (!all.length) {
    log.dim("No repos match" + (filter ? ` filter "${filter}"` : "") + ".");
    return;
  }

  // ── Sort: gh-only first, then stale, then synced, then cb-only ─────────
  const locOrder: Record<RepoLocation, number> = { "gh-only": 0, both: 1, "cb-only": 2 };
  const syncOrder: Record<string, number>       = { stale: 0, unknown: 1, synced: 2 };
  all.sort((a, b) => {
    const locDiff = locOrder[a.location] - locOrder[b.location];
    if (locDiff !== 0) return locDiff;
    const ao = a.syncStatus ? (syncOrder[a.syncStatus] ?? 3) : 3;
    const bo = b.syncStatus ? (syncOrder[b.syncStatus] ?? 3) : 3;
    return ao - bo || a.name.localeCompare(b.name);
  });

  // ── Group by owner ────────────────────────────────────────────────────
  const byOwner = new Map<string, RepoEntry[]>();
  for (const e of all) {
    const grp = byOwner.get(e.owner) ?? [];
    grp.push(e);
    byOwner.set(e.owner, grp);
  }

  // ── Render per-owner tables ───────────────────────────────────────────
  for (const [owner, group] of byOwner) {
    const rows = group.map((e) => ({
      icon:     repoIcon(e),
      name:     kleur.bold(e.name),
      location: locationLabel(e.location),
      status:   syncStatusLabel(e.syncStatus, e.location),
      mirror:   e.mirrorEnabled ? kleur.cyan("pull") : e.cbRepo ? kleur.gray("clone") : kleur.gray("-"),
      pushed:   e.ghRepo?.pushed_at
        ? kleur.gray(new Date(e.ghRepo.pushed_at).toLocaleDateString())
        : e.cbRepo?.updated
          ? kleur.gray(new Date(e.cbRepo.updated).toLocaleDateString())
          : kleur.gray("-"),
      cb: e.cbRepo ? kleur.green("y") : kleur.gray("-"),
      gh: e.ghRepo ? kleur.green("y") : kleur.gray("-"),
    }));

    const namePad = Math.max(16, ...group.map((e) => e.name.length + 2));

    console.log(renderTable(rows, [
      { header: "",        key: "icon",     width: 1  },
      { header: "REPO",    key: "name",     width: namePad },
      { header: "GH",      key: "gh",       width: 2, align: "center" },
      { header: "CB",      key: "cb",       width: 2, align: "center" },
      { header: "STATUS",  key: "status",   width: 10 },
      { header: "MIRROR",  key: "mirror",   width: 5  },
      { header: "PUSHED",  key: "pushed",   width: 11, align: "right" },
    ], {
      title:  `${owner}/  (${group.length} repo${group.length !== 1 ? "s" : ""})`,
      padding: 1,
    }));
    log.blank();
  }

  // ── Footer hints ──────────────────────────────────────────────────────
  if (excluded > 0)
    log.dim(`${excluded} repos hidden by filters. Run 'iceberg filters' to manage.`);
  if (counts.ghOnly > 0)
    log.dim(`${counts.ghOnly} GitHub-only repos. Run 'iceberg sync' to copy to Codeberg.`);
  if (counts.cbOnly > 0)
    log.dim(`${counts.cbOnly} Codeberg-only repos. Run 'iceberg pull' to copy to GitHub.`);
  if (counts.stale > 0)
    log.dim(`${counts.stale} stale repos. Run 'iceberg sync --stale' to refresh.`);
}

// ── Helpers ────────────────────────────────────────────────────────────────

function computeSyncStatus(gh: GHRepo, cb: CBRepo): SyncStatus {
  if (cb.mirror) return "synced";
  const ghPush   = gh.pushed_at ? new Date(gh.pushed_at)  : null;
  const cbUpdate = cb.updated   ? new Date(cb.updated)    : null;
  if (!ghPush || !cbUpdate) return "unknown";
  return ghPush.getTime() - cbUpdate.getTime() > 3_600_000 ? "stale" : "synced";
}

function repoIcon(e: RepoEntry): string {
  if (e.ghRepo?.private || e.cbRepo?.private) return kleur.red("~");
  if (e.ghRepo?.fork)     return kleur.yellow("f");
  if (e.ghRepo?.archived) return kleur.gray("a");
  return " ";
}

function locationLabel(loc: RepoLocation): string {
  switch (loc) {
    case "both":    return kleur.green("both   ");
    case "gh-only": return kleur.yellow("gh-only");
    case "cb-only": return kleur.cyan("cb-only");
  }
}

function syncStatusLabel(status: SyncStatus | null, loc: RepoLocation): string {
  if (loc === "gh-only") return kleur.yellow("not synced");
  if (loc === "cb-only") return kleur.cyan("cb-only   ");
  switch (status) {
    case "synced":  return kleur.green("synced    ");
    case "stale":   return kleur.red("stale     ");
    case "unknown": return kleur.gray("unknown   ");
    default:        return kleur.gray("-         ");
  }
}
