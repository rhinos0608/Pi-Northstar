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

async function requestLeverPosting(
  apiUrl: string,
  options: LeverPostingTransportOptions,
  signal: AbortSignal,
): Promise<Response> {
  validateHttpUrl(apiUrl);
  await resolvePublicHostname(new URL(apiUrl).hostname, signal, options.lookup);
  return (options.fetchImpl ?? fetch)(apiUrl, {
    method: 'GET', redirect: 'manual', credentials: 'omit',
    headers: { Accept: 'application/json' }, signal,
  });
}

/** Status classification is independent of body admission and cancellation. */
function rejectedStatusMessage(status: number): string {
  return status >= 300 && status < 400
    ? 'Lever posting redirect rejected' : 'Lever posting upstream failure';
}

async function admitLeverPostingResponse(
  response: Response,
  apiUrl: string,
  signal: AbortSignal,
): Promise<LeverPostingPayloadResult> {
  const observedAt = new Date().toISOString();
  if (response.status === 200) {
    return { state: 'received', observedAt, payload: await decodeResponse(response, apiUrl, signal) };
  }
  await response.body?.cancel();
  if ([404, 410].includes(response.status)) return { state: 'unavailable', observedAt };
  throw new LeverPostingError(rejectedStatusMessage(response.status));
}

/** One anonymous, bounded GET to the API URL derived from admitted posting identity. */
export async function fetchLeverPostingPayload(
  posting: LeverPostingUrl,
  options: LeverPostingTransportOptions = {},
): Promise<LeverPostingPayloadResult> {
  const timeout = AbortSignal.timeout(15_000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const response = await requestLeverPosting(posting.apiUrl, options, signal);
  return admitLeverPostingResponse(response, posting.apiUrl, signal);
}
