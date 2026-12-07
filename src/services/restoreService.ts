import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { decryptFile } from './encryptService';
import { metadataSibling, extractMetadataArchive } from './metadata/files';
import { restoreMetadata, MetadataRestoreReport } from './metadata/restore';
import { checkWorkflowPermission, workflowPushError } from './metadata/workflows';
import {
  createRepo,
  inspectRestoreTarget,
  setDefaultBranch,
  setRepoArchived,
  type RestoreTargetInspection,
} from './githubService';
import {
  appendRunRecord,
  endOperation,
  isAllowedRestoreOwner,
  loadArchiveConfig,
  markProgressDone,
  patchProgress,
  resolveRestoreToken,
  type ArchiveProgress,
  resolveSnapshot,
  startProgress,
  tryBeginOperation,
  type ArchiveConfig,
  type RestoreTokenSource,
} from './archiveService';
import { redactSecrets } from './redact';

/**
 * Explicit refspecs. `git push --mirror` is not used: GitHub rejects the
 * read-only `refs/pull/*` namespace, and `--mirror` deletes refs on the
 * target that are absent from the source. These refspecs never delete.
 */
export const RESTORE_REFSPECS = ['refs/heads/*:refs/heads/*', 'refs/tags/*:refs/tags/*'] as const;

export type RestoreBlockCode =
  | 'NO_TOKEN'
  | 'NO_ACCESS'
  | 'NO_PUSH'
  | 'NO_CREATE'
  | 'ARCHIVED'
  | 'NONEMPTY'
  | 'NO_PASSPHRASE'
  | 'BAD_SNAPSHOT'
  | 'NOT_CONFIGURED'
  | 'BUSY';

export class RestoreBlockedError extends Error {
  readonly code: RestoreBlockCode;
  readonly inspection?: RestoreTargetInspection;

  constructor(code: RestoreBlockCode, message: string, inspection?: RestoreTargetInspection) {
    super(message);
    this.name = 'RestoreBlockedError';
    this.code = code;
    this.inspection = inspection;
  }
}

export interface RestoreInput {
  runDir: string;
  filename: string;
  targetOwner: string;
  targetRepo: string;
  ownerType?: 'user' | 'org';
  createIfMissing?: boolean;
  /** Default true. Accepts the JSON field `private` via the route. */
  makePrivate?: boolean;
  /** Overwrite refs on a non-empty target. Never deletes refs. */
  force?: boolean;
  /** Unarchive the target first when GitHub reports it archived. */
  unarchive?: boolean;
  passphrase?: string;
  /** Optional one-off restore token. `***` keeps the configured token. */
  token?: string;
  /**
   * Metadata categories to restore after the git push. Absent means git data
   * only, which is what clients written before metadata existed send.
   */
  metadataCategories?: string[];
}

export interface RestoreInspectionView {
  exists: boolean;
  empty: boolean;
  archived: boolean;
  canPush: boolean;
  canCreate: boolean;
  canAdmin: boolean;
  permission: string | null;
  defaultBranch: string | null;
  tokenLogin: string;
  orgVisible: boolean | null;
}

export interface RestoreResult {
  dryRun: boolean;
  source: {
    owner: string;
    repo: string;
    filename: string;
    runName: string;
    encrypted: boolean;
    symlinked: boolean;
  };
  target: { owner: string; repo: string; ownerType: 'user' | 'org' };
  tokenSource: RestoreTokenSource;
  refs: string[];
  refspecs: string[];
  defaultBranch: string | null;
  force: boolean;
  /** Always false. Restore never prunes target refs. */
  wouldDeleteRefs: false;
  /** True when this run did not restore a metadata archive. */
  gitDataOnly: boolean;
  /** Per-category created, skipped, and failed counts. Null when metadata was not requested. */
  metadataReport: MetadataRestoreReport | null;
  blocked: boolean;
  blockCode: RestoreBlockCode | null;
  blockReason: string | null;
  inspection: RestoreInspectionView | null;
  warnings: string[];
  created: boolean;
  unarchived: boolean;
}

