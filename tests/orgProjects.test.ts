import fs from 'fs';
import os from 'os';
import path from 'path';
import { backupOrgProjects, backupProjects, SavedProject } from '../src/services/metadata/projects';
import {
  findOrgProjectsFile,
  OrgProjectsFile,
  previewOrgProjectsRestore,
  readOrgProjectsFile,
  restoreOrgProjects,
  targetRepoFor,
  titleMatches,
  writeOrgProjectsFile,
} from '../src/services/metadata/orgProjects';

interface Call {
  url: string;
  query: string;
  variables: Record<string, unknown>;
}

function mockGraphql(handlers: [(c: Call) => boolean, (c: Call) => unknown][]): Call[] {
  const calls: Call[] = [];
  global.fetch = jest.fn(async (url: string | URL, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    const call = { url: String(url), query: body.query || '', variables: body.variables || {} };
    calls.push(call);
    for (const [match, answer] of handlers) {
      if (match(call)) return new Response(JSON.stringify(answer(call)), { status: 200 });
    }
    return new Response(JSON.stringify({ data: {} }), { status: 200 });
  }) as typeof fetch;
  return calls;
}

const noSleep = async () => undefined;

function projectNode(id: string, ownerLogin: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    number: 1,
    title: `Project ${id}`,
    shortDescription: null,
    readme: null,
    closed: false,
    public: false,
    url: '',
    owner: { __typename: 'Organization', login: ownerLogin },
    repositories: { nodes: [{ nameWithOwner: `${ownerLogin}/api` }] },
    fields: { nodes: [] },
    views: { nodes: [] },
    statusUpdates: { nodes: [] },
    ...extra,
  };
}

const emptyItems = () => ({
  data: { node: { items: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } },
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('org projects backup', () => {
  it('reads every org project with views, status updates and linked repositories', async () => {
    mockGraphql([
      [
        (c) => c.query.includes('organization(login:$owner)'),
        () => ({
          data: {
            organization: {
              projectsV2: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  projectNode('P1', 'acme', {
                    views: {
                      nodes: [
                        {
                          number: 1,
                          name: 'Board',
                          layout: 'BOARD_LAYOUT',
                          filter: 'is:open',
                          fields: { nodes: [{ name: 'Title' }, { name: 'Status' }] },
                          sortByFields: {
                            nodes: [{ direction: 'DESC', field: { name: 'Priority' } }],
                          },
                          groupByFields: { nodes: [] },
                          verticalGroupByFields: { nodes: [{ name: 'Status' }] },
                        },
                      ],
                    },
                    statusUpdates: {
                      nodes: [
                        {
                          status: 'AT_RISK',
                          body: 'Slipping',
                          startDate: null,
                          targetDate: '2026-01-01',
                          createdAt: '2025-12-01T00:00:00Z',
                          creator: { login: 'ada' },
                        },
                      ],
                    },
                  }),
                ],
              },
            },
          },
        }),
      ],
      [(c) => c.query.includes('items(first:100'), emptyItems],
    ]);
    const [p] = await backupOrgProjects('t', 'acme', noSleep);
    expect(p.linkedRepos).toEqual(['acme/api']);
    expect(p.views[0]).toEqual({
      number: 1,
      name: 'Board',
      layout: 'BOARD_LAYOUT',
      filter: 'is:open',
      visibleFields: ['Title', 'Status'],
      sortBy: ['Priority DESC'],
      groupBy: [],
      verticalGroupBy: ['Status'],
    });
    expect(p.statusUpdates[0]).toMatchObject({ status: 'AT_RISK', author: 'ada' });
  });

  it('leaves org-owned projects out of a repository backup when the org saves them itself', async () => {
    mockGraphql([
      [
        (c) => c.query.includes('repository(owner:$owner,name:$name)'),
        () => ({
          data: {
            repository: {
              projectsV2: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  projectNode('ORG', 'Acme'),
                  { ...projectNode('USER', 'ada'), owner: { __typename: 'User', login: 'ada' } },
                ],
              },
            },
          },
        }),
      ],
      [(c) => c.query.includes('items(first:100'), emptyItems],
    ]);
    const kept = await backupProjects('t', 'acme', 'api', noSleep, 'acme');
    expect(kept.map((p) => p.id)).toEqual(['USER']);
  });
});

