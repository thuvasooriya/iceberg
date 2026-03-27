const GH_API         = "https://api.github.com";
const GH_API_VERSION = "2022-11-28";
const USER_AGENT     = "iceberg-cli/1.2";

export interface GHRepo {
  id: number; name: string; full_name: string; description: string | null;
  private: boolean; visibility: string; html_url: string; clone_url: string;
  ssh_url: string; fork: boolean; archived: boolean; disabled: boolean;
  pushed_at: string | null; updated_at: string | null; created_at: string;
  default_branch: string; language: string | null | undefined; topics: string[];
  stargazers_count: number; forks_count: number; size: number;
  has_issues: boolean; has_wiki: boolean;
  license: { spdx_id: string; name: string } | null;
  owner: { login: string; type: string };
}

export interface GHUser {
  login: string; id: number; name: string | null;
  email: string | null; public_repos: number; avatar_url: string;
}

export interface RateLimit {
  limit: number; remaining: number; used: number; reset: number;
}

export class GitHubApiError extends Error {
  constructor(
    public readonly status:   number,
    public readonly endpoint: string,
    message: string,
  ) {
    super(`GitHub API ${status} on ${endpoint}: ${message}`);
    this.name = "GitHubApiError";
  }
}

function makeHeaders(token: string): Record<string, string> {
  return {
    Authorization:          `Bearer ${token}`,
    Accept:                 "application/vnd.github+json",
    "X-GitHub-Api-Version": GH_API_VERSION,
    "User-Agent":           USER_AGENT,
  };
}

async function ghFetch<T>(
  path:    string,
  token:   string,
  params?: Record<string, string>,
): Promise<{ data: T; headers: Headers }> {
  const url = new URL(`${GH_API}${path}`);
  if (params) for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const res = await fetch(url.toString(), { headers: makeHeaders(token) });
  if (!res.ok) {
    let msg = res.statusText;
    try { const b = await res.json() as { message?: string }; msg = b.message ?? msg; } catch {}
    throw new GitHubApiError(res.status, path, msg);
  }
  return { data: await res.json() as T, headers: res.headers };
}

async function ghMutate<T>(
  method:  "POST" | "PATCH" | "PUT" | "DELETE",
  path:    string,
  token:   string,
  body?:   unknown,
): Promise<T | null> {
  const res = await fetch(`${GH_API}${path}`, {
    method,
    headers: { ...makeHeaders(token), "Content-Type": "application/json" },
    body:    body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    let msg = res.statusText;
    try { const b = await res.json() as { message?: string }; msg = b.message ?? msg; } catch {}
    throw new GitHubApiError(res.status, path, msg);
  }
  if (res.status === 204 || method === "DELETE") return null;
  return res.json() as Promise<T>;
}

function parseLinkNext(header: string | null): string | null {
  if (!header) return null;
  const m = header.match(/<([^>]+)>; rel="next"/);
  return m ? (m[1] ?? null) : null;
}

export class GitHubClient {
  constructor(private token: string) {}

  async getAuthenticatedUser(): Promise<GHUser> {
    const { data } = await ghFetch<GHUser>("/user", this.token);
    return data;
  }

  async validate(): Promise<GHUser> { return this.getAuthenticatedUser(); }

  async getRateLimit(): Promise<RateLimit> {
    const { data } = await ghFetch<{ resources: { core: RateLimit } }>("/rate_limit", this.token);
    return data.resources.core;
  }

  async listRepos(options: {
    visibility?:   "all" | "public" | "private";
    affiliation?:  string;
    sort?:         "created" | "updated" | "pushed" | "full_name";
    onProgress?:   (n: number) => void;
  } = {}): Promise<GHRepo[]> {
    const all: GHRepo[] = [];
    let page = 1;
    while (true) {
      const { data, headers } = await ghFetch<GHRepo[]>("/user/repos", this.token, {
        visibility:  options.visibility  ?? "all",
        affiliation: options.affiliation ?? "owner,collaborator,organization_member",
        sort:        options.sort        ?? "updated",
        per_page:    "100",
        page:        String(page),
      });
      const repos = Array.isArray(data) ? data : [];
      all.push(...repos);
      options.onProgress?.(all.length);
      if (!parseLinkNext(headers.get("Link")) || repos.length < 100) break;
      page++;
    }
    return all;
  }

  async listOrgRepos(org: string, onProgress?: (n: number) => void): Promise<GHRepo[]> {
    const all: GHRepo[] = [];
    let page = 1;
    while (true) {
      const { data, headers } = await ghFetch<GHRepo[]>(
        `/orgs/${encodeURIComponent(org)}/repos`, this.token,
        { type: "all", per_page: "100", page: String(page) },
      );
      const repos = Array.isArray(data) ? data : [];
      all.push(...repos);
      onProgress?.(all.length);
      if (!parseLinkNext(headers.get("Link")) || repos.length < 100) break;
      page++;
    }
    return all;
  }

  async getRepo(owner: string, repo: string): Promise<GHRepo> {
    const { data } = await ghFetch<GHRepo>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
      this.token,
    );
    return data;
  }

  /**
   * Create a new repository on GitHub.
   * Used for Codeberg → GitHub direction.
   */
  async createRepo(options: {
    name:         string;
    description?: string;
    private?:     boolean;
    auto_init?:   boolean;
    has_issues?:  boolean;
    has_wiki?:    boolean;
  }): Promise<GHRepo> {
    const data = await ghMutate<GHRepo>("POST", "/user/repos", this.token, options);
    return data!;
  }

  /**
   * Update repository metadata (description, visibility, topics, etc.).
   * Used to copy topics from Codeberg → GitHub after clone-push.
   */
  async updateRepo(
    owner: string,
    repo:  string,
    options: Partial<{
      name:         string;
      description:  string;
      private:      boolean;
      has_issues:   boolean;
      has_wiki:     boolean;
      archived:     boolean;
    }>,
  ): Promise<GHRepo> {
    const data = await ghMutate<GHRepo>(
      "PATCH",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
      this.token,
      options,
    );
    return data!;
  }

  /**
   * Replace repository topics.
   * Uses the dedicated /topics endpoint (PUT) which is different from PATCH repo.
   */
  async replaceTopics(owner: string, repo: string, topics: string[]): Promise<void> {
    await ghMutate<void>(
      "PUT",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/topics`,
      this.token,
      { names: topics },
    );
  }

  /**
   * Delete a repository from GitHub.
   * Requires `delete_repo` scope on the token.
   */
  async deleteRepo(owner: string, repo: string): Promise<void> {
    await ghMutate<void>(
      "DELETE",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
      this.token,
    );
  }
}
