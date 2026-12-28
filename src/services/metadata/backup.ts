import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import type { ReadableStream } from 'stream/web';
import { GithubApiError } from '../githubService';
import { redactSecrets } from '../redact';
import { makeWorkDir, moveIntoPlace } from '../workDir';
import { encryptFile } from '../encryptService';
import { githubAuthArgs, githubAuthSecret, githubUrl } from '../gitAuth';
import { ghJson, ghListAll, ghListWrapped, isMissingAccess } from './githubClient';
import { CategoryResult, MetadataCategory, MetadataManifest, enabledCategories } from './types';
import { backupProjects } from './projects';
import { backupEnvironments } from './environments';
import { backupDiscussions } from './discussions';

function gitUnasVersion(): string {
  try {
    const raw = fs.readFileSync(path.join(__dirname, '../../../package.json'), 'utf8');
    const parsed = JSON.parse(raw) as { version?: string };
    return parsed.version || 'unknown';
  } catch {
    return 'unknown';
  }
}

export interface LfsResult {
  status: 'ok' | 'skipped';
  reason?: string;
}

function run(cmd: string, args: string[], secrets: string[]): Promise<string> {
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
    proc.on('error', (err) =>
      reject(new Error(redactSecrets(`Failed to spawn ${cmd}: ${err.message}`, secrets))),
    );
  });
}

function skipped(reason: string): CategoryResult {
  return { status: 'skipped', reason };
}

function ok(count?: number): CategoryResult {
  return count === undefined ? { status: 'ok' } : { status: 'ok', count };
}

async function captureCategory(
  categories: Record<string, CategoryResult>,
  name: MetadataCategory,
  enabled: Set<MetadataCategory>,
  fn: () => Promise<CategoryResult>,
): Promise<void> {
  if (!enabled.has(name)) {
    categories[name] = skipped('disabled for this archive entry');
    return;
  }
  try {
    categories[name] = await fn();
  } catch (err) {
    if (isDiskError(err)) throw err;
    const reason = err instanceof Error ? err.message : String(err);
    if (isMissingAccess(err) || err instanceof GithubApiError) {
      console.error(`[git-unas] metadata ${name} skipped: ${reason.slice(0, 300)}`);
      categories[name] = skipped(reason.slice(0, 300));
      return;
    }
    console.error(`[git-unas] metadata ${name} skipped: ${reason.slice(0, 300)}`);
    categories[name] = skipped(reason.slice(0, 300));
  }
}

function writeJson(dir: string, name: string, value: unknown): void {
  fs.writeFileSync(path.join(dir, name), JSON.stringify(value, null, 2));
}

const ATTACHMENT_RE =
  /https:\/\/(?:github\.com\/user-attachments\/assets|private-user-images\.githubusercontent\.com)\/[^\s)"']+/g;

function attachmentUrls(...texts: unknown[]): string[] {
  const found = new Set<string>();
  for (const text of texts) {
    if (typeof text !== 'string') continue;
    for (const match of text.match(ATTACHMENT_RE) ?? []) found.add(match);
  }
  return [...found];
}

async function downloadAttachments(
  token: string,
  destDir: string,
  number: number,
  urls: string[],
): Promise<{ url: string; file: string }[]> {
  const saved: { url: string; file: string }[] = [];
  let index = 0;
  for (const url of urls) {
    index++;
    const base =
      path.basename(url.split('?')[0] || 'file').replace(/[^A-Za-z0-9._-]/g, '_') || 'file';
    const file = `${number}/${index}-${base}`;
    try {
      await downloadFile(token, url, path.join(destDir, 'issue-assets', file));
      saved.push({ url, file });
    } catch (err) {
      if (isDiskError(err)) throw err;
      console.error(
        `[git-unas] issue attachment skipped: ${err instanceof Error ? err.message.slice(0, 200) : err}`,
      );
    }
  }
  return saved;
}

async function downloadFile(token: string, url: string, dest: string): Promise<void> {
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/octet-stream',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  });
  if (!res.ok) throw new GithubApiError(url, res.status, res.statusText, await res.text());
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  // Stream to disk: release assets can be 2 GB each, more than the device can hold in memory.
  if (!res.body) fs.writeFileSync(dest, '');
  else await pipeline(Readable.fromWeb(res.body as ReadableStream), fs.createWriteStream(dest));
}

