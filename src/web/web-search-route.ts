import { validateWebRequest } from './web-contract.js';
import {
  DEFAULT_GITHUB_LIMIT,
  DEFAULT_GITHUB_TRENDING_LIMIT,
  GITHUB_QUERY_MAX,
  GITHUB_SEARCH_PER_PAGE_MAX,
  GITHUB_TRENDING_LIMIT_MAX,
  resolveGithubLimit,
} from '../github/github-request-contract.js';
import { GITHUB_MAX_CURSOR_LENGTH } from '../github/github-contract.js';

// Model-facing shape: single {query} or batch {queries[1..8]}.
// Cursor/category/source stay field-level value constraints enforced below.
interface SearchFilterFields {
  category?: string | undefined;
  githubScope?: string | undefined;
  source?: string | undefined;
  yearFrom?: number | undefined;
  limit?: number | undefined;
  cursor?: string | undefined;
  knowledge?: { entities?: boolean; facts?: boolean; topics?: boolean; sentiment?: boolean; enhance?: boolean } | undefined;
  includeContent?: boolean | undefined;
  recency?: string | undefined;
  domains?: string[] | undefined;
}

export interface SingleSearchParams extends SearchFilterFields {
  query: string;
  queries?: undefined;
}

export interface BatchSearchParams extends SearchFilterFields {
  queries: string[];
  query?: undefined;
}

export type SearchRouteParams = SingleSearchParams | BatchSearchParams;

export interface SearchRoute {
  tool: string;
  args: Record<string, unknown>;
  timeout: number;
}

interface SearchContractInput {
  action: string;
  query?: string;
  queries?: unknown;
  limit?: number;
  includeContent?: unknown;
  recency?: unknown;
  domains?: unknown;
  yearFrom?: unknown;
  category?: string;
  githubScope?: string;
  cursor?: string;
  knowledge?: unknown;
}

function assertSupportedSearchCombination(params: SearchRouteParams): void {
  // Knowledge composition is web-only; reject research/academic combinations
  // before dispatch. Mirrors isResearchCategory in web-contract (not exported;
  // web-contract must stay untouched) so academic cannot slip to the web route
  // where web.ts early-returns an empty envelope and silently drops knowledge.
  if (params.knowledge !== undefined && (params.category === 'research' || params.category === 'academic')) {
    throw new Error(`knowledge is not supported with category "${params.category}"`);
  }
  // Continuation cursors are supported by research and GitHub routes;
  // reject plain/non-specialist cursor use before any dispatch.
  if (params.cursor !== undefined && params.category !== 'github' && params.category !== 'research') {
    throw new Error('cursor requires category "research" or "github"');
  }
  // includeContent/recency/domains refine plain search only: the research
  // backend takes query/source/limit/yearFrom/cursor. Reject research use
  // here so direct route callers fail loudly instead of silent drop.
  if (params.category === 'research' && params.includeContent !== undefined) {
    throw new Error('includeContent is not supported with category "research"');
  }
  if (params.category === 'research' && params.recency !== undefined) {
    throw new Error('recency is not supported with category "research"');
  }
  if (params.category === 'research' && params.domains !== undefined) {
    throw new Error('domains is not supported with category "research"');
  }
  // GitHub discovery specialist: category "github" routes to the internal
  // github backend (search_repos/search/trending), never generic web.
  // Unsupported plain/research refinements reject before any dispatch.
  if (params.category === 'github') {
    if (params.queries !== undefined) {
      throw new Error('category "github" requires a single query: pass query, not queries');
    }
    if (params.includeContent !== undefined) {
      throw new Error('includeContent is not supported with category "github"');
    }
    if (params.recency !== undefined) {
      throw new Error('recency is not supported with category "github"');
    }
    if (params.domains !== undefined) {
      throw new Error('domains is not supported with category "github"');
    }
    if (params.yearFrom !== undefined) {
      throw new Error('yearFrom is not supported with category "github"');
    }
    if (params.knowledge !== undefined) {
      throw new Error('knowledge is not supported with category "github"');
    }
    if (params.source !== undefined) {
      throw new Error('source is not supported with category "github"');
    }
    const scope = params.githubScope ?? 'repositories';
    if (scope !== 'repositories' && scope !== 'code' && scope !== 'trending') {
      throw new Error('githubScope must be one of: repositories, code, trending');
    }
    // Trending is a fixed daily window, never a continuation: cursors reject.
    // Repository/code cursors stay selector-bound via the github domain.
    if (scope === 'trending' && params.cursor !== undefined) {
      throw new Error('cursor is not supported with githubScope "trending"');
    }
    return;
  }
  // githubScope pins the github specialist only; non-github callers must not
  // send it (the canonical route would otherwise silently drop it).
  if (params.githubScope !== undefined) {
    throw new Error('githubScope requires category "github"');
  }
  // Source pins one exact research source; non-research callers must not
  // send it (the canonical route would otherwise silently drop it).
  if (params.source !== undefined && params.category !== 'research') {
    throw new Error('source requires category "research"');
  }
}

