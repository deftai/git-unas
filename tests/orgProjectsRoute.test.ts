import express from 'express';
import request from 'supertest';

jest.mock('../src/middleware/requireAuth', () => ({
  requireAuth: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

const tryBegin = jest.fn().mockReturnValue(true);
const endOp = jest.fn();
jest.mock('../src/services/archiveService', () => ({
  loadArchiveConfig: jest.fn().mockReturnValue({
    githubToken: 'ghp_archive',
    restoreToken: '',
    passphrase: 'saved-pass',
    baseDir: '/arc',
    entries: [],
    restoreTargets: [],
  }),
  resolveOrgProjectsPath: jest.fn().mockReturnValue('/arc/acme_run/acme.org-projects.json'),
  resolveRestoreToken: jest.fn().mockReturnValue({ token: 'ghp_restore', source: 'restore-token' }),
  tryBeginOperation: (...args: unknown[]) => tryBegin(...args),
  endOperation: (...args: unknown[]) => endOp(...args),
}));

const file = { owner: 'acme', status: 'ok', projects: [], timestamp: 't', gitUnasVersion: 'x' };
jest.mock('../src/services/metadata/orgProjects', () => ({
  readOrgProjectsFile: jest.fn(async () => file),
  previewOrgProjectsRestore: jest.fn(async (o: { targetOwner: string }) => ({
    owner: 'acme',
    targetOwner: o.targetOwner,
    projects: [],
    repositories: [],
  })),
  restoreOrgProjects: jest.fn(async () => ({ created: 3, skipped: 0, failed: 0, notes: [] })),
}));

import { archiveRouter } from '../src/routes/archive';
import * as orgProjects from '../src/services/metadata/orgProjects';

function app() {
  const a = express();
  a.use(express.json());
  a.use('/api/archive', archiveRouter);
  return a;
}

beforeEach(() => {
  jest.clearAllMocks();
  tryBegin.mockReturnValue(true);
});

describe('POST /api/archive/restore/org-projects', () => {
  it('previews into the source org by default and uses the saved passphrase', async () => {
    const res = await request(app())
      .post('/api/archive/restore/org-projects')
      .send({ runDir: 'acme_run' });
    expect(res.status).toBe(200);
    expect(res.body.preview.targetOwner).toBe('acme');
    expect(orgProjects.readOrgProjectsFile).toHaveBeenCalledWith(
      '/arc/acme_run/acme.org-projects.json',
      'saved-pass',
      '/arc',
    );
    expect(orgProjects.restoreOrgProjects).not.toHaveBeenCalled();
    expect(tryBegin).not.toHaveBeenCalled();
  });

  it('restores under the operation lock and releases it', async () => {
    const res = await request(app())
      .post('/api/archive/restore/org-projects')
      .send({ runDir: 'acme_run', targetOwner: 'acme-new', execute: true });
    expect(res.status).toBe(200);
    expect(res.body.report.created).toBe(3);
    expect(orgProjects.restoreOrgProjects).toHaveBeenCalledWith(
      expect.objectContaining({ token: 'ghp_restore', targetOwner: 'acme-new' }),
    );
    expect(tryBegin).toHaveBeenCalledWith('restore');
    expect(endOp).toHaveBeenCalledTimes(1);
  });

  it('refuses while another archive or restore runs', async () => {
    tryBegin.mockReturnValue(false);
    const res = await request(app())
      .post('/api/archive/restore/org-projects')
      .send({ runDir: 'acme_run', execute: true });
    expect(res.status).toBe(409);
    expect(orgProjects.readOrgProjectsFile).not.toHaveBeenCalled();
    expect(orgProjects.restoreOrgProjects).not.toHaveBeenCalled();
    expect(endOp).not.toHaveBeenCalled();
  });
});
