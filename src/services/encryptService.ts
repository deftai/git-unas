import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { pipeline } from 'stream/promises';

const ALGORITHM = 'aes-256-gcm';
const SALT_LEN = 32;
const IV_LEN = 12;
const KEY_LEN = 32;
const ITERATIONS = 100_000;
const DIGEST = 'sha256';
// File format: [4-byte magic][32-byte salt][12-byte IV][16-byte auth tag][ciphertext]
const MAGIC = Buffer.from('UNAS');
const TAG_LEN = 16;
const TAG_OFFSET = MAGIC.length + SALT_LEN + IV_LEN;
const HEADER_LEN = TAG_OFFSET + TAG_LEN;

export interface EncryptOptions {
  source: string;
  destination: string;
  passphrase: string;
}

export interface EncryptResult {
  destination: string;
  bytesWritten: number;
}

function deriveKey(passphrase: string, salt: Buffer): Buffer {
  return crypto.pbkdf2Sync(passphrase, salt, ITERATIONS, KEY_LEN, DIGEST);
}

/**
 * Write through `<destination>.partial` and rename when `fill` succeeds, so a
 * crash or a failed tag check never leaves something that looks complete.
 */
async function writeAtomically(
  destination: string,
  fill: (partial: string) => Promise<void>,
): Promise<EncryptResult> {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const partial = `${destination}.partial`;
  try {
    await fill(partial);
    fs.renameSync(partial, destination);
  } catch (err) {
    fs.rmSync(partial, { force: true });
    throw err;
  }
  return { destination, bytesWritten: fs.statSync(destination).size };
}

/** Encrypt as a stream: archives can be larger than the device's memory. */
export async function encryptFile(options: EncryptOptions): Promise<EncryptResult> {
  const { source, destination, passphrase } = options;
  const salt = crypto.randomBytes(SALT_LEN);
  const iv = crypto.randomBytes(IV_LEN);
  const cipher = crypto.createCipheriv(ALGORITHM, deriveKey(passphrase, salt), iv);

  return writeAtomically(destination, async (partial) => {
    // The tag is known only at the end, so leave room for it in the header.
    fs.writeFileSync(partial, Buffer.concat([MAGIC, salt, iv, Buffer.alloc(TAG_LEN)]));
    await pipeline(
      fs.createReadStream(source),
      cipher,
      fs.createWriteStream(partial, { flags: 'a' }),
    );
    const fd = fs.openSync(partial, 'r+');
    try {
      fs.writeSync(fd, cipher.getAuthTag(), 0, TAG_LEN, TAG_OFFSET);
    } finally {
      fs.closeSync(fd);
    }
  });
}

function readHeader(source: string): Buffer {
  const header = Buffer.alloc(HEADER_LEN);
  const fd = fs.openSync(source, 'r');
  try {
    const read = fs.readSync(fd, header, 0, HEADER_LEN, 0);
    if (read < HEADER_LEN || !header.subarray(0, MAGIC.length).equals(MAGIC)) {
      throw new Error('Not a git-unas encrypted file (bad magic bytes)');
    }
  } finally {
    fs.closeSync(fd);
  }
  return header;
}

export async function decryptFile(options: EncryptOptions): Promise<EncryptResult> {
  const { source, destination, passphrase } = options;
  const header = readHeader(source);
  const salt = header.subarray(MAGIC.length, MAGIC.length + SALT_LEN);
  const iv = header.subarray(MAGIC.length + SALT_LEN, TAG_OFFSET);
  const decipher = crypto.createDecipheriv(ALGORITHM, deriveKey(passphrase, salt), iv);
  decipher.setAuthTag(header.subarray(TAG_OFFSET, HEADER_LEN));

  return writeAtomically(destination, (partial) =>
    pipeline(
      fs.createReadStream(source, { start: HEADER_LEN }),
      decipher,
      fs.createWriteStream(partial),
    ),
  );
}
