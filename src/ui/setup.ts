import * as p from "@clack/prompts";
import { Spinner } from "../utils/spinner.ts";
import kleur from "kleur";
import { GitHubClient } from "../api/github.ts";
import { CodebergClient } from "../api/codeberg.ts";
import {
  ghCliAvailable,
  listGhAccounts,
  getGhToken,
  validateGhScopes,
  type GhAccount,
} from "../utils/gh-auth.ts";
import { saveConfig, loadConfig, configPath, DEFAULT_CONFIG, type Config } from "../utils/config.ts";
import { setSecret, keychainSource } from "../utils/keychain.ts";
import { log } from "../utils/logger.ts";
import { renderInfoBox } from "../utils/table.ts";

// Required GitHub scopes for iceberg to work
const REQUIRED_GH_SCOPES = ["repo"];

export async function runSetup(): Promise<Config | null> {
  log.header("iceberg — Setup Wizard");
  console.log(kleur.gray("Config: ") + kleur.dim(configPath()));
  console.log(kleur.gray("Tokens: ") + kleur.dim("stored in OS keychain (not in config file)"));
  log.blank();
  p.intro(kleur.bold().cyan("iceberg setup"));

  const existing = await loadConfig();

  // ── Step 1: GitHub auth ───────────────────────────────────────────────────
  const ghAvailable = await ghCliAvailable();
  let ghToken = "";
  let ghLogin = "";
  let ghSource: Config["github"]["source"] = "gh-cli";
  let ghHostname = "github.com";
  let ghUser: string | undefined;

  if (ghAvailable) {
    const accounts = await listGhAccounts();

    if (accounts.length > 0) {
      log.step("Detected gh CLI accounts:");
      for (const a of accounts) {
        const active = a.active ? kleur.green(" (active)") : "";
        const scopes = kleur.gray("  scopes: " + a.scopes.join(", "));
        console.log(`  ${kleur.cyan(a.user)} @ ${a.hostname}${active}`);
        console.log(scopes);
      }
      log.blank();

      const authChoice = await  p.select({ message: "GitHub authentication:",
        options: [
          {
            value: "gh-cli",
            label: "Use gh CLI token  " + kleur.green("(recommended)"),
            hint: accounts.length === 1
              ? `${accounts[0]!.user} @ ${accounts[0]!.hostname}`
              : `${accounts.length} accounts available`,
          },
          {
            value: "manual",
            label: "Enter a Personal Access Token manually",
            hint:  "Stored securely in OS keychain",
          },
        ],
      });
      if (p.isCancel(authChoice)) { p.cancel("Setup cancelled."); return null; }

      if (authChoice === "gh-cli") { ghSource = "gh-cli";

        let chosenAccount: GhAccount | null = null;
        if (accounts.length === 1) {
          chosenAccount = accounts[0]!;
        } else {
          const pick = await p.select({
            message: "Which GitHub account?",
            options: accounts.map((a) => ({
              value: `${a.hostname}::${a.user}`,
              label: `${a.user} @ ${a.hostname}`,
              hint:  a.active ? "active" : "",
            })),
          });
          if (p.isCancel(pick)) { p.cancel("Setup cancelled."); return null; }
          const [h, u] = (pick as string).split("::");
          chosenAccount = accounts.find((a) => a.hostname === h && a.user === u) ?? accounts[0]!;
        }

        ghHostname = chosenAccount.hostname;
        ghUser     = chosenAccount.user;

        const spinner = new Spinner();
        spinner.start("Checking token scopes...");
        const { ok, missing, scopes } = await validateGhScopes(REQUIRED_GH_SCOPES, ghHostname, ghUser);
        if (!ok) {
          spinner.stop(kleur.yellow(`⚠ Missing scopes: ${missing.join(", ")}`));
          console.log(kleur.gray(`  Current: ${scopes.join(", ")}`));
          console.log(kleur.gray(`  Fix:     gh auth refresh --scopes ${missing.join(",")}`));
          const cont = await p.confirm({ message: "Continue anyway (may fail on private repos)?" });
          if (p.isCancel(cont) || !cont) { p.cancel("Setup cancelled."); return null; }
        } else {
          spinner.stop(kleur.green("✓") + " Scopes OK: " + kleur.gray(scopes.join(", ")));
        }

        spinner.start("Retrieving token from gh CLI...");
        try {
          ghToken = await  getGhToken(ghHostname, ghUser);
          const u = await new GitHubClient(ghToken).validate();
          ghLogin = u.login;
          spinner.stop(kleur.green("✓") + " GitHub: " + kleur.bold(ghLogin) + kleur.gray("  (via gh CLI)"));
        } catch (err) {
          spinner.stop(kleur.red("✗") + " " + (err instanceof Error ? err.message : String(err)));
          p.cancel("Could not retrieve gh token."); return null;
        }
      } else {
        ghSource = "manual";
        const result = await askManualGhToken();
        if (!result) return null;
        ghToken = result.token;
        ghLogin = result.login;
      }
    } else {
      log.warn("gh CLI is installed but not logged in.");
      console.log(kleur.gray("  Run 'gh auth login' to authenticate, or enter a token manually."));
      log.blank();
      const result = await askManualGhToken();
      if (!result) return null;
      ghToken = result.token;
      ghLogin = result.login;
      ghSource = "manual";
    }
  } else {
    log.warn("gh CLI not found — falling back to manual token entry.");
    console.log(kleur.gray("  Install gh: https://cli.github.com"));
    log.blank();
    const result = await askManualGhToken();
    if (!result) return null;
    ghToken = result.token;
    ghLogin = result.login;
    ghSource = "manual";
  }

  // ── Step 2: Codeberg auth ─────────────────────────────────────────────────
  log.blank();
  const cbBaseUrl = await p.text({
    message:      "Codeberg base URL:",
    initialValue: existing?.codeberg?.baseUrl ?? "https://codeberg.org",
    placeholder:  "https://codeberg.org",
  });
  if (p.isCancel(cbBaseUrl)) { p.cancel("Setup cancelled."); return null; }

  log.blank();
  console.log(kleur.gray("  Get a token at: " + (cbBaseUrl as string) + "/user/settings/applications"));
  console.log(kleur.gray("  Required permissions: repository (read + write)"));
  const cbTokenRaw = await  p.password({ message:  "Codeberg API Token:",
    validate: (v) => (v !== undefined && v.trim().length < 10 ? "Token too short" : undefined),
  });
  if (p.isCancel(cbTokenRaw)) { p.cancel("Setup cancelled."); return null; }
  const cbToken = cbTokenRaw as string;

  const spinner2 = new Spinner();
  spinner2.start("Validating Codeberg token...");
  let cbLogin = "";
  let cbVersion = "";
  try {
    const client = new CodebergClient(cbToken, cbBaseUrl as string);
    const [u, v] = await Promise.all([client.validate(), client.getVersion().catch(() => "")]);
    cbLogin   = u.login;
    cbVersion = v;
    spinner2.stop(
      kleur.green("✓") + " Codeberg: " + kleur.bold(cbLogin) +
      (cbVersion ? kleur.gray(`  (Gitea ${cbVersion})`) : ""),
    );
  } catch (err) {
    spinner2.stop(kleur.red("✗") + " " + (err instanceof Error ? err.message : String(err)));
    const ok = await p.confirm({ message: "Continue anyway?" });
    if (p.isCancel(ok) || !ok) { p.cancel("Setup cancelled."); return null; }
  }

  // ── Step 3: Store tokens in keychain ─────────────────────────────────────
  const keychainSpinner = new Spinner();
  keychainSpinner.start("Storing tokens in OS keychain...");
  try {
    // Codeberg token → keychain
    await setSecret("codeberg-token", cbToken);
    // Manual GH token → keychain (gh-cli tokens are fetched live, not stored)
    if (ghSource === "manual" && ghToken) {
      await setSecret("github-token", ghToken);
    }
    const cbSource = keychainSource("codeberg-token");
    keychainSpinner.stop(kleur.green("✓") + " Tokens secured  " + kleur.gray(`(${cbSource})`));
  } catch (err) {
    keychainSpinner.stop(kleur.yellow("⚠ Keychain unavailable — tokens stored in memory only"));
    console.log(kleur.gray("  " + (err instanceof Error ? err.message : String(err))));
  }

  // ── Step 4: Save config (NO tokens in file) ───────────────────────────────
  const config: Config = {
    github: {
      source:   ghSource,
      username: ghLogin,
      hostname: ghHostname,
      ghUser:   ghUser,
      // token intentionally omitted — stored in keychain
    },
    codeberg: {
      username: cbLogin,
      baseUrl:  cbBaseUrl as string,
      // token intentionally omitted — stored in keychain
    },
    defaults: existing?.defaults ?? DEFAULT_CONFIG.defaults,
    filters:  existing?.filters  ?? DEFAULT_CONFIG.filters,
  };

  await saveConfig(config);

  log.blank();
  console.log(renderInfoBox([
    ["Config file",   configPath()],
    ["GitHub",        `${ghLogin}  ${kleur.gray("(" + (ghSource === "gh-cli" ? "gh CLI" : "manual PAT → keychain") + ")")}`],
    ["Codeberg",      `${cbLogin} @ ${(cbBaseUrl as string).replace("https://", "")}`],
    ["Token storage", kleur.green(keychainSource("codeberg-token"))],
  ], { title: "Setup Complete" }));

  p.outro(kleur.green("✓ Ready.  ") + kleur.gray("Run 'iceberg status' to check sync state."));
  return config;
}

