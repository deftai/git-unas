import fs from 'fs';
import os from 'os';
import path from 'path';
import { captureRepoMetadata, writeMetadataArchive } from '../src/services/metadata/backup';
import { readJsonItems } from '../src/services/metadata/restore';
import { ghGraphql, ghJson } from '../src/services/metadata/githubClient';
import { METADATA_CATEGORIES } from '../src/services/metadata/types';
import { onRateLimitWait, rateLimitDelay } from '../src/services/rateLimit';

const realFetch = global.fetch;
let dir: string;
let requests: string[];

const reply = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });
const only = (...names: string[]) =>
  Object.fromEntries(METADATA_CATEGORIES.map((category) => [category, names.includes(category)]));
const read = (name: string) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));

function mockGithub(handler: (path: string, body: string) => Response): void {
  global.fetch = jest.fn(async (url: string | URL, init?: RequestInit) => {
    const target = String(url).replace('https://api.github.com', '');
    requests.push(target);
    return handler(target, String(init?.body ?? ''));
  }) as typeof fetch;
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-unas-volume-test-'));
  requests = [];
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
  global.fetch = realFetch;
  onRateLimitWait(() => undefined);
  fs.rmSync(dir, { recursive: true, force: true });
});

const connection = (nodes: unknown[], hasNextPage = false) => ({
  pageInfo: { hasNextPage, endCursor: null },
  nodes,
});

describe('issues and pull requests', () => {
  const user = { login: 'ann', id: 1, type: 'User', followers_url: 'https://x' };
  const handler = (target: string) => {
    if (target.startsWith('/repos/acme/api/issues/comments')) {
      return reply([
        { id: 1, body: 'on issue', user, issue_url: 'https://api/repos/acme/api/issues/1' },
        { id: 2, body: 'on pull', user, issue_url: 'https://api/repos/acme/api/issues/2' },
      ]);
    }
    if (target.startsWith('/repos/acme/api/pulls/comments')) {
      return reply([
        { id: 3, body: 'inline', user, pull_request_url: 'https://api/repos/acme/api/pulls/2' },
      ]);
    }
    if (target.startsWith('/repos/acme/api/issues?')) {
      return reply([
        { number: 1, sub_issues_summary: { total: 0 } },
        { number: 2, pull_request: {} },
        { number: 4, sub_issues_summary: { total: 1 } },
      ]);
    }
    if (target.startsWith('/repos/acme/api/issues/4/sub_issues')) return reply([{ number: 1 }]);
    if (target.startsWith('/repos/acme/api/pulls?')) return reply([{ number: 2 }, { number: 3 }]);
    if (target.startsWith('/repos/acme/api/pulls/3/reviews')) return reply([{ id: 30 }]);
    if (target.startsWith('/repos/acme/api/pulls/3/commits')) return reply([{ sha: 'c3' }]);
    if (target === '/graphql') {
      const review = {
        fullDatabaseId: '9',
        body: 'ok',
        state: 'APPROVED',
        submittedAt: '2026-01-01T00:00:00Z',
        url: 'u',
        author: { __typename: 'Bot', login: 'helper' },
        commit: { oid: 'c2' },
      };
      return reply({
        data: {
          repository: {
            pullRequests: connection([
              { number: 2, reviews: connection([review]), commits: connection([]) },
              { number: 3, reviews: connection([], true), commits: connection([]) },
            ]),
          },
        },
      });
    }
    return reply({ message: 'Not Found' }, 404);
  };

  it('are read in bulk and matched to the right number', async () => {
    mockGithub(handler);
    await captureRepoMetadata({
      token: 't',
      owner: 'acme',
      repo: 'api',
      destDir: dir,
      enabled: only('issues', 'pullRequests'),
    });
    const [first, parent] = read('issues.json');
    expect(first.comments).toMatchObject([
      { body: 'on issue', user: { login: 'ann', id: 1, type: 'User' } },
    ]);
    expect(first.comments[0].user).not.toHaveProperty('followers_url');
    expect(parent.sub_issues).toEqual([{ number: 1 }]);

    const [pull, large] = read('pulls.json');
    expect(pull.issue_comments).toMatchObject([{ body: 'on pull' }]);
    expect(pull.review_comments).toMatchObject([{ body: 'inline' }]);
    expect(pull.reviews).toMatchObject([
      { id: 9, state: 'APPROVED', user: { login: 'helper[bot]' }, commit_id: 'c2' },
    ]);
    // More than one page of reviews: that pull request is read on its own.
    expect(large).toMatchObject({ reviews: [{ id: 30 }], commits: [{ sha: 'c3' }] });

    expect(requests.filter((r) => r.includes('/issues/comments'))).toHaveLength(1);
    expect(requests.some((r) => /\/issues\/\d+\/comments/.test(r))).toBe(false);
    expect(requests.some((r) => r.includes('/issues/1/sub_issues'))).toBe(false);
  });
});

