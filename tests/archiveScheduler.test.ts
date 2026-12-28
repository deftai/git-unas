import fs from 'fs';
import os from 'os';
import path from 'path';

const ticks: Array<() => void> = [];
jest.mock('node-cron', () => ({
  schedule: (_expr: string, fn: () => void) => {
    ticks.push(fn);
    return { stop: jest.fn() };
  },
}));
const listOrgRepos = jest.fn();
jest.mock('../src/services/githubService', () => ({
  listOrgRepos: (...args: unknown[]) => listOrgRepos(...args),
}));

const TOKEN = 'ghp_schedulertesttoken';
const writeMetadataArchive = jest.fn();
jest.mock('../src/services/metadata/backup', () => ({
  writeMetadataArchive: (...args: unknown[]) => writeMetadataArchive(...args),
}));

let tmpDir: string;

function orgEntry(owner: string) {
  return {
    id: `id-${owner}`,
    type: 'org' as const,
    owner,
    includeRepos: ['*'],
    excludeRepos: [],
    frequency: null,
    retentionDays: null,
    enabled: true,
    lastRun: null,
    lastStatus: null,
    lastMessage: null,
  };
}

async function setup(owners: string[]) {
  const archive = await import('../src/services/archiveService');
  archive.saveArchiveConfig({
    ...archive.loadArchiveConfig(),
    githubToken: TOKEN,
    baseDir: path.join(tmpDir, 'archives'),
    entries: owners.map(orgEntry),
  });
  archive.startArchiveScheduler(archive.loadArchiveConfig());
  return archive;
}

const calledOwners = () => listOrgRepos.mock.calls.map((c) => c[1]);

async function settle() {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-unas-sched-test-'));
  process.env.ARCHIVE_CONFIG_PATH = path.join(tmpDir, 'archive-config.json');
  process.env.ARCHIVE_CACHE_PATH = path.join(tmpDir, 'archive-cache.json');
  process.env.ARCHIVE_RUNS_PATH = path.join(tmpDir, 'archive-runs.json');
  process.env.SLACK_CONFIG_PATH = path.join(tmpDir, 'slack-config.json');
  process.env.GIT_UNAS_SKIP_METADATA = '1';
  ticks.length = 0;
  listOrgRepos.mockReset().mockResolvedValue([]);
  writeMetadataArchive.mockReset().mockResolvedValue(null);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.resetModules();
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(tmpDir, { recursive: true, force: true });
  delete process.env.ARCHIVE_CONFIG_PATH;
  delete process.env.ARCHIVE_CACHE_PATH;
  delete process.env.ARCHIVE_RUNS_PATH;
  delete process.env.SLACK_CONFIG_PATH;
  delete process.env.GIT_UNAS_SKIP_METADATA;
});

