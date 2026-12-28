import { spawn } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import pkgJson from '../../package.json';
import { endOperation, tryBeginOperation } from './archiveService';
import { getFlyArchiveProgress } from './flyArchiveService';
import { getFlyVolBackupProgress } from './flyVolBackupService';

const REPO = 'deftai/git-unas';
const LATEST_URL = `https://api.github.com/repos/${REPO}/releases/latest`;
const CHECK_TIMEOUT_MS = 15_000;
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
const UPDATE_UNIT = 'git-unas-update';

export interface UpdateInfo {
  current: string;
  latest: string;
  updateAvailable: boolean;
  releaseUrl: string;
}

export interface UpdateState {
  phase: 'idle' | 'downloading' | 'installing' | 'failed';
  error: string | null;
}

interface Release {
  tag_name: string;
  assets: { name: string; browser_download_url: string; digest?: string | null }[];
}

/** An update that cannot start right now, as opposed to one that broke. */
export class UpdateConflictError extends Error {}

let _state: UpdateState = { phase: 'idle', error: null };

export function getUpdateState(): UpdateState {
  return { ..._state };
}

function parseVersion(version: string): number[] {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!m) throw new Error(`Unrecognized release version: ${version}`);
  return m.slice(1).map(Number);
}

export function isNewer(candidate: string, current: string): boolean {
  const a = parseVersion(candidate);
  const b = parseVersion(current);
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

async function fetchLatest(): Promise<{ info: UpdateInfo; release: Release }> {
  const res = await fetch(LATEST_URL, {
    headers: { Accept: 'application/vnd.github+json' },
    signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`GitHub returned ${res.status} for the latest release`);
  const release = (await res.json()) as Release;
  const current = pkgJson.version;
  const updateAvailable = isNewer(release.tag_name, current);
  const latest = release.tag_name.replace(/^v/, '');
  return {
    release,
    info: {
      current,
      latest,
      updateAvailable,
      releaseUrl: `https://github.com/${REPO}/releases/tag/v${latest}`,
    },
  };
}

export async function checkForUpdate(): Promise<UpdateInfo> {
  return (await fetchLatest()).info;
}

function assertInstallable(): void {
  if (process.platform !== 'linux' || process.arch !== 'arm64' || process.getuid?.() !== 0) {
    throw new UpdateConflictError('Updates can only be installed by the .deb service on the UNAS');
  }
  if (getFlyArchiveProgress().running || getFlyVolBackupProgress().running) {
    throw new UpdateConflictError('A Fly.io backup is running. Try again when it finishes.');
  }
}

/**
 * Start installing `version`, which must still be the latest release.
 * Resolves once the download has begun; progress is in getUpdateState().
 */
export async function startUpdate(version: string): Promise<void> {
  assertInstallable();
  // Installing restarts the service, which would kill a running archive or restore.
  if (!tryBeginOperation('update')) {
    throw new UpdateConflictError(
      'An archive, restore, or update is running. Try again when it finishes.',
    );
  }
  try {
    _state = { phase: 'downloading', error: null };
    const { info, release } = await fetchLatest();
    if (!info.updateAvailable || info.latest !== version) {
      throw new UpdateConflictError(
        `v${version} is not an available update. Check for updates again.`,
      );
    }
    void downloadAndInstall(release, version).then(
      () => finish(null),
      (err: unknown) => finish(err),
    );
  } catch (err) {
    _state = { phase: 'idle', error: null };
    endOperation();
    throw err;
  }
}

/** Reached only when the service was not restarted, so the lock must be released. */
function finish(err: unknown): void {
  if (err) {
    const error = err instanceof Error ? err.message : String(err);
    console.error(`[git-unas] update failed: ${error}`);
    _state = { phase: 'failed', error };
  } else {
    _state = { phase: 'idle', error: null };
  }
  endOperation();
}

async function downloadAndInstall(release: Release, version: string): Promise<void> {
  const name = `git-unas_${version}_arm64.deb`;
  const asset = release.assets.find((a) => a.name === name);
  if (!asset) throw new Error(`Release v${version} has no ${name}`);
  const expected = /^sha256:([0-9a-f]{64})$/.exec(asset.digest ?? '')?.[1];
  if (!expected) throw new Error(`Release v${version} has no SHA-256 digest for ${name}`);

  const res = await fetch(`https://github.com/${REPO}/releases/download/v${version}/${name}`, {
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Download failed: GitHub returned ${res.status}`);
  const deb = Buffer.from(await res.arrayBuffer());
  const actual = crypto.createHash('sha256').update(deb).digest('hex');
  if (actual !== expected) throw new Error('Downloaded package does not match its SHA-256 digest');

  // Not the system temp directory: on UniFi OS that is a small RAM disk that can be full.
  const dir = fs.mkdtempSync('/var/tmp/git-unas-update-');
  try {
    const debPath = path.join(dir, name);
    fs.writeFileSync(debPath, deb);
    _state = { phase: 'installing', error: null };
    await installDeb(debPath);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Run dpkg in its own transient unit. The package restarts git-unas.service,
 * and systemd would kill dpkg halfway if it were a child of that service.
 * `--wait` normally dies with this process; it returns only if no restart
 * happened. The script removes the download because our `finally` may not run.
 */
function installDeb(debPath: string): Promise<void> {
  const script =
    'dpkg --force-confdef --force-confold -i "$1"; s=$?; rm -rf "$(dirname "$1")"; exit $s';
  return new Promise((resolve, reject) => {
    const proc = spawn(
      'systemd-run',
      [
        '--wait',
        '--collect',
        '--quiet',
        `--unit=${UPDATE_UNIT}`,
        '/bin/sh',
        '-c',
        script,
        'sh',
        debPath,
      ],
      { stdio: 'ignore' },
    );
    proc.on('error', (err) => reject(new Error(`Could not start the installer: ${err.message}`)));
    proc.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Install failed. On the UNAS run: journalctl -u ${UPDATE_UNIT}`));
    });
  });
}
