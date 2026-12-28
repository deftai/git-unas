import fs from 'fs';
import os from 'os';
import path from 'path';

// Mock child_process so archiveRepo doesn't actually run git/tar.
jest.mock('child_process');
// Mock encryptService.
jest.mock('../src/services/encryptService', () => ({
  encryptFile: jest.fn().mockResolvedValue({ destination: 'mocked.unas', bytesWritten: 100 }),
}));
// Mock githubService so archiveOrgEntry can be tested without network.
jest.mock('../src/services/githubService', () => ({
  listOrgRepos: jest.fn().mockResolvedValue([
    { name: 'repo-a', archived: false },
    { name: 'repo-b', archived: false },
    { name: 'old-repo', archived: true },
  ]),
}));

import { spawn } from 'child_process';
import { EventEmitter } from 'events';

const mockSpawn = spawn as jest.MockedFunction<typeof spawn>;

function fakeProc(code: number, out = '', err = '') {
  const p = new EventEmitter() as ReturnType<typeof spawn>;
  (p as any).stdout = new EventEmitter();
  (p as any).stderr = new EventEmitter();
  setImmediate(() => {
    if (out) (p as any).stdout.emit('data', Buffer.from(out));
    if (err) (p as any).stderr.emit('data', Buffer.from(err));
    p.emit('close', code);
  });
  return p;
}

/** Succeeds like the real command, including writing the archive for `tar -czf <path>`. */
function fakeCommand(_cmd: string, args: readonly string[]) {
  if (args[0] === '-czf') fs.writeFileSync(args[1], 'tar');
  return fakeProc(0);
}

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-unas-arch-test-'));
  process.env.ARCHIVE_CONFIG_PATH = path.join(tmpDir, 'archive-config.json');
  process.env.ARCHIVE_CACHE_PATH = path.join(tmpDir, 'archive-cache.json');
  process.env.ARCHIVE_RUNS_PATH = path.join(tmpDir, 'archive-runs.json');
  process.env.GIT_UNAS_SKIP_METADATA = '1';
  mockSpawn.mockReset();
  jest.resetModules();
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  delete process.env.ARCHIVE_CONFIG_PATH;
  delete process.env.ARCHIVE_CACHE_PATH;
  delete process.env.ARCHIVE_RUNS_PATH;
  delete process.env.GIT_UNAS_SKIP_METADATA;
});

async function imp() {
  return import('../src/services/archiveService');
}

// ---------------------------------------------------------------------------
// loadArchiveConfig / saveArchiveConfig
// ---------------------------------------------------------------------------

describe('loadArchiveConfig', () => {
  it('returns default config when no file exists', async () => {
    const { loadArchiveConfig } = await imp();
    const cfg = loadArchiveConfig();
    expect(cfg.githubToken).toBe('');
    expect(cfg.defaultFrequency).toBe('daily');
    expect(cfg.entries).toEqual([]);
    expect(cfg.encrypt).toBe(false);
  });

  it('merges saved config over defaults', async () => {
    fs.writeFileSync(
      process.env.ARCHIVE_CONFIG_PATH!,
      JSON.stringify({ githubToken: 'tok', defaultFrequency: 'weekly', baseDir: '/arc' }),
    );
    const { loadArchiveConfig } = await imp();
    const cfg = loadArchiveConfig();
    expect(cfg.githubToken).toBe('tok');
    expect(cfg.defaultFrequency).toBe('weekly');
    expect(cfg.baseDir).toBe('/arc');
    expect(cfg.entries).toEqual([]);
  });

  it('returns default on corrupt JSON', async () => {
    fs.writeFileSync(process.env.ARCHIVE_CONFIG_PATH!, '{{{');
    const { loadArchiveConfig } = await imp();
    expect(loadArchiveConfig().githubToken).toBe('');
  });
});

