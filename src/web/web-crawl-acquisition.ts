import { normalizeUrl } from '../search/fusion.js';
import { extractLinksFromHtml, sameDomain } from './access/link-extraction.js';
import { LeverPostingError } from './access/lever-posting-url.js';
import type { ReadablePage } from './web-page-reader.js';

type CrawlTraversal =
  | { mode: 'linked'; maxDepth: number }
  | { mode: 'flat'; explicitUrlSource: boolean };

interface CrawlPageWork {
  seeds: string[];
  maxPages: number;
  signal: AbortSignal | undefined;
  fetchPage: (url: string) => Promise<ReadablePage>;
  indexPage: (page: ReadablePage) => void;
  traversal: CrawlTraversal;
}

interface FrontierEntry { url: string; depth: number; }

function candidateLinks(page: ReadablePage): string[] {
  if (page.links?.length) return page.links;
  return page.rawHtml ? extractLinksFromHtml(page.rawHtml, page.url) : [];
}

/** Single queue owns normalized scheduling; only links on the initial host enter it. */
class CrawlFrontier {
  private readonly scheduled = new Set<string>();
  private readonly queue: FrontierEntry[] = [];
  private readonly rootHost: string;

  constructor(seeds: string[]) {
    this.rootHost = new URL(seeds[0]!).hostname.replace(/^www\./, '');
    for (const url of seeds) this.schedule({ url, depth: 0 });
  }

  private schedule(entry: FrontierEntry): void {
    const normalized = normalizeUrl(entry.url);
    if (this.scheduled.has(normalized)) return;
    this.scheduled.add(normalized);
    this.queue.push(entry);
  }

  next(): FrontierEntry | undefined {
    return this.queue.shift();
  }

  addLinks(page: ReadablePage, parent: FrontierEntry): void {
    for (const url of candidateLinks(page)) {
      if (sameDomain(url, this.rootHost)) this.schedule({ url, depth: parent.depth + 1 });
    }
  }
}

function isExplicitUrlPolicyRejection(error: unknown): boolean {
  return error instanceof Error && /Private\/reserved|Blocked hostname|Disallowed URL scheme|URL credentials/.test(error.message);
}

/** Both traversals must preserve cancellation and specialist admission failures. */
function rethrowTerminalCrawlFailure(error: unknown, signal?: AbortSignal): void {
  if (signal?.aborted || error instanceof LeverPostingError) throw error;
}

/** A flat explicit URL additionally preserves the caller's URL-policy rejection. */
function rethrowExplicitUrlFailure(error: unknown, traversal: Extract<CrawlTraversal, { mode: 'flat' }>): void {
  if (traversal.explicitUrlSource && isExplicitUrlPolicyRejection(error)) throw error;
}

async function crawlLinkedPages(work: CrawlPageWork, traversal: Extract<CrawlTraversal, { mode: 'linked' }>): Promise<void> {
  const frontier = new CrawlFrontier(work.seeds);
  for (let attempted = 0; attempted < work.maxPages; attempted++) {
    if (work.signal?.aborted) break;
    const entry = frontier.next();
    if (!entry) break;
    try {
      const page = await work.fetchPage(entry.url);
      work.indexPage(page);
      if (entry.depth < traversal.maxDepth) frontier.addLinks(page, entry);
    } catch (error) {
      rethrowTerminalCrawlFailure(error, work.signal);
    }
  }
}

async function crawlFlatPages(work: CrawlPageWork, traversal: Extract<CrawlTraversal, { mode: 'flat' }>): Promise<void> {
  for (const url of work.seeds.slice(0, work.maxPages)) {
    try {
      work.indexPage(await work.fetchPage(url));
    } catch (error) {
      rethrowTerminalCrawlFailure(error, work.signal);
      rethrowExplicitUrlFailure(error, traversal);
    }
  }
}

/** Bound acquisition independently of ranking; preserve typed terminal failures. */
export function acquireCrawlPages(work: CrawlPageWork): Promise<void> {
  return work.traversal.mode === 'linked' ? crawlLinkedPages(work, work.traversal) : crawlFlatPages(work, work.traversal);
}
