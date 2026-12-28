import { Router, Request, Response } from 'express';
import {
  loadArchiveConfig,
  saveArchiveConfig,
  maskedConfig,
  startArchiveScheduler,
  startEntryNow,
  startAllNow,
  newEntryId,
  nextRunDate,
  getArchiveProgress,
  getArchiveActivity,
  loadRunHistory,
  listSnapshots,
  resolveSnapshot,
  listRestoreTargetOptions,
  addRestoreTarget,
  updateRestoreTarget,
  removeRestoreTarget,
  type ArchiveEntry,
  type ArchiveConfig,
  type Frequency,
  resolveOrgProjectsPath,
  tryBeginOperation,
  endOperation,
  resolveRestoreToken,
} from '../services/archiveService';
import {
  listVisibleOrgs,
  listOrgRepos,
  listUserRepos,
  validateToken,
} from '../services/githubService';
import {
  executeRestore,
  previewRestore,
  RestoreBlockedError,
  type RestoreInput,
} from '../services/restoreService';
import { redactSecrets } from '../services/redact';
import { METADATA_CATEGORIES } from '../services/metadata/types';
import { metadataSibling, readMetadataManifest } from '../services/metadata/files';
import {
  previewOrgProjectsRestore,
  readOrgProjectsFile,
  restoreOrgProjects,
} from '../services/metadata/orgProjects';

export const archiveRouter = Router();

const VALID_FREQUENCIES: Frequency[] = ['hourly', 'daily', 'weekly', 'monthly'];

function maskToken<T extends { token?: string | null }>(obj: T): T {
  return { ...obj, token: obj.token ? '***' : '' };
}

function knownSecrets(config: ArchiveConfig, extra?: string): Array<string | null | undefined> {
  return [
    extra,
    config.githubToken,
    config.restoreToken,
    config.passphrase,
    ...config.entries.map((e) => e.token ?? ''),
    ...(config.restoreTargets ?? []).map((t) => t.token),
  ];
}

function publicError(err: unknown, config?: ArchiveConfig, extra?: string): string {
  const message = err instanceof Error ? err.message : String(err);
  return redactSecrets(message, config ? knownSecrets(config, extra) : [extra]);
}

function tokenForOrg(config: ArchiveConfig, org: string | undefined, explicit?: string): string {
  if (explicit && explicit !== '***') return explicit;
  if (org) {
    const entry = config.entries.find((e) => e.type === 'org' && e.owner === org && e.token);
    if (entry?.token) return entry.token;
  }
  return config.githubToken;
}

function repoSummary(
  repos: { name: string; private: boolean; archived: boolean; description: string | null }[],
) {
  return repos.map((r) => ({
    name: r.name,
    private: r.private,
    archived: r.archived,
    description: r.description,
  }));
}

// ---------------------------------------------------------------------------
// GET /api/archive/config
// ---------------------------------------------------------------------------
archiveRouter.get('/config', (_req: Request, res: Response) => {
  const config = loadArchiveConfig();
  res.json(maskedConfig(config));
});

// ---------------------------------------------------------------------------
// POST /api/archive/config
// Accepts the full config object. Token/passphrase of "***" means keep existing.
// ---------------------------------------------------------------------------
archiveRouter.post('/config', (req: Request, res: Response) => {
  const body = req.body as Partial<ArchiveConfig>;
  const current = loadArchiveConfig();

  const freq = (body.defaultFrequency ?? current.defaultFrequency) as Frequency;
  if (!VALID_FREQUENCIES.includes(freq)) {
    res
      .status(400)
      .json({ error: `defaultFrequency must be one of: ${VALID_FREQUENCIES.join(', ')}` });
    return;
  }

  const retentionDays =
    body.retentionDays !== undefined ? Number(body.retentionDays) : current.retentionDays;
  if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 180) {
    res.status(400).json({ error: 'retentionDays must be an integer between 1 and 180' });
    return;
  }

  const updated: ArchiveConfig = {
    githubToken:
      body.githubToken === '***' || body.githubToken === undefined
        ? current.githubToken
        : (body.githubToken ?? ''),
    restoreToken:
      body.restoreToken === '***' || body.restoreToken === undefined
        ? (current.restoreToken ?? '')
        : (body.restoreToken ?? ''),
    restoreTargets: current.restoreTargets ?? [],
    passphrase:
      body.passphrase === '***' || body.passphrase === undefined
        ? current.passphrase
        : (body.passphrase ?? ''),
    baseDir: typeof body.baseDir === 'string' ? body.baseDir : current.baseDir,
    defaultFrequency: freq,
    retentionDays,
    encrypt: typeof body.encrypt === 'boolean' ? body.encrypt : current.encrypt,
    entries: Array.isArray(body.entries) ? body.entries : current.entries,
  };

  saveArchiveConfig(updated);
  startArchiveScheduler(updated);

  res.json({ success: true, config: maskedConfig(updated) });
});

