import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SocialError } from '../src/social/social-contract.js';

test('social fetch map: twitter status -> get_thread', async () => {
  const { parseSocialFetchUrl } = await import('../src/native-fetch.js');
  assert.deepEqual(parseSocialFetchUrl('https://x.com/someuser/status/123456789'), {
    platform: 'twitter',
    action: 'get_thread',
    selectors: { postId: '123456789' },
  });
  assert.deepEqual(parseSocialFetchUrl('https://twitter.com/someuser/status/987'), {
    platform: 'twitter',
    action: 'get_thread',
    selectors: { postId: '987' },
  });
});

test('social fetch map: reddit post -> get_thread, community -> get_community, user -> get_profile', async () => {
  const { parseSocialFetchUrl } = await import('../src/native-fetch.js');
  assert.deepEqual(parseSocialFetchUrl('https://www.reddit.com/r/rust/comments/abc123/title_slug/'), {
    platform: 'reddit',
    action: 'get_thread',
    selectors: { postId: 'abc123' },
  });
  assert.deepEqual(parseSocialFetchUrl('https://www.reddit.com/r/rust/'), {
    platform: 'reddit',
    action: 'get_community',
    selectors: { community: 'rust' },
  });
  assert.deepEqual(parseSocialFetchUrl('https://www.reddit.com/user/spez/'), {
    platform: 'reddit',
    action: 'get_profile',
    selectors: { user: 'spez' },
  });
});

test('social fetch map: v2ex topic, community, member', async () => {
  const { parseSocialFetchUrl } = await import('../src/native-fetch.js');
  assert.deepEqual(parseSocialFetchUrl('https://www.v2ex.com/t/123456'), {
    platform: 'v2ex',
    action: 'get_topic',
    selectors: { topic: '123456' },
  });
  assert.deepEqual(parseSocialFetchUrl('https://www.v2ex.com/go/rust'), {
    platform: 'v2ex',
    action: 'get_community',
    selectors: { community: 'rust' },
  });
  assert.deepEqual(parseSocialFetchUrl('https://www.v2ex.com/member/livid'), {
    platform: 'v2ex',
    action: 'get_profile',
    selectors: { user: 'livid' },
  });
});

test('social fetch map: xhs note -> get_post, xhs profile -> get_profile', async () => {
  const { parseSocialFetchUrl } = await import('../src/native-fetch.js');
  assert.deepEqual(
    parseSocialFetchUrl('https://www.xiaohongshu.com/explore/64a1b2c3000000001a02b3c4'),
    {
      platform: 'xiaohongshu',
      action: 'get_post',
      selectors: { postId: '64a1b2c3000000001a02b3c4' },
    },
  );
  assert.deepEqual(parseSocialFetchUrl('https://www.xiaohongshu.com/user/profile/5f1234567890abcdef123456'), {
    platform: 'xiaohongshu',
    action: 'get_profile',
    selectors: { user: '5f1234567890abcdef123456' },
  });
});

test('social fetch map: twitter/instagram profiles -> get_profile', async () => {
  const { parseSocialFetchUrl } = await import('../src/native-fetch.js');
  assert.deepEqual(parseSocialFetchUrl('https://x.com/someuser'), {
    platform: 'twitter',
    action: 'get_profile',
    selectors: { user: 'someuser' },
  });
  assert.deepEqual(parseSocialFetchUrl('https://www.instagram.com/some.user_1/'), {
    platform: 'instagram',
    action: 'get_profile',
    selectors: { user: 'some.user_1' },
  });
});

test('social fetch map: facebook/linkedin profiles -> get_profile', async () => {
  const { parseSocialFetchUrl } = await import('../src/native-fetch.js');
  assert.deepEqual(parseSocialFetchUrl('https://www.linkedin.com/in/some-handle/'), {
    platform: 'linkedin',
    action: 'get_profile',
    selectors: { user: 'some-handle' },
  });
  assert.deepEqual(parseSocialFetchUrl('https://www.facebook.com/people/Jane-Doe/123456789/'), {
    platform: 'facebook',
    action: 'get_profile',
    selectors: { user: '123456789' },
  });
  assert.deepEqual(parseSocialFetchUrl('https://www.facebook.com/profile.php?id=123456789'), {
    platform: 'facebook',
    action: 'get_profile',
    selectors: { user: '123456789' },
  });
  assert.deepEqual(parseSocialFetchUrl('https://www.facebook.com/zuckfan.page/'), {
    platform: 'facebook',
    action: 'get_profile',
    selectors: { user: 'zuckfan.page' },
  });
});

