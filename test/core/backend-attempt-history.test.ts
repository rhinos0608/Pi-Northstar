import assert from 'node:assert/strict';
import { test } from 'node:test';
import { recordBackendAttempt, safeAttemptCode, safeAttemptCodeValue, safeFailureSummary, type BackendAttempt } from '../../src/core/backend-attempt-history.js';
import { SocialError } from '../../src/social/social-core.js';

test('attempt diagnostics accept only closed codes and never stringify errors', () => {
  const secret = 'cookie=secret; https://internal.example/path?q=private';
  assert.equal(safeAttemptCode(new Error(secret)), 'untyped_error');
  assert.equal(safeAttemptCodeValue(secret), 'untyped_error');
  assert.equal(safeAttemptCodeValue('rate_limited'), 'rate_limited');
  assert.equal(safeAttemptCode(new SocialError('rate_limited', secret)), 'rate_limited');
  const forged = new SocialError('upstream_error', secret);
  Object.assign(forged, { code: secret });
  assert.equal(safeAttemptCode(forged), 'untyped_error');
  const history: BackendAttempt[] = [{ backend: 'primary', stage: 'execute', outcome: 'retryable_failure', code: safeAttemptCode(forged) }];
  assert.equal(safeFailureSummary(history), 'primary: untyped_error');
  assert.doesNotMatch(JSON.stringify(history), /secret|internal\.example|private/);
});

test('attempt diagnostics retain only the latest sixteen records', () => {
  const history: BackendAttempt[] = [];
  for (let index = 0; index < 20; index++) {
    recordBackendAttempt(history, { backend: `known-${index}`, stage: 'execute', outcome: 'retryable_failure', code: 'upstream_error' });
  }
  assert.equal(history.length, 16);
  assert.equal(history[0]?.backend, 'known-4');
  assert.equal(history.at(-1)?.backend, 'known-19');
});