// ---------------------------------------------------------------------------
// POST /api/archive/config/validate-token
// ---------------------------------------------------------------------------
archiveRouter.post('/config/validate-token', async (req: Request, res: Response) => {
  const { token } = req.body as { token?: string };
  const resolved = token && token !== '***' ? token : loadArchiveConfig().githubToken;
  if (!resolved) {
    res.status(400).json({ error: 'No token supplied' });
    return;
  }
  try {
    const login = await validateToken(resolved);
    res.json({ valid: true, login });
  } catch (err) {
    const config = loadArchiveConfig();
    res.status(400).json({ valid: false, error: publicError(err, config, resolved) });
  }
});

// ---------------------------------------------------------------------------
// GET /api/archive/orgs  — list orgs accessible to the configured token
// ---------------------------------------------------------------------------
archiveRouter.get('/orgs', async (_req: Request, res: Response) => {
  const config = loadArchiveConfig();
  if (!config.githubToken) {
    res.status(400).json({ error: 'GitHub token not configured' });
    return;
  }
  try {
    // /user/orgs plus memberships. Enterprise admin enumeration is not used.
    const orgs = await listVisibleOrgs(config.githubToken);
    res.json({ orgs });
  } catch (err) {
    res.status(500).json({ error: publicError(err, config) });
  }
});

// ---------------------------------------------------------------------------
// GET /api/archive/repos?org=<org>
// Returns org repos when ?org is supplied, user-owned repos otherwise.
// ---------------------------------------------------------------------------
archiveRouter.get('/repos', async (req: Request, res: Response) => {
  const config = loadArchiveConfig();
  const org = req.query['org'] as string | undefined;
  const token = tokenForOrg(config, org);
  if (!token) {
    res.status(400).json({ error: 'GitHub token not configured' });
    return;
  }

  try {
    const repos = org ? await listOrgRepos(token, org) : await listUserRepos(token);
    res.json({ repos: repoSummary(repos) });
  } catch (err) {
    res.status(500).json({ error: publicError(err, config, token) });
  }
});

// Token in the JSON body (not the query string) so a per-org token is not logged in the URL.
archiveRouter.post('/repos/query', async (req: Request, res: Response) => {
  const config = loadArchiveConfig();
  const body = req.body as { org?: string; token?: string };
  const token = tokenForOrg(config, body.org, body.token);
  if (!token) {
    res.status(400).json({ error: 'GitHub token not configured' });
    return;
  }
  try {
    const repos = body.org ? await listOrgRepos(token, body.org) : await listUserRepos(token);
    res.json({ repos: repoSummary(repos) });
  } catch (err) {
    res.status(500).json({ error: publicError(err, config, token) });
  }
});

// ---------------------------------------------------------------------------
// GET /api/archive/status  — entries with nextRun computed
// ---------------------------------------------------------------------------
archiveRouter.get('/status', (_req: Request, res: Response) => {
  const config = loadArchiveConfig();
  const entries = config.entries.map((e) => {
    const freq = e.frequency ?? config.defaultFrequency;
    const next = e.enabled ? nextRunDate(freq) : null;
    return { ...maskToken(e), effectiveFrequency: freq, nextRun: next?.toISOString() ?? null };
  });
  res.json({ entries, defaultFrequency: config.defaultFrequency });
});