describe('scheduled archive queue', () => {
  it('runs every entry when several fire on the same tick', async () => {
    const archive = await setup(['one', 'two', 'three']);
    ticks.forEach((tick) => tick());
    await settle();
    expect(calledOwners()).toEqual(['one', 'two', 'three']);
    expect(archive.loadArchiveConfig().entries.map((e) => e.lastStatus)).toEqual([
      'ok',
      'ok',
      'ok',
    ]);
  });

  it('continues with the next entry after one fails', async () => {
    const archive = await setup(['one', 'two']);
    listOrgRepos.mockRejectedValueOnce(new Error('boom'));
    ticks.forEach((tick) => tick());
    await settle();
    expect(archive.loadArchiveConfig().entries.map((e) => e.lastStatus)).toEqual(['error', 'ok']);
  });

  it('waits for a running restore and queues each entry only once', async () => {
    const archive = await setup(['one', 'two']);
    expect(archive.tryBeginOperation('restore')).toBe(true);
    ticks.forEach((tick) => tick());
    ticks.forEach((tick) => tick());
    await settle();
    expect(calledOwners()).toEqual([]);
    archive.endOperation();
    await settle();
    expect(calledOwners()).toEqual(['one', 'two']);
  });

  it('skips an entry disabled while it was waiting', async () => {
    const archive = await setup(['one', 'two']);
    archive.tryBeginOperation('restore');
    ticks.forEach((tick) => tick());
    const config = archive.loadArchiveConfig();
    config.entries[0].enabled = false;
    archive.saveArchiveConfig(config);
    archive.endOperation();
    await settle();
    expect(calledOwners()).toEqual(['two']);
  });

  it('reports activity for a manual run of all entries, then goes idle', async () => {
    const archive = await setup(['one', 'two']);
    archive.startAllNow();
    // Listing repos: nothing to report yet, but the UI must know it is busy.
    expect(archive.getArchiveActivity()).toEqual({
      operation: 'archive',
      waiting: 1,
      progress: null,
      limitedUntil: null,
    });
    expect(() => archive.startAllNow()).toThrow('already running');
    expect(() => archive.startEntryNow('id-two')).toThrow('already running');
    await settle();
    expect(calledOwners()).toEqual(['one', 'two']);
    expect(archive.getArchiveActivity()).toEqual({
      operation: null,
      waiting: 0,
      progress: null,
      limitedUntil: null,
    });
  });

  it('stores why a repo failed, with the token redacted', async () => {
    const archive = await setup(['one']);
    listOrgRepos.mockResolvedValue([{ name: 'bad', archived: false, pushed_at: 'x' }]);
    // A file where the temp dir should be makes the clone step fail.
    const tmp = jest.spyOn(fs, 'mkdtempSync').mockImplementation(() => {
      throw new Error(`disk full for ${TOKEN}`);
    });
    archive.startEntryNow('id-one');
    await settle();
    tmp.mockRestore();
    const [entry] = archive.loadArchiveConfig().entries;
    expect(entry.lastStatus).toBe('error');
    expect(entry.lastMessage).toMatch(/^1 error: bad \(disk full/);
    expect(entry.lastMessage).not.toContain(TOKEN);
  });

  it('reports repos whose metadata failed, even when their git archive is unchanged', async () => {
    const archive = await setup(['one']);
    const previous = path.join(tmpDir, 'previous.tar.gz');
    fs.writeFileSync(previous, 'x');
    const names = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
    fs.writeFileSync(
      process.env.ARCHIVE_CACHE_PATH!,
      JSON.stringify(
        Object.fromEntries(
          names.map((n) => [`one/${n}`, { pushedAt: 'p', archivePath: previous }]),
        ),
      ),
    );
    listOrgRepos.mockResolvedValue(
      names.map((name) => ({ name, archived: false, pushed_at: 'p' })),
    );
    writeMetadataArchive.mockRejectedValue(new Error('ENOSPC: no space left on device'));
    archive.startEntryNow('id-one');
    await settle();
    const [entry] = archive.loadArchiveConfig().entries;
    expect(entry.lastStatus).toBe('error');
    expect(entry.lastMessage).toMatch(/^7 errors: a metadata \(ENOSPC/);
    expect(entry.lastMessage).toContain('and 2 more');
    expect(archive.loadRunHistory()[0]).toMatchObject({ status: 'partial', skipped: 7, errors: 0 });
  });

  describe('run reports', () => {
    const realFetch = global.fetch;
    afterEach(() => {
      global.fetch = realFetch;
    });

    async function runWithSlack(prepare: () => void) {
      const texts: string[] = [];
      global.fetch = jest.fn(async (_url: unknown, init?: RequestInit) => {
        texts.push(JSON.parse(String(init?.body)).text);
        return new Response('ok');
      }) as typeof fetch;
      fs.writeFileSync(
        process.env.SLACK_CONFIG_PATH!,
        JSON.stringify({ enabled: true, webhookUrl: 'https://hooks.example/x' }),
      );
      const archive = await setup(['one']);
      const previous = path.join(tmpDir, 'previous.tar.gz');
      fs.writeFileSync(previous, 'x');
      const saved = { pushedAt: 'p', archivePath: previous };
      fs.writeFileSync(
        process.env.ARCHIVE_CACHE_PATH!,
        JSON.stringify({ 'one/a': saved, 'one/b': saved }),
      );
      listOrgRepos.mockResolvedValue(
        ['a', 'b'].map((name) => ({ name, archived: false, pushed_at: 'p' })),
      );
      prepare();
      archive.startEntryNow('id-one');
      await settle();
      return {
        texts,
        entry: archive.loadArchiveConfig().entries[0],
        runs: archive.loadRunHistory(),
      };
    }

    it('does not call a run failed when all code is backed up', async () => {
      const { texts } = await runWithSlack(() => {
        writeMetadataArchive.mockRejectedValueOnce(new Error(`limit reached ${TOKEN}`));
      });
      expect(texts).toHaveLength(1);
      expect(texts[0]).toContain('finished with problems');
      expect(texts[0]).toContain('one (org) — 2/2 backed up (0 new, 2 unchanged)');
      expect(texts[0]).toContain('a metadata (limit reached');
      expect(texts[0]).not.toContain(TOKEN);
      expect(texts[0]).not.toContain('failed');
    });

    it('lists what the token may not read without failing the run', async () => {
      const { texts, entry, runs } = await runWithSlack(() => {
        writeMetadataArchive.mockImplementation(async (options) => {
          options.onDenied(['issues']);
          return null;
        });
      });
      const note = 'the token has no permission: issues (2 repos)';
      expect(texts[0]).toContain('succeeded');
      expect(texts[0]).toContain(note);
      expect(entry.lastStatus).toBe('ok');
      expect(entry.lastMessage).toContain(note);
      expect(runs[0]).toMatchObject({ status: 'ok', note: expect.stringContaining(note) });
    });

    it('reports a run whose repositories could not be listed', async () => {
      const { texts, runs } = await runWithSlack(() => {
        listOrgRepos.mockRejectedValue(new Error('Bad credentials'));
      });
      expect(texts).toHaveLength(1);
      expect(texts[0]).toContain('GitHub Archive failed');
      expect(texts[0]).toContain('Bad credentials');
      expect(runs).toHaveLength(1);
      expect(runs[0].status).toBe('failed');
    });
  });

  it('drops waiting entries when the scheduler is stopped', async () => {
    const archive = await setup(['one']);
    archive.tryBeginOperation('restore');
    ticks.forEach((tick) => tick());
    archive.stopArchiveScheduler();
    archive.endOperation();
    await settle();
    expect(calledOwners()).toEqual([]);
  });
});
