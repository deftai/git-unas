import fs from 'fs';
import os from 'os';
import path from 'path';
import { EventEmitter } from 'events';
import { spawn } from 'child_process';
import { encryptFile } from '../src/services/encryptService';

jest.mock('child_process');
jest.mock('../src/services/githubService', () => ({
  inspectRestoreTarget: jest.fn(),
  createRepo: jest.fn(),
  setRepoArchived: jest.fn(),
  setDefaultBranch: jest.fn(),
}));

const mockSpawn = spawn as jest.MockedFunction<typeof spawn>;
let activeSpawn: jest.Mock = mockSpawn as unknown as jest.Mock;

function fakeProc(code: number, out = '') {
  const proc = new EventEmitter() as ReturnType<typeof spawn>;
  (proc as unknown as { stdout: EventEmitter }).stdout = new EventEmitter();
  (proc as unknown as { stderr: EventEmitter }).stderr = new EventEmitter();
  setImmediate(() => {
    if (out) (proc as unknown as { stdout: EventEmitter }).stdout.emit('data', Buffer.from(out));
    proc.emit('close', code);
  });
  return proc;
}

function emptyInspection(overrides: Record<string, unknown> = {}) {
  return {
    tokenLogin: 'ben',
    exists: true,
    archived: false,
    empty: true,
    canPush: true,
    canCreate: true,
    canAdmin: true,
    permission: 'ADMIN',
    defaultBranch: null,
    orgVisible: true,
    oauthScopes: null,
    ...overrides,
  };
}

let tmpDir: string;
let extractedParents: string[] = [];

function installSpawn(spawnMock: jest.Mock = activeSpawn) {
  extractedParents = [];
  activeSpawn = spawnMock;
  spawnMock.mockReset();
  spawnMock.mockImplementation((cmd: string, args: readonly string[]) => {
    const list = [...args];
    if (cmd === 'tar') {
      const dest = list[list.indexOf('-C') + 1];
      fs.mkdirSync(path.join(dest, 'api.git'), { recursive: true });
      extractedParents.push(path.dirname(dest));
      const archive = list[1];
      (installSpawn as unknown as { lastArchive?: string }).lastArchive = archive;
      return fakeProc(0);
    }
    if (cmd === 'git' && list.includes('for-each-ref')) {
      return fakeProc(0, 'refs/heads/main\nrefs/tags/v1.0.0\nrefs/pull/1/head\n');
    }
    if (cmd === 'git' && list.includes('symbolic-ref')) {
      return fakeProc(0, 'main\n');
    }
    if (cmd === 'git' && list.includes('push')) {
      return fakeProc(0, '');
    }
    return fakeProc(0);
  });
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-unas-restore-test-'));
  process.env.ARCHIVE_CONFIG_PATH = path.join(tmpDir, 'archive-config.json');
  process.env.ARCHIVE_CACHE_PATH = path.join(tmpDir, 'archive-cache.json');
  process.env.ARCHIVE_RUNS_PATH = path.join(tmpDir, 'archive-runs.json');
  jest.resetModules();
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  delete process.env.ARCHIVE_CONFIG_PATH;
  delete process.env.ARCHIVE_CACHE_PATH;
  delete process.env.ARCHIVE_RUNS_PATH;
});

async function setup() {
  const gh = jest.requireMock('../src/services/githubService') as {
    inspectRestoreTarget: jest.Mock;
    createRepo: jest.Mock;
    setRepoArchived: jest.Mock;
    setDefaultBranch: jest.Mock;
  };
  gh.inspectRestoreTarget.mockReset();
  gh.createRepo.mockReset();
  gh.setRepoArchived.mockReset();
  gh.setDefaultBranch.mockReset();
  gh.inspectRestoreTarget.mockResolvedValue(emptyInspection());
  gh.createRepo.mockResolvedValue(undefined);
  gh.setRepoArchived.mockResolvedValue(undefined);
  gh.setDefaultBranch.mockResolvedValue(undefined);

  const { spawn: freshSpawn } = jest.requireMock('child_process') as { spawn: jest.Mock };
  installSpawn(freshSpawn);
  const archive = await import('../src/services/archiveService');
  const restore = await import('../src/services/restoreService');
  const cfg = archive.loadArchiveConfig();
  cfg.baseDir = tmpDir;
  cfg.githubToken = 'archive-token-xxxx';
  cfg.restoreToken = 'restore-token-yyyy';
  cfg.passphrase = 'saved-passphrase';
  cfg.restoreTargets = [
    {
      id: 't1',
      owner: 'deft-internal',
      ownerType: 'org',
      token: 'target-token-zzzz',
      enterprise: 'deftai',
    },
  ];
  archive.saveArchiveConfig(cfg);

  const runDir = path.join(tmpDir, 'deftai_2026-12-01_02-00-00');
  fs.mkdirSync(runDir);
  fs.writeFileSync(path.join(runDir, 'deftai__api.tar.gz'), 'plain-tar');

  return { gh, archive, restore, runDir };
}