test('social fetch map: facebook/linkedin non-profile shapes decline to page fallback', async () => {
  const { parseSocialFetchUrl } = await import('../src/native-fetch.js');
  // /groups/:id must ALWAYS decline: get_community ignores the selector.
  assert.equal(parseSocialFetchUrl('https://www.facebook.com/groups/123456/'), undefined);
  assert.equal(parseSocialFetchUrl('https://www.facebook.com/groups/'), undefined);
  // Reserved/account paths must never become a profile.
  assert.equal(parseSocialFetchUrl('https://www.facebook.com/marketplace/'), undefined);
  assert.equal(parseSocialFetchUrl('https://www.facebook.com/watch/'), undefined);
  assert.equal(parseSocialFetchUrl('https://www.facebook.com/profile.php'), undefined);
  assert.equal(parseSocialFetchUrl('https://www.facebook.com/zuckfan.page/photos/'), undefined);
  // LinkedIn non-/in shapes and invalid handles decline.
  assert.equal(parseSocialFetchUrl('https://www.linkedin.com/company/acme/'), undefined);
  assert.equal(parseSocialFetchUrl('https://www.linkedin.com/jobs/123/'), undefined);
  assert.equal(parseSocialFetchUrl('https://www.linkedin.com/in/'), undefined);
  assert.equal(parseSocialFetchUrl('https://www.linkedin.com/in/ab/'), undefined);
  // Host spoof never specializes.
  assert.equal(parseSocialFetchUrl('https://linkedin.com.evil.com/in/some-handle/'), undefined);
  assert.equal(parseSocialFetchUrl('https://facebook.com.evil.com/zuckfan.page/'), undefined);
});

test('social fetch map: facebook/linkedin profile dispatches validated selectors only', async () => {
  const { trySocialUrlFetch } = await import('../src/native-fetch.js');
  let seen: Record<string, unknown> | undefined;
  const fakeResult = { content: [{ type: 'text', text: 'profile' }], details: { provenance: 'social' } };
  const executor = async (input: Record<string, unknown>) => {
    seen = input;
    return fakeResult as never;
  };
  const out = await trySocialUrlFetch(
    'https://www.linkedin.com/in/some-handle/',
    { env: {} },
    executor,
  );
  assert.equal(out, fakeResult);
  assert.deepEqual(seen, { platform: 'linkedin', action: 'get_profile', user: 'some-handle' });
  assert.ok(!('url' in seen!));
});

test('social fetch map: ambiguous exclusions decline to page fallback', async () => {
  const { parseSocialFetchUrl } = await import('../src/native-fetch.js');
  // Shortlinks need redirect resolution: never invent IDs.
  assert.equal(parseSocialFetchUrl('https://redd.it/abc123'), undefined);
  assert.equal(parseSocialFetchUrl('https://xhslink.com/aBcDeF'), undefined);
  // Facebook groups never route through get_community (no verified adapter op).
  assert.equal(parseSocialFetchUrl('https://www.facebook.com/groups/123456/'), undefined);
  // Instagram has no post-detail action.
  assert.equal(parseSocialFetchUrl('https://www.instagram.com/p/ABC123xyz/'), undefined);
  assert.equal(parseSocialFetchUrl('https://www.instagram.com/reel/ABC123xyz/'), undefined);
  // No follower/feed/search/account-state mappings.
  assert.equal(parseSocialFetchUrl('https://x.com/someuser/followers'), undefined);
  assert.equal(parseSocialFetchUrl('https://x.com/search?q=test'), undefined);
  assert.equal(parseSocialFetchUrl('https://www.reddit.com/r/rust/hot/'), undefined);
  assert.equal(parseSocialFetchUrl('not a url'), undefined);
  assert.equal(parseSocialFetchUrl('https://example.com/some/page'), undefined);
});

test('social fetch map: non-content subdomains never specialize', async () => {
  const { parseSocialFetchUrl } = await import('../src/native-fetch.js');
  assert.equal(parseSocialFetchUrl('https://help.x.com/en'), undefined);
  assert.equal(parseSocialFetchUrl('https://about.instagram.com/blog'), undefined);
});

