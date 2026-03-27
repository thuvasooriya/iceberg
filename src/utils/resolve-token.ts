/**
 * resolve-token.ts
 *
 * Runtime token resolution for both GitHub and Codeberg.
 * Checks env → keychain → gh CLI → legacy config in that order.
 * Tokens are NEVER stored in the config file — only in the OS keychain.
 */
import { getGhToken } from "./gh-auth.ts";
import { getSecret } from "./keychain.ts";
import type { Config } from "./config.ts";

export async function resolveGhToken(config: Config): Promise<string> {
  // 1. Env vars (CI / scripted)
  const env = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN;
  if (env) return env;

  // 2. gh CLI (preferred — token rotations handled automatically)
  if (config.github.source === "gh-cli") {
    return getGhToken(config.github.hostname ?? "github.com", config.github.ghUser);
  }

  // 3. Keychain (manual PAT path)
  const stored = await getSecret("github-token");
  if (stored) return stored;

  throw new Error("No GitHub token available. Run 'iceberg setup'.");
}

export async function resolveCodebergToken(config: Config): Promise<string> {
  // 1. Env var
  if (process.env.CODEBERG_TOKEN) return process.env.CODEBERG_TOKEN;

  // 2. Keychain
  const stored = await getSecret("codeberg-token");
  if (stored) return stored;

  // 3. Legacy migration: token was previously stored in config.json
  if (config.codeberg.token) {
    const { setSecret } = await import("./keychain.ts");
    await setSecret("codeberg-token", config.codeberg.token);
    return config.codeberg.token;
  }

  throw new Error("No Codeberg token found. Run 'iceberg setup'.");
}