function buildSearchContractInput(params: SearchRouteParams): SearchContractInput {
  // Per-category caps enforced by the web contract: out-of-range limits reject
  // with invalid_request instead of silently clamping. The contract also owns
  // XOR query|queries, single-query cursor, and search-only field guards.
  const contractInput: SearchContractInput = { action: 'search' };
  if (params.query !== undefined) contractInput.query = params.query;
  if (params.queries !== undefined) contractInput.queries = params.queries;
  if (params.limit !== undefined) contractInput.limit = params.limit;
  if ('includeContent' in params && params.includeContent !== undefined) contractInput.includeContent = params.includeContent;
  if (params.recency !== undefined) contractInput.recency = params.recency;
  if (params.domains !== undefined) contractInput.domains = params.domains;
  if (params.yearFrom !== undefined) contractInput.yearFrom = params.yearFrom;
  if (params.category !== undefined) contractInput.category = params.category;
  // Cursor rides route-level only: the web contract rejects every cursor
  // (research cursors belong to the research adapters). Single-query only.
  if (params.knowledge !== undefined) contractInput.knowledge = params.knowledge;
  return contractInput;
}

const MAX_SEARCH_CURSOR_LENGTH = 4096;

function assertSingleQueryCursor(params: SearchRouteParams): void {
  if (params.cursor !== undefined) {
    if (params.cursor.trim().length === 0) throw new Error('cursor must be a non-empty string when provided');
    // GitHub repository/code cursors are selector-bound via the github
    // domain (action/backend/fingerprint pin); only length/single-query is
    // enforced here. Trending already rejected cursors above.
    const maxLength = params.category === 'github' ? GITHUB_MAX_CURSOR_LENGTH : MAX_SEARCH_CURSOR_LENGTH;
    if (params.cursor.length > maxLength) {
      throw new Error(`cursor exceeds maximum length of ${maxLength}`);
    }
    if (params.category === 'github') {
      if (params.queries !== undefined) throw new Error('cursor is only supported with a single query');
      return;
    }
    if (params.source === undefined || params.source === 'all') {
      throw new Error('cursor requires one exact research source, not "all"');
    }
    const queryCount = params.queries !== undefined ? params.queries.length : 1;
    if (queryCount !== 1) throw new Error('cursor is only supported with a single query');
  }
}

function buildResearchRoute(params: SearchRouteParams, contractInput: SearchContractInput): SearchRoute {
  const { request } = validateWebRequest({ ...contractInput, limit: contractInput.limit ?? 12 });
  if (request.queries.length !== 1) {
    throw new Error('queries batch is not supported with category "research": pass a single query');
  }
  const single = request.queries[0]!;
  return {
    tool: 'research',
    args: {
      action: 'academic',
      query: single,
      source: params.source ?? 'all',
      limit: request.limit,
      ...(request.yearFrom !== undefined ? { yearFrom: request.yearFrom } : {}),
      ...(params.cursor ? { cursor: params.cursor } : {}),
    },
    timeout: 120_000,
  };
}