/** A full or failing disk ends the whole archive. It is not a missing permission to skip over. */
function isDiskError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOSPC' || code === 'EDQUOT' || code === 'EIO' || code === 'EROFS';
}

export async function captureRepoMetadata(options: {
  token: string;
  owner: string;
  repo: string;
  destDir: string;
  enabled?: Record<string, boolean> | null;
  lfs?: LfsResult;
  /** Leave out projects this owner holds. Org runs save them once in the org projects file. */
  skipProjectsOwnedBy?: string;
}): Promise<MetadataManifest> {
  const { token, owner, repo, destDir } = options;
  const enabled = enabledCategories(options.enabled);
  const categories: Record<string, CategoryResult> = {};
  const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

  await captureCategory(categories, 'settings', enabled, async () => {
    const { data } = await ghJson<Record<string, unknown>>(token, base);
    let topics: string[] = [];
    try {
      const topicRes = await ghJson<{ names: string[] }>(token, `${base}/topics`);
      topics = topicRes.data.names ?? [];
    } catch (err) {
      if (!isMissingAccess(err)) throw err;
    }
    writeJson(destDir, 'settings.json', {
      description: data.description ?? null,
      homepage: data.homepage ?? null,
      topics,
      default_branch: data.default_branch ?? null,
      visibility: data.visibility ?? (data.private ? 'private' : 'public'),
      private: data.private === true,
      is_template: data.is_template === true,
      has_issues: data.has_issues === true,
      has_wiki: data.has_wiki === true,
      has_projects: data.has_projects === true,
      allow_merge_commit: data.allow_merge_commit === true,
      allow_squash_merge: data.allow_squash_merge === true,
      allow_rebase_merge: data.allow_rebase_merge === true,
      delete_branch_on_merge: data.delete_branch_on_merge === true,
      allow_auto_merge: data.allow_auto_merge === true,
      squash_merge_commit_title: data.squash_merge_commit_title ?? null,
      squash_merge_commit_message: data.squash_merge_commit_message ?? null,
      merge_commit_title: data.merge_commit_title ?? null,
      merge_commit_message: data.merge_commit_message ?? null,
    });
    return ok(1);
  });

  await captureCategory(categories, 'labels', enabled, async () => {
    const labels = await ghListAll(token, `${base}/labels`);
    writeJson(destDir, 'labels.json', labels);
    return ok(labels.length);
  });

  await captureCategory(categories, 'milestones', enabled, async () => {
    const milestones = await ghListAll(token, `${base}/milestones?state=all`);
    writeJson(destDir, 'milestones.json', milestones);
    return ok(milestones.length);
  });

  await captureCategory(categories, 'issues', enabled, async () => {
    const all = await ghListAll<Record<string, unknown>>(
      token,
      `${base}/issues?state=all&filter=all`,
    );
    const issues = all.filter((item) => !item.pull_request);
    const detailed = [];
    for (const issue of issues) {
      const number = Number(issue.number);
      let comments: unknown[] = [];
      let subIssues: unknown[] = [];
      try {
        comments = await ghListAll(token, `${base}/issues/${number}/comments`);
      } catch (err) {
        if (!isMissingAccess(err)) throw err;
      }
      try {
        subIssues = await ghListAll(token, `${base}/issues/${number}/sub_issues`);
      } catch (err) {
        if (!isMissingAccess(err)) throw err;
      }
      const commentBodies = comments.map((comment) =>
        comment && typeof comment === 'object' ? (comment as { body?: unknown }).body : '',
      );
      const downloaded = await downloadAttachments(
        token,
        destDir,
        number,
        attachmentUrls(issue.body, ...commentBodies),
      );
      detailed.push({ ...issue, comments, sub_issues: subIssues, downloaded_assets: downloaded });
    }
    writeJson(destDir, 'issues.json', detailed);
    return ok(detailed.length);
  });

  await captureCategory(categories, 'pullRequests', enabled, async () => {
    const pulls = await ghListAll<Record<string, unknown>>(token, `${base}/pulls?state=all`);
    const detailed = [];
    for (const pull of pulls) {
      const number = Number(pull.number);
      const load = async (suffix: string) => {
        try {
          return await ghListAll(token, `${base}/pulls/${number}/${suffix}`);
        } catch (err) {
          if (isMissingAccess(err)) return [];
          throw err;
        }
      };
      detailed.push({
        ...pull,
        review_comments: await load('comments'),
        reviews: await load('reviews'),
        commits: await load('commits'),
        issue_comments: await ghListAll(token, `${base}/issues/${number}/comments`).catch(() => []),
      });
    }
    writeJson(destDir, 'pulls.json', detailed);
    return ok(detailed.length);
  });

  await captureCategory(categories, 'releases', enabled, async () => {
    const releases = await ghListAll<Record<string, unknown>>(token, `${base}/releases`);
    const assetDir = path.join(destDir, 'release-assets');
    fs.mkdirSync(assetDir, { recursive: true });
    for (const release of releases) {
      const assets = Array.isArray(release.assets)
        ? (release.assets as Record<string, unknown>[])
        : [];
      const saved: { name: string; file: string }[] = [];
      for (const asset of assets) {
        const name = String(asset.name || asset.id || 'asset');
        const url = String(asset.url || '');
        if (!url) continue;
        const file = `${release.id}-${name}`.replace(/[^A-Za-z0-9._-]/g, '_');
        try {
          await downloadFile(token, url, path.join(assetDir, file));
          saved.push({ name, file });
        } catch (err) {
          if (isDiskError(err)) throw err;
          if (!isMissingAccess(err)) {
            console.error(
              `[git-unas] release asset skipped: ${err instanceof Error ? err.message : err}`,
            );
          }
        }
      }
      release.downloaded_assets = saved;
    }
    writeJson(destDir, 'releases.json', releases);
    return ok(releases.length);
  });

  await captureCategory(categories, 'branchProtection', enabled, async () => {
    const { data: repo } = await ghJson<{ default_branch?: string }>(token, base);
    const branch = repo.default_branch || 'main';
    let protection: unknown = null;
    try {
      const res = await ghJson(token, `${base}/branches/${encodeURIComponent(branch)}/protection`);
      protection = res.data;
    } catch (err) {
      if (!isMissingAccess(err)) throw err;
    }
    let rulesets: unknown[] = [];
    try {
      rulesets = await ghListAll(token, `${base}/rulesets`);
    } catch (err) {
      if (!isMissingAccess(err)) throw err;
    }
    writeJson(destDir, 'branch-protection.json', { branch, protection, rulesets });
    return ok(1);
  });

  await captureCategory(categories, 'webhooks', enabled, async () => {
    const hooks = await ghListAll<Record<string, unknown>>(token, `${base}/hooks`);
    for (const hook of hooks) {
      const config = hook.config as Record<string, unknown> | undefined;
      if (config) delete config.secret;
    }
    writeJson(destDir, 'webhooks.json', hooks);
    return ok(hooks.length);
  });

  await captureCategory(categories, 'deployKeys', enabled, async () => {
    const keys = await ghListAll(token, `${base}/keys`);
    writeJson(destDir, 'deploy-keys.json', keys);
    return ok(keys.length);
  });

  await captureCategory(categories, 'collaborators', enabled, async () => {
    const people = await ghListAll(token, `${base}/collaborators?affiliation=direct`);
    writeJson(destDir, 'collaborators.json', people);
    return ok(people.length);
  });

  await captureCategory(categories, 'teams', enabled, async () => {
    const teams = await ghListAll(token, `${base}/teams`);
    writeJson(destDir, 'teams.json', teams);
    return ok(teams.length);
  });

  await captureCategory(categories, 'projects', enabled, async () => {
    const projects = await backupProjects(
      token,
      owner,
      repo,
      undefined,
      options.skipProjectsOwnedBy,
    );
    writeJson(destDir, 'projects.json', projects);
    return ok(projects.length);
  });

  await captureCategory(categories, 'dependabot', enabled, async () => {
    let alerts: unknown[] = [];
    try {
      alerts = await ghListAll(token, `${base}/dependabot/alerts?state=open`);
    } catch (err) {
      if (!isMissingAccess(err)) throw err;
    }
    writeJson(destDir, 'dependabot.json', { alerts });
    return ok(alerts.length);
  });

  await captureCategory(categories, 'actions', enabled, async () => {
    const workflows = await ghListWrapped(token, `${base}/actions/workflows`, 'workflows').catch(
      (err) => {
        if (isMissingAccess(err)) return [];
        throw err;
      },
    );
    const secretRows = await ghListWrapped<{ name: string }>(
      token,
      `${base}/actions/secrets`,
      'secrets',
    ).catch((err) => {
      if (isMissingAccess(err)) return [];
      throw err;
    });
    const variables = await ghListWrapped(token, `${base}/actions/variables`, 'variables').catch(
      (err) => {
        if (isMissingAccess(err)) return [];
        throw err;
      },
    );
    writeJson(destDir, 'actions.json', {
      workflows,
      secretNames: secretRows.map((secret) => secret.name),
      variables,
    });
    return ok(Array.isArray(workflows) ? workflows.length : 0);
  });

  await captureCategory(categories, 'environments', enabled, async () => {
    const envs = await backupEnvironments(token, base);
    writeJson(destDir, 'environments.json', envs);
    return ok(envs.length);
  });

  await captureCategory(categories, 'discussions', enabled, async () => {
    const saved = await backupDiscussions(token, owner, repo);
    if (!saved.enabled) return skipped('discussions are not enabled on this repository');
    writeJson(destDir, 'discussions.json', saved);
    return ok(saved.discussions.length);
  });

  await captureCategory(categories, 'wiki', enabled, async () => {
    const wikiDir = path.join(destDir, 'wiki.git');
    try {
      await run(
        'git',
        [
          ...githubAuthArgs(token),
          'clone',
          '--mirror',
          '--',
          githubUrl(owner, repo, '.wiki.git'),
          wikiDir,
        ],
        [token, githubAuthSecret(token)],
      );
      return ok(1);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/not found|404|disabled|does not exist|exit(ed)? 128/i.test(message)) {
        return skipped('repository has no wiki');
      }
      return skipped(message.slice(0, 300));
    }
  });

  await captureCategory(categories, 'lfs', enabled, async () => {
    if (!options.lfs) return skipped('LFS is fetched into the git mirror during clone');
    if (options.lfs.status === 'ok') return ok();
    return skipped(options.lfs.reason || 'git-lfs was not used');
  });

  const manifest: MetadataManifest = {
    gitUnasVersion: gitUnasVersion(),
    timestamp: new Date().toISOString(),
    owner,
    repo,
    categories,
  };
  writeJson(destDir, 'manifest.json', manifest);
  return manifest;
}

