// Stage 1 GitHub prerequisite repairs: focused regression tests.
// Each test pins one reported defect; all must fail before the fix (red)
// and pass after (green).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SocialError } from '../../src/social/social-contract.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function withFetch<T>(
  mock: (input: string | URL | Request, init?: RequestInit) => Promise<Response> | Response,
  fn: () => Promise<T>,
): Promise<T> {
  const saved = globalThis.fetch;
  globalThis.fetch = mock as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = saved;
  }
}

function clonePayload() {
  return {
    owner: 'octo',
    repo: 'kit',
    ref: 'main',
    files: [
      { path: 'README.md', size: 10, text: 'hi' },
      { path: 'docs/a.md', size: 10, text: 'a' },
      { path: 'docs/b.md', size: 10, text: 'b' },
      { path: 'src/a.ts', size: 10, text: 'a' },
      { path: 'src/b.ts', size: 10, text: 'b' },
    ],
    metadataOnly: [] as string[],
    warnings: [] as string[],
  };
}

// 1. Clone-backed repo must not masquerade as tree metadata: the clone
// worker declines repo so REST serves typed repo metadata.
test('stage1: clone worker declines repo (REST owns repo metadata)', async () => {
  const { createGithubCloneWorker } = await import('../../src/github/github-clone.js');
  const worker = createGithubCloneWorker();
  const plans = await worker.plans({ action: 'repo', limit: 20, owner: 'octo', repo: 'kit' }, {});
  assert.deepEqual(plans, []);
});

// 2. Clone tree entries must honor request.limit, not just the clone ceiling.
test('stage1: clone tree normalize honors request.limit', async () => {
  const { normalizeGithubClonePayload } = await import('../../src/github/github-clone.js');
  const page = normalizeGithubClonePayload(
    { action: 'tree', limit: 2, owner: 'octo', repo: 'kit', ref: 'main' },
    clonePayload(),
  );
  const entries = (page.entities[0] as { entries?: unknown[] }).entries ?? [];
  assert.equal(entries.length, 2);
  assert.equal(page.pagination.limit, 2);
});

// 3. Clone tree must serve the requested subtree, not the repo root.
test('stage1: clone tree normalize filters to request.path subtree', async () => {
  const { normalizeGithubClonePayload } = await import('../../src/github/github-clone.js');
  const page = normalizeGithubClonePayload(
    { action: 'tree', limit: 20, owner: 'octo', repo: 'kit', ref: 'main', path: 'docs' },
    clonePayload(),
  );
  const entity = page.entities[0] as { kind?: string; id?: string; entries?: Array<{ path: string }> };
  assert.equal(entity.kind, 'tree');
  assert.deepEqual(
    (entity.entries ?? []).map((entry) => entry.path).sort(),
    ['docs/a.md', 'docs/b.md'],
  );
  assert.match(entity.id ?? '', /docs/);
});

// 4. REST tree must serve the requested subtree, not the repo root.
test('stage1: REST tree with path returns the requested subtree', async () => {
  const { callGithubTool } = await import('../../src/github/github-domain.js');
  const result = await withFetch((input) => {
    const url = String(input);
    if (url.includes('/repos/octo/kit/contents/docs')) {
      return jsonResponse([
        { path: 'docs/a.md', type: 'file', sha: 'abc1234' },
        { path: 'docs/b.md', type: 'dir', sha: 'def5678' },
      ]);
    }
    if (url.includes('/repos/octo/kit/git/trees/')) {
      return jsonResponse({ tree: [{ path: 'README.md', type: 'blob', sha: 'abc1234' }], truncated: false });
    }
    throw new Error(`unexpected fetch ${url}`);
  }, () => callGithubTool({ action: 'tree', owner: 'octo', repo: 'kit', ref: 'main', path: 'docs' }, { env: {} }));
  const details = result.details as Record<string, unknown>;
  const entities = details.entities as Array<{ kind?: string; id?: string; entries?: Array<{ path: string; type?: string }> }>;
  assert.equal(entities.length, 1);
  assert.equal(entities[0]?.kind, 'tree');
  assert.deepEqual(
    (entities[0]?.entries ?? []).map((entry) => entry.path).sort(),
    ['docs/a.md', 'docs/b.md'],
  );
  assert.deepEqual(
    (entities[0]?.entries ?? []).map((entry) => entry.type).sort(),
    ['blob', 'tree'],
  );
});

test('stage1: encoded GitHub path is encoded exactly once in REST URL', async () => {
  const { callGithubTool } = await import('../../src/github/github-domain.js');
  const urls: string[] = [];
  await withFetch(async (input) => {
    const url = String(input);
    urls.push(url);
    return jsonResponse({ name: 'x.txt', path: 'src/My Folder/x.txt', content: Buffer.from('x').toString('base64'), encoding: 'base64', sha: 'abcdef1' });
  }, () => callGithubTool({ action: 'file', owner: 'o', repo: 'r', ref: 'main', path: 'src/My Folder' }, { env: {} }));
  assert.ok(urls.some((url) => url.includes('/contents/src/My%20Folder')));
  assert.ok(urls.every((url) => !url.includes('My%2520Folder')));
});

