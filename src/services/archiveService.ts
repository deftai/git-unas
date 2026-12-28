import * as cron from 'node-cron';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { listOrgRepos, type GithubRepo } from './githubService';
import { onRateLimitWait, waitOutRateLimit } from './rateLimit';
import { encryptFile } from './encryptService';
import { notifyRun } from './notifyService';
import { redactSecrets } from './redact';
import { makeWorkDir, moveIntoPlace } from './workDir';
import { githubAuthArgs, githubAuthSecret, githubUrl } from './gitAuth';
import { writeMetadataArchive, LfsResult } from './metadata/backup';
import { findOrgProjectsFile, writeOrgProjectsFile } from './metadata/orgProjects';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type Frequency = 'hourly' | 'daily' | 'weekly' | 'monthly';

export interface ArchiveEntry {
  id: string;
  type: 'repo' | 'org';
  /** GitHub owner (user or org name) — used for type=repo */
  owner: string;
  /** Repo name — only for type=repo */
  repo?: string;
  /** Only for type=org: ["*"] means all repos */
  includeRepos: string[];
  /** Only for type=org: repos to skip */
  excludeRepos: string[];
  /** null → use config.defaultFrequency */
  frequency: Frequency | null;
  /** null → use config.retentionDays */
  retentionDays: number | null;
  enabled: boolean;
  lastRun: string | null;
  lastStatus: 'ok' | 'error' | null;
  lastMessage: string | null;
  /**
   * Optional token used only for this entry. Fine-grained PATs cover one
   * resource owner, so each org may need its own. Never returned unmasked.
   */
  token?: string | null;
  /** Display-only grouping. Not used in paths, cache keys, or GitHub calls. */
  enterprise?: string | null;
  /**
   * Back up GitHub metadata next to the git mirror. Absent means on, so
   * entries saved before metadata existed keep the new default.
   */
  metadataBackup?: boolean | null;
  /** Category id → false disables that category. A missing key means on. */
  metadataCategories?: Record<string, boolean> | null;
}

/** A pre-configured GitHub owner that restore is allowed to push into. */
export interface RestoreTarget {
  id: string;
  owner: string;
  ownerType: 'user' | 'org';
  /** Empty when this target uses the global restore token. Never returned unmasked. */
  token: string;
  /** Display-only grouping. */
  enterprise: string | null;
}

export interface ArchiveConfig {
  githubToken: string;
  /**
   * Optional token used for restore when a target has no token of its own.
   * Fine-grained: Contents write + Administration write on the target.
   * Absent on configs written before restore existed.
   */
  restoreToken?: string;
  /** Owners restore may push into, besides the snapshot's original owner. */
  restoreTargets?: RestoreTarget[];
  baseDir: string;
  defaultFrequency: Frequency;
  /** How many days to retain archive files. 1–180. */
  retentionDays: number;
  encrypt: boolean;
  passphrase: string;
  entries: ArchiveEntry[];
}

// ---------------------------------------------------------------------------
// Config persistence
// ---------------------------------------------------------------------------

const CONFIG_PATH =
  process.env.ARCHIVE_CONFIG_PATH ?? path.join(process.cwd(), 'config', 'archive-config.json');

const DEFAULT_CONFIG: ArchiveConfig = {
  githubToken: '',
  restoreToken: '',
  restoreTargets: [],
  baseDir: '',
  defaultFrequency: 'daily',
  retentionDays: 30,
  encrypt: false,
  passphrase: '',
  entries: [],
};

export function loadArchiveConfig(): ArchiveConfig {
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
      return { ...DEFAULT_CONFIG, ...(JSON.parse(raw) as Partial<ArchiveConfig>) };
    }
  } catch {
    // fall through to default
  }
  return { ...DEFAULT_CONFIG };
}

