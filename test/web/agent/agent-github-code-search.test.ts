// Stage 1 semantic repair (red-first): auth-aware GitHub code-search
// admission. The coarse github capability stays keyless-usable for repo,
// tree, issue, and repo-search reads; only the code-search scope requires a
// token (per the search-code API contract).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  gatherActionAdmissibility,
  snapshotForJob,
} from '../../../src/web/agent/agent-capabilities.js';
import { intentToGatherActionLike } from '../../../src/web/agent/agent-gather-intents.js';

const EMPTY_ENV: Record<string, string | undefined> = {};

function tokenEnv(): Record<string, string | undefined> {
  return { GITHUB_TOKEN: 'tok' };
}

test('stage1: code-search scope maps to a gated github action', () => {
  const like = intentToGatherActionLike({ kind: 'github_search', scope: 'code', query: 'foo' });
  assert.deepEqual(like, { kind: 'github', scope: 'code' });
});

test('stage1: anonymous code search degrades to web, keyless scopes stay native', () => {
  const snap = snapshotForJob(EMPTY_ENV);
  assert.equal(snap.github.usable, true);
  const denied = gatherActionAdmissibility({ kind: 'github', scope: 'code' }, snap);
  assert.equal(denied.allowed, false);
  assert.equal(denied.degradeTo, 'web');
  for (const scope of ['repo', 'issues', 'files'] as const) {
    const admissibility = gatherActionAdmissibility({ kind: 'github', scope }, snap);
    assert.equal(admissibility.allowed, true, `scope ${scope} must stay keyless-usable`);
  }
  const unscoped = gatherActionAdmissibility({ kind: 'github' }, snap);
  assert.equal(unscoped.allowed, true);
});

test('stage1: authenticated code search is admitted natively', () => {
  const snap = snapshotForJob(tokenEnv());
  assert.equal(snap.githubCodeSearch.usable, true);
  const admissibility = gatherActionAdmissibility({ kind: 'github', scope: 'code' }, snap);
  assert.equal(admissibility.allowed, true);
});

test('stage1: anonymous snapshot marks code search unavailable with reason', () => {
  const snap = snapshotForJob(EMPTY_ENV);
  assert.equal(snap.githubCodeSearch.usable, false);
  assert.equal(snap.githubCodeSearch.quality, 'unavailable');
  assert.match(snap.githubCodeSearch.reason ?? '', /authentication/i);
});
