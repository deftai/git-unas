import fs from 'fs';
import os from 'os';
import path from 'path';
import request from 'supertest';

// requireAuth gates every /api route; stub it so these route unit tests reach the handlers.
jest.mock('../src/middleware/requireAuth', () => ({
  requireAuth: (_req: unknown, _res: unknown, next: () => void): void => next(),
}));

jest.mock('../src/services/archiveService', () => ({
  loadArchiveConfig: jest.fn().mockReturnValue({
    githubToken: 'tok',
    baseDir: '/arc',
    defaultFrequency: 'daily',
    retentionDays: 30,
    encrypt: false,
    passphrase: '',
    entries: [],
  }),
  saveArchiveConfig: jest.fn(),
  maskedConfig: jest.fn((c) => ({
    ...c,
    githubToken: c.githubToken ? '***' : '',
    passphrase: c.passphrase ? '***' : '',
  })),
  startArchiveScheduler: jest.fn(),
  stopArchiveScheduler: jest.fn(),
  startEntryNow: jest.fn(),
  startAllNow: jest.fn(),
  getArchiveActivity: jest.fn(),
  newEntryId: jest.fn().mockReturnValue('uuid-1234'),
  nextRunDate: jest.fn().mockReturnValue(new Date('2026-12-01T02:00:00Z')),
  listSnapshots: jest.fn().mockReturnValue([]),
  listRestoreTargetOptions: jest.fn().mockReturnValue([]),
  addRestoreTarget: jest.fn(),
  updateRestoreTarget: jest.fn(),
  removeRestoreTarget: jest.fn(),
}));

jest.mock('../src/services/githubService', () => ({
  listUserOrgs: jest.fn().mockResolvedValue([{ id: 1, login: 'myorg', description: null }]),
  listVisibleOrgs: jest.fn().mockResolvedValue([{ id: 1, login: 'myorg', description: null }]),
  listOrgRepos: jest
    .fn()
    .mockResolvedValue([{ name: 'repo-x', private: false, archived: false, description: null }]),
  listUserRepos: jest
    .fn()
    .mockResolvedValue([{ name: 'my-repo', private: true, archived: false, description: null }]),
  validateToken: jest.fn().mockResolvedValue('demiurge28'),
}));

jest.mock('../src/services/restoreService', () => {
  class RestoreBlockedError extends Error {
    code: string;
    inspection?: unknown;
    constructor(code: string, message: string, inspection?: unknown) {
      super(message);
      this.code = code;
      this.inspection = inspection;
    }
  }
  return {
    previewRestore: jest.fn(),
    executeRestore: jest.fn(),
    RestoreBlockedError,
  };
});

jest.mock('../src/services/scheduleService', () => ({
  loadConfig: jest.fn().mockReturnValue({
    enabled: false,
    hour: 6,
    minute: 0,
    days: [],
    source: '',
    backupDir: '',
    keepCount: 7,
  }),
  startScheduler: jest.fn(),
}));

import {
  loadArchiveConfig,
  saveArchiveConfig,
  startArchiveScheduler,
  startEntryNow,
  startAllNow,
  newEntryId,
  listSnapshots,
  addRestoreTarget,
  removeRestoreTarget,
} from '../src/services/archiveService';
import { listOrgRepos, validateToken } from '../src/services/githubService';
import {
  executeRestore,
  previewRestore,
  RestoreBlockedError,
} from '../src/services/restoreService';

const mockLoadArchiveConfig = loadArchiveConfig as jest.MockedFunction<typeof loadArchiveConfig>;
const mockSaveArchiveConfig = saveArchiveConfig as jest.MockedFunction<typeof saveArchiveConfig>;
const mockStartEntryNow = startEntryNow as jest.MockedFunction<typeof startEntryNow>;
const mockStartAllNow = startAllNow as jest.MockedFunction<typeof startAllNow>;
const mockNewEntryId = newEntryId as jest.MockedFunction<typeof newEntryId>;
const mockListOrgRepos = listOrgRepos as jest.MockedFunction<typeof listOrgRepos>;
const mockPreviewRestore = previewRestore as jest.MockedFunction<typeof previewRestore>;
const mockExecuteRestore = executeRestore as jest.MockedFunction<typeof executeRestore>;
const mockListSnapshots = listSnapshots as jest.MockedFunction<typeof listSnapshots>;
const mockAddRestoreTarget = addRestoreTarget as jest.MockedFunction<typeof addRestoreTarget>;
const mockRemoveRestoreTarget = removeRestoreTarget as jest.MockedFunction<
  typeof removeRestoreTarget
>;