export function saveArchiveConfig(config: ArchiveConfig): void {
  const dir = path.dirname(CONFIG_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
}

function maskSecret(value: string | null | undefined): string {
  return value ? '***' : '';
}

/** Return config with every token and the passphrase masked for API responses. */
export function maskedConfig(config: ArchiveConfig): ArchiveConfig {
  return {
    ...config,
    githubToken: maskSecret(config.githubToken),
    restoreToken: maskSecret(config.restoreToken),
    passphrase: maskSecret(config.passphrase),
    restoreTargets: (config.restoreTargets ?? []).map((t) => ({
      ...t,
      token: maskSecret(t.token),
    })),
    entries: (config.entries ?? []).map((e) => ({
      ...e,
      token: e.token ? '***' : '',
    })),
  };
}

/** Cache key. Owner is part of the key so two orgs can archive a repo with the same name. */
export function archiveCacheKey(owner: string, repo: string): string {
  return `${owner}/${repo}`;
}

/**
 * Run-folder prefix. Org runs are `<owner>_<timestamp>`.
 * Single-repo runs are `<owner>__<repo>_<timestamp>` so they cannot collide
 * with another owner's repo of the same name, or with an org folder.
 * GitHub logins cannot contain `__`.
 */
export function runDirPrefix(owner: string, repo?: string): string {
  return repo ? `${owner}__${repo}` : owner;
}

// ---------------------------------------------------------------------------
// Cron helpers
// ---------------------------------------------------------------------------

export function frequencyToCron(freq: Frequency): string {
  switch (freq) {
    case 'hourly':
      return '0 * * * *';
    case 'daily':
      return '0 2 * * *';
    case 'weekly':
      return '0 2 * * 0';
    case 'monthly':
      return '0 2 1 * *';
  }
}

/** Next fire time for a cron expression (within the next 7 days). */
export function nextRunDate(freq: Frequency): Date | null {
  const now = new Date();
  const candidate = new Date(now);

  switch (freq) {
    case 'hourly': {
      candidate.setMinutes(0, 0, 0);
      candidate.setHours(candidate.getHours() + 1);
      return candidate;
    }
    case 'daily': {
      candidate.setHours(2, 0, 0, 0);
      if (candidate <= now) candidate.setDate(candidate.getDate() + 1);
      return candidate;
    }
    case 'weekly': {
      candidate.setHours(2, 0, 0, 0);
      const daysUntilSunday = (7 - candidate.getDay()) % 7 || 7;
      candidate.setDate(candidate.getDate() + daysUntilSunday);
      return candidate;
    }
    case 'monthly': {
      candidate.setHours(2, 0, 0, 0);
      candidate.setDate(1);
      if (candidate <= now) {
        candidate.setMonth(candidate.getMonth() + 1);
        candidate.setDate(1);
      }
      return candidate;
    }
  }
}

// ---------------------------------------------------------------------------
// Archive cache — tracks last pushed_at per repo to enable symlink shortcuts
// ---------------------------------------------------------------------------

interface CacheEntry {
  /** pushed_at value when this repo was last fully archived. */
  pushedAt: string;
  /** Absolute path of the real archive file (not a symlink). */
  archivePath: string;
}

type ArchiveCache = Record<string, CacheEntry>; // key: "owner/repo"

const CACHE_PATH =
  process.env.ARCHIVE_CACHE_PATH ?? path.join(process.cwd(), 'config', 'archive-cache.json');

export function loadArchiveCache(): ArchiveCache {
  try {
    if (fs.existsSync(CACHE_PATH)) {
      return JSON.parse(fs.readFileSync(CACHE_PATH, 'utf8')) as ArchiveCache;
    }
  } catch {
    /* fall through */
  }
  return {};
}

function saveArchiveCache(cache: ArchiveCache): void {
  const dir = path.dirname(CACHE_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(CACHE_PATH, JSON.stringify(cache, null, 2));
}

/**
 * Invalidate cache entries whose archivePath lives inside deletedDir.
 * Called after pruning so the next run re-archives those repos rather
 * than trying to symlink to a deleted file.
 */
function invalidateCacheForDir(deletedDir: string, cache: ArchiveCache): boolean {
  let changed = false;
  for (const key of Object.keys(cache)) {
    if (cache[key].archivePath.startsWith(deletedDir + path.sep)) {
      delete cache[key];
      changed = true;
    }
  }
  return changed;
}

/**
 * Create a relative symlink in runDir pointing to prevArchivePath.
 * Returns the symlink path.
 */
export function symlinkRepo(prevArchivePath: string, runDir: string, filename: string): string {
  const linkPath = path.join(runDir, filename);
  const relTarget = path.relative(runDir, prevArchivePath);
  try {
    fs.symlinkSync(relTarget, linkPath);
  } catch (err: unknown) {
    // If symlink fails (e.g. cross-filesystem), fall through — caller will do full archive.
    throw err;
  }
  return linkPath;
}

// ---------------------------------------------------------------------------
// Retention / pruning
// ---------------------------------------------------------------------------

// Matches a run folder name: [prefix_]YYYY-MM-DD_HH-MM-SS[-mmm][-n]
// The date component is at the end. Milliseconds and a numeric suffix keep
// two runs that start in the same second from sharing a directory.
const RUN_DIR_RE = /(?:^|_)(\d{4}-\d{2}-\d{2})_\d{2}-\d{2}-\d{2}(?:-\d{3})?(?:-\d+)?$/;

// Legacy: matches old flat archive filenames (owner__repo__YYYY-MM-DD_HH-MM-SS.tar.gz)
const ARCHIVE_FILE_RE = /^(.+)__(.+)__(\d{4}-\d{2}-\d{2})_\d{2}-\d{2}-\d{2}\.tar\.gz(\.unas)?$/;

/**
 * Parse the date embedded in an archive filename (legacy flat format).
 * Returns null if the filename doesn’t match.
 */
export function parseDateFromFilename(filename: string): Date | null {
  const m = ARCHIVE_FILE_RE.exec(filename);
  if (!m) return null;
  const [, , , dateStr] = m;
  const d = new Date(`${dateStr}T00:00:00Z`);
  return isNaN(d.getTime()) ? null : d;
}

/** Parse the date from a run folder name (YYYY-MM-DD_HH-MM-SS). */
export function parseDateFromRunDir(name: string): Date | null {
  const m = RUN_DIR_RE.exec(name);
  if (!m) return null;
  const d = new Date(`${m[1]}T00:00:00Z`);
  return isNaN(d.getTime()) ? null : d;
}

export interface PruneScope {
  /** Org login or repo owner. */
  owner: string;
  /** Set for a single-repo entry. Omit for an org entry. */
  repo?: string;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** True when a run folder belongs to this owner (and repo, for a single-repo entry). */
export function runDirOwnedBy(name: string, scope: PruneScope): boolean {
  const stamp = '\\d{4}-\\d{2}-\\d{2}_\\d{2}-\\d{2}-\\d{2}(?:-\\d{3})?(?:-\\d+)?$';
  if (scope.repo) {
    return new RegExp(`^${escapeRegExp(scope.owner)}__${escapeRegExp(scope.repo)}_${stamp}`).test(
      name,
    );
  }
  return new RegExp(`^${escapeRegExp(scope.owner)}_${stamp}`).test(name);
}

/**
 * Delete run folders inside baseDir that are older than retentionDays.
 * When `scope` is set, only folders for that owner (and repo) are removed,
 * so one org's retention cannot delete another org's archives — even when
 * both orgs contain a repo of the same name.
 * Best-effort: failures are silently ignored.
 */
export function pruneOldRunDirs(baseDir: string, retentionDays: number, scope?: PruneScope): void {
  if (!baseDir || !fs.existsSync(baseDir)) return;

  const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
  const cache = loadArchiveCache();
  let cacheChanged = false;

  const entries = fs.readdirSync(baseDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      if (!scope) continue;
      const legacy = ARCHIVE_FILE_RE.exec(entry.name);
      if (!legacy) continue;
      const [, fileOwner, fileRepo, dateStr] = legacy;
      const fileDate = new Date(`${dateStr}T00:00:00Z`);
      const ownerMatch = fileOwner === scope.owner;
      const repoMatch = !scope.repo || fileRepo === scope.repo;
      if (ownerMatch && repoMatch && !isNaN(fileDate.getTime()) && fileDate.getTime() < cutoff) {
        try {
          fs.unlinkSync(path.join(baseDir, entry.name));
        } catch {
          /* best-effort */
        }
      }
      continue;
    }
    const d = parseDateFromRunDir(entry.name);
    if (!d || d.getTime() >= cutoff) continue;
    if (scope && !runDirOwnedBy(entry.name, scope)) continue;
    const dirPath = path.join(baseDir, entry.name);
    // Invalidate any cache entries pointing into this folder so the next
    // run re-archives instead of symlinking to a deleted file.
    if (invalidateCacheForDir(dirPath, cache)) cacheChanged = true;
    try {
      fs.rmSync(dirPath, { recursive: true, force: true });
    } catch {
      /* best-effort */
    }
  }

  if (cacheChanged) saveArchiveCache(cache);
}

// Keep the old function for backward compat / tests.
export function pruneOldArchives(
  owner: string,
  repo: string,
  baseDir: string,
  retentionDays: number,
): void {
  pruneOldRunDirs(baseDir, retentionDays);
}

/** Build the timestamped run directory path and create it.
 *  prefix: org name (for org runs) or repo name (for single-repo runs).
 */
export function makeRunDir(baseDir: string, prefix?: string): string {
  const pad = (n: number, width = 2) => String(n).padStart(width, '0');
  const now = new Date();
  const timestamp =
    `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}` +
    `_${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}-${pad(now.getMilliseconds(), 3)}`;
  const baseName = prefix ? `${prefix}_${timestamp}` : timestamp;
  let name = baseName;
  let dir = path.join(baseDir, name);
  let n = 2;
  while (fs.existsSync(dir)) {
    name = `${baseName}-${n}`;
    dir = path.join(baseDir, name);
    n += 1;
  }
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// ---------------------------------------------------------------------------
// Archive operations
// ---------------------------------------------------------------------------

function runCommand(cmd: string, args: string[], cwd?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      cwd,
    });
    const out: string[] = [];
    proc.stdout.on('data', (d: Buffer) => out.push(d.toString()));
    proc.stderr.on('data', (d: Buffer) => out.push(d.toString()));
    proc.on('close', (code) => {
      const text = out.join('');
      if (code === 0) resolve(text);
      else reject(new Error(`${cmd} exited ${code}: ${text}`));
    });
    proc.on('error', (err) => reject(new Error(`Failed to spawn ${cmd}: ${err.message}`)));
  });
}

