import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { loadEnv } from '../lib/env.js';
import { loadProtectedModules } from '../loader.js';

const execFileAsync = promisify(execFile);
loadEnv();

const ROOT = process.cwd();
const REAL_KEY = process.env.AGENT_LOCK_KEY;
const USER_A = '888000111';
const USER_B = '888000222';

async function runChildLoader(envOverrides) {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ['-e', "import('./loader.js').then(async ({loadProtectedModules}) => { const m = await loadProtectedModules(); console.log('LOADED_OK:', typeof m.handleShiroAI); })"],
      { cwd: ROOT, env: { PATH: process.env.PATH, ...envOverrides }, timeout: 15_000 }
    );
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.code || 1, stdout: err.stdout || '', stderr: err.stderr || '' };
  }
}

async function runTests() {
  let passed = 0;
  async function test(name, fn) {
    process.stdout.write(`• ${name} ... `);
    await fn();
    console.log('PASS');
    passed++;
  }

  // 1. Missing AGENT_LOCK_KEY fails cleanly (no stack trace)
  await test('1. Missing AGENT_LOCK_KEY fails cleanly without stack trace', async () => {
    const res = await runChildLoader({});
    assert.notEqual(res.code, 0);
    assert.match(res.stderr, /\[LOCK\] Missing AGENT_LOCK_KEY/i);
    assert.ok(!res.stderr.includes('at loadProtectedModules'), 'Should not leak raw stack trace');
  });

  // 2. Wrong AGENT_LOCK_KEY fails cleanly (no stack trace)
  await test('2. Wrong AGENT_LOCK_KEY fails decryption cleanly without stack trace', async () => {
    const wrongKey = crypto.randomBytes(32).toString('hex');
    const res = await runChildLoader({ AGENT_LOCK_KEY: wrongKey });
    assert.notEqual(res.code, 0);
    assert.match(res.stderr, /\[LOCK\] Decryption failed/i);
    assert.ok(!res.stderr.includes('at decryptBuffer'), 'Should not leak raw stack trace');
  });

  // 3. Tampered .enc byte aborts startup cleanly
  await test('3. Tampered .enc byte aborts startup with integrity/decryption error', async () => {
    const targetEnc = path.join(ROOT, 'dist-locked', 'lib', 'aiAgent.js.enc');
    const orig = await fs.readFile(targetEnc);
    const tampered = Buffer.from(orig);
    tampered[tampered.length - 1] ^= 0xff;
    await fs.writeFile(targetEnc, tampered);
    try {
      const res = await runChildLoader({ AGENT_LOCK_KEY: REAL_KEY });
      assert.notEqual(res.code, 0);
      assert.match(res.stderr, /\[LOCK\] (Decryption failed|Tamper detected)/i);
    } finally {
      await fs.writeFile(targetEnc, orig);
    }
  });

  // 4. Correct key loads all encrypted modules & wipes ephemeral .rt-* dir immediately
  let mods;
  await test('4. Correct key loads encrypted modules & leaves zero .rt-* files on disk', async () => {
    mods = await loadProtectedModules({ throwOnError: true });
    assert.equal(typeof mods.handleShiroAI, 'function');
    assert.equal(typeof mods.startScheduler, 'function');
    assert.equal(typeof mods.tunnelStart, 'function');
    assert.equal(typeof mods.tunnelStop, 'function');

    const rootEntries = await fs.readdir(ROOT);
    const leftoverRt = rootEntries.filter((n) => n.startsWith('.rt-'));
    assert.equal(leftoverRt.length, 0, `Leftover .rt-* dirs found: ${leftoverRt.join(', ')}`);
  });

  // 5. Key rotation script rotates cleanly and new key boots identically
  await test('5. scripts/rotate-key.js rotates key cleanly and rotated build boots', async () => {
    const tempNewKey = crypto.randomBytes(32).toString('hex');
    try {
      await execFileAsync(process.execPath, ['scripts/rotate-key.js'], {
        cwd: ROOT,
        env: { PATH: process.env.PATH, OLD_AGENT_LOCK_KEY: REAL_KEY, NEW_AGENT_LOCK_KEY: tempNewKey }
      });

      const oldRes = await runChildLoader({ AGENT_LOCK_KEY: REAL_KEY });
      assert.notEqual(oldRes.code, 0, 'Old key must fail after rotation');

      const newRes = await runChildLoader({ AGENT_LOCK_KEY: tempNewKey });
      assert.equal(newRes.code, 0, `New key failed: ${newRes.stderr}`);
      assert.match(newRes.stdout, /LOADED_OK: function/);
    } finally {
      // Rotate back to production key cleanly
      await execFileAsync(process.execPath, ['scripts/rotate-key.js'], {
        cwd: ROOT,
        env: { PATH: process.env.PATH, OLD_AGENT_LOCK_KEY: tempNewKey, NEW_AGENT_LOCK_KEY: REAL_KEY }
      });
    }
  });

  // 6-9. Section 5.4 Manual Stop acceptance tests (running through encrypted modules!)
  const cleanupUsers = async () => {
    for (const uid of [USER_A, USER_B]) {
      try {
        const meta = await mods.workspace.loadMeta(uid);
        for (const slug of Object.keys(meta.projects || {})) {
          await mods.tunnelStop(uid, { project: slug, reason: 'test_cleanup', applyKeepRule: false }).catch(() => {});
        }
      } catch {}
      await fs.rm(mods.workspace.getUserRoot(uid), { recursive: true, force: true }).catch(() => {});
    }
  };

  await cleanupUsers();
  process.env.TUNNEL_TEST_MOCK = '1';

  try {
    await test('6. Manual stop kills tunnel/server immediately & deletes files when keep:false', async () => {
      const p = await mods.files.projectCreate(USER_A, { slug: 'manual-del', stack: 'static' });
      assert.equal(p.ok, true);
      await mods.files.fileWrite(USER_A, { project: p.slug, path: 'index.html', content: '<h1>Temp</h1>' });

      const t = await mods.tunnelStart(USER_A, { project: p.slug, jid: `${USER_A}@s.whatsapp.net` });
      assert.equal(t.ok, true);

      const stopRes = await mods.tunnelStop(USER_A, { project: p.slug, reason: 'manual', applyKeepRule: true });
      assert.equal(stopRes.ok, true);
      assert.equal(stopRes.stopped, true);
      assert.equal(stopRes.filesDeleted, true);

      // Local port must stop responding immediately
      await assert.rejects(() => fetch(`http://127.0.0.1:${t.port}/`));
      // Folder must be deleted
      const projPath = await mods.workspace.safePath(USER_A, path.join('files', p.slug));
      await assert.rejects(() => fs.access(projPath));
    });

    await test('7. Manual stop preserves files when keep:true (or keepOverride:true)', async () => {
      const p = await mods.files.projectCreate(USER_A, { slug: 'manual-keep', stack: 'static' });
      await mods.files.fileWrite(USER_A, { project: p.slug, path: 'index.html', content: '<h1>Kept</h1>' });
      const t = await mods.tunnelStart(USER_A, { project: p.slug, jid: `${USER_A}@s.whatsapp.net` });
      assert.equal(t.ok, true);

      const stopRes = await mods.tunnelStop(USER_A, { project: p.slug, reason: 'manual', applyKeepRule: true, keepOverride: true });
      assert.equal(stopRes.ok, true);
      assert.equal(stopRes.stopped, true);
      assert.equal(stopRes.filesDeleted, false);
      assert.equal(stopRes.filesKept, true);

      const projPath = await mods.workspace.safePath(USER_A, path.join('files', p.slug, 'index.html'));
      await fs.access(projPath);
    });

    await test('8. Cross-user stop attempt is rejected and does NOT stop owner tunnel', async () => {
      const p = await mods.files.projectCreate(USER_A, { slug: 'owner-only', stack: 'static' });
      await mods.files.fileWrite(USER_A, { project: p.slug, path: 'index.html', content: '<h1>Owner</h1>' });
      const t = await mods.tunnelStart(USER_A, { project: p.slug, jid: `${USER_A}@s.whatsapp.net` });
      assert.equal(t.ok, true);

      // User B tries to stop User A's project
      const unauth = await mods.tunnelStop(USER_B, { project: p.slug, reason: 'manual', applyKeepRule: true });
      assert.equal(unauth.stopped, false);
      assert.equal(unauth.nothingToStop, true);

      // User A's local server MUST still be alive!
      const stillAlive = await fetch(`http://127.0.0.1:${t.port}/`);
      assert.equal(stillAlive.status, 200);

      await mods.tunnelStop(USER_A, { project: p.slug, reason: 'manual', applyKeepRule: true });
    });

    await test('9. Idempotent stop on already-stopped or nonexistent project returns clean message', async () => {
      const r1 = await mods.tunnelStop(USER_A, { project: 'web-does-not-exist', reason: 'manual' });
      assert.equal(r1.ok, true);
      assert.equal(r1.stopped, false);
      assert.equal(r1.nothingToStop, true);
      assert.ok(r1.message.length > 0);

      const r2 = await mods.tunnelStop(USER_A, { project: 'web-manual-keep', reason: 'manual' });
      assert.equal(r2.ok, true);
      assert.equal(r2.stopped, false);
      assert.equal(r2.nothingToStop, true);
    });

    console.log(`\nALL ${passed} SECURITY & MANUAL-STOP TESTS PASSED!`);
  } finally {
    await cleanupUsers();
  }
}

runTests().catch((err) => {
  console.error('\nTEST FAILED:', err);
  process.exit(1);
});
