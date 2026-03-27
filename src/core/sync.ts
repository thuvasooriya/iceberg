import { CodebergClient, type CBRepo } from "../api/codeberg.ts";
import { GitHubClient, type GHRepo } from "../api/github.ts";
import { cloneRepo, pushMirror, injectCreds } from "../utils/git.ts";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdirSync, rmSync } from "node:fs";

// ── Types ──────────────────────────────────────────────────────────────────

export type SyncMode =
  | "migrate"     // Codeberg API migrate (server-side clone)
  | "clone-push"  // local bare clone → git push --mirror
  | "push-mirror"; // Codeberg push-mirror remote

export type SyncDirection = "gh-to-cb" | "cb-to-gh";

export interface SyncOptions {
  mode:               SyncMode;
  direction?:         SyncDirection;  // default: "gh-to-cb"
  ghToken:            string;
  cbToken:            string;
  cbUsername:         string;
  ghUsername?:        string;
  cbBaseUrl?:         string;
  private?:           boolean;
  mirrorInterval?:    string;
  syncOnCommit?:      boolean;
  migrateIssues?:     boolean;
  migratePRs?:        boolean;
  migrateWiki?:       boolean;
  migrateReleases?:   boolean;
  migrateLabels?:     boolean;
  migrateMilestones?: boolean;
  destOwner?:         string;
  overwrite?:         boolean;
  verbose?:           boolean;
}

export interface SyncResult {
  repo:      string;
  direction: SyncDirection;
  status:    "created" | "updated" | "skipped" | "failed";
  message?:  string;
  destUrl?:  string;
}

// ── GitHub → Codeberg ─────────────────────────────────────────────────────

export async function syncRepo(ghRepo: GHRepo, opts: SyncOptions): Promise<SyncResult> {
  const dir      = opts.direction ?? "gh-to-cb";
  const cb       = new CodebergClient(opts.cbToken, opts.cbBaseUrl);
  const cbOwner  = opts.destOwner ?? opts.cbUsername;
  const name     = ghRepo.name;

  try {
    const existing = await cb.getRepo(cbOwner, name);

    if (existing && !opts.overwrite) {
      if (opts.mode === "migrate") {
        const synced = await cb.triggerMirrorSync(cbOwner, name);
        return {
          repo:     ghRepo.full_name,
          direction: dir,
          status:   "updated",
          destUrl:  existing.html_url,
          message:  synced ? "mirror sync triggered" : "already exists (use --overwrite to re-clone)",
        };
      }
      if (opts.mode === "push-mirror") {
        const synced = await cb.syncPushMirrors(cbOwner, name);
        return {
          repo:     ghRepo.full_name,
          direction: dir,
          status:   "updated",
          destUrl:  existing.html_url,
          message:  synced ? "push mirrors synced" : "no push mirrors configured",
        };
      }
      if (opts.mode === "clone-push") {
        await doClonePush({
          fromUrl:  ghRepo.clone_url,
          fromToken: opts.ghToken,
          toOwner:  cbOwner,
          toName:   name,
          cbToken:  opts.cbToken,
          cbBaseUrl: opts.cbBaseUrl,
        });
        return { repo: ghRepo.full_name, direction: dir, status: "updated", destUrl: existing.html_url, message: "force pushed" };
      }
      return { repo: ghRepo.full_name, direction: dir, status: "skipped", destUrl: existing.html_url, message: "already exists" };
    }

    // Create on Codeberg
    let cbRepo: CBRepo;
    if (opts.mode === "migrate") {
      const uid = await cb.getUid();
      cbRepo = await cb.migrateRepo({
        clone_addr:    ghRepo.clone_url,
        repo_name:     name,
        uid,
        repo_owner:    cbOwner,
        auth_username: "x-access-token",
        auth_password: opts.ghToken,
        private:       opts.private ?? ghRepo.private,
        description:   ghRepo.description ?? "",
        mirror:        false,
        wiki:          opts.migrateWiki       ?? false,
        milestones:    opts.migrateMilestones ?? false,
        labels:        opts.migrateLabels     ?? false,
        issues:        opts.migrateIssues     ?? false,
        pull_requests: opts.migratePRs        ?? false,
        releases:      opts.migrateReleases   ?? false,
        lfs:           true,
        service:       "git",
      });
    } else {
      cbRepo = await cb.createRepo({
        name,
        description: ghRepo.description ?? "",
        private:     opts.private ?? ghRepo.private,
      });
      await doClonePush({
        fromUrl:   ghRepo.clone_url,
        fromToken: opts.ghToken,
        toOwner:   cbOwner,
        toName:    name,
        cbToken:   opts.cbToken,
        cbBaseUrl: opts.cbBaseUrl,
      });
    }

    if (ghRepo.topics?.length) {
      await cb.updateTopics(cbOwner, name, ghRepo.topics).catch(() => {});
    }

    return { repo: ghRepo.full_name, direction: dir, status: "created", destUrl: cbRepo.html_url };
  } catch (err) {
    return {
      repo:      ghRepo.full_name,
      direction: dir,
      status:    "failed",
      message:   err instanceof Error ? err.message : String(err),
    };
  }
}

// ── Codeberg → GitHub ─────────────────────────────────────────────────────