/**
 * Archive a single repository into a run directory.
 * Process: git clone --mirror → tar.gz (in runDir) → optional encrypt → rm clone dir
 * Archive filename inside runDir: <owner>__<repo>.tar.gz[.unas]
 */
export async function archiveRepo(
  owner: string,
  repo: string,
  config: ArchiveConfig,
  retentionOverride?: number,
  runDir?: string,
): Promise<string> {
  if (!config.baseDir) throw new Error('baseDir is not configured');

  // Owner-qualified prefix so two orgs archiving the same repo name do not share a folder.
  const destDir = runDir ?? makeRunDir(config.baseDir, runDirPrefix(owner, repo));
  const tmpDir = makeWorkDir(config.baseDir, 'archive');
  const cloneDir = path.join(tmpDir, `${repo}.git`);

  try {
    // Token travels as a one-command header, never in the URL, so the
    // mirror's config (and therefore the archive) does not contain it.
    await runCommand('git', [
      ...githubAuthArgs(config.githubToken),
      'clone',
      '--mirror',
      '--',
      githubUrl(owner, repo),
      cloneDir,
    ]);
    await fetchLfsIntoMirror(cloneDir, config.githubToken);

    const tarName = `${owner}__${repo}.tar.gz`;
    // Built in the work folder, so an interrupted run leaves nothing unencrypted in the archive.
    const tarPath = path.join(tmpDir, tarName);

    await runCommand('tar', ['-czf', tarPath, '-C', tmpDir, `${repo}.git`]);

    if (config.encrypt && config.passphrase) {
      const encPath = path.join(destDir, `${tarName}.unas`);
      await encryptFile({ source: tarPath, destination: encPath, passphrase: config.passphrase });
      return encPath;
    }

    return moveIntoPlace(tarPath, path.join(destDir, tarName));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const redacted = redactSecrets(message, [
      config.githubToken,
      config.githubToken ? githubAuthSecret(config.githubToken) : '',
      config.restoreToken,
      config.passphrase,
    ]);
    throw new Error(redacted);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/** What this run's token may not read, with the number of repos. Reset for every entry. */
const _denied = new Map<string, number>();

function deniedNote(): string {
  if (_denied.size === 0) return '';
  const list = [..._denied].map(([what, n]) => `${what} (${n} ${n === 1 ? 'repo' : 'repos'})`);
  return `Not backed up, the token has no permission: ${list.join(', ')}`;
}

let lastLfs: LfsResult = { status: 'skipped', reason: 'not run' };

/**
 * Pull Git LFS objects into the mirror before it is tarred. A missing git-lfs
 * binary, or a repo that does not use LFS, is recorded and does not fail the archive.
 */
async function fetchLfsIntoMirror(cloneDir: string, token: string): Promise<void> {
  if (process.env.GIT_UNAS_SKIP_METADATA === '1') {
    lastLfs = { status: 'skipped', reason: 'metadata backup disabled for this process' };
    return;
  }
  try {
    await runCommand('git', ['-C', cloneDir, 'lfs', 'version']);
  } catch {
    lastLfs = { status: 'skipped', reason: 'git-lfs is not available' };
    return;
  }
  try {
    await runCommand('git', [...githubAuthArgs(token), '-C', cloneDir, 'lfs', 'fetch', '--all']);
    lastLfs = { status: 'ok' };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    lastLfs = { status: 'skipped', reason: message.slice(0, 300) };
  }
}

/** Returns null on success, or why the metadata was not saved. The git archive is kept either way. */
async function backupMetadataFor(
  entry: ArchiveEntry,
  config: ArchiveConfig,
  owner: string,
  repo: string,
  runDir: string,
  lfs: LfsResult,
): Promise<string | null> {
  if (entry.metadataBackup === false) return null;
  const token = tokenForEntry(config, entry);
  try {
    await writeMetadataArchive({
      token,
      owner,
      repo,
      runDir,
      baseDir: config.baseDir,
      enabled: entry.metadataCategories,
      lfs,
      encrypt: config.encrypt,
      passphrase: config.passphrase,
      skipProjectsOwnedBy: entry.type === 'org' ? entry.owner : undefined,
      note: (phase) => patchProgress({ phase }),
      onDenied: (what) => {
        for (const name of what) _denied.set(name, (_denied.get(name) ?? 0) + 1);
      },
    });
    return null;
  } catch (err) {
    logFailure(`metadata archive ${owner}/${repo}`, err, [token, config.passphrase]);
    return err instanceof Error ? err.message : String(err);
  }
}

/** Token used to clone this entry. Per-entry token wins over the global archive token. */
export function tokenForEntry(config: ArchiveConfig, entry: ArchiveEntry): string {
  return entry.token?.trim() ? entry.token : config.githubToken;
}

/**
 * Archive all repos for an org entry, respecting includeRepos / excludeRepos.
 */
export async function archiveOrgEntry(
  entry: ArchiveEntry,
  config: ArchiveConfig,
): Promise<{ repo: string; status: 'ok' | 'error' | 'skipped'; message: string }[]> {
  if (entry.type !== 'org') throw new Error('entry is not type=org');

  const token = tokenForEntry(config, entry);
  const entryConfig: ArchiveConfig = { ...config, githubToken: token };
  const retention = entry.retentionDays ?? config.retentionDays;
  try {
    return await archiveOrgEntryBody(entry, config, entryConfig, token, retention);
  } catch (err) {
    logFailure(`archive org ${entry.owner}`, err, [token, config.githubToken, config.passphrase]);
    throw err;
  } finally {
    // Retention must run even when listing or cloning fails. Otherwise a
    // long-failing org keeps every historical run folder.
    try {
      pruneOldRunDirs(config.baseDir, retention, { owner: entry.owner });
    } catch (err) {
      logFailure(`prune ${entry.owner}`, err);
    }
  }
}

/** An earlier entry can use up the hourly quota of the same GitHub account. Wait instead of failing. */
async function listOrgReposPatiently(token: string, org: string): Promise<GithubRepo[]> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await listOrgRepos(token, org);
    } catch (err) {
      const wait = (err as { retryAfterMs?: number | null }).retryAfterMs;
      if (wait == null || attempt >= 5) throw err;
      await waitOutRateLimit(wait, (ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    }
  }
}

function metadataFailure(repo: string, message: string) {
  return { repo: `${repo} metadata`, status: 'error' as const, message };
}

async function archiveOrgEntryBody(
  entry: ArchiveEntry,
  config: ArchiveConfig,
  entryConfig: ArchiveConfig,
  token: string,
  retention: number,
): Promise<{ repo: string; status: 'ok' | 'error' | 'skipped'; message: string }[]> {
  const allRepos = await listOrgReposPatiently(token, entry.owner);
  const includeAll = entry.includeRepos.length === 0 || entry.includeRepos.includes('*');

  const repos = allRepos
    .filter((r) => !r.archived)
    .filter((r) => includeAll || entry.includeRepos.includes(r.name))
    .filter((r) => !entry.excludeRepos.includes(r.name));

  const results: { repo: string; status: 'ok' | 'error' | 'skipped'; message: string }[] = [];
  startProgress(entry.id, `${entry.owner} (org)`, repos.length);

  // All repos in this org run share one timestamped folder prefixed with the org name.
  if (!fs.existsSync(config.baseDir)) fs.mkdirSync(config.baseDir, { recursive: true });
  const runDir = makeRunDir(config.baseDir, entry.owner);
  const cache = loadArchiveCache();
  let cacheChanged = false;

  for (const r of repos) {
    patchProgress({ currentRepo: r.name, phase: '' });
    const cacheKey = archiveCacheKey(entry.owner, r.name);
    const cached = cache[cacheKey];
    const archiveFilename = `${entry.owner}__${r.name}${config.encrypt ? '.tar.gz.unas' : '.tar.gz'}`;

    // --- Symlink shortcut: repo hasn't changed since last archive ---
    if (cached && cached.pushedAt === r.pushed_at && fs.existsSync(cached.archivePath)) {
      try {
        const linkPath = symlinkRepo(cached.archivePath, runDir, archiveFilename);
        skipProgress(r.name);
        const metaError = await backupMetadataFor(entry, config, entry.owner, r.name, runDir, {
          status: 'skipped',
          reason: 'git snapshot unchanged; LFS objects stay in the previous mirror',
        });
        results.push({ repo: r.name, status: 'skipped', message: linkPath });
        if (metaError) results.push(metadataFailure(r.name, metaError));
        continue;
      } catch {
        // Symlink failed (cross-filesystem, etc.) — fall through to full archive.
      }
    }

    // --- Full archive ---
    try {
      const dest = await archiveRepo(entry.owner, r.name, entryConfig, retention, runDir);
      const metaError = await backupMetadataFor(
        entry,
        config,
        entry.owner,
        r.name,
        runDir,
        lastLfs,
      );
      cache[cacheKey] = { pushedAt: r.pushed_at, archivePath: dest };
      cacheChanged = true;
      advanceProgress(r.name, false);
      results.push({ repo: r.name, status: 'ok', message: dest });
      if (metaError) results.push(metadataFailure(r.name, metaError));
    } catch (err) {
      advanceProgress(r.name, true);
      const message = err instanceof Error ? err.message : String(err);
      logFailure(`archive ${entry.owner}/${r.name}`, new Error(message), [
        token,
        config.githubToken,
        config.passphrase,
      ]);
      results.push({
        repo: r.name,
        status: 'error',
        message,
      });
    }
  }

  if (cacheChanged) saveArchiveCache(cache);

  // Org projects are saved once per run, not once per linked repository.
  if (
    process.env.GIT_UNAS_SKIP_METADATA !== '1' &&
    entry.metadataBackup !== false &&
    entry.metadataCategories?.projects !== false
  ) {
    try {
      const saved = await writeOrgProjectsFile({
        token,
        owner: entry.owner,
        runDir,
        encrypt: config.encrypt,
        passphrase: config.passphrase,
      });
      if (saved.status !== 'ok') {
        results.push({
          repo: '(org projects)',
          status: 'error',
          message: saved.reason || 'org projects were not saved',
        });
      }
    } catch (err) {
      logFailure(`org projects ${entry.owner}`, err, [token, config.passphrase]);
      results.push({
        repo: '(org projects)',
        status: 'error',
        message: redactSecrets(err instanceof Error ? err.message : String(err), [
          token,
          config.passphrase,
        ]),
      });
    }
  }

  completeProgress(
    runDir,
    results.filter((r) => r.status === 'error'),
    [token, config.githubToken, config.passphrase],
  );

  return results;
}

// ---------------------------------------------------------------------------
// Run history
// ---------------------------------------------------------------------------

export interface RunRecord {
  id: string;
  entryId: string;
  label: string;
  runDir: string;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  total: number;
  succeeded: number;
  skipped: number;
  errors: number;
  errorRepos: string[];
  status: 'ok' | 'partial' | 'failed';
  /** What went wrong or was left out, in words. */
  note?: string;
  /** Absent on archive runs recorded before restore existed. */
  kind?: 'archive' | 'restore';
}

const RUNS_PATH =
  process.env.ARCHIVE_RUNS_PATH ?? path.join(process.cwd(), 'config', 'archive-runs.json');

const MAX_RUNS = 200;

export function loadRunHistory(): RunRecord[] {
  try {
    if (fs.existsSync(RUNS_PATH)) {
      return JSON.parse(fs.readFileSync(RUNS_PATH, 'utf8')) as RunRecord[];
    }
  } catch {
    /* fall through */
  }
  return [];
}

export function appendRunRecord(record: Omit<RunRecord, 'id'>): RunRecord {
  const full: RunRecord = { ...record, id: crypto.randomUUID() };
  const dir = path.dirname(RUNS_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const existing = loadRunHistory();
  existing.unshift(full); // newest first
  if (existing.length > MAX_RUNS) existing.length = MAX_RUNS;
  fs.writeFileSync(RUNS_PATH, JSON.stringify(existing, null, 2));

  if (full.kind === 'restore') {
    const errNote = full.errors ? `, ${full.errors} errors` : '';
    void notifyRun('GitHub Restore', {
      status: full.status,
      message: `${full.label} — ${full.succeeded}/${full.total} restored${errNote}`,
      durationMs: full.durationMs,
    });
    return full;
  }
  // Unchanged repos are backed up too: this run links to their latest copy.
  const saved = full.total - full.errors;
  const counts = full.total
    ? ` — ${saved}/${full.total} backed up (${full.succeeded} new, ${full.skipped} unchanged)`
    : '';
  void notifyRun('GitHub Archive', {
    status: full.status,
    // "failed" is for a repository whose code was not backed up.
    codeSaved: full.status === 'partial' && full.errors === 0,
    message: `${full.label}${counts}${full.note ? `. ${full.note}` : ''}`,
    durationMs: full.durationMs,
  });
  return full;
}

// ---------------------------------------------------------------------------
// Progress tracking
// ---------------------------------------------------------------------------

export interface ArchiveProgress {
  entryId: string;
  label: string; // e.g. "myorg (org)" or "myorg/myrepo"
  current: number;
  total: number;
  currentRepo: string;
  errors: number;
  skipped: number;
  done: boolean;
  startedAt: string;
  kind: 'archive' | 'restore';
  phase: string;
}

let _progress: ArchiveProgress | null = null;
/** Set while a run waits for GitHub's request limit to reset. */
let _waitingUntil: Date | null = null;
onRateLimitWait((until) => {
  _waitingUntil = until;
});

export function getArchiveProgress(): ArchiveProgress | null {
  return _progress;
}

/** Mark the in-memory progress row finished without writing run history. */
export function markProgressDone(): void {
  if (!_progress) return;
  _progress.done = true;
  _progress.current = Math.max(_progress.current, _progress.total || 1);
}

export function startProgress(
  entryId: string,
  label: string,
  total: number,
  kind: 'archive' | 'restore' = 'archive',
): void {
  _progress = {
    entryId,
    label,
    current: 0,
    total,
    currentRepo: '',
    errors: 0,
    skipped: 0,
    done: false,
    startedAt: new Date().toISOString(),
    kind,
    phase: 'start',
  };
}

export function patchProgress(
  patch: Partial<
    Pick<
      ArchiveProgress,
      'currentRepo' | 'phase' | 'current' | 'total' | 'errors' | 'skipped' | 'label'
    >
  >,
): void {
  if (!_progress) return;
  Object.assign(_progress, patch);
}

function advanceProgress(repo: string, isError: boolean): void {
  if (!_progress) return;
  _progress.current += 1;
  _progress.currentRepo = repo;
  if (isError) _progress.errors += 1;
}

function skipProgress(repo: string): void {
  if (!_progress) return;
  _progress.skipped += 1;
  _progress.currentRepo = repo;
}

function completeProgress(
  runDir: string,
  problems: { repo: string; message: string }[],
  secrets: Array<string | null | undefined>,
): void {
  if (!_progress) return;
  _progress.done = true;
  // Persist the completed run to history.
  const now = new Date().toISOString();
  const startMs = new Date(_progress.startedAt).getTime();
  const errors = _progress.errors;
  const skipped = _progress.skipped;
  const total = _progress.total;
  const succeeded = total - errors - skipped;
  appendRunRecord({
    entryId: _progress.entryId,
    label: _progress.label,
    runDir,
    startedAt: _progress.startedAt,
    completedAt: now,
    durationMs: Date.now() - startMs,
    total,
    succeeded,
    skipped,
    errors,
    errorRepos: problems.map((p) => p.repo),
    note: runNote(problems, secrets) || undefined,
    // problems can name metadata or org projects while every repo succeeded.
    status: !errors && !problems.length ? 'ok' : errors && !succeeded ? 'failed' : 'partial',
    kind: _progress.kind,
  });
}

// ---------------------------------------------------------------------------
// Scheduler singleton
// ---------------------------------------------------------------------------

const _tasks = new Map<string, cron.ScheduledTask>();

function updateEntryStatus(id: string, status: 'ok' | 'error', message: string): void {
  const cfg = loadArchiveConfig();
  const entry = cfg.entries.find((e) => e.id === id);
  if (entry) {
    entry.lastRun = new Date().toISOString();
    entry.lastStatus = status;
    entry.lastMessage = message;
    saveArchiveConfig(cfg);
  }
}

const MAX_LISTED_ERRORS = 5;

/** Name failed repos with their reason, so the entries list explains the error. */
function summarizeErrors(
  errors: { repo: string; message: string }[],
  secrets: Array<string | null | undefined>,
): string {
  const details = errors.slice(0, MAX_LISTED_ERRORS).map(({ repo, message }) => {
    const reason = redactSecrets(message, secrets).replace(/\s+/g, ' ').trim();
    return `${repo} (${reason.length > 300 ? `${reason.slice(0, 300)}…` : reason})`;
  });
  const hidden = errors.length - details.length;
  return (
    `${errors.length} ${errors.length === 1 ? 'error' : 'errors'}: ${details.join(', ')}` +
    (hidden ? `, and ${hidden} more (journalctl -u git-unas)` : '')
  );
}

/** `lead`, the problems, and what the token may not read, as sentences. */
function runNote(
  problems: { repo: string; message: string }[],
  secrets: Array<string | null | undefined>,
  lead = '',
): string {
  const errors = problems.length ? summarizeErrors(problems, secrets) : '';
  return [lead, errors, deniedNote()].filter(Boolean).join('. ');
}

async function runEntry(entry: ArchiveEntry, config: ArchiveConfig): Promise<void> {
  const startedAt = new Date().toISOString();
  _denied.clear();
  try {
    if (entry.type === 'repo') {
      startProgress(entry.id, `${entry.owner}/${entry.repo}`, 1);
      const retention = entry.retentionDays ?? config.retentionDays;
      if (!fs.existsSync(config.baseDir)) fs.mkdirSync(config.baseDir, { recursive: true });
      const runDir = makeRunDir(config.baseDir, runDirPrefix(entry.owner, entry.repo));
      const entryConfig: ArchiveConfig = { ...config, githubToken: tokenForEntry(config, entry) };
      try {
        const dest = await archiveRepo(entry.owner, entry.repo!, entryConfig, retention, runDir);
        const metaError = await backupMetadataFor(
          entry,
          config,
          entry.owner,
          entry.repo!,
          runDir,
          lastLfs,
        );
        const errors = metaError ? [metadataFailure(entry.repo!, metaError)] : [];
        advanceProgress(entry.repo!, false);
        const secrets = [entryConfig.githubToken, config.passphrase];
        completeProgress(runDir, errors, secrets);
        updateEntryStatus(
          entry.id,
          errors.length ? 'error' : 'ok',
          runNote(errors, secrets, errors.length ? '' : dest),
        );
      } finally {
        try {
          pruneOldRunDirs(config.baseDir, retention, { owner: entry.owner, repo: entry.repo });
        } catch (pruneErr) {
          logFailure(`prune ${entry.owner}/${entry.repo}`, pruneErr);
        }
      }
    } else {
      const results = await archiveOrgEntry(entry, config);
      const errors = results.filter((r) => r.status === 'error');
      const secrets = [tokenForEntry(config, entry), config.passphrase];
      updateEntryStatus(
        entry.id,
        errors.length ? 'error' : 'ok',
        runNote(errors, secrets, errors.length ? '' : `${results.length} repos archived`),
      );
    }
  } catch (err) {
    const secrets = [config.githubToken, config.restoreToken, entry.token, config.passphrase];
    const message = redactSecrets(err instanceof Error ? err.message : String(err), secrets);
    logFailure(
      `archive entry ${entry.owner}${entry.repo ? '/' + entry.repo : ''}`,
      new Error(message),
    );
    updateEntryStatus(entry.id, 'error', message);
    // A run that stopped before its end has no history row yet, and nobody was told.
    const recorded =
      _progress?.entryId === entry.id && _progress.done && _progress.startedAt >= startedAt;
    if (recorded) return;
    const total = entry.type === 'repo' ? 1 : 0;
    appendRunRecord({
      entryId: entry.id,
      label: entry.type === 'repo' ? `${entry.owner}/${entry.repo}` : `${entry.owner} (org)`,
      runDir: '',
      startedAt,
      completedAt: new Date().toISOString(),
      durationMs: Date.now() - new Date(startedAt).getTime(),
      total,
      succeeded: 0,
      skipped: 0,
      errors: 1,
      errorRepos: [entry.repo ?? entry.owner],
      note: message.length > 300 ? `${message.slice(0, 300)}…` : message,
      status: 'failed',
      kind: 'archive',
    });
  }
}

export function startArchiveScheduler(config: ArchiveConfig): void {
  // Stop all existing tasks.
  for (const task of _tasks.values()) task.stop();
  _tasks.clear();

  if (!config.githubToken || !config.baseDir) return;

  for (const entry of config.entries) {
    if (!entry.enabled) continue;
    const freq = entry.frequency ?? config.defaultFrequency;
    const expr = frequencyToCron(freq);
    const task = cron.schedule(expr, () => {
      if (!_pendingEntryIds.includes(entry.id)) _pendingEntryIds.push(entry.id);
      runNextPending();
    });
    _tasks.set(entry.id, task);
  }
}

export function stopArchiveScheduler(): void {
  for (const task of _tasks.values()) task.stop();
  _tasks.clear();
  _pendingEntryIds.length = 0;
}

/**
 * Scheduled entries waiting for the operation lock, oldest first. Entries with
 * the same frequency fire on the same tick, so they must wait, not be dropped.
 */
const _pendingEntryIds: string[] = [];

/** Start the next waiting entry if nothing is running. endOperation calls this again. */
function runNextPending(): void {
  while (!_operation && _pendingEntryIds.length > 0) {
    const id = _pendingEntryIds.shift();
    // Reload: the entry may have been edited, disabled, or removed while waiting.
    const config = loadArchiveConfig();
    const entry = config.entries.find((e) => e.id === id);
    if (!entry?.enabled || !tryBeginOperation('archive')) continue;
    void runEntry(entry, config).finally(() => endOperation());
  }
}

type Operation = 'archive' | 'restore' | 'update';

let _operation: Operation | null = null;

/** Returns false when an archive, restore, or update is already in progress. */
export function tryBeginOperation(kind: Operation): boolean {
  if (_operation) return false;
  _operation = kind;
  return true;
}

export function endOperation(): void {
  _operation = null;
  runNextPending();
}

const BUSY_MESSAGE = 'An archive or restore is already running';

/**
 * Start one entry in the background. Throws when it does not exist or something
 * is running. A run can outlast the proxy's timeout, so callers must not wait
 * for it; follow it with getArchiveActivity().
 */
export function startEntryNow(id: string): void {
  const config = loadArchiveConfig();
  const entry = config.entries.find((e) => e.id === id);
  if (!entry) throw new Error(`No archive entry with id=${id}`);
  if (!tryBeginOperation('archive')) throw new Error(BUSY_MESSAGE);
  void runEntry(entry, config).finally(() => endOperation());
}

/** Queue every enabled entry and start the first. Throws when something is running. */
export function startAllNow(): void {
  if (_operation) throw new Error(BUSY_MESSAGE);
  for (const entry of loadArchiveConfig().entries) {
    if (entry.enabled && !_pendingEntryIds.includes(entry.id)) _pendingEntryIds.push(entry.id);
  }
  runNextPending();
}

export interface ArchiveActivity {
  /** What holds the operation lock, or null when idle. */
  operation: Operation | null;
  /** Entries still waiting to run. */
  waiting: number;
  /** Null until the running operation has reported progress of its own. */
  progress: ArchiveProgress | null;
  /** ISO time a run resumes after GitHub's request limit, or null. */
  limitedUntil: string | null;
}

export function getArchiveActivity(): ArchiveActivity {
  return {
    operation: _operation,
    waiting: _pendingEntryIds.length,
    // A finished row belongs to the previous run.
    progress: _operation && _progress && !_progress.done ? _progress : null,
    limitedUntil: _waitingUntil?.toISOString() ?? null,
  };
}

/** Generate a new entry ID. */
export function newEntryId(): string {
  return crypto.randomUUID();
}

// ---------------------------------------------------------------------------
// Snapshot browsing (restore)
// ---------------------------------------------------------------------------

const SNAPSHOT_FILE_RE = /^(.+?)__(.+)\.tar\.gz(\.unas)?$/;

export interface SnapshotFile {
  owner: string;
  repo: string;
  filename: string;
  runName: string;
  runDir: string;
  linkPath: string;
  resolvedPath: string;
  encrypted: boolean;
  symlinked: boolean;
  bytes: number;
  mtime: string;
  /** Set when the symlink target is missing or escapes the archive base dir. */
  broken: boolean;
  /** Why the snapshot was marked broken. Empty when it is readable. */
  brokenReason?: string;
}

export interface SnapshotRun {
  runName: string;
  runDir: string;
  archivedAt: string | null;
  repos: SnapshotFile[];
  /** Filename of the org projects file in this run, when the run is an org run that saved one. */
  orgProjects: string | null;
}

/**
 * Real path of an existing directory. Symlinks and bind-mount aliases in the
 * configured baseDir (typical on UniFi Drive) are resolved so later checks
 * compare the same path identity.
 */
function realpathDir(dir: string): string {
  return fs.realpathSync(path.resolve(dir));
}

/**
 * Resolve `candidate` against the real path of `root`.
 * The candidate's parent is realpath'd so a file reached through a symlinked
 * baseDir is not treated as outside that directory. A symlink at the candidate
 * itself is not followed here; callers realpath the file and check again.
 * `path.relative` results that start with `..` or are absolute are rejected.
 */
function confineToDir(root: string, candidate: string): string {
  const base = realpathDir(root);
  const resolved = path.resolve(candidate);
  const parent = path.dirname(resolved);
  let realParent = parent;
  try {
    realParent = fs.realpathSync(parent);
  } catch {
    realParent = path.resolve(parent);
  }
  const target = path.join(realParent, path.basename(resolved));
  const rel = path.relative(base, target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('path escapes outside the archive base directory');
  }
  return target;
}

function logFailure(where: string, err: unknown, secrets?: Array<string | null | undefined>): void {
  const raw = err instanceof Error ? err.message : String(err);
  // One line per failure, so `journalctl | grep failed` shows the reason too.
  const line = redactSecrets(raw, secrets).replace(/\s+/g, ' ').trim();
  console.error(`[git-unas] ${where} failed: ${line}`);
}

export function runDirSortKey(name: string): number {
  const m = /(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})-(\d{2})(?:-(\d{3}))?/.exec(name);
  if (!m) return 0;
  const ms = m[5] ?? '000';
  const t = new Date(`${m[1]}T${m[2]}:${m[3]}:${m[4]}.${ms}Z`).getTime();
  return Number.isNaN(t) ? 0 : t;
}

function describeSnapshotFile(
  baseDir: string,
  runDir: string,
  runName: string,
  filename: string,
): SnapshotFile | null {
  const match = SNAPSHOT_FILE_RE.exec(filename);
  if (!match) return null;
  const linkPath = path.join(runDir, filename);
  const owner = match[1];
  const repo = match[2];
  const base: SnapshotFile = {
    owner,
    repo,
    filename,
    runName,
    runDir,
    linkPath,
    resolvedPath: linkPath,
    encrypted: filename.endsWith('.unas'),
    symlinked: false,
    bytes: 0,
    mtime: '',
    broken: false,
  };
  let safeLink: string;
  try {
    safeLink = confineToDir(baseDir, linkPath);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return { ...base, broken: true, brokenReason: reason };
  }
  base.linkPath = safeLink;
  base.resolvedPath = safeLink;
  try {
    const lst = fs.lstatSync(safeLink);
    base.symlinked = lst.isSymbolicLink();
    const resolvedRaw = fs.realpathSync(safeLink);
    let resolved: string;
    try {
      resolved = confineToDir(baseDir, resolvedRaw);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return {
        ...base,
        broken: true,
        brokenReason: `Resolved snapshot is outside the archive directory: ${reason}`,
      };
    }
    const st = fs.statSync(resolved);
    return {
      ...base,
      resolvedPath: resolved,
      encrypted: filename.endsWith('.unas') || resolved.endsWith('.unas'),
      bytes: st.size,
      mtime: st.mtime.toISOString(),
    };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return { ...base, broken: true, brokenReason: `Could not read snapshot: ${reason}` };
  }
}

/** Runs under baseDir, newest folder first. Symlinks are resolved to the real tarball. */
export function listSnapshots(baseDir: string): SnapshotRun[] {
  if (!baseDir || !fs.existsSync(baseDir)) return [];
  const runs: SnapshotRun[] = [];
  for (const ent of fs.readdirSync(baseDir, { withFileTypes: true })) {
    if (!ent.isDirectory() || !parseDateFromRunDir(ent.name)) continue;
    const runDir = path.join(baseDir, ent.name);
    const repos: SnapshotFile[] = [];
    let names: string[] = [];
    try {
      names = fs.readdirSync(runDir);
    } catch {
      continue;
    }
    for (const name of names) {
      const described = describeSnapshotFile(baseDir, runDir, ent.name, name);
      if (described) repos.push(described);
    }
    repos.sort((a, b) => a.filename.localeCompare(b.filename));
    const dated = parseDateFromRunDir(ent.name);
    runs.push({
      runName: ent.name,
      runDir,
      archivedAt: dated ? dated.toISOString() : null,
      repos,
      orgProjects: findOrgProjectsFile(runDir),
    });
  }
  runs.sort((a, b) => runDirSortKey(b.runName) - runDirSortKey(a.runName));
  return runs;
}

export interface ResolvedSnapshot {
  owner: string;
  repo: string;
  filename: string;
  runName: string;
  runDir: string;
  linkPath: string;
  resolvedPath: string;
  encrypted: boolean;
  symlinked: boolean;
}

/** Resolve one snapshot, following a relative symlink, and refuse paths outside baseDir. */
export function resolveSnapshot(
  baseDir: string,
  runDirInput: string,
  filename: string,
): ResolvedSnapshot {
  if (!baseDir) throw new Error('Archive base dir is not configured');
  if (!filename || path.basename(filename) !== filename || filename.includes('..')) {
    throw new Error('Invalid snapshot filename');
  }
  const base = path.resolve(baseDir);
  let runDir: string;
  try {
    runDir = confineToDir(
      base,
      path.isAbsolute(runDirInput) ? runDirInput : path.resolve(base, runDirInput),
    );
  } catch {
    throw new Error('Run directory is outside the archive base directory');
  }
  const described = describeSnapshotFile(base, runDir, path.basename(runDir), filename);
  if (!described) throw new Error('Snapshot filename must look like owner__repo.tar.gz');
  if (!fs.existsSync(described.linkPath)) throw new Error('Snapshot not found');
  if (described.broken || !described.resolvedPath) {
    throw new Error('Snapshot symlink is broken or points outside the archive base directory');
  }
  return described;
}

/** Path of the org projects file in a run folder, confined to the archive base directory. */
export function resolveOrgProjectsPath(baseDir: string, runDirInput: string): string {
  if (!baseDir) throw new Error('Archive base dir is not configured');
  const base = path.resolve(baseDir);
  let runDir: string;
  try {
    runDir = confineToDir(
      base,
      path.isAbsolute(runDirInput) ? runDirInput : path.resolve(base, runDirInput),
    );
  } catch {
    throw new Error('Run directory is outside the archive base directory');
  }
  // confineToDir does not follow a symlink at the run folder itself, so
  // resolve it and check again before reading anything inside it.
  let realRunDir: string;
  try {
    realRunDir = fs.realpathSync(runDir);
  } catch {
    throw new Error('Run directory not found');
  }
  const rel = path.relative(realpathDir(base), realRunDir);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('Run directory is outside the archive base directory');
  }
  runDir = realRunDir;
  const name = findOrgProjectsFile(runDir);
  if (!name) throw new Error('This run has no org projects file');
  const file = path.join(runDir, name);
  if (fs.lstatSync(file).isSymbolicLink()) throw new Error('The org projects file is a symlink');
  return file;
}

