import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildSearchRoute } from '../../src/web/web-search-route.js';

function withGithubToken(token: string | undefined, fn: () => void): void {
  const savedGithub = process.env.GITHUB_TOKEN;
  const savedGh = process.env.GH_TOKEN;
  if (token === undefined) {
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_TOKEN;
  } else {
    process.env.GITHUB_TOKEN = token;
  }
  try {
    fn();
  } finally {
    if (savedGithub === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = savedGithub;
    if (savedGh === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = savedGh;
  }
}

test('continuation cursors are allowed for research and github, not plain search', () => {
  const research = buildSearchRoute({
    query: 'research topic',
    category: 'research',
    source: 'openalex',
    cursor: 'research-cursor',
  });
  assert.equal(research.tool, 'research');

  const github = buildSearchRoute({
    query: 'mcp server',
    category: 'github',
    cursor: 'github-cursor',
  });
  assert.equal(github.tool, 'github');

  assert.throws(
    () => buildSearchRoute({ query: 'plain search', cursor: 'plain-cursor' }),
    /cursor requires category "research" or "github"/,
  );
});

test('github category defaults to repository discovery through the github specialist', () => {
  const route = buildSearchRoute({ query: 'mcp server', category: 'github' });
  assert.equal(route.tool, 'github');
  assert.equal(route.args.action, 'search_repos');
  assert.equal(route.args.query, 'mcp server');
  assert.equal(route.args.limit, 20);
});

test('github scope repositories resolves repository discovery', () => {
  const route = buildSearchRoute({ query: 'mcp server', category: 'github', githubScope: 'repositories' });
  assert.equal(route.tool, 'github');
  assert.equal(route.args.action, 'search_repos');
});

test('github scope code resolves code search when a token is present', () => {
  withGithubToken('test-token', () => {
    const route = buildSearchRoute({ query: 'language:typescript mcp', category: 'github', githubScope: 'code' });
    assert.equal(route.tool, 'github');
    assert.equal(route.args.action, 'search');
    assert.equal(route.args.query, 'language:typescript mcp');
  });
});

test('github scope code rejects without a token (no anonymous fallback)', () => {
  withGithubToken(undefined, () => {
    assert.throws(
      () => buildSearchRoute({ query: 'language:typescript mcp', category: 'github', githubScope: 'code' }),
      /requires.*token/i,
    );
  });
});

test('github trending accepts exactly query "trending" with daily default', () => {
  const route = buildSearchRoute({ query: 'trending', category: 'github', githubScope: 'trending' });
  assert.equal(route.tool, 'github');
  assert.equal(route.args.action, 'trending');
  assert.equal(route.args.limit, 10);
});

test('github trending rejects any other query', () => {
  assert.throws(
    () => buildSearchRoute({ query: 'rust web framework', category: 'github', githubScope: 'trending' }),
    /exactly "trending"/,
  );
});

test('github trending rejects continuation cursors', () => {
  assert.throws(
    () => buildSearchRoute({ query: 'trending', category: 'github', githubScope: 'trending', cursor: 'opaque-cursor' }),
    /cursor/,
  );
});

test('github requires a single query (batch rejected)', () => {
  assert.throws(
    () => buildSearchRoute({ queries: ['alpha', 'beta'], category: 'github' }),
    /single query/,
  );
});

test('github rejects unsupported plain/research fields before dispatch', () => {
  for (const extra of [
    { includeContent: true },
    { recency: 'week' },
    { domains: ['example.com'] },
    { yearFrom: 2020 },
    { knowledge: { entities: true } },
    { source: 'openalex' },
  ]) {
    assert.throws(
      () => buildSearchRoute({ query: 'mcp server', category: 'github', ...extra }),
      /not supported with category "github"/,
      `expected rejection for ${JSON.stringify(extra)}`,
    );
  }
});

test('github repository limit follows the owning search spec (1..50)', () => {
  const route = buildSearchRoute({ query: 'mcp server', category: 'github', limit: 50 });
  assert.equal(route.args.limit, 50);
  assert.throws(
    () => buildSearchRoute({ query: 'mcp server', category: 'github', limit: 51 }),
    /1.*50/,
  );
});

test('github trending limit follows the owning trending spec (1..25)', () => {
  const route = buildSearchRoute({ query: 'trending', category: 'github', githubScope: 'trending', limit: 25 });
  assert.equal(route.args.limit, 25);
  assert.throws(
    () => buildSearchRoute({ query: 'trending', category: 'github', githubScope: 'trending', limit: 26 }),
    /1.*25/,
  );
});

test('github routes never fall back to generic web or research', () => {
  withGithubToken('test-token', () => {
    for (const params of [
      { query: 'mcp server', category: 'github' },
      { query: 'code probe', category: 'github', githubScope: 'code' },
      { query: 'trending', category: 'github', githubScope: 'trending' },
    ]) {
      const route = buildSearchRoute(params);
      assert.notEqual(route.tool, 'web_search');
      assert.notEqual(route.tool, 'research');
    }
  });
});

test('github code gate honors scoped env over ambient process.env (both directions)', () => {
  const scopedToken = 'scoped-secret-token';
  const ambientToken = 'ambient-secret-token';
  // Direction 1: scoped env authorizes even when ambient process env lacks a token.
  withGithubToken(undefined, () => {
    const route = buildSearchRoute(
      { query: 'language:typescript mcp', category: 'github', githubScope: 'code' },
      { env: { GITHUB_TOKEN: scopedToken } },
    );
    assert.equal(route.tool, 'github');
    assert.equal(route.args.action, 'search');
    assert.ok(!JSON.stringify(route).includes(scopedToken));
  });
  // Direction 2: ambient process token must not authorize when scoped env lacks one.
  withGithubToken(ambientToken, () => {
    assert.throws(
      () => buildSearchRoute(
        { query: 'language:typescript mcp', category: 'github', githubScope: 'code' },
        { env: {} },
      ),
      (error: unknown) => {
        assert.match(String((error as Error).message), /requires.*token/i);
        assert.ok(!String((error as Error).message).includes(ambientToken));
        return true;
      },
    );
  });
});

test('public Pi web_search routes github locally, never the SearchBackend (repositories)', async () => {
  const { createWebSearchExecute } = await import('../../src/index.js');
  const { WebSearchLedger } = await import('../../src/web/web-search-ledger.js');
  const savedFetch = globalThis.fetch;
  const seen: string[] = [];
  globalThis.fetch = (async (input) => {
    const url = String(input);
    seen.push(url);
    return new Response(
      JSON.stringify({ items: [{ full_name: 'owner/repo', html_url: 'https://github.com/owner/repo', description: 'demo' }] }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as typeof globalThis.fetch;
  const failingClient = {
    async callTool() { throw new Error('SearchBackend must not be called for github routes'); },
    async close() {},
  };
  try {
    const execute = createWebSearchExecute(failingClient, {}, new WebSearchLedger());
    const result = await execute('pi-github-repos', { query: 'mcp server', category: 'github' }, undefined);
    assert.ok(seen.some((u) => u.startsWith('https://api.github.com/search/repositories')), `must reach github domain, got ${seen.join(',')}`);
    const command = ((result.details as Record<string, unknown>).details as Record<string, unknown>).northstarCommand as { commandId: string; outcome: string };
    assert.equal(command.commandId, 'github.search_repos');
    assert.equal(command.outcome, 'success');
  } finally {
    globalThis.fetch = savedFetch;
  }
});

test('public Pi web_search github cursor bypasses ledger and routes locally', async () => {
  const { createWebSearchExecute } = await import('../../src/index.js');
  const { WebSearchLedger } = await import('../../src/web/web-search-ledger.js');
  const { encodeGithubCursor, githubCursorFingerprint } = await import('../../src/github/github-contract.js');
  const savedFetch = globalThis.fetch;
  const seen: string[] = [];
  globalThis.fetch = (async (input) => {
    const url = String(input);
    seen.push(url);
    return new Response(
      JSON.stringify({ items: [{ full_name: 'owner/repo', html_url: 'https://github.com/owner/repo', description: 'demo' }] }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as typeof globalThis.fetch;
  const failingClient = {
    async callTool() { throw new Error('SearchBackend must not be called for github routes'); },
    async close() {},
  };
  try {
    const query = 'mcp server';
    const limit = 20;
    const cursor = encodeGithubCursor({
      action: 'search_repos',
      backend: 'github-api',
      fingerprint: githubCursorFingerprint({ action: 'search_repos', query, limit }),
      state: { page: 2 },
    });
    const execute = createWebSearchExecute(failingClient, {}, new WebSearchLedger());
    const result = await execute('pi-github-cursor', { query, category: 'github', cursor }, undefined);
    assert.ok((result.details as { ledger?: string }).ledger === undefined, 'cursor reads must not suppress');
    const searchUrl = seen.find((u) => u.startsWith('https://api.github.com/search/repositories'));
    assert.ok(searchUrl !== undefined, 'cursor must reach github domain');
    assert.equal(new URL(searchUrl).searchParams.get('page'), '2', 'cursor page must carry over to the API request');
    const command = ((result.details as Record<string, unknown>).details as Record<string, unknown>).northstarCommand as { outcome: string };
    assert.equal(command.outcome, 'success');
  } finally {
    globalThis.fetch = savedFetch;
  }
});

test('public Pi web_search unknown github action rejects, never falls back to SearchBackend', async () => {
  const { createWebSearchExecute } = await import('../../src/index.js');
  const { WebSearchLedger } = await import('../../src/web/web-search-ledger.js');
  const failingClient = {
    calls: 0,
    async callTool() { (this as { calls: number }).calls += 1; throw new Error('SearchBackend must not be called'); },
    async close() {},
  };
  const execute = createWebSearchExecute(failingClient, {}, new WebSearchLedger());
  await assert.rejects(
    execute('pi-github-unknown', { query: 'mcp server', category: 'github', githubScope: 'nope' }, undefined),
  );
  assert.equal((failingClient as { calls: number }).calls, 0, 'unknown action must reject before any backend');
});
