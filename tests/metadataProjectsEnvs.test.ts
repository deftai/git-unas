import fs from 'fs';
import os from 'os';
import path from 'path';
import { ghGraphql } from '../src/services/metadata/githubClient';
import { captureRepoMetadata } from '../src/services/metadata/backup';
import { backupProjects, restoreProjects, SavedProject } from '../src/services/metadata/projects';
import {
  backupEnvironments,
  restoreEnvironments,
  SavedEnvironment,
} from '../src/services/metadata/environments';
import { backupDiscussions } from '../src/services/metadata/discussions';
import { planNumberedRestore } from '../src/services/metadata/restorePlan';
import { METADATA_CATEGORIES } from '../src/services/metadata/types';
import { GithubApiError } from '../src/services/githubService';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

interface Call {
  url: string;
  method: string;
  query: string;
  variables: Record<string, unknown>;
  body: Record<string, unknown>;
}

/** Route fetch by a predicate on each call; the first matching handler answers. */
function mockFetch(handlers: [(c: Call) => boolean, (c: Call) => unknown][]): Call[] {
  const calls: Call[] = [];
  global.fetch = jest.fn(async (url: string | URL, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    const call: Call = {
      url: String(url),
      method: init?.method || 'GET',
      query: typeof body.query === 'string' ? body.query : '',
      variables: body.variables || {},
      body,
    };
    calls.push(call);
    for (const [match, answer] of handlers) {
      if (match(call)) {
        const out = answer(call);
        return out instanceof Response ? out : jsonResponse(out);
      }
    }
    return jsonResponse({ message: 'Not Found' }, 404);
  }) as typeof fetch;
  return calls;
}

const noSleep = async () => undefined;

afterEach(() => {
  jest.restoreAllMocks();
});

