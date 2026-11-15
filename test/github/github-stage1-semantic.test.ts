// Stage 1 semantic repairs (red-first): PR changed-file pagination, 403
// permission vs rate-limit distinction, explicit REST API version pin.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callGithubTool } from '../../src/github/github-domain.js';
import { SocialError } from '../../src/social/social-contract.js';

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

type FetchMock = (input: string | URL | Request, init?: RequestInit) => Promise<Response> | Response;

async function withFetch<T>(mock: FetchMock, fn: () => Promise<T>): Promise<T> {
  const saved = globalThis.fetch;
  globalThis.fetch = mock as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = saved;
  }
}

async function expectGithubError(code: string, fn: () => Promise<unknown>): Promise<SocialError> {
  try {
    await fn();
  } catch (error) {
    assert.ok(error instanceof SocialError, `expected SocialError, got ${String(error)}`);
    assert.equal(error.code, code);
    return error;
  }
  throw new Error(`expected SocialError(${code}), but nothing threw`);
}

function pullFileRow(path: string) {
  return { filename: path, status: 'modified', additions: 1, deletions: 0 };
}

function pullFilesUrl() {
  return { action: 'pulls', owner: 'octo', repo: 'kit', number: 7, files: true, limit: 2 } as const;
}

// PR changed-file listing must paginate like every other list: per_page from
// request.limit, page pinned by the cursor, truthful hasMore via Link.
test('stage1: pull files sends per_page/page and reports hasMore from Link', async () => {
  const seen: string[] = [];
  const result = await withFetch(async (input) => {
    const url = String(input);
    seen.push(url);
    assert.match(url, /\/repos\/octo\/kit\/pulls\/7\/files/);
    return jsonResponse([pullFileRow('a.ts'), pullFileRow('b.ts')], 200, {
      link: '<https://api.github.com/repos/octo/kit/pulls/7/files?per_page=2&page=2>; rel="next"',
    });
  }, () => callGithubTool({ ...pullFilesUrl() }, { env: {} }));
  const requested = new URL(seen[0]!);
  assert.equal(requested.searchParams.get('per_page'), '2');
  assert.equal(requested.searchParams.get('page'), '1');
  const details = result.details as Record<string, unknown>;
  const pagination = details.pagination as Record<string, unknown>;
  assert.equal(pagination.hasMore, true);
  assert.equal(typeof pagination.nextCursor, 'string');
});

// A follow-up page pinned by the cursor must request page 2 (no silent
// first-page replay), and a missing Link next must report hasMore false.
test('stage1: pull files cursor pins page 2; terminal page hasMore false', async () => {
  const first = await withFetch(async () => jsonResponse(
    [pullFileRow('a.ts'), pullFileRow('b.ts')],
    200,
    { link: '<https://api.github.com/x?page=2>; rel="next"' },
  ), () => callGithubTool({ ...pullFilesUrl() }, { env: {} }));
  const cursor = (first.details as Record<string, unknown>).pagination as Record<string, unknown>;
  assert.equal(typeof cursor.nextCursor, 'string');

  const seen: string[] = [];
  const second = await withFetch(async (input) => {
    seen.push(String(input));
    return jsonResponse([pullFileRow('c.ts')]);
  }, () => callGithubTool(
    { ...pullFilesUrl(), cursor: cursor.nextCursor as string },
    { env: {} },
  ));
  assert.equal(new URL(seen[0]!).searchParams.get('page'), '2');
  const pagination = (second.details as Record<string, unknown>).pagination as Record<string, unknown>;
  assert.equal(pagination.hasMore, false);
  assert.equal(pagination.nextCursor, undefined);
});

// A bare 403 (no rate-limit headers) is a permission failure, not quota
// exhaustion — and must not leak the upstream body.
test('stage1: bare 403 maps to upstream_error without body echo', async () => {
  const err = await expectGithubError('upstream_error', () => withFetch(async () => (
    new Response('SECRET-BODY-MARKER', { status: 403 })
  ), () => callGithubTool({ action: 'repo', owner: 'octo', repo: 'kit' }, { env: {} })));
  assert.doesNotMatch(err.message, /SECRET-BODY-MARKER/);
  assert.doesNotMatch(err.message, /api\.github\.com/);
});

// 403 with exhausted quota headers stays rate_limited.
test('stage1: 403 with x-ratelimit-remaining 0 stays rate_limited', async () => {
  await expectGithubError('rate_limited', () => withFetch(async () => (
    new Response('SECRET-BODY-MARKER', { status: 403, headers: { 'x-ratelimit-remaining': '0' } })
  ), () => callGithubTool({ action: 'repo', owner: 'octo', repo: 'kit' }, { env: {} })));
});

