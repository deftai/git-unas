import crypto from 'crypto';
import { EventEmitter } from 'events';
import express from 'express';
import fs from 'fs';
import request from 'supertest';

const spawnMock = jest.fn();
jest.mock('child_process', () => ({ spawn: (...args: unknown[]) => spawnMock(...args) }));
jest.mock('../package.json', () => ({ version: '1.4.3' }));

const DEB = Buffer.from('fake deb');
const SHA = crypto.createHash('sha256').update(DEB).digest('hex');
const realFetch = global.fetch;
const descriptors = {
  platform: Object.getOwnPropertyDescriptor(process, 'platform')!,
  arch: Object.getOwnPropertyDescriptor(process, 'arch')!,
};

let role: string;
let release: { tag_name: string; assets: unknown[] };
let installer: EventEmitter;

function makeRelease(version: string, digest: string | null = `sha256:${SHA}`) {
  return {
    tag_name: `v${version}`,
    assets: [{ name: `git-unas_${version}_arm64.deb`, browser_download_url: 'unused', digest }],
  };
}

async function load() {
  const { updateRouter } = await import('../src/routes/update');
  const archive = await import('../src/services/archiveService');
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: unknown }).session = { role };
    next();
  });
  app.use('/api/update', updateRouter);
  return { app, archive };
}

async function waitForPhase(app: express.Express, phase: string) {
  for (let i = 0; i < 50; i++) {
    const { body } = await request(app).get('/api/update/status');
    if (body.phase === phase) return body;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`never reached ${phase}`);
}

beforeEach(() => {
  jest.resetModules();
  role = 'admin';
  release = makeRelease('1.5.0');
  installer = new EventEmitter();
  spawnMock.mockReset().mockReturnValue(installer);
  Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
  Object.defineProperty(process, 'arch', { value: 'arm64', configurable: true });
  jest.spyOn(process, 'getuid').mockReturnValue(0);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  global.fetch = jest.fn(async (url: string) =>
    url.includes('/releases/latest')
      ? new Response(JSON.stringify(release))
      : new Response(new Uint8Array(DEB)),
  ) as unknown as typeof fetch;
});

afterEach(() => {
  jest.restoreAllMocks();
  global.fetch = realFetch;
  Object.defineProperty(process, 'platform', descriptors.platform);
  Object.defineProperty(process, 'arch', descriptors.arch);
});

describe('GET /api/update', () => {
  it.each([
    ['1.4.2', false],
    ['1.4.3', false],
    ['1.4.10', true],
    ['2.0.0', true],
  ])('latest %s → updateAvailable %s', async (version, expected) => {
    release = makeRelease(version);
    const { app } = await load();
    const res = await request(app).get('/api/update');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      current: '1.4.3',
      latest: version,
      updateAvailable: expected,
    });
  });

  it('reports a GitHub failure', async () => {
    global.fetch = jest.fn(
      async () => new Response('', { status: 403 }),
    ) as unknown as typeof fetch;
    const { app } = await load();
    const res = await request(app).get('/api/update');
    expect(res.status).toBe(502);
    expect(res.body.error).toContain('403');
  });
});

describe('POST /api/update', () => {
  it('requires an admin', async () => {
    role = 'user';
    const { app } = await load();
    const res = await request(app).post('/api/update').send({ version: '1.5.0' });
    expect(res.status).toBe(403);
  });

  it('rejects a malformed version', async () => {
    const { app } = await load();
    const res = await request(app).post('/api/update').send({ version: '1.5.0; reboot' });
    expect(res.status).toBe(400);
  });

  it('installs the verified package in a separate unit while holding the lock', async () => {
    const { app, archive } = await load();
    const res = await request(app).post('/api/update').send({ version: '1.5.0' });
    expect(res.status).toBe(202);
    await waitForPhase(app, 'installing');
    const [cmd, args] = spawnMock.mock.calls[0] as [string, string[]];
    expect(cmd).toBe('systemd-run');
    expect(args).toContain('--unit=git-unas-update');
    expect(fs.readFileSync(args[args.length - 1])).toEqual(DEB);
    expect(archive.tryBeginOperation('archive')).toBe(false);
    installer.emit('close', 0);
    await waitForPhase(app, 'idle');
  });

  it('releases the lock and reports when the installer fails', async () => {
    const { app, archive } = await load();
    await request(app).post('/api/update').send({ version: '1.5.0' });
    await waitForPhase(app, 'installing');
    installer.emit('close', 1);
    expect((await waitForPhase(app, 'failed')).error).toContain('journalctl');
    expect(archive.tryBeginOperation('archive')).toBe(true);
  });

  it.each([
    ['a digest mismatch', `sha256:${'0'.repeat(64)}`],
    ['a missing digest', null],
  ])('refuses to install on %s', async (_label, digest) => {
    release = makeRelease('1.5.0', digest);
    const { app } = await load();
    await request(app).post('/api/update').send({ version: '1.5.0' });
    expect((await waitForPhase(app, 'failed')).error).toContain('SHA-256');
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('refuses while an archive is running', async () => {
    const { app, archive } = await load();
    archive.tryBeginOperation('archive');
    const res = await request(app).post('/api/update').send({ version: '1.5.0' });
    expect(res.status).toBe(409);
  });

  it('refuses a version that is not the latest and releases the lock', async () => {
    const { app, archive } = await load();
    const res = await request(app).post('/api/update').send({ version: '1.4.9' });
    expect(res.status).toBe(409);
    expect(archive.tryBeginOperation('archive')).toBe(true);
  });

  it('refuses off the device', async () => {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    const { app } = await load();
    const res = await request(app).post('/api/update').send({ version: '1.5.0' });
    expect(res.status).toBe(409);
  });
});
