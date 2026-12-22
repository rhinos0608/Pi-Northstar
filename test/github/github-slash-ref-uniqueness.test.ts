// Follow-up regression: ambiguous slash-ref identities must never serve
// wrong content. When two ref/path splits both API-confirm, the URL is not
// provably unique and resolution must decline to the ordinary page fetch
// (undefined) instead of returning the first success.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SocialError } from '../../src/social/social-contract.js';

// 1. RED: simultaneous valid identities decline (no first-success wins).
test('slash-ref: two confirming splits decline to page fetch', async () => {
  const { tryGithubFetchUrl } = await import('../../src/native-fetch.js');
  const calls: Array<Record<string, unknown>> = [];
  const out = await tryGithubFetchUrl(
    'https://github.com/o/r/blob/feature/foo/bar.ts',
    { env: {} },
    async (input: Record<string, unknown>) => {
      calls.push(input);
      return { text: `content-for-${input.ref}`, details: {} } as never;
    },
  );
  assert.equal(out, undefined);
  // Both candidates probed: uniqueness requires bounded verification of all.
  assert.deepEqual(calls.map((call) => call.ref), ['feature', 'feature/foo']);
});

// 2. RED: empty tree success is not identity proof.
test('slash-ref: empty tree success does not prove identity', async () => {
  const { tryGithubFetchUrl } = await import('../../src/native-fetch.js');
  const out = await tryGithubFetchUrl(
    'https://github.com/o/r/tree/feature/docs',
    { env: {} },
    async (input: Record<string, unknown>) => {
      if ((input.ref as string) === 'feature') {
        return {
          text: 'tree',
          details: { entities: [{ kind: 'tree', id: 'github:tree:o/r@feature:docs', entries: [] }] },
        } as never;
      }
      throw new SocialError('not_found', 'no such ref');
    },
  );
  assert.equal(out, undefined);
});

// 3. RED: unknown failures are not not_found and must not trigger fallback.
test('slash-ref: unknown failure rethrows instead of declining', async () => {
  const { tryGithubFetchUrl } = await import('../../src/native-fetch.js');
  await assert.rejects(
    tryGithubFetchUrl(
      'https://github.com/o/r/blob/feature/foo/bar.ts',
      { env: {} },
      async () => {
        throw new SocialError('upstream_error', 'GitHub upstream_error: 502');
      },
    ),
    (error: unknown) => error instanceof SocialError && error.code === 'upstream_error',
  );
});

// 4. RED: explicit ?ref= pins identity without probing.
test('slash-ref: explicit ?ref= yields a single pinned identity', async () => {
  const { tryGithubFetchUrl } = await import('../../src/native-fetch.js');
  const calls: Array<Record<string, unknown>> = [];
  const goodResult = { text: 'pinned', details: {} };
  const out = await tryGithubFetchUrl(
    'https://github.com/o/r/blob/feature/foo/bar.ts?ref=feature%2Ffoo',
    { env: {} },
    async (input: Record<string, unknown>) => {
      calls.push(input);
      return goodResult as never;
    },
  );
  assert.equal(out, goodResult);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.ref, 'feature/foo');
});

// 5. RED: subtree tree + recursive rejects instead of silently serving shallow.
test('github tree: path with recursive=true rejects', async () => {
  const { callGithubTool } = await import('../../src/github/github-domain.js');
  await assert.rejects(
    callGithubTool(
      { action: 'tree', owner: 'o', repo: 'r', ref: 'main', path: 'docs', recursive: true },
      { env: {} },
    ),
    (error: unknown) => error instanceof SocialError && error.code === 'invalid_request',
  );
});

// Milestone 2 regressions (must fail before fix, pass after).
test('m2: credentialed first-404 continues to longer ref and sole proof wins', async () => {
  const { tryGithubFetchUrl } = await import('../../src/native-fetch.js');
  const calls: Array<Record<string, unknown>> = [];
  const good = { text: 'proved', details: {} };
  const out = await tryGithubFetchUrl(
    'https://github.com/o/r/blob/feature/foo/bar.ts',
    { env: { GITHUB_TOKEN: 'tok' } },
    async (input: Record<string, unknown>) => {
      calls.push(input);
      if ((input.ref as string) === 'feature') throw new SocialError('not_found', 'no such ref');
      return good as never;
    },
  );
  assert.equal(out, good);
  assert.deepEqual(calls.map((call) => call.ref), ['feature', 'feature/foo']);
});