// 403 with remaining quota is permission, not rate limiting.
test('stage1: 403 with remaining quota maps to upstream_error', async () => {
  const err = await expectGithubError('upstream_error', () => withFetch(async () => (
    new Response('SECRET-BODY-MARKER', { status: 403, headers: { 'x-ratelimit-remaining': '42' } })
  ), () => callGithubTool({ action: 'repo', owner: 'octo', repo: 'kit' }, { env: {} })));
  assert.doesNotMatch(err.message, /SECRET-BODY-MARKER/);
});

// Secondary rate limits arrive as 403/429 with a secondary-rate message
// and may carry nonzero remaining quota with no Retry-After hint (per
// https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api).
// Headers alone cannot classify them: the inconclusive-403 body probe must.
test('stage1: 403 secondary-rate message maps to rate_limited despite remaining quota', async () => {
  let calls = 0;
  const err = await expectGithubError('rate_limited', () => withFetch(async () => {
    calls += 1;
    return new Response(
      JSON.stringify({ message: 'You have exceeded a secondary rate limit. Please wait a few minutes before you try again.' }),
      { status: 403, headers: { 'x-ratelimit-remaining': '42', 'content-type': 'application/json' } },
    );
  }, () => callGithubTool({ action: 'repo', owner: 'octo', repo: 'kit' }, { env: {} })));
  assert.equal(calls, 1, 'single attempt: no automatic retry on rate_limited');
  assert.doesNotMatch(err.message, /secondary rate limit/);
  assert.doesNotMatch(err.message, /api\.github\.com/);
});

// A 403 permission denial carries a non-rate message: still upstream_error,
// with the body never echoed into the error.
test('stage1: 403 permission message maps to upstream_error without body echo', async () => {
  const err = await expectGithubError('upstream_error', () => withFetch(async () => (
    new Response(
      JSON.stringify({ message: 'SECRET-PERMISSION-MARKER: Resource not accessible by integration' }),
      { status: 403, headers: { 'x-ratelimit-remaining': '42', 'content-type': 'application/json' } },
    )
  ), () => callGithubTool({ action: 'repo', owner: 'octo', repo: 'kit' }, { env: {} })));
  assert.doesNotMatch(err.message, /SECRET-PERMISSION-MARKER/);
  assert.doesNotMatch(JSON.stringify(err.cause ?? {}), /SECRET-PERMISSION-MARKER/);
});

// A malformed 403 body cannot prove a secondary limit: upstream_error,
// never a body echo and never a misclassified rate_limited.
test('stage1: 403 malformed body maps to upstream_error without body echo', async () => {
  const err = await expectGithubError('upstream_error', () => withFetch(async () => (
    new Response('SECRET-MALFORMED-MARKER{{{not json', { status: 403 })
  ), () => callGithubTool({ action: 'repo', owner: 'octo', repo: 'kit' }, { env: {} })));
  assert.doesNotMatch(err.message, /SECRET-MALFORMED-MARKER/);
});

// An oversize 403 body cannot prove a secondary limit either: the bounded
// probe rejects it and the classification stays upstream_error.
test('stage1: 403 oversize body maps to upstream_error without body echo', async () => {
  const err = await expectGithubError('upstream_error', () => withFetch(async () => (
    new Response(
      JSON.stringify({ message: `SECRET-OVERSIZE-MARKER:${'x'.repeat(20000)}` }),
      { status: 403, headers: { 'content-type': 'application/json' } },
    )
  ), () => callGithubTool({ action: 'repo', owner: 'octo', repo: 'kit' }, { env: {} })));
  assert.doesNotMatch(err.message, /SECRET-OVERSIZE-MARKER/);
});

// Every api.github.com request pins the explicit supported REST API version.
test('stage1: requests pin X-GitHub-Api-Version 2022-11-28', async () => {
  const seen: Array<Record<string, string>> = [];
  await withFetch(async (input, init) => {
    void input;
    seen.push({ ...(init?.headers as Record<string, string>) });
    return jsonResponse({
      id: 1,
      name: 'kit',
      full_name: 'octo/kit',
      html_url: 'https://github.com/octo/kit',
    });
  }, () => callGithubTool({ action: 'repo', owner: 'o', repo: 'r' }, { env: {} }));
  assert.equal(seen[0]?.['X-GitHub-Api-Version'], '2022-11-28');
});
