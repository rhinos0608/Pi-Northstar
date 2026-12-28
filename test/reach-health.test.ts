import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { reachCheckChoices, parseReachCheck, ReachHealthMonitor, REACH_CHECK_TTL_MS, reachHealth } from '../src/reach-health.js';
import { buildNorthstarResult, type NorthstarEntityV1 } from '../src/result-contract.js';
import { backendCapability, channelCapability } from '../src/capabilities.js';
import { SocialError } from '../src/social/social-contract.js';
import { executeSocial } from '../src/social/social.js';
import { createV2exWorker } from '../src/social/social-v2ex.js';
import { executeMedia } from '../src/media/media.js';
import { callReachTool } from '../src/reach-tools.js';

const request = { channel: 'v2ex', action: 'get_community' };
const env = { V2EX_PAT: 'secret-canary' };
const entity: NorthstarEntityV1 = { entityVersion: 1, kind: 'social_community', id: 'fixture', source: 'v2ex', title: 'private payload canary', url: 'https://www.v2ex.com/go/programmer' };
function result(channel = 'v2ex', action = 'get_community', backend = 'v2ex-api-v2', entities = [entity], partial = false, tool = 'social') {
  const envelope = buildNorthstarResult({ request: { tool, channel, action, source: backend }, outcomes: [{ source: channel, backend, entities, partial }] });
  return { content: [{ type: 'text', text: 'raw content should never be retained' }], details: { backend, northstar: envelope } };
}

function fresh(snapshot: Awaited<ReturnType<ReachHealthMonitor['check']>>) {
  assert.equal(snapshot.freshness, 'fresh');
  return snapshot.observation;
}

test('check choices are explicit registry-validated native read fixtures; no arbitrary targets or browser actions', () => {
  const choices = reachCheckChoices();
  assert.ok(choices.length >= 8);
  for (const choice of choices) {
    const parsed = parseReachCheck(choice);
    const capability = channelCapability(parsed.channel);
    assert.ok(capability);
    assert.ok(capability.actions.some(a => a.action === parsed.action && a.readOnly));
    const backends = capability.backends.filter(b => b.actions.includes(parsed.action));
    assert.ok(backends.length > 0 && backends.every(b => b.mode !== 'external'));
  }
  for (const invalid of ['v2ex get_notifications', 'browser navigate', 'twitter search', 'youtube details arbitrary-id', 'rss feed https://example.org/secret', 'youtube details --authenticated', 'v2ex follow', 'v2ex topic', 'v2ex get_community --all']) {
    assert.throws(() => parseReachCheck(invalid));
  }
});

test('checks are opt-in, action-scoped and observational; no secrets, content, fingerprint or exceptions surfaced', async () => {
  let calls = 0;
  const monitor = new ReachHealthMonitor(async (tool, args, inputEnv) => {
    ++calls;
    assert.equal(tool, 'social');
    assert.deepEqual(args, { platform: 'v2ex', action: 'get_community', community: 'programmer', limit: 1 });
    assert.equal(inputEnv.V2EX_PAT, env.V2EX_PAT);
    return result();
  });
  assert.equal(monitor.snapshots('v2ex', 'get_community', env)[0]?.freshness, 'not_checked');
  assert.equal(calls, 0);
  const reports = await monitor.check(request, env);
  assert.equal(fresh(reports).status, 'healthy');
  assert.equal(calls, 1);
  assert.equal(monitor.snapshots('v2ex', 'get_trending', env)[0]?.freshness, 'not_checked');
  assert.doesNotMatch(JSON.stringify([reports, monitor.snapshots('v2ex', undefined, env)]), /secret-canary|private payload|raw content|fingerprint|programmer/);
  assert.equal(calls, 1);
  await assert.rejects(() => monitor.check({ channel: 'v2ex', action: 'get_notifications' }, env), /unconfirmed/);
  assert.equal(calls, 1);
});

