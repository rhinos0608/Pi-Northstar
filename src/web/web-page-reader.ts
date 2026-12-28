// Page acquisition seam: readable-page fetch with SSRF-gated fallbacks and
// HTML cleaning. Extracted from src/web.ts; web.ts keeps search/crawl
// orchestration and re-exports the public symbols.
//
// Ordering is security-sensitive: validateHttpUrl + DNS preflight
// (resolvePublicHostname) always run before any network fetch; Diffbot
// Analyze runs only after native/Scrapling exhaustion for eligible failures;
// ordered gated external fetch (Firecrawl/Jina) runs last. Never reorder
// without a security review.
//
// Ordering exception (M7): when FetchPageRuntime.authFetch is present the
// caller takes the cookie-authenticated direct-HTTP seam instead: the
// fetchPageText test seam, Scrapling bridge, Diffbot fallback, and gated
// external fetch are all skipped, and the result carries `authenticated`.
//
// Local parse order on native HTML (bridge/plain paths only): stripHtml,
// then RSC flight-data rescue when the stripped text is thin, then the
// declared-links appendix. The fetchPageText test seam, Diffbot fallback,
// and external fetch bypass rescue/appendix: the seam stays deterministic,
// and Diffbot/external results carry no rawHtml to scan. The response Link
// header leg of declared-link discovery is inert (null): the text-only
// fetch seam exposes no headers, so only the HTML leg contributes.

import { fetchText, validateHttpUrl } from '../core/http.js';
import { assertNotLeverPostingRedirect, LeverPostingError } from './access/lever-posting-url.js';
import { type DnsLookup, resolvePublicHostname } from '../network-policy.js';
import { ScraplingBridge } from './access/scrapling-bridge.js';
import { fetchAuthenticatedReadablePage } from './access/web-access-auth-fetch.js';
import type { WebAccessAuthProfile } from './access/web-access-auth-contract.js';
import { analyzePage, createAnalyzeBudget, type AnalyzeBudget } from '../diffbot/diffbot-extract.js';
import { appendDeclaredWebLinks, discoverDeclaredWebLinks, type DeclaredWebLink } from './access/declared-web-links.js';
import { extractRSCContent, RSC_MIN_EXTRACTED_CONTENT, RSC_MIN_USEFUL_CONTENT } from './access/rsc-extract.js';
import { presentPageText } from './web-presentation.js';
import { normalizeGeneratedText } from './web-native-ai.js';
import { firecrawlFetchAdapter } from './providers/firecrawl.js';
import { jinaFetchAdapter } from './providers/jina.js';
import {
  DEFAULT_WEB_FETCH_PROVIDER_TIMEOUT_MS,
  fetchExternalReadablePage,
  isExternalFetchEligible,
} from './web-fetch-providers.js';
import type { WebFetchAdapter, WebGeneratedText } from './web-search-types.js';

export const ALL_FETCH_ADAPTERS: readonly WebFetchAdapter[] = [firecrawlFetchAdapter, jinaFetchAdapter];

export interface ReadablePage {
  url: string;
  title: string;
  content: string;
  rawHtml?: string;
  links?: string[];
  /**
   * Present when page text came from Diffbot Analyze fallback after
   * native/Scrapling exhaustion. Execution-path marker only:
   * qualityImpact is always 'not_assessed' — degraded never implies a
   * content-quality judgment.
   */
  fallback?: { provider: 'diffbot'; path: 'fallback'; qualityImpact: 'not_assessed' } | undefined;
  /**
   * Present when page text came from the gated ordered external fetch
   * (Firecrawl/Jina) after native/Scrapling and Diffbot exhaustion.
   * Execution-path marker only; content quality not assessed. Generated
   * vendor summaries ride `generatedText` separately, never merged into
   * content.
   */
  externalFetch?: { backend: 'firecrawl' | 'jina'; externalProcessing: true } | undefined;
  /** Vendor-generated summary text kept separate from extracted content. */
  generatedText?: WebGeneratedText[] | undefined;
  /**
   * Declared-link appendix entries (Link header + HTML rel allowlist).
   * Present only when rawHtml was scanned and at least one link matched.
   */
  declaredLinks?: DeclaredWebLink[] | undefined;
  /**
   * Local parse path that produced content. `rsc-flight` marks the Next.js
   * flight-data rescue; absent on Diffbot/external results (no rawHtml).
   */
  extraction?: 'html-strip' | 'rsc-flight' | undefined;
  /**
   * Present only on the cookie-authenticated seam (M7): direct HTTP with an
   * operator auth profile, never bridge/Diffbot/external. Profile name and
   * cache policy only (never cookie values).
   */
  authenticated?: { profile: string; cachePolicy: 'session' | 'off' } | undefined;
  /** Safe (token-free, 500-char sliced) primary failure that triggered fallback. */
  primaryError?: string | undefined;
}

