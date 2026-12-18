import { githubAuthArgs, githubAuthSecret, githubUrl } from '../src/services/gitAuth';

describe('git auth for GitHub', () => {
  it('keeps the token out of the URL and sends it as a github.com-scoped header', () => {
    const args = githubAuthArgs('ghp_secret');
    expect(args).toEqual([
      '-c',
      `http.https://github.com/.extraheader=AUTHORIZATION: basic ${Buffer.from('x-access-token:ghp_secret').toString('base64')}`,
    ]);
    expect(args.join(' ')).not.toContain('ghp_secret');
    expect(githubAuthSecret('ghp_secret')).toBe(
      Buffer.from('x-access-token:ghp_secret').toString('base64'),
    );
  });

  it('builds credential-free repository and wiki URLs', () => {
    expect(githubUrl('verin-lang', 'verin')).toBe('https://github.com/verin-lang/verin.git');
    expect(githubUrl('acme', 'api', '.wiki.git')).toBe('https://github.com/acme/api.wiki.git');
  });
});
