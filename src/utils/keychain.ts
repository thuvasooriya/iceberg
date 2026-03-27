/**
 * keychain.ts
 *
 * Secure credential storage using the OS native keychain:
 *   macOS   → Keychain Services (via Security framework)
 *   Linux   → libsecret / gnome-keyring / KWallet
 *   Windows → Windows Credential Manager
 *
 * Uses @napi-rs/keyring — pre-built native binaries, no compilation.
 * Falls back to an in-memory store when keychain is unavailable (CI/headless).
 */

import { Entry } from "@napi-rs/keyring";

const SERVICE = "iceberg-cli";

/** All named credentials iceberg stores in the keychain. */
export type CredentialKey =
  | "codeberg-token"   // Codeberg PAT
  | "github-token";    // Manual GitHub PAT (only when not using gh CLI)

/** In-memory fallback for environments without a keychain (CI, containers). */
const memFallback = new Map<string, string>();

/**
 * Store a secret in the OS keychain.
 * The account label is used as the username within the service entry.
 */
export async function setSecret(key: CredentialKey, value: string): Promise<void> {
  try {
    const entry = new Entry(SERVICE, key);
    entry.setPassword(value);
  } catch (err) {
    // Keychain unavailable (headless CI, container, etc.) — use memory fallback
    if (process.env.DEBUG) {
      console.error(`[keychain] setSecret fallback for ${key}:`, err);
    }
    memFallback.set(key, value);
  }
}

/**
 * Retrieve a secret from the OS keychain.
 * Returns null if not found or keychain unavailable.
 */
export async function getSecret(key: CredentialKey): Promise<string | null> {
  // Env var override always wins (CI / scripted)
  const envOverride = getEnvOverride(key);
  if (envOverride) return envOverride;

  try {
    const entry = new Entry(SERVICE, key);
    const pwd = entry.getPassword();
    return pwd ?? null;
  } catch {
    // Not found or keychain unavailable
    return memFallback.get(key) ?? null;
  }
}

/**
 * Delete a secret from the keychain.
 * Silently ignores "not found" errors.
 */
export async function deleteSecret(key: CredentialKey): Promise<void> {
  try {
    const entry = new Entry(SERVICE, key);
    entry.deletePassword();
  } catch {
    // ignore — either not found or keychain unavailable
  }
  memFallback.delete(key);
}

/**
 * Check whether a credential exists without returning its value.
 */
export async function hasSecret(key: CredentialKey): Promise<boolean> {
  const val = await getSecret(key);
  return val !== null && val.length > 0;
}

/**
 * List all credentials currently stored (keys only — never values).
 * Checks each known key in sequence.
 */
export async function listStoredKeys(): Promise<CredentialKey[]> {
  const keys: CredentialKey[] = ["codeberg-token", "github-token"];
  const found: CredentialKey[] = [];
  for (const k of keys) {
    if (await hasSecret(k)) found.push(k);
  }
  return found;
}

/** Map env var names to credential keys. */
function getEnvOverride(key: CredentialKey): string | null {
  switch (key) {
    case "codeberg-token": return process.env.CODEBERG_TOKEN ?? null;
    case "github-token":   return process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN ?? null;
  }
}

/** Human-readable description of where a key is stored. */
export function keychainSource(key: CredentialKey): string {
  const env = getEnvOverride(key);
  if (env) {
    const varName = key === "github-token" ? "GH_TOKEN/GITHUB_TOKEN" : "CODEBERG_TOKEN";
    return `env:${varName}`;
  }
  if (memFallback.has(key)) return "memory (no keychain)";
  return process.platform === "darwin" ? "macOS Keychain"
       : process.platform === "linux"  ? "libsecret / gnome-keyring"
       : "Windows Credential Manager";
}