describe('ghGraphql', () => {
  it('throws a 403 GithubApiError when the token lacks a scope, instead of returning empty data', async () => {
    mockFetch([
      [
        () => true,
        () => ({
          data: { repository: null },
          errors: [
            {
              type: 'INSUFFICIENT_SCOPES',
              message:
                "Your token has not been granted the required scopes. Requires ['read:project'].",
            },
          ],
        }),
      ],
    ]);
    const err = await ghGraphql('t', 'query{x}', {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GithubApiError);
    expect((err as GithubApiError).status).toBe(403);
    expect((err as Error).message).toMatch(/read:project/);
  });

  it('throws a plain error for other GraphQL errors', async () => {
    mockFetch([[() => true, () => ({ errors: [{ type: 'SOMETHING', message: 'boom' }] })]]);
    await expect(ghGraphql('t', 'query{x}', {})).rejects.toThrow(/boom/);
  });
});

describe('Projects backup', () => {
  it('records projects as skipped with the scope message when read:project is missing', async () => {
    const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'git-unas-proj-'));
    mockFetch([
      [
        (c) => c.url.endsWith('/graphql'),
        () => ({
          data: { repository: null },
          errors: [{ type: 'INSUFFICIENT_SCOPES', message: "requires ['read:project']" }],
        }),
      ],
    ]);
    const enabled = Object.fromEntries(METADATA_CATEGORIES.map((c) => [c, c === 'projects']));
    const manifest = await captureRepoMetadata({
      token: 't',
      owner: 'acme',
      repo: 'api',
      destDir: dest,
      enabled,
    });
    expect(manifest.categories.projects.status).toBe('skipped');
    expect(manifest.categories.projects.reason).toMatch(/read:project/);
    fs.rmSync(dest, { recursive: true, force: true });
  });

  it('pages through projects and items and keeps content and field values', async () => {
    mockFetch([
      [
        (c) => c.query.includes('repository(owner:$owner,name:$name){\n    projectsV2'),
        () => ({
          data: {
            repository: {
              projectsV2: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  {
                    id: 'P1',
                    number: 3,
                    title: 'Roadmap',
                    shortDescription: 'Q1',
                    readme: null,
                    closed: false,
                    public: false,
                    url: 'https://github.com/orgs/acme/projects/3',
                    owner: { __typename: 'Organization', login: 'acme' },
                    fields: {
                      nodes: [
                        { __typename: 'ProjectV2Field', name: 'Title', dataType: 'TITLE' },
                        {
                          __typename: 'ProjectV2SingleSelectField',
                          name: 'Status',
                          dataType: 'SINGLE_SELECT',
                          options: [{ name: 'Todo', color: 'GRAY', description: '' }],
                        },
                        { __typename: 'ProjectV2Field', name: 'Points', dataType: 'NUMBER' },
                      ],
                    },
                    views: {
                      nodes: [{ number: 1, name: 'Board', layout: 'BOARD_LAYOUT', filter: null }],
                    },
                  },
                ],
              },
            },
          },
        }),
      ],
      [
        (c) => c.query.includes('items(first:100') && !c.variables.after,
        () => ({
          data: {
            node: {
              items: {
                pageInfo: { hasNextPage: true, endCursor: 'c1' },
                nodes: [
                  {
                    type: 'ISSUE',
                    isArchived: false,
                    content: {
                      __typename: 'Issue',
                      number: 7,
                      title: 'Bug',
                      url: 'u',
                      repository: { nameWithOwner: 'acme/api' },
                    },
                    fieldValues: {
                      nodes: [
                        {
                          __typename: 'ProjectV2ItemFieldSingleSelectValue',
                          name: 'Todo',
                          field: { name: 'Status' },
                        },
                        {
                          __typename: 'ProjectV2ItemFieldNumberValue',
                          number: 5,
                          field: { name: 'Points' },
                        },
                      ],
                    },
                  },
                ],
              },
            },
          },
        }),
      ],
      [
        (c) => c.query.includes('items(first:100') && c.variables.after === 'c1',
        () => ({
          data: {
            node: {
              items: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  {
                    type: 'DRAFT_ISSUE',
                    isArchived: true,
                    content: { __typename: 'DraftIssue', title: 'Idea', body: 'later' },
                    fieldValues: { nodes: [] },
                  },
                ],
              },
            },
          },
        }),
      ],
    ]);

    const projects = await backupProjects('t', 'acme', 'api', noSleep);
    expect(projects).toHaveLength(1);
    const [p] = projects;
    expect(p.fields.map((f) => f.name)).toEqual(['Title', 'Status', 'Points']);
    expect(p.items).toHaveLength(2);
    expect(p.items[0].content).toEqual({
      kind: 'Issue',
      number: 7,
      title: 'Bug',
      url: 'u',
      repo: 'acme/api',
    });
    expect(p.items[0].values).toEqual([
      { field: 'Status', kind: 'singleSelect', value: 'Todo' },
      { field: 'Points', kind: 'number', value: 5 },
    ]);
    expect(p.items[1]).toMatchObject({
      archived: true,
      content: { kind: 'DraftIssue', title: 'Idea' },
    });
    expect(p.views[0].name).toBe('Board');
  });
});

