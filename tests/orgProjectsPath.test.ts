import fs from 'fs';
import os from 'os';
import path from 'path';
import { resolveOrgProjectsPath } from '../src/services/archiveService';

describe('resolveOrgProjectsPath', () => {
  let root: string;
  let base: string;
  let outside: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'git-unas-orgpath-'));
    base = path.join(root, 'archive');
    outside = path.join(root, 'elsewhere_2026-01-01_00-00-00');
    fs.mkdirSync(base);
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'evil.org-projects.json'), '{}');
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('returns the projects file in a run folder inside the base directory', () => {
    const run = path.join(base, 'acme_2026-01-01_00-00-00');
    fs.mkdirSync(run);
    fs.writeFileSync(path.join(run, 'acme.org-projects.json'), '{}');
    expect(resolveOrgProjectsPath(base, 'acme_2026-01-01_00-00-00')).toBe(
      path.join(fs.realpathSync(run), 'acme.org-projects.json'),
    );
  });

  it('refuses a run folder that is a symlink pointing outside the base directory', () => {
    fs.symlinkSync(outside, path.join(base, 'acme_2026-02-02_00-00-00'));
    expect(() => resolveOrgProjectsPath(base, 'acme_2026-02-02_00-00-00')).toThrow(
      /outside the archive base directory/,
    );
  });

  it('refuses a path that walks out of the base directory', () => {
    expect(() => resolveOrgProjectsPath(base, '../elsewhere_2026-01-01_00-00-00')).toThrow(
      /outside the archive base directory/,
    );
  });
});
