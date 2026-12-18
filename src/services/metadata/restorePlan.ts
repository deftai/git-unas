import { NumberedBackupItem, PlannedCreate } from './types';

function header(user: string, createdAt: string, extra?: string): string {
  const who = user ? `@${user.replace(/^@/, '')}` : 'unknown user';
  const when = createdAt || 'an unknown date';
  const lines = [
    `> Originally by ${who} on ${when}. Imported by git-unas.`,
    '> GitHub does not let a restore keep the original author or timestamp.',
  ];
  if (extra) lines.push(`> ${extra}`);
  return lines.join('\n');
}

function withHeader(item: NumberedBackupItem, extra?: string): string {
  const body = item.body || '';
  return `${header(item.user, item.createdAt, extra)}\n\n${body}`.trim();
}

/**
 * Creation sequence for a fresh repository. Items are emitted in original
 * number order, with a closed placeholder for each missing number, so GitHub
 * assigns the same numbers when the target has no issues or pull requests yet.
 * Open pull requests are recreated as pull requests only when both refs exist.
 * Every other pull request becomes an issue.
 */
export function planNumberedRestore(
  items: NumberedBackupItem[],
  branches: Set<string>,
  discussions: Map<number, string> = new Map(),
): PlannedCreate[] {
  const byNumber = new Map<number, NumberedBackupItem>();
  for (const item of items) {
    if (!Number.isInteger(item.number) || item.number < 1) continue;
    byNumber.set(item.number, item);
  }
  const max = byNumber.size === 0 ? 0 : Math.max(...byNumber.keys());
  const plan: PlannedCreate[] = [];
  // Filling every missing number keeps later numbers aligned, but a repository
  // whose highest number is far above the number of saved items would create
  // tens of thousands of placeholder issues. Past this gap count, restore the
  // saved items in order and leave GitHub's numbering as it falls.
  const missing = max - byNumber.size;
  if (missing > 500) {
    for (const item of [...byNumber.values()].sort((a, b) => a.number - b.number)) {
      plan.push(planItem(item, branches));
    }
    return plan;
  }
  for (let n = 1; n <= max; n++) {
    const item = byNumber.get(n);
    if (!item && discussions.has(n)) {
      plan.push({
        sourceNumber: n,
        action: 'placeholder',
        title: `[git-unas] placeholder for discussion #${n}`,
        body: header(
          '',
          '',
          `Number ${n} was the discussion "${discussions.get(n)}". GitHub cannot recreate a discussion with its number, so this closed placeholder keeps later numbers aligned. The discussion is kept in the metadata archive.`,
        ),
        close: true,
      });
      continue;
    }
    if (!item) {
      plan.push({
        sourceNumber: n,
        action: 'placeholder',
        title: `[git-unas] placeholder for deleted #${n}`,
        body: header(
          '',
          '',
          `Number ${n} was missing from the backup (deleted or never exported). This closed placeholder keeps later numbers aligned.`,
        ),
        close: true,
      });
      continue;
    }
    plan.push(planItem(item, branches));
  }
  return plan;
}

function planItem(item: NumberedBackupItem, branches: Set<string>): PlannedCreate {
  const n = item.number;
  const openPull =
    item.kind === 'pull' &&
    item.state === 'open' &&
    !item.merged &&
    !!item.headRef &&
    !!item.baseRef &&
    branches.has(item.headRef) &&
    branches.has(item.baseRef);
  if (openPull) {
    return {
      sourceNumber: n,
      action: 'pull',
      title: item.title || `Pull request #${n}`,
      body: withHeader(item, `Pull request ${item.headRef} → ${item.baseRef}.`),
      close: false,
      headRef: item.headRef,
      baseRef: item.baseRef,
      headSha: item.headSha,
    };
  }
  if (item.kind === 'pull') {
    const state = item.merged ? 'merged' : item.state || 'closed';
    return {
      sourceNumber: n,
      action: 'issue',
      title: `[PR #${n}] ${item.title || ''}`.trim(),
      body: withHeader(
        item,
        `Original pull request was ${state}. ${item.baseRef || '?'} ← ${item.headRef || '?'}. ${item.diffStat || ''} ${item.htmlUrl || ''}`.trim(),
      ),
      close: state !== 'open',
    };
  }
  return {
    sourceNumber: n,
    action: 'issue',
    title: item.title || `Issue #${n}`,
    body: withHeader(item),
    close: item.state === 'closed',
  };
}