describe('org projects file', () => {
  it('records a missing scope as skipped in the file instead of failing the run', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-unas-orgfile-'));
    mockGraphql([
      [
        () => true,
        () => ({
          data: null,
          errors: [{ type: 'INSUFFICIENT_SCOPES', message: "requires ['read:project']" }],
        }),
      ],
    ]);
    const out = await writeOrgProjectsFile({ token: 't', owner: 'acme', runDir: dir });
    expect(out.status).toBe('skipped');
    expect(out.reason).toMatch(/read:project/);
    expect(findOrgProjectsFile(dir)).toBe('acme.org-projects.json');
    const read = await readOrgProjectsFile(out.path, undefined);
    expect(read).toMatchObject({ owner: 'acme', status: 'skipped', projects: [] });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('encrypts the file when the archive is encrypted and reads it back with the passphrase', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-unas-orgfile-enc-'));
    mockGraphql([
      [
        (c) => c.query.includes('organization(login:$owner)'),
        () => ({
          data: {
            organization: {
              projectsV2: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
            },
          },
        }),
      ],
    ]);
    const out = await writeOrgProjectsFile({
      token: 't',
      owner: 'acme',
      runDir: dir,
      encrypt: true,
      passphrase: 'correct horse',
    });
    expect(path.basename(out.path)).toBe('acme.org-projects.json.unas');
    expect(fs.readdirSync(dir)).toEqual(['acme.org-projects.json.unas']);
    await expect(readOrgProjectsFile(out.path, undefined)).rejects.toThrow(/passphrase/);
    const read = await readOrgProjectsFile(out.path, 'correct horse');
    expect(read.status).toBe('ok');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('org projects restore', () => {
  it('maps the org repos to the target owner and keeps other owners as they are', () => {
    expect(targetRepoFor('acme/api', 'acme', 'acme-restored')).toBe('acme-restored/api');
    expect(targetRepoFor('ACME/api', 'acme', 'x')).toBe('x/api');
    expect(targetRepoFor('other/lib', 'acme', 'x')).toBe('other/lib');
    expect(titleMatches('Fix it', 'Fix it', 3)).toBe(true);
    expect(titleMatches('[PR #3] Fix it', 'Fix it', 3)).toBe(true);
    expect(titleMatches('Something else', 'Fix it', 3)).toBe(false);
  });

  const project: SavedProject = {
    id: 'P',
    number: 1,
    title: 'Roadmap',
    shortDescription: null,
    readme: null,
    closed: false,
    public: false,
    url: '',
    owner: { type: 'Organization', login: 'acme' },
    linkedRepos: ['acme/api', 'acme/gone'],
    fields: [],
    views: [],
    statusUpdates: [],
    items: [
      {
        type: 'ISSUE',
        archived: false,
        content: { kind: 'Issue', number: 1, title: 'Bug', url: '', repo: 'acme/api' },
        values: [],
      },
      {
        type: 'PULL_REQUEST',
        archived: false,
        content: { kind: 'PullRequest', number: 2, title: 'Feature', url: '', repo: 'acme/api' },
        values: [],
      },
      {
        type: 'ISSUE',
        archived: false,
        content: { kind: 'Issue', number: 3, title: 'Typo', url: '', repo: 'acme/web' },
        values: [],
      },
      {
        type: 'ISSUE',
        archived: false,
        content: { kind: 'Issue', number: 9, title: 'Upstream', url: '', repo: 'other/lib' },
        values: [],
      },
      {
        type: 'ISSUE',
        archived: false,
        content: { kind: 'Issue', number: 4, title: 'Lost', url: '', repo: 'acme/gone' },
        values: [],
      },
    ],
  };
  const file: OrgProjectsFile = {
    gitUnasVersion: '1.4.2',
    owner: 'acme',
    timestamp: '2026-12-18T00:00:00Z',
    status: 'ok',
    projects: [project],
  };
  const existing = new Set(['newacme/api', 'newacme/web', 'other/lib']);
  const liveIssues: Record<string, { id: string; title: string }> = {
    'newacme/api#1': { id: 'I1', title: 'Bug' },
    'newacme/api#2': { id: 'I2', title: '[PR #2] Feature' },
    'newacme/web#3': { id: 'I3', title: 'Not the same issue' },
    'other/lib#9': { id: 'I9', title: 'Renamed upstream' },
  };

  function targetMocks(): Call[] {
    return mockGraphql([
      [
        (c) => c.query.includes('repositoryOwner('),
        () => ({ data: { repositoryOwner: { id: 'OWN' } } }),
      ],
      [
        (c) => c.query.includes('repository(owner:$o,name:$n){ id }'),
        (c) => {
          const key = `${c.variables.o}/${c.variables.n}`;
          return existing.has(key)
            ? { data: { repository: { id: `R:${key}` } } }
            : { data: { repository: null }, errors: [{ type: 'NOT_FOUND', message: 'nope' }] };
        },
      ],
      [
        (c) => c.query.includes('issueOrPullRequest('),
        (c) => {
          const hit = liveIssues[`${c.variables.o}/${c.variables.n}#${c.variables.num}`];
          return { data: { repository: { issueOrPullRequest: hit ?? null } } };
        },
      ],
      [
        (c) => c.query.includes('createProjectV2('),
        () => ({ data: { createProjectV2: { projectV2: { id: 'NP' } } } }),
      ],
      [
        (c) => c.query.includes('fields(first:100)'),
        () => ({ data: { node: { fields: { nodes: [] }, views: { nodes: [] } } } }),
      ],
      [
        (c) => c.query.includes('addProjectV2ItemById'),
        (c) => ({ data: { addProjectV2ItemById: { item: { id: `item-${c.variables.c}` } } } }),
      ],
      [(c) => c.query.trim().startsWith('mutation'), () => ({ data: { ok: true } })],
    ]);
  }

  it('previews which referenced repositories exist in the target', async () => {
    targetMocks();
    const preview = await previewOrgProjectsRestore({
      token: 't',
      file,
      targetOwner: 'newacme',
      sleep: noSleep,
    });
    expect(preview.projects[0]).toMatchObject({ title: 'Roadmap', items: 5 });
    expect(preview.repositories).toEqual([
      { name: 'newacme/api', exists: true },
      { name: 'newacme/gone', exists: false },
      { name: 'newacme/web', exists: true },
      { name: 'other/lib', exists: true },
    ]);
  });

  it('recreates the project once, links repos, and adds only items whose number and title match', async () => {
    const calls = targetMocks();
    const report = await restoreOrgProjects({
      token: 't',
      file,
      targetOwner: 'newacme',
      sleep: noSleep,
    });
    const created = calls.filter((c) => c.query.includes('createProjectV2('));
    expect(created).toHaveLength(1);
    expect(created[0].variables).toMatchObject({ ownerId: 'OWN', title: 'Roadmap' });
    const links = calls.filter((c) => c.query.includes('linkProjectV2ToRepository'));
    expect(links.map((c) => c.variables.r)).toEqual(['R:newacme/api']);
    const added = calls
      .filter((c) => c.query.includes('addProjectV2ItemById'))
      .map((c) => c.variables.c);
    expect(added).toEqual(['I1', 'I2', 'I9']);
    const notes = report.notes.join('\n');
    expect(notes).toMatch(/not linked to acme\/gone/);
    expect(notes).toMatch(/1 item\(s\) not added: restored numbers do not match/);
    expect(notes).toMatch(/1 item\(s\) not added: repository newacme\/gone not found/);
    expect(report.notes[0]).toMatch(/^Projects created: 1 of 1\./);
    expect(report.failed).toBe(0);
  });

  it('creates nothing when the backup could not read projects', async () => {
    const calls = mockGraphql([]);
    const report = await restoreOrgProjects({
      token: 't',
      file: { ...file, status: 'skipped', reason: "requires ['read:project']", projects: [] },
      targetOwner: 'newacme',
      sleep: noSleep,
    });
    expect(calls).toHaveLength(0);
    expect(report.notes[0]).toMatch(/read:project/);
  });
});

describe('large projects', () => {
  it('follows later pages of a project connection instead of truncating it', async () => {
    const calls = mockGraphql([
      [
        (c) => c.query.includes('organization(login:$owner)'),
        () => ({
          data: {
            organization: {
              projectsV2: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  projectNode('P1', 'acme', {
                    repositories: {
                      pageInfo: { hasNextPage: true, endCursor: 'r1' },
                      nodes: [{ nameWithOwner: 'acme/a' }],
                    },
                  }),
                ],
              },
            },
          },
        }),
      ],
      [
        (c) => c.query.includes('repositories(first:100,after:$after)'),
        () => ({
          data: {
            node: {
              repositories: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [{ nameWithOwner: 'acme/b' }],
              },
            },
          },
        }),
      ],
      [(c) => c.query.includes('items(first:100'), emptyItems],
    ]);
    const [p] = await backupOrgProjects('t', 'acme', noSleep);
    expect(p.linkedRepos).toEqual(['acme/a', 'acme/b']);
    const follow = calls.find((c) => c.query.includes('repositories(first:100,after:$after)'));
    expect(follow?.variables).toEqual({ id: 'P1', after: 'r1' });
  });
});