async function getApp() {
  const { app } = await import('../src/server');
  return app;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockLoadArchiveConfig.mockReturnValue({
    githubToken: 'tok',
    baseDir: '/arc',
    defaultFrequency: 'daily',
    retentionDays: 30,
    encrypt: false,
    passphrase: '',
    entries: [],
  });
  mockNewEntryId.mockReturnValue('uuid-1234');
});

// ---------------------------------------------------------------------------
// GET /api/archive/config
// ---------------------------------------------------------------------------
describe('GET /api/archive/config', () => {
  it('returns 200 with masked config', async () => {
    const app = await getApp();
    const res = await request(app).get('/api/archive/config');
    expect(res.status).toBe(200);
    expect(res.body.githubToken).toBe('***');
    expect(res.body.defaultFrequency).toBe('daily');
  });
});

// ---------------------------------------------------------------------------
// POST /api/archive/config
// ---------------------------------------------------------------------------
describe('POST /api/archive/config', () => {
  it('returns 400 for invalid defaultFrequency', async () => {
    const app = await getApp();
    const res = await request(app).post('/api/archive/config').send({ defaultFrequency: 'yearly' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/defaultFrequency/);
  });

  it('saves and returns masked config on success', async () => {
    const app = await getApp();
    const res = await request(app).post('/api/archive/config').send({
      githubToken: 'newtoken',
      baseDir: '/mnt/archives',
      defaultFrequency: 'weekly',
    });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(mockSaveArchiveConfig).toHaveBeenCalledTimes(1);
    expect(startArchiveScheduler).toHaveBeenCalledTimes(1);
  });

  it('preserves existing token when *** is sent', async () => {
    const app = await getApp();
    await request(app).post('/api/archive/config').send({ githubToken: '***' });
    const saved = mockSaveArchiveConfig.mock.calls[0]?.[0];
    expect(saved?.githubToken).toBe('tok'); // preserved from mock
  });
});

// ---------------------------------------------------------------------------
// POST /api/archive/config/validate-token
// ---------------------------------------------------------------------------
describe('POST /api/archive/config/validate-token', () => {
  it('returns valid=true with login on success', async () => {
    const app = await getApp();
    const res = await request(app)
      .post('/api/archive/config/validate-token')
      .send({ token: 'ghp_abc' });
    expect(res.status).toBe(200);
    expect(res.body.valid).toBe(true);
    expect(res.body.login).toBe('demiurge28');
  });

  it('returns 400 when no token is available', async () => {
    mockLoadArchiveConfig.mockReturnValue({ ...mockLoadArchiveConfig(), githubToken: '' } as any);
    const app = await getApp();
    const res = await request(app).post('/api/archive/config/validate-token').send({});
    expect(res.status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// GET /api/archive/orgs
// ---------------------------------------------------------------------------
describe('GET /api/archive/orgs', () => {
  it('returns 200 with orgs list', async () => {
    const app = await getApp();
    const res = await request(app).get('/api/archive/orgs');
    expect(res.status).toBe(200);
    expect(res.body.orgs[0].login).toBe('myorg');
  });

  it('returns 400 when token is not configured', async () => {
    mockLoadArchiveConfig.mockReturnValueOnce({
      ...mockLoadArchiveConfig(),
      githubToken: '',
    } as any);
    const app = await getApp();
    const res = await request(app).get('/api/archive/orgs');
    expect(res.status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// GET /api/archive/repos
// ---------------------------------------------------------------------------
describe('GET /api/archive/repos', () => {
  it('returns org repos when ?org= is supplied', async () => {
    const app = await getApp();
    const res = await request(app).get('/api/archive/repos?org=myorg');
    expect(res.status).toBe(200);
    expect(res.body.repos[0].name).toBe('repo-x');
  });

  it('returns user repos when no ?org is supplied', async () => {
    const app = await getApp();
    const res = await request(app).get('/api/archive/repos');
    expect(res.status).toBe(200);
    expect(res.body.repos[0].name).toBe('my-repo');
  });
});

// ---------------------------------------------------------------------------
// GET /api/archive/status
// ---------------------------------------------------------------------------
describe('GET /api/archive/status', () => {
  it('returns entries with nextRun', async () => {
    mockLoadArchiveConfig.mockReturnValue({
      githubToken: 'tok',
      baseDir: '/arc',
      defaultFrequency: 'daily',
      encrypt: false,
      passphrase: '',
      retentionDays: 30,
      entries: [
        {
          id: 'e1',
          type: 'repo',
          owner: 'acme',
          repo: 'api',
          includeRepos: [],
          excludeRepos: [],
          frequency: null,
          retentionDays: null,
          enabled: true,
          lastRun: null,
          lastStatus: null,
          lastMessage: null,
        },
      ],
    });
    const app = await getApp();
    const res = await request(app).get('/api/archive/status');
    expect(res.status).toBe(200);
    expect(res.body.entries).toHaveLength(1);
    expect(res.body.entries[0].nextRun).not.toBeNull();
    expect(res.body.defaultFrequency).toBe('daily');
  });
});

// ---------------------------------------------------------------------------
// POST /api/archive/entries
// ---------------------------------------------------------------------------
describe('POST /api/archive/entries', () => {
  it('returns 400 for invalid type', async () => {
    const app = await getApp();
    const res = await request(app).post('/api/archive/entries').send({ type: 'bad', owner: 'x' });
    expect(res.status).toBe(400);
  });

  it('returns 400 when repo is missing for type=repo', async () => {
    const app = await getApp();
    const res = await request(app).post('/api/archive/entries').send({ type: 'repo', owner: 'x' });
    expect(res.status).toBe(400);
  });

  it('creates a repo entry with generated id', async () => {
    const app = await getApp();
    const res = await request(app).post('/api/archive/entries').send({
      type: 'repo',
      owner: 'acme',
      repo: 'api',
      frequency: 'weekly',
    });
    expect(res.status).toBe(201);
    expect(res.body.entry.id).toBe('uuid-1234');
    expect(res.body.entry.type).toBe('repo');
    expect(res.body.entry.owner).toBe('acme');
    expect(res.body.entry.frequency).toBe('weekly');
  });

  it('stores a per-entry token on a repo entry and masks it in the response', async () => {
    const app = await getApp();
    const res = await request(app).post('/api/archive/entries').send({
      type: 'repo',
      owner: 'acme',
      repo: 'api',
      token: 'github_pat_repo_scoped',
    });
    expect(res.status).toBe(201);
    expect(res.body.entry.token).toBe('***');
    const calls = mockSaveArchiveConfig.mock.calls;
    const saved = calls[calls.length - 1]?.[0];
    const added = saved?.entries.find((e) => e.owner === 'acme' && e.repo === 'api');
    expect(added?.token).toBe('github_pat_repo_scoped');
  });

  it('creates an org entry with includeRepos=["*"] by default', async () => {
    const app = await getApp();
    const res = await request(app).post('/api/archive/entries').send({
      type: 'org',
      owner: 'myorg',
    });
    expect(res.status).toBe(201);
    expect(res.body.entry.includeRepos).toEqual(['*']);
  });

  it('returns 400 for invalid frequency', async () => {
    const app = await getApp();
    const res = await request(app).post('/api/archive/entries').send({
      type: 'repo',
      owner: 'x',
      repo: 'y',
      frequency: 'annually',
    });
    expect(res.status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// PATCH /api/archive/entries/:id
// ---------------------------------------------------------------------------
describe('PATCH /api/archive/entries/:id', () => {
  it('returns 404 for unknown id', async () => {
    mockLoadArchiveConfig.mockReturnValue({ ...mockLoadArchiveConfig(), entries: [] } as any);
    const app = await getApp();
    const res = await request(app).patch('/api/archive/entries/no-such').send({ enabled: false });
    expect(res.status).toBe(404);
  });

  it('updates the entry and restarts scheduler', async () => {
    const entry = {
      id: 'e1',
      type: 'repo',
      owner: 'x',
      repo: 'y',
      includeRepos: [],
      excludeRepos: [],
      frequency: null,
      retentionDays: null,
      enabled: true,
      lastRun: null,
      lastStatus: null,
      lastMessage: null,
    };
    const cfg = { ...mockLoadArchiveConfig(), entries: [entry] };
    mockLoadArchiveConfig.mockReturnValue(cfg as any);
    const app = await getApp();
    const res = await request(app).patch('/api/archive/entries/e1').send({ enabled: false });
    expect(res.status).toBe(200);
    expect(res.body.entry.enabled).toBe(false);
    expect(mockSaveArchiveConfig).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// DELETE /api/archive/entries/:id
// ---------------------------------------------------------------------------
describe('DELETE /api/archive/entries/:id', () => {
  it('returns 404 for unknown id', async () => {
    mockLoadArchiveConfig.mockReturnValue({ ...mockLoadArchiveConfig(), entries: [] } as any);
    const app = await getApp();
    const res = await request(app).delete('/api/archive/entries/no-such');
    expect(res.status).toBe(404);
  });

  it('removes entry and saves config', async () => {
    const entry = {
      id: 'e1',
      type: 'repo',
      owner: 'x',
      repo: 'y',
      includeRepos: [],
      excludeRepos: [],
      frequency: null,
      retentionDays: null,
      enabled: true,
      lastRun: null,
      lastStatus: null,
      lastMessage: null,
    };
    const cfg = { ...mockLoadArchiveConfig(), entries: [entry] };
    mockLoadArchiveConfig.mockReturnValue(cfg as any);
    const app = await getApp();
    const res = await request(app).delete('/api/archive/entries/e1');
    expect(res.status).toBe(200);
    expect(mockSaveArchiveConfig).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// POST /api/archive/run
// ---------------------------------------------------------------------------
describe('POST /api/archive/run', () => {
  it('calls startAllNow and returns success', async () => {
    const app = await getApp();
    const res = await request(app).post('/api/archive/run').send({});
    expect(res.status).toBe(202);
    expect(res.body.success).toBe(true);
    expect(mockStartAllNow).toHaveBeenCalled();
  });

  it('returns 409 when something is running', async () => {
    mockStartAllNow.mockImplementationOnce(() => {
      throw new Error('An archive or restore is already running');
    });
    const app = await getApp();
    const res = await request(app).post('/api/archive/run').send({});
    expect(res.status).toBe(409);
  });
});

// ---------------------------------------------------------------------------
// POST /api/archive/run/:id
// ---------------------------------------------------------------------------
describe('POST /api/archive/run/:id', () => {
  it('calls startEntryNow with the correct id', async () => {
    mockLoadArchiveConfig.mockReturnValue({
      ...mockLoadArchiveConfig(),
      entries: [
        {
          id: 'e1',
          type: 'repo',
          owner: 'x',
          repo: 'y',
          includeRepos: [],
          excludeRepos: [],
          frequency: null,
          retentionDays: null,
          enabled: true,
          lastRun: null,
          lastStatus: null,
          lastMessage: null,
        },
      ],
    } as any);
    const app = await getApp();
    const res = await request(app).post('/api/archive/run/e1').send({});
    expect(res.status).toBe(202);
    expect(mockStartEntryNow).toHaveBeenCalledWith('e1');
  });

  it('returns 500 when startEntryNow throws', async () => {
    mockStartEntryNow.mockImplementationOnce(() => {
      throw new Error('no entry');
    });
    const app = await getApp();
    const res = await request(app).post('/api/archive/run/bad-id').send({});
    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/no entry/);
  });
});

describe('POST /api/archive/config/validate-token redaction', () => {
  it('does not return the submitted token in the error', async () => {
    (validateToken as jest.Mock).mockRejectedValueOnce(
      new Error('GitHub rejected ghp_supersecretvalue'),
    );
    const app = await getApp();
    const res = await request(app)
      .post('/api/archive/config/validate-token')
      .send({ token: 'ghp_supersecretvalue' });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).not.toContain('ghp_supersecretvalue');
    expect(res.body.error).toMatch(/ghp_\*\*\*/);
  });
});

describe('GET /api/archive/repos per-org token', () => {
  it('uses the org entry token instead of the global token', async () => {
    mockLoadArchiveConfig.mockReturnValue({
      githubToken: 'global-token',
      baseDir: '/arc',
      defaultFrequency: 'daily',
      retentionDays: 30,
      encrypt: false,
      passphrase: '',
      entries: [
        {
          id: 'e1',
          type: 'org',
          owner: 'deftai',
          includeRepos: ['*'],
          excludeRepos: [],
          frequency: null,
          retentionDays: null,
          enabled: true,
          lastRun: null,
          lastStatus: null,
          lastMessage: null,
          token: 'org-token-value',
        },
      ],
    } as ReturnType<typeof loadArchiveConfig>);
    const app = await getApp();
    const res = await request(app).get('/api/archive/repos?org=deftai');
    expect(res.status).toBe(200);
    expect(mockListOrgRepos).toHaveBeenCalledWith('org-token-value', 'deftai');
    expect(JSON.stringify(res.body)).not.toContain('org-token-value');
  });
});

describe('POST /api/archive/entries token masking', () => {
  it('stores an org token but returns it masked', async () => {
    const app = await getApp();
    const res = await request(app).post('/api/archive/entries').send({
      type: 'org',
      owner: 'deft-internal',
      token: 'ghp_per_org_secret',
      enterprise: 'deftai',
    });
    expect(res.status).toBe(201);
    expect(res.body.entry.token).toBe('***');
    expect(res.body.entry.enterprise).toBe('deftai');
    expect(JSON.stringify(res.body)).not.toContain('ghp_per_org_secret');
    const calls = mockSaveArchiveConfig.mock.calls;
    const saved = calls[calls.length - 1]?.[0];
    const last = saved?.entries[saved.entries.length - 1];
    expect(last?.token).toBe('ghp_per_org_secret');
  });
});

describe('restore routes', () => {
  it('lists snapshots', async () => {
    mockListSnapshots.mockReturnValueOnce([
      {
        runName: 'deftai_2026-12-01_02-00-00',
        runDir: '/arc/x',
        archivedAt: null,
        repos: [],
        orgProjects: null,
      },
    ]);
    const app = await getApp();
    const res = await request(app).get('/api/archive/snapshots');
    expect(res.status).toBe(200);
    expect(res.body.runs).toHaveLength(1);
  });

  it('returns 400 when the base dir is not configured', async () => {
    mockLoadArchiveConfig.mockReturnValueOnce({
      githubToken: 'tok',
      baseDir: '',
      defaultFrequency: 'daily',
      retentionDays: 30,
      encrypt: false,
      passphrase: '',
      entries: [],
    } as ReturnType<typeof loadArchiveConfig>);
    const app = await getApp();
    const res = await request(app).get('/api/archive/snapshots');
    expect(res.status).toBe(400);
  });

  it('adds a restore target and masks its token', async () => {
    mockAddRestoreTarget.mockReturnValueOnce({
      id: 't1',
      owner: 'deft-internal',
      ownerType: 'org',
      token: '***',
      enterprise: 'deftai',
    });
    const app = await getApp();
    const res = await request(app).post('/api/archive/restore-targets').send({
      owner: 'deft-internal',
      ownerType: 'org',
      token: 'ghp_target_secret',
      enterprise: 'deftai',
    });
    expect(res.status).toBe(201);
    expect(res.body.target.token).toBe('***');
    expect(JSON.stringify(res.body)).not.toContain('ghp_target_secret');
  });

  it('returns 404 when deleting an unknown restore target', async () => {
    mockRemoveRestoreTarget.mockImplementationOnce(() => {
      throw new Error('Restore target not found');
    });
    const app = await getApp();
    const res = await request(app).delete('/api/archive/restore-targets/missing');
    expect(res.status).toBe(404);
  });

  it('previews a restore', async () => {
    mockPreviewRestore.mockResolvedValueOnce({
      dryRun: true,
      refs: ['refs/heads/main'],
      refspecs: ['refs/heads/*:refs/heads/*', 'refs/tags/*:refs/tags/*'],
      blocked: false,
      blockCode: null,
      blockReason: null,
      wouldDeleteRefs: false,
      gitDataOnly: true,
      metadataReport: null,
      warnings: [],
      created: false,
      unarchived: false,
      force: false,
      defaultBranch: 'main',
      tokenSource: 'restore-target',
      source: {
        owner: 'deftai',
        repo: 'api',
        filename: 'deftai__api.tar.gz',
        runName: 'run',
        encrypted: false,
        symlinked: false,
      },
      target: { owner: 'deft-internal', repo: 'api', ownerType: 'org' },
      inspection: null,
    });
    const app = await getApp();
    const res = await request(app).post('/api/archive/restore/preview').send({
      runDir: '/arc/run',
      filename: 'deftai__api.tar.gz',
      targetOwner: 'deft-internal',
      targetRepo: 'api',
    });
    expect(res.status).toBe(200);
    expect(res.body.refspecs).toEqual(['refs/heads/*:refs/heads/*', 'refs/tags/*:refs/tags/*']);
    expect(res.body.target.owner).toBe('deft-internal');
  });

  it('returns 409 when the target is not empty', async () => {
    mockExecuteRestore.mockRejectedValueOnce(
      new RestoreBlockedError('NONEMPTY', 'target is not empty'),
    );
    const app = await getApp();
    const res = await request(app).post('/api/archive/restore').send({
      runDir: '/arc/run',
      filename: 'deftai__api.tar.gz',
      targetOwner: 'deft-internal',
      targetRepo: 'api',
      force: false,
    });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('NONEMPTY');
  });

  it('returns 409 when the target is archived', async () => {
    mockExecuteRestore.mockRejectedValueOnce(
      new RestoreBlockedError('ARCHIVED', 'archived on GitHub'),
    );
    const app = await getApp();
    const res = await request(app).post('/api/archive/restore').send({
      runDir: '/arc/run',
      filename: 'deftai__api.tar.gz',
      targetOwner: 'deftai',
      targetRepo: 'api',
    });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('ARCHIVED');
  });
});