describe('Projects restore', () => {
  const saved: SavedProject = {
    id: 'P1',
    number: 3,
    title: 'Roadmap',
    shortDescription: 'Q1',
    readme: null,
    closed: true,
    public: true,
    url: '',
    owner: { type: 'Organization', login: 'acme' },
    fields: [
      { name: 'Title', dataType: 'TITLE' },
      {
        name: 'Status',
        dataType: 'SINGLE_SELECT',
        options: [{ name: 'Todo', color: 'GRAY', description: '' }],
      },
      { name: 'Points', dataType: 'NUMBER' },
    ],
    linkedRepos: ['acme/api'],
    statusUpdates: [
      {
        status: 'ON_TRACK',
        body: 'Going well',
        startDate: '2025-01-01',
        targetDate: null,
        createdAt: '2025-01-02T00:00:00Z',
        author: 'ada',
      },
    ],
    views: [
      {
        number: 1,
        name: 'Board',
        layout: 'BOARD_LAYOUT',
        filter: 'is:open',
        visibleFields: ['Title', 'Points'],
        sortBy: ['Points DESC'],
        groupBy: [],
        verticalGroupBy: ['Status'],
      },
      {
        number: 2,
        name: 'Table',
        layout: 'TABLE_LAYOUT',
        filter: 'label:bug',
        visibleFields: ['Title'],
        sortBy: [],
        groupBy: [],
        verticalGroupBy: [],
      },
    ],
    items: [
      {
        type: 'ISSUE',
        archived: false,
        content: { kind: 'Issue', number: 7, title: 'Bug', url: '', repo: 'acme/api' },
        values: [
          { field: 'Status', kind: 'singleSelect', value: 'Todo' },
          { field: 'Points', kind: 'number', value: 5 },
          { field: 'Title', kind: 'text', value: 'Bug' },
        ],
      },
      {
        type: 'ISSUE',
        archived: false,
        content: { kind: 'Issue', number: 1, title: 'Elsewhere', url: '', repo: 'acme/other' },
        values: [],
      },
      {
        type: 'DRAFT_ISSUE',
        archived: true,
        content: { kind: 'DraftIssue', title: 'Idea', body: 'b' },
        values: [],
      },
    ],
  };

  it('recreates the project, custom fields, items, values, archive state and closed state', async () => {
    const calls = mockFetch([
      [
        (c) => c.query.includes('repository(owner:$owner,name:$name){ id owner'),
        () => ({ data: { repository: { id: 'R', owner: { id: 'O' } } } }),
      ],
      [
        (c) => c.query.includes('createProjectV2('),
        () => ({ data: { createProjectV2: { projectV2: { id: 'NP' } } } }),
      ],
      [
        (c) => c.query.includes('createProjectV2Field'),
        () => ({ data: { createProjectV2Field: { projectV2Field: { id: 'F' } } } }),
      ],
      [
        (c) => c.query.includes('fields(first:100)'),
        () => ({
          data: {
            node: {
              fields: {
                nodes: [
                  { id: 'FT', name: 'Title', dataType: 'TITLE' },
                  {
                    id: 'FS',
                    name: 'Status',
                    dataType: 'SINGLE_SELECT',
                    options: [{ id: 'opt-todo', name: 'Todo' }],
                  },
                  { id: 'FP', name: 'Points', dataType: 'NUMBER' },
                ],
              },
              views: { nodes: [{ id: 'V-default', name: 'View 1' }] },
            },
          },
        }),
      ],
      [
        (c) => c.query.includes('addProjectV2ItemById'),
        () => ({ data: { addProjectV2ItemById: { item: { id: 'I7' } } } }),
      ],
      [
        (c) => c.query.includes('createProjectV2View'),
        () => ({ data: { createProjectV2View: { projectV2View: { id: 'V2' } } } }),
      ],
      [
        (c) => c.query.includes('addProjectV2DraftIssue'),
        () => ({ data: { addProjectV2DraftIssue: { projectItem: { id: 'ID' } } } }),
      ],
      [(c) => c.url.endsWith('/graphql'), () => ({ data: { ok: true } })],
    ]);
    const notes: string[] = [];
    let writes = 0;
    await restoreProjects(
      {
        token: 't',
        ownerId: 'O',
        repositoryId: async (r) => (r === 'acme/api' ? 'R' : null),
        resolveContent: async (c) =>
          c.repo === 'acme/api' && c.number === 7
            ? { id: 'NODE7' }
            : { skip: 'it belongs to another repository' },
        sleep: noSleep,
        write: async (fn) => {
          writes++;
          await fn();
          return true;
        },
        note: (t) => notes.push(t),
      },
      [saved],
    );
    const mutations = calls.filter((c) => c.query.trim().startsWith('mutation'));
    const names = mutations.map(
      (c) => /\{\s*(\w+)\(/.exec(c.query.replace(/^mutation[^{]*/, ''))?.[1],
    );
    expect(names).toEqual([
      'createProjectV2',
      'linkProjectV2ToRepository',
      'updateProjectV2',
      'createProjectV2Field',
      'addProjectV2ItemById',
      'updateProjectV2ItemFieldValue',
      'updateProjectV2ItemFieldValue',
      'addProjectV2DraftIssue',
      'archiveProjectV2Item',
      'updateProjectV2View',
      'createProjectV2View',
      'updateProjectV2View',
      'createProjectV2StatusUpdate',
      'updateProjectV2',
      'updateProjectV2',
    ]);
    const updates = mutations.filter((c) => c.query.includes('updateProjectV2(input'));
    expect(updates.map((c) => c.query.match(/(public|closed):true/)?.[1])).toEqual([
      undefined,
      'public',
      'closed',
    ]);
    const byName = (n: string) => mutations.filter((c) => c.query.includes(`${n}(`));
    expect(mutations[0].variables).toMatchObject({ ownerId: 'O', title: 'Roadmap' });
    expect(mutations[1].variables).toEqual({ p: 'NP', r: 'R' });
    expect(mutations[3].variables.input).toMatchObject({ name: 'Points', dataType: 'NUMBER' });
    expect(mutations[4].variables).toMatchObject({ c: 'NODE7' });
    expect(mutations[5].variables.v).toEqual({ singleSelectOptionId: 'opt-todo' });
    expect(mutations[6].variables.v).toEqual({ number: 5 });
    // The first saved view takes over GitHub's default view.
    expect(mutations[9].variables).toMatchObject({
      v: 'V-default',
      n: 'Board',
      l: 'BOARD_LAYOUT',
      f: 'is:open',
      c: { visibleFieldIds: ['FT', 'FP'] },
    });
    expect(byName('createProjectV2View')[0].variables).toMatchObject({
      n: 'Table',
      l: 'TABLE_LAYOUT',
      c: { visibleFieldIds: ['FT'] },
    });
    expect(mutations[11].variables).toEqual({ v: 'V2', f: 'label:bug' });
    expect(byName('createProjectV2StatusUpdate')[0].variables).toMatchObject({
      s: 'ON_TRACK',
      sd: '2025-01-01',
      b: expect.stringMatching(/Originally by @ada[\s\S]*Going well/),
    });
    expect(writes).toBe(mutations.length);
    expect(notes.join(' ')).toMatch(/1 item\(s\) not added: it belongs to another repository/);
    expect(notes.join(' ')).toMatch(/Board \(board: sort Points DESC; columns by Status\)/);
  });
});

describe('Environments', () => {
  it('backs up protection rules, branch policies, variables and secret names', async () => {
    mockFetch([
      [
        (c) => /\/environments\?/.test(c.url),
        () => ({
          total_count: 1,
          environments: [
            {
              name: 'production',
              protection_rules: [
                { type: 'wait_timer', wait_timer: 10 },
                {
                  type: 'required_reviewers',
                  prevent_self_review: true,
                  reviewers: [
                    { type: 'User', reviewer: { id: 11, login: 'ada' } },
                    { type: 'Team', reviewer: { id: 22, slug: 'ops' } },
                  ],
                },
              ],
              deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
            },
          ],
        }),
      ],
      [
        (c) => c.url.includes('/deployment-branch-policies'),
        () => ({ branch_policies: [{ name: 'release/*', type: 'branch' }] }),
      ],
      [
        (c) => c.url.includes('/production/variables'),
        () => ({ variables: [{ name: 'REGION', value: 'iad' }] }),
      ],
      [(c) => c.url.includes('/production/secrets'), () => ({ secrets: [{ name: 'DEPLOY_KEY' }] })],
    ]);
    const envs = await backupEnvironments('t', '/repos/acme/api', noSleep);
    expect(envs).toEqual([
      {
        name: 'production',
        waitTimer: 10,
        preventSelfReview: true,
        reviewers: [
          { type: 'User', id: 11, login: 'ada' },
          { type: 'Team', id: 22, login: 'ops' },
        ],
        deploymentBranchPolicy: { protected_branches: false, custom_branch_policies: true },
        branchPolicies: [{ name: 'release/*', type: 'branch' }],
        variables: [{ name: 'REGION', value: 'iad' }],
        secretNames: ['DEPLOY_KEY'],
      },
    ]);
  });

  it('retries without reviewers when GitHub rejects them, then restores policies and variables', async () => {
    const env: SavedEnvironment = {
      name: 'production',
      waitTimer: 10,
      preventSelfReview: true,
      reviewers: [{ type: 'Team', id: 22, login: 'ops' }],
      deploymentBranchPolicy: { protected_branches: false, custom_branch_policies: true },
      branchPolicies: [{ name: 'release/*', type: 'branch' }],
      variables: [{ name: 'REGION', value: 'iad' }],
      secretNames: ['DEPLOY_KEY'],
    };
    const calls = mockFetch([
      [
        (c) => c.method === 'PUT' && Array.isArray(c.body.reviewers) && c.body.reviewers.length > 0,
        () => jsonResponse({ message: 'Validation Failed' }, 422),
      ],
      [() => true, () => ({})],
    ]);
    const notes: string[] = [];
    const write = async (fn: () => Promise<void>) => {
      try {
        await fn();
        return true;
      } catch {
        return false;
      }
    };
    await restoreEnvironments(
      { token: 't', base: '/repos/acme/api', sleep: noSleep, write, note: (n) => notes.push(n) },
      [env],
    );
    expect(calls.map((c) => `${c.method} ${c.url.replace('https://api.github.com', '')}`)).toEqual([
      'PUT /repos/acme/api/environments/production',
      'PUT /repos/acme/api/environments/production',
      'POST /repos/acme/api/environments/production/deployment-branch-policies',
      'POST /repos/acme/api/environments/production/variables',
    ]);
    expect(calls[1].body).toMatchObject({ wait_timer: 10, reviewers: [] });
    expect(notes.join(' ')).toMatch(/team ops/);
    expect(notes.join(' ')).toMatch(/DEPLOY_KEY/);
  });
});

describe('Environments the token cannot fully read', () => {
  it('records unreadable parts at backup and names them in the restore report', async () => {
    mockFetch([
      [
        (c) => /\/environments\?/.test(c.url),
        () => ({
          environments: [
            {
              name: 'staging',
              protection_rules: [],
              deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
            },
          ],
        }),
      ],
      [(c) => c.url.includes('/deployment-branch-policies'), () => jsonResponse({}, 403)],
      [(c) => c.url.includes('/staging/variables'), () => ({ variables: [] })],
      [(c) => c.url.includes('/staging/secrets'), () => jsonResponse({}, 403)],
    ]);
    const envs = await backupEnvironments('t', '/repos/acme/api', noSleep);
    expect(envs[0].unreadable).toEqual(['deployment branch policies', 'secret names']);

    mockFetch([[() => true, () => ({})]]);
    const notes: string[] = [];
    await restoreEnvironments(
      {
        token: 't',
        base: '/repos/acme/api',
        sleep: noSleep,
        write: async (fn) => {
          await fn();
          return true;
        },
        note: (n) => notes.push(n),
      },
      envs,
    );
    expect(notes.join(' ')).toMatch(
      /staging: the backup token could not read deployment branch policies, secret names/,
    );
  });
});

describe('Discussions', () => {
  it('backs up discussions with every page of comments', async () => {
    mockFetch([
      [
        (c) => c.query.includes('discussions(first:25'),
        () => ({
          data: {
            repository: {
              hasDiscussionsEnabled: true,
              discussionCategories: {
                nodes: [
                  {
                    name: 'Q&A',
                    slug: 'q-a',
                    emoji: ':pray:',
                    description: '',
                    isAnswerable: true,
                  },
                ],
              },
              discussions: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  {
                    id: 'D1',
                    number: 4,
                    title: 'How?',
                    body: 'q',
                    createdAt: '2025-01-01T00:00:00Z',
                    url: 'u',
                    closed: false,
                    author: { login: 'ada' },
                    category: { name: 'Q&A' },
                    labels: { nodes: [{ name: 'help' }] },
                    comments: {
                      pageInfo: { hasNextPage: true, endCursor: 'k' },
                      nodes: [
                        {
                          body: 'a1',
                          createdAt: 'x',
                          author: { login: 'bob' },
                          isAnswer: true,
                          replies: {
                            nodes: [{ body: 'thanks', createdAt: 'y', author: { login: 'ada' } }],
                          },
                        },
                      ],
                    },
                  },
                ],
              },
            },
          },
        }),
      ],
      [
        (c) => c.query.includes('... on Discussion'),
        () => ({
          data: {
            node: {
              comments: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  {
                    body: 'a2',
                    createdAt: 'z',
                    author: null,
                    isAnswer: false,
                    replies: { nodes: [] },
                  },
                ],
              },
            },
          },
        }),
      ],
    ]);
    const saved = await backupDiscussions('t', 'acme', 'api', noSleep);
    expect(saved.enabled).toBe(true);
    expect(saved.categories[0].name).toBe('Q&A');
    expect(saved.discussions[0]).toMatchObject({ number: 4, labels: ['help'], category: 'Q&A' });
    expect(saved.discussions[0].comments.map((c) => c.body)).toEqual(['a1', 'a2']);
    expect(saved.discussions[0].comments[0].replies[0].body).toBe('thanks');
  });

  it('labels a discussion number in the issue sequence as a discussion placeholder', () => {
    const plan = planNumberedRestore(
      [
        { kind: 'issue', number: 1, state: 'open', title: 'a', body: '', user: 'x', createdAt: '' },
        { kind: 'issue', number: 3, state: 'open', title: 'c', body: '', user: 'x', createdAt: '' },
      ],
      new Set(),
      new Map([[2, 'How?']]),
    );
    expect(plan.map((p) => p.title)).toEqual([
      'a',
      '[git-unas] placeholder for discussion #2',
      'c',
    ]);
    expect(plan[1].body).toMatch(/"How\?"/);
  });
});

