# iceberg

GitHub ↔ Codeberg bidirectional sync tool — built with Bun.

```
iceberg v1.2.0 — GitHub ↔ Codeberg sync
```

Sync, mirror, and manage repositories across both platforms from a single
interactive CLI. Supports GitHub → Codeberg migration and Codeberg → GitHub
clone-push, with a live status dashboard, per-repo management, and all
credentials stored in the OS keychain — never in plain text.

---

## Features

- **Bidirectional sync**: GitHub → Codeberg via API migrate or local clone-push;
  Codeberg → GitHub via clone-push
- **Status dashboard**: Side-by-side view of all repos on both platforms —
  "both", "gh-only", "cb-only", synced/stale
- **Secure credentials**: All tokens in the OS keychain (macOS Keychain,
  libsecret, Windows Credential Manager). Config file contains zero secrets.
- **gh CLI integration**: Reads your existing `gh auth` session — no PAT
  copy-paste needed for GitHub
- **Repo manager**: Create, edit, topic-tag, and delete Codeberg repos from CLI
- **Global filters**: Exclude owners, name patterns, forks, or archived repos
  from all views
- **Interactive wizards**: Step-by-step prompts for every sync operation
- **Single-repo mode**: `iceberg sync owner/repo` for targeted runs

---

## Install

**Prerequisites**: Bun ≥ 1.1, git, optionally `gh` CLI

```sh
git clone https://github.com/thuvasooriya/iceberg
cd iceberg
bun install
bun build index.ts --compile --outfile iceberg
cp iceberg ~/.local/bin/iceberg    # or /usr/local/bin/iceberg
```

Or rebuild and install in one step:

```sh
bun run build   # see package.json scripts
```

---

## Quick Start

```sh
# 1. Configure once — auto-detects gh CLI, stores tokens in keychain
iceberg setup

# 2. Check sync state across both platforms
iceberg status

# 3. Mirror GitHub repos to Codeberg
iceberg sync

# 4. Copy Codeberg repos to GitHub
iceberg pull
```

---

## Commands

```
iceberg setup                     Configure tokens and usernames
iceberg sync                      Interactive GitHub → Codeberg wizard
iceberg sync <owner/repo>         Sync a single GitHub repo to Codeberg
iceberg pull                      Interactive Codeberg → GitHub wizard
iceberg status                    Bidirectional status dashboard
iceberg status <filter>           Filter by owner or name substring
iceberg repos                     Manage Codeberg repositories
iceberg filters                   Interactive filter manager
iceberg filters add <owner>       Exclude owner/org from all views
iceberg filters remove <owner>    Re-include owner/org
iceberg config                    Show current configuration
iceberg config set <key> <value>  Set a config value
iceberg auth                      Show auth status for both platforms
iceberg help                      Show help
```

---

## Sync Modes

### migrate  (GitHub → Codeberg, recommended)

Uses the Codeberg `POST /repos/migrate` API to server-side clone the repo.
No local git required. Supports importing issues, wiki, milestones, labels,
and releases in one API call.

**Codeberg.org constraints** (known platform limits as of 2025):
- `service` must be `"git"` — the `"github"` service type is broken sitewide
- `mirror` must be `false` — pull mirrors are disabled sitewide
- Auth must use `auth_username` + `auth_password` (not `auth_token`)
- Re-run with `--overwrite` to refresh an existing repo (deletes and re-migrates)

### clone-push  (both directions)

Bare-clones the source locally with `git clone --mirror`, then pushes all
refs with `git push --mirror`. Requires `git` on PATH. Used automatically
for Codeberg → GitHub (no API migrate endpoint exists on GitHub for Codeberg
sources).

```
source repo  →  bare clone (tmpdir)  →  git push --mirror  →  dest repo
```

Credentials are injected into the HTTPS URL:
`https://x-access-token:<token>@github.com/...`

---

## Authentication

### GitHub

Priority order:
1. `GH_TOKEN` / `GITHUB_TOKEN` env vars
2. `gh auth token` via the gh CLI (recommended — handles token rotation)
3. Manual PAT stored in OS keychain

