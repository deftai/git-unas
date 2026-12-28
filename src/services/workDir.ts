import fs from 'fs';
import os from 'os';
import path from 'path';

/**
 * Work folder inside the archive base directory. The system temp directory is
 * a small RAM disk on UniFi OS, too small for large mirrors. The name has no
 * date, so snapshot listing and retention ignore it.
 */
const WORK_ROOT = '.git-unas-tmp';

/** Work folders that versions before 1.4.5 left in the system temp directory. */
const LEGACY_WORK_RE = /^git-unas-(?:archive|meta|meta-read|orgproj|restore)-[A-Za-z0-9]{6}$/;

/** Create a private work folder on the archive volume. The caller removes it. */
export function makeWorkDir(baseDir: string | undefined, label: string): string {
  let root = os.tmpdir();
  if (baseDir) {
    root = path.join(baseDir, WORK_ROOT);
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  }
  return fs.mkdtempSync(path.join(root, `git-unas-${label}-`));
}

/** Move a finished file out of a work folder. Copies when that is on another volume. */
export function moveIntoPlace(from: string, to: string): string {
  try {
    fs.renameSync(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
    fs.copyFileSync(from, to);
  }
  return to;
}

/**
 * Remove work folders left by a process that was stopped mid-run.
 * Call only at startup, before anything can be using one.
 */
export function removeStaleWorkDirs(baseDir: string): void {
  const stale = baseDir ? [path.join(baseDir, WORK_ROOT)] : [];
  try {
    for (const entry of fs.readdirSync(os.tmpdir(), { withFileTypes: true })) {
      if (entry.isDirectory() && LEGACY_WORK_RE.test(entry.name)) {
        stale.push(path.join(os.tmpdir(), entry.name));
      }
    }
  } catch {
    /* best-effort */
  }
  for (const dir of stale) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      console.error(`[git-unas] could not remove ${dir}: ${(err as Error).message}`);
    }
  }
}