export interface FetchPageRuntime {
  fetchPageText?: ((url: string, signal?: AbortSignal) => Promise<string>) | undefined;
  env?: Record<string, string | undefined> | undefined;
  /** Shared per-fetch Analyze budget (one instance across a whole crawl). */
  fallbackBudget?: AnalyzeBudget | undefined;
  /**
   * Cookie-authenticated seam (M7): when present, fetchReadablePage skips
   * the fetchPageText test seam, bridge, Diffbot, and external fetch, and
   * runs the profile-scoped direct-HTTP fetch instead.
   */
  authFetch?: { profile: WebAccessAuthProfile; cachePolicy: 'session' | 'off' } | undefined;
}

/**
 * Failure classes eligible for Diffbot Analyze fallback: network/upstream
 * errors, blocked responses, timeouts, empty/unusable content (handled by the
 * caller). Never: caller abort, policy/input/size/security/contract failures.
 */
export function isDiffbotFallbackEligible(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return false;
  if (error instanceof LeverPostingError) return false;
  if ((error as { name?: unknown })?.name === 'DiffbotError' || error instanceof ContentLoginWallError) return false;
  const name = (error as { name?: unknown })?.name;
  if (name === 'AbortError') return signal?.aborted ? false : true;
  const message = error instanceof Error ? error.message : String(error);
  if (/Disallowed URL scheme|URL credentials are not allowed|Blocked hostname|Private\/reserved|DNS resolved .* private\/reserved|DNS lookup aborted|credentials are never forwarded|too large|exceeded size|exceeds maximum|out of range|invalid_request|unsupported_action|unsupported_option|cursor_invalid|contract_invalid_response|response_too_large/i.test(message)) {
    return false;
  }
  return true;
}

/**
 * Ordered gated external fetch (Firecrawl/Jina) after native/Scrapling and
 * Diffbot exhaustion. Returns undefined when the original native failure is
 * ineligible, the gate is disabled/misconfigured, or no vendor yields a
 * nonempty page — callers then follow the original error path unchanged.
 */
export async function tryExternalFetch(
  validatedUrl: string,
  env: Record<string, string | undefined>,
  signal?: AbortSignal,
  lookup?: DnsLookup,
  primaryError?: unknown,
): Promise<ReadablePage | undefined> {
  const failure = primaryError ?? new Error('native fetch returned no usable content');
  if (!isExternalFetchEligible(failure, signal)) return undefined;
  let result: { page?: { url: string; title: string; content: string; backend: 'firecrawl' | 'jina'; externalProcessing: true; generatedText: WebGeneratedText[] } };
  try {
    result = await fetchExternalReadablePage(
      {
        url: validatedUrl,
        env,
        ...(signal !== undefined ? { signal } : {}),
        ...(lookup !== undefined ? { lookup } : {}),
        timeoutMs: DEFAULT_WEB_FETCH_PROVIDER_TIMEOUT_MS,
      },
      ALL_FETCH_ADAPTERS,
    );
  } catch {
    return undefined;
  }
  if (!result.page) return undefined;
  const generatedText = normalizeGeneratedText(result.page.generatedText);
  const safePrimary = primaryError
    ? (primaryError instanceof Error ? primaryError.message : String(primaryError)).slice(0, 500)
    : undefined;
  return {
    url: result.page.url,
    title: result.page.title,
    content: result.page.content,
    externalFetch: { backend: result.page.backend, externalProcessing: true },
    ...(generatedText.length > 0 ? { generatedText } : {}),
    ...(safePrimary !== undefined ? { primaryError: safePrimary } : {}),
  };
}

