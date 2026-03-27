import { join } from "node:path";
import { homedir } from "node:os";
import { mkdirSync } from "node:fs";
import { getSecret } from "./keychain.ts";

export interface Config {
  github: {
    /** Token source: "gh-cli" uses `gh auth token`, "manual" uses keychain */
    source: "gh-cli" | "manual";
    username?: string;
    hostname?: string;  // e.g. "github.com" or a GHES host
    ghUser?: string;    // specific --user for gh auth token (multi-account)
    /** @deprecated — tokens are now stored in keychain. Only used for legacy migration. */
    token?: string;
  };
  codeberg: {
    username?: string;
    baseUrl: string;
    /** @deprecated — tokens are now stored in keychain. Only used for legacy migration. */
    token?: string;
  };
  defaults: {
    visibility: "public" | "private" | "all";
    mirrorInterval: string;
    syncOnCommit: boolean;
    migrateIssues: boolean;
    migratePRs: boolean;
    migrateWiki: boolean;
    migrateReleases: boolean;
    migrateLabels: boolean;
    migrateMilestones: boolean;
  };
  /**
   * Filters applied globally to the GitHub repo list.
   * Repos matching any filter are excluded from status/sync.
   */
  filters: {
    excludeOwners:   string[];
    excludePatterns: string[];
    excludeForks:    boolean;
    excludeArchived: boolean;
  };
}

const CONFIG_DIR  = join(homedir(), ".config", "iceberg");
const CONFIG_FILE = join(CONFIG_DIR, "config.json");

export const DEFAULT_CONFIG: Config = {
  github:   { source: "gh-cli", hostname: "github.com" },
  codeberg: { baseUrl: "https://codeberg.org" },
  defaults: {
    visibility:         "all",
    mirrorInterval:     "8h",
    syncOnCommit:       true,
    migrateIssues:      false,
    migratePRs:         false,
    migrateWiki:        false,
    migrateReleases:    false,
    migrateLabels:      false,
    migrateMilestones:  false,
  },
  filters: {
    excludeOwners:   [],
    excludePatterns: [],
    excludeForks:    false,
    excludeArchived: false,
  },
};

export async function loadConfig(): Promise<Config | null> {
  try {
    const file = Bun.file(CONFIG_FILE);
    if (!(await file.exists())) return null;
    const raw = JSON.parse(await file.text()) as Partial<Config>;
    // Merge with defaults so new fields appear for existing config files
    const merged: Config = {
      ...DEFAULT_CONFIG,
      ...raw,
      github:   { ...DEFAULT_CONFIG.github,   ...raw.github },
      codeberg: { ...DEFAULT_CONFIG.codeberg, ...raw.codeberg },
      defaults: { ...DEFAULT_CONFIG.defaults, ...raw.defaults },
      filters:  { ...DEFAULT_CONFIG.filters,  ...raw.filters },
    };
    return merged;
  } catch { return null; }
}

/**
 * Save config — strips deprecated token fields before writing so
 * they are never persisted in plaintext after migration.
 */
export async function saveConfig(config: Config): Promise<void> {
  mkdirSync(CONFIG_DIR, { recursive: true });
  // Defensively strip any plaintext tokens before writing
  const safe: Config = {
    ...config,
    github:   { ...config.github,   token: undefined },
    codeberg: { ...config.codeberg, token: undefined },
  };
  await Bun.write(CONFIG_FILE, JSON.stringify(safe, null, 2));
}

export async function mergeConfig(partial: DeepPartial<Config>): Promise<Config> {
  const existing = (await loadConfig()) ?? DEFAULT_CONFIG;
  const merged: Config = {
    github:   { ...existing.github,   ...partial.github },
    codeberg: { ...existing.codeberg, ...partial.codeberg },
    defaults: { ...existing.defaults, ...partial.defaults },
    filters:  {
      ...existing.filters,
      ...partial.filters,
      excludeOwners:   (partial.filters?.excludeOwners   ?? existing.filters.excludeOwners)  as string[],
      excludePatterns: (partial.filters?.excludePatterns ?? existing.filters.excludePatterns) as string[],
    },
  };
  await saveConfig(merged);
  return merged;
}

export function configPath(): string { return CONFIG_FILE; }

/**
 * Resolve the Codeberg token at runtime.
 * Priority: CODEBERG_TOKEN env → keychain → legacy config field (migrates to keychain).
 */
export async function resolveCodebergToken(config: Config): Promise<string> {
  // 1. Env var (CI / scripted)
  if (process.env.CODEBERG_TOKEN) return process.env.CODEBERG_TOKEN;

  // 2. Keychain
  const stored = await getSecret("codeberg-token");
  if (stored) return stored;

  // 3. Legacy migration: token was previously stored in config.json
  if (config.codeberg.token) {
    // Silently migrate to keychain and remove from file
    const { setSecret } = await import("./keychain.ts");
    await setSecret("codeberg-token", config.codeberg.token);
    await mergeConfig({ codeberg: { token: undefined } });
    return config.codeberg.token;
  }

  throw new Error("No Codeberg token found. Run 'iceberg setup'.");
}

/** Apply configured filters to a list of GH repos. Returns filtered list. */
export function applyFilters<T extends {
  owner: { login: string };
  name: string;
  fork: boolean;
  archived: boolean;
}>(repos: T[], filters: Config["filters"]): T[] {
  const excludeOwners   = new Set(filters.excludeOwners.map((o) => o.toLowerCase()));
  const excludePatterns = filters.excludePatterns.map(globToRegex);
  return repos.filter((r) => {
    if (excludeOwners.has(r.owner.login.toLowerCase()))               return false;
    if (filters.excludeForks    && r.fork)                            return false;
    if (filters.excludeArchived && r.archived)                        return false;
    if (excludePatterns.some((re) => re.test(r.name.toLowerCase()))) return false;
    return true;
  });
}

function globToRegex(pattern: string): RegExp {
  const escaped = pattern
    .toLowerCase()
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`);
}

type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] };