function baseInput(runDir: string, overrides: Record<string, unknown> = {}) {
  return {
    runDir,
    filename: 'deftai__api.tar.gz',
    targetOwner: 'deft-internal',
    targetRepo: 'api',
    ownerType: 'org' as const,
    ...overrides,
  };
}

function pushCalls() {
  return activeSpawn.mock.calls.filter(
    (call) => call[0] === 'git' && (call[1] as string[]).includes('push'),
  );
}

describe('executeRestore', () => {
  it('pushes only heads and tags with explicit refspecs and sets the default branch', async () => {
    const { gh, restore, runDir, archive } = await setup();
    const result = await restore.executeRestore(baseInput(runDir, { targetRepo: 'renamed' }));

    expect(result.dryRun).toBe(false);
    expect(result.refspecs).toEqual(['refs/heads/*:refs/heads/*', 'refs/tags/*:refs/tags/*']);
    expect(result.refs).toEqual(['refs/heads/main', 'refs/tags/v1.0.0']);
    expect(result.wouldDeleteRefs).toBe(false);
    expect(result.gitDataOnly).toBe(true);
    expect(result.tokenSource).toBe('restore-target');
    expect(gh.inspectRestoreTarget).toHaveBeenCalledWith(
      'target-token-zzzz',
      'deft-internal',
      'renamed',
      'org',
    );
    expect(gh.setDefaultBranch).toHaveBeenCalledWith(
      'target-token-zzzz',
      'deft-internal',
      'renamed',
      'main',
    );

    const pushes = pushCalls();
    expect(pushes).toHaveLength(1);
    const args = pushes[0][1] as string[];
    expect(args).toEqual(
      expect.arrayContaining(['refs/heads/*:refs/heads/*', 'refs/tags/*:refs/tags/*', '--']),
    );
    expect(args).not.toContain('--mirror');
    expect(args).not.toContain('--prune');
    expect(args).not.toContain('--force');
    // The token goes in a one-command header, never in the push URL.
    expect(args).toContain('https://github.com/deft-internal/renamed.git');
    const header = Buffer.from('x-access-token:target-token-zzzz').toString('base64');
    expect(args).toContain(`http.https://github.com/.extraheader=AUTHORIZATION: basic ${header}`);
    expect(args.join(' ')).not.toContain('target-token-zzzz');
    expect(args.join(' ')).not.toContain('refs/pull');

    const history = archive.loadRunHistory();
    expect(history[0].kind).toBe('restore');
    expect(history[0].status).toBe('ok');
    expect(JSON.stringify(history)).not.toContain('target-token-zzzz');
    expect(extractedParents.every((dir) => !fs.existsSync(dir))).toBe(true);
  });

  it('refuses a non-empty target in another org unless force is set, and force never deletes refs', async () => {
    const { gh, restore, runDir } = await setup();
    gh.inspectRestoreTarget.mockResolvedValue(
      emptyInspection({ empty: false, defaultBranch: 'main' }),
    );

    await expect(restore.executeRestore(baseInput(runDir, { force: false }))).rejects.toMatchObject(
      {
        code: 'NONEMPTY',
      },
    );
    expect(pushCalls()).toHaveLength(0);
    expect(activeSpawn).not.toHaveBeenCalled();

    gh.inspectRestoreTarget.mockResolvedValue(
      emptyInspection({ empty: false, defaultBranch: 'main' }),
    );
    const result = await restore.executeRestore(baseInput(runDir, { force: true }));
    const args = pushCalls()[0][1] as string[];
    expect(result.force).toBe(true);
    expect(args).toContain('--force');
    expect(args).not.toContain('--mirror');
    expect(args).not.toContain('--prune');
    expect(args).toEqual(
      expect.arrayContaining(['refs/heads/*:refs/heads/*', 'refs/tags/*:refs/tags/*']),
    );
  });

  it('does not push when the token cannot create the target repo', async () => {
    const { gh, restore, runDir } = await setup();
    gh.inspectRestoreTarget.mockResolvedValue(
      emptyInspection({
        exists: false,
        canCreate: false,
        canPush: false,
        orgVisible: false,
        permission: null,
      }),
    );
    await expect(restore.executeRestore(baseInput(runDir))).rejects.toMatchObject({
      code: 'NO_CREATE',
    });
    await expect(restore.executeRestore(baseInput(runDir))).rejects.toThrow(/fine-grained/i);
    expect(gh.createRepo).not.toHaveBeenCalled();
    expect(pushCalls()).toHaveLength(0);
  });

  it('refuses an owner that is not the source and not a configured restore target', async () => {
    const { gh, restore, runDir } = await setup();
    await expect(
      restore.executeRestore(baseInput(runDir, { targetOwner: 'not-configured' })),
    ).rejects.toMatchObject({ code: 'NO_ACCESS' });
    expect(gh.inspectRestoreTarget).not.toHaveBeenCalled();
  });

  it('creates a missing private repo before pushing', async () => {
    const { gh, restore, runDir } = await setup();
    gh.inspectRestoreTarget.mockResolvedValue(
      emptyInspection({
        exists: false,
        canPush: false,
        canCreate: true,
        orgVisible: true,
        permission: null,
      }),
    );
    const result = await restore.executeRestore(baseInput(runDir));
    expect(result.created).toBe(true);
    expect(gh.createRepo).toHaveBeenCalledWith('target-token-zzzz', {
      owner: 'deft-internal',
      repo: 'api',
      ownerType: 'org',
      makePrivate: true,
    });
    expect(pushCalls()).toHaveLength(1);
  });

  it('reports an archived target and unarchives only when asked', async () => {
    const { gh, restore, runDir } = await setup();
    gh.inspectRestoreTarget.mockResolvedValue(emptyInspection({ archived: true }));
    await expect(restore.executeRestore(baseInput(runDir))).rejects.toMatchObject({
      code: 'ARCHIVED',
    });
    expect(gh.setRepoArchived).not.toHaveBeenCalled();

    const result = await restore.executeRestore(baseInput(runDir, { unarchive: true }));
    expect(result.unarchived).toBe(true);
    expect(gh.setRepoArchived).toHaveBeenCalledWith(
      'target-token-zzzz',
      'deft-internal',
      'api',
      false,
    );
    expect(pushCalls()).toHaveLength(1);
  });

  it('strips the token from a failed push error', async () => {
    const { restore, runDir } = await setup();
    activeSpawn.mockImplementation((cmd: string, args: readonly string[]) => {
      const list = [...args];
      if (cmd === 'tar') {
        fs.mkdirSync(path.join(list[list.indexOf('-C') + 1], 'api.git'), { recursive: true });
        return fakeProc(0);
      }
      if (list.includes('for-each-ref')) return fakeProc(0, 'refs/heads/main\n');
      if (list.includes('symbolic-ref')) return fakeProc(0, 'main\n');
      if (list.includes('push')) {
        return fakeProc(
          1,
          'denied https://x-access-token:target-token-zzzz@github.com/deft-internal/api.git',
        );
      }
      return fakeProc(0);
    });
    await expect(restore.executeRestore(baseInput(runDir))).rejects.toThrow(
      /x-access-token:\*\*\*/,
    );
    try {
      await restore.executeRestore(baseInput(runDir));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      expect(message).not.toContain('target-token-zzzz');
    }
  });
});

