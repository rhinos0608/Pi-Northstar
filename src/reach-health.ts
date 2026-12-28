/** Explicit, read-only diagnostics. Observations never participate in dispatch or authorization. */
import { createHmac, randomBytes } from 'node:crypto';
import type { BackendCallResult } from './backend.js';
import { backendCapability, channelCapability } from './capabilities.js';
import { validateNorthstarResult } from './result-contract.js';
import { SocialError, type SocialErrorCode } from './social/social-contract.js';
import { backendAttemptsForError, safeAttemptCode, safeAttemptCodeValue, type BackendAttempt } from './core/backend-attempt-history.js';
import { safeBackendFailureReasonValue } from './core/backend-failure-reason.js';

export const REACH_CHECK_TTL_MS = 15 * 60_000;
export const REACH_RATE_LIMIT_COOLDOWN_MS = 60_000;
const CHECK_TIMEOUT_MS = 20_000;
const PROBE_VERSION = 1;

type Env = Record<string, string | undefined>;
type Probe = Readonly<{
  channel: string;
  action: string;
  tool: 'social' | 'media' | 'feeds';
  selectors: Readonly<Record<string, string>>;
  /** An account-private read; require explicit per-invocation consent. */
  privateRead?: true;
  /** A valid empty response can establish this action's health. */
  allowEmpty?: true;
}>;

// Code-owned test fixtures, not another capability registry. Each fixture is
// revalidated against the active registry before it can execute. Start with
// bounded native HTTP operations; opaque external browser/CLI sessions and
// arbitrary user targets are deliberately not probed.
const PROBES: readonly Probe[] = [
  { channel: 'v2ex', action: 'get_trending', tool: 'social', selectors: {} },
  { channel: 'v2ex', action: 'get_profile', tool: 'social', selectors: { user: 'Livid' } },
  { channel: 'v2ex', action: 'get_community', tool: 'social', selectors: { community: 'programmer' } },
  { channel: 'v2ex', action: 'get_community_posts', tool: 'social', selectors: { community: 'programmer' } },
  { channel: 'v2ex', action: 'get_notifications', tool: 'social', selectors: {}, privateRead: true, allowEmpty: true },
  { channel: 'youtube', action: 'search', tool: 'media', selectors: { query: 'IETF' } },
  { channel: 'youtube', action: 'details', tool: 'media', selectors: { id: 'jNQXAC9IVRw' } },
  { channel: 'youtube', action: 'hot', tool: 'media', selectors: {} },
  { channel: 'rss', action: 'feed', tool: 'feeds', selectors: { url: 'https://www.rfc-editor.org/rfcrss.xml' } },
];

function safeBackends(probe: Probe) {
  const channel = channelCapability(probe.channel);
  if (!channel || channel.availability !== 'available' || !channel.actions.some(a => a.action === probe.action && a.readOnly)) return [];
  const candidates = channel.backends.filter(b => b.actions.includes(probe.action));
  // A future registry change that introduces a CLI candidate must not widen
  // the diagnostic's authority via ordinary fallback.
  return candidates.some(b => b.mode === 'external') ? [] : candidates;
}

function fixture(channel: string, action: string): Probe | undefined {
  return PROBES.find(p => p.channel === channel && p.action === action && safeBackends(p).length > 0);
}

export function reachCheckChoices(): string[] {
  return PROBES.filter(p => safeBackends(p).length > 0)
    .map(p => `${p.channel} ${p.action}${p.privateRead ? ' --authenticated' : ''}`);
}

export class ReachCheckError extends Error {}

export interface ReachCheckRequest {
  channel: string;
  action: string;
  authenticated?: boolean;
}

export function parseReachCheck(input: string): ReachCheckRequest {
  const parts = input.trim().split(/\s+/).filter(Boolean);
  if (parts.length < 2 || parts.length > 3 || (parts.length === 3 && parts[2] !== '--authenticated')) {
    throw new ReachCheckError('Usage: /reach-check <channel> <action> [--authenticated]. Run /reach-check without arguments for available checks.');
  }
  const probe = fixture(parts[0]!, parts[1]!);
  if (!probe) throw new ReachCheckError('No safe live fixture for that channel/action. Run /reach-check to list supported checks; other actions remain unverified.');
  if (probe.privateRead && parts[2] !== '--authenticated') {
    throw new ReachCheckError('This check reads account-private notifications; pass --authenticated to explicitly opt in. No content is retained.');
  }
  if (!probe.privateRead && parts[2] !== undefined) throw new ReachCheckError('--authenticated is only accepted for the explicit private notifications check.');
  return { channel: probe.channel, action: probe.action, ...(probe.privateRead ? { authenticated: true } : {}) };
}

