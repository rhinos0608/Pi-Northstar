import assert from 'node:assert/strict';
import { test } from 'node:test';
import { recordBackendAttempt, safeAttemptCode, safeAttemptCodeValue, safeFailureSummary, type BackendAttempt } from '../../src/core/backend-attempt-history.js';
import { safeBackendFailureReasonValue, tagBackendFailure } from '../../src/core/backend-failure-reason.js';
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


test('failure reasons are code-owned, not inferred from exception text or arbitrary properties', () => {
  const error = Object.assign(new Error('Redirect rejected https://private.example?secret=1'), { reason: 'redirect_rejected' });
  const history: BackendAttempt[] = [];
  recordBackendAttempt(history, { backend: 'known', stage: 'execute', outcome: 'retryable_failure', code: 'upstream_error' }, error);
  assert.equal(history[0]?.reason, undefined);
  assert.equal(safeFailureSummary(history), 'known: upstream_error');
  tagBackendFailure(error, 'redirect_rejected');
  recordBackendAttempt(history, { backend: 'known', stage: 'execute', outcome: 'retryable_failure', code: 'upstream_error' }, error);
  assert.equal(history[1]?.reason, 'redirect_rejected');
  assert.equal(safeFailureSummary(history), 'known: upstream_error; known: upstream_error (Redirect rejected)');
  assert.doesNotMatch(JSON.stringify(history), /private|secret/);
  assert.equal(safeBackendFailureReasonValue('__proto__'), undefined);
  assert.equal(safeBackendFailureReasonValue('private.example'), undefined);
  const forged = tagBackendFailure(new Error('not tagged'), 'private.example' as never);
  recordBackendAttempt(history, { backend: 'known', stage: 'execute', outcome: 'retryable_failure', code: 'upstream_error' }, forged);
  assert.equal(history[2]?.reason, undefined);
});
