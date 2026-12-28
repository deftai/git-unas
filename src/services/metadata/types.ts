export const METADATA_CATEGORIES = [
  'issues',
  'pullRequests',
  'releases',
  'wiki',
  'lfs',
  'labels',
  'milestones',
  'settings',
  'branchProtection',
  'webhooks',
  'deployKeys',
  'collaborators',
  'teams',
  'projects',
  'dependabot',
  'actions',
  'environments',
  'discussions',
] as const;

export type MetadataCategory = (typeof METADATA_CATEGORIES)[number];

export interface CategoryResult {
  status: 'ok' | 'skipped';
  count?: number;
  reason?: string;
  /** Set when data could not be read for a reason other than GitHub refusing access. */
  error?: string;
  /** What the token has no permission to read. Any of it may be saved as empty. */
  denied?: string[];
}

export interface MetadataManifest {
  gitUnasVersion: string;
  timestamp: string;
  owner: string;
  repo: string;
  categories: Record<string, CategoryResult>;
}

export interface NumberedBackupItem {
  kind: 'issue' | 'pull';
  number: number;
  state: string;
  title: string;
  body: string;
  user: string;
  createdAt: string;
  closedAt?: string | null;
  merged?: boolean;
  headRef?: string;
  baseRef?: string;
  headSha?: string;
  baseSha?: string;
  diffStat?: string;
  htmlUrl?: string;
  comments?: { user: string; createdAt: string; body: string }[];
}

export interface PlannedCreate {
  /** Position in the creation sequence. On a fresh repo this becomes the GitHub number. */
  sourceNumber: number;
  action: 'issue' | 'pull' | 'placeholder';
  title: string;
  body: string;
  close: boolean;
  headRef?: string;
  baseRef?: string;
  headSha?: string;
}

export function enabledCategories(
  selected?: Record<string, boolean> | null,
): Set<MetadataCategory> {
  const on = new Set<MetadataCategory>();
  for (const category of METADATA_CATEGORIES) {
    if (selected && selected[category] === false) continue;
    on.add(category);
  }
  return on;
}