function runCommand(
  cmd: string,
  args: string[],
  secrets: Array<string | null | undefined>,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const out: string[] = [];
    proc.stdout.on('data', (d: Buffer) => out.push(d.toString()));
    proc.stderr.on('data', (d: Buffer) => out.push(d.toString()));
    proc.on('close', (code) => {
      const text = redactSecrets(out.join(''), secrets);
      if (code === 0) resolve(text);
      else reject(new Error(redactSecrets(`${cmd} exited ${code}: ${text}`, secrets)));
    });
    proc.on('error', (err) => {
      reject(new Error(redactSecrets(`Failed to spawn ${cmd}: ${err.message}`, secrets)));
    });
  });
}

function viewInspection(inspection: RestoreTargetInspection): RestoreInspectionView {
  return {
    exists: inspection.exists,
    empty: inspection.empty,
    archived: inspection.archived,
    canPush: inspection.canPush,
    canCreate: inspection.canCreate,
    canAdmin: inspection.canAdmin,
    permission: inspection.permission,
    defaultBranch: inspection.defaultBranch,
    tokenLogin: inspection.tokenLogin,
    orgVisible: inspection.orgVisible,
  };
}

function secretsOf(
  config: ArchiveConfig,
  token: string,
  passphrase: string,
): Array<string | null | undefined> {
  return [
    token,
    passphrase,
    config.githubToken,
    config.restoreToken,
    ...config.entries.map((e) => e.token ?? ''),
    ...(config.restoreTargets ?? []).map((t) => t.token),
  ];
}

interface Block {
  code: RestoreBlockCode;
  message: string;
}

/**
 * Decide whether a push is allowed. Archived is reported before non-empty so
 * the UI can offer unarchive first. Force never authorizes deleting refs.
 */
export function restoreBlockReason(
  inspection: RestoreTargetInspection,
  owner: string,
  repo: string,
  opts: { createIfMissing: boolean; force: boolean; unarchive: boolean; ownerType: 'user' | 'org' },
): Block | null {
  if (!inspection.exists) {
    if (!opts.createIfMissing) {
      return {
        code: 'NO_CREATE',
        message: `Target ${owner}/${repo} does not exist. Enable "create if missing", or create the repository first.`,
      };
    }
    if (opts.ownerType === 'org' && inspection.orgVisible === false) {
      return {
        code: 'NO_CREATE',
        message:
          `Token ${inspection.tokenLogin} cannot see organization ${owner}. ` +
          'Fine-grained tokens cover a single resource owner — set a per-target restore token for this org ' +
          '(Contents: write and Administration: write). Classic tokens need the repo scope and membership in the org.',
      };
    }
    if (!inspection.canCreate) {
      return {
        code: 'NO_CREATE',
        message:
          `Token ${inspection.tokenLogin} cannot create repositories in ${owner}. ` +
          'For an organization, Administration: write is required and the user must be allowed to create repositories. ' +
          'A classic token needs the repo scope.',
      };
    }
    return null;
  }

  if (inspection.archived && !opts.unarchive) {
    return {
      code: 'ARCHIVED',
      message:
        `${owner}/${repo} exists but is archived on GitHub. Confirm unarchive to restore into it. ` +
        'git-unas will not unarchive a repository unless you ask it to.',
    };
  }
  if (inspection.archived && opts.unarchive && !inspection.canAdmin) {
    return {
      code: 'NO_ACCESS',
      message: `Token cannot unarchive ${owner}/${repo}. Administration: write (repository admin) is required.`,
    };
  }
  if (!inspection.canPush) {
    return {
      code: 'NO_PUSH',
      message:
        `Token ${inspection.tokenLogin} cannot push to ${owner}/${repo} ` +
        `(permission: ${inspection.permission ?? 'none'}). Contents: write is required.`,
    };
  }
  if (!inspection.empty && !opts.force) {
    return {
      code: 'NONEMPTY',
      message:
        `${owner}/${repo} is not empty` +
        (inspection.defaultBranch ? ` (default branch ${inspection.defaultBranch})` : '') +
        '. Refusing to push. Force/overwrite replaces branches and tags that exist in both places. ' +
        'It does not delete refs that exist only on the target.',
    };
  }
  return null;
}

