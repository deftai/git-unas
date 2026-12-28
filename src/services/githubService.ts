import { rateLimitDelay } from './rateLimit';

const GITHUB_API = 'https://api.github.com';

export interface GithubRepo {
  id: number;
  name: string;
  full_name: string;
  private: boolean;
  description: string | null;
  archived: boolean;
  default_branch: string;
  clone_url: string;
  /** ISO 8601 timestamp of the last push to this repo. */
  pushed_at: string;
  permissions?: { admin?: boolean; push?: boolean; pull?: boolean };
}

export interface GithubOrg {
  id: number;
  login: string;
  description: string | null;
  avatar_url: string;
}

export class GithubApiError extends Error {
  readonly status: number;
  readonly path: string;
  /** Set when GitHub refused because of a rate limit: how long it asks to wait. */
  retryAfterMs: number | null = null;

  constructor(path: string, status: number, statusText: string, body: string) {
    super(`GitHub API ${path} → ${status} ${statusText}: ${body.slice(0, 500)}`);
    this.name = 'GithubApiError';
    this.status = status;
    this.path = path;
  }
}

interface GhResult<T> {
  data: T;
  status: number;
  headers: Headers;
}

async function ghRequest<T>(path: string, token: string, init?: RequestInit): Promise<GhResult<T>> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (init?.body) headers['Content-Type'] = 'application/json';
  const extra = init?.headers as Record<string, string> | undefined;
  if (extra) Object.assign(headers, extra);

  const res = await fetch(`${GITHUB_API}${path}`, { ...init, headers });
  const text = await res.text();
  let data: T;
  if (!text) {
    data = {} as T;
  } else {
    try {
      data = JSON.parse(text) as T;
    } catch {
      data = text as unknown as T;
    }
  }
  if (!res.ok) {
    const err = new GithubApiError(path, res.status, res.statusText, text);
    err.retryAfterMs = rateLimitDelay(res, text);
    throw err;
  }
  return { data, status: res.status, headers: res.headers };
}

async function ghFetch<T>(path: string, token: string, init?: RequestInit): Promise<T> {
  const { data } = await ghRequest<T>(path, token, init);
  return data;
}

/** Paginate through all pages of a GitHub list endpoint. */
async function ghFetchAll<T>(basePath: string, token: string): Promise<T[]> {
  const results: T[] = [];
  let page = 1;
  const perPage = 100;

  while (true) {
    const sep = basePath.includes('?') ? '&' : '?';
    const data = await ghFetch<T[]>(`${basePath}${sep}per_page=${perPage}&page=${page}`, token);
    results.push(...data);
    if (data.length < perPage) break;
    page++;
  }

  return results;
}

/** List all orgs the authenticated user belongs to. */
export async function listUserOrgs(token: string): Promise<GithubOrg[]> {
  return ghFetchAll<GithubOrg>('/user/orgs', token);
}

interface OrgMembership {
  state?: string;
  organization?: GithubOrg;
}

/**
 * Orgs the token can see.
 *
 * Uses GET /user/orgs and GET /user/memberships/orgs. A 403 on memberships
 * (no org-members read) is ignored — /user/orgs is enough.
 *
 * Enterprise org enumeration (GET /enterprises/{enterprise}/organizations)
 * is intentionally not called. It needs an enterprise admin scope, and
 * archive/restore must work with repo read access only. Orgs that do not
 * appear here can be added by typing their login.
 *
 * A fine-grained PAT has a single resource owner (one user or one org).
 * GitHub's multi-org fine-grained tokens are an enterprise preview and are
 * not generally available, so one token cannot be assumed to span orgs.
 */
export async function listVisibleOrgs(token: string): Promise<GithubOrg[]> {
  const orgs = await listUserOrgs(token);
  let memberships: OrgMembership[] = [];
  try {
    memberships = await ghFetchAll<OrgMembership>('/user/memberships/orgs', token);
  } catch {
    // Missing membership scope must not hide the orgs /user/orgs already returned.
  }

  const byLogin = new Map<string, GithubOrg>();
  for (const org of orgs) {
    if (org?.login) byLogin.set(org.login, org);
  }
  for (const membership of memberships) {
    if (membership.state && membership.state !== 'active') continue;
    const org = membership.organization;
    if (org?.login && !byLogin.has(org.login)) byLogin.set(org.login, org);
  }
  return [...byLogin.values()].sort((a, b) => a.login.localeCompare(b.login));
}

/**
 * List all repos in an org.
 * Fine-grained: Contents read + Metadata read on that org.
 * Classic: `repo` (or `public_repo` for public repos only).
 * admin:org is not required.
 */
export async function listOrgRepos(token: string, org: string): Promise<GithubRepo[]> {
  return ghFetchAll<GithubRepo>(`/orgs/${encodeURIComponent(org)}/repos?type=all`, token);
}

/** List all repos owned by the authenticated user. */
export async function listUserRepos(token: string): Promise<GithubRepo[]> {
  return ghFetchAll<GithubRepo>('/user/repos?affiliation=owner', token);
}

