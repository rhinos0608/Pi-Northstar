import { sanitizeInlineDataUris } from '../../core/data-uri-sanitize.js';
import { fetchLeverPostingPayload, type LeverPostingTransportOptions } from './lever-posting-transport.js';
import { LeverPostingError, type LeverPostingUrl } from './lever-posting-url.js';

export { admitLeverPostingFetch, assertNotLeverPostingRedirect, LeverPostingError, parseLeverPostingUrl } from './lever-posting-url.js';
export type { LeverPostingUrl } from './lever-posting-url.js';

interface LeverPostingObservationBase {
  observedAt: string;
  url: string;
  apiUrl: string;
  site: string;
  id: string;
}

export type LeverPostingObservation =
  | (LeverPostingObservationBase & { state: 'unavailable' })
  | (LeverPostingObservationBase & {
      state: 'observed';
      title: string;
      location?: string;
      commitment?: string;
      team?: string;
      department?: string;
      workplaceType?: string;
    });

type ReadOptions = LeverPostingTransportOptions;
type PostingData = Record<string, unknown> & { text: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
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

function projectPosting(data: PostingData, base: LeverPostingObservationBase): Extract<LeverPostingObservation, { state: 'observed' }> {
  const title = cleanField(data.text, 'title');
  if (!title.trim()) throw new LeverPostingError('Lever posting response missing title');
  const observation: LeverPostingObservation = { ...base, state: 'observed', title };
  const categories = isRecord(data.categories) ? data.categories : {};
  for (const field of ['location', 'commitment', 'team', 'department'] as const) {
    const value = categories[field];
    if (typeof value === 'string' && value.trim()) observation[field] = cleanField(value, field);
  }
  if (typeof data.workplaceType === 'string' && data.workplaceType.trim()) observation.workplaceType = cleanField(data.workplaceType, 'workplaceType');
  return observation;
}

/** One anonymous bounded GET, no redirects, no page fallback and no application fields. */
export async function readLeverPosting(posting: LeverPostingUrl, options: ReadOptions = {}): Promise<LeverPostingObservation> {
  const result = await fetchLeverPostingPayload(posting, options);
  const base = { observedAt: result.observedAt, url: posting.url, apiUrl: posting.apiUrl, site: posting.site, id: posting.id };
  if (result.state === 'unavailable') return { ...base, state: 'unavailable' };
  return projectPosting(validatePosting(result.payload, posting), base);
}
