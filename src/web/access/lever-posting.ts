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

function assertPostingIdentity(data: Record<string, unknown>, posting: LeverPostingUrl): void {
  const normalizedId = typeof data.id === 'string' ? data.id.toLowerCase() : undefined;
  if (normalizedId !== posting.id || data.hostedUrl !== posting.url) {
    throw new LeverPostingError('Lever posting identity mismatch');
  }
}

function requirePostingTitle(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new LeverPostingError('Lever posting response missing title');
  return value;
}

function validatePosting(payload: unknown, posting: LeverPostingUrl): PostingData {
  if (!isRecord(payload)) throw new LeverPostingError('Lever posting response malformed');
  assertPostingIdentity(payload, posting);
  return { ...payload, text: requirePostingTitle(payload.text) };
}

function cleanField(value: string, field: string): string {
  return sanitizeInlineDataUris(value.slice(0, 500), `fetch.lever.${field}`).text;
}

const CATEGORY_FIELDS = ['location', 'commitment', 'team', 'department'] as const;
type PostingField = typeof CATEGORY_FIELDS[number] | 'workplaceType';

function projectOptionalFields(data: PostingData): Partial<Record<PostingField, string>> {
  const categories = isRecord(data.categories) ? data.categories : {};
  const fields: Record<PostingField, unknown> = {
    location: categories.location,
    commitment: categories.commitment,
    team: categories.team,
    department: categories.department,
    workplaceType: data.workplaceType,
  };
  const projected: Partial<Record<PostingField, string>> = {};
  for (const field of [...CATEGORY_FIELDS, 'workplaceType'] as const) {
    const value: unknown = fields[field];
    if (typeof value === 'string' && value.trim()) projected[field] = cleanField(value, field);
  }
  return projected;
}

function projectPosting(data: PostingData, base: LeverPostingObservationBase): Extract<LeverPostingObservation, { state: 'observed' }> {
  const title = requirePostingTitle(cleanField(data.text, 'title'));
  return { ...base, state: 'observed', title, ...projectOptionalFields(data) };
}

/** One anonymous bounded GET, no redirects, no page fallback and no application fields. */
export async function readLeverPosting(posting: LeverPostingUrl, options: ReadOptions = {}): Promise<LeverPostingObservation> {
  const result = await fetchLeverPostingPayload(posting, options);
  const base = { observedAt: result.observedAt, url: posting.url, apiUrl: posting.apiUrl, site: posting.site, id: posting.id };
  if (result.state === 'unavailable') return { ...base, state: 'unavailable' };
  return projectPosting(validatePosting(result.payload, posting), base);
}