function buildGithubRoute(params: SearchRouteParams, env?: Record<string, string | undefined>): SearchRoute {
  // Single-query only: batch already rejected in combination validation.
  const query = params.query?.trim();
  if (query === undefined || query.length === 0) {
    throw new Error('category "github" requires a single non-empty query');
  }
  const scope = params.githubScope ?? 'repositories';
  if (scope === 'trending') {
    // Trending is the fixed daily window: the query is the literal selector
    // and the github domain defaults the window to daily.
    if (query !== 'trending') {
      throw new Error('githubScope "trending" requires query exactly "trending"');
    }
    const limit = resolveGithubLimit(params.limit, 'limit', GITHUB_TRENDING_LIMIT_MAX, DEFAULT_GITHUB_TRENDING_LIMIT);
    return { tool: 'github', args: { action: 'trending', limit }, timeout: 120_000 };
  }
  if (query.length > GITHUB_QUERY_MAX) {
    throw new Error(`query exceeds maximum length of ${GITHUB_QUERY_MAX}`);
  }
  const limit = resolveGithubLimit(params.limit, 'limit', GITHUB_SEARCH_PER_PAGE_MAX, DEFAULT_GITHUB_LIMIT);
  if (scope === 'code') {
    // Code search is token-only: anonymous must fail closed here rather than
    // degrade to an unauthenticated upstream call. The gate reads the
    // effective scoped env (extension/CLI merged env) when supplied and
    // falls back to ambient process.env only for direct/test callers.
    // The token value never enters output/errors.
    const source = env ?? process.env;
    const token = source.GITHUB_TOKEN?.trim() || source.GH_TOKEN?.trim();
    if (!token) {
      throw Object.assign(new Error('githubScope "code" requires a GitHub token: set GITHUB_TOKEN (or GH_TOKEN)'), { code: 'authentication_required' });
    }
    return {
      tool: 'github',
      args: {
        action: 'search', query, limit,
        ...(params.cursor !== undefined ? { cursor: params.cursor } : {}),
      },
      timeout: 120_000,
    };
  }
  return {
    tool: 'github',
    args: {
      action: 'search_repos', query, limit,
      ...(params.cursor !== undefined ? { cursor: params.cursor } : {}),
    },
    timeout: 120_000,
  };
}

function buildCanonicalSearchRoute(params: SearchRouteParams, contractInput: SearchContractInput): SearchRoute {
  const { request } = validateWebRequest(contractInput);
  const single = request.queries.length === 1 ? request.queries[0]! : undefined;
  return {
    tool: 'web_search',
    args: {
      // No provider selection input: backends stay operator-owned
      // (PI_SEARCH_WEB_BACKENDS). Batch order rides the canonical runtime.
      ...(single !== undefined ? { query: single } : { queries: [...request.queries] }),
      limit: request.limit,
      ...(params.category ? { category: params.category } : {}),
      ...(request.includeContent ? { includeContent: true } : {}),
      ...(request.recency !== undefined ? { recency: request.recency } : {}),
      ...(request.domains !== undefined ? { domains: [...request.domains] } : {}),
      ...(request.yearFrom !== undefined ? { yearFrom: request.yearFrom } : {}),
      ...(params.knowledge !== undefined ? { knowledge: params.knowledge } : {}),
    },
    timeout: 120_000,
  };
}

export interface SearchRouteOptions {
  env?: Record<string, string | undefined> | undefined;
}

export function buildSearchRoute(params: SearchRouteParams | Record<string, unknown>, options?: SearchRouteOptions): SearchRoute {
  const normalized = params as SearchRouteParams & Record<string, unknown>;
  if (normalized.mode !== undefined || normalized.depth !== undefined) {
    throw new Error('web_search no longer supports agent mode or depth; use the agent tool');
  }
  assertSupportedSearchCombination(normalized as SearchRouteParams);
  const contractInput = buildSearchContractInput(normalized as SearchRouteParams);
  assertSingleQueryCursor(normalized as SearchRouteParams);
  if (normalized.category === 'github') {
    return buildGithubRoute(normalized as SearchRouteParams, options?.env);
  }
  if (normalized.category === 'research') {
    return buildResearchRoute(normalized as SearchRouteParams, contractInput);
  }
  return buildCanonicalSearchRoute(normalized as SearchRouteParams, contractInput);
}