// ── helpers ───────────────────────────────────────────────────────────────────

async function askManualGhToken(): Promise<{ token: string; login: string } | null> {
  console.log(kleur.gray("  Create at: https://github.com/settings/tokens  (need repo scope)"));
  console.log(kleur.gray("  Token will be stored in OS keychain, not in the config file."));
  const ghTokenRaw = await  p.password({ message:  "GitHub Personal Access Token:",
    validate: (v) => (v !== undefined && v.trim().length < 10 ? "Token too short" : undefined),
  });
  if (p.isCancel(ghTokenRaw)) { p.cancel("Setup cancelled."); return null; }

  const spinner = new Spinner();
  spinner.start("Validating GitHub token...");
  try {
    const u = await new GitHubClient(ghTokenRaw as string).validate();
    spinner.stop(kleur.green("✓") + " GitHub: " + kleur.bold(u.login));
    return { token: ghTokenRaw as string, login: u.login };
  } catch (err) {
    spinner.stop(kleur.red("✗") + " " + (err instanceof Error ? err.message : String(err)));
    const ok = await p.confirm({ message: "Continue anyway?" });
    if (p.isCancel(ok) || !ok) { p.cancel("Setup cancelled."); return null; }
    return { token: ghTokenRaw as string, login: "(unknown)" };
  }
}
