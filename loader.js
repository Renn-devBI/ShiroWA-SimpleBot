import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = path.join(__dirname, 'dist-locked');

class LockError extends Error {
  constructor(message) {
    super(message);
    this.name = 'LockError';
  }
}

export function decryptBuffer(encBuf, keyBuf) {
  if (!Buffer.isBuffer(encBuf) || encBuf.length < 32) {
    throw new LockError('Encrypted payload is corrupted or truncated.');
  }
  const magic = encBuf.subarray(0, 4).toString('ascii');
  if (magic !== 'SHL1') {
    throw new LockError('Unrecognized encrypted module header.');
  }
  const iv = encBuf.subarray(4, 16);
  const authTag = encBuf.subarray(16, 32);
  const ciphertext = encBuf.subarray(32);

  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', keyBuf, iv);
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new LockError('Decryption failed (wrong AGENT_LOCK_KEY or tampered module).');
  }
}

function resolveKeyBuffer() {
  const hex = (process.env.AGENT_LOCK_KEY || process.env.AGENT_LOCK_KEY_HEX || '').trim();
  if (!hex) {
    throw new LockError(
      'Missing AGENT_LOCK_KEY environment variable. Protected AI Agent modules cannot start without the deployment key.'
    );
  }
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new LockError('Invalid AGENT_LOCK_KEY format (expected 64-character hex string).');
  }
  return Buffer.from(hex, 'hex');
}

let cachedModules = null;

/**
 * Decrypts, SHA-512/SHA-384 verifies, and loads all protected modules into memory.
 * Uses a private 0700 ephemeral directory with 0600 files that is deleted immediately
 * after ESM import completes, leaving zero plaintext on disk.
 */
export async function loadProtectedModules({ throwOnError = false } = {}) {
  if (cachedModules) return cachedModules;

  let rtDir = null;
  const cleanupRtSync = () => {
    if (rtDir) {
      try {
        fsSync.rmSync(rtDir, { recursive: true, force: true });
      } catch {}
      rtDir = null;
    }
  };

  try {
    const keyBuf = resolveKeyBuffer();
    const manifestPath = path.join(DIST_DIR, 'integrity.json');
    let manifest;
    try {
      manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
    } catch {
      throw new LockError('Missing or unreadable dist-locked/integrity.json manifest.');
    }

    if (!manifest || !Array.isArray(manifest.files) || manifest.files.length === 0) {
      throw new LockError('Integrity manifest contains no protected modules.');
    }

    // 1. Decrypt and verify SHA-512 + SHA-384 of EVERY module in memory BEFORE writing anything
    const verifiedFiles = [];
    for (const entry of manifest.files) {
      const encAbs = path.join(DIST_DIR, entry.enc);
      let encBuf;
      try {
        encBuf = await fs.readFile(encAbs);
      } catch {
        throw new LockError(`Missing encrypted module: ${entry.enc}`);
      }

      const plaintext = decryptBuffer(encBuf, keyBuf);
      const sha512 = crypto.createHash('sha512').update(plaintext).digest('hex');
      const sha384 = crypto.createHash('sha384').update(plaintext).digest('hex');

      if (sha512 !== entry.sha512 || sha384 !== entry.sha384) {
        throw new LockError(`Tamper detected: SHA-512/SHA-384 mismatch on ${entry.file}.`);
      }

      verifiedFiles.push({ rel: entry.file, plaintext });
    }

    // 2. Stage verified modules into private 0700 ephemeral dir with 0600 permissions
    rtDir = path.join(__dirname, `.rt-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
    await fs.mkdir(rtDir, { recursive: true, mode: 0o700 });
    process.once('exit', cleanupRtSync);

    // Bridge public config.js so relative '../config.js' imports resolve to the real root config
    await fs.writeFile(
      path.join(rtDir, 'config.js'),
      "export { default, CONFIG } from '../config.js';\n",
      { mode: 0o600 }
    );

    for (const item of verifiedFiles) {
      const dest = path.join(rtDir, item.rel);
      await fs.mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
      await fs.writeFile(dest, item.plaintext, { mode: 0o600 });
    }

    // 3. Import entry modules into Node's ESM module cache
    const importRel = (rel) => import(pathToFileURL(path.join(rtDir, rel)).href);
    const [aiAgent, scheduler, tunnel, tools, files, archive, runner, workspace] = await Promise.all([
      importRel('lib/aiAgent.js'),
      importRel('scheduler/index.js'),
      importRel('tunnel/manager.js'),
      importRel('tools/index.js'),
      importRel('tools/files.js'),
      importRel('tools/archive.js'),
      importRel('tools/runner.js'),
      importRel('workspace/index.js')
    ]);

    // 4. Immediately wipe ephemeral staging directory after import
    await fs.rm(rtDir, { recursive: true, force: true });
    rtDir = null;

    cachedModules = {
      handleShiroAI: aiAgent.handleShiroAI,
      startScheduler: scheduler.startScheduler,
      stopScheduler: scheduler.stopScheduler,
      recoverOnBoot: scheduler.recoverOnBoot,
      runSchedulerTick: scheduler.runSchedulerTick,
      tunnelStart: tunnel.tunnelStart,
      tunnelStop: tunnel.tunnelStop,
      executeAgentTool: tools.executeAgentTool,
      files,
      archive,
      runner,
      workspace
    };

    return cachedModules;
  } catch (err) {
    cleanupRtSync();
    const cleanMsg = err instanceof LockError
      ? err.message
      : `Protected module startup failed: ${err?.message || 'unknown error'}`;

    if (throwOnError) {
      throw new LockError(cleanMsg);
    }
    console.error(`[LOCK] ${cleanMsg}`);
    process.exit(1);
  }
}
