/**
 * GitHub credentials for git without putting the token in a URL.
 *
 * `git clone --mirror https://x-access-token:TOKEN@github.com/...` writes that
 * URL, token included, into the mirror's `config`, and the mirror is what the
 * archive tars up. Passing the token as an HTTP header with `git -c` before the
 * subcommand applies it to that one command only: nothing is written to disk,
 * and git-lfs inherits it through GIT_CONFIG_PARAMETERS. The header is scoped
 * to https://github.com/, so LFS downloads from other hosts never receive it.
 */

const GITHUB = 'https://github.com/';

/** Value GitHub accepts as HTTP basic auth for a token. Also redact this from logs. */
export function githubAuthSecret(token: string): string {
  return Buffer.from(`x-access-token:${token}`).toString('base64');
}

/** `git` arguments to place before the subcommand. */
export function githubAuthArgs(token: string): string[] {
  return ['-c', `http.${GITHUB}.extraheader=AUTHORIZATION: basic ${githubAuthSecret(token)}`];
}

/** Credential-free HTTPS URL of a repository, or of its wiki with suffix `.wiki.git`. */
export function githubUrl(owner: string, repo: string, suffix = '.git'): string {
  return `${GITHUB}${encodeURIComponent(owner)}/${encodeURIComponent(repo)}${suffix}`;
}
