export interface LeverPostingUrl {
  url: string;
  apiUrl: string;
  site: string;
  id: string;
}

export class LeverPostingError extends Error {
  override name = 'LeverPostingError';
  readonly code: 'invalid_input' | 'upstream_error';

  constructor(message: string, code: 'invalid_input' | 'upstream_error' = 'upstream_error') {
    super(message);
    this.code = code;
  }
}

const ID = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
const POSTING_PATH = new RegExp(`^/([a-zA-Z0-9][a-zA-Z0-9-]{0,99})/(${ID})$`);
const BOARD_PATH = /^\/[a-zA-Z0-9][a-zA-Z0-9-]{0,99}\/?$/;
const TRACKING_KEYS = /^(utm_[a-z0-9_]+|ref|source|lever-source)$/i;
const HOSTS = Object.freeze({
  'jobs.lever.co': 'api.lever.co',
  'jobs.eu.lever.co': 'api.eu.lever.co',
});
const BOARD_FILTERS = new Set(['location', 'team', 'department', 'commitment']);
const COMPOSITION_POLICY = Object.freeze({
  unsupportedFields: Object.freeze([
    'urls', 'siteMap', 'query', 'searchQuery', 'prompt', 'topK', 'maxChars', 'maxPages', 'followLinks',
  ] as const),
  supportedMode: 'readable',
});

function resolveLeverHost(hostname: string): keyof typeof HOSTS | undefined {
  const host = hostname.toLowerCase();
  if (Object.hasOwn(HOSTS, host)) return host as keyof typeof HOSTS;
  if (host.endsWith('.') && Object.hasOwn(HOSTS, host.slice(0, -1))) {
    throw new LeverPostingError('Unsupported Lever posting URL', 'invalid_input');
  }
  return undefined;
}

function assertUndecoratedLeverUrl(url: URL): void {
  if ([url.username, url.password, url.hash].some(Boolean)) {
    throw new LeverPostingError('Unsupported Lever posting URL', 'invalid_input');
  }
}

function assertLeverOrigin(url: URL, host: keyof typeof HOSTS): void {
  assertUndecoratedLeverUrl(url);
  if (url.origin !== `https://${host}`) {
    throw new LeverPostingError('Unsupported Lever posting URL', 'invalid_input');
  }
}

function isPublicBoardIndex(url: URL): boolean {
  if (url.pathname === '/') return !url.search;
  return BOARD_PATH.test(url.pathname) && [...url.searchParams.keys()].every((key) => BOARD_FILTERS.has(key));
}

function parsePostingIdentity(url: URL): Pick<LeverPostingUrl, 'site' | 'id'> {
  const match = POSTING_PATH.exec(url.pathname);
  if (!match) throw new LeverPostingError('Unsupported Lever posting URL', 'invalid_input');
  if ([...url.searchParams.keys()].some((key) => !TRACKING_KEYS.test(key))) {
    throw new LeverPostingError('Unsupported Lever posting URL', 'invalid_input');
  }
  return { site: match[1]!, id: match[2]!.toLowerCase() };
}

/** Undefined means ordinary URL or explicitly public board index; malformed Lever shapes reject. */
export function parseLeverPostingUrl(raw: string): LeverPostingUrl | undefined {
  let url: URL;
  try { url = new URL(raw); } catch { return undefined; }
  const host = resolveLeverHost(url.hostname);
  if (!host) return undefined;
  assertLeverOrigin(url, host);
  if (isPublicBoardIndex(url)) return undefined;
  const { site, id } = parsePostingIdentity(url);
  return {
    url: `https://${host}/${site}/${id}`,
    apiUrl: `https://${HOSTS[host]}/v0/postings/${site}/${id}?mode=json`,
    site,
    id,
  };
}

/** Reject unsupported Lever compositions before any provider dispatch. */
export function admitLeverPostingFetch(args: Record<string, unknown>): void {
  const urls = [args.url, ...(Array.isArray(args.urls) ? args.urls : [])];
  if (!urls.some((value) => typeof value === 'string' && parseLeverPostingUrl(value))) return;
  const hasUnsupportedField = COMPOSITION_POLICY.unsupportedFields.some((key) => args[key] !== undefined);
  const hasUnsupportedMode = args.mode !== undefined && args.mode !== COMPOSITION_POLICY.supportedMode;
  if (hasUnsupportedField || hasUnsupportedMode) {
    throw new LeverPostingError('Lever posting supports only queryless readable fetch', 'invalid_input');
  }
}

/** Redirect targets use the same Lever admission as direct fetch requests. */
export function assertNotLeverPostingRedirect(raw: string): void {
  if (parseLeverPostingUrl(raw)) {
    throw new LeverPostingError('Lever posting redirect rejected', 'invalid_input');
  }
}
