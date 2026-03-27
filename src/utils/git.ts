/**
 * git.ts — Thin wrappers around the `git` CLI using Bun.spawn.
 * Prefer these over shelling out directly — they capture stderr cleanly.
 */

export interface SpawnResult { stdout: string; stderr: string; code: number }

export async function spawnGit(args: string[], cwd?: string): Promise<SpawnResult> {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    stdin:  "inherit",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout: stdout.trim(), stderr: stderr.trim(), code };
}

/** Returns true if `git` is available on PATH. */
export async function gitExists(): Promise<boolean> {
  try { const r = await spawnGit(["--version"]); return r.code === 0; }
  catch { return false; }
}

/**
 * Clone a repository.
 * bare=true uses --mirror (fetches all refs — required for push-mirror).
 */
export async function cloneRepo(url: string, dest: string, bare = false): Promise<SpawnResult> {
  return bare
    ? spawnGit(["clone", "--bare", "--mirror", url, dest])
    : spawnGit(["clone", "--progress", url, dest]);
}

/**
 * Push all refs to a mirror remote.
 * Creates (or updates) a remote named "iceberg-target" in the repo at repoPath.
 */
export async function pushMirror(repoPath: string, remoteUrl: string): Promise<SpawnResult> {
  await spawnGit(["remote", "add",     "iceberg-target", remoteUrl], repoPath).catch(() => {});
  await spawnGit(["remote", "set-url", "iceberg-target", remoteUrl], repoPath);
  return spawnGit(["push", "--mirror", "iceberg-target"], repoPath);
}

/**
 * Fetch all updates from origin (used to refresh a bare clone before re-pushing).
 */
export async function fetchAll(repoPath: string): Promise<SpawnResult> {
  return spawnGit(["fetch", "--all", "--prune"], repoPath);
}

/**
 * Add a push-mirror remote to an existing (non-bare) clone.
 * This permanently configures the local repo to also push to remoteUrl on every push.
 *
 * Usage:
 *   await addPushMirrorRemote("/path/to/repo", "https://codeberg.org/user/repo.git");
 *   then on each push:   git push iceberg-mirror --mirror
 */
export async function addPushMirrorRemote(repoPath: string, remoteUrl: string): Promise<void> {
  await spawnGit(["remote", "add",     "iceberg-mirror", remoteUrl], repoPath).catch(() => {});
  await spawnGit(["remote", "set-url", "iceberg-mirror", remoteUrl], repoPath);
}

/**
 * Run git config to set a key in the repo.
 */
export async function gitConfig(repoPath: string, key: string, value: string): Promise<void> {
  await spawnGit(["config", key, value], repoPath);
}

/**
 * Get the current HEAD branch name.
 */
export async function getDefaultBranch(repoPath: string): Promise<string> {
  const r = await spawnGit(["rev-parse", "--abbrev-ref", "HEAD"], repoPath);
  return r.stdout || "main";
}

/**
 * Inject credentials into a URL (HTTPS only).
 * e.g. injectCreds("https://github.com/user/repo.git", "x-access-token", "ghp_xxx")
 *   → "https://x-access-token:ghp_xxx@github.com/user/repo.git"
 */
export function injectCreds(url: string, username: string, token: string): string {
  if (!url.startsWith("https://")) return url;
  const encoded = encodeURIComponent(token);
  return url.replace("https://", `https://${encodeURIComponent(username)}:${encoded}@`);
}