describe('restoreMetadata with projects', () => {
  it('adds the issue the restore just created to the recreated project', async () => {
    const { restoreMetadata } = await import('../src/services/metadata/restore');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-unas-proj-restore-'));
    fs.writeFileSync(
      path.join(dir, 'manifest.json'),
      JSON.stringify({ owner: 'acme', repo: 'api' }),
    );
    fs.writeFileSync(
      path.join(dir, 'issues.json'),
      JSON.stringify([
        { number: 1, state: 'open', title: 'Bug', body: '', user: { login: 'a' }, comments: [] },
      ]),
    );
    const project: SavedProject = {
      id: 'P',
      number: 1,
      title: 'Board',
      shortDescription: null,
      readme: null,
      closed: false,
      public: false,
      url: '',
      owner: { type: 'Organization', login: 'acme' },
      fields: [],
      views: [],
      linkedRepos: [],
      statusUpdates: [],
      items: [
        {
          type: 'ISSUE',
          archived: false,
          content: { kind: 'Issue', number: 1, title: 'Bug', url: '', repo: 'acme/api' },
          values: [],
        },
      ],
    };
    fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
    const calls = mockFetch([
      [
        (c) => c.url.endsWith('/repos/acme/new/issues'),
        () => ({ number: 1, id: 10, node_id: 'NODE-1' }),
      ],
      [
        (c) => c.query.includes('repositoryOwner('),
        () => ({ data: { repositoryOwner: { id: 'O' } } }),
      ],
      [
        (c) => c.query.includes('repository(owner:$o,name:$n){ id }'),
        () => ({ data: { repository: { id: 'R' } } }),
      ],
      [
        (c) => c.query.includes('createProjectV2('),
        () => ({ data: { createProjectV2: { projectV2: { id: 'NP' } } } }),
      ],
      [
        (c) => c.query.includes('fields(first:100)'),
        () => ({ data: { node: { fields: { nodes: [] } } } }),
      ],
      [
        (c) => c.query.includes('addProjectV2ItemById'),
        () => ({ data: { addProjectV2ItemById: { item: { id: 'I' } } } }),
      ],
    ]);
    const report = await restoreMetadata({
      token: 't',
      owner: 'acme',
      repo: 'new',
      metaDir: dir,
      categories: ['issues', 'pullRequests', 'projects'],
      branches: new Set(),
      sleep: noSleep,
    });
    const add = calls.find((c) => c.query.includes('addProjectV2ItemById'));
    expect(add?.variables).toMatchObject({ p: 'NP', c: 'NODE-1' });
    expect(report.categories.projects.failed).toBe(0);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('does not recreate anything from a pre-1.4.2 projects.json that holds only ids', async () => {
    const { restoreMetadata } = await import('../src/services/metadata/restore');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-unas-proj-old-'));
    fs.writeFileSync(
      path.join(dir, 'projects.json'),
      JSON.stringify([{ id: 'P', title: 'Old', number: 1, items: { nodes: [] } }]),
    );
    const calls = mockFetch([[() => true, () => ({})]]);
    const report = await restoreMetadata({
      token: 't',
      owner: 'acme',
      repo: 'new',
      metaDir: dir,
      categories: ['projects'],
      branches: new Set(),
      sleep: noSleep,
    });
    expect(calls).toHaveLength(0);
    expect(report.categories.projects.notes.join(' ')).toMatch(/predates full Projects backup/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('Projects multi-select fields', () => {
  it('recreates a multi-select field and its values, and leaves org issue fields alone', async () => {
    const calls = mockFetch([
      [
        (c) => c.query.includes('repositoryOwner('),
        () => ({ data: { repositoryOwner: { id: 'O' } } }),
      ],
      [
        (c) => c.query.includes('repository(owner:$o,name:$n){ id }'),
        () => ({ data: { repository: { id: 'R' } } }),
      ],
      [
        (c) => c.query.includes('createProjectV2('),
        () => ({ data: { createProjectV2: { projectV2: { id: 'NP' } } } }),
      ],
      [
        (c) => c.query.includes('fields(first:100)'),
        () => ({
          data: {
            node: {
              fields: {
                nodes: [
                  {
                    id: 'FM',
                    name: 'Tags',
                    dataType: 'MULTI_SELECT',
                    isIssueField: false,
                    multiSelectOptions: [
                      { id: 'm1', name: 'api' },
                      { id: 'm2', name: 'ui' },
                    ],
                  },
                  {
                    id: 'FI',
                    name: 'Severity',
                    dataType: 'MULTI_SELECT',
                    isIssueField: true,
                    multiSelectOptions: [{ id: 's1', name: 'high' }],
                  },
                ],
              },
            },
          },
        }),
      ],
      [
        (c) => c.query.includes('addProjectV2DraftIssue'),
        () => ({ data: { addProjectV2DraftIssue: { projectItem: { id: 'I' } } } }),
      ],
      [(c) => c.url.endsWith('/graphql'), () => ({ data: { ok: true } })],
    ]);
    await restoreProjects(
      {
        token: 't',
        ownerId: 'O',
        repositoryId: async () => null,
        resolveContent: async () => ({ skip: 'none' }),
        sleep: noSleep,
        write: async (fn) => {
          await fn();
          return true;
        },
        note: () => undefined,
      },
      [
        {
          id: 'P',
          number: 1,
          title: 'Board',
          shortDescription: null,
          readme: null,
          closed: false,
          public: false,
          url: '',
          owner: { type: 'Organization', login: 'acme' },
          fields: [
            {
              name: 'Tags',
              dataType: 'MULTI_SELECT',
              options: [
                { name: 'api', color: 'BLUE', description: '' },
                { name: 'ui', color: 'RED', description: '' },
              ],
            },
            { name: 'Severity', dataType: 'MULTI_SELECT', issueField: true, options: [] },
          ],
          views: [],
          linkedRepos: [],
          statusUpdates: [],
          items: [
            {
              type: 'DRAFT_ISSUE',
              archived: false,
              content: { kind: 'DraftIssue', title: 'x', body: '' },
              values: [
                { field: 'Tags', kind: 'multiSelect', value: ['api', 'ui', 'gone'] },
                { field: 'Severity', kind: 'multiSelect', value: ['high'] },
              ],
            },
          ],
        },
      ],
    );
    const fieldCreates = calls.filter((c) => c.query.includes('createProjectV2Field'));
    expect(fieldCreates).toHaveLength(1);
    expect(fieldCreates[0].variables.input).toMatchObject({
      name: 'Tags',
      dataType: 'MULTI_SELECT',
      multiSelectOptions: [{ name: 'api' }, { name: 'ui' }],
    });
    const values = calls.filter((c) => c.query.includes('updateProjectV2ItemFieldValue'));
    expect(values).toHaveLength(1);
    expect(values[0].variables).toMatchObject({
      f: 'FM',
      v: { multiSelectOptionIds: ['m1', 'm2'] },
    });
  });
});
