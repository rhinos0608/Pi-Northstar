import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { browser, browserToolConfigured, closeBrowserSession } from '../../src/browser/browser-tools.js';

test('browserToolConfigured respects opt-out', () => {
  assert.equal(browserToolConfigured({ PI_SEARCH_BROWSER_AUTOMATION: '0' }), false);
  assert.equal(browserToolConfigured({ PI_SEARCH_BROWSER_AUTOMATION: '0', BROWSER_EXECUTABLE_PATH: '/nonexistent' }), false);
});

// ── browser action dispatch tests (agent-browser backend) ──

test('browser action dispatch: status (agent-browser)', async () => {
  const result = await browser({ action: 'status' }, { env: {} });
  const details = result.details as Record<string, unknown>;
  assert.equal(details.backend, 'agent-browser');
  assert.ok(typeof details.version === 'string');
  assert.ok(typeof details.executable === 'string');
});

test('browser recovers from failed adapter initialization after operator fixes executable', async (t) => {
  await closeBrowserSession();
  const dir = await mkdtemp(join(tmpdir(), 'northstar-browser-init-'));
  t.after(async () => { await closeBrowserSession(); await rm(dir, { recursive: true, force: true }); });
  const missing = join(dir, 'missing');
  const executable = join(dir, 'fake-agent-browser.cjs');
  await writeFile(executable, '#!/usr/bin/env node\nconsole.log("0.43.0");\n');
  await chmod(executable, 0o755);

  await assert.rejects(browser({ action: 'status' }, { env: { BROWSER_EXECUTABLE_PATH: missing } }), /not found/);
  const result = await browser({ action: 'status' }, { env: { BROWSER_EXECUTABLE_PATH: executable } });
  assert.equal((result.details as Record<string, unknown>).backend, 'agent-browser');
  assert.equal((result.details as Record<string, unknown>).executable, executable);
});

test('close during adapter initialization cannot resurrect a stale session', async (t) => {
  await closeBrowserSession();
  const dir = await mkdtemp(join(tmpdir(), 'northstar-browser-close-'));
  const originalCwd = process.cwd();
  t.after(async () => { process.chdir(originalCwd); await closeBrowserSession(); await rm(dir, { recursive: true, force: true }); });
  const executable = join(dir, 'node_modules', 'agent-browser', 'bin', 'agent-browser.js');
  await mkdir(join(dir, 'node_modules', 'agent-browser', 'bin'), { recursive: true });
  const ready = join(dir, 'ready');
  const release = join(dir, 'release');
  await writeFile(executable, `#!/usr/bin/env node\nconst fs = require('node:fs');\nfs.writeFileSync(${JSON.stringify(ready)}, '');\nconst poll = setInterval(() => { if (fs.existsSync(${JSON.stringify(release)})) { clearInterval(poll); console.log('0.43.0'); } }, 10);\n`);
  await chmod(executable, 0o755);

  process.chdir(dir);
  const pending = browser({ action: 'status' }, { env: {} });
  try {
    const deadline = Date.now() + 3000;
    while (!existsSync(ready) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(existsSync(ready), 'version probe did not start');
    await closeBrowserSession();
  } finally {
    await writeFile(release, '');
  }
  await assert.rejects(pending, /closed during initialization/);
  const result = await browser({ action: 'status' }, { env: {} });
  assert.equal((result.details as Record<string, unknown>).executable, join(process.cwd(), 'node_modules', 'agent-browser', 'bin', 'agent-browser.js'));
});

// ── browser opt-out and validation tests ──

test('browser respects PI_SEARCH_BROWSER_AUTOMATION=0 opt-out', async () => {
  const result = await browser({}, { env: { PI_SEARCH_BROWSER_AUTOMATION: '0' } });
  assert.match(JSON.stringify(result.details), /disabled/);
});

test('browser navigate rejects credentialed URL (user:pass@host)', async () => {
  const result = await browser(
    { action: 'navigate', url: 'http://user:pass@localhost:3000/' },
    { env: {} },
  );
  const text = JSON.stringify(result.content);
  assert.match(text, /credentials/);
});
