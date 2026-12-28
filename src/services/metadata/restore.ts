import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { redactSecrets } from '../redact';
import { githubAuthArgs, githubAuthSecret, githubUrl } from '../gitAuth';
import { ghJson, SleepFn, throttleWrite } from './githubClient';
import { planNumberedRestore } from './restorePlan';
import { NumberedBackupItem } from './types';
import { ownerNodeId, repositoryIdLookup, restoreProjects, SavedProject } from './projects';
import { restoreEnvironments, SavedEnvironment } from './environments';
import { SavedDiscussions } from './discussions';

export interface CategoryReport {
  created: number;
  skipped: number;
  failed: number;
  notes: string[];
}

export interface MetadataRestoreReport {
  categories: Record<string, CategoryReport>;
}

function blank(): CategoryReport {
  return { created: 0, skipped: 0, failed: 0, notes: [] };
}

function ensure(report: MetadataRestoreReport, name: string): CategoryReport {
  if (!report.categories[name]) report.categories[name] = blank();
  return report.categories[name];
}

function noteOf(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.slice(0, 300);
}

function readJson<T>(dir: string, name: string): T | null {
  const file = path.join(dir, name);
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
}

/**
 * Items of a saved array, one at a time. A busy repository's pulls.json is
 * hundreds of MB, close to the longest string Node can hold. Backups from
 * before v1.4.6 are indented rather than one item per line and are read whole.
 */
export function* readJsonItems(dir: string, name: string): Generator<Record<string, unknown>> {
  const file = path.join(dir, name);
  if (!fs.existsSync(file)) return;
  const fd = fs.openSync(file, 'r');
  try {
    const start = Buffer.alloc(3);
    fs.readSync(fd, start, 0, 3, 0);
    if (start.toString() !== '[\n{') {
      yield* readJson<Record<string, unknown>[]>(dir, name) ?? [];
      return;
    }
    const parse = (parts: Buffer[]): Record<string, unknown> | null => {
      const line = Buffer.concat(parts).toString('utf8').replace(/,$/, '');
      return line === '[' || line === ']' || line === '' ? null : JSON.parse(line);
    };
    let pending: Buffer[] = [];
    for (;;) {
      const chunk = Buffer.alloc(1024 * 1024);
      const size = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (size === 0) break;
      let from = 0;
      for (;;) {
        const end = chunk.subarray(0, size).indexOf(10, from);
        if (end === -1) break;
        const item = parse([...pending, chunk.subarray(from, end)]);
        pending = [];
        from = end + 1;
        if (item) yield item;
      }
      if (from < size) pending.push(chunk.subarray(from, size));
    }
    if (Buffer.concat(pending).toString('utf8').trim() !== ']') {
      throw new Error(`${name} in the backup is cut short`);
    }
  } finally {
    fs.closeSync(fd);
  }
}