test('TTL, config rotations, and regressions preserve honest last-working evidence and recovery', async () => {
  let now = 100;
  let fail = false;
  const monitor = new ReachHealthMonitor(async () => {
    if (fail) throw new SocialError('rate_limited', 'sensitive exception private-token', { backend: 'v2ex-api-v2' });
    return result();
  }, () => now);
  const first = fresh(await monitor.check(request, env));
  assert.equal(first.checkedAt, now);
  assert.equal(first.expiresAt, now + REACH_CHECK_TTL_MS);
  assert.equal(first.regression, false);
  now += REACH_CHECK_TTL_MS;
  assert.equal(monitor.snapshots('v2ex', request.action, env)[0]?.freshness, 'stale');
  const changed = monitor.snapshots('v2ex', request.action, { V2EX_PAT: 'rotated-canary' })[0];
  assert.equal(changed?.freshness, 'stale');
  assert.ok(changed?.freshness === 'stale' && changed.reason === 'configuration_changed');
  fail = true;
  const failure = fresh(await monitor.check(request, env));
  assert.equal(failure.regression, true);
  assert.equal(failure.code, 'rate_limited');
  assert.equal(failure.lastWorkingAt, first.checkedAt);
  assert.doesNotMatch(JSON.stringify(failure), /sensitive exception|private-token/);
  now += 60_000;
  assert.equal(fresh(await monitor.check(request, env)).regression, true);
  now += 60_000;
  fail = false;
  assert.equal(fresh(await monitor.check(request, env)).recovered, true);
  fail = true;
  assert.equal(fresh(await monitor.check(request, { V2EX_PAT: 'rotated-canary' })).regression, false);
});

test('invalid envelopes, undeclared backend IDs and public-empty fixtures are not healthy; private empty is valid', async () => {
  let value = result('v2ex', 'get_community', 'v2ex-api-v2', []);
  const monitor = new ReachHealthMonitor(async () => value);
  assert.equal(fresh(await monitor.check(request, env)).status, 'inconclusive');
  value = result('v2ex', 'get_community', 'secret-unknown-backend');
  const bad = fresh(await monitor.check(request, env));
  assert.equal(bad.code, 'invalid_backend_response');
  assert.doesNotMatch(JSON.stringify(bad), /secret-unknown-backend/);
  value = result('v2ex', 'get_notifications', 'v2ex-api-v2', []);
  assert.equal(fresh(await monitor.check(parseReachCheck('v2ex get_notifications --authenticated'), env)).status, 'healthy');
});

test('positive fallback is degraded; failed sibling identities require known registry entries', async () => {
  const query = { channel: 'youtube', action: 'details' };
  const ytEntity: NorthstarEntityV1 = { ...entity, kind: 'video', source: 'youtube', url: 'https://www.youtube.com/watch?v=jNQXAC9IVRw' };
  let useFallback = false;
  const monitor = new ReachHealthMonitor(async () => {
    const backend = useFallback ? 'youtube-oembed' : 'youtube-data-api';
    const value = result('youtube', 'details', backend, [ytEntity], false, 'media');
    return { ...value, details: { ...value.details, backendAttempts: useFallback ? [
      { backend: 'youtube-data-api', stage: 'execute', outcome: 'retryable_failure', code: 'upstream_error', reason: 'invalid_json', raw: 'private-query' },
      { backend: 'secret-unknown', stage: 'execute', outcome: 'retryable_failure' },
      { backend: 'youtube-oembed', stage: 'normalize', outcome: 'success', reason: 'secret-reason' },
    ] : [] } };
  });
  const config = { YOUTUBE_API_KEY: 'fake-key' };
  assert.ok(backendCapability('youtube', 'youtube-oembed'));
  assert.equal(fresh(await monitor.check(query, config)).status, 'healthy');
  useFallback = true;
  const fallback = fresh(await monitor.check(query, config));
  assert.equal(fallback.status, 'degraded');
  assert.equal(fallback.regression, true);
  assert.deepEqual(fallback.failedBackends, ['youtube-data-api']);
  assert.deepEqual(fallback.attempts, [{ backend: 'youtube-data-api', stage: 'execute', outcome: 'retryable_failure', code: 'upstream_error', reason: 'invalid_json' }, { backend: 'youtube-oembed', stage: 'normalize', outcome: 'success' }]);
  assert.doesNotMatch(JSON.stringify(fallback), /secret-unknown|private-query|fake-key|secret-reason/);
});

test('working baseline advances while degraded but preserves healthy evidence across repeated regressions', async () => {
  let now = 100;
  let partial = true;
  const monitor = new ReachHealthMonitor(async () => result('v2ex', 'get_community', 'v2ex-api-v2', [entity], partial), () => now);
  const first = fresh(await monitor.check(request, env));
  assert.equal(first.status, 'degraded');
  assert.equal(first.lastWorkingAt, 100);
  assert.equal(first.regression, false);
  now = 200;
  assert.equal(fresh(await monitor.check(request, env)).lastWorkingAt, 200);
  partial = false;
  now = 300;
  const healthy = fresh(await monitor.check(request, env));
  assert.equal(healthy.recovered, false);
  assert.equal(healthy.lastWorkingAt, 300);
  partial = true;
  now = 400;
  const regression = fresh(await monitor.check(request, env));
  assert.equal(regression.regression, true);
  assert.equal(regression.lastWorkingAt, 300);
  now = 500;
  assert.equal(fresh(await monitor.check(request, env)).lastWorkingAt, 300);
  partial = false;
  now = 600;
  const recovered = fresh(await monitor.check(request, env));
  assert.equal(recovered.recovered, true);
  assert.equal(recovered.lastWorkingAt, 600);
});

