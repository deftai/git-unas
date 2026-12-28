import fs from 'fs';
import os from 'os';
import path from 'path';
import { decryptFile, encryptFile } from '../src/services/encryptService';
import { writeMetadataArchive } from '../src/services/metadata/backup';
import { makeWorkDir, removeStaleWorkDirs } from '../src/services/workDir';

let root: string;
let tmp: string;
let base: string;
const realFetch = global.fetch;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'git-unas-workdir-test-'));
  tmp = path.join(root, 'tmp');
  base = path.join(root, 'archives');
  fs.mkdirSync(tmp);
  fs.mkdirSync(base);
  jest.spyOn(os, 'tmpdir').mockReturnValue(tmp);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
  global.fetch = realFetch;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('work folders', () => {
  it('are private and on the archive volume', () => {
    const dir = makeWorkDir(base, 'archive');
    expect(path.dirname(dir)).toBe(path.join(base, '.git-unas-tmp'));
    expect(fs.statSync(path.dirname(dir)).mode & 0o777).toBe(0o700);
    expect(fs.readdirSync(tmp)).toEqual([]);
  });

  it('left by a stopped process are removed, and nothing else is', () => {
    const run = path.join(base, 'acme_2026-12-18_02-00-08-890');
    fs.mkdirSync(run);
    makeWorkDir(base, 'archive');
    const keep = ['git-unas-update-aB3dE6', 'git-unas-metadata', 'other'];
    for (const name of [...keep, 'git-unas-meta-aY78j9', 'git-unas-archive-UxqOV0']) {
      fs.mkdirSync(path.join(tmp, name));
    }
    removeStaleWorkDirs(base);
    expect(fs.readdirSync(tmp).sort()).toEqual([...keep].sort());
    expect(fs.readdirSync(base)).toEqual([path.basename(run)]);
  });
});

describe('writeMetadataArchive', () => {
  const run = () => {
    const runDir = path.join(base, 'acme_run');
    fs.mkdirSync(runDir, { recursive: true });
    return {
      runDir,
      result: writeMetadataArchive({
        token: 't',
        owner: 'acme',
        repo: 'api',
        runDir,
        baseDir: base,
        enabled: Object.fromEntries(
          'settings labels milestones issues pullRequests branchProtection webhooks deployKeys collaborators teams projects dependabot actions environments discussions wiki'
            .split(' ')
            .map((name) => [name, false]),
        ),
        encrypt: true,
        passphrase: 'correct horse',
      }),
    };
  };
  const mockRelease = () => {
    global.fetch = jest.fn(async (url: string) =>
      String(url).includes('/assets/')
        ? new Response('asset bytes')
        : new Response(
            JSON.stringify([
              { id: 1, assets: [{ id: 2, name: 'a.zip', url: 'https://api/assets/2' }] },
            ]),
          ),
    ) as unknown as typeof fetch;
  };

  it('leaves only the encrypted file in the run folder', async () => {
    mockRelease();
    const { runDir, result } = run();
    await result;
    expect(fs.readdirSync(runDir)).toEqual(['acme__api.meta.tar.gz.unas']);
    expect(fs.readdirSync(path.join(base, '.git-unas-tmp'))).toEqual([]);
  });

  it('fails instead of saving a partial archive when the disk is full', async () => {
    mockRelease();
    jest.spyOn(fs, 'createWriteStream').mockImplementation(() => {
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    });
    const { runDir, result } = run();
    await expect(result).rejects.toThrow('ENOSPC');
    expect(fs.readdirSync(runDir)).toEqual([]);
  });
});

it('a wrong passphrase leaves no decrypted output behind', async () => {
  const plain = path.join(root, 'plain');
  fs.writeFileSync(plain, 'secret');
  await encryptFile({ source: plain, destination: `${plain}.unas`, passphrase: 'right' });
  const out = path.join(root, 'out');
  await expect(
    decryptFile({ source: `${plain}.unas`, destination: out, passphrase: 'wrong' }),
  ).rejects.toThrow();
  expect(fs.readdirSync(root).filter((f) => f.startsWith('out'))).toEqual([]);
});