// ---------------------------------------------------------------------------
// POST /api/archive/entries  — add a new entry
// ---------------------------------------------------------------------------
archiveRouter.post('/entries', (req: Request, res: Response) => {
  const body = req.body as Partial<ArchiveEntry>;

  if (!body.type || !['repo', 'org'].includes(body.type)) {
    res.status(400).json({ error: 'type must be "repo" or "org"' });
    return;
  }
  if (!body.owner) {
    res.status(400).json({ error: 'owner is required' });
    return;
  }
  if (body.type === 'repo' && !body.repo) {
    res.status(400).json({ error: 'repo is required for type=repo' });
    return;
  }
  if (body.frequency && !VALID_FREQUENCIES.includes(body.frequency)) {
    res.status(400).json({ error: `frequency must be one of: ${VALID_FREQUENCIES.join(', ')}` });
    return;
  }

  let entryRetention: number | null = null;
  if (body.retentionDays !== undefined && body.retentionDays !== null) {
    const r = Number(body.retentionDays);
    if (!Number.isInteger(r) || r < 1 || r > 180) {
      res.status(400).json({ error: 'retentionDays must be an integer between 1 and 180' });
      return;
    }
    entryRetention = r;
  }

  const config = loadArchiveConfig();
  const entryToken =
    typeof body.token === 'string' && body.token && body.token !== '***' ? body.token : null;
  const entry: ArchiveEntry = {
    id: newEntryId(),
    type: body.type,
    owner: body.owner,
    repo: body.type === 'repo' ? body.repo : undefined,
    includeRepos: body.includeRepos ?? ['*'],
    excludeRepos: body.excludeRepos ?? [],
    frequency: body.frequency ?? null,
    retentionDays: entryRetention,
    enabled: body.enabled ?? true,
    lastRun: null,
    lastStatus: null,
    lastMessage: null,
    token: entryToken,
    enterprise:
      typeof body.enterprise === 'string' && body.enterprise.trim() ? body.enterprise.trim() : null,
    metadataBackup: body.metadataBackup === false ? false : true,
    metadataCategories: sanitizeMetadataCategories(body.metadataCategories),
  };

  config.entries.push(entry);
  saveArchiveConfig(config);
  startArchiveScheduler(config);

  res.status(201).json({ success: true, entry: maskToken(entry) });
});

// ---------------------------------------------------------------------------
// PATCH /api/archive/entries/:id  — update an existing entry
// ---------------------------------------------------------------------------
archiveRouter.patch('/entries/:id', (req: Request, res: Response) => {
  const id = req.params['id'] as string;
  const config = loadArchiveConfig();
  const idx = config.entries.findIndex((e) => e.id === id);
  if (idx === -1) {
    res.status(404).json({ error: 'Entry not found' });
    return;
  }

  const patch = { ...(req.body as Partial<ArchiveEntry>) };
  if (patch.token === '***' || patch.token === undefined) delete patch.token;
  if (patch.token === '') patch.token = null;
  if (patch.enterprise === '') patch.enterprise = null;
  if ('metadataBackup' in patch)
    patch.metadataBackup = patch.metadataBackup === false ? false : true;
  if ('metadataCategories' in patch) {
    patch.metadataCategories = sanitizeMetadataCategories(patch.metadataCategories);
  }
  config.entries[idx] = { ...config.entries[idx], ...patch, id };
  saveArchiveConfig(config);
  startArchiveScheduler(config);

  res.json({ success: true, entry: maskToken(config.entries[idx]) });
});

// ---------------------------------------------------------------------------
// DELETE /api/archive/entries/:id
// ---------------------------------------------------------------------------
archiveRouter.delete('/entries/:id', (req: Request, res: Response) => {
  const id = req.params['id'] as string;
  const config = loadArchiveConfig();
  const before = config.entries.length;
  config.entries = config.entries.filter((e) => e.id !== id);
  if (config.entries.length === before) {
    res.status(404).json({ error: 'Entry not found' });
    return;
  }
  saveArchiveConfig(config);
  startArchiveScheduler(config);
  res.json({ success: true });
});

// ---------------------------------------------------------------------------
// GET /api/archive/runs  — completed run history (newest first, max 200)
// ---------------------------------------------------------------------------
archiveRouter.get('/runs', (_req: Request, res: Response) => {
  res.json(loadRunHistory());
});

// ---------------------------------------------------------------------------
// GET /api/archive/progress  — live progress for the current/last archive op
// ---------------------------------------------------------------------------
archiveRouter.get('/progress', (_req: Request, res: Response) => {
  res.json(getArchiveProgress());
});

// ---------------------------------------------------------------------------
// GET /api/archive/activity  — what is running now, and what is waiting
// ---------------------------------------------------------------------------
archiveRouter.get('/activity', (_req: Request, res: Response) => {
  res.json(getArchiveActivity());
});

function sendStartError(res: Response, err: unknown): void {
  const status = err instanceof Error && /already running/.test(err.message) ? 409 : 500;
  res.status(status).json({ error: publicError(err, loadArchiveConfig()) });
}

// ---------------------------------------------------------------------------
// POST /api/archive/run  — start all enabled entries; returns before they finish
// ---------------------------------------------------------------------------
archiveRouter.post('/run', (_req: Request, res: Response) => {
  try {
    startAllNow();
    res.status(202).json({ success: true });
  } catch (err) {
    sendStartError(res, err);
  }
});

// ---------------------------------------------------------------------------
// POST /api/archive/run/:id  — start one entry; returns before it finishes
// ---------------------------------------------------------------------------
archiveRouter.post('/run/:id', (req: Request, res: Response) => {
  try {
    startEntryNow(req.params['id'] as string);
    res.status(202).json({ success: true });
  } catch (err) {
    sendStartError(res, err);
  }
});