test('cancellation does not overwrite prior health; identical concurrent live checks cannot overlap', async () => {
  let started = 0;
  let wait = false;
  const monitor = new ReachHealthMonitor(async (_tool, _args, _env, signal) => {
    ++started;
    if (wait) await sleep(1000, undefined, { signal });
    return result();
  });
  const previous = await monitor.check(request, env);
  wait = true;
  const controller = new AbortController();
  const pending = monitor.check(request, env, controller.signal);
  await assert.rejects(() => monitor.check(request, env), /in progress/);
  controller.abort();
  await assert.rejects(pending, /cancelled/);
  assert.equal(started, 2);
  assert.deepEqual(monitor.snapshots('v2ex', request.action, env)[0], previous);
});

test('cancellation before dispatch does not call the runner or record health', async () => {
  let calls = 0;
  const monitor = new ReachHealthMonitor(async () => { ++calls; return result(); });
  const controller = new AbortController();
  const pending = monitor.check(request, env, controller.signal);
  controller.abort();
  await assert.rejects(pending, /cancelled/);
  assert.equal(calls, 0);
  assert.equal(monitor.snapshots('v2ex', request.action, env)[0]?.freshness, 'not_checked');
});

test('timeout is recorded separately from user abort; in-flight configuration change discards response', async () => {
  const monitor = new ReachHealthMonitor(async (_tool, _args, _env, signal) => {
    await sleep(300, undefined, { signal });
    return result();
  }, Date.now, 5);
  assert.equal(fresh(await monitor.check(request, env)).code, 'timeout');
  const mutable = { V2EX_PAT: 'first' };
  const changed = new ReachHealthMonitor(async () => { mutable.V2EX_PAT = 'second'; return result(); });
  await assert.rejects(() => changed.check(request, mutable), /configuration changed/);
  assert.equal(changed.snapshots('v2ex', request.action, mutable)[0]?.freshness, 'not_checked');
});

test('caller abort coincident with deadline wins without recording a timeout', async () => {
  const controller = new AbortController();
  let finish: ((value: ReturnType<typeof result>) => void) | undefined;
  const monitor = new ReachHealthMonitor((_tool, _args, _env, signal) => {
    signal.addEventListener('abort', () => controller.abort(), { once: true });
    return new Promise(resolve => { finish = resolve; });
  }, Date.now, 15);
  const pending = monitor.check(request, env, controller.signal);
  try {
    await assert.rejects(pending, /cancelled/);
    assert.equal(monitor.snapshots('v2ex', request.action, env)[0]?.freshness, 'not_checked');
    await assert.rejects(() => monitor.check(request, env), /in progress/);
  } finally {
    finish?.(result());
  }
});

test('non-cooperative runner cannot defeat deadline or cancellation and remains single-flight until settled', async () => {
  let finish: ((value: ReturnType<typeof result>) => void) | undefined;
  let calls = 0;
  const monitor = new ReachHealthMonitor(() => {
    ++calls;
    return new Promise(resolve => { finish = resolve; });
  }, Date.now, 15);
  const pendingTimeout = monitor.check(request, env);
  const settled = await Promise.race([pendingTimeout.then(() => true), sleep(80).then(() => false)]);
  if (!settled) finish!(result()); // Release the test runner on a red deadline assertion.
  assert.equal(settled, true, 'check must return by its deadline even if the runner ignores abort');
  const timeout = fresh(await pendingTimeout);
  assert.equal(timeout.code, 'timeout');
  await assert.rejects(() => monitor.check(request, env), /in progress/);
  assert.equal(calls, 1);
  finish!(result());
  await sleep(0);
  assert.deepEqual(fresh(monitor.snapshots('v2ex', request.action, env)[0]!), timeout);

  const controller = new AbortController();
  const pending = monitor.check(request, env, controller.signal);
  await sleep(0); // This branch exercises cancellation after dispatch.
  assert.equal(calls, 2);
  controller.abort();
  const cancelled = await Promise.race([pending.then(() => true, () => true), sleep(80).then(() => false)]);
  if (!cancelled) finish!(result());
  assert.equal(cancelled, true, 'user cancellation must return even if the runner ignores abort');
  await assert.rejects(pending, /cancelled/);
  await assert.rejects(() => monitor.check(request, env), /in progress/);
  finish!(result());
  await sleep(0);
  assert.equal(calls, 2);
  assert.deepEqual(fresh(monitor.snapshots('v2ex', request.action, env)[0]!), timeout);
});

