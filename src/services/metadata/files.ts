import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { decryptFile } from '../encryptService';
import { redactSecrets } from '../redact';
import { makeWorkDir } from '../workDir';
import { MetadataManifest } from './types';

/** Git tarball path → sibling metadata archive, either plain or encrypted. */
export function metadataSibling(gitArchivePath: string): string | null {
  const meta = gitArchivePath.replace(/\.tar\.gz(\.unas)?$/, '.meta.tar.gz$1');
  if (meta === gitArchivePath) return null;
  if (fs.existsSync(meta)) return meta;
  const alternate = meta.endsWith('.unas') ? meta.slice(0, -'.unas'.length) : `${meta}.unas`;
  if (fs.existsSync(alternate)) return alternate;
  return null;
}

function run(
  cmd: string,
  args: string[],
  secrets: Array<string | null | undefined>,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const out: string[] = [];
    proc.stdout.on('data', (d: Buffer) => out.push(d.toString()));
    proc.stderr.on('data', (d: Buffer) => out.push(d.toString()));
    proc.on('close', (code) => {
      const text = redactSecrets(out.join(''), secrets);
      if (code === 0) resolve(text);
      else reject(new Error(redactSecrets(`${cmd} exited ${code}: ${text}`, secrets)));
    });
    proc.on('error', (err) =>
      reject(new Error(redactSecrets(`Failed to spawn ${cmd}: ${err.message}`, secrets))),
    );
  });
}

export async function extractMetadataArchive(
  metaPath: string,
  destDir: string,
  passphrase: string | undefined,
  secrets: Array<string | null | undefined>,
): Promise<void> {
  fs.mkdirSync(destDir, { recursive: true });
  let tarPath = metaPath;
  if (metaPath.endsWith('.unas')) {
    if (!passphrase)
      throw new Error('Metadata archive is encrypted and no passphrase is available');
    tarPath = path.join(destDir, 'metadata.tar.gz');
    const sealed = path.join(destDir, 'sealed.unas');
    fs.copyFileSync(metaPath, sealed);
    await decryptFile({ source: sealed, destination: tarPath, passphrase });
  }
  const extractDir = path.join(destDir, 'tree');
  fs.mkdirSync(extractDir, { recursive: true });
  await run('tar', ['-xf', tarPath, '-C', extractDir], secrets);
}

/** Extract one metadata archive in a temp directory and return its manifest. */
export async function readMetadataManifest(
  metaPath: string,
  passphrase: string | undefined,
  secrets: Array<string | null | undefined>,
  baseDir?: string,
): Promise<MetadataManifest | null> {
  const work = makeWorkDir(baseDir, 'meta-read');
  try {
    await extractMetadataArchive(metaPath, work, passphrase, secrets);
    return readManifest(work);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

export function readManifest(metaDir: string): MetadataManifest | null {
  const candidates = [
    path.join(metaDir, 'manifest.json'),
    path.join(metaDir, 'tree', 'manifest.json'),
  ];
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    return JSON.parse(fs.readFileSync(file, 'utf8')) as MetadataManifest;
  }
  return null;
}
