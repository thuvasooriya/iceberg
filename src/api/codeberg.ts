export interface CBRepo {
  id: number; name: string; full_name: string; description: string;
  private: boolean; html_url: string; clone_url: string; ssh_url: string;
  fork: boolean; mirror: boolean; mirror_interval: string; mirror_updated: string;
  empty: boolean; archived: boolean; default_branch: string; topics: string[];
  stars_count: number; forks_count: number;
  owner: { login: string; full_name: string };
  // Gitea API uses created_at / updated_at (NOT created / updated)
  // "created" is the original source repo creation date — unreliable for sync checks
  created_at: string; updated_at: string;
}

export interface CBUser { id: number; login: string; full_name: string; email: string }
export interface CBOrg  { id: number; name: string; full_name: string; description: string }

export interface PushMirror {
  remote_address: string; remote_name: string; interval: string;
  sync_on_commit: boolean; last_error: string; last_update: string; created: string;
}

export interface MigrateOptions {
  clone_addr:      string;
  repo_name:       string;
  uid?:            number;   // required — authenticated user's numeric id
  repo_owner?:     string;
  // Auth: use auth_username + auth_password (x-access-token + GH token)
  // NOTE: auth_token (service:"github") is disabled on codeberg.org
  auth_username?:  string;
  auth_password?:  string;
  private?:        boolean;
  description?:    string;
  // mirror MUST be false — codeberg.org has disabled pull mirrors sitewide
  mirror?:         false;
  wiki?:           boolean;
  milestones?:     boolean;
  labels?:         boolean;
  issues?:         boolean;
  pull_requests?:  boolean;
  releases?:       boolean;
  lfs?:            boolean;
  // service MUST be "git" — "github" service type is broken on codeberg.org
  service?:        "git" | "gitea" | "gitlab";
}

export interface PushMirrorOptions {
  remote_address:   string;
  remote_username?: string;
  remote_password?: string;
  interval?:        string;
  sync_on_commit?:  boolean;
  use_ssh?:         boolean;
}

export class CodebergApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly endpoint: string,
    message: string,
  ) {
    super(`Codeberg API ${status} on ${endpoint}: ${message}`);
    this.name = "CodebergApiError";
  }
}

export class CodebergClient {
  private apiBase: string;
  private _uid: number | null = null;

  constructor(private token: string, baseUrl = "https://codeberg.org") {
    this.apiBase = baseUrl.replace(/\/$/, "") + "/api/v1";
  }

  private headers(): Record<string, string> {
    return {
      Authorization:  `token ${this.token}`,
      Accept:         "application/json",
      "Content-Type": "application/json",
      "User-Agent":   "iceberg-cli/1.0",
    };
  }