export type ReachHealthState = 'healthy' | 'degraded' | 'failed' | 'inconclusive';
type ReachHealthCode = SocialErrorCode | 'timeout' | 'untyped_error' | 'invalid_backend_response' | 'empty_fixture';
export interface ReachObservation {
  readonly channel: string;
  readonly action: string;
  readonly checkedAt: number;
  readonly expiresAt: number;
  /** Fixed local backoff after a typed upstream rate limit, not a provider Retry-After. */
  readonly cooldownUntil?: number;
  readonly status: ReachHealthState;
  readonly backend?: string;
  readonly code?: ReachHealthCode;
  readonly failedBackends?: readonly string[];
  readonly attempts?: readonly Readonly<BackendAttempt>[];
  readonly regression: boolean;
  readonly recovered: boolean;
  readonly lastWorkingAt?: number;
}
export type ReachCheckSnapshot =
  | { channel: string; action: string; freshness: 'not_checked' }
  | { channel: string; action: string; freshness: 'fresh'; observation: ReachObservation }
  | { channel: string; action: string; freshness: 'stale'; reason: 'expired' | 'configuration_changed'; observation: ReachObservation };

type Outcome = Pick<ReachObservation, 'status' | 'backend' | 'code' | 'failedBackends' | 'attempts'>;
type Runner = (tool: Probe['tool'], args: Record<string, unknown>, env: Env, signal: AbortSignal) => Promise<BackendCallResult>;
const runNative: Runner = async (tool, args, env, signal) => tool === 'social'
  ? (await import('./social/social.js')).executeSocial(args, { env, signal })
  : (await import('./media/media.js')).executeMedia(tool, args, { env, signal });

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function validBackend(probe: Probe, value: unknown): value is string {
  return typeof value === 'string' && safeBackends(probe).some(b => b.id === value);
}

/** Convert structured history into a closed, registry-checked projection. */
function safeAttempts(probe: Probe, input: unknown): { attempts?: Readonly<BackendAttempt>[]; failedBackends?: string[] } {
  if (!Array.isArray(input)) return {};
  const attempts: BackendAttempt[] = [];
  for (const entry of input.slice(-16)) {
    const row = record(entry);
    if (!row || !validBackend(probe, row.backend) || (row.stage !== 'execute' && row.stage !== 'normalize')
      || (row.outcome !== 'retryable_failure' && row.outcome !== 'terminal_failure' && row.outcome !== 'cancelled' && row.outcome !== 'success')) continue;
    const failure = row.outcome === 'retryable_failure' || row.outcome === 'terminal_failure';
    const code = failure ? safeAttemptCodeValue(row.code) : undefined;
    const reason = failure ? safeBackendFailureReasonValue(row.reason) : undefined;
    attempts.push({ backend: row.backend, stage: row.stage, outcome: row.outcome, ...(code === undefined ? {} : { code }), ...(reason === undefined ? {} : { reason }) });
  }
  if (!attempts.length) return {};
  const failedBackends = [...new Set(attempts.filter(a => a.outcome === 'retryable_failure' || a.outcome === 'terminal_failure').map(a => a.backend))];
  return { attempts, ...(failedBackends.length ? { failedBackends } : {}) };
}

function classifyResult(probe: Probe, output: BackendCallResult): Outcome {
  const details = record(output.details);
  const checked = validateNorthstarResult(details?.northstar);
  const result = checked.result;
  const backend = details?.backend;
  if (!checked.ok || !result || !validBackend(probe, backend) || result.request.channel !== probe.channel
    || result.request.action !== probe.action || result.request.tool !== probe.tool
    || result.request.source !== backend || result.data.kind !== 'entities'
    || result.sources.length !== 1 || result.sources[0]?.backend !== backend
    || result.sources[0]?.source !== probe.channel || result.sources[0]?.count !== result.data.entities.length) {
    return { status: 'failed', code: 'invalid_backend_response' };
  }
  const metadata = safeAttempts(probe, details?.backendAttempts);
  if (result.status === 'error') return { status: 'failed', backend, code: 'invalid_backend_response', ...metadata };
  if (result.data.entities.length === 0 && (!probe.allowEmpty || result.status !== 'empty')) {
    // Public fixtures are expected to return content. An empty response is not
    // a demonstrated outage, nor is it proof of a working adapter/login.
    return { status: 'inconclusive', backend, code: 'empty_fixture', ...metadata };
  }
  const degraded = result.status === 'partial' || result.status === 'degraded'
    || backendCapability(probe.channel, backend)?.quality === 'degraded' || (metadata.failedBackends?.length ?? 0) > 0;
  return { status: degraded ? 'degraded' : 'healthy', backend, ...metadata };
}