describe('previewRestore', () => {
  it('uses repo.git and ignores an AppleDouble sibling', async () => {
    const { restore, runDir } = await setup();
    let gitDir = '';
    activeSpawn.mockImplementation((cmd: string, args: readonly string[]) => {
      const list = [...args];
      if (cmd === 'tar') {
        const dest = list[list.indexOf('-C') + 1];
        fs.mkdirSync(path.join(dest, '._api.git'));
        fs.mkdirSync(path.join(dest, 'api.git'));
        return fakeProc(0);
      }
      if (list.includes('-C')) gitDir = list[list.indexOf('-C') + 1];
      if (list.includes('for-each-ref')) return fakeProc(0, 'refs/heads/main\n');
      if (list.includes('symbolic-ref')) return fakeProc(0, 'main\n');
      return fakeProc(0);
    });
    const result = await restore.previewRestore(baseInput(runDir));
    expect(result.refs).toContain('refs/heads/main');
    expect(path.basename(gitDir)).toBe('api.git');
  });

  it('does not wait on the archive lock', async () => {
    const { restore, runDir, archive } = await setup();
    expect(archive.tryBeginOperation('archive')).toBe(true);
    const result = await restore.previewRestore(baseInput(runDir));
    expect(result.dryRun).toBe(true);
    expect(result.refs).toContain('refs/heads/main');
    archive.endOperation();
  });

  it('reports a pushed restore when history cannot be saved', async () => {
    const { restore, runDir } = await setup();
    fs.mkdirSync(process.env.ARCHIVE_RUNS_PATH!);
    const result = await restore.executeRestore(baseInput(runDir));
    expect(result.dryRun).toBe(false);
    expect(result.warnings.join(' ')).toMatch(/run history/);
    expect(pushCalls()).toHaveLength(1);
  });

  it('reports an unexpected failure to read HEAD instead of calling it detached', async () => {
    const { restore, runDir } = await setup();
    activeSpawn.mockImplementation((cmd: string, args: readonly string[]) => {
      const list = [...args];
      if (cmd === 'tar') {
        fs.mkdirSync(path.join(list[list.indexOf('-C') + 1], 'api.git'), { recursive: true });
        return fakeProc(0);
      }
      if (list.includes('for-each-ref')) return fakeProc(0, 'refs/heads/main\n');
      if (list.includes('symbolic-ref')) return fakeProc(128, 'fatal: not a git repository');
      return fakeProc(0);
    });
    const result = await restore.previewRestore(baseInput(runDir));
    expect(result.defaultBranch).toBeNull();
    expect(result.warnings.join(' ')).toMatch(/Could not read the snapshot HEAD/);
    expect(result.warnings.join(' ')).not.toMatch(/detached/);
  });

  it('lists refs and does not push', async () => {
    const { gh, restore, runDir } = await setup();
    const result = await restore.previewRestore(baseInput(runDir));
    expect(result.dryRun).toBe(true);
    expect(result.blocked).toBe(false);
    expect(result.refs).toEqual(['refs/heads/main', 'refs/tags/v1.0.0']);
    expect(result.refspecs).toEqual([...restore.RESTORE_REFSPECS]);
    expect(pushCalls()).toHaveLength(0);
    expect(gh.createRepo).not.toHaveBeenCalled();
    expect(gh.setRepoArchived).not.toHaveBeenCalled();
  });

  it('still lists refs when the non-empty guard would block a real restore', async () => {
    const { gh, restore, runDir } = await setup();
    gh.inspectRestoreTarget.mockResolvedValue(
      emptyInspection({ empty: false, defaultBranch: 'main' }),
    );
    const result = await restore.previewRestore(baseInput(runDir));
    expect(result.blocked).toBe(true);
    expect(result.blockCode).toBe('NONEMPTY');
    expect(result.refs).toContain('refs/heads/main');
    expect(pushCalls()).toHaveLength(0);
  });

  it('decrypts a .unas snapshot before extracting it', async () => {
    const { restore, runDir } = await setup();
    const plain = path.join(tmpDir, 'plain.tar.gz');
    fs.writeFileSync(plain, 'tar-bytes');
    const enc = path.join(runDir, 'deftai__api.tar.gz.unas');
    await encryptFile({ source: plain, destination: enc, passphrase: 'saved-passphrase' });
    fs.unlinkSync(plain);

    let sawPlaintext = false;
    activeSpawn.mockImplementation((cmd: string, args: readonly string[]) => {
      const list = [...args];
      if (cmd === 'tar') {
        const archive = list[1];
        expect(archive.endsWith('.unas')).toBe(false);
        expect(fs.readFileSync(archive, 'utf8')).toBe('tar-bytes');
        sawPlaintext = true;
        fs.mkdirSync(path.join(list[list.indexOf('-C') + 1], 'api.git'), { recursive: true });
        return fakeProc(0);
      }
      if (list.includes('for-each-ref')) return fakeProc(0, 'refs/heads/main\n');
      if (list.includes('symbolic-ref')) return fakeProc(0, 'main\n');
      return fakeProc(0);
    });

    const result = await restore.previewRestore(
      baseInput(runDir, { filename: 'deftai__api.tar.gz.unas' }),
    );
    expect(sawPlaintext).toBe(true);
    expect(result.source.encrypted).toBe(true);
    expect(pushCalls()).toHaveLength(0);
  });

  it('follows a relative symlink to the real tarball', async () => {
    const { restore, runDir } = await setup();
    const older = path.join(tmpDir, 'deftai_2026-01-01_00-00-00');
    fs.mkdirSync(older);
    const real = path.join(older, 'deftai__api.tar.gz');
    fs.writeFileSync(real, 'real-tar');
    fs.unlinkSync(path.join(runDir, 'deftai__api.tar.gz'));
    fs.symlinkSync(path.relative(runDir, real), path.join(runDir, 'deftai__api.tar.gz'));

    let archivePath = '';
    activeSpawn.mockImplementation((cmd: string, args: readonly string[]) => {
      const list = [...args];
      if (cmd === 'tar') {
        archivePath = list[1];
        fs.mkdirSync(path.join(list[list.indexOf('-C') + 1], 'api.git'), { recursive: true });
        return fakeProc(0);
      }
      if (list.includes('for-each-ref')) return fakeProc(0, 'refs/heads/main\n');
      if (list.includes('symbolic-ref')) return fakeProc(0, 'main\n');
      return fakeProc(0);
    });

    const result = await restore.previewRestore(baseInput(runDir));
    expect(result.source.symlinked).toBe(true);
    expect(fs.realpathSync(archivePath)).toBe(fs.realpathSync(real));
  });
});