  private async req<T>(
    method: string,
    path: string,
    body?: unknown,
    params?: Record<string, string>,
  ): Promise<{ data: T; headers: Headers; status: number }> {
    const url = new URL(`${this.apiBase}${path}`);
    if (params) for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    const res = await fetch(url.toString(), {
      method,
      headers: this.headers(),
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      let msg = res.statusText;
      try { const b = await res.json() as { message?: string }; msg = b.message ?? msg; } catch {}
      throw new CodebergApiError(res.status, path, msg);
    }
    if (res.status === 204) return { data: undefined as unknown as T, headers: res.headers, status: 204 };
    return { data: await res.json() as T, headers: res.headers, status: res.status };
  }

  async getVersion(): Promise<string> {
    const { data } = await this.req<{ version: string }>("GET", "/version");
    return data.version;
  }

  async getAuthenticatedUser(): Promise<CBUser> {
    const { data } = await this.req<CBUser>("GET", "/user");
    return data;
  }

  async validate(): Promise<CBUser> { return this.getAuthenticatedUser(); }

  /** Get the numeric uid of the authenticated user (cached). */
  async getUid(): Promise<number> {
    if (this._uid !== null) return this._uid;
    const user = await this.getAuthenticatedUser();
    this._uid = user.id;
    return user.id;
  }

  /**
   * List all repos owned by the authenticated user.
   * Uses GET /user/repos (not /repos/search which returns global public repos).
   */
  async listUserRepos(onProgress?: (n: number) => void): Promise<CBRepo[]> {
    const all: CBRepo[] = [];
    let page = 1;
    while (true) {
      const { data } = await this.req<CBRepo[]>("GET", "/user/repos", undefined, {
        limit: "50",
        page:  String(page),
      });
      const repos = Array.isArray(data) ? data : [];
      if (!repos.length) break;
      all.push(...repos);
      onProgress?.(all.length);
      if (repos.length < 50) break;
      page++;
    }
    return all;
  }

  async getRepo(owner: string, repo: string): Promise<CBRepo | null> {
    try {
      const { data } = await this.req<CBRepo>(
        "GET", `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
      );
      return data;
    } catch (e) {
      if (e instanceof CodebergApiError && e.status === 404) return null;
      throw e;
    }
  }

  async repoExists(owner: string, repo: string): Promise<boolean> {
    return (await this.getRepo(owner, repo)) !== null;
  }

  /**
   * Migrate a GitHub repo to Codeberg via clone (one-time, no mirror).
   *
   * IMPORTANT constraints on codeberg.org:
   *   - service must be "git" (not "github") — github service is broken
   *   - mirror must be false — pull mirrors are disabled sitewide
   *   - auth must use auth_username + auth_password (not auth_token)
   *   - uid (numeric user id) must be set
   */
  async migrateRepo(options: MigrateOptions): Promise<CBRepo> {
    const { data } = await this.req<CBRepo>("POST", "/repos/migrate", {
      service: "git",
      mirror:  false,
      ...options,
    });
    return data;
  }

  async createRepo(options: {
    name: string; description?: string; private?: boolean; auto_init?: boolean;
  }): Promise<CBRepo> {
    const { data } = await this.req<CBRepo>("POST", "/user/repos", options);
    return data;
  }

  async updateRepo(owner: string, repo: string, options: Record<string, unknown>): Promise<CBRepo> {
    const { data } = await this.req<CBRepo>(
      "PATCH", `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, options,
    );
    return data;
  }

  async deleteRepo(owner: string, repo: string): Promise<void> {
    await this.req<void>(
      "DELETE", `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
    );
  }

  /**
   * Trigger a pull mirror sync.
   * Returns false (instead of throwing) if the repo is not a pull mirror —
   * codeberg.org has pull mirrors disabled so most repos will be regular clones.
   */
  async triggerMirrorSync(owner: string, repo: string): Promise<boolean> {
    try {
      await this.req<void>(
        "POST", `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/mirror-sync`,
      );
      return true;
    } catch (e) {
      if (e instanceof CodebergApiError && (e.status === 400 || e.status === 403)) return false;
      throw e;
    }
  }

  async listPushMirrors(owner: string, repo: string): Promise<PushMirror[]> {
    try {
      const { data } = await this.req<PushMirror[]>(
        "GET", `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/push_mirrors`,
      );
      return Array.isArray(data) ? data : [];
    } catch { return []; }
  }

  async addPushMirror(owner: string, repo: string, options: PushMirrorOptions): Promise<PushMirror> {
    const { data } = await this.req<PushMirror>(
      "POST", `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/push_mirrors`,
      options,
    );
    return data;
  }

  async syncPushMirrors(owner: string, repo: string): Promise<boolean> {
    try {
      await this.req<void>(
        "POST", `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/push_mirrors-sync`,
      );
      return true;
    } catch (e) {
      if (e instanceof CodebergApiError && (e.status === 400 || e.status === 404)) return false;
      throw e;
    }
  }

  async listOrgs(): Promise<CBOrg[]> {
    try {
      const { data } = await this.req<CBOrg[]>("GET", "/user/orgs", undefined, { limit: "50" });
      return Array.isArray(data) ? data : [];
    } catch { return []; }
  }

  async updateTopics(owner: string, repo: string, topics: string[]): Promise<void> {
    await this.req<void>(
      "PUT", `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/topics`,
      { topics },
    );
  }
}
