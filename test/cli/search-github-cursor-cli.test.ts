import assert from 'node:assert/strict';
import test from 'node:test';
import { runCommand } from '../../src/cli/cli.js';
import { encodeGithubCursor, githubCursorFingerprint } from '../../src/github/github-contract.js';

const cursor = encodeGithubCursor({
  action: 'search_repos',
  backend: 'github-api',
  fingerprint: githubCursorFingerprint({ action: 'search_repos', query: 'alpha', limit: 20 }),
  state: { page: 2 },
});

test('CLI search forwards a valid --cursor to the GitHub handler', async () => {
  const saved = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = async (input) => {
    requests.push(String(input));
    return new Response(JSON.stringify({ items: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  try {
    const result = await runCommand(['search', 'alpha', '--category', 'github', '--cursor', cursor], {});
    assert.equal(result.ok, true);
    assert.equal(requests.length, 1);
    const request = new URL(requests[0]!);
    assert.equal(request.hostname, 'api.github.com');
    assert.equal(request.pathname, '/search/repositories');
    assert.equal(request.searchParams.get('page'), '2');
  } finally {
    globalThis.fetch = saved;
  }
});

test('CLI search rejects --cursor for non-GitHub categories before dispatch', async () => {
  const result = await runCommand(['search', 'alpha', '--category', 'web', '--cursor', 'opaque'], {});
  assert.equal(result.ok, false);
  assert.match(String(result.data), /cursor.*category/i);
});

test('CLI search help advertises the GitHub cursor', async () => {
  const result = await runCommand(['search', '--help'], {});
  assert.equal(result.ok, true);
  assert.match((result.data as { usage: string }).usage, /--cursor CURSOR/);
});