export async function syncRepoToGitHub(cbRepo: CBRepo, opts: SyncOptions): Promise<SyncResult> {
  const gh      = new GitHubClient(opts.ghToken);
  const ghOwner = opts.ghUsername ?? opts.destOwner ?? "";
  const name    = cbRepo.name;
  const cbBase  = (opts.cbBaseUrl ?? "https://codeberg.org").replace(/\/$/, "");

  try {
    // Check if already on GitHub
    let ghRepo: GHRepo | null = null;
    try { ghRepo = await gh.getRepo(ghOwner, name); } catch {}

    if (ghRepo && !opts.overwrite) {
      if (opts.mode === "clone-push") {
        const cbCloneUrl = `${cbBase}/${cbRepo.owner.login}/${name}.git`;
        await doClonePush({
          fromUrl:   cbCloneUrl,
          fromToken: opts.cbToken,
          fromUser:  cbRepo.owner.login,
          toUrl:     ghRepo.clone_url,
          toToken:   opts.ghToken,
          toUser:    "x-access-token",
        });
        return { repo: cbRepo.full_name, direction: "cb-to-gh", status: "updated", destUrl: ghRepo.html_url, message: "force pushed" };
      }
      return { repo: cbRepo.full_name, direction: "cb-to-gh", status: "skipped", destUrl: ghRepo.html_url, message: "already exists on GitHub" };
    }

    // Create GitHub repo
    const created = await gh.createRepo({
      name,
      description: cbRepo.description ?? "",
      private:     opts.private ?? cbRepo.private,
      auto_init:   false,
    });

    // Clone-push content
    const cbCloneUrl = `${cbBase}/${cbRepo.owner.login}/${name}.git`;
    await doClonePush({
      fromUrl:   cbCloneUrl,
      fromToken: opts.cbToken,
      fromUser:  cbRepo.owner.login,
      toUrl:     created.clone_url,
      toToken:   opts.ghToken,
      toUser:    "x-access-token",
    });

    // Copy topics
    if (cbRepo.topics?.length) {
      await gh.replaceTopics(ghOwner, name, cbRepo.topics).catch(() => {});
    }

    return { repo: cbRepo.full_name, direction: "cb-to-gh", status: "created", destUrl: created.html_url };
  } catch (err) {
    return {
      repo:      cbRepo.full_name,
      direction: "cb-to-gh",
      status:    "failed",
      message:   err instanceof Error ? err.message : String(err),
    };
  }
}

// ── Clone-push helper ─────────────────────────────────────────────────────

interface ClonePushArgs {
  fromUrl:   string;
  fromToken?: string;
  fromUser?:  string;
  toUrl?:    string;
  toToken?:  string;
  toUser?:   string;
  // Codeberg-specific shorthand
  toOwner?:  string;
  toName?:   string;
  cbToken?:  string;
  cbBaseUrl?: string;
}

async function doClonePush(args: ClonePushArgs): Promise<void> {
  const tmpDir = join(tmpdir(), `iceberg-${Date.now()}-${args.toName ?? "repo"}`);
  mkdirSync(tmpDir, { recursive: true });
  try {
    const fromUser = args.fromUser ?? "x-access-token";
    const fromUrl  = args.fromToken
      ? injectCreds(args.fromUrl, fromUser, args.fromToken)
      : args.fromUrl;

    const cr = await cloneRepo(fromUrl, tmpDir, true);
    if (cr.code !== 0) throw new Error(`Clone failed: ${cr.stderr}`);

    let pushUrl: string;
    if (args.toUrl) {
      const toUser = args.toUser ?? "x-access-token";
      pushUrl = args.toToken
        ? injectCreds(args.toUrl, toUser, args.toToken)
        : args.toUrl;
    } else {
      // Codeberg shorthand
      const cbBase = (args.cbBaseUrl ?? "https://codeberg.org").replace(/\/$/, "");
      pushUrl = injectCreds(
        `${cbBase}/${args.toOwner}/${args.toName}.git`,
        args.toOwner ?? "",
        args.cbToken ?? "",
      );
    }

    const pr = await pushMirror(tmpDir, pushUrl);
    if (pr.code !== 0) throw new Error(`Push failed: ${pr.stderr}`);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

// ── Batch operations ─────────────────────────────────────────────────────

export async function syncBatch(
  repos: GHRepo[],
  opts: SyncOptions,
  onProgress?: (done: number, total: number, result: SyncResult) => void,
): Promise<SyncResult[]> {
  const results: SyncResult[] = [];
  const concurrency = 3;
  for (let i = 0; i < repos.length; i += concurrency) {
    const batch  = repos.slice(i, i + concurrency);
    const batchR = await Promise.all(batch.map((r) => syncRepo(r, opts)));
    for (const result of batchR) {
      results.push(result);
      onProgress?.(results.length, repos.length, result);
    }
  }
  return results;
}

export async function pullBatch(
  repos: CBRepo[],
  opts: SyncOptions,
  onProgress?: (done: number, total: number, result: SyncResult) => void,
): Promise<SyncResult[]> {
  const results: SyncResult[] = [];
  const concurrency = 3;
  for (let i = 0; i < repos.length; i += concurrency) {
    const batch  = repos.slice(i, i + concurrency);
    const batchR = await Promise.all(batch.map((r) => syncRepoToGitHub(r, opts)));
    for (const result of batchR) {
      results.push(result);
      onProgress?.(results.length, repos.length, result);
    }
  }
  return results;
}

export function formatSyncSummary(results: SyncResult[]) {
  return {
    created:     results.filter((r) => r.status === "created").length,
    updated:     results.filter((r) => r.status === "updated").length,
    skipped:     results.filter((r) => r.status === "skipped").length,
    failed:      results.filter((r) => r.status === "failed").length,
    failedRepos: results.filter((r) => r.status === "failed"),
  };
}