export async function writeMetadataArchive(options: {
  token: string;
  owner: string;
  repo: string;
  runDir: string;
  /** Archive base directory; work files go on its volume. */
  baseDir?: string;
  enabled?: Record<string, boolean> | null;
  lfs?: LfsResult;
  encrypt?: boolean;
  passphrase?: string;
  skipProjectsOwnedBy?: string;
}): Promise<string | null> {
  if (process.env.GIT_UNAS_SKIP_METADATA === '1') return null;
  const work = makeWorkDir(options.baseDir, 'meta');
  const secrets = [options.token, options.passphrase || ''];
  try {
    const tree = path.join(work, 'tree');
    fs.mkdirSync(tree);
    await captureRepoMetadata({
      token: options.token,
      owner: options.owner,
      repo: options.repo,
      destDir: tree,
      enabled: options.enabled,
      lfs: options.lfs,
      skipProjectsOwnedBy: options.skipProjectsOwnedBy,
    });
    const tarName = `${options.owner}__${options.repo}.meta.tar.gz`;
    // Built in the work folder, so an interrupted run leaves nothing unencrypted in the archive.
    const tarPath = path.join(work, tarName);
    await run('tar', ['-czf', tarPath, '-C', tree, '.'], secrets);
    if (options.encrypt && options.passphrase) {
      const encPath = path.join(options.runDir, `${tarName}.unas`);
      await encryptFile({ source: tarPath, destination: encPath, passphrase: options.passphrase });
      return encPath;
    }
    return moveIntoPlace(tarPath, path.join(options.runDir, tarName));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(redactSecrets(message, secrets));
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}