test('social fetch map: host spoof never specializes', async () => {
  const { parseSocialFetchUrl } = await import('../src/native-fetch.js');
  assert.equal(parseSocialFetchUrl('https://twitter.com.evil.com/someuser/status/123'), undefined);
  assert.equal(parseSocialFetchUrl('https://evil-twitter.com/someuser/status/123'), undefined);
  assert.equal(parseSocialFetchUrl('https://reddit.com.evil.com/r/rust/comments/abc/'), undefined);
  assert.equal(parseSocialFetchUrl('https://v2ex.com.evil.com/t/123'), undefined);
});

test('trySocialUrlFetch: mapped URL dispatches validated selectors only (no url, no secrets)', async () => {
  const { trySocialUrlFetch } = await import('../src/native-fetch.js');
  let seen: Record<string, unknown> | undefined;
  const fakeResult = { content: [{ type: 'text', text: 'thread' }], details: { provenance: 'social' } };
  const executor = async (input: Record<string, unknown>) => {
    seen = input;
    return fakeResult as never;
  };
  const out = await trySocialUrlFetch(
    'https://x.com/someuser/status/123',
    { env: { GITHUB_TOKEN: 'gh-secret', XHS_COOKIE: 'cookie-secret' } },
    executor,
  );
  assert.equal(out, fakeResult);
  assert.deepEqual(seen, { platform: 'twitter', action: 'get_thread', postId: '123' });
  assert.ok(!JSON.stringify(seen).includes('secret'));
  assert.ok(!('url' in seen!));
});

test('trySocialUrlFetch: unmapped URL stays page-fallback eligible', async () => {
  const { trySocialUrlFetch } = await import('../src/native-fetch.js');
  let called = false;
  const out = await trySocialUrlFetch('https://redd.it/abc123', { env: {} }, (async () => {
    called = true;
    throw new Error('must not dispatch');
  }) as never);
  assert.equal(out, undefined);
  assert.equal(called, false);
});

test('trySocialUrlFetch: classified failures never downgrade to page fallback', async () => {
  const { trySocialUrlFetch } = await import('../src/native-fetch.js');
  for (const code of ['authentication_required', 'permission_denied', 'upstream_error', 'rate_limited', 'not_found', 'backend_unavailable'] as const) {
    await assert.rejects(
      () =>
        trySocialUrlFetch('https://x.com/someuser/status/123', { env: {} }, (async () => {
          throw new SocialError(code, `${code} boom`);
        }) as never),
      (error: unknown) => error instanceof SocialError && error.code === code,
    );
  }
});

test('trySocialUrlFetch: no-eligible-backend mapping stays page-fallback eligible', async () => {
  const { trySocialUrlFetch } = await import('../src/native-fetch.js');
  const { executeSocial } = await import('../src/social/social.js');
  // With no workers configured, executeSocial marks the failure as
  // no-eligible-backend (nothing was dispatched), so the guarded page
  // reader stays eligible. A dispatched-but-failed backend_unavailable
  // without the marker still propagates (see classified-failures test).
  const out = await trySocialUrlFetch(
    'https://x.com/someuser/status/123',
    { env: {} },
    (async (input: Record<string, unknown>) => executeSocial(input as never, { workers: {} })) as never,
  );
  assert.equal(out, undefined);
});

test('trySocialUrlFetch: abort propagates', async () => {
  const { trySocialUrlFetch } = await import('../src/native-fetch.js');
  const controller = new AbortController();
  controller.abort();
  const abortError = new Error('Aborted');
  abortError.name = 'AbortError';
  await assert.rejects(
    () =>
      trySocialUrlFetch('https://x.com/someuser/status/123', { signal: controller.signal, env: {} }, (async () => {
        throw abortError;
      }) as never),
    (error: unknown) => error instanceof Error && error.name === 'AbortError',
  );
});

test('social fetch map: reddit canonical /comments/:id -> get_thread', async () => {
  const { parseSocialFetchUrl, trySocialUrlFetch } = await import('../src/native-fetch.js');
  assert.deepEqual(parseSocialFetchUrl('https://www.reddit.com/comments/abc123/'), {
    platform: 'reddit',
    action: 'get_thread',
    selectors: { postId: 'abc123' },
  });
  const fakeResult = { content: [{ type: 'text', text: 'thread' }], details: {} };
  let seen: Record<string, unknown> | undefined;
  const out = await trySocialUrlFetch(
    'https://www.reddit.com/comments/abc123/',
    { env: {} },
    (async (input: Record<string, unknown>) => { seen = input; return fakeResult as never; }) as never,
  );
  assert.equal(out, fakeResult);
  assert.deepEqual(seen, { platform: 'reddit', action: 'get_thread', postId: 'abc123' });
});
