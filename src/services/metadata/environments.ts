import { ghJson, ghListWrapped, isMissingAccess, SleepFn } from './githubClient';

/**
 * Deployment environments: protection rules, deployment branch policies,
 * variables, and secret names. GitHub never returns secret values, so only
 * the names are kept and the restore report lists them.
 */

export interface SavedEnvironment {
  name: string;
  waitTimer: number;
  preventSelfReview: boolean;
  reviewers: { type: 'User' | 'Team'; id: number; login: string }[];
  deploymentBranchPolicy: { protected_branches: boolean; custom_branch_policies: boolean } | null;
  branchPolicies: { name: string; type: string }[];
  variables: { name: string; value: string }[];
  secretNames: string[];
  /** Parts the token could not read at backup time (403 or 404), so the restore can say so. */
  unreadable?: string[];
}

type Raw = Record<string, unknown>;

function rec(value: unknown): Raw {
  return value && typeof value === 'object' ? (value as Raw) : {};
}

async function optional<T>(
  what: string,
  unreadable: string[],
  load: () => Promise<T[]>,
): Promise<T[]> {
  try {
    return await load();
  } catch (err) {
    if (!isMissingAccess(err)) throw err;
    unreadable.push(what);
    return [];
  }
}

export async function backupEnvironments(
  token: string,
  base: string,
  sleep?: SleepFn,
): Promise<SavedEnvironment[]> {
  const envs = await ghListWrapped<Raw>(token, `${base}/environments`, 'environments', sleep);
  const saved: SavedEnvironment[] = [];
  for (const env of envs) {
    const name = typeof env.name === 'string' ? env.name : '';
    if (!name) continue;
    const envBase = `${base}/environments/${encodeURIComponent(name)}`;
    const unreadable: string[] = [];
    const rules = Array.isArray(env.protection_rules) ? env.protection_rules.map(rec) : [];
    let waitTimer = 0;
    let preventSelfReview = false;
    const reviewers: SavedEnvironment['reviewers'] = [];
    for (const rule of rules) {
      if (rule.type === 'wait_timer') waitTimer = Number(rule.wait_timer) || 0;
      if (rule.type === 'required_reviewers') {
        preventSelfReview = rule.prevent_self_review === true;
        for (const r of Array.isArray(rule.reviewers) ? rule.reviewers.map(rec) : []) {
          const who = rec(r.reviewer);
          const type = r.type === 'Team' ? 'Team' : 'User';
          const id = Number(who.id);
          if (!id) continue;
          reviewers.push({ type, id, login: String(who.login || who.slug || '') });
        }
      }
    }
    const policyRaw = env.deployment_branch_policy;
    const policy = policyRaw
      ? {
          protected_branches: rec(policyRaw).protected_branches === true,
          custom_branch_policies: rec(policyRaw).custom_branch_policies === true,
        }
      : null;
    const branchPolicies = policy?.custom_branch_policies
      ? (
          await optional('deployment branch policies', unreadable, () =>
            ghListWrapped<Raw>(
              token,
              `${envBase}/deployment-branch-policies`,
              'branch_policies',
              sleep,
            ),
          )
        ).map((p) => ({ name: String(p.name || ''), type: String(p.type || 'branch') }))
      : [];
    const variables = (
      await optional('variables', unreadable, () =>
        ghListWrapped<Raw>(token, `${envBase}/variables`, 'variables', sleep),
      )
    ).map((v) => ({ name: String(v.name || ''), value: String(v.value ?? '') }));
    const secretNames = (
      await optional('secret names', unreadable, () =>
        ghListWrapped<Raw>(token, `${envBase}/secrets`, 'secrets', sleep),
      )
    ).map((s) => String(s.name || ''));
    saved.push({
      name,
      waitTimer,
      preventSelfReview,
      reviewers,
      deploymentBranchPolicy: policy,
      branchPolicies: branchPolicies.filter((p) => p.name),
      variables: variables.filter((v) => v.name),
      secretNames: secretNames.filter(Boolean),
      ...(unreadable.length ? { unreadable } : {}),
    });
  }
  return saved;
}

export async function restoreEnvironments(
  ctx: {
    token: string;
    base: string;
    sleep?: SleepFn;
    write: (fn: () => Promise<void>) => Promise<boolean>;
    note: (text: string) => void;
  },
  envs: SavedEnvironment[],
): Promise<void> {
  const { token, base, sleep, write, note } = ctx;
  for (const env of envs) {
    const envBase = `${base}/environments/${encodeURIComponent(env.name)}`;
    const body = (withReviewers: boolean) =>
      JSON.stringify({
        wait_timer: env.waitTimer || 0,
        prevent_self_review: env.preventSelfReview,
        reviewers: withReviewers ? env.reviewers.map((r) => ({ type: r.type, id: r.id })) : [],
        deployment_branch_policy: env.deploymentBranchPolicy,
      });
    let created = await write(async () => {
      await ghJson(token, envBase, { method: 'PUT', body: body(true) }, sleep);
    });
    if (!created && env.reviewers.length) {
      // Team ids only exist in the original org, and a user may have lost access.
      created = await write(async () => {
        await ghJson(token, envBase, { method: 'PUT', body: body(false) }, sleep);
      });
      if (created) {
        note(
          `${env.name}: required reviewers could not be set (${env.reviewers
            .map((r) => `${r.type === 'Team' ? 'team ' : '@'}${r.login || r.id}`)
            .join(', ')}). Add them by hand.`,
        );
      }
    }
    if (!created) continue;
    for (const policy of env.branchPolicies) {
      await write(async () => {
        await ghJson(
          token,
          `${envBase}/deployment-branch-policies`,
          { method: 'POST', body: JSON.stringify(policy) },
          sleep,
        );
      });
    }
    for (const variable of env.variables) {
      await write(async () => {
        await ghJson(
          token,
          `${envBase}/variables`,
          { method: 'POST', body: JSON.stringify(variable) },
          sleep,
        );
      });
    }
    if (env.unreadable?.length) {
      note(
        `${env.name}: the backup token could not read ${env.unreadable.join(', ')}, so they were not restored. Check them by hand.`,
      );
    }
    if (env.secretNames.length) {
      note(
        `${env.name}: secret values are not readable and were not restored (${env.secretNames.join(', ')}). Recreate them in GitHub.`,
      );
    }
  }
}