// 5. Ambiguous slash-containing refs: candidates ordered first-segment
// first, then progressively longer refs (bounded, deterministic).
test('stage1: blob URL with slash ref yields ordered ref candidates', async () => {
  const { githubFetchUrlCandidates } = await import('../../src/native-fetch.js');
  const candidates = githubFetchUrlCandidates('https://github.com/o/r/blob/feature/foo/bar.ts');
  assert.deepEqual(candidates, [
    { action: 'file', owner: 'o', repo: 'r', path: 'foo/bar.ts', ref: 'feature' },
    { action: 'file', owner: 'o', repo: 'r', path: 'bar.ts', ref: 'feature/foo' },
  ]);
  assert.deepEqual((await import('../../src/native-fetch.js')).githubFetchUrlCandidates('https://github.com/o/r/tree/main'), [
    { action: 'tree', owner: 'o', repo: 'r', ref: 'main' },
  ]);
  assert.deepEqual((await import('../../src/native-fetch.js')).githubFetchUrlCandidates('https://github.com/o/r/tree/feature/foo'), [
    { action: 'tree', owner: 'o', repo: 'r', path: 'foo', ref: 'feature' },
    { action: 'tree', owner: 'o', repo: 'r', ref: 'feature/foo' },
  ]);
  assert.equal((await import('../../src/native-fetch.js')).githubFetchUrlCandidates(
    'https://github.com/o/r/blob/a/b/c/d/e/f/g/h/i/j/k',
  ), undefined);
  assert.equal((await import('../../src/native-fetch.js')).githubFetchUrlCandidates(
    'https://github.com/o/r/tree/main/src%2Fescape',
  ), undefined);
  const calls: Array<Record<string, unknown>> = [];
  const declined = await (await import('../../src/native-fetch.js')).tryGithubFetchUrl(
    'https://github.com/o/r/blob/a/b/c/d/e/f/g/h/i/j/k',
    { env: {} },
    async (input: Record<string, unknown>) => { calls.push(input); return { text: 'wrong', details: {} } as never; },
  );
  assert.equal(declined, undefined);
  assert.deepEqual(calls, []);
});

// 6. Resolution never returns wrong content: a failed first segment falls
// through to the longer ref; total failure declines to page fetch.
test('stage1: tree slash-ref candidates require one proven identity', async () => {
  const { tryGithubFetchUrl } = await import('../../src/native-fetch.js');
  const url = 'https://github.com/o/r/tree/feature/foo';
  const both = await tryGithubFetchUrl(url, { env: {} }, async () => ({
    text: 'ok', details: { entities: [{ kind: 'tree', entries: [{ path: 'x' }] }] },
  }) as never);
  assert.equal(both, undefined);
  const one = await tryGithubFetchUrl(url, { env: {} }, async (input: Record<string, unknown>) => {
    if (input.ref === 'feature') throw new SocialError('not_found', 'missing');
    return { text: 'root', details: { entities: [{ kind: 'tree', entries: [{ path: 'x' }] }] } } as never;
  });
  assert.equal((one as { text?: string })?.text, 'root');
});

test('stage1: slash-ref resolution falls through, declines when unresolvable', async () => {
  const { tryGithubFetchUrl } = await import('../../src/native-fetch.js');
  const calls: Array<Record<string, unknown>> = [];
  const goodResult = { text: 'ok', details: {} };
  const out = await tryGithubFetchUrl(
    'https://github.com/o/r/blob/feature/foo/bar.ts',
    { env: {} },
    async (input: Record<string, unknown>) => {
      calls.push(input);
      if ((input.ref as string) === 'feature') throw new SocialError('not_found', 'no such ref');
      return goodResult as never;
    },
  );
  assert.equal(out, goodResult);
  assert.deepEqual(calls.map((call) => call.ref), ['feature', 'feature/foo']);

  const declined = await tryGithubFetchUrl(
    'https://github.com/o/r/blob/feature/foo/bar.ts',
    { env: {} },
    async () => {
      throw new SocialError('not_found', 'no such ref');
    },
  );
  assert.equal(declined, undefined);
});

// 7. Authenticated/private failures must not spill to external render:
// authentication_required rethrows instead of declining to page fetch.
test('stage1: github URL auth failure rethrows (no external-render spill)', async () => {
  const { tryGithubFetchUrl } = await import('../../src/native-fetch.js');
  await assert.rejects(
    tryGithubFetchUrl('https://github.com/o/r/blob/main/secret.md', { env: {} }, async () => {
      throw new SocialError('authentication_required', 'GitHub authentication_required: invalid or missing token');
    }),
    (error: unknown) => error instanceof SocialError && error.code === 'authentication_required',
  );
});

