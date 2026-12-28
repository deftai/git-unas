import { GithubApiError } from '../githubService';
import { MAX_TOTAL_WAIT_MS, rateLimitDelay, waitOutRateLimit } from '../rateLimit';

const GITHUB_API = 'https://api.github.com';

export type SleepFn = (ms: number) => Promise<void>;

const defaultSleep: SleepFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export interface GhJsonResult<T> {
  data: T;
  status: number;
  headers: Headers;
}

const TRANSIENT_STATUS = new Set([502, 503, 504]);

/**
 * GET/POST JSON. Waits out GitHub's rate limits, and retries a GET after a
 * network or gateway error. Writes are not retried: they may have gone through.
 * A 403 that is not a rate limit is thrown so the caller can skip that category.
 */
export async function ghJson<T>(
  token: string,
  path: string,
  init?: RequestInit,
  sleep: SleepFn = defaultSleep,
): Promise<GhJsonResult<T>> {
  let attempt = 0;
  let waits = 0;
  let waited = 0;
  for (;;) {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(init?.headers as Record<string, string> | undefined),
    };
    if (init?.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
    const canRetry = (!init?.method || init.method === 'GET') && attempt < 3;
    let res: Response;
    let text: string;
    try {
      res = await fetch(`${GITHUB_API}${path}`, { ...init, headers });
      text = await res.text();
    } catch (err) {
      if (!canRetry) throw err;
      await sleep(2000 * ++attempt);
      continue;
    }
    const wait = rateLimitDelay(res, text, waits);
    if (wait !== null) {
      // Not a GithubApiError: a 403 there means "no permission" and is saved as empty.
      if (waited >= MAX_TOTAL_WAIT_MS) {
        throw new Error(`GitHub request limit still reached for ${path}`);
      }
      waits++;
      // Count at least a second, so a reply asking for 0 cannot loop forever.
      waited += Math.max(wait, 1000);
      await waitOutRateLimit(wait, sleep);
      continue;
    }
    if (canRetry && TRANSIENT_STATUS.has(res.status)) {
      await sleep(2000 * ++attempt);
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
      throw new GithubApiError(path, res.status, res.statusText, text.slice(0, 500));
    }
    return { data, status: res.status, headers: res.headers };
  }
}

export async function ghListAll<T>(
  token: string,
  basePath: string,
  sleep?: SleepFn,
  onPage?: (page: number) => void,
): Promise<T[]> {
  const results: T[] = [];
  let page = 1;
  const perPage = 100;
  for (;;) {
    onPage?.(page);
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

/** For endpoints that page by cursor and refuse `page=`, such as Dependabot alerts. */
export async function ghListByCursor<T>(
  token: string,
  basePath: string,
  sleep?: SleepFn,
): Promise<T[]> {
  const results: T[] = [];
  let next: string | null = `${basePath}${basePath.includes('?') ? '&' : '?'}per_page=100`;
  while (next) {
    const res: GhJsonResult<T[]> = await ghJson<T[]>(token, next, undefined, sleep);
    if (!Array.isArray(res.data)) break;
    results.push(...res.data);
    const link = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get('link') ?? '');
    // Only the path is reused, so the token never goes to another host.
    const url: URL | null = link ? new URL(link[1]) : null;
    next = url && url.origin === GITHUB_API ? `${url.pathname}${url.search}` : null;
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

/** The token lacks a permission, as opposed to a feature that is off or a repo without one. */
export function isPermissionDenied(err: unknown): boolean {
  return (
    err instanceof GithubApiError &&
    err.status === 403 &&
    /not accessible by|admin rights|insufficient scopes/i.test(err.message)
  );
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
    const types = new Set(errors.map((e) => String(e.type)));
    if (types.has('INSUFFICIENT_SCOPES')) {
      throw new GithubApiError('/graphql', 403, 'Insufficient scopes', message);
    }
    if (types.has('FORBIDDEN') || types.has('NOT_FOUND')) {
      throw new GithubApiError('/graphql', 403, 'Forbidden', message);
    }
    throw new Error(`GitHub GraphQL error: ${message}`);
  }
  if (!data.data) throw new Error('GitHub GraphQL returned no data');
  return data.data;
}