test('single-flight ownership spans typed rate-limit settlement through observation commit', async () => {
  let finish!: (error: unknown) => void;
  let calls = 0;
  let triggerSecond = false;
  let secondCheck: Promise<unknown> | undefined;
  const monitor = new ReachHealthMonitor(() => {
    ++calls;
    return new Promise((_resolve, reject) => { finish = reject; });
  }, () => {
    if (triggerSecond) {
      triggerSecond = false;
      secondCheck = monitor.check(request, env);
    }
    return 100;
  });
  const first = monitor.check(request, env);
  await Promise.resolve();
  await Promise.resolve();
  triggerSecond = true;
  finish(new SocialError('rate_limited', 'upstream secret', { backend: 'v2ex-api-v2' }));
  await first;
  assert.ok(secondCheck);
  await assert.rejects(secondCheck, /in progress/);
  assert.equal(calls, 1);
  assert.equal(fresh(monitor.snapshots('v2ex', request.action, env)[0]!).cooldownUntil, 60_100);
});

test('typed rate-limit pressure sets a visible per-action cooldown that expires or resets on config rotation', async () => {
  let now = 100;
  let calls = 0;
  const monitor = new ReachHealthMonitor(async () => {
    ++calls;
    throw new SocialError('rate_limited', 'upstream secret', { backend: 'v2ex-api-v2' });
  }, () => now);
  const first = fresh(await monitor.check(request, env));
  assert.equal(first.cooldownUntil, 60_100);
  await assert.rejects(() => monitor.check(request, env), /cooldown.*60100/);
  assert.equal(calls, 1);
  assert.equal(fresh(monitor.snapshots('v2ex', request.action, env)[0]!).cooldownUntil, 60_100);
  now = 60_100;
  await monitor.check(request, env);
  assert.equal(calls, 2);
  now = 60_101;
  const rotated = { V2EX_PAT: 'rotated-canary' };
  assert.equal(monitor.snapshots('v2ex', request.action, rotated)[0]?.freshness, 'stale');
  await monitor.check(request, rotated);
  assert.equal(calls, 3);
});

test('fixed public V2EX profile exercises the registered legacy worker and rejects malformed upstream data', async () => {
  assert.ok(reachCheckChoices().includes('v2ex get_profile'));
  const urls: string[] = [];
  let payload: unknown = { username: 'Livid', tagline: 'unretained profile content' };
  const worker = createV2exWorker({ env: {}, fetchJson: async (url) => {
    urls.push(url);
    return payload;
  } });
  const monitor = new ReachHealthMonitor((_tool, args, config, signal) => executeSocial(args, { env: config, workers: { v2ex: worker }, signal }));
  const first = fresh(await monitor.check(parseReachCheck('v2ex get_profile'), {}));
  assert.equal(first.status, 'healthy');
  assert.equal(first.backend, 'v2ex-legacy-api');
  assert.deepEqual(urls, ['https://www.v2ex.com/api/members/show.json?username=Livid']);
  assert.doesNotMatch(JSON.stringify(first), /Livid|unretained profile content/);
  payload = { invalid: true };
  const malformed = fresh(await monitor.check(parseReachCheck('v2ex get_profile'), {}));
  assert.equal(malformed.status, 'failed');
  assert.notEqual(malformed.code, undefined);
  assert.equal(urls.length, 2);
});

test('real V2EX worker plan, normalization and envelope validate a typed empty notifications response', async () => {
  const seen: string[] = [];
  const worker = createV2exWorker({ env, fetchJson: async (url, headers) => {
    seen.push(url);
    assert.equal(headers.authorization, 'Bearer secret-canary');
    assert.match(url, /^https:\/\/www\.v2ex\.com\/api\/v2\/notifications\?p=1$/);
    return { success: true, result: [], page: 1, total: 0, per_page: 20 };
  } });
  const monitor = new ReachHealthMonitor((_tool, args, config, signal) => executeSocial(args, { env: config, workers: { v2ex: worker }, signal }));
  const observation = fresh(await monitor.check(parseReachCheck('v2ex get_notifications --authenticated'), env));
  assert.equal(observation.status, 'healthy');
  assert.equal(observation.backend, 'v2ex-api-v2');
  assert.equal(seen.length, 1);
});