// 8. Blank GITHUB_TOKEN falls through to GH_TOKEN (blank-is-absent,
// matching the agent code-search capability gate which trims). Direct
// selection plus header-level proof through callGithubTool.
test('stage1: blank GITHUB_TOKEN selects GH_TOKEN', async () => {
  const { githubToken, callGithubTool } = await import('../../src/github/github-domain.js');
  assert.equal(githubToken({ GITHUB_TOKEN: '', GH_TOKEN: 'tok-gh' }), 'tok-gh');
  assert.equal(githubToken({ GITHUB_TOKEN: '   ', GH_TOKEN: 'tok-gh' }), 'tok-gh');
  assert.equal(githubToken({ GITHUB_TOKEN: 'tok-a', GH_TOKEN: 'tok-b' }), 'tok-a');
  assert.equal(githubToken({}), undefined);
  const seen: Array<Record<string, string>> = [];
  await withFetch(async (_input, init) => {
    seen.push({ ...(init?.headers as Record<string, string>) });
    return jsonResponse({ full_name: 'o/r', html_url: 'https://github.com/o/r' });
  }, () => callGithubTool(
    { action: 'repo', owner: 'o', repo: 'r', includeReadme: false },
    { env: { GITHUB_TOKEN: '', GH_TOKEN: 'tok-gh' } },
  ));
  assert.equal(seen[0]?.Authorization, 'Bearer tok-gh');
});

// 9. Repo-shape specialization: terminal failures (403 permission as
// upstream_error, exhausted-quota rate_limited) rethrow instead of
// declining to the ordinary page fetch.
test('stage1: repo URL terminal failures rethrow (no page-fallback hide)', async () => {
  const { tryGithubFetchUrl } = await import('../../src/native-fetch.js');
  for (const code of ['upstream_error', 'rate_limited'] as const) {
    await assert.rejects(
      tryGithubFetchUrl('https://github.com/o/r', { env: {} }, async () => {
        throw new SocialError(code, `GitHub ${code}: terminal fixture`);
      }),
      (error: unknown) => error instanceof SocialError && error.code === code,
      `expected ${code} to rethrow`,
    );
  }
});

// 10. Repo-shape not_found: public-missing (no credentials) may take the
// ordinary page fallback; with credentials it may hide a private resource
// and stays terminal. Unsupported shapes still decline (page fetch kept).
test('stage1: repo URL not_found is terminal only with credentials', async () => {
  const { tryGithubFetchUrl } = await import('../../src/native-fetch.js');
  const missing = await tryGithubFetchUrl('https://github.com/o/r', { env: {} }, async () => {
    throw new SocialError('not_found', 'GitHub not_found: fixture');
  });
  assert.equal(missing, undefined);
  await assert.rejects(
    tryGithubFetchUrl('https://github.com/o/r', { env: { GITHUB_TOKEN: 'tok' } }, async () => {
      throw new SocialError('not_found', 'GitHub not_found: fixture');
    }),
    (error: unknown) => error instanceof SocialError && error.code === 'not_found',
  );
  // Unsupported shape (no specialization): page fallback preserved.
  const unsupported = await tryGithubFetchUrl(
    'https://github.com/o/r/pulls/1/files',
    { env: {} },
    async () => {
      throw new Error('must not be called: no specialization, no probe');
    },
  );
  assert.equal(unsupported, undefined);
});

// 11. Split-probe not_found with credentials is terminal (may hide a
// private ref/path); without credentials probing skips the split.
test('stage1: split-probe not_found is terminal with credentials', async () => {
  const { tryGithubFetchUrl } = await import('../../src/native-fetch.js');
  const goodResult = { text: 'ok', details: {} };
  const out = await tryGithubFetchUrl(
    'https://github.com/o/r/blob/feature/foo/bar.ts',
    { env: {} },
    async (input: Record<string, unknown>) => {
      if ((input.ref as string) === 'feature') throw new SocialError('not_found', 'no such ref');
      return goodResult as never;
    },
  );
  assert.equal(out, goodResult);
  await assert.rejects(
    tryGithubFetchUrl(
      'https://github.com/o/r/blob/feature/foo/bar.ts',
      { env: { GH_TOKEN: 'tok' } },
      async () => {
        throw new SocialError('not_found', 'no such ref');
      },
    ),
    (error: unknown) => error instanceof SocialError && error.code === 'not_found',
  );
});

// A recognized but over-cap blob path must decline without legacy probing.
test('stage1: www.github.com over-cap blob URL makes zero dispatches', async () => {
  const { tryGithubFetchUrl } = await import('../../src/native-fetch.js');
  let calls = 0;
  const out = await tryGithubFetchUrl(
    'https://www.github.com/o/r/blob/a/b/c/d/e/f/g/h/i/j/k',
    { env: {} },
    async () => { calls += 1; return { text: 'unexpected', details: {} } as never; },
  );
  assert.equal(out, undefined);
  assert.equal(calls, 0);
});
