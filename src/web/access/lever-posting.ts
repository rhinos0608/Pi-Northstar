import { safeResponseJson, validateHttpUrl } from '../../core/http.js';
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
const TRACKING = /^(utm_[a-z0-9_]+|ref|source|lever-source)$/i;
const BOARD = /^\/[a-zA-Z0-9][a-zA-Z0-9-]{0,99}\/?$/;

export class LeverPostingError extends Error {
  override name = 'LeverPostingError';
  readonly code: 'invalid_input' | 'upstream_error';

  constructor(message: string, code: 'invalid_input' | 'upstream_error' = 'upstream_error') {
    super(message);
    this.code = code;
  }
}

/** Only root and a plain board index are eligible for generic page reading. */
function isPublicBoardIndex(url: URL): boolean {
  if (url.pathname === '/') return !url.search;
  if (!BOARD.test(url.pathname)) return false;
  return [...url.searchParams.keys()].every((key) => ['location', 'team', 'department', 'commitment'].includes(key));
}

/** Reject unsupported posting compositions before any provider dispatch. */
export function admitLeverPostingFetch(args: Record<string, unknown>): void {
  const urls = [args.url, ...(Array.isArray(args.urls) ? args.urls : [])];
  if (!urls.some((url) => typeof url === 'string' && parseLeverPostingUrl(url))) return;
  if (args.urls !== undefined || (args.mode !== undefined && args.mode !== 'readable') || args.siteMap !== undefined ||
    args.query !== undefined || args.topK !== undefined || args.maxChars !== undefined || args.maxPages !== undefined || args.followLinks !== undefined) {
    throw new LeverPostingError('Lever posting supports only queryless readable fetch', 'invalid_input');
  }
}

/** Undefined for other hosts and explicitly admitted public board indexes; malformed posting attempts fail closed. */
export function parseLeverPostingUrl(raw: string): LeverPostingUrl | undefined {
  let url: URL;
  try { url = new URL(raw); } catch { return undefined; }
  const host = url.hostname.toLowerCase();
  if (host === 'jobs.lever.co.' || host === 'jobs.eu.lever.co.') throw new LeverPostingError('Unsupported Lever posting URL', 'invalid_input');
  if (host !== 'jobs.lever.co' && host !== 'jobs.eu.lever.co') return undefined;
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash) throw new LeverPostingError('Unsupported Lever posting URL', 'invalid_input');
  if (isPublicBoardIndex(url)) return undefined;
  const match = PATH.exec(url.pathname);
  if (!match || [...url.searchParams.keys()].some((key) => !TRACKING.test(key))) throw new LeverPostingError('Unsupported Lever posting URL', 'invalid_input');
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

type ReadOptions = { signal?: AbortSignal; lookup?: DnsLookup; fetchImpl?: typeof fetch };
type PostingData = Record<string, unknown> & { text: string };

/** DNS admission precedes the single anonymous GET; redirects are never followed. */
async function fetchPosting(posting: LeverPostingUrl, options: ReadOptions, signal: AbortSignal): Promise<Response> {
  validateHttpUrl(posting.apiUrl);
  await resolvePublicHostname(new URL(posting.apiUrl).hostname, signal, options.lookup);
  return (options.fetchImpl ?? fetch)(posting.apiUrl, {
    method: 'GET', redirect: 'manual', credentials: 'omit', headers: { Accept: 'application/json' }, signal,
  });
}

async function decodePosting(response: Response, posting: LeverPostingUrl, signal: AbortSignal): Promise<unknown> {
  if (!/^application\/(json|[a-z0-9.-]+\+json)(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
    await response.body?.cancel();
    throw new LeverPostingError('Lever posting response is not JSON');
  }
  try { return await safeResponseJson(response, posting.apiUrl, 1_000_000); }
  catch (error) {
    if (signal.aborted) throw error;
    throw new LeverPostingError('Lever posting response malformed or too large');
  }
}

function validatePosting(payload: unknown, posting: LeverPostingUrl): PostingData {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new LeverPostingError('Lever posting response malformed');
  const data = payload as Record<string, unknown>;
  if (typeof data.id !== 'string' || data.id.toLowerCase() !== posting.id || data.hostedUrl !== posting.url) {
    throw new LeverPostingError('Lever posting identity mismatch');
  }
  if (typeof data.text !== 'string' || !data.text.trim()) throw new LeverPostingError('Lever posting response missing title');
  return data as PostingData;
}

function cleanField(value: string, field: string): string {
  return sanitizeInlineDataUris(value.slice(0, 500), `fetch.lever.${field}`).text;
}

function projectPosting(data: PostingData, base: Omit<LeverPostingObservation, 'state'>): LeverPostingObservation {
  const title = cleanField(data.text, 'title');
  if (!title.trim()) throw new LeverPostingError('Lever posting response missing title');
  const observation: LeverPostingObservation = { ...base, state: 'observed', title };
  const categories = data.categories && typeof data.categories === 'object' && !Array.isArray(data.categories)
    ? data.categories as Record<string, unknown> : {};
  for (const field of ['location', 'commitment', 'team', 'department'] as const) {
    const value = categories[field];
    if (typeof value === 'string' && value.trim()) observation[field] = cleanField(value, field);
  }
  if (typeof data.workplaceType === 'string' && data.workplaceType.trim()) observation.workplaceType = cleanField(data.workplaceType, 'workplaceType');
  return observation;
}

/** One anonymous bounded GET, no redirects, no page fallback and no application fields. */
export async function readLeverPosting(posting: LeverPostingUrl, options: ReadOptions = {}): Promise<LeverPostingObservation> {
  const timeout = AbortSignal.timeout(15_000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const response = await fetchPosting(posting, options, signal);
  const base = { observedAt: new Date().toISOString(), url: posting.url, apiUrl: posting.apiUrl, site: posting.site, id: posting.id };
  if (response.status === 404 || response.status === 410) {
    await response.body?.cancel();
    return { ...base, state: 'unavailable' };
  }
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new LeverPostingError(response.status >= 300 && response.status < 400 ? 'Lever posting redirect rejected' : 'Lever posting upstream failure');
  }
  return projectPosting(validatePosting(await decodePosting(response, posting, signal), posting), base);
}
