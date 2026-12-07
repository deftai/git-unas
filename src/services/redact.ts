const TOKEN_URL = /x-access-token:[^@\s'"]+/gi;
const TOKEN_PREFIX = /\b((?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]+)/g;

/**
 * Remove GitHub tokens and other supplied secrets from a string before it is
 * logged, stored in run history, or returned by the API.
 * Secrets shorter than 4 characters are not substituted, so a one-letter
 * passphrase cannot blank out an error message. URL userinfo and well-known
 * token prefixes (ghp_, github_pat_, and the other GitHub token prefixes) are
 * always removed.
 */
export function redactSecrets(text: string, secrets?: Array<string | null | undefined>): string {
  let out = text.replace(TOKEN_URL, 'x-access-token:***');
  out = out.replace(TOKEN_PREFIX, (match) => {
    const idx = match.lastIndexOf('_');
    // github_pat_… keeps the full prefix; ghp_… keeps "ghp_".
    if (match.startsWith('github_pat_')) return 'github_pat_***';
    const prefix = idx >= 0 ? match.slice(0, idx + 1) : '';
    return `${prefix}***`;
  });
  const list = [
    ...new Set((secrets ?? []).filter((s): s is string => typeof s === 'string' && s.length >= 4)),
  ];
  list.sort((a, b) => b.length - a.length);
  for (const secret of list) {
    out = out.split(secret).join('***');
  }
  return out;
}
