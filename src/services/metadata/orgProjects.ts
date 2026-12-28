import fs from 'fs';
import path from 'path';
import { decryptFile, encryptFile } from '../encryptService';
import { redactSecrets } from '../redact';
import { makeWorkDir } from '../workDir';
import { ghGraphql, SleepFn, throttleWrite } from './githubClient';
import {
  backupOrgProjects,
  ContentResolver,
  ownerNodeId,
  repositoryIdLookup,
  restoreProjects,
  SavedProject,
} from './projects';
import type { CategoryReport } from './restore';

/**
 * Organization projects, saved once per org run as
 * `<org>.org-projects.json` (or `.json.unas` when the archive is encrypted)
 * in the run folder, next to the repository tarballs.
 *
 * A project can hold items from many repositories, so it is restored once,
 * after the repositories: items are matched by repository name and issue or
 * pull-request number in the target owner, and checked by title.
 */

export interface OrgProjectsFile {
  gitUnasVersion: string;
  owner: string;
  timestamp: string;
  status: 'ok' | 'skipped';
  reason?: string;
  projects: SavedProject[];
}

const ORG_PROJECTS_RE = /^(.+)\.org-projects\.json(\.unas)?$/;

export function orgProjectsFilename(owner: string, encrypted: boolean): string {
  return `${owner}.org-projects.json${encrypted ? '.unas' : ''}`;
}

/** The org projects file in a run folder, if there is one. */
export function findOrgProjectsFile(runDir: string): string | null {
  let names: string[] = [];
  try {
    names = fs.readdirSync(runDir);
  } catch {
    return null;
  }
  const name = names.find((n) => ORG_PROJECTS_RE.test(n));
  return name ?? null;
}

