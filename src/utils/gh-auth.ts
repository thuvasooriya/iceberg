/**
 * gh-auth.ts
 *
 * Integrates with the `gh` CLI to retrieve GitHub tokens without requiring
 * the user to manually create or paste a Personal Access Token.
 *
 * Strategy (in priority order):
 *  1. GH_TOKEN / GITHUB_TOKEN env vars (CI / scripted use)
 *  2. `gh auth token [--hostname H] [--user U]`  (interactive sessions)
 *  3. Stored manual token in iceberg keychain (fallback / no gh installed)
 *
 * Multi-account: `gh auth status` lists all logged-in accounts; we let the
 * user pick one when more than one exists on the same host.
 */

export interface GhAccount {
  hostname: string;
  user:     string;
  active:   boolean;
  scopes:   string[];
}

/** Spawn a process and return stdout trimmed, or throw on non-zero exit. */
async function run(cmd: string[]): Promise<string> {
  const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", stdin: "inherit" });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(err.trim() || `${cmd[0]} exited ${code}`);
  return out.trim();
}

/** Check if `gh` is installed. */
export async function ghCliAvailable(): Promise<boolean> {
  try { await run(["gh", "--version"]); return true; }
  catch { return false; }
}

/**
 * Parse `gh auth status` output into a list of accounts.
 * gh auth status writes to stderr; we capture both streams.
 */
export async function listGhAccounts(): Promise<GhAccount[]> {
  const proc = Bun.spawn(["gh", "auth", "status"], {
    stdout: "pipe",
    stderr: "pipe",
    stdin:  "inherit",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  await proc.exited;
  const raw = (stdout + "\n" + stderr).trim();

  // Parse block structure:
  //   github.com
  //     ✓ Logged in to github.com account alice (keyring)
  //     - Active account: true
  //     - Token scopes: 'repo', 'read:org'
  const accounts: GhAccount[] = [];
  let currentHost = "";

  for (const line of raw.split("\n")) {
    const hostMatch = line.match(/^([a-zA-Z0-9._-]+\.[a-zA-Z]{2,})\s*$/);
    if (hostMatch) { currentHost = hostMatch[1] ?? "github.com"; continue; }

    const loginMatch = line.match(/Logged in to \S+ account (\S+)/);
    if (loginMatch) {
      const user        = loginMatch[1] ?? "";
      const activeMatch = raw.match(new RegExp(`account ${user}[^\\n]*\\n[^\\n]*Active account: (true|false)`));
      const active      = activeMatch?.[1] === "true";
      const scopeMatch  = raw.match(/Token scopes: '([^']+(?:',\s*'[^']+)*)'/) ;
      const scopes      = scopeMatch
        ? scopeMatch[1]!.split(/[',\s]+/).map((s) => s.trim()).filter(Boolean)
        : [];
      accounts.push({ hostname: currentHost || "github.com", user, active, scopes });
    }
  }
  return accounts;
}

/**
 * Retrieve a token from gh CLI.
 * Optionally scoped to a specific hostname + user for multi-account setups.
 */
export async function getGhToken(hostname = "github.com", ghUser?: string): Promise<string> {
  // 1. Env var short-circuit
  const envToken = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN;
  if (envToken) return envToken;

  // 2. gh auth token
  const args = ["gh", "auth", "token", "--hostname", hostname];
  if (ghUser) args.push("--user", ghUser);
  return run(args);
}

/** Check that the gh CLI is logged in and has the required scopes. */
export async function validateGhScopes(
  required: string[],
  hostname = "github.com",
  ghUser?: string,
): Promise<{ ok: boolean; missing: string[]; scopes: string[] }> {
  const accounts = await listGhAccounts();
  const account  = accounts.find(
    (a) => a.hostname === hostname && (!ghUser || a.user === ghUser),
  ) ?? accounts.find((a) => a.hostname === hostname && a.active);

  if (!account) return { ok: false, missing: required, scopes: [] };

  const missing = required.filter((s) => !account.scopes.includes(s));
  return { ok: missing.length === 0, missing, scopes: account.scopes };
}

/**
 * Prompt the user to pick a gh account when multiple are available.
 * Returns the chosen account, or the only/active one if no choice needed.
 */
export async function pickGhAccount(
  prompt: (choices: GhAccount[]) => Promise<GhAccount | null>,
): Promise<GhAccount | null> {
  const accounts = await listGhAccounts();
  if (accounts.length === 0) return null;
  if (accounts.length === 1) return accounts[0] ?? null;
  const active = accounts.find((a) => a.active);
  if (active) return active;
  return prompt(accounts);
}