describe('saveArchiveConfig', () => {
  it('writes config to disk and can be read back', async () => {
    const { saveArchiveConfig, loadArchiveConfig } = await imp();
    const cfg = loadArchiveConfig();
    cfg.githubToken = 'mytoken';
    cfg.baseDir = '/archives';
    saveArchiveConfig(cfg);
    const loaded = JSON.parse(fs.readFileSync(process.env.ARCHIVE_CONFIG_PATH!, 'utf8'));
    expect(loaded.githubToken).toBe('mytoken');
    expect(loaded.baseDir).toBe('/archives');
  });
});

describe('maskedConfig', () => {
  it('replaces non-empty token and passphrase with ***', async () => {
    const { maskedConfig } = await imp();
    const masked = maskedConfig({
      githubToken: 'realtoken',
      passphrase: 'secret',
      baseDir: '/a',
      defaultFrequency: 'daily',
      retentionDays: 30,
      encrypt: false,
      entries: [],
    });
    expect(masked.githubToken).toBe('***');
    expect(masked.passphrase).toBe('***');
  });

  it('keeps empty token as empty', async () => {
    const { maskedConfig } = await imp();
    const masked = maskedConfig({
      githubToken: '',
      passphrase: '',
      baseDir: '/a',
      defaultFrequency: 'daily',
      retentionDays: 30,
      encrypt: false,
      entries: [],
    });
    expect(masked.githubToken).toBe('');
    expect(masked.passphrase).toBe('');
  });
});

// ---------------------------------------------------------------------------
// frequencyToCron
// ---------------------------------------------------------------------------

describe('frequencyToCron', () => {
  it.each([
    ['hourly', '0 * * * *'],
    ['daily', '0 2 * * *'],
    ['weekly', '0 2 * * 0'],
    ['monthly', '0 2 1 * *'],
  ] as const)('%s → %s', async (freq, expected) => {
    const { frequencyToCron } = await imp();
    expect(frequencyToCron(freq)).toBe(expected);
  });
});

// ---------------------------------------------------------------------------
// nextRunDate
// ---------------------------------------------------------------------------