/**
 * Local finalize for native HTML (bridge/plain paths only): stripHtml,
 * then RSC flight-data rescue when stripped text is thin, then the
 * declared-links appendix. Runs once per page; the fetchPageText seam
 * and Diffbot/external results bypass it.
 */
class ContentLoginWallError extends Error {
  constructor() {
    super('authentication required: page returned a sign-in form');
    this.name = 'ContentLoginWallError';
  }
}

interface LoginScreenPage {
  title: string;
  html: string;
}

function hasPasswordForm(html: string): boolean {
  for (const form of html.matchAll(/<form\b[^>]*>([\s\S]*?)(?:<\/form\s*>|$)/gi)) {
    if (/<input\b[^>]*\btype\s*=\s*["']?password\b/i.test(form[1] ?? '')) return true;
  }
  return false;
}

/** Require both a sign-in page title and a password input inside a form. */
function rejectExplicitLoginWall(page: LoginScreenPage): void {
  const evidence = {
    loginTitle: /^(?:sign in|log in|login)$/i.test(page.title.trim()),
    passwordForm: hasPasswordForm(page.html),
  };
  if (evidence.loginTitle && evidence.passwordForm) throw new ContentLoginWallError();
}

interface NativePageInput extends LoginScreenPage {
  url: string;
  links?: string[] | undefined;
}

export function finalizeNativePage(input: NativePageInput): ReadablePage {
  rejectExplicitLoginWall(input);
  const stripped = stripHtml(input.html);
  let content = stripped;
  let title = input.title;
  let extraction: 'html-strip' | 'rsc-flight' = 'html-strip';
  if (stripped.trim().length < RSC_MIN_USEFUL_CONTENT && input.html.includes('self.__next_f.push')) {
    try {
      const rescued = extractRSCContent(input.html);
      if (rescued && rescued.content.length > RSC_MIN_EXTRACTED_CONTENT) {
        content = rescued.content;
        if (!title) title = rescued.title;
        extraction = 'rsc-flight';
      }
    } catch {
      // Hostile flight payloads must not escape: keep stripped text.
    }
  }
  // Link-header leg is inert (null): the text-only fetch seam exposes no
  // response headers, so only the HTML leg contributes.
  const declared = discoverDeclaredWebLinks(input.html, null, input.url);
  return {
    url: input.url,
    title,
    content: declared.length > 0 ? appendDeclaredWebLinks(content, declared) : content,
    rawHtml: input.html,
    ...(input.links !== undefined ? { links: input.links } : {}),
    ...(declared.length > 0 ? { declaredLinks: declared } : {}),
    extraction,
  };
}

async function fetchAuthenticatedPage(
  url: string,
  auth: NonNullable<FetchPageRuntime['authFetch']>,
  env: Record<string, string | undefined>,
  signal?: AbortSignal,
  lookup?: DnsLookup,
): Promise<ReadablePage> {
  const { profile, cachePolicy } = auth;
  const page = await fetchAuthenticatedReadablePage(url, profile, {
    env,
    ...(signal !== undefined ? { signal } : {}),
    ...(lookup !== undefined ? { lookup } : {}),
  });
  return {
    url: page.url,
    title: page.title,
    content: page.content,
    authenticated: { profile: profile.name, cachePolicy },
    ...(page.declaredLinks !== undefined ? { declaredLinks: page.declaredLinks } : {}),
    ...(page.extraction !== undefined ? { extraction: page.extraction } : {}),
  };
}

async function fetchTestPage(url: string, fetchPageText: NonNullable<FetchPageRuntime['fetchPageText']>, signal?: AbortSignal): Promise<ReadablePage> {
  const html = await fetchPageText(url, signal);
  const title = readHtmlTitle(html);
  rejectExplicitLoginWall({ html, title });
  return { url, title, content: stripHtml(html), rawHtml: html };
}

interface NativeReadContext {
  url: string;
  signal: AbortSignal | undefined;
  lookup: DnsLookup | undefined;
  runtime: FetchPageRuntime | undefined;
}

function readHtmlTitle(html: string): string {
  return cleanText((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '').trim());
}

async function readBridgeCandidate(bridge: ScraplingBridge, context: NativeReadContext): Promise<NativePageInput> {
  // Python may already have followed redirects; these checks admit evidence,
  // but do not claim to prevent requests made inside the bridge process.
  const result = await bridge.fetch(context.url);
  const finalUrl = await admittedBridgeUrl(result.url, context);
  assertNotLeverPostingRedirect(finalUrl);
  const title = result.title || readHtmlTitle(result.content);
  const candidate = { url: finalUrl, title, html: result.content };
  rejectExplicitLoginWall(candidate);
  return { ...candidate, links: Array.isArray(result.links) && result.links.length > 0 ? result.links : undefined };
}

async function admittedBridgeUrl(resultUrl: unknown, context: NativeReadContext): Promise<string> {
  let finalUrl: string;
  try {
    finalUrl = typeof resultUrl === 'string' && resultUrl.trim() ? validateHttpUrl(resultUrl) : context.url;
  } catch {
    throw new Error('Scrapling bridge returned blocked URL');
  }
  await resolvePublicHostname(new URL(finalUrl).hostname, context.signal, context.lookup);
  return finalUrl;
}

/** Retain the original first failure and any Analyze-ineligible failure separately. */
interface NativeRecoveryState {
  hasToken: boolean;
  primaryError?: unknown;
  analyzeBlockedError?: unknown;
  plain?: NativePageInput;
}

function recordNativeFailure(state: NativeRecoveryState, error: unknown, signal?: AbortSignal): void {
  state.primaryError ??= error;
  if (!isDiffbotFallbackEligible(error, signal)) state.analyzeBlockedError ??= error;
}

function externalRecovery(context: NativeReadContext, error?: unknown): Promise<ReadablePage | undefined> {
  return tryExternalFetch(context.url, context.runtime?.env ?? process.env, context.signal, context.lookup, error);
}

async function attemptBridge(bridge: ScraplingBridge, context: NativeReadContext, state: NativeRecoveryState): Promise<ReadablePage | undefined> {
  try {
    const candidate = await readBridgeCandidate(bridge, context);
    if (stripHtml(candidate.html).trim()) return finalizeNativePage(candidate);
    if (!state.hasToken) {
      const external = await externalRecovery(context);
      return external ?? finalizeNativePage(candidate);
    }
  } catch (error) {
    // Explicit admission and login failures cannot become plain-fetch success.
    if (error instanceof LeverPostingError || error instanceof ContentLoginWallError) throw error;
    if (state.hasToken) recordNativeFailure(state, error, context.signal);
    // Legacy no-token path ignores a bridge failure before plain fetch.
  }
  return undefined;
}

async function attemptPlain(context: NativeReadContext, state: NativeRecoveryState): Promise<ReadablePage | undefined> {
  const { url, signal, lookup } = context;
  try {
    const html = await fetchText(url, signal ?? {}, signal, undefined, lookup, assertNotLeverPostingRedirect);
    state.plain = { url, title: readHtmlTitle(html), html };
    rejectExplicitLoginWall(state.plain);
    if (stripHtml(html).trim()) return finalizeNativePage(state.plain);
  } catch (error) {
    if (error instanceof LeverPostingError) throw error;
    if (!state.hasToken) {
      const external = await externalRecovery(context, error);
      if (external) return external;
      throw error;
    }
    recordNativeFailure(state, error, signal);
    if (state.analyzeBlockedError) throw state.analyzeBlockedError;
  }
  return undefined;
}

export async function fetchReadablePage(
  rawUrl: string,
  signal?: AbortSignal,
  bridge?: ScraplingBridge,
  lookup?: DnsLookup,
  runtime?: FetchPageRuntime,
): Promise<ReadablePage> {
  const trimmed = rawUrl.trim();
  // Auth seam first: an authenticated fetch skips the fetchPageText test
  // seam, the bridge, Diffbot, and external fetch entirely.
  if (runtime?.authFetch) {
    return fetchAuthenticatedPage(trimmed, runtime.authFetch, runtime.env ?? process.env, signal, lookup);
  }
  // Test seam: serve HTML without SSRF validation or network. Production
  // never sets fetchPageText, so every real fetch still validates below.
  // The seam also skips Diffbot fallback so tests stay deterministic.
  if (runtime?.fetchPageText) {
    return fetchTestPage(trimmed, runtime.fetchPageText, signal);
  }
  const url = validateHttpUrl(rawUrl);
  // DNS preflight: reject hostnames resolving to private/reserved IPs (matches browser path)
  await resolvePublicHostname(new URL(url).hostname, signal, lookup);

  const context: NativeReadContext = { url, signal, lookup, runtime };
  const state: NativeRecoveryState = { hasToken: Boolean((runtime?.env ?? process.env).DIFFBOT_TOKEN?.trim()) };
  if (bridge) {
    const page = await attemptBridge(bridge, context, state);
    if (page) return page;
  }
  const plain = await attemptPlain(context, state);
  if (plain) return plain;
  if (state.analyzeBlockedError) throw state.analyzeBlockedError;
  return recoverNativePage(context, state);
}

async function recoverNativePage(context: NativeReadContext, state: NativeRecoveryState): Promise<ReadablePage> {
  const { url, signal, lookup, runtime } = context;
  const { primaryError } = state;
  // Diffbot Analyze-GET fallback: recoverable failures only, after
  // native/Scrapling exhaustion. No behavior without DIFFBOT_TOKEN.
  const env = runtime?.env ?? process.env;
  const token = env.DIFFBOT_TOKEN?.trim();
  if (!token) {
    // No Diffbot token: Analyze skipped, but gated external fetch still
    // runs when the native failure is eligible.
    const external = await externalRecovery(context, primaryError);
    if (external) return external;
    if (primaryError) throw primaryError;
    return finalizeNativePage(state.plain ?? { url, title: '', html: '' });
  }
  const budget = runtime?.fallbackBudget ?? createAnalyzeBudget(undefined, env);
  if (budget.remaining <= 0) {
    const external = await externalRecovery(context, primaryError);
    if (external) return external;
    if (primaryError) throw primaryError;
    return { url, title: '', content: '', rawHtml: '' };
  }
  const safePrimary = primaryError
    ? (primaryError instanceof Error ? primaryError.message : String(primaryError)).slice(0, 500)
    : undefined;
  try {
    const analyzed = await analyzePage(url, {
      token,
      ...(signal !== undefined ? { signal } : {}),
      ...(lookup !== undefined ? { lookup } : {}),
      budget,
    });
    const links = Array.isArray(analyzed.links) && analyzed.links.length > 0 ? analyzed.links : undefined;
    return {
      url: analyzed.url,
      title: analyzed.title || '',
      content: analyzed.content,
      ...(links ? { links } : {}),
      fallback: { provider: 'diffbot', path: 'fallback', qualityImpact: 'not_assessed' },
      ...(safePrimary !== undefined ? { primaryError: safePrimary } : {}),
    };
  } catch {
    const external = await externalRecovery(context, primaryError);
    if (external) return external;
    if (primaryError) throw primaryError;
    throw new Error('Diffbot Analyze fallback failed and the native fetch returned no usable content');
  }
}

export function stripHtml(html: string): string {
  return cleanText(html
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--([\s\S]*?)-->/g, ' ')
    .replace(/<[^>]+>/g, ' '));
}

export function cleanText(text: string): string {
  return text
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface BoundedPageText {
  text: string;
  shown: string;
  truncated: boolean;
  omittedChars: number;
}

/** Bound page text to maxChars with a visible truncation marker inside budget. */
export function boundPageText(content: string, maxChars: number): BoundedPageText {
  // Fetch-only semantic presentation (block/sentence truncation, nav
  // filtering, link neutralization) lives in src/web-presentation.ts.
  const presented = presentPageText(content, maxChars);
  return { text: presented.text, shown: presented.shown, truncated: presented.truncated, omittedChars: presented.omittedChars };
}