// ---------------------------------------------------------------------------
// Snapshots — browse archive runs and the repos inside them
// ---------------------------------------------------------------------------
archiveRouter.get('/snapshots', (_req: Request, res: Response) => {
  const config = loadArchiveConfig();
  if (!config.baseDir) {
    res.status(400).json({ error: 'Archive base dir is not configured' });
    return;
  }
  res.json({ runs: listSnapshots(config.baseDir) });
});

// ---------------------------------------------------------------------------
// Restore targets — pre-configured owners a snapshot may be pushed into
// ---------------------------------------------------------------------------
archiveRouter.get('/restore-targets', (_req: Request, res: Response) => {
  const config = loadArchiveConfig();
  res.json({
    targets: listRestoreTargetOptions(config),
    restoreTokenSet: Boolean(config.restoreToken),
  });
});

archiveRouter.post('/restore-targets', (req: Request, res: Response) => {
  const body = req.body as {
    owner?: string;
    ownerType?: 'user' | 'org';
    token?: string;
    enterprise?: string | null;
  };
  try {
    const target = addRestoreTarget({
      owner: body.owner ?? '',
      ownerType: body.ownerType ?? 'org',
      token: body.token,
      enterprise: body.enterprise,
    });
    res.status(201).json({ success: true, target: maskToken(target) });
  } catch (err) {
    res.status(400).json({ error: publicError(err, loadArchiveConfig(), body.token) });
  }
});

archiveRouter.patch('/restore-targets/:id', (req: Request, res: Response) => {
  const id = req.params['id'] as string;
  const body = req.body as {
    owner?: string;
    ownerType?: 'user' | 'org';
    token?: string;
    enterprise?: string | null;
  };
  try {
    const target = updateRestoreTarget(id, body);
    res.json({ success: true, target: maskToken(target) });
  } catch (err) {
    const status = err instanceof Error && /not found/.test(err.message) ? 404 : 400;
    res.status(status).json({ error: publicError(err, loadArchiveConfig(), body.token) });
  }
});

archiveRouter.delete('/restore-targets/:id', (req: Request, res: Response) => {
  const id = req.params['id'] as string;
  try {
    removeRestoreTarget(id);
    res.json({ success: true });
  } catch (err) {
    res.status(404).json({ error: publicError(err, loadArchiveConfig()) });
  }
});

function restoreInput(body: Record<string, unknown>): RestoreInput {
  const requestedPrivate = body['private'];
  const makePrivateField = body['makePrivate'];
  const ownerType = body['ownerType'];
  return {
    runDir: typeof body['runDir'] === 'string' ? body['runDir'] : '',
    filename: typeof body['filename'] === 'string' ? body['filename'] : '',
    targetOwner: typeof body['targetOwner'] === 'string' ? body['targetOwner'] : '',
    targetRepo: typeof body['targetRepo'] === 'string' ? body['targetRepo'] : '',
    ownerType: ownerType === 'user' || ownerType === 'org' ? ownerType : undefined,
    createIfMissing:
      typeof body['createIfMissing'] === 'boolean' ? body['createIfMissing'] : undefined,
    makePrivate:
      typeof makePrivateField === 'boolean' ? makePrivateField : requestedPrivate !== false,
    force: body['force'] === true,
    unarchive: body['unarchive'] === true,
    passphrase: typeof body['passphrase'] === 'string' ? body['passphrase'] : undefined,
    token: typeof body['token'] === 'string' ? body['token'] : undefined,
    metadataCategories: Array.isArray(body['metadataCategories'])
      ? body['metadataCategories'].filter((item): item is string => typeof item === 'string')
      : undefined,
  };
}

function sanitizeMetadataCategories(
  value: ArchiveEntry['metadataCategories'] | undefined,
): Record<string, boolean> | null {
  if (!value || typeof value !== 'object') return null;
  const cleaned: Record<string, boolean> = {};
  for (const category of METADATA_CATEGORIES) {
    const flag = (value as Record<string, unknown>)[category];
    if (flag === false) cleaned[category] = false;
    else if (flag === true) cleaned[category] = true;
  }
  return cleaned;
}