test('m2: credentialed ambiguous proofs fail closed (throw, never page fallback)', async () => {
  const { tryGithubFetchUrl } = await import('../../src/native-fetch.js');
  await assert.rejects(
    tryGithubFetchUrl(
      'https://github.com/o/r/blob/feature/foo/bar.ts',
      { env: { GITHUB_TOKEN: 'tok' } },
      async () => ({ text: 'x', details: {} }) as never,
    ),
    (error: unknown) => error instanceof SocialError && error.code === 'invalid_request',
  );
});

test('m2: credentialed zero proofs throws retained not_found', async () => {
  const { tryGithubFetchUrl } = await import('../../src/native-fetch.js');
  await assert.rejects(
    tryGithubFetchUrl(
      'https://github.com/o/r/blob/feature/foo/bar.ts',
      { env: { GH_TOKEN: 'tok' } },
      async () => { throw new SocialError('not_found', 'missing'); },
    ),
    (error: unknown) => error instanceof SocialError && error.code === 'not_found',
  );
});

test('m2: credentialed over-cap blob shape throws (never page fallback)', async () => {
  const { tryGithubFetchUrl } = await import('../../src/native-fetch.js');
  let calls = 0;
  await assert.rejects(
    tryGithubFetchUrl(
      'https://github.com/o/r/blob/a/b/c/d/e/f/g/h/i/j/k',
      { env: { GITHUB_TOKEN: 'tok' } },
      async () => { calls += 1; return { text: 'x', details: {} } as never; },
    ),
    (error: unknown) => error instanceof SocialError,
  );
  assert.equal(calls, 0);
});

test('m2: ?ref= mismatch is an unresolved pin, not a terminal rejection', async () => {
  const { tryGithubFetchUrl } = await import('../../src/native-fetch.js');
  let calls = 0;
  const task = tryGithubFetchUrl(
    'https://github.com/o/r/blob/feature/foo/bar.ts?ref=main',
    { env: { GITHUB_TOKEN: 's3cret-token-value' } },
    async () => { calls += 1; return { text: 'x', details: {} } as never; },
  );
  const error = await task.then(() => undefined, (err: unknown) => err);
  // The unresolved pin falls back to split probing. Two sibling splits both
  // prove out, which is ambiguous, so a credentialed read still fails closed
  // — without echoing the URL or token.
  assert.ok(error instanceof SocialError);
  assert.equal(calls, 2);
  const text = `${(error as Error).message} ${(error as { code?: unknown }).code}`;
  assert.ok(!text.includes('github.com/o/r/blob/feature/foo/bar.ts'));
  assert.ok(!text.includes('s3cret-token-value'));
  // Public reads decline the ambiguous result to the ordinary page fetch.
  const publicOut = await tryGithubFetchUrl(
    'https://github.com/o/r/blob/feature/foo/bar.ts?ref=main',
    { env: {} },
    async () => { calls += 1; return { text: 'x', details: {} } as never; },
  );
  assert.equal(publicOut, undefined);
  assert.equal(calls, 4);
});

test('m2: terminal, abort and unknown errors stay terminal under token', async () => {
  const { tryGithubFetchUrl } = await import('../../src/native-fetch.js');
  for (const code of ['rate_limited', 'upstream_error', 'authentication_required'] as const) {
    await assert.rejects(
      tryGithubFetchUrl(
        'https://github.com/o/r/blob/feature/foo/bar.ts',
        { env: { GITHUB_TOKEN: 'tok' } },
        async () => { throw new SocialError(code, `boom ${code}`); },
      ),
      (error: unknown) => error instanceof SocialError && error.code === code,
    );
  }
  const abort = new Error('stop');
  abort.name = 'AbortError';
  await assert.rejects(
    tryGithubFetchUrl(
      'https://github.com/o/r/blob/feature/foo/bar.ts',
      { env: { GITHUB_TOKEN: 'tok' } },
      async () => { throw abort; },
    ),
    (error: unknown) => error instanceof Error && error.name === 'AbortError',
  );
  await assert.rejects(
    tryGithubFetchUrl(
      'https://github.com/o/r/blob/feature/foo/bar.ts',
      { env: { GITHUB_TOKEN: 'tok' } },
      async () => { throw new Error('weird unknown failure'); },
    ),
    (error: unknown) => error instanceof Error && error.message === 'weird unknown failure',
  );
});