function classifyError(probe: Probe, error: unknown): Outcome {
  const metadata = safeAttempts(probe, backendAttemptsForError(error));
  return { status: 'failed', code: safeAttemptCode(error), ...metadata,
    ...(error instanceof SocialError && validBackend(probe, error.backend) ? { backend: error.backend } : {}) };
}

interface CheckEntry {
  fingerprint: string;
  observation: ReachObservation;
  lastWorking?: { at: number; status: 'healthy' | 'degraded' };
}

type ObservationInput = {
  probe: Probe;
  env: Env;
  key: string;
  fingerprint: string;
  previous: CheckEntry | undefined;
  outcome: Outcome;
};

type ObservationTransition = Pick<ObservationInput, 'probe' | 'previous' | 'outcome'> & { checkedAt: number };

class CheckOwnershipLease {
  private operationHasSettled = false;
  private checkHasFinished = false;

  constructor(private readonly release: () => void) {}

  operationSettled(): void {
    this.operationHasSettled = true;
    this.releaseWhenComplete();
  }

  checkFinished(): void {
    this.checkHasFinished = true;
    this.releaseWhenComplete();
  }

  private releaseWhenComplete(): void {
    if (this.operationHasSettled && this.checkHasFinished) this.release();
  }
}

function workingBaseline(previous: CheckEntry | undefined, status: ReachHealthState, checkedAt: number): CheckEntry['lastWorking'] {
  if (status === 'healthy') return { at: checkedAt, status };
  // Keep a healthy baseline through degradation or failure; a degraded
  // baseline is updated only by another working observation.
  if (status === 'degraded' && previous?.lastWorking?.status !== 'healthy') return { at: checkedAt, status };
  return previous?.lastWorking;
}

function observationTrend(previous: CheckEntry | undefined, status: ReachHealthState): Pick<ReachObservation, 'regression' | 'recovered'> {
  const priorWorking = previous?.lastWorking;
  return {
    regression: priorWorking !== undefined && (status === 'failed' || (status === 'degraded' && priorWorking.status === 'healthy')),
    recovered: status === 'healthy' && previous?.observation.regression === true,
  };
}

function rateLimitMetadata(outcome: Outcome, checkedAt: number): Pick<ReachObservation, 'cooldownUntil'> {
  if (outcome.code === 'rate_limited' || outcome.attempts?.some(a => a.code === 'rate_limited')) {
    return { cooldownUntil: checkedAt + REACH_RATE_LIMIT_COOLDOWN_MS };
  }
  return {};
}

function deriveObservation({ probe, previous, outcome, checkedAt }: ObservationTransition): Pick<CheckEntry, 'observation' | 'lastWorking'> {
  const lastWorking = workingBaseline(previous, outcome.status, checkedAt);
  const observation: ReachObservation = {
    channel: probe.channel, action: probe.action, checkedAt, expiresAt: checkedAt + REACH_CHECK_TTL_MS,
    ...outcome, ...observationTrend(previous, outcome.status), ...rateLimitMetadata(outcome, checkedAt),
    ...(lastWorking ? { lastWorkingAt: lastWorking.at } : {}),
  };
  return { observation, ...(lastWorking ? { lastWorking } : {}) };
}

/** Session-local, bounded by the fixed fixture set. No filesystem writes,
 * persisted credential fingerprints, provider responses, or auto probes. */
export class ReachHealthMonitor {
  private readonly key = randomBytes(32);
  private readonly entries = new Map<string, CheckEntry>();
  private readonly running = new Set<string>();

  constructor(private readonly run: Runner = runNative, private readonly now: () => number = Date.now, private readonly timeoutMs = CHECK_TIMEOUT_MS) {}

  private fingerprint(probe: Probe, env: Env): string {
    // Only effective inputs from currently admitted native backend descriptors.
    // A process-local keyed MAC distinguishes key rotations without ever exposing
    // raw credentials or an offline-guessable unkeyed hash in output/storage.
    const backends = safeBackends(probe);
    const keys = new Set([...backends.flatMap(b => [...(b.auth?.allOf ?? []), ...(b.auth?.anyOf ?? [])]),
      'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy', 'NODE_USE_ENV_PROXY']);
    const values = [...keys].sort().map(key => [key, env[key] ?? null]);
    return createHmac('sha256', this.key).update(JSON.stringify([PROBE_VERSION, probe, backends, values])).digest('hex');
  }