/** Validate a token by fetching the authenticated user. Returns login on success. */
export async function validateToken(token: string): Promise<string> {
  const user = await ghFetch<{ login: string }>('/user', token);
  return user.login;
}

const WRITE_PERMISSIONS = new Set(['ADMIN', 'MAINTAIN', 'WRITE']);

export interface RestoreTargetInspection {
  tokenLogin: string;
  exists: boolean;
  archived: boolean;
  /** True when the repo exists and has no default branch (no commits). */
  empty: boolean;
  canPush: boolean;
  canCreate: boolean;
  canAdmin: boolean;
  permission: string | null;
  defaultBranch: string | null;
  /** True when the token can see the org. Null when the target is a user. */
  orgVisible: boolean | null;
  oauthScopes: string | null;
}

interface AccessQueryData {
  viewer?: { login: string } | null;
  organization?: { viewerCanCreateRepositories: boolean } | null;
  repository?: {
    isArchived: boolean;
    viewerPermission: string | null;
    defaultBranchRef: { name: string } | null;
  } | null;
}

const ACCESS_QUERY = `
query RestoreAccess($owner: String!, $name: String!) {
  viewer { login }
  organization(login: $owner) {
    viewerCanCreateRepositories
  }
  repository(owner: $owner, name: $name) {
    isArchived
    viewerPermission
    defaultBranchRef { name }
  }
}
`.trim();

/**
 * Check whether this token can create or push a repo for the target owner.
 * Does not create or modify anything.
 *
 * For an organization, `viewerCanCreateRepositories` is the create check.
 * For the authenticated user, a classic token must include the `repo` scope.
 * A fine-grained token scoped to that user is verified by the create call
 * itself (GitHub does not expose that permission before the write).
 */
export async function inspectRestoreTarget(
  token: string,
  owner: string,
  repo: string,
  ownerType: 'user' | 'org',
): Promise<RestoreTargetInspection> {
  let result: GhResult<{ data?: AccessQueryData; errors?: { message: string }[] }>;
  try {
    result = await ghRequest('/graphql', token, {
      method: 'POST',
      body: JSON.stringify({ query: ACCESS_QUERY, variables: { owner, name: repo } }),
    });
  } catch (err) {
    if (err instanceof GithubApiError && (err.status === 401 || err.status === 403)) {
      throw new Error(
        `GitHub rejected the restore token (${err.status}) for ${owner}/${repo}. ` +
          'Use a token that can access this owner. A fine-grained token covers a single resource owner.',
      );
    }
    throw err;
  }

  const payload = result.data.data;
  const viewerLogin = payload?.viewer?.login;
  if (!viewerLogin) {
    const message = result.data.errors?.map((e) => e.message).join('; ') || 'empty response';
    throw new Error(`GitHub denied the restore access check for ${owner}/${repo}: ${message}`);
  }

  const repository = payload?.repository ?? null;
  const organization = payload?.organization ?? null;
  const permission = repository?.viewerPermission ?? null;
  const exists = repository !== null;
  const scopes = result.headers.get('x-oauth-scopes');
  const scopeList = (scopes ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const isClassic = scopeList.length > 0;
  const sameUser = viewerLogin.toLowerCase() === owner.toLowerCase();

  let canCreate = false;
  if (!exists) {
    if (ownerType === 'org') {
      canCreate = organization?.viewerCanCreateRepositories === true;
    } else if (sameUser && isClassic) {
      canCreate = scopeList.includes('repo');
    } else if (sameUser) {
      // Fine-grained user token: create is confirmed by POST /user/repos before any push.
      canCreate = true;
    }
  }

  return {
    tokenLogin: viewerLogin,
    exists,
    archived: repository?.isArchived === true,
    empty: exists ? repository?.defaultBranchRef == null : true,
    canPush: permission !== null && WRITE_PERMISSIONS.has(permission),
    canCreate,
    canAdmin: permission === 'ADMIN',
    permission,
    defaultBranch: repository?.defaultBranchRef?.name ?? null,
    orgVisible: ownerType === 'org' ? organization !== null : null,
    oauthScopes: scopes,
  };
}

export async function createRepo(
  token: string,
  opts: { owner: string; repo: string; ownerType: 'user' | 'org'; makePrivate: boolean },
): Promise<void> {
  const body = JSON.stringify({
    name: opts.repo,
    private: opts.makePrivate,
    auto_init: false,
    description: 'Restored from a git-unas archive',
  });
  if (opts.ownerType === 'org') {
    await ghFetch(`/orgs/${encodeURIComponent(opts.owner)}/repos`, token, { method: 'POST', body });
  } else {
    await ghFetch('/user/repos', token, { method: 'POST', body });
  }
}

export async function setRepoArchived(
  token: string,
  owner: string,
  repo: string,
  archived: boolean,
): Promise<void> {
  await ghFetch(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, token, {
    method: 'PATCH',
    body: JSON.stringify({ archived }),
  });
}

export async function setDefaultBranch(
  token: string,
  owner: string,
  repo: string,
  branch: string,
): Promise<void> {
  await ghFetch(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, token, {
    method: 'PATCH',
    body: JSON.stringify({ default_branch: branch }),
  });
}