function assertRepoName(name: string): void {
  if (!name || name.length > 100 || !/^[A-Za-z0-9._-]+$/.test(name) || name.includes('..')) {
    throw new RestoreBlockedError(
      'BAD_SNAPSHOT',
      'Target repo name must contain only letters, numbers, dots, underscores, and hyphens',
    );
  }
}

function ownerTypeFor(
  config: ArchiveConfig,
  owner: string,
  requested?: 'user' | 'org',
): 'user' | 'org' {
  if (requested === 'user' || requested === 'org') return requested;
  const target = (config.restoreTargets ?? []).find(
    (t) => t.owner.toLowerCase() === owner.toLowerCase(),
  );
  if (target) return target.ownerType;
  const entry = config.entries.find(
    (e) => e.type === 'org' && e.owner.toLowerCase() === owner.toLowerCase(),
  );
  if (entry) return 'org';
  return 'org';
}

async function materialize(
  resolvedPath: string,
  encrypted: boolean,
  passphrase: string,
  workDir: string,
  repoName: string,
  secrets: Array<string | null | undefined>,
): Promise<string> {
  let tarPath = resolvedPath;
  if (encrypted) {
    // Decrypt a copy under the temp dir so the passphrase routine never
    // receives the caller-supplied archive path.
    const sealed = path.join(workDir, 'sealed.unas');
    fs.copyFileSync(resolvedPath, sealed);
    tarPath = path.join(workDir, 'archive.tar.gz');
    try {
      await decryptFile({ source: sealed, destination: tarPath, passphrase });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new RestoreBlockedError(
        'NO_PASSPHRASE',
        redactSecrets(`Could not decrypt snapshot: ${message}`, secrets),
      );
    }
  }
  const extractDir = path.join(workDir, 'extract');
  fs.mkdirSync(extractDir, { recursive: true });
  await runCommand('tar', ['-xf', tarPath, '-C', extractDir], secrets);
  const names = fs.readdirSync(extractDir);
  const preferred = `${repoName}.git`;
  // Prefer the mirror this archive was built from. AppleDouble files such as
  // `._repo.git` also end in `.git` and must not be chosen instead.
  const gitName = names.includes(preferred)
    ? preferred
    : names.find((name) => name.endsWith('.git') && !name.startsWith('._'));
  if (!gitName) {
    throw new RestoreBlockedError(
      'BAD_SNAPSHOT',
      'Snapshot does not contain a git mirror directory',
    );
  }
  const gitDir = path.join(extractDir, gitName);
  if (!fs.statSync(gitDir).isDirectory()) {
    throw new RestoreBlockedError('BAD_SNAPSHOT', 'Snapshot git mirror is not a directory');
  }
  return gitDir;
}

async function readRefs(
  gitDir: string,
  secrets: Array<string | null | undefined>,
): Promise<{ refs: string[]; head: string | null; headNote: string | null }> {
  const listed = await runCommand(
    'git',
    ['-C', gitDir, 'for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/tags'],
    secrets,
  );
  const refs = listed
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('refs/heads/') || line.startsWith('refs/tags/'));
  let head: string | null = null;
  let headNote: string | null = null;
  try {
    const symbolic = (
      await runCommand('git', ['-C', gitDir, 'symbolic-ref', '--short', 'HEAD'], secrets)
    ).trim();
    // Git forbids `..` and a leading `-` in a branch name. Anything else from
    // symbolic-ref --short is a real branch, including names with slashes.
    if (symbolic && !symbolic.includes('..') && !symbolic.startsWith('-')) head = symbolic;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const detached = /not a symbolic ref/i.test(message);
    head = null;
    if (!detached) {
      headNote = `Could not read the snapshot HEAD, so the default branch will be left unchanged: ${message}`;
    }
  }
  return { refs, head, headNote };
}