  snapshots(channel: string, action: string | undefined, env: Env): ReachCheckSnapshot[] {
    return PROBES.filter(p => p.channel === channel && (action === undefined || p.action === action) && safeBackends(p).length > 0)
      .map(p => this.snapshot(p, env));
  }

  private snapshot(probe: Probe, env: Env): ReachCheckSnapshot {
    const { channel, action } = probe;
    const entry = this.entries.get(`${channel}:${action}`);
    if (!entry) return { channel, action, freshness: 'not_checked' };
    const observation = structuredClone(entry.observation);
    if (entry.fingerprint !== this.fingerprint(probe, env)) return { channel, action, freshness: 'stale', reason: 'configuration_changed', observation };
    if (this.now() >= observation.expiresAt) return { channel, action, freshness: 'stale', reason: 'expired', observation };
    return { channel, action, freshness: 'fresh', observation };
  }

  private runOperation(probe: Probe, env: Env, signal: AbortSignal): Promise<Outcome> {
    return Promise.resolve()
      .then(() => {
        signal.throwIfAborted();
        return this.run(probe.tool, { platform: probe.channel, action: probe.action, ...probe.selectors, limit: 1 }, env, signal);
      })
      .then(output => classifyResult(probe, output))
      .catch(error => classifyError(probe, error));
  }

  private async awaitOutcome(operation: Promise<Outcome>, combined: AbortSignal, caller: AbortSignal | undefined, timeout: AbortSignal): Promise<Outcome> {
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<undefined>(resolve => {
      onAbort = () => resolve(undefined);
      if (combined.aborted) onAbort();
      else combined.addEventListener('abort', onAbort, { once: true });
    });
    try {
      let outcome = await Promise.race([operation, aborted]);
      // Caller cancellation takes precedence over a simultaneous deadline or result.
      if (caller?.aborted) throw new ReachCheckError('Reach check cancelled; prior observation unchanged.');
      if (timeout.aborted) outcome = { status: 'failed', code: 'timeout' };
      if (outcome === undefined) throw new ReachCheckError('Reach check interrupted; prior observation unchanged.');
      return outcome;
    } finally {
      if (onAbort) combined.removeEventListener('abort', onAbort);
    }
  }

  private recordObservation({ probe, env, key, fingerprint, previous, outcome }: ObservationInput): ReachCheckSnapshot {
    if (fingerprint !== this.fingerprint(probe, env)) throw new ReachCheckError('Reach check configuration changed in flight; observation discarded.');
    const next = deriveObservation({ probe, previous, outcome, checkedAt: this.now() });
    this.entries.set(key, { fingerprint, ...next });
    return this.snapshot(probe, env);
  }

  async check(request: ReachCheckRequest, env: Env, signal?: AbortSignal): Promise<ReachCheckSnapshot> {
    const probe = fixture(request.channel, request.action);
    if (!probe || Boolean(probe.privateRead) !== Boolean(request.authenticated)) throw new ReachCheckError('Unsupported or unconfirmed live check.');
    const key = `${probe.channel}:${probe.action}`;
    if (this.running.has(key)) throw new ReachCheckError('This action already has a live check in progress.');
    signal?.throwIfAborted();
    const startFingerprint = this.fingerprint(probe, env);
    const previous = this.entries.get(key);
    const same = previous?.fingerprint === startFingerprint ? previous : undefined;
    if (same?.observation.cooldownUntil !== undefined && this.now() < same.observation.cooldownUntil) {
      throw new ReachCheckError(`Rate-limited check cooldown until ${same.observation.cooldownUntil} (epoch ms); no request sent.`);
    }
    this.running.add(key);
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    // Keep ownership until both the adapter has settled and this caller has
    // committed (or abandoned) its observation. Either side may finish first.
    const ownership = new CheckOwnershipLease(() => this.running.delete(key));
    const operation = this.runOperation(probe, env, combined).finally(() => ownership.operationSettled());
    try {
      // Race the deadline even when an adapter fails to honor its AbortSignal.
      const outcome = await this.awaitOutcome(operation, combined, signal, timeout);
      // The helper's resolved promise adds a microtask before recording; recheck
      // precedence so an abort in that gap cannot become a health observation.
      if (signal?.aborted) throw new ReachCheckError('Reach check cancelled; prior observation unchanged.');
      return this.recordObservation({ probe, env, key, fingerprint: startFingerprint, previous: same,
        outcome: timeout.aborted ? { status: 'failed', code: 'timeout' } : outcome });
    } finally {
      ownership.checkFinished();
    }
  }
}

// Shared only within the loaded extension process; reach-status never calls check().
export const reachHealth = new ReachHealthMonitor();