function loginOf(value: unknown): string {
  if (!value || typeof value !== 'object') return '';
  const login = (value as { login?: unknown }).login;
  return typeof login === 'string' ? login : '';
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function commentsOf(value: unknown): { user: string; createdAt: string; body: string }[] {
  if (!Array.isArray(value)) return [];
  return value.map((entry) => {
    const row = asRecord(entry);
    return {
      user: loginOf(row.user),
      createdAt: typeof row.created_at === 'string' ? row.created_at : '',
      body: typeof row.body === 'string' ? row.body : '',
    };
  });
}

export function numberedFromBackup(dir: string): NumberedBackupItem[] {
  const items: NumberedBackupItem[] = [];
  for (const issue of readJsonItems(dir, 'issues.json')) {
    const number = Number(issue.number);
    if (!Number.isInteger(number)) continue;
    items.push({
      kind: 'issue',
      number,
      state: String(issue.state || 'open'),
      title: String(issue.title || ''),
      body: typeof issue.body === 'string' ? issue.body : '',
      user: loginOf(issue.user),
      createdAt: typeof issue.created_at === 'string' ? issue.created_at : '',
      closedAt: typeof issue.closed_at === 'string' ? issue.closed_at : null,
      comments: commentsOf(issue.comments),
    });
  }
  for (const pull of readJsonItems(dir, 'pulls.json')) {
    const number = Number(pull.number);
    if (!Number.isInteger(number)) continue;
    const head = asRecord(pull.head);
    const base = asRecord(pull.base);
    const additions = Number(pull.additions || 0);
    const deletions = Number(pull.deletions || 0);
    const changed = Number(pull.changed_files || 0);
    const reviewComments = commentsOf(pull.review_comments);
    const reviews = commentsOf(pull.reviews);
    items.push({
      kind: 'pull',
      number,
      state: String(pull.state || 'closed'),
      title: String(pull.title || ''),
      body: typeof pull.body === 'string' ? pull.body : '',
      user: loginOf(pull.user),
      createdAt: typeof pull.created_at === 'string' ? pull.created_at : '',
      merged: pull.merged === true || typeof pull.merged_at === 'string',
      headRef: typeof head.ref === 'string' ? head.ref : undefined,
      baseRef: typeof base.ref === 'string' ? base.ref : undefined,
      headSha: typeof head.sha === 'string' ? head.sha : undefined,
      baseSha: typeof base.sha === 'string' ? base.sha : undefined,
      htmlUrl: typeof pull.html_url === 'string' ? pull.html_url : undefined,
      diffStat: `+${additions} -${deletions} across ${changed} files`,
      comments: [...commentsOf(pull.issue_comments), ...reviewComments, ...reviews],
    });
  }
  return items;
}

function runGit(args: string[], secrets: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn('git', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const out: string[] = [];
    proc.stdout.on('data', (d: Buffer) => out.push(d.toString()));
    proc.stderr.on('data', (d: Buffer) => out.push(d.toString()));
    proc.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(redactSecrets(out.join(''), secrets).slice(0, 300)));
    });
    proc.on('error', (err) => reject(err));
  });
}