test('m2: full fetch boundary stays fail-closed for credentialed over-cap shape', async () => {
  const { dispatchSpecializedUrl } = await import('../../src/native-fetch.js');
  await assert.rejects(
    dispatchSpecializedUrl('https://github.com/o/r/blob/a/b/c/d/e/f/g/h/i/j/k', { env: { GITHUB_TOKEN: 'tok' } }),
    (error: unknown) => error instanceof SocialError && error.code === 'invalid_request',
  );
});

// Narrow correction: over-cap is a malformed request (no API attempt),
// never a proven absence.
test('fix: credentialed over-cap throws invalid_request with zero network', async () => {
  const { tryGithubFetchUrl } = await import('../../src/native-fetch.js');
  let calls = 0;
  const error = await tryGithubFetchUrl(
    'https://github.com/o/r/blob/a/b/c/d/e/f/g/h/i/j/k',
    { env: { GITHUB_TOKEN: 'tok' } },
    async () => { calls += 1; return { text: 'x', details: {} } as never; },
  ).then(() => undefined, (err: unknown) => err);
  assert.ok(error instanceof SocialError);
  assert.equal((error as SocialError).code, 'invalid_request');
  assert.equal(calls, 0);
  assert.ok(!(error as Error).message.includes('github.com'));
});

test('fix: public over-cap still declines to page fetch', async () => {
  const { tryGithubFetchUrl } = await import('../../src/native-fetch.js');
  let calls = 0;
  const out = await tryGithubFetchUrl(
    'https://github.com/o/r/blob/a/b/c/d/e/f/g/h/i/j/k',
    { env: {} },
    async () => { calls += 1; return { text: 'x', details: {} } as never; },
  );
  assert.equal(out, undefined);
  assert.equal(calls, 0);
});

// Narrow correction: an unproven empty-tree success + sibling 404 is
// unresolved, not a proven absence.
test('fix: credentialed empty-tree success plus 404 throws invalid_request', async () => {
  const { tryGithubFetchUrl } = await import('../../src/native-fetch.js');
  const error = await tryGithubFetchUrl(
    'https://github.com/o/r/tree/feature/docs',
    { env: { GITHUB_TOKEN: 'tok' } },
    async (input: Record<string, unknown>) => {
      if ((input.ref as string) === 'feature') {
        return {
          text: 'tree',
          details: { entities: [{ kind: 'tree', id: 'github:tree:o/r@feature:docs', entries: [] }] },
        } as never;
      }
      throw new SocialError('not_found', 'no such ref');
    },
  ).then(() => undefined, (err: unknown) => err);
  assert.ok(error instanceof SocialError);
  assert.equal((error as SocialError).code, 'invalid_request');
});

// Narrow correction: malformed encoded blob/tree shape fails closed under
// credentials instead of escaping to the generic page fallback.
test('fix: credentialed malformed encoded blob path fails closed', async () => {
  const { tryGithubFetchUrl } = await import('../../src/native-fetch.js');
  let calls = 0;
  const error = await tryGithubFetchUrl(
    'https://github.com/o/r/blob/%E0%A4%A',
    { env: { GITHUB_TOKEN: 'tok' } },
    async () => { calls += 1; return { text: 'x', details: {} } as never; },
  ).then(() => undefined, (err: unknown) => err);
  assert.ok(error instanceof SocialError);
  assert.equal((error as SocialError).code, 'invalid_request');
  assert.equal(calls, 0);
});

test('fix: public malformed encoded blob path still declines', async () => {
  const { tryGithubFetchUrl } = await import('../../src/native-fetch.js');
  let calls = 0;
  const out = await tryGithubFetchUrl(
    'https://github.com/o/r/blob/%E0%A4%A',
    { env: {} },
    async () => { calls += 1; return { text: 'x', details: {} } as never; },
  );
  assert.equal(out, undefined);
  assert.equal(calls, 0);
});

test('fix: credentialed malformed shape fails closed end to end', async () => {
  const { dispatchSpecializedUrl } = await import('../../src/native-fetch.js');
  await assert.rejects(
    dispatchSpecializedUrl('https://github.com/o/r/blob/%E0%A4%A', { env: { GITHUB_TOKEN: 'tok' } }),
    (error: unknown) => error instanceof SocialError && error.code === 'invalid_request',
  );
});
