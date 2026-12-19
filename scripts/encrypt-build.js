import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadEnv } from '../lib/env.js';

loadEnv();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ROOT_DIR, 'dist-locked');

export const PROTECTED_FILES = [
  'workspace/index.js',
  'tools/staticServer.mjs',
  'tools/files.js',
  'tools/archive.js',
  'tools/runner.js',
  'tunnel/runner_ref.js',
  'tunnel/manager.js',
  'scheduler/index.js',
  'tools/index.js',
  'lib/aiAgent.js'
];

function getMasterKey() {
  const hex = (process.env.AGENT_LOCK_KEY || process.env.AGENT_LOCK_KEY_HEX || '').trim();
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    console.error('[ENCRYPT] Error: AGENT_LOCK_KEY (64-char hex / 32 bytes) must be set in environment or .env.');
    process.exit(1);
  }
  return Buffer.from(hex, 'hex');
}

export function encryptBuffer(plaintextBuf, keyBuf) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyBuf, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintextBuf), cipher.final()]);
  const authTag = cipher.getAuthTag();
  // Binary format: [4B magic "SHL1"][12B IV][16B AuthTag][Ciphertext]
  return Buffer.concat([Buffer.from('SHL1', 'ascii'), iv, authTag, ciphertext]);
}

export function computeHashes(buf) {
  return {
    sha512: crypto.createHash('sha512').update(buf).digest('hex'),
    sha384: crypto.createHash('sha384').update(buf).digest('hex')
  };
}

async function main() {
  const keyBuf = getMasterKey();
  await fs.rm(OUT_DIR, { recursive: true, force: true });
  await fs.mkdir(OUT_DIR, { recursive: true });

  const manifest = {
    version: 1,
    algorithm: 'aes-256-gcm',
    builtAt: new Date().toISOString(),
    files: []
  };

  for (const rel of PROTECTED_FILES) {
    const srcAbs = path.join(ROOT_DIR, rel);
    const plaintext = await fs.readFile(srcAbs);
    const { sha512, sha384 } = computeHashes(plaintext);
    const encBuf = encryptBuffer(plaintext, keyBuf);

    const encRel = `${rel}.enc`;
    const encAbs = path.join(OUT_DIR, encRel);
    await fs.mkdir(path.dirname(encAbs), { recursive: true });
    await fs.writeFile(encAbs, encBuf);

    manifest.files.push({
      file: rel,
      enc: encRel,
      bytes: plaintext.length,
      sha512,
      sha384
    });
  }

  await fs.writeFile(
    path.join(OUT_DIR, 'integrity.json'),
    JSON.stringify(manifest, null, 2),
    'utf8'
  );

  console.log(`[ENCRYPT] Encrypted ${manifest.files.length} protected modules -> dist-locked/ (AES-256-GCM + SHA-512/SHA-384).`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error('[ENCRYPT] Failed:', err.message);
    process.exit(1);
  });
}