function emptyResult(
  partial: Omit<
    RestoreResult,
    'wouldDeleteRefs' | 'gitDataOnly' | 'metadataReport' | 'warnings'
  > & {
    warnings?: string[];
  },
): RestoreResult {
  return {
    ...partial,
    warnings: partial.warnings ?? [],
    wouldDeleteRefs: false,
    gitDataOnly: true,
    metadataReport: null,
  };
}

/**
 * Preview (dry-run) or perform a restore.
 * Dry-run decrypts and lists refs, then deletes the temp dir. It does not create,
 * unarchive, or push.
 */
export async function runRestore(input: RestoreInput, dryRun: boolean): Promise<RestoreResult> {
  const config = loadArchiveConfig();
  if (!config.baseDir) {
    throw new RestoreBlockedError('NOT_CONFIGURED', 'Archive base dir is not configured');
  }

  const targetOwner = input.targetOwner?.trim();
  const targetRepo = input.targetRepo?.trim();
  if (!targetOwner) throw new RestoreBlockedError('BAD_SNAPSHOT', 'Target owner is required');
  if (!targetRepo) throw new RestoreBlockedError('BAD_SNAPSHOT', 'Target repo name is required');
  assertRepoName(targetRepo);

  let snapshot;
  try {
    snapshot = resolveSnapshot(config.baseDir, input.runDir, input.filename);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new RestoreBlockedError('BAD_SNAPSHOT', message);
  }

  if (!isAllowedRestoreOwner(config, snapshot.owner, targetOwner)) {
    throw new RestoreBlockedError(
      'NO_ACCESS',
      `Target owner ${targetOwner} is not configured. Add it as a restore target (or as an org archive entry) before restoring into it. ` +
        'The original owner is always allowed. The repo name can still be changed.',
    );
  }

  const ownerType = ownerTypeFor(config, targetOwner, input.ownerType);
  const resolvedToken = resolveRestoreToken(config, targetOwner, input.token);
  if (!resolvedToken.token) {
    throw new RestoreBlockedError(
      'NO_TOKEN',
      'No restore token is configured. Set a restore token, or a per-target token with Contents: write and Administration: write.',
    );
  }

  const passphrase =
    input.passphrase && input.passphrase !== '***' ? input.passphrase : config.passphrase;
  if (snapshot.encrypted && !passphrase) {
    throw new RestoreBlockedError(
      'NO_PASSPHRASE',
      'This snapshot is encrypted. Enter the archive passphrase, or save one in GitHub Archive settings.',
    );
  }

  const secrets = secretsOf(config, resolvedToken.token, passphrase);

  // Preview only reads a snapshot and asks GitHub what it would do. It does not
  // take the archive lock or overwrite the live progress row.
  if (!dryRun && !tryBeginOperation('restore')) {
    throw new RestoreBlockedError('BUSY', 'An archive or restore is already running');
  }

  let workDir = '';
  const label = `restore ${snapshot.owner}/${snapshot.repo} → ${targetOwner}/${targetRepo}`;
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  const note = (patch: Partial<ArchiveProgress>) => {
    if (!dryRun) patchProgress(patch);
  };
  if (!dryRun) {
    startProgress('restore', label, 1, 'restore');
    note({ phase: 'inspect', currentRepo: snapshot.filename });
  }

  try {
    let inspection: RestoreTargetInspection;
    try {
      inspection = await inspectRestoreTarget(
        resolvedToken.token,
        targetOwner,
        targetRepo,
        ownerType,
      );
    } catch (err) {
      const message = redactSecrets(err instanceof Error ? err.message : String(err), secrets);
      throw new RestoreBlockedError('NO_ACCESS', message);
    }

    const createIfMissing = input.createIfMissing !== false;
    const force = input.force === true;
    const unarchive = input.unarchive === true;
    const block = restoreBlockReason(inspection, targetOwner, targetRepo, {
      createIfMissing,
      force,
      unarchive,
      ownerType,
    });

    // A real restore stops before decrypt/extract/push when the target is unsafe.
    // Preview still extracts so it can list the refs that would be pushed.
    if (!dryRun && block) {
      throw new RestoreBlockedError(block.code, block.message, inspection);
    }

    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-unas-restore-'));
    note({ phase: snapshot.encrypted ? 'decrypt' : 'extract' });
    const gitDir = await materialize(
      snapshot.resolvedPath,
      snapshot.encrypted,
      passphrase,
      workDir,
      snapshot.repo,
      secrets,
    );
    note({ phase: 'refs' });
    const { refs, head, headNote } = await readRefs(gitDir, secrets);
    const warnings: string[] = headNote ? [headNote] : [];
    const workflow = await checkWorkflowPermission(gitDir, inspection.oauthScopes, (cmd, args) =>
      runCommand(cmd, args, secrets),
    );
    if (workflow.block) throw new RestoreBlockedError('NO_PUSH', workflow.block);
    if (workflow.warning) warnings.push(workflow.warning);

    const base: RestoreResult = emptyResult({
      dryRun,
      source: {
        owner: snapshot.owner,
        repo: snapshot.repo,
        filename: snapshot.filename,
        runName: snapshot.runName,
        encrypted: snapshot.encrypted,
        symlinked: snapshot.symlinked,
      },
      target: { owner: targetOwner, repo: targetRepo, ownerType },
      tokenSource: resolvedToken.source,
      refs,
      refspecs: [...RESTORE_REFSPECS],
      defaultBranch: head,
      force,
      blocked: block !== null,
      blockCode: block?.code ?? null,
      blockReason: block?.message ?? null,
      inspection: viewInspection(inspection),
      warnings,
      created: false,
      unarchived: false,
    });

    if (dryRun) {
      note({ phase: block ? 'blocked' : 'done', current: 1 });
      return { ...base, warnings };
    }

    let created = false;
    let unarchived = false;

    if (inspection.archived && unarchive) {
      note({ phase: 'unarchive' });
      try {
        await setRepoArchived(resolvedToken.token, targetOwner, targetRepo, false);
        unarchived = true;
      } catch (err) {
        const message = redactSecrets(err instanceof Error ? err.message : String(err), secrets);
        throw new RestoreBlockedError(
          'NO_ACCESS',
          `Could not unarchive ${targetOwner}/${targetRepo}: ${message}`,
        );
      }
    }

    if (!inspection.exists) {
      note({ phase: 'create' });
      try {
        await createRepo(resolvedToken.token, {
          owner: targetOwner,
          repo: targetRepo,
          ownerType,
          makePrivate: input.makePrivate !== false,
        });
        created = true;
      } catch (err) {
        const message = redactSecrets(err instanceof Error ? err.message : String(err), secrets);
        throw new RestoreBlockedError(
          'NO_CREATE',
          `Cannot create ${targetOwner}/${targetRepo}. ${message}`,
        );
      }
    }

    note({ phase: 'push', currentRepo: `${refs.length} refs` });
    const pushArgs = ['-C', gitDir, 'push'];
    if (force) pushArgs.push('--force');
    // `--` keeps refspecs from being parsed as flags. No --mirror and no --prune:
    // those would delete refs that exist only on the target.
    pushArgs.push(
      '--',
      remoteUrl(resolvedToken.token, targetOwner, targetRepo),
      ...RESTORE_REFSPECS,
    );
    try {
      await runCommand('git', pushArgs, secrets);
    } catch (err) {
      const message = redactSecrets(err instanceof Error ? err.message : String(err), secrets);
      const explained = workflowPushError(message);
      if (explained) throw new RestoreBlockedError('NO_PUSH', explained);
      throw err;
    }

    if (head) {
      note({ phase: 'default-branch', currentRepo: head });
      try {
        await setDefaultBranch(resolvedToken.token, targetOwner, targetRepo, head);
      } catch (err) {
        const message = redactSecrets(err instanceof Error ? err.message : String(err), secrets);
        warnings.push(`Pushed refs, but could not set the default branch to ${head}: ${message}`);
      }
    } else if (
      !warnings.some((warning) => warning.startsWith('Could not read the snapshot HEAD'))
    ) {
      warnings.push(
        'Pushed refs, but the snapshot HEAD is detached so the default branch was left unchanged.',
      );
    }

    let metadataReport: MetadataRestoreReport | null = null;
    const selectedMeta = Array.isArray(input.metadataCategories) ? input.metadataCategories : [];
    if (selectedMeta.length > 0) {
      note({ phase: 'metadata' });
      const metaPath = metadataSibling(snapshot.resolvedPath);
      if (!metaPath) {
        warnings.push(
          'No metadata archive was stored with this snapshot, so only git data was restored.',
        );
      } else {
        try {
          const metaDir = path.join(workDir, 'meta');
          await extractMetadataArchive(metaPath, metaDir, passphrase, secrets);
          const branches = new Set(
            refs
              .filter((ref) => ref.startsWith('refs/heads/'))
              .map((ref) => ref.slice('refs/heads/'.length)),
          );
          metadataReport = await restoreMetadata({
            token: resolvedToken.token,
            owner: targetOwner,
            repo: targetRepo,
            metaDir: path.join(metaDir, 'tree'),
            categories: selectedMeta,
            branches,
          });
          for (const [name, row] of Object.entries(metadataReport.categories)) {
            if (row.failed > 0) {
              warnings.push(
                `${name}: ${row.failed} failed, ${row.created} created, ${row.skipped} skipped`,
              );
            }
          }
        } catch (err) {
          const message = redactSecrets(err instanceof Error ? err.message : String(err), secrets);
          warnings.push(`Git refs were pushed, but metadata restore failed: ${message}`);
        }
      }
    }

    let historyWarning: string | null = null;
    try {
      appendRunRecord({
        entryId: 'restore',
        label,
        runDir: snapshot.linkPath,
        startedAt,
        completedAt: new Date().toISOString(),
        durationMs: Date.now() - startedMs,
        total: 1,
        succeeded: 1,
        skipped: 0,
        errors: warnings.length ? 1 : 0,
        errorRepos: warnings,
        status: warnings.length ? 'partial' : 'ok',
        kind: 'restore',
      });
    } catch (err) {
      const message = redactSecrets(err instanceof Error ? err.message : String(err), secrets);
      historyWarning = `Refs were pushed, but the restore could not be saved to run history: ${message}`;
    }
    const reported = historyWarning ? [...warnings, historyWarning] : warnings;
    note({ phase: 'done', current: 1 });
    return {
      ...base,
      warnings: reported,
      created,
      unarchived,
      metadataReport,
      gitDataOnly: metadataReport === null,
    };
  } catch (err) {
    const message = redactSecrets(err instanceof Error ? err.message : String(err), secrets);
    console.error(`[git-unas] restore ${label} failed: ${message}`);
    if (!dryRun) {
      try {
        appendRunRecord({
          entryId: 'restore',
          label,
          runDir: snapshot.linkPath,
          startedAt,
          completedAt: new Date().toISOString(),
          durationMs: Date.now() - startedMs,
          total: 1,
          succeeded: 0,
          skipped: 0,
          errors: 1,
          errorRepos: [message],
          status: 'failed',
          kind: 'restore',
        });
      } catch {
        // The restore outcome is the error above. A history write must not replace it.
      }
      note({ phase: 'error', errors: 1, current: 1 });
    }
    if (err instanceof RestoreBlockedError) {
      throw new RestoreBlockedError(err.code, message, err.inspection);
    }
    throw new Error(message);
  } finally {
    if (workDir) fs.rmSync(workDir, { recursive: true, force: true });
    if (!dryRun) {
      markProgressDone();
      endOperation();
    }
  }
}

function remoteUrl(token: string, owner: string, repo: string): string {
  return `https://x-access-token:${token}@github.com/${owner}/${repo}.git`;
}

export function previewRestore(input: RestoreInput): Promise<RestoreResult> {
  return runRestore(input, true);
}

export function executeRestore(input: RestoreInput): Promise<RestoreResult> {
  return runRestore(input, false);
}
