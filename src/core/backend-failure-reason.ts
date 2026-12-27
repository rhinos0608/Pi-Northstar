/** Code-owned explanations; never derive these from arbitrary upstream text. */
const REASONS = {
  redirect_rejected: 'Redirect rejected',
  invalid_json: 'response is not valid JSON',
  caption_host_denied: 'caption host is not allowlisted',
  invalid_timedtext: 'timedtext payload is neither valid XML nor valid JSON',
  session_not_authenticated: 'connected session reports not logged in',
  missing_oembed_title: 'oEmbed response has no video title',
  invalid_youtube_items: 'YouTube Data API response has no items array',
} as const;

export type BackendFailureReason = keyof typeof REASONS;
const reasons = new WeakMap<object, BackendFailureReason>();

export function tagBackendFailure<T extends object>(error: T, reason: BackendFailureReason): T {
  const safeReason = safeBackendFailureReasonValue(reason);
  if (safeReason !== undefined) reasons.set(error, safeReason);
  return error;
}

export function backendFailureReason(error: unknown): BackendFailureReason | undefined {
  return typeof error === 'object' && error !== null ? reasons.get(error) : undefined;
}

export function safeBackendFailureReasonValue(value: unknown): BackendFailureReason | undefined {
  return typeof value === 'string' && Object.hasOwn(REASONS, value) ? value as BackendFailureReason : undefined;
}

export function safeBackendFailureExplanation(value: unknown): string | undefined {
  const reason = safeBackendFailureReasonValue(value);
  return reason === undefined ? undefined : REASONS[reason];
}

export function carryBackendFailure<T extends object>(error: T, original: unknown): T {
  const reason = backendFailureReason(original);
  return reason === undefined ? error : tagBackendFailure(error, reason);
}