function gitUnasVersion(): string {
  try {
    const raw = fs.readFileSync(path.join(__dirname, '../../../package.json'), 'utf8');
    return (JSON.parse(raw) as { version?: string }).version || 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * Back up every project the org owns into the run folder. A failure (for
 * example a token without read:project) is written into the file as
 * `status: "skipped"` with GitHub's reason, so the run folder shows why.
 */
export async function writeOrgProjectsFile(options: {
  token: string;
  owner: string;
  runDir: string;
  encrypt?: boolean;
  passphrase?: string;
  sleep?: SleepFn;
}): Promise<{ path: string; status: 'ok' | 'skipped'; count: number; reason?: string }> {
  const secrets = [options.token, options.passphrase || ''];
  const file: OrgProjectsFile = {
    gitUnasVersion: gitUnasVersion(),
    owner: options.owner,
    timestamp: new Date().toISOString(),
    status: 'ok',
    projects: [],
  };
  try {
    file.projects = await backupOrgProjects(options.token, options.owner, options.sleep);
  } catch (err) {
    file.status = 'skipped';
    file.reason = redactSecrets(err instanceof Error ? err.message : String(err), secrets).slice(
      0,
      500,
    );
    console.error(`[git-unas] org projects ${options.owner} skipped: ${file.reason}`);
  }
  const encrypted = !!(options.encrypt && options.passphrase);
  const plain = path.join(options.runDir, orgProjectsFilename(options.owner, false));
  fs.writeFileSync(plain, JSON.stringify(file, null, 2));
  let out = plain;
  if (encrypted) {
    out = path.join(options.runDir, orgProjectsFilename(options.owner, true));
    await encryptFile({ source: plain, destination: out, passphrase: options.passphrase! });
    fs.unlinkSync(plain);
  }
  return { path: out, status: file.status, count: file.projects.length, reason: file.reason };
}

export async function readOrgProjectsFile(
  filePath: string,
  passphrase: string | undefined,
  baseDir?: string,
): Promise<OrgProjectsFile> {
  if (!filePath.endsWith('.unas')) {
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as OrgProjectsFile;
  }
  if (!passphrase)
    throw new Error('The org projects file is encrypted and no passphrase is available');
  const work = makeWorkDir(baseDir, 'orgproj');
  try {
    const sealed = path.join(work, 'sealed.unas');
    const plain = path.join(work, 'projects.json');
    fs.copyFileSync(filePath, sealed);
    await decryptFile({ source: sealed, destination: plain, passphrase });
    return JSON.parse(fs.readFileSync(plain, 'utf8')) as OrgProjectsFile;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

/** Where a saved `owner/name` lands in the target: the org's own repos move to the target owner. */
export function targetRepoFor(saved: string, sourceOwner: string, targetOwner: string): string {
  const [owner, name] = saved.split('/');
  if (owner && name && owner.toLowerCase() === sourceOwner.toLowerCase()) {
    return `${targetOwner}/${name}`;
  }
  return saved;
}

/** True when a restored issue's title is the saved one, including the `[PR #n]` form used for closed pull requests. */
export function titleMatches(live: string, saved: string, number: number): boolean {
  const a = live.trim();
  const b = saved.trim();
  return a === b || a === `[PR #${number}] ${b}`.trim();
}

function orgContentResolver(
  token: string,
  sourceOwner: string,
  targetOwner: string,
  repoId: (nameWithOwner: string) => Promise<string | null>,
  sleep?: SleepFn,
): ContentResolver {
  return async (content) => {
    const target = targetRepoFor(content.repo, sourceOwner, targetOwner);
    // The org's own repositories were restored, so their numbers are only
    // trusted when the title matches. Repositories of other owners are the
    // originals and are used as they are.
    const restored = content.repo.split('/')[0].toLowerCase() === sourceOwner.toLowerCase();
    if (!(await repoId(target))) return { skip: `repository ${target} not found in the target` };
    const [owner, name] = target.split('/');
    let found: { id?: string; title?: string } | null = null;
    try {
      const data: {
        repository?: { issueOrPullRequest?: { id?: string; title?: string } | null } | null;
      } = await ghGraphql(
        token,
        `query($o:String!,$n:String!,$num:Int!){ repository(owner:$o,name:$n){
          issueOrPullRequest(number:$num){ ... on Issue{ id title } ... on PullRequest{ id title } }
        } }`,
        { o: owner, n: name, num: content.number },
        sleep,
      );
      found = data.repository?.issueOrPullRequest ?? null;
    } catch {
      found = null;
    }
    if (!found?.id)
      return { skip: 'issue or pull request number not found in the restored repository' };
    if (restored && !titleMatches(found.title ?? '', content.title, content.number)) {
      return {
        skip: 'restored numbers do not match the backup (the title at that number differs)',
      };
    }
    return { id: found.id };
  };
}

export interface OrgProjectsPreview {
  owner: string;
  timestamp: string;
  status: 'ok' | 'skipped';
  reason?: string;
  targetOwner: string;
  projects: {
    title: string;
    closed: boolean;
    items: number;
    drafts: number;
    fields: number;
    views: number;
    statusUpdates: number;
    linkedRepos: string[];
  }[];
  /** Repositories items or links point at, in the target, and whether each exists. */
  repositories: { name: string; exists: boolean }[];
}

export async function previewOrgProjectsRestore(options: {
  token: string;
  file: OrgProjectsFile;
  targetOwner: string;
  sleep?: SleepFn;
}): Promise<OrgProjectsPreview> {
  const { file, targetOwner } = options;
  const repoId = repositoryIdLookup(options.token, options.sleep);
  const names = new Set<string>();
  for (const project of file.projects) {
    for (const repo of project.linkedRepos ?? []) {
      names.add(targetRepoFor(repo, file.owner, targetOwner));
    }
    for (const item of project.items) {
      if (item.content && item.content.kind !== 'DraftIssue') {
        names.add(targetRepoFor(item.content.repo, file.owner, targetOwner));
      }
    }
  }
  const repositories = [];
  for (const name of [...names].sort()) {
    repositories.push({ name, exists: !!(await repoId(name)) });
  }
  return {
    owner: file.owner,
    timestamp: file.timestamp,
    status: file.status,
    reason: file.reason,
    targetOwner,
    projects: file.projects.map((p) => ({
      title: p.title,
      closed: p.closed,
      items: p.items.length,
      drafts: p.items.filter((i) => i.content?.kind === 'DraftIssue').length,
      fields: p.fields.length,
      views: (p.views ?? []).length,
      statusUpdates: (p.statusUpdates ?? []).length,
      linkedRepos: (p.linkedRepos ?? []).map((r) => targetRepoFor(r, file.owner, targetOwner)),
    })),
    repositories,
  };
}

export async function restoreOrgProjects(options: {
  token: string;
  file: OrgProjectsFile;
  targetOwner: string;
  sleep?: SleepFn;
}): Promise<CategoryReport> {
  const { token, file, targetOwner, sleep } = options;
  const report: CategoryReport = { created: 0, skipped: 0, failed: 0, notes: [] };
  if (file.status !== 'ok') {
    report.skipped++;
    report.notes.push(`The backup holds no projects: ${file.reason || 'skipped at backup time'}`);
    return report;
  }
  if (file.projects.length === 0) {
    report.notes.push('The organization had no projects when this run was taken.');
    return report;
  }
  const ownerId = await ownerNodeId(token, targetOwner, sleep);
  if (!ownerId) throw new Error(`Owner ${targetOwner} was not found or the token cannot see it`);
  const repoId = repositoryIdLookup(token, sleep);
  const write = async (fn: () => Promise<void>): Promise<boolean> => {
    await throttleWrite(sleep);
    try {
      await fn();
      report.created++;
      return true;
    } catch (err) {
      report.failed++;
      if (report.notes.length < 40) {
        report.notes.push((err instanceof Error ? err.message : String(err)).slice(0, 300));
      }
      return false;
    }
  };
  const createdProjects = await restoreProjects(
    {
      token,
      ownerId,
      repositoryId: (saved) => repoId(targetRepoFor(saved, file.owner, targetOwner)),
      resolveContent: orgContentResolver(token, file.owner, targetOwner, repoId, sleep),
      sleep,
      write,
      note: (text) => report.notes.push(text),
    },
    file.projects,
  );
  report.notes.unshift(
    `Projects created: ${createdProjects} of ${file.projects.length}. The created count below includes every successful write (fields, items, values, views).`,
  );
  report.notes.push(
    'Each project was recreated once under the target owner. Restore the repositories first so items can be matched by number and title.',
  );
  return report;
}
