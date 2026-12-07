function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return {
    ok: status < 400,
    status,
    statusText: status < 400 ? 'OK' : 'ERR',
    headers: new Headers(headers),
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

describe('githubService org listing', () => {
  const realFetch = global.fetch;

  afterEach(() => {
    global.fetch = realFetch;
    jest.resetModules();
  });

  it('merges /user/orgs with active memberships and does not call the enterprise API', async () => {
    const urls: string[] = [];
    global.fetch = jest.fn(async (input: string | URL | Request) => {
      const url = String(input);
      urls.push(url);
      if (url.includes('/user/orgs')) {
        return jsonResponse([
          { id: 1, login: 'deftai', description: null, avatar_url: '' },
        ]) as Response;
      }
      if (url.includes('/user/memberships/orgs')) {
        return jsonResponse([
          {
            state: 'active',
            organization: { id: 1, login: 'deftai', description: null, avatar_url: '' },
          },
          {
            state: 'active',
            organization: {
              id: 2,
              login: 'deft-internal',
              description: 'internal',
              avatar_url: '',
            },
          },
          {
            state: 'pending',
            organization: { id: 3, login: 'ignored', description: null, avatar_url: '' },
          },
        ]) as Response;
      }
      throw new Error(`unexpected ${url}`);
    }) as typeof fetch;

    const { listVisibleOrgs } = await import('../src/services/githubService');
    const orgs = await listVisibleOrgs('token-value');
    expect(orgs.map((org) => org.login)).toEqual(['deft-internal', 'deftai']);
    expect(urls.join('\n')).not.toContain('/enterprises');
  });

  it('keeps /user/orgs when membership lookup is forbidden', async () => {
    global.fetch = jest.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/user/memberships/orgs')) return jsonResponse('nope', 403) as Response;
      if (url.includes('/user/orgs')) {
        return jsonResponse([
          { id: 1, login: 'deftai', description: null, avatar_url: '' },
        ]) as Response;
      }
      throw new Error(`unexpected ${url}`);
    }) as typeof fetch;

    const { listVisibleOrgs } = await import('../src/services/githubService');
    const orgs = await listVisibleOrgs('token-value');
    expect(orgs.map((org) => org.login)).toEqual(['deftai']);
  });
});

describe('inspectRestoreTarget', () => {
  const realFetch = global.fetch;

  afterEach(() => {
    global.fetch = realFetch;
    jest.resetModules();
  });

  function mockGraphql(data: unknown, status = 200, headers: Record<string, string> = {}) {
    global.fetch = jest.fn(
      async () => jsonResponse(data, status, headers) as Response,
    ) as typeof fetch;
  }

  it('allows create when the org grants viewerCanCreateRepositories', async () => {
    mockGraphql({
      data: {
        viewer: { login: 'ben' },
        organization: { viewerCanCreateRepositories: true },
        repository: null,
      },
    });
    const { inspectRestoreTarget } = await import('../src/services/githubService');
    const inspection = await inspectRestoreTarget('tok', 'deft-internal', 'api', 'org');
    expect(inspection.exists).toBe(false);
    expect(inspection.canCreate).toBe(true);
    expect(inspection.orgVisible).toBe(true);
    expect(inspection.empty).toBe(true);
  });

  it('rejects create when the token can see the org but cannot create repos', async () => {
    mockGraphql({
      data: {
        viewer: { login: 'ben' },
        organization: { viewerCanCreateRepositories: false },
        repository: null,
      },
    });
    const { inspectRestoreTarget } = await import('../src/services/githubService');
    const inspection = await inspectRestoreTarget('tok', 'deft-internal', 'api', 'org');
    expect(inspection.canCreate).toBe(false);
    expect(inspection.orgVisible).toBe(true);
  });

  it('treats a missing default branch as an empty repo and READ as not pushable', async () => {
    mockGraphql({
      data: {
        viewer: { login: 'ben' },
        organization: { viewerCanCreateRepositories: true },
        repository: { isArchived: false, viewerPermission: 'READ', defaultBranchRef: null },
      },
    });
    const { inspectRestoreTarget } = await import('../src/services/githubService');
    const inspection = await inspectRestoreTarget('tok', 'deft-internal', 'api', 'org');
    expect(inspection.exists).toBe(true);
    expect(inspection.empty).toBe(true);
    expect(inspection.canPush).toBe(false);
    expect(inspection.canAdmin).toBe(false);
  });

  it('marks a repo with a default branch as non-empty and ADMIN as able to push', async () => {
    mockGraphql({
      data: {
        viewer: { login: 'ben' },
        organization: { viewerCanCreateRepositories: false },
        repository: {
          isArchived: true,
          viewerPermission: 'ADMIN',
          defaultBranchRef: { name: 'main' },
        },
      },
    });
    const { inspectRestoreTarget } = await import('../src/services/githubService');
    const inspection = await inspectRestoreTarget('tok', 'deftai', 'api', 'org');
    expect(inspection.empty).toBe(false);
    expect(inspection.archived).toBe(true);
    expect(inspection.canPush).toBe(true);
    expect(inspection.canAdmin).toBe(true);
    expect(inspection.defaultBranch).toBe('main');
  });

  it('requires the classic repo scope to create a repo for the authenticated user', async () => {
    mockGraphql(
      {
        data: {
          viewer: { login: 'ben' },
          organization: null,
          repository: null,
        },
      },
      200,
      { 'x-oauth-scopes': 'public_repo' },
    );
    const { inspectRestoreTarget } = await import('../src/services/githubService');
    const inspection = await inspectRestoreTarget('tok', 'ben', 'api', 'user');
    expect(inspection.canCreate).toBe(false);
    expect(inspection.orgVisible).toBeNull();
  });

  it('fails clearly when GitHub rejects the token', async () => {
    mockGraphql({ message: 'bad credentials' }, 401);
    const { inspectRestoreTarget } = await import('../src/services/githubService');
    await expect(inspectRestoreTarget('tok', 'deft-internal', 'api', 'org')).rejects.toThrow(
      /rejected the restore token \(401\)/,
    );
  });
});