describe('rate limits', () => {
  it('waits until the hourly quota resets, however long that is', () => {
    const reset = Math.floor(Date.now() / 1000) + 45 * 60;
    const res = reply({}, 403, {
      'x-ratelimit-remaining': '0',
      'x-ratelimit-reset': String(reset),
    });
    expect(rateLimitDelay(res, '{}')! / 60_000).toBeCloseTo(45, 0);
  });

  it('waits for the reset when a GraphQL query costs more than what is left', () => {
    const reset = Math.floor(Date.now() / 1000) + 30 * 60;
    const res = reply({}, 200, {
      'x-ratelimit-remaining': '12',
      'x-ratelimit-reset': String(reset),
    });
    const body = '{"errors":[{"type":"RATE_LIMITED"}]}';
    expect(rateLimitDelay(res, body)! / 60_000).toBeCloseTo(30, 0);
  });

  it('waits longer each time when GitHub gives no time, for over two hours', async () => {
    const sleeps: number[] = [];
    mockGithub(() => reply({ message: 'secondary rate limit' }, 403));
    await expect(
      ghJson('t', '/x', undefined, async (ms) => {
        sleeps.push(ms / 60_000);
      }),
    ).rejects.toThrow('request limit');
    expect(sleeps.slice(0, 6)).toEqual([1, 2, 4, 8, 15, 15]);
    expect(sleeps.reduce((sum, m) => sum + m, 0)).toBeGreaterThan(120);
  });

  it('does not mistake a missing permission for a rate limit', () => {
    const res = reply({}, 403, { 'x-ratelimit-remaining': '4000' });
    expect(rateLimitDelay(res, 'Resource not accessible by personal access token')).toBeNull();
  });

  it('retries a GraphQL query refused with HTTP 200, and reports the wait', async () => {
    const waits: Array<Date | null> = [];
    onRateLimitWait((until) => waits.push(until));
    let calls = 0;
    mockGithub(() =>
      ++calls === 1
        ? reply({ errors: [{ type: 'RATE_LIMITED', message: 'x' }] })
        : reply({ data: { ok: 1 } }),
    );
    expect(await ghGraphql('t', 'query{ok}', {}, async () => undefined)).toEqual({ ok: 1 });
    expect(waits).toEqual([expect.any(Date), null]);
  });

  it('fails when the limit never lifts, rather than looking like a missing permission', async () => {
    mockGithub(() => reply({ message: 'API rate limit exceeded' }, 403));
    const call = ghJson('t', '/x', undefined, async () => undefined);
    await expect(call).rejects.toThrow('request limit');
    await expect(call).rejects.not.toHaveProperty('status');
  });
});

describe('unreliable network', () => {
  it('retries a GET but never a write', async () => {
    let calls = 0;
    mockGithub(() => (++calls === 1 ? reply({}, 502) : reply({ ok: 1 })));
    await ghJson('t', '/x', undefined, async () => undefined);
    expect(calls).toBe(2);

    calls = 0;
    mockGithub(() => {
      calls++;
      return reply({}, 502);
    });
    await expect(
      ghJson('t', '/x', { method: 'POST', body: '{}' }, async () => undefined),
    ).rejects.toThrow('502');
    expect(calls).toBe(1);
  });

  it('keeps the archive but reports what is missing from it', async () => {
    mockGithub((target) =>
      target.includes('/labels') ? reply({ message: 'oops' }, 500) : reply([], 200),
    );
    await expect(
      writeMetadataArchive({
        token: 't',
        owner: 'acme',
        repo: 'api',
        runDir: dir,
        baseDir: dir,
        enabled: only('labels', 'milestones'),
      }),
    ).rejects.toThrow(/saved without all labels: .*500/);
    expect(fs.readdirSync(dir)).toContain('acme__api.meta.tar.gz');
  });

  it('names what the token may not read, without failing', async () => {
    mockGithub((target) =>
      target === '/repos/acme/api' || target.includes('/rulesets')
        ? reply(target.includes('/rulesets') ? [] : { default_branch: 'main' })
        : target.includes('/labels')
          ? reply({ message: 'Issues are disabled for this repo' }, 410)
          : reply({ message: 'Resource not accessible by personal access token' }, 403),
    );
    const denied: string[] = [];
    await expect(
      writeMetadataArchive({
        token: 't',
        owner: 'acme',
        repo: 'api',
        runDir: dir,
        baseDir: dir,
        enabled: only('labels', 'webhooks', 'branchProtection', 'actions'),
        onDenied: (what) => denied.push(...what),
      }),
    ).resolves.toContain('acme__api.meta.tar.gz');
    expect(denied.sort()).toEqual([
      'actions secret names',
      'actions variables',
      'actions workflows',
      'branch protection',
      'webhooks',
    ]);
  });
});

describe('large files', () => {
  it('reads items across chunk edges, and older indented backups', () => {
    const items = Array.from({ length: 5 }, (_, i) => ({
      number: i,
      body: `é\n,]${'ü'.repeat(4e5)}`,
    }));
    const lines = items.map((item) => JSON.stringify(item)).join(',\n');
    fs.writeFileSync(path.join(dir, 'new.json'), `[\n${lines}\n]`);
    fs.writeFileSync(path.join(dir, 'old.json'), JSON.stringify(items, null, 2));
    fs.writeFileSync(path.join(dir, 'empty.json'), '[]');
    fs.writeFileSync(path.join(dir, 'cut.json'), `[\n${lines}`);
    expect([...readJsonItems(dir, 'new.json')]).toEqual(items);
    expect([...readJsonItems(dir, 'old.json')]).toEqual(items);
    expect([...readJsonItems(dir, 'empty.json')]).toEqual([]);
    expect([...readJsonItems(dir, 'missing.json')]).toEqual([]);
    expect(() => [...readJsonItems(dir, 'cut.json')]).toThrow('cut short');
  });

  it('follows the cursor for Dependabot alerts', async () => {
    mockGithub((target) => {
      if (/[?&]page=/.test(target)) return reply({ message: 'not supported' }, 400);
      if (target.includes('after=x')) return reply([{ number: 2 }]);
      const next = 'https://api.github.com/repositories/1/dependabot/alerts?per_page=100&after=x';
      return reply([{ number: 1 }], 200, { link: `<${next}>; rel="next"` });
    });
    await captureRepoMetadata({
      token: 't',
      owner: 'acme',
      repo: 'api',
      destDir: dir,
      enabled: only('dependabot'),
    });
    expect(read('dependabot.json').alerts).toEqual([{ number: 1 }, { number: 2 }]);
  });
});
