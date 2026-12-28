import { safeResponseJson, validateHttpUrl } from '../../core/http.js';
import { resolvePublicHostname, type DnsLookup } from '../../network-policy.js';
import { LeverPostingError, type LeverPostingUrl } from './lever-posting-url.js';

export type LeverPostingPayloadResult =
  | { state: 'unavailable'; observedAt: string }
  | { state: 'received'; observedAt: string; payload: unknown };

export interface LeverPostingTransportOptions {
  signal?: AbortSignal;
  lookup?: DnsLookup;
  fetchImpl?: typeof fetch;
}

async function decodeResponse(response: Response, url: string, signal: AbortSignal): Promise<unknown> {
  if (!/^application\/(json|[a-z0-9.-]+\+json)(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
    await response.body?.cancel();
    throw new LeverPostingError('Lever posting response is not JSON');
  }
  try { return await safeResponseJson(response, url, 1_000_000); }
  catch (error) {
    if (signal.aborted) throw error;
    throw new LeverPostingError('Lever posting response malformed or too large');
  }
}

/** One anonymous, bounded GET to the API URL derived from admitted posting identity. */
export async function fetchLeverPostingPayload(
  posting: LeverPostingUrl,
  options: LeverPostingTransportOptions = {},
): Promise<LeverPostingPayloadResult> {
  const timeout = AbortSignal.timeout(15_000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  validateHttpUrl(posting.apiUrl);
  await resolvePublicHostname(new URL(posting.apiUrl).hostname, signal, options.lookup);
  const response = await (options.fetchImpl ?? fetch)(posting.apiUrl, {
    method: 'GET', redirect: 'manual', credentials: 'omit',
    headers: { Accept: 'application/json' }, signal,
  });
  const observedAt = new Date().toISOString();
  if (response.status === 404 || response.status === 410) {
    await response.body?.cancel();
    return { state: 'unavailable', observedAt };
  }
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new LeverPostingError(response.status >= 300 && response.status < 400
      ? 'Lever posting redirect rejected' : 'Lever posting upstream failure');
  }
  return { state: 'received', observedAt, payload: await decodeResponse(response, posting.apiUrl, signal) };
}