describe('createRepo', () => {
  const realFetch = global.fetch;

  afterEach(() => {
    global.fetch = realFetch;
    jest.resetModules();
  });

  it('creates a private org repo', async () => {
    let body = '';
    let url = '';
    global.fetch = jest.fn(async (input: string | URL | Request, init?: RequestInit) => {
      url = String(input);
      body = String(init?.body ?? '');
      return jsonResponse({ id: 1 }) as Response;
    }) as typeof fetch;
    const { createRepo } = await import('../src/services/githubService');
    await createRepo('tok', {
      owner: 'deft-internal',
      repo: 'api',
      ownerType: 'org',
      makePrivate: true,
    });
    expect(url).toContain('/orgs/deft-internal/repos');
    expect(JSON.parse(body)).toMatchObject({ name: 'api', private: true, auto_init: false });
  });

  it('updates archive state and the default branch', async () => {
    const calls: { url: string; body: string }[] = [];
    global.fetch = jest.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, body: String(init?.body ?? '') });
      if (url.includes('/user/repos') || url.includes('/orgs/'))
        return jsonResponse([]) as Response;
      if (url.endsWith('/user') || url.includes('/user?'))
        return jsonResponse({ login: 'ben' }) as Response;
      return jsonResponse({}) as Response;
    }) as typeof fetch;
    const { setRepoArchived, setDefaultBranch, validateToken, listOrgRepos, listUserRepos } =
      await import('../src/services/githubService');
    await setRepoArchived('tok', 'deft-internal', 'api', false);
    await setDefaultBranch('tok', 'deft-internal', 'api', 'develop');
    await validateToken('tok');
    await listOrgRepos('tok', 'deftai');
    await listUserRepos('tok');
    expect(calls[0].url).toContain('/repos/deft-internal/api');
    expect(JSON.parse(calls[0].body)).toEqual({ archived: false });
    expect(JSON.parse(calls[1].body)).toEqual({ default_branch: 'develop' });
    expect(calls.some((call) => call.url.includes('/orgs/deftai/repos'))).toBe(true);
    expect(calls.some((call) => call.url.includes('/user/repos'))).toBe(true);
    expect(calls.some((call) => call.url.endsWith('/user') || call.url.includes('/user?'))).toBe(
      true,
    );
  });

  it('throws GithubApiError with the status on failure', async () => {
    global.fetch = jest.fn(async () => jsonResponse('no', 403) as Response) as typeof fetch;
    const { createRepo } = await import('../src/services/githubService');
    await expect(
      createRepo('tok', { owner: 'ben', repo: 'api', ownerType: 'user', makePrivate: true }),
    ).rejects.toMatchObject({ name: 'GithubApiError', status: 403 });
  });
});