export async function restoreMetadata(options: {
  token: string;
  owner: string;
  repo: string;
  metaDir: string;
  categories: string[];
  branches: Set<string>;
  sleep?: SleepFn;
}): Promise<MetadataRestoreReport> {
  const { token, owner, repo, metaDir, branches } = options;
  const selected = new Set(options.categories);
  const sleep = options.sleep;
  const report: MetadataRestoreReport = { categories: {} };
  const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const want = (name: string) => selected.has(name);

  async function write(category: string, fn: () => Promise<void>): Promise<boolean> {
    const row = ensure(report, category);
    await throttleWrite(sleep);
    try {
      await fn();
      row.created++;
      return true;
    } catch (err) {
      const message = noteOf(err);
      if (/already exists|422/i.test(message)) {
        row.skipped++;
      } else {
        row.failed++;
      }
      if (row.notes.length < 8) row.notes.push(message);
      return false;
    }
  }

  if (want('settings')) {
    const settings = readJson<Record<string, unknown>>(metaDir, 'settings.json');
    if (!settings) {
      ensure(report, 'settings').skipped++;
      ensure(report, 'settings').notes.push('settings.json was not in the metadata archive');
    } else {
      await write('settings', async () => {
        await ghJson(token, base, {
          method: 'PATCH',
          body: JSON.stringify({
            description: settings.description,
            homepage: settings.homepage,
            has_issues: settings.has_issues,
            has_wiki: settings.has_wiki,
            has_projects: settings.has_projects,
            is_template: settings.is_template,
            allow_merge_commit: settings.allow_merge_commit,
            allow_squash_merge: settings.allow_squash_merge,
            allow_rebase_merge: settings.allow_rebase_merge,
            delete_branch_on_merge: settings.delete_branch_on_merge,
            allow_auto_merge: settings.allow_auto_merge,
            squash_merge_commit_title: settings.squash_merge_commit_title,
            squash_merge_commit_message: settings.squash_merge_commit_message,
            merge_commit_title: settings.merge_commit_title,
            merge_commit_message: settings.merge_commit_message,
          }),
        });
      });
      const topics = Array.isArray(settings.topics)
        ? settings.topics.filter((t) => typeof t === 'string')
        : [];
      await write('settings', async () => {
        await ghJson(token, `${base}/topics`, {
          method: 'PUT',
          body: JSON.stringify({ names: topics }),
        });
      });
      ensure(report, 'settings').notes.push(
        'Visibility was left as the restore created it. Original authorship and timestamps cannot be restored.',
      );
    }
  }

  const labelNames = new Set<string>();
  if (want('labels')) {
    const labels = readJson<Record<string, unknown>[]>(metaDir, 'labels.json') ?? [];
    for (const label of labels) {
      const name = String(label.name || '');
      if (!name) continue;
      labelNames.add(name);
      await write('labels', async () => {
        await ghJson(token, `${base}/labels`, {
          method: 'POST',
          body: JSON.stringify({
            name,
            color: label.color || 'ededed',
            description: label.description || '',
          }),
        });
      });
    }
  }

  const milestoneByTitle = new Map<string, number>();
  if (want('milestones')) {
    const milestones = readJson<Record<string, unknown>[]>(metaDir, 'milestones.json') ?? [];
    for (const milestone of milestones) {
      const title = String(milestone.title || '');
      if (!title) continue;
      await write('milestones', async () => {
        const created = await ghJson<{ number?: number }>(token, `${base}/milestones`, {
          method: 'POST',
          body: JSON.stringify({
            title,
            state: milestone.state === 'closed' ? 'closed' : 'open',
            description: milestone.description || '',
            due_on: milestone.due_on || undefined,
          }),
        });
        if (created.data.number) milestoneByTitle.set(title, created.data.number);
      });
    }
  }

  if (want('wiki')) {
    const wikiDir = path.join(metaDir, 'wiki.git');
    if (!fs.existsSync(wikiDir)) {
      ensure(report, 'wiki').skipped++;
      ensure(report, 'wiki').notes.push('No wiki was stored with this snapshot');
    } else {
      await write('wiki', async () => {
        await runGit(
          [
            ...githubAuthArgs(token),
            '-C',
            wikiDir,
            'push',
            '--',
            githubUrl(owner, repo, '.wiki.git'),
            'refs/heads/*:refs/heads/*',
            'refs/tags/*:refs/tags/*',
          ],
          [token, githubAuthSecret(token)],
        );
      });
    }
  }

  if (want('releases')) {
    const releases = readJson<Record<string, unknown>[]>(metaDir, 'releases.json') ?? [];
    for (const release of releases) {
      await write('releases', async () => {
        const created = await ghJson<{ id?: number }>(token, `${base}/releases`, {
          method: 'POST',
          body: JSON.stringify({
            tag_name: release.tag_name,
            name: release.name,
            body: release.body || '',
            draft: release.draft === true,
            prerelease: release.prerelease === true,
            make_latest: release.make_latest === false ? 'false' : undefined,
            target_commitish: release.target_commitish,
          }),
        });
        const releaseId = created.data.id;
        const saved = Array.isArray(release.downloaded_assets)
          ? (release.downloaded_assets as { name?: string; file?: string }[])
          : [];
        if (!releaseId) return;
        for (const asset of saved) {
          if (!asset.file || !asset.name) continue;
          const filePath = path.join(metaDir, 'release-assets', asset.file);
          if (!fs.existsSync(filePath)) continue;
          const upload = `https://uploads.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/${releaseId}/assets?name=${encodeURIComponent(asset.name)}`;
          const res = await fetch(upload, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/octet-stream',
              Accept: 'application/vnd.github+json',
            },
            // File-backed, so a 2 GB asset is not read into memory.
            body: await fs.openAsBlob(filePath),
          });
          if (!res.ok) {
            throw new Error(`Release asset ${asset.name} upload failed (${res.status})`);
          }
        }
      });
    }
  }

  /** Source issue or pull-request number → node id of what this restore created. */
  const nodeIdByNumber = new Map<number, string>();

  if (want('issues') || want('pullRequests')) {
    const items = numberedFromBackup(metaDir).filter((item) => {
      if (item.kind === 'issue') return want('issues');
      return want('pullRequests');
    });
    const savedDiscussions = readJson<SavedDiscussions>(metaDir, 'discussions.json');
    const discussionTitles = new Map<number, string>(
      (savedDiscussions?.discussions ?? []).map((d) => [d.number, d.title]),
    );
    const plan = planNumberedRestore(items, branches, discussionTitles);
    const highest = items.reduce((max, item) => Math.max(max, item.number), 0);
    if (highest - items.length > 500) {
      ensure(report, 'issues').notes.push(
        'More than 500 issue numbers were missing, so placeholders were not inserted and GitHub numbers will not match the backup.',
      );
    }
    // Only the fields used below. The full rows can be hundreds of MB.
    const rawIssues: { number: unknown; sub_issues: unknown }[] = [];
    const rawByNumber = new Map<number, { labels: unknown; milestone: unknown }>();
    for (const row of readJsonItems(metaDir, 'issues.json')) {
      rawIssues.push({ number: row.number, sub_issues: row.sub_issues });
      rawByNumber.set(Number(row.number), { labels: row.labels, milestone: row.milestone });
    }
    for (const row of readJsonItems(metaDir, 'pulls.json')) {
      rawByNumber.set(Number(row.number), { labels: row.labels, milestone: row.milestone });
    }
    const newIdByNumber = new Map<number, number>();
    const pullNumbers = new Set(
      items.filter((item) => item.kind === 'pull').map((item) => item.number),
    );

    for (const step of plan) {
      const category =
        step.action === 'pull' || pullNumbers.has(step.sourceNumber) ? 'pullRequests' : 'issues';
      if (step.action === 'placeholder' && !want('issues')) {
        ensure(report, 'issues').notes.push(
          `Placeholder for #${step.sourceNumber} was not created because issues were not selected, so later numbers may not match.`,
        );
        continue;
      }
      let createdNumber: number | undefined;
      const ok = await write(category, async () => {
        if (step.action === 'pull' && step.headRef && step.baseRef) {
          const created = await ghJson<{ number?: number; node_id?: string }>(
            token,
            `${base}/pulls`,
            {
              method: 'POST',
              body: JSON.stringify({
                title: step.title,
                body: step.body,
                head: step.headRef,
                base: step.baseRef,
              }),
            },
          );
          createdNumber = created.data.number;
          if (created.data.node_id) nodeIdByNumber.set(step.sourceNumber, created.data.node_id);
          return;
        }
        const raw = rawByNumber.get(step.sourceNumber);
        const labels = Array.isArray(raw?.labels)
          ? (raw.labels as { name?: string }[])
              .map((label) => label.name)
              .filter((name): name is string => !!name && labelNames.has(name))
          : [];
        const milestoneTitle =
          raw?.milestone && typeof raw.milestone === 'object'
            ? String((raw.milestone as { title?: string }).title || '')
            : '';
        const created = await ghJson<{ number?: number; id?: number; node_id?: string }>(
          token,
          `${base}/issues`,
          {
            method: 'POST',
            body: JSON.stringify({
              title: step.title,
              body: step.body,
              labels: step.action === 'placeholder' ? [] : labels,
              milestone: milestoneTitle ? milestoneByTitle.get(milestoneTitle) : undefined,
            }),
          },
        );
        createdNumber = created.data.number;
        if (created.data.node_id && step.action !== 'placeholder') {
          nodeIdByNumber.set(step.sourceNumber, created.data.node_id);
        }
        if (created.data.id) newIdByNumber.set(step.sourceNumber, created.data.id);
        if (step.close && created.data.number) {
          await ghJson(token, `${base}/issues/${created.data.number}`, {
            method: 'PATCH',
            body: JSON.stringify({ state: 'closed', state_reason: 'completed' }),
          });
        }
      });
      if (!ok || !createdNumber) continue;
      const source = items.find((item) => item.number === step.sourceNumber);
      for (const comment of source?.comments ?? []) {
        const prefix = comment.user
          ? `> Originally by @${comment.user} on ${comment.createdAt || 'an unknown date'}.\n\n`
          : '';
        await write(category, async () => {
          await ghJson(token, `${base}/issues/${createdNumber}/comments`, {
            method: 'POST',
            body: JSON.stringify({ body: `${prefix}${comment.body || ''}`.trim() }),
          });
        });
      }
    }

    if (want('issues')) {
      for (const issue of rawIssues) {
        const parent = Number(issue.number);
        const parentId = newIdByNumber.get(parent);
        const subs = Array.isArray(issue.sub_issues) ? issue.sub_issues : [];
        for (const sub of subs) {
          const subNumber = Number(asRecord(sub).number);
          const subId = newIdByNumber.get(subNumber);
          if (!parentId || !subId) continue;
          await write('issues', async () => {
            await ghJson(token, `${base}/issues/${parent}/sub_issues`, {
              method: 'POST',
              body: JSON.stringify({ sub_issue_id: subId }),
            });
          });
        }
      }
      ensure(report, 'issues').notes.push(
        'Issue and pull-request numbers match the backup only when the target had no issues yet. ' +
          'Authors and timestamps are GitHub\'s, with an "Originally by" header. ' +
          'Downloaded issue attachments are kept in the archive; GitHub does not provide a way to reattach them, so the original links remain in the body.',
      );
    }
  }

  if (want('branchProtection')) {
    const saved = readJson<{ branch?: string; protection?: unknown; rulesets?: unknown[] }>(
      metaDir,
      'branch-protection.json',
    );
    if (!saved?.protection) {
      ensure(report, 'branchProtection').skipped++;
      ensure(report, 'branchProtection').notes.push(
        'No branch protection was readable in the backup',
      );
    } else {
      await write('branchProtection', async () => {
        const branch = saved.branch || 'main';
        await ghJson(token, `${base}/branches/${encodeURIComponent(branch)}/protection`, {
          method: 'PUT',
          body: JSON.stringify(saved.protection),
        });
      });
    }
    for (const ruleset of saved?.rulesets ?? []) {
      await write('branchProtection', async () => {
        await ghJson(token, `${base}/rulesets`, {
          method: 'POST',
          body: JSON.stringify(ruleset),
        });
      });
    }
  }

  if (want('webhooks')) {
    const hooks = readJson<Record<string, unknown>[]>(metaDir, 'webhooks.json') ?? [];
    for (const hook of hooks) {
      const config = asRecord(hook.config);
      delete config.secret;
      await write('webhooks', async () => {
        await ghJson(token, `${base}/hooks`, {
          method: 'POST',
          body: JSON.stringify({
            name: hook.name || 'web',
            active: false,
            events: hook.events || ['push'],
            config,
          }),
        });
      });
    }
    if (hooks.length) {
      ensure(report, 'webhooks').notes.push(
        'Webhooks were created inactive. GitHub never returns webhook secrets, so each secret must be entered again before the hook is enabled.',
      );
    }
  }

  if (want('deployKeys')) {
    const keys = readJson<Record<string, unknown>[]>(metaDir, 'deploy-keys.json') ?? [];
    for (const key of keys) {
      if (typeof key.key !== 'string') continue;
      await write('deployKeys', async () => {
        await ghJson(token, `${base}/keys`, {
          method: 'POST',
          body: JSON.stringify({
            title: key.title || 'restored deploy key',
            key: key.key,
            read_only: key.read_only !== false,
          }),
        });
      });
    }
  }

  if (want('collaborators')) {
    const people = readJson<Record<string, unknown>[]>(metaDir, 'collaborators.json') ?? [];
    for (const person of people) {
      const login = loginOf(person) || String(person.login || '');
      if (!login) continue;
      const role = asRecord(person).role_name;
      await write('collaborators', async () => {
        await ghJson(token, `${base}/collaborators/${encodeURIComponent(login)}`, {
          method: 'PUT',
          body: JSON.stringify({ permission: typeof role === 'string' ? role : 'push' }),
        });
      });
    }
  }

  if (want('teams')) {
    const teams = readJson<Record<string, unknown>[]>(metaDir, 'teams.json') ?? [];
    for (const team of teams) {
      const slug = String(team.slug || '');
      if (!slug) continue;
      await write('teams', async () => {
        await ghJson(
          token,
          `/orgs/${encodeURIComponent(owner)}/teams/${encodeURIComponent(slug)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
          {
            method: 'PUT',
            body: JSON.stringify({ permission: team.permission || 'push' }),
          },
        );
      });
    }
  }

  if (want('projects')) {
    const projects = readJson<SavedProject[]>(metaDir, 'projects.json') ?? [];
    const manifest = readJson<{ owner?: string; repo?: string }>(metaDir, 'manifest.json');
    const sourceRepo = `${manifest?.owner || owner}/${manifest?.repo || repo}`.toLowerCase();
    if (projects.length === 0) {
      ensure(report, 'projects').skipped++;
      ensure(report, 'projects').notes.push('No Projects v2 were linked to this repository');
    } else if (projects.some((p) => !Array.isArray(p.items))) {
      ensure(report, 'projects').skipped++;
      ensure(report, 'projects').notes.push(
        'This snapshot predates full Projects backup (v1.4.2) and holds only project ids. Nothing was recreated.',
      );
    } else {
      if (!want('issues') || !want('pullRequests')) {
        ensure(report, 'projects').notes.push(
          'Issues or pull requests were not selected, so project items that point at them were not added.',
        );
      }
      try {
        const ownerId = await ownerNodeId(token, owner, sleep);
        if (!ownerId) throw new Error(`Owner ${owner} was not found for Projects v2`);
        const repoId = repositoryIdLookup(token, sleep);
        const target = `${owner}/${repo}`;
        await restoreProjects(
          {
            token,
            ownerId,
            repositoryId: (saved) => repoId(saved.toLowerCase() === sourceRepo ? target : saved),
            resolveContent: async (content) => {
              if (content.repo.toLowerCase() !== sourceRepo) {
                return {
                  skip: 'it belongs to another repository (org projects are restored from the org run)',
                };
              }
              const id = nodeIdByNumber.get(content.number);
              return id
                ? { id }
                : { skip: 'no restored issue or pull request for it (not selected or failed)' };
            },
            sleep,
            write: (fn) => write('projects', fn),
            note: (text) => ensure(report, 'projects').notes.push(text),
          },
          projects,
        );
      } catch (err) {
        ensure(report, 'projects').failed++;
        ensure(report, 'projects').notes.push(noteOf(err));
      }
      ensure(report, 'projects').notes.push(
        'Projects are recreated under the repository owner and linked to the repository. A classic token needs the project scope. Organization-wide projects are restored separately from the org run.',
      );
    }
  }

  if (want('environments')) {
    const envs = readJson<SavedEnvironment[]>(metaDir, 'environments.json') ?? [];
    if (envs.length === 0) {
      ensure(report, 'environments').skipped++;
      ensure(report, 'environments').notes.push('No environments were stored with this snapshot');
    } else {
      await restoreEnvironments(
        {
          token,
          base,
          sleep,
          write: (fn) => write('environments', fn),
          note: (text) => ensure(report, 'environments').notes.push(text),
        },
        envs,
      );
    }
  }

  if (want('discussions')) {
    const saved = readJson<SavedDiscussions>(metaDir, 'discussions.json');
    ensure(report, 'discussions').skipped += saved?.discussions.length ?? 0;
    ensure(report, 'discussions').notes.push(
      saved?.discussions.length
        ? `${saved.discussions.length} discussion(s) are kept in discussions.json in the metadata archive and are not recreated. Their numbers were filled with closed placeholder issues so later issue numbers still match.`
        : 'No discussions were stored with this snapshot',
    );
  }

  if (want('actions')) {
    const actions = readJson<{
      secretNames?: string[];
      variables?: { name?: string; value?: string }[];
    }>(metaDir, 'actions.json');
    const secrets = actions?.secretNames ?? [];
    if (secrets.length) {
      const row = ensure(report, 'actions');
      row.skipped += secrets.length;
      row.notes.push(
        `Actions secret values are not readable and were not restored (${secrets.join(', ')}). Recreate them in GitHub.`,
      );
    }
    for (const variable of actions?.variables ?? []) {
      if (!variable.name) continue;
      await write('actions', async () => {
        await ghJson(token, `${base}/actions/variables`, {
          method: 'POST',
          body: JSON.stringify({ name: variable.name, value: variable.value ?? '' }),
        });
      });
    }
  }

  if (want('dependabot')) {
    ensure(report, 'dependabot').skipped++;
    ensure(report, 'dependabot').notes.push(
      'Dependabot alerts are generated by GitHub from the dependency graph and are not imported.',
    );
  }

  if (want('lfs')) {
    ensure(report, 'lfs').skipped++;
    ensure(report, 'lfs').notes.push(
      'LFS objects are fetched into the git mirror at backup time and travel with the git push. There is no separate LFS restore step.',
    );
  }

  return report;
}