test('real media path checks RSS with one fixed URL and validates normalized entities without retaining content', async () => {
  const previousFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async (url) => {
    ++requests;
    assert.equal(String(url), 'https://www.rfc-editor.org/rfcrss.xml');
    return new Response('<rss><channel><item><title>fixture article</title><link>https://www.rfc-editor.org/rfc/rfc9000</link></item></channel></rss>', { headers: { 'content-type': 'application/rss+xml' } });
  };
  try {
    const monitor = new ReachHealthMonitor((tool, args, config, signal) => executeMedia(tool, args, { env: config, signal, lookup: async () => [{ address: '93.184.216.34', family: 4 }] }));
    const observation = fresh(await monitor.check(parseReachCheck('rss feed'), {}));
    assert.equal(observation.status, 'healthy');
    assert.equal(observation.backend, 'native-rss-atom');
    assert.equal(requests, 1);
    assert.doesNotMatch(JSON.stringify(observation), /fixture article|rfc9000/);
  } finally { globalThis.fetch = previousFetch; }
});

test('real registered slash command lists checks, runs only named action and exposes result through passive status', async () => {
  const previous = { PI_SEARCH_BOOTSTRAP: process.env.PI_SEARCH_BOOTSTRAP, V2EX_PAT: process.env.V2EX_PAT };
  process.env.PI_SEARCH_BOOTSTRAP = 'off';
  process.env.V2EX_PAT = '';
  type Command = { handler: (args: string, ctx: unknown) => Promise<void> };
  const commands = new Map<string, Command>();
  const tools: string[] = [];
  try {
    const mod = await import('../src/index.js');
    (mod.default as (pi: unknown) => void)({ on: () => {}, registerTool: (d: { name: string }) => tools.push(d.name), registerCommand: (name: string, command: Command) => commands.set(name, command) });
    const check = commands.get('reach-check');
    assert.ok(check);
    assert.ok(!tools.includes('reach_check'));
    assert.equal(await callReachTool('reach_check', {}, { env: {} }), undefined);
    let text = '';
    const ctx = { hasUI: true, ui: { editor: async (_title: string, value: string) => { text = value; } } };
    const previousFetch = globalThis.fetch;
    globalThis.fetch = async () => { throw new Error('unexpected network'); };
    try {
      await check.handler('', ctx);
      assert.match(text, /v2ex get_community/);
      assert.match(text, /v2ex get_profile/);
      assert.equal(reachHealth.snapshots('v2ex', 'get_community', {})[0]?.freshness, 'not_checked');
      await check.handler('v2ex get_community', ctx);
      assert.match(text, /authentication_required/);
      // Match the effective env (including empty credential & proxy settings).
      const status = await callReachTool('reach_status', { family: 'social', action: 'get_community' }, { env: { ...process.env, PATH: '/nonexistent' } });
      const channel = (status?.details as { channels: Array<{ name: string; liveChecks?: unknown }> }).channels.find(c => c.name === 'v2ex');
      assert.match(JSON.stringify(channel?.liveChecks), /authentication_required/);
      assert.match(JSON.stringify(channel?.liveChecks), /fresh/);
    } finally { globalThis.fetch = previousFetch; }
  } finally {
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
});


test('exhausted real V2EX worker retains the safe per-backend failure code, not the provider exception', async () => {
  const worker = createV2exWorker({ env, fetchJson: async () => { throw new SocialError('rate_limited', 'fake secret diagnostic should not escape'); } });
  const monitor = new ReachHealthMonitor((_tool, args, config, signal) => executeSocial(args, { env: config, workers: { v2ex: worker }, signal }));
  const observation = fresh(await monitor.check(parseReachCheck('v2ex get_community'), env));
  assert.equal(observation.status, 'failed');
  assert.equal(observation.code, 'backend_unavailable');
  assert.deepEqual(observation.attempts, [{ backend: 'v2ex-api-v2', stage: 'execute', outcome: 'retryable_failure', code: 'rate_limited' }]);
  assert.ok(observation.cooldownUntil && observation.cooldownUntil > observation.checkedAt);
  assert.doesNotMatch(JSON.stringify(observation), /fake secret diagnostic|secret-canary/);
});