### Codeberg

Priority order:
1. `CODEBERG_TOKEN` env var
2. OS keychain (stored by `iceberg setup`)
3. Legacy migration: if a token was previously in `config.json`, it is
   migrated to the keychain automatically and removed from the file

### Token Storage

| Platform  | Storage              |
|-----------|----------------------|
| macOS     | Keychain Services    |
| Linux     | libsecret / gnome-keyring / KWallet |
| Windows   | Windows Credential Manager |
| Headless  | In-memory (CI mode)  |

The config file (`~/.config/iceberg/config.json`) stores usernames, URLs,
and defaults — never tokens.

---

## Configuration

```sh
iceberg config set defaults.visibility     all | public | private
iceberg config set defaults.mirrorInterval 8h | 24h | 168h
iceberg config set defaults.syncOnCommit   true | false
iceberg config set defaults.migrateIssues  true | false
iceberg config set defaults.migrateWiki    true | false
iceberg config set defaults.migrateReleases true | false
iceberg config set filters.excludeForks    true | false
iceberg config set filters.excludeArchived true | false
```

Config is stored at `~/.config/iceberg/config.json`.

---

## Filters

Global filters hide repos from `status`, `sync`, and all list views.

```sh
iceberg filters add my-org           # exclude all repos under my-org
iceberg filters add 'archive-*'      # exclude by name glob pattern
iceberg config set filters.excludeForks true
iceberg config set filters.excludeArchived true
```

Filtered repos are counted and shown as a dim hint at the bottom of `status`.

---

## Architecture

```
index.ts               Entry point
src/
  cli.ts               Command router, help, config set, auth, dashboard
  api/
    github.ts          GitHub REST API v3 client (2022-11-28)
    codeberg.ts        Gitea/Forgejo API v1 client
  core/
    sync.ts            migrate + clone-push strategies (both directions)
  ui/
    setup.ts           First-run wizard
    interactive.ts     GitHub → Codeberg batch sync wizard
    pull.ts            Codeberg → GitHub batch sync wizard
    status.ts          Bidirectional dashboard
    repo.ts            Single-repo sync
    repos.ts           Codeberg repo manager
    filters.ts         Filter manager wizard
  utils/
    config.ts          Config load/save/merge, applyFilters
    gh-auth.ts         gh CLI integration, multi-account support
    git.ts             Bun.spawn wrappers for git operations
    keychain.ts        OS keychain read/write via @napi-rs/keyring
    resolve-token.ts   Multi-source token resolution
    logger.ts          Consistent log/step/warn/error helpers
    table.ts           Rounded-corner TUI table and box renderer
```

### Key Design Decisions

**Why not pull mirrors?**
Codeberg.org has disabled sitewide pull mirrors. The `migrate` API call
creates a one-time snapshot clone. Re-sync by re-running with `--overwrite`.
Push mirrors (Codeberg → external) work, but are configured per-repo.

**Why no auth_token on migrate?**
The Codeberg `auth_token` + `service: "github"` combination is broken on
codeberg.org as of 2025. We use `auth_username: "x-access-token"` +
`auth_password: <ghToken>` with `service: "git"` which is the only
combination that reliably works.

**Why clone-push for CB → GH?**
GitHub has no public API to clone from an external source. The only reliable
method is: clone from Codeberg locally (bare, --mirror) then push to the
newly created GitHub repo (--mirror). This preserves all branches, tags,
and history exactly.

**Token injection for HTTPS clone-push:**
`https://x-access-token:<token>@github.com/owner/repo.git`
The `x-access-token` username is the standard convention for GitHub token
auth over HTTPS. Codeberg uses the actual username.

---

## Development

```sh
bun install
bun run dev          # bun --hot index.ts
bunx tsc --noEmit    # type-check
bun run build        # compile binary
bun test             # run tests (bun:test)
```

Requires Bun ≥ 1.1. Uses `@napi-rs/keyring` for keychain access
(pre-built native binaries — no compilation needed).

---

## License

MIT
