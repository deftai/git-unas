import { GithubApiError } from '../githubService';

const GITHUB_API = 'https://api.github.com';

export type SleepFn = (ms: number) => Promise<void>;

const defaultSleep: SleepFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export interface GhJsonResult<T> {
  data: T;
  status: number;
  headers: Headers;
}

function waitForLimit(res: Response, body: string): number | null {
  if (res.ok) return null;
  const secondary = /secondary rate limit/i.test(body);
  const remaining = res.headers.get('x-ratelimit-remaining');
  if (!(secondary || res.status === 429 || remaining === '0')) return null;
  const retryAfter = res.headers.get('retry-after');
  if (retryAfter && Number.isFinite(Number(retryAfter))) {
    return Math.min(Number(retryAfter) * 1000, 60_000);
  }
  const reset = res.headers.get('x-ratelimit-reset');
  if (reset && Number.isFinite(Number(reset))) {
    return Math.min(Math.max(0, Number(reset) * 1000 - Date.now()) + 250, 60_000);
  }
  return 2000;
}

/**
 * GET/POST JSON with Retry-After and X-RateLimit-Reset handling.
 * A 403 that is not a rate limit is thrown so the caller can skip that category.
 */
export async function ghJson<T>(
  token: string,
  path: string,
  init?: RequestInit,
  sleep: SleepFn = defaultSleep,
): Promise<GhJsonResult<T>> {
  let lastError = 'GitHub request failed';
  for (let attempt = 0; attempt < 6; attempt++) {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(init?.headers as Record<string, string> | undefined),
    };
    if (init?.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${GITHUB_API}${path}`, { ...init, headers });
    const text = await res.text();
    const wait = waitForLimit(res, text);
    if (wait !== null && attempt < 5) {
      await sleep(wait);
      continue;
    }
    let data: T;
    if (!text) data = {} as T;
    else {
      try {
        data = JSON.parse(text) as T;
      } catch {
        data = text as unknown as T;
      }
    }
    if (!res.ok) {
      lastError = `GitHub API ${path} → ${res.status} ${res.statusText}: ${text.slice(0, 300)}`;
      throw new GithubApiError(path, res.status, res.statusText, text.slice(0, 500));
    }
    return { data, status: res.status, headers: res.headers };
  }
  throw new Error(lastError);
}

export async function ghListAll<T>(token: string, basePath: string, sleep?: SleepFn): Promise<T[]> {
  const results: T[] = [];
  let page = 1;
  const perPage = 100;
  for (;;) {
    const sep = basePath.includes('?') ? '&' : '?';
    const { data } = await ghJson<T[]>(
      token,
      `${basePath}${sep}per_page=${perPage}&page=${page}`,
      undefined,
      sleep,
    );
    if (!Array.isArray(data) || data.length === 0) break;
    results.push(...data);
    if (data.length < perPage) break;
    page++;
  }
  return results;
}

/** List endpoints that wrap the array, such as Actions workflows (`{ workflows: [] }`). */
export async function ghListWrapped<T>(
  token: string,
  basePath: string,
  key: string,
  sleep?: SleepFn,
): Promise<T[]> {
  const results: T[] = [];
  let page = 1;
  const perPage = 100;
  for (;;) {
    const sep = basePath.includes('?') ? '&' : '?';
    const { data } = await ghJson<Record<string, unknown>>(
      token,
      `${basePath}${sep}per_page=${perPage}&page=${page}`,
      undefined,
      sleep,
    );
    const batch = data[key];
    if (!Array.isArray(batch) || batch.length === 0) break;
    results.push(...(batch as T[]));
    if (batch.length < perPage) break;
    page++;
  }
  return results;
}

export function isMissingAccess(err: unknown): boolean {
  return (
    err instanceof GithubApiError &&
    (err.status === 403 || err.status === 404 || err.status === 410)
  );
}

/** Pause between content-creating writes so a restore stays under the secondary rate limit. */
export const WRITE_SPACING_MS = 800;

export async function throttleWrite(sleep: SleepFn = defaultSleep): Promise<void> {
  await sleep(WRITE_SPACING_MS);
}

interface GraphqlError {
  type?: string;
  message?: string;
}

/**
 * POST a GraphQL query and return `data`.
 *
 * GitHub answers a GraphQL query it cannot fully serve with HTTP 200 and an
 * `errors` array, and usually `data: null` for the affected fields. Treating
 * that as success would record an empty category as backed up. Any error is
 * thrown instead. Missing scopes and forbidden or unknown objects become a
 * GithubApiError with status 403 so callers treat them as missing access.
 */
export async function ghGraphql<T>(
  token: string,
  query: string,
  variables: Record<string, unknown>,
  sleep?: SleepFn,
): Promise<T> {
  const { data } = await ghJson<{ data?: T; errors?: GraphqlError[] }>(
    token,
    '/graphql',
    { method: 'POST', body: JSON.stringify({ query, variables }) },
    sleep,
  );
  const errors = Array.isArray(data.errors) ? data.errors : [];
  if (errors.length > 0) {
    const message = errors
      .map((e) => e.message || e.type || 'GraphQL error')
      .join('; ')
      .slice(0, 500);
    const denied = errors.some((e) =>
      ['INSUFFICIENT_SCOPES', 'FORBIDDEN', 'NOT_FOUND'].includes(String(e.type)),
    );
    if (denied) {
      const scopes = errors.some((e) => e.type === 'INSUFFICIENT_SCOPES');
      throw new GithubApiError(
        '/graphql',
        403,
        scopes ? 'Insufficient scopes' : 'Forbidden',
        message,
      );
    }
    throw new Error(`GitHub GraphQL error: ${message}`);
  }
  if (!data.data) throw new Error('GitHub GraphQL returned no data');
  return data.data;
}
