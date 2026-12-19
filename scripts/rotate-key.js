import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadEnv } from '../lib/env.js';
import { encryptBuffer, computeHashes } from './encrypt-build.js';
import { decryptBuffer } from '../loader.js';

loadEnv();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const DIST_DIR = path.join(ROOT_DIR, 'dist-locked');

async function main() {
  const oldHex = (process.env.OLD_AGENT_LOCK_KEY || process.env.AGENT_LOCK_KEY || process.env.AGENT_LOCK_KEY_HEX || '').trim();
  if (!/^[0-9a-fA-F]{64}$/.test(oldHex)) {
    console.error('[ROTATE] Error: Set OLD_AGENT_LOCK_KEY (or AGENT_LOCK_KEY) as a 64-char hex key.');
    process.exit(1);
  }

  let newHex = (process.env.NEW_AGENT_LOCK_KEY || '').trim();
  const generated = !newHex;
  if (generated) {
    newHex = crypto.randomBytes(32).toString('hex');
  } else if (!/^[0-9a-fA-F]{64}$/.test(newHex)) {
    console.error('[ROTATE] Error: NEW_AGENT_LOCK_KEY must be a 64-char hex key.');
    process.exit(1);
  }

  const oldKey = Buffer.from(oldHex, 'hex');
  const newKey = Buffer.from(newHex, 'hex');

  const manifestPath = path.join(DIST_DIR, 'integrity.json');
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  const decryptedItems = [];

  // Step 1: Decrypt and verify ALL files with the old key before overwriting anything
  for (const entry of manifest.files) {
    const encAbs = path.join(DIST_DIR, entry.enc);
    const encBuf = await fs.readFile(encAbs);
    const plaintext = decryptBuffer(encBuf, oldKey);
    const hashes = computeHashes(plaintext);
    if (hashes.sha512 !== entry.sha512 || hashes.sha384 !== entry.sha384) {
      console.error(`[ROTATE] Integrity mismatch on ${entry.file}. Aborting rotation.`);
      process.exit(1);
    }
    decryptedItems.push({ entry, plaintext, hashes });
  }

  // Step 2: Re-encrypt all files with the new key and update manifest
  const newManifest = {
    ...manifest,
    rotatedAt: new Date().toISOString(),
    files: []
  };

  for (const { entry, plaintext, hashes } of decryptedItems) {
    const encAbs = path.join(DIST_DIR, entry.enc);
    const reEncrypted = encryptBuffer(plaintext, newKey);
    await fs.writeFile(encAbs, reEncrypted);
    newManifest.files.push({
      ...entry,
      sha512: hashes.sha512,
      sha384: hashes.sha384
    });
  }

  await fs.writeFile(manifestPath, JSON.stringify(newManifest, null, 2), 'utf8');
  console.log(`[ROTATE] Re-encrypted ${decryptedItems.length} modules with new key.`);
  if (generated) {
    console.log(`[ROTATE] Generated NEW_AGENT_LOCK_KEY=${newHex}`);
    console.log('[ROTATE] Update AGENT_LOCK_KEY in your server environment / .env and save an offline backup.');
  }
}

main().catch((err) => {
  console.error('[ROTATE] Failed:', err.message);
  process.exit(1);
});
