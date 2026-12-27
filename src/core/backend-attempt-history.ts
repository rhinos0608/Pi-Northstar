import { backendFailureReason, safeBackendFailureExplanation, type BackendFailureReason } from './backend-failure-reason.js';
import { SocialError, type SocialErrorCode } from '../social/social-core.js';

const SAFE_CODES: ReadonlySet<string> = new Set([
  'invalid_request', 'unsupported_action', 'not_found', 'backend_unavailable',
  'authentication_required', 'permission_denied', 'rate_limited',
  'upstream_error', 'malformed_upstream', 'cursor_invalid', 'cursor_mismatch',
]);

/** Observation only. This record must never be consulted for dispatch or auth. */
export interface BackendAttempt {
  backend: string;
  stage: 'execute' | 'normalize';
  outcome: 'retryable_failure' | 'terminal_failure' | 'cancelled' | 'success';
  code?: SocialErrorCode | 'untyped_error';
  reason?: BackendFailureReason;
}

/** Only closed error codes may enter diagnostics; arbitrary values are never stringified. */
export function safeAttemptCodeValue(value: unknown): SocialErrorCode | 'untyped_error' {
  return typeof value === 'string' && SAFE_CODES.has(value) ? value as SocialErrorCode : 'untyped_error';
}

export function safeAttemptCode(error: unknown): SocialErrorCode | 'untyped_error' {
  return error instanceof SocialError ? safeAttemptCodeValue(error.code) : 'untyped_error';
}

/** The caller supplies only registry-admitted plans. Keep records bounded. */
export function recordBackendAttempt(history: BackendAttempt[], attempt: BackendAttempt, error?: unknown): void {
  if (history.length === 16) history.shift();
  const reason = backendFailureReason(error);
  history.push(reason === undefined ? attempt : { ...attempt, reason });
}

export function safeFailureSummary(history: readonly BackendAttempt[]): string {
  return history
    .filter((attempt) => attempt.outcome === 'retryable_failure')
    .map((attempt) => {
      const explanation = attempt.reason === undefined ? undefined : safeBackendFailureExplanation(attempt.reason);
      return `${attempt.backend}: ${attempt.code ?? 'untyped_error'}${explanation === undefined ? '' : ` (${explanation})`}`;
    })
    .join('; ');
}

// Side-car diagnostics preserve original error identity, even for frozen errors.
const thrownAttempts = new WeakMap<object, readonly Readonly<BackendAttempt>[]>();

function isObject(error: unknown): error is object {
  return error !== null && (typeof error === 'object' || typeof error === 'function');
}

/** Preserve an existing error without altering its properties or serialization. */
export function retainBackendAttempts<T>(error: T, history: readonly BackendAttempt[]): T {
  if (isObject(error) && history.length > 0) {
    thrownAttempts.set(error, Object.freeze(history.slice(-16).map((attempt) => Object.freeze({ ...attempt }))));
  }
  return error;
}

/** Returns only safe diagnostic records, not request or upstream content. */
export function backendAttemptsForError(error: unknown): readonly Readonly<BackendAttempt>[] {
  return isObject(error) ? thrownAttempts.get(error) ?? [] : [];
}
