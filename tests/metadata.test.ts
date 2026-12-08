import fs from 'fs';
import os from 'os';
import path from 'path';
import { ghJson, ghListAll, ghListWrapped } from '../src/services/metadata/githubClient';
import { captureRepoMetadata } from '../src/services/metadata/backup';
import { planNumberedRestore } from '../src/services/metadata/restorePlan';
import { restoreMetadata } from '../src/services/metadata/restore';
import { METADATA_CATEGORIES, NumberedBackupItem } from '../src/services/metadata/types';

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers });
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe('GitHub metadata client', () => {
  it('follows pagination until a short page', async () => {
    const pages = [Array.from({ length: 100 }, (_, i) => i), [100, 101]];
    const seen: string[] = [];
    global.fetch = jest.fn(async (url: string | URL) => {
      const text = String(url);
      seen.push(text);
      const page = text.includes('page=2') ? pages[1] : pages[0];
      return jsonResponse(page);
    }) as typeof fetch;

    const rows = await ghListAll<number>('token', '/repos/a/b/labels');
    expect(rows).toHaveLength(102);
    expect(seen.some((url) => url.includes('page=1'))).toBe(true);
    expect(seen.some((url) => url.includes('page=2'))).toBe(true);
    expect(seen.some((url) => url.includes('per_page=100'))).toBe(true);
  });

  it('backs off on a secondary rate limit using Retry-After', async () => {
    const sleep = jest.fn(async () => undefined);
    let calls = 0;
    global.fetch = jest.fn(async () => {
      calls++;
      if (calls === 1) {
        return new Response('secondary rate limit', {
          status: 403,
          headers: { 'retry-after': '2' },
        });
      }
      return jsonResponse({ ok: true });
    }) as typeof fetch;

    const result = await ghJson<{ ok: boolean }>('token', '/repos/a/b', undefined, sleep);
    expect(result.data.ok).toBe(true);
    expect(sleep).toHaveBeenCalledWith(2000);
    expect(calls).toBe(2);
  });

  it('backs off until X-RateLimit-Reset when the primary limit is exhausted', async () => {
    const sleep = jest.fn(async () => undefined);
    const reset = Math.floor(Date.now() / 1000) + 5;
    let calls = 0;
    global.fetch = jest.fn(async () => {
      calls++;
      if (calls === 1) {
        return new Response('rate limit', {
          status: 403,
          headers: {
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset': String(reset),
          },
        });
      }
      return jsonResponse({ ok: true });
    }) as typeof fetch;

    await ghJson('token', '/repos/a/b', undefined, sleep);
    expect(sleep).toHaveBeenCalledTimes(1);
    const waited = Number((sleep.mock.calls as unknown[][])[0][0]);
    expect(waited).toBeGreaterThan(0);
    expect(waited).toBeLessThanOrEqual(60_000);
  });

  it('reads an array wrapped under a key, such as Actions workflows', async () => {
    global.fetch = jest.fn(async (url: string | URL) => {
      const page = String(url).includes('page=2')
        ? [{ name: 'release.yml' }]
        : Array.from({ length: 100 }, (_, i) => ({ name: `ci-${i}.yml` }));
      return jsonResponse({ total_count: 101, workflows: page });
    }) as typeof fetch;
    const rows = await ghListWrapped<{ name: string }>(
      'token',
      '/repos/a/b/actions/workflows',
      'workflows',
    );
    expect(rows).toHaveLength(101);
    expect(rows[100].name).toBe('release.yml');
  });

  it('does not retry a successful response that has used the primary quota', async () => {
    const sleep = jest.fn(async () => undefined);
    global.fetch = jest.fn(async () =>
      jsonResponse({ ok: true }, 200, { 'x-ratelimit-remaining': '0' }),
    ) as typeof fetch;
    const result = await ghJson<{ ok: boolean }>('token', '/repos/a/b', undefined, sleep);
    expect(result.data.ok).toBe(true);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('does not retry a 404 that is not a rate limit', async () => {
    const sleep = jest.fn(async () => undefined);
    global.fetch = jest.fn(async () => jsonResponse({ message: 'Not Found' }, 404)) as typeof fetch;
    await expect(ghJson('token', '/repos/a/b/hooks', undefined, sleep)).rejects.toThrow(/404/);
    expect(sleep).not.toHaveBeenCalled();
  });
});

describe('metadata manifest', () => {
  it('records a 403 as skipped and still writes the other categories as disabled', async () => {
    const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'git-unas-meta-manifest-'));
    global.fetch = jest.fn(async () =>
      jsonResponse({ message: 'Resource not accessible by integration' }, 403),
    ) as typeof fetch;
    const enabled = Object.fromEntries(
      METADATA_CATEGORIES.map((category) => [category, category === 'issues']),
    );
    const manifest = await captureRepoMetadata({
      token: 'token',
      owner: 'acme',
      repo: 'api',
      destDir: dest,
      enabled,
    });
    expect(manifest.categories.issues.status).toBe('skipped');
    expect(manifest.categories.issues.reason).toMatch(/403/);
    expect(manifest.categories.labels).toEqual({
      status: 'skipped',
      reason: 'disabled for this archive entry',
    });
    expect(manifest.gitUnasVersion).toMatch(/\d+\.\d+\.\d+/);
    expect(manifest.timestamp).toMatch(/^\d{4}-/);
    const written = JSON.parse(fs.readFileSync(path.join(dest, 'manifest.json'), 'utf8'));
    expect(written.categories.issues.status).toBe('skipped');
    fs.rmSync(dest, { recursive: true, force: true });
  });
});

