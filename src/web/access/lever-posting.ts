import { validateHttpUrl } from '../../core/http.js';
import { sanitizeInlineDataUris } from '../../core/data-uri-sanitize.js';
import { resolvePublicHostname, type DnsLookup } from '../../network-policy.js';

export interface LeverPostingUrl {
  url: string;
  apiUrl: string;
  site: string;
  id: string;
}

const ID = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
const PATH = new RegExp(`^/([a-zA-Z0-9][a-zA-Z0-9-]{0,99})/(${ID})$`);
const TRACKING = /^(utm_[a-z0-9_]+|ref|source)$/i;

/** Undefined only for other hosts; malformed Lever-hosted URLs fail closed. */
export function parseLeverPostingUrl(raw: string): LeverPostingUrl | undefined {
  let url: URL;
  try { url = new URL(raw); } catch { return undefined; }
  const host = url.hostname.toLowerCase();
  if (host === 'jobs.lever.co.' || host === 'jobs.eu.lever.co.') throw new Error('Unsupported Lever posting URL');
  if (host !== 'jobs.lever.co' && host !== 'jobs.eu.lever.co') return undefined;
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash) throw new Error('Unsupported Lever posting URL');
  const match = PATH.exec(url.pathname);
  if (!match || [...url.searchParams.keys()].some((key) => !TRACKING.test(key))) throw new Error('Unsupported Lever posting URL');
  const site = match[1]!;
  const id = match[2]!.toLowerCase();
  const canonical = `https://${url.hostname}/${site}/${id}`;
  return {
    url: canonical,
    apiUrl: `https://${url.hostname === 'jobs.eu.lever.co' ? 'api.eu.lever.co' : 'api.lever.co'}/v0/postings/${site}/${id}?mode=json`,
    site,
    id,
  };
}

export interface LeverPostingObservation {
  state: 'observed' | 'unavailable';
  observedAt: string;
  url: string;
  apiUrl: string;
  site: string;
  id: string;
  title?: string;
  location?: string;
  commitment?: string;
  team?: string;
  department?: string;
  workplaceType?: string;
}

/** One anonymous bounded GET, no redirects, no page fallback and no application fields. */
export async function readLeverPosting(
  posting: LeverPostingUrl,
  options: { signal?: AbortSignal; lookup?: DnsLookup; fetchImpl?: typeof fetch } = {},
): Promise<LeverPostingObservation> {
  validateHttpUrl(posting.apiUrl);
  const timeout = AbortSignal.timeout(15_000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  await resolvePublicHostname(new URL(posting.apiUrl).hostname, signal, options.lookup);
  const response = await (options.fetchImpl ?? fetch)(posting.apiUrl, {
    method: 'GET', redirect: 'manual', credentials: 'omit', headers: { Accept: 'application/json' }, signal,
  });
  const base = { observedAt: new Date().toISOString(), url: posting.url, apiUrl: posting.apiUrl, site: posting.site, id: posting.id };
  if (response.status === 404 || response.status === 410) {
    await response.body?.cancel();
    return { ...base, state: 'unavailable' };
  }
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new Error(response.status >= 300 && response.status < 400 ? 'Lever posting redirect rejected' : 'Lever posting upstream failure');
  }
  if (!/^application\/(json|[a-z0-9.-]+\+json)(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
    await response.body?.cancel();
    throw new Error('Lever posting response is not JSON');
  }
  const limit = 1_000_000;
  const length = Number(response.headers.get('content-length'));
  if (length > limit) { await response.body?.cancel(); throw new Error('Lever posting response too large'); }
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Lever posting response missing body');
  const parts: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > limit) { await reader.cancel(); throw new Error('Lever posting response too large'); }
    parts.push(value);
  }
  let payload: unknown;
  try { payload = JSON.parse(new TextDecoder().decode(Buffer.concat(parts))); }
  catch { throw new Error('Lever posting response malformed'); }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('Lever posting response malformed');
  const data = payload as Record<string, unknown>;
  if (typeof data.id !== 'string' || data.id.toLowerCase() !== posting.id || data.hostedUrl !== posting.url || typeof data.text !== 'string') {
    throw new Error('Lever posting identity mismatch');
  }
  const categories = data.categories && typeof data.categories === 'object' && !Array.isArray(data.categories)
    ? data.categories as Record<string, unknown> : {};
  const clean = (value: string, field: string): string => sanitizeInlineDataUris(value.slice(0, 500), `fetch.lever.${field}`).text;
  const observation: LeverPostingObservation = { ...base, state: 'observed', title: clean(data.text, 'title') };
  for (const field of ['location', 'commitment', 'team', 'department'] as const) {
    const value = categories[field];
    if (typeof value === 'string' && value.trim()) observation[field] = clean(value, field);
  }
  if (typeof data.workplaceType === 'string' && data.workplaceType.trim()) observation.workplaceType = clean(data.workplaceType, 'workplaceType');
  return observation;
}