// ---------------------------------------------------------------------------
// Restore targets
// ---------------------------------------------------------------------------

export type RestoreTokenSource =
  | 'request'
  | 'restore-target'
  | 'restore-token'
  | 'org-entry'
  | 'archive-token'
  | 'none';

export interface ResolvedRestoreToken {
  token: string;
  source: RestoreTokenSource;
}

/**
 * Pick the token that may push to `targetOwner`.
 * Per-target write token, then the global restore token, then an org entry's
 * archive token, then the global archive token. The permission check still
 * has to pass — a read-only archive token will fail that check clearly.
 */
export function resolveRestoreToken(
  config: ArchiveConfig,
  targetOwner: string,
  explicit?: string,
): ResolvedRestoreToken {
  if (explicit && explicit !== '***' && explicit.trim()) {
    return { token: explicit.trim(), source: 'request' };
  }
  const owner = targetOwner.toLowerCase();
  const target = (config.restoreTargets ?? []).find((t) => t.owner.toLowerCase() === owner);
  if (target?.token) return { token: target.token, source: 'restore-target' };
  if (config.restoreToken) return { token: config.restoreToken, source: 'restore-token' };
  const entry = config.entries.find(
    (e) => e.type === 'org' && e.owner.toLowerCase() === owner && e.token,
  );
  if (entry?.token) return { token: entry.token, source: 'org-entry' };
  if (config.githubToken) return { token: config.githubToken, source: 'archive-token' };
  return { token: '', source: 'none' };
}