describe('nextRunDate', () => {
  it('returns a future date for every frequency', async () => {
    const { nextRunDate } = await imp();
    for (const freq of ['hourly', 'daily', 'weekly', 'monthly'] as const) {
      const d = nextRunDate(freq);
      expect(d).not.toBeNull();
      expect(d!.getTime()).toBeGreaterThan(Date.now());
    }
  });

  it('hourly next run is at minute 0 of a future hour', async () => {
    const { nextRunDate } = await imp();
    const d = nextRunDate('hourly');
    expect(d!.getMinutes()).toBe(0);
    expect(d!.getSeconds()).toBe(0);
  });

  it('daily next run is at 02:00', async () => {
    const { nextRunDate } = await imp();
    const d = nextRunDate('daily');
    expect(d!.getHours()).toBe(2);
    expect(d!.getMinutes()).toBe(0);
  });

  it('weekly next run is a Sunday', async () => {
    const { nextRunDate } = await imp();
    const d = nextRunDate('weekly');
    expect(d!.getDay()).toBe(0);
  });

  it('monthly next run is on day 1', async () => {
    const { nextRunDate } = await imp();
    const d = nextRunDate('monthly');
    expect(d!.getDate()).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// newEntryId
// ---------------------------------------------------------------------------

describe('newEntryId', () => {
  it('returns a uuid-shaped string', async () => {
    const { newEntryId } = await imp();
    const id = newEntryId();
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('returns unique ids', async () => {
    const { newEntryId } = await imp();
    expect(newEntryId()).not.toBe(newEntryId());
  });
});

// ---------------------------------------------------------------------------
// parseDateFromFilename
// ---------------------------------------------------------------------------

describe('parseDateFromFilename', () => {
  it('parses a valid archive filename', async () => {
    const { parseDateFromFilename } = await imp();
    const d = parseDateFromFilename('acme__backend__2026-06-01_02-00-00.tar.gz');
    expect(d).not.toBeNull();
    expect(d!.getUTCFullYear()).toBe(2026);
    expect(d!.getUTCMonth()).toBe(5); // June = 5
    expect(d!.getUTCDate()).toBe(1);
  });

  it('parses an encrypted archive filename (.tar.gz.unas)', async () => {
    const { parseDateFromFilename } = await imp();
    const d = parseDateFromFilename('org__repo__2025-12-31_23-59-59.tar.gz.unas');
    expect(d).not.toBeNull();
    expect(d!.getUTCFullYear()).toBe(2025);
  });

  it('returns null for unrecognised filenames', async () => {
    const { parseDateFromFilename } = await imp();
    expect(parseDateFromFilename('random.txt')).toBeNull();
    expect(parseDateFromFilename('backup-2026-05-28_06-00-00.tar.gz')).toBeNull();
    expect(parseDateFromFilename('acme__backend.tar.gz')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// pruneOldArchives
// ---------------------------------------------------------------------------

describe('pruneOldArchives', () => {
  it('is a no-op when baseDir does not exist', async () => {
    const { pruneOldArchives } = await imp();
    expect(() => pruneOldArchives('owner', 'repo', '/nonexistent/dir', 30)).not.toThrow();
  });

  it('deletes prefixed run folders older than retentionDays', async () => {
    const { pruneOldRunDirs } = await imp();

    const sixtyDaysAgo = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000);
    const y = sixtyDaysAgo.getUTCFullYear();
    const mo = String(sixtyDaysAgo.getUTCMonth() + 1).padStart(2, '0');
    const d = String(sixtyDaysAgo.getUTCDate()).padStart(2, '0');
    const oldDir = `myorg_${y}-${mo}-${d}_02-00-00`;
    fs.mkdirSync(path.join(tmpDir, oldDir));
    fs.writeFileSync(path.join(tmpDir, oldDir, 'myorg__repo.tar.gz'), 'old');

    pruneOldRunDirs(tmpDir, 30);

    expect(fs.existsSync(path.join(tmpDir, oldDir))).toBe(false);
  });

  it('keeps prefixed run folders within retentionDays', async () => {
    const { pruneOldRunDirs } = await imp();

    const yesterday = new Date(Date.now() - 1 * 24 * 60 * 60 * 1000);
    const y = yesterday.getUTCFullYear();
    const mo = String(yesterday.getUTCMonth() + 1).padStart(2, '0');
    const d = String(yesterday.getUTCDate()).padStart(2, '0');
    const recentDir = `myrepo_${y}-${mo}-${d}_02-00-00`;
    fs.mkdirSync(path.join(tmpDir, recentDir));

    pruneOldRunDirs(tmpDir, 30);

    expect(fs.existsSync(path.join(tmpDir, recentDir))).toBe(true);
  });

  it('ignores non-dated directories', async () => {
    const { pruneOldRunDirs } = await imp();

    const otherDir = 'some-other-directory';
    fs.mkdirSync(path.join(tmpDir, otherDir));

    pruneOldRunDirs(tmpDir, 30);

    expect(fs.existsSync(path.join(tmpDir, otherDir))).toBe(true);
  });

  it('removes entire old run folder including all repo archives', async () => {
    const { pruneOldRunDirs } = await imp();

    const oldDate = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000);
    const y = oldDate.getUTCFullYear();
    const mo = String(oldDate.getUTCMonth() + 1).padStart(2, '0');
    const d = String(oldDate.getUTCDate()).padStart(2, '0');
    const oldDir = `${y}-${mo}-${d}_02-00-00`;
    fs.mkdirSync(path.join(tmpDir, oldDir));
    fs.writeFileSync(path.join(tmpDir, oldDir, 'org__repo-a.tar.gz'), 'a');
    fs.writeFileSync(path.join(tmpDir, oldDir, 'org__repo-b.tar.gz.unas'), 'b');

    pruneOldRunDirs(tmpDir, 30);

    expect(fs.existsSync(path.join(tmpDir, oldDir))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// archiveRepo
// ---------------------------------------------------------------------------

describe('archiveRepo', () => {
  it('throws when baseDir is empty', async () => {
    const { archiveRepo, loadArchiveConfig } = await imp();
    const cfg = loadArchiveConfig(); // baseDir = ''
    await expect(archiveRepo('owner', 'repo', cfg)).rejects.toThrow('baseDir is not configured');
  });

  it('calls git clone --mirror then tar', async () => {
    // jest.resetModules() in beforeEach creates a fresh spawn mock; retrieve it
    // via requireMock so we're controlling the same instance archiveService uses.
    const { spawn: freshSpawn } = jest.requireMock('child_process') as {
      spawn: jest.MockedFunction<typeof spawn>;
    };
    freshSpawn.mockImplementation(fakeCommand as unknown as typeof spawn);

    const { archiveRepo, loadArchiveConfig } = await imp();
    const cfg = { ...loadArchiveConfig(), githubToken: 'tok', baseDir: tmpDir };
    const dest = await archiveRepo('owner', 'repo', cfg);

    expect(freshSpawn).toHaveBeenCalledTimes(2);
    const gitArgs = freshSpawn.mock.calls[0][1] as string[];
    expect(gitArgs).toContain('--mirror');
    const tarArgs = freshSpawn.mock.calls[1][1] as string[];
    expect(tarArgs[0]).toBe('-czf');

    // Archive lives inside a prefixed dated run folder:
    // baseDir/<repo>_YYYY-MM-DD_HH-MM-SS/owner__repo.tar.gz
    expect(dest).toMatch(/owner__repo\.tar\.gz$/);
    expect(dest.startsWith(tmpDir)).toBe(true);
    const runDir = path.dirname(dest);
    expect(path.dirname(runDir)).toBe(tmpDir);
    // Folder name includes the owner so two orgs can archive a repo of the same name.
    expect(path.basename(runDir)).toMatch(
      /^owner__repo_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}-\d{3}(?:-\d+)?$/,
    );
  });

  it('rejects when git clone fails', async () => {
    const { spawn: freshSpawn } = jest.requireMock('child_process') as {
      spawn: jest.MockedFunction<typeof spawn>;
    };
    freshSpawn.mockReturnValueOnce(fakeProc(1, '', 'auth failed'));
    const { archiveRepo, loadArchiveConfig } = await imp();
    const cfg = { ...loadArchiveConfig(), githubToken: 'tok', baseDir: tmpDir };
    await expect(archiveRepo('owner', 'repo', cfg)).rejects.toThrow(/auth failed/);
  });
});

// ---------------------------------------------------------------------------
// scheduler lifecycle
// ---------------------------------------------------------------------------

describe('startArchiveScheduler / stopArchiveScheduler', () => {
  it('does not throw for empty entry list', async () => {
    const { startArchiveScheduler, stopArchiveScheduler } = await imp();
    expect(() =>
      startArchiveScheduler({
        githubToken: 'tok',
        baseDir: tmpDir,
        defaultFrequency: 'daily',
        retentionDays: 30,
        encrypt: false,
        passphrase: '',
        entries: [],
      }),
    ).not.toThrow();
    stopArchiveScheduler();
  });

  it('does not schedule when token or baseDir is empty', async () => {
    const { startArchiveScheduler, stopArchiveScheduler, loadArchiveConfig } = await imp();
    expect(() => startArchiveScheduler(loadArchiveConfig())).not.toThrow();
    stopArchiveScheduler();
  });

  it('stopArchiveScheduler is idempotent', async () => {
    const { stopArchiveScheduler } = await imp();
    expect(() => {
      stopArchiveScheduler();
      stopArchiveScheduler();
    }).not.toThrow();
  });
});

describe('multi-org archive identity', () => {
  const orgEntry = (owner: string, token: string) => ({
    id: owner,
    type: 'org' as const,
    owner,
    includeRepos: ['*'],
    excludeRepos: [] as string[],
    frequency: null,
    retentionDays: null,
    enabled: true,
    lastRun: null,
    lastStatus: null,
    lastMessage: null,
    token,
    enterprise: 'deftai',
  });

  it('keeps cache keys, filenames, and retention distinct when two orgs share a repo name', async () => {
    const { listOrgRepos } = jest.requireMock('../src/services/githubService') as {
      listOrgRepos: jest.Mock;
    };
    listOrgRepos.mockImplementation(async (_token: string, org: string) => [
      { name: 'api', archived: false, pushed_at: `push-${org}` },
    ]);
    const { spawn: freshSpawn } = jest.requireMock('child_process') as { spawn: jest.Mock };
    freshSpawn.mockImplementation(fakeCommand as unknown as typeof spawn);

    const { archiveOrgEntry, loadArchiveCache, pruneOldRunDirs, loadArchiveConfig } = await imp();
    const cfg = {
      ...loadArchiveConfig(),
      githubToken: 'global-token-xxxxxxxx',
      baseDir: tmpDir,
      encrypt: false,
      passphrase: '',
    };

    await archiveOrgEntry(orgEntry('deftai', 'token-deftai-aaaa'), cfg);
    await archiveOrgEntry(orgEntry('deft-internal', 'token-internal-bbbb'), cfg);

    const cache = loadArchiveCache();
    expect(Object.keys(cache).sort()).toEqual(['deft-internal/api', 'deftai/api']);
    expect(cache['deftai/api'].archivePath).not.toBe(cache['deft-internal/api'].archivePath);
    expect(cache['deftai/api'].archivePath).toContain(`${path.sep}deftai__api.tar.gz`);
    expect(cache['deft-internal/api'].archivePath).toContain(
      `${path.sep}deft-internal__api.tar.gz`,
    );
    expect(path.basename(path.dirname(cache['deftai/api'].archivePath))).toMatch(/^deftai_/);
    expect(path.basename(path.dirname(cache['deft-internal/api'].archivePath))).toMatch(
      /^deft-internal_/,
    );

    const gitUrls = freshSpawn.mock.calls
      .filter((call) => call[0] === 'git')
      .map((call) => (call[1] as string[]).join(' '));
    // Each org's token is sent as a header for its own clone, and never
    // appears in a URL, so it cannot end up in the mirror's config.
    const header = (t: string) => Buffer.from(`x-access-token:${t}`).toString('base64');
    expect(
      gitUrls.some(
        (line) =>
          line.includes(header('token-deftai-aaaa')) &&
          line.includes('https://github.com/deftai/api.git'),
      ),
    ).toBe(true);
    expect(
      gitUrls.some(
        (line) =>
          line.includes(header('token-internal-bbbb')) &&
          line.includes('https://github.com/deft-internal/api.git'),
      ),
    ).toBe(true);
    expect(gitUrls.join(' ')).not.toMatch(/token-(deftai-aaaa|internal-bbbb)/);

    const oldDeftai = path.join(tmpDir, 'deftai_2000-01-01_00-00-00');
    const oldInternal = path.join(tmpDir, 'deft-internal_2000-01-01_00-00-00');
    fs.mkdirSync(oldDeftai);
    fs.mkdirSync(oldInternal);
    fs.writeFileSync(path.join(oldDeftai, 'deftai__api.tar.gz'), 'old');
    fs.writeFileSync(path.join(oldInternal, 'deft-internal__api.tar.gz'), 'keep');
    pruneOldRunDirs(tmpDir, 30, { owner: 'deftai' });
    expect(fs.existsSync(oldDeftai)).toBe(false);
    expect(fs.existsSync(oldInternal)).toBe(true);

    listOrgRepos.mockReset();
    listOrgRepos.mockResolvedValue([
      { name: 'repo-a', archived: false },
      { name: 'repo-b', archived: false },
      { name: 'old-repo', archived: true },
    ]);
  });

  it('symlinks an unchanged repo onto the previous real archive', async () => {
    const { listOrgRepos } = jest.requireMock('../src/services/githubService') as {
      listOrgRepos: jest.Mock;
    };
    listOrgRepos.mockResolvedValue([{ name: 'api', archived: false, pushed_at: 'same-push' }]);
    const { spawn: freshSpawn } = jest.requireMock('child_process') as { spawn: jest.Mock };
    freshSpawn.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === 'tar') fs.writeFileSync(args[1], 'tar');
      return fakeProc(0);
    });

    const { archiveOrgEntry, loadArchiveConfig, loadArchiveCache } = await imp();
    const cfg = { ...loadArchiveConfig(), githubToken: 'tok', baseDir: tmpDir };
    const entry = orgEntry('deftai', '');
    await archiveOrgEntry(entry, cfg);
    const real = loadArchiveCache()['deftai/api'].archivePath;
    const callsAfterFirst = freshSpawn.mock.calls.length;
    await archiveOrgEntry(entry, cfg);
    expect(freshSpawn.mock.calls.length).toBe(callsAfterFirst);

    const links = fs
      .readdirSync(tmpDir)
      .map((name) => path.join(tmpDir, name, 'deftai__api.tar.gz'))
      .filter((file) => fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink());
    expect(links.length).toBe(1);
    expect(fs.realpathSync(links[0])).toBe(fs.realpathSync(real));
  });
});

describe('snapshot resolution', () => {
  it('resolves a relative symlink to the real tarball and rejects links that escape baseDir', async () => {
    const { resolveSnapshot } = await imp();
    const older = path.join(tmpDir, 'deftai_2026-01-01_00-00-00');
    const newer = path.join(tmpDir, 'deftai_2026-02-01_00-00-00');
    fs.mkdirSync(older);
    fs.mkdirSync(newer);
    const real = path.join(older, 'deftai__api.tar.gz');
    fs.writeFileSync(real, 'tar-bytes');
    fs.symlinkSync(path.relative(newer, real), path.join(newer, 'deftai__api.tar.gz'));

    const resolved = resolveSnapshot(tmpDir, newer, 'deftai__api.tar.gz');
    expect(resolved.symlinked).toBe(true);
    expect(resolved.resolvedPath).toBe(fs.realpathSync(real));
    expect(resolved.owner).toBe('deftai');
    expect(resolved.repo).toBe('api');

    const outside = path.join(os.tmpdir(), `git-unas-escape-${process.pid}`);
    fs.writeFileSync(outside, 'nope');
    fs.symlinkSync(outside, path.join(newer, 'deftai__other.tar.gz'));
    expect(() => resolveSnapshot(tmpDir, newer, 'deftai__other.tar.gz')).toThrow(/outside/);
    fs.unlinkSync(outside);
  });
});

describe('symlinked baseDir', () => {
  function linkedBase(): { real: string; link: string; cleanup: () => void } {
    const real = fs.mkdtempSync(path.join(os.tmpdir(), 'git-unas-real-'));
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'git-unas-link-'));
    const link = path.join(parent, 'Github');
    fs.symlinkSync(real, link);
    return {
      real,
      link,
      cleanup: () => {
        fs.rmSync(real, { recursive: true, force: true });
        fs.rmSync(parent, { recursive: true, force: true });
      },
    };
  }

  it('lists and resolves a snapshot when baseDir is a symlink', async () => {
    const { listSnapshots, resolveSnapshot } = await imp();
    const { real, link, cleanup } = linkedBase();
    const runName = 'deftai_2026-07-13_02-00-02';
    const run = path.join(real, runName);
    fs.mkdirSync(run);
    const file = path.join(run, 'deftai__xBRIEF.tar.gz.unas');
    fs.writeFileSync(file, 'cipher');
    try {
      const runs = listSnapshots(link);
      expect(runs).toHaveLength(1);
      expect(runs[0].repos).toHaveLength(1);
      expect(runs[0].repos[0].broken).toBe(false);
      expect(runs[0].repos[0].resolvedPath).toBe(fs.realpathSync(file));
      const resolved = resolveSnapshot(
        link,
        path.join(link, runName),
        'deftai__xBRIEF.tar.gz.unas',
      );
      expect(resolved.repo).toBe('xBRIEF');
      expect(resolved.resolvedPath).toBe(fs.realpathSync(file));
    } finally {
      cleanup();
    }
  });

  it('still marks a symlink that leaves the real archive directory as broken', async () => {
    const { listSnapshots } = await imp();
    const { real, link, cleanup } = linkedBase();
    const run = path.join(real, 'deftai_2026-12-07_15-28-53-445');
    fs.mkdirSync(run);
    const outside = path.join(os.tmpdir(), `git-unas-escape-${process.pid}-link`);
    fs.writeFileSync(outside, 'nope');
    fs.symlinkSync(outside, path.join(run, 'deftai__escape.tar.gz'));
    try {
      const repo = listSnapshots(link)[0].repos[0];
      expect(repo.broken).toBe(true);
      expect(repo.brokenReason).toMatch(/outside/);
    } finally {
      fs.unlinkSync(outside);
      cleanup();
    }
  });

  it('prunes a July deftai run through a symlinked baseDir and keeps another org', async () => {
    const { pruneOldRunDirs } = await imp();
    const { real, link, cleanup } = linkedBase();
    const old = path.join(real, 'deftai_2026-07-13_02-00-02');
    const recent = path.join(real, 'deft-internal_2026-12-07_15-28-53-445');
    fs.mkdirSync(old);
    fs.mkdirSync(recent);
    fs.writeFileSync(path.join(old, 'deftai__xBRIEF.tar.gz.unas'), 'old');
    try {
      pruneOldRunDirs(link, 30, { owner: 'deftai' });
      expect(fs.existsSync(old)).toBe(false);
      expect(fs.existsSync(recent)).toBe(true);
    } finally {
      cleanup();
    }
  });
});

describe('retention when archive fails', () => {
  it('still prunes old run folders when listing the org fails', async () => {
    const { listOrgRepos } = jest.requireMock('../src/services/githubService') as {
      listOrgRepos: jest.Mock;
    };
    listOrgRepos.mockRejectedValueOnce(new Error('GitHub down'));
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const { archiveOrgEntry, loadArchiveConfig } = await imp();
    const old = path.join(tmpDir, 'deftai_2026-07-13_02-00-02');
    fs.mkdirSync(old);
    const cfg = {
      ...loadArchiveConfig(),
      githubToken: 'tok-value',
      baseDir: tmpDir,
      retentionDays: 30,
    };
    try {
      await expect(
        archiveOrgEntry(
          {
            id: 'e',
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
          },
          cfg,
        ),
      ).rejects.toThrow(/GitHub down/);
      expect(fs.existsSync(old)).toBe(false);
      const logged = errSpy.mock.calls.map((call) => call.join(' ')).join('\n');
      expect(logged).toMatch(/archive org deftai failed/);
      expect(logged).not.toContain('tok-value');
    } finally {
      errSpy.mockRestore();
      listOrgRepos.mockResolvedValue([
        { name: 'repo-a', archived: false },
        { name: 'repo-b', archived: false },
        { name: 'old-repo', archived: true },
      ]);
    }
  });
});

describe('maskedConfig', () => {
  it('masks archive, restore, entry, and per-target tokens', async () => {
    const { maskedConfig, loadArchiveConfig } = await imp();
    const cfg = loadArchiveConfig();
    cfg.githubToken = 'ghp_archive_token_value';
    cfg.restoreToken = 'ghp_restore_token_value';
    cfg.passphrase = 'a-long-passphrase';
    cfg.restoreTargets = [
      {
        id: 't',
        owner: 'deft-internal',
        ownerType: 'org',
        token: 'ghp_target_token_value',
        enterprise: 'deftai',
      },
    ];
    cfg.entries = [
      {
        id: 'e',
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
        token: 'ghp_org_token_value',
        enterprise: 'deftai',
      },
    ];
    const masked = maskedConfig(cfg);
    const text = JSON.stringify(masked);
    expect(masked.githubToken).toBe('***');
    expect(masked.restoreToken).toBe('***');
    expect(masked.passphrase).toBe('***');
    expect(masked.restoreTargets?.[0].token).toBe('***');
    expect(masked.entries[0].token).toBe('***');
    expect(text).not.toContain('ghp_archive_token_value');
    expect(text).not.toContain('ghp_restore_token_value');
    expect(text).not.toContain('ghp_target_token_value');
    expect(text).not.toContain('ghp_org_token_value');
    expect(text).not.toContain('a-long-passphrase');
  });
});