describe('restore number order', () => {
  const items: NumberedBackupItem[] = [
    {
      kind: 'issue',
      number: 1,
      state: 'open',
      title: 'First issue',
      body: 'body',
      user: 'ada',
      createdAt: '2020-01-01T00:00:00Z',
    },
    {
      kind: 'pull',
      number: 2,
      state: 'open',
      title: 'Open pull',
      body: 'diff',
      user: 'grace',
      createdAt: '2020-01-02T00:00:00Z',
      headRef: 'feature',
      baseRef: 'main',
    },
    {
      kind: 'pull',
      number: 4,
      state: 'closed',
      title: 'Merged pull',
      body: 'done',
      user: 'grace',
      createdAt: '2020-01-04T00:00:00Z',
      merged: true,
      headRef: 'old',
      baseRef: 'main',
      diffStat: '+1 -1 across 1 files',
    },
    {
      kind: 'issue',
      number: 5,
      state: 'closed',
      title: 'Closed issue',
      body: 'bye',
      user: 'ada',
      createdAt: '2020-01-05T00:00:00Z',
    },
  ];

  it('keeps original numbers, fills gaps, and only recreates an open pull when both refs exist', () => {
    const plan = planNumberedRestore(items, new Set(['main', 'feature']));
    expect(plan.map((step) => step.sourceNumber)).toEqual([1, 2, 3, 4, 5]);
    expect(plan.map((step) => step.action)).toEqual([
      'issue',
      'pull',
      'placeholder',
      'issue',
      'issue',
    ]);
    expect(plan[1].headRef).toBe('feature');
    expect(plan[1].close).toBe(false);
    expect(plan[2].close).toBe(true);
    expect(plan[3].title).toMatch(/PR #4/);
    expect(plan[3].body).toMatch(/Originally by @grace/);
    expect(plan[3].body).toMatch(/merged/);
    expect(plan[3].close).toBe(true);
    expect(plan[4].close).toBe(true);
    expect(plan[0].body).toMatch(/Originally by @ada on 2020-01-01/);
  });

  it('does not insert placeholders when more than 500 numbers are missing', () => {
    const sparse: NumberedBackupItem[] = [
      {
        kind: 'issue',
        number: 1,
        state: 'open',
        title: 'First',
        body: '',
        user: 'ada',
        createdAt: '2020-01-01T00:00:00Z',
      },
      {
        kind: 'issue',
        number: 600,
        state: 'open',
        title: 'Later',
        body: '',
        user: 'ada',
        createdAt: '2020-01-02T00:00:00Z',
      },
    ];
    const plan = planNumberedRestore(sparse, new Set());
    expect(plan).toHaveLength(2);
    expect(plan.map((step) => step.sourceNumber)).toEqual([1, 600]);
    expect(plan.every((step) => step.action !== 'placeholder')).toBe(true);
  });

  it('turns an open pull into an issue when the head branch is gone', () => {
    const plan = planNumberedRestore(items, new Set(['main']));
    expect(plan[1].action).toBe('issue');
    expect(plan[1].title).toMatch(/PR #2/);
  });

  it('creates issues and the placeholder in original number order', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-unas-meta-restore-'));
    fs.writeFileSync(
      path.join(dir, 'issues.json'),
      JSON.stringify([
        {
          number: 1,
          state: 'open',
          title: 'First issue',
          body: 'body',
          user: { login: 'ada' },
          created_at: '2020-01-01T00:00:00Z',
          comments: [],
        },
        {
          number: 5,
          state: 'closed',
          title: 'Closed issue',
          body: 'bye',
          user: { login: 'ada' },
          created_at: '2020-01-05T00:00:00Z',
          comments: [
            { user: { login: 'grace' }, created_at: '2020-01-06T00:00:00Z', body: 'note' },
          ],
        },
      ]),
    );
    fs.writeFileSync(
      path.join(dir, 'pulls.json'),
      JSON.stringify([
        {
          number: 2,
          state: 'open',
          title: 'Open pull',
          body: 'diff',
          user: { login: 'grace' },
          created_at: '2020-01-02T00:00:00Z',
          head: { ref: 'feature', sha: 'abc' },
          base: { ref: 'main', sha: 'def' },
          issue_comments: [],
          review_comments: [],
          reviews: [],
        },
      ]),
    );

    const titles: string[] = [];
    global.fetch = jest.fn(async (_url: string | URL, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (init?.method === 'POST' && body.title) titles.push(body.title);
      return jsonResponse({ number: titles.length, id: titles.length });
    }) as typeof fetch;

    const report = await restoreMetadata({
      token: 'token',
      owner: 'acme',
      repo: 'api',
      metaDir: dir,
      categories: ['issues', 'pullRequests'],
      branches: new Set(['main', 'feature']),
      sleep: async () => undefined,
    });

    expect(titles.map((title) => title.replace(/^\[(PR #\d+|git-unas)[^\]]*\]\s*/, ''))).toEqual([
      'First issue',
      'Open pull',
      expect.stringMatching(/placeholder for deleted #3/),
      expect.stringMatching(/placeholder for deleted #4/),
      'Closed issue',
    ]);
    expect(report.categories.issues.failed).toBe(0);
    expect(report.categories.pullRequests.created).toBeGreaterThan(0);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