export interface RestoreTargetOption {
  id: string;
  owner: string;
  ownerType: 'user' | 'org';
  enterprise: string | null;
  hasToken: boolean;
  source: 'restore-target' | 'org-entry';
}

/** Dropdown options: explicit restore targets, plus org archive entries not already listed. */
export function listRestoreTargetOptions(config: ArchiveConfig): RestoreTargetOption[] {
  const options: RestoreTargetOption[] = [];
  const seen = new Set<string>();
  for (const target of config.restoreTargets ?? []) {
    const key = target.owner.toLowerCase();
    if (!target.owner || seen.has(key)) continue;
    seen.add(key);
    options.push({
      id: target.id,
      owner: target.owner,
      ownerType: target.ownerType,
      enterprise: target.enterprise,
      hasToken: Boolean(target.token),
      source: 'restore-target',
    });
  }
  for (const entry of config.entries) {
    if (entry.type !== 'org') continue;
    const key = entry.owner.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    options.push({
      id: entry.id,
      owner: entry.owner,
      ownerType: 'org',
      enterprise: entry.enterprise ?? null,
      hasToken: Boolean(entry.token),
      source: 'org-entry',
    });
  }
  return options;
}

/** True when restore may use this owner: the snapshot owner, a restore target, or an org entry. */
export function isAllowedRestoreOwner(
  config: ArchiveConfig,
  sourceOwner: string,
  targetOwner: string,
): boolean {
  if (targetOwner.toLowerCase() === sourceOwner.toLowerCase()) return true;
  return listRestoreTargetOptions(config).some(
    (t) => t.owner.toLowerCase() === targetOwner.toLowerCase(),
  );
}