function sendRestoreError(res: Response, err: unknown): void {
  const config = loadArchiveConfig();
  const message = publicError(err, config);
  if (err instanceof RestoreBlockedError) {
    const status =
      err.code === 'ARCHIVED' || err.code === 'NONEMPTY' || err.code === 'BUSY' ? 409 : 400;
    const inspection = err.inspection
      ? {
          exists: err.inspection.exists,
          empty: err.inspection.empty,
          archived: err.inspection.archived,
          canPush: err.inspection.canPush,
          canCreate: err.inspection.canCreate,
          canAdmin: err.inspection.canAdmin,
          permission: err.inspection.permission,
          defaultBranch: err.inspection.defaultBranch,
          tokenLogin: err.inspection.tokenLogin,
          orgVisible: err.inspection.orgVisible,
        }
      : undefined;
    res.status(status).json({ error: message, code: err.code, inspection });
    return;
  }
  res.status(500).json({ error: message });
}

// ---------------------------------------------------------------------------
// POST /api/archive/restore/preview — decrypt/list refs, do not push
// ---------------------------------------------------------------------------
archiveRouter.post('/restore/metadata', async (req: Request, res: Response) => {
  const config = loadArchiveConfig();
  const body = (req.body ?? {}) as Record<string, unknown>;
  try {
    const runDir = typeof body['runDir'] === 'string' ? body['runDir'] : '';
    const filename = typeof body['filename'] === 'string' ? body['filename'] : '';
    const snapshot = resolveSnapshot(config.baseDir, runDir, filename);
    const metaPath = metadataSibling(snapshot.resolvedPath);
    if (!metaPath) {
      res.json({ available: false, manifest: null });
      return;
    }
    const typed = typeof body['passphrase'] === 'string' ? body['passphrase'] : '';
    const passphrase = typed && typed !== '***' ? typed : config.passphrase;
    const manifest = await readMetadataManifest(
      metaPath,
      passphrase,
      knownSecrets(config, passphrase),
      config.baseDir,
    );
    res.json({ available: !!manifest, manifest });
  } catch (err) {
    res.status(400).json({
      error: publicError(
        err,
        config,
        typeof body['passphrase'] === 'string' ? body['passphrase'] : undefined,
      ),
    });
  }
});

// ---------------------------------------------------------------------------
// POST /api/archive/restore/org-projects
// Body: { runDir, targetOwner, token?, passphrase?, execute? }
// Without execute it previews: projects in the file and which target
// repositories exist. With execute it recreates every org project once.
// Restore the org's repositories first so items can be matched.
// ---------------------------------------------------------------------------
archiveRouter.post('/restore/org-projects', async (req: Request, res: Response) => {
  const config = loadArchiveConfig();
  const body = (req.body ?? {}) as Record<string, unknown>;
  const typedPass = typeof body['passphrase'] === 'string' ? body['passphrase'] : '';
  const passphrase = typedPass && typedPass !== '***' ? typedPass : config.passphrase;
  const explicit = typeof body['token'] === 'string' ? body['token'] : undefined;
  const execute = body['execute'] === true;
  let locked = false;
  let token = '';
  try {
    // Take the lock before any work, so a request made during another
    // archive or restore is turned away without reading or decrypting.
    if (execute) {
      if (!tryBeginOperation('restore')) {
        res.status(409).json({ error: 'An archive or restore is already running' });
        return;
      }
      locked = true;
    }
    const runDir = typeof body['runDir'] === 'string' ? body['runDir'] : '';
    const file = await readOrgProjectsFile(
      resolveOrgProjectsPath(config.baseDir, runDir),
      passphrase,
      config.baseDir,
    );
    const targetOwner =
      typeof body['targetOwner'] === 'string' && body['targetOwner'].trim()
        ? body['targetOwner'].trim()
        : file.owner;
    token = resolveRestoreToken(config, targetOwner, explicit).token;
    if (!token) {
      res.status(400).json({ error: 'No token is available for that owner' });
      return;
    }
    if (!execute) {
      res.json({ preview: await previewOrgProjectsRestore({ token, file, targetOwner }) });
      return;
    }
    const report = await restoreOrgProjects({ token, file, targetOwner });
    res.json({ report });
  } catch (err) {
    res.status(400).json({ error: publicError(err, config, explicit ?? token) });
  } finally {
    if (locked) endOperation();
  }
});

archiveRouter.post('/restore/preview', async (req: Request, res: Response) => {
  try {
    const result = await previewRestore(restoreInput((req.body ?? {}) as Record<string, unknown>));
    res.json(result);
  } catch (err) {
    sendRestoreError(res, err);
  }
});

// ---------------------------------------------------------------------------
// POST /api/archive/restore — push heads and tags to the chosen target
// ---------------------------------------------------------------------------
archiveRouter.post('/restore', async (req: Request, res: Response) => {
  try {
    const result = await executeRestore(restoreInput((req.body ?? {}) as Record<string, unknown>));
    res.json(result);
  } catch (err) {
    sendRestoreError(res, err);
  }
});