function normalizeEnterprise(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed ? trimmed.slice(0, 64) : null;
}

export function addRestoreTarget(input: {
  owner: string;
  ownerType: 'user' | 'org';
  token?: string;
  enterprise?: string | null;
}): RestoreTarget {
  const owner = input.owner?.trim();
  if (!owner || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(owner)) {
    throw new Error('owner must be a GitHub login (letters, numbers, hyphens)');
  }
  if (input.ownerType !== 'user' && input.ownerType !== 'org') {
    throw new Error('ownerType must be "user" or "org"');
  }
  const config = loadArchiveConfig();
  if ((config.restoreTargets ?? []).some((t) => t.owner.toLowerCase() === owner.toLowerCase())) {
    throw new Error(`A restore target for ${owner} already exists`);
  }
  const target: RestoreTarget = {
    id: crypto.randomUUID(),
    owner,
    ownerType: input.ownerType,
    token: input.token?.trim() && input.token !== '***' ? input.token.trim() : '',
    enterprise: normalizeEnterprise(input.enterprise),
  };
  config.restoreTargets = [...(config.restoreTargets ?? []), target];
  saveArchiveConfig(config);
  return { ...target, token: target.token ? '***' : '' };
}

export function updateRestoreTarget(
  id: string,
  patch: Partial<Pick<RestoreTarget, 'owner' | 'ownerType' | 'token' | 'enterprise'>>,
): RestoreTarget {
  const config = loadArchiveConfig();
  const targets = config.restoreTargets ?? [];
  const idx = targets.findIndex((t) => t.id === id);
  if (idx === -1) throw new Error('Restore target not found');
  const current = targets[idx];
  const next: RestoreTarget = { ...current };
  if (typeof patch.owner === 'string' && patch.owner.trim()) next.owner = patch.owner.trim();
  if (patch.ownerType === 'user' || patch.ownerType === 'org') next.ownerType = patch.ownerType;
  if (patch.token === '') next.token = '';
  else if (typeof patch.token === 'string' && patch.token !== '***')
    next.token = patch.token.trim();
  if (patch.enterprise !== undefined) next.enterprise = normalizeEnterprise(patch.enterprise);
  targets[idx] = next;
  config.restoreTargets = targets;
  saveArchiveConfig(config);
  return { ...next, token: next.token ? '***' : '' };
}

export function removeRestoreTarget(id: string): void {
  const config = loadArchiveConfig();
  const before = (config.restoreTargets ?? []).length;
  config.restoreTargets = (config.restoreTargets ?? []).filter((t) => t.id !== id);
  if (config.restoreTargets.length === before) throw new Error('Restore target not found');
  saveArchiveConfig(config);
}
