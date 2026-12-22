// Social core vocabulary: platforms, actions, entity kinds, the canonical
// action registry, and SocialError. Foundational module with no runtime
// imports — social-entity-contract and the social-contract facade build on it.
// Never import from the facade here; that would create a runtime cycle.

export const SOCIAL_PLATFORMS = [
  'twitter',
  'reddit',
  'xiaohongshu',
  'facebook',
  'instagram',
  'v2ex',
  'linkedin',
] as const;

export type SocialPlatform = (typeof SOCIAL_PLATFORMS)[number];

export const SOCIAL_ACTIONS = [
  'search',
  'get_post',
  'get_thread',
  'get_comments',
  'get_comment_replies',
  'get_profile',
  'get_user_posts',
  'get_user_comments',
  'get_followers',
  'get_following',
  'get_feed',
  'get_trending',
  'get_saved',
  'get_notifications',
  'get_community',
  'get_community_posts',
  'get_topic',
  'get_groups',
  'get_events',
  'get_friend_suggestions',
  'get_memories',
  'get_marketplace_inbox',
  'get_marketplace_listings',
  'get_self_profile',
  'get_article',
  'get_user_collection',
  'get_bookmark_folder',
  'get_bookmark_folders',
  'get_company',
  'get_connections',
  'get_creator_note_detail',
  'get_creator_notes',
  'get_creator_notes_summary',
  'get_creator_profile',
  'get_creator_stats',
  'get_device_feed',
  'get_draft',
  'get_drafts',
  'get_frontpage',
  'get_inbox',
  'get_inbox_thread',
  'get_job',
  'get_job_preferences',
  'get_latest',
  'get_liked_posts',
  'get_list_members',
  'get_list_posts',
  'get_lists',
  'get_nodes',
  'get_post_analytics',
  'get_profile_analytics',
  'get_profile_experience',
  'get_profile_projects',
  'get_salesnav_inbox',
  'get_salesnav_thread',
  'get_sent_invitations',
  'get_services',
  'get_subscriptions',
  'search_jobs',
  'search_salesnav',
] as const;

export type SocialAction = (typeof SOCIAL_ACTIONS)[number];

export type SocialAuthTier = 'cookie' | 'anonymous' | 'api_key';

export type SocialPaginationMode = 'cursor' | 'page' | 'none';

export type SocialEntityKind =
  | 'social_post'
  | 'social_comment'
  | 'social_account'
  | 'social_thread'
  | 'social_community'
  | 'social_media'
  | 'social_relationship'
  | 'social_engagement'
  | 'social_topic'
  | 'social_notification'
  | 'social_reference';

export const SOCIAL_ENTITY_KINDS: ReadonlySet<string> = new Set([
  'social_post',
  'social_comment',
  'social_account',
  'social_thread',
  'social_community',
  'social_media',
  'social_relationship',
  'social_engagement',
  'social_topic',
  'social_notification',
  'social_reference',
]);

export function isSocialPlatform(value: unknown): value is SocialPlatform {
  return typeof value === 'string' && (SOCIAL_PLATFORMS as readonly string[]).includes(value);
}

export function isSocialAction(value: unknown): value is SocialAction {
  return typeof value === 'string' && (SOCIAL_ACTIONS as readonly string[]).includes(value);
}

/** Closed OpenCLI supplemental read commands. No generic command or option escape hatch. */
export interface OpenCliExtraSpec {
  action: SocialAction;
  command: string;
  selector?: 'user' | 'postId' | 'community' | 'topic' | 'query';
  takesLimit: boolean;
  /** Hard limit ceiling when the command takes a limit; defaults to 100. */
  maxLimit?: number;
  fields: readonly string[];
}
export const OPENCLI_EXTRA_SPECS: Readonly<Partial<Record<SocialPlatform, readonly OpenCliExtraSpec[]>>> = {
  twitter: [
    { action: 'get_user_collection', command: 'collection', selector: 'user', takesLimit: true, fields: ['id','author','name','text','likes','retweets','replies','views','created_at','url','media_urls','is_retweet'] },
    { action: 'get_article', command: 'article', selector: 'postId', takesLimit: false, fields: ["title", "author", "content", "url"] },
    { action: 'get_bookmark_folders', command: 'bookmark-folders', takesLimit: false, fields: ["id", "name", "items", "created_at"] },
    { action: 'get_bookmark_folder', command: 'bookmark-folder', selector: 'topic', takesLimit: true, fields: ["id", "author", "text", "likes", "retweets", "bookmarks", "created_at", "url", "media_urls"] },
    { action: 'get_device_feed', command: 'device-follow', takesLimit: true, fields: ["id", "author", "text", "likes", "retweets", "replies", "views", "created_at", "url"] },
    { action: 'get_liked_posts', command: 'likes', selector: 'user', takesLimit: true, fields: ["id", "author", "name", "text", "likes", "retweets", "created_at", "url", "media_urls"] },
    { action: 'get_lists', command: 'lists', takesLimit: true, fields: ["id", "name", "members", "followers", "mode"] },
    { action: 'get_list_members', command: 'list-members', selector: 'topic', takesLimit: true, fields: ["screen_name", "name", "bio", "followers", "verified", "user_id"] },
    { action: 'get_list_posts', command: 'list-tweets', selector: 'topic', takesLimit: true, fields: ["id", "author", "text", "likes", "retweets", "replies", "views", "created_at", "url", "media_urls"] },
    { action: 'get_self_profile', command: 'whoami', takesLimit: false, fields: ["logged_in", "site", "username", "url"] },
  ],
  reddit: [
    { action: 'get_frontpage', command: 'frontpage', takesLimit: true, fields: ["title", "subreddit", "author", "upvotes", "comments", "url"] },
    { action: 'get_subscriptions', command: 'subscribed', takesLimit: true, fields: ["id", "subreddit", "title", "subscribers", "description", "url"] },
    { action: 'get_liked_posts', command: 'upvoted', takesLimit: true, fields: ["title", "subreddit", "score", "comments", "url"] },
    { action: 'get_self_profile', command: 'whoami', takesLimit: false, fields: ["field", "value"] },
  ],
  xiaohongshu: [
    { action: 'get_creator_note_detail', command: 'creator-note-detail', selector: 'postId', takesLimit: false, fields: ["section", "metric", "value", "extra"] },
    { action: 'get_creator_notes', command: 'creator-notes', takesLimit: true, fields: ["id", "title", "date", "views", "likes", "collects", "comments", "url"] },
    { action: 'get_creator_notes_summary', command: 'creator-notes-summary', takesLimit: true, fields: ["id", "title", "views", "likes", "collects", "comments", "shares", "avg_view_time", "rise_fans", "top_source", "top_interest", "url"] },
    { action: 'get_creator_profile', command: 'creator-profile', takesLimit: false, fields: ["field", "value"] },
    { action: 'get_creator_stats', command: 'creator-stats', takesLimit: false, fields: ["metric", "total", "trend"] },
    { action: 'get_draft', command: 'draft-open', selector: 'topic', takesLimit: false, fields: ["id", "type", "title", "updated_at", "images", "content"] },
    { action: 'get_drafts', command: 'drafts', takesLimit: false, fields: ["id", "type", "title", "updated_at", "images", "text_preview"] },
    { action: 'get_liked_posts', command: 'liked', takesLimit: true, fields: ["id", "title", "author", "likes", "type", "url"] },
    { action: 'get_self_profile', command: 'whoami', takesLimit: false, fields: ["logged_in", "site", "username", "followers"] },
  ],
  instagram: [
    { action: 'get_self_profile', command: 'whoami', takesLimit: false, fields: ["logged_in", "site", "user_id", "username", "full_name"] },
  ],
  v2ex: [
    { action: 'get_latest', command: 'latest', takesLimit: true, fields: ["id", "title", "node", "replies", "url"] },
    { action: 'get_nodes', command: 'nodes', takesLimit: true, fields: ["name", "title", "topics", "stars"] },
    { action: 'get_user_posts', command: 'user', selector: 'user', takesLimit: true, fields: ["title", "node", "replies", "url"] },
    { action: 'get_self_profile', command: 'me', takesLimit: false, fields: ["username", "balance", "unread_notifications", "daily_reward_ready"] },
  ],
  linkedin: [
    { action: 'get_company', command: 'company', selector: 'community', takesLimit: false, fields: ["name", "industry", "size", "headquarters", "founded", "website", "specialties", "followers", "about", "url"] },
    { action: 'get_connections', command: 'connections', takesLimit: true, fields: ["name", "occupation", "public_id", "connected_at", "url"] },
    { action: 'get_inbox', command: 'inbox', takesLimit: true, fields: ["thread_url", "thread_id", "person_name", "last_message_preview", "unread", "counterparty_type", "category", "timestamp"] },
    { action: 'get_job', command: 'job-detail', selector: 'postId', takesLimit: false, fields: ["title", "company", "location", "workplace_type", "job_type", "applicants", "listed", "apply_url", "company_url", "url", "description"] },
    { action: 'get_job_preferences', command: 'jobs-preferences', takesLimit: false, fields: ["open_to_work", "job_titles", "locations", "job_alerts", "preferences_url", "alerts_url"] },
    { action: 'get_post_analytics', command: 'post-analytics', selector: 'user', takesLimit: true, fields: ["posts_analyzed", "total_reactions", "total_comments", "total_reposts", "total_impressions", "posts_with_media", "posts_with_urls", "latest_posted_at", "latest_reactions", "latest_comments", "latest_reposts", "latest_impressions", "latest_url"] },
    { action: 'get_profile_analytics', command: 'profile-analytics', selector: 'user', takesLimit: false, fields: ["profile_url", "profile_views", "post_impressions", "search_appearances", "followers", "connections"] },
    { action: 'get_profile_experience', command: 'profile-experience', selector: 'user', takesLimit: false, fields: ["title", "employment_type", "company", "date_range", "start_date", "end_date", "location", "location_type", "description", "skills", "urls", "profile_url"] },
    { action: 'get_profile_projects', command: 'profile-projects', selector: 'user', takesLimit: false, fields: ["title", "date_range", "associated_with", "description", "skills", "urls", "profile_url"] },
    { action: 'get_salesnav_inbox', command: 'salesnav-inbox', takesLimit: true, fields: ["thread_id", "thread_url", "person_name", "last_message_snippet", "last_activity_time", "unread", "unread_count", "total_message_count", "archived"] },
    { action: 'search_salesnav', command: 'salesnav-search', selector: 'query', takesLimit: true, maxLimit: 10, fields: ["name", "title", "company", "location", "degree", "profile_url", "lead_url"] },
    { action: 'get_salesnav_thread', command: 'salesnav-thread', selector: 'topic', takesLimit: true, fields: ["thread_id", "thread_url", "sender", "text", "timestamp", "subject", "message_id", "delivered_at", "type", "total_message_count"] },
    { action: 'search_jobs', command: 'search', selector: 'query', takesLimit: true, fields: ["title", "company", "location", "listed", "salary", "url"] },
    { action: 'get_sent_invitations', command: 'sent-invitations', takesLimit: false, fields: ["name", "profile_url", "invited_date_text"] },
    { action: 'get_services', command: 'services-read', selector: 'user', takesLimit: false, fields: ["service_url", "page_title", "overview", "availability", "work_locations", "pricing", "services_provided", "services_count", "reviews_visibility"] },
    { action: 'get_inbox_thread', command: 'thread-snapshot', selector: 'topic', takesLimit: false, fields: ["thread_url", "recipient", "message_count", "latest_text"] },
    { action: 'get_self_profile', command: 'whoami', takesLimit: false, fields: ["logged_in", "site", "public_id", "plain_id", "name"] },
  ],
};
export function openCliExtraSpec(platform: SocialPlatform, action: SocialAction): OpenCliExtraSpec | undefined {
  return OPENCLI_EXTRA_SPECS[platform]?.find(spec => spec.action === action);
}

// ── Advertised canonical actions per platform (capability table) ──
// Platform-scoped. Unsupported actions stay unadvertised; the registry here is
// the single source of truth for what each platform accepts. Never maintain a
// duplicate of these lists elsewhere.

export const SOCIAL_CANONICAL_ACTIONS: Readonly<Record<SocialPlatform, readonly SocialAction[]>> = {
  twitter: [
    'search', 'get_post', 'get_thread', 'get_comments', 'get_comment_replies',
    'get_profile', 'get_user_posts', 'get_followers', 'get_following',
    'get_feed', 'get_trending', 'get_saved', 'get_notifications',
    ...OPENCLI_EXTRA_SPECS.twitter!.map(spec => spec.action)],
  reddit: [
    'search', 'get_post', 'get_thread', 'get_comments', 'get_comment_replies',
    'get_profile', 'get_user_posts', 'get_user_comments', 'get_feed',
    'get_trending', 'get_saved', 'get_community', 'get_community_posts',
    ...OPENCLI_EXTRA_SPECS.reddit!.map(spec => spec.action)],
  xiaohongshu: [
    'search', 'get_post', 'get_comments', 'get_profile', 'get_user_posts',
    'get_followers', 'get_following', 'get_feed', 'get_saved', 'get_notifications',
    ...OPENCLI_EXTRA_SPECS.xiaohongshu!.map(spec => spec.action)],
  facebook: ['search', 'get_profile', 'get_user_posts', 'get_feed', 'get_notifications', 'get_community', 'get_community_posts', 'get_post', 'get_groups', 'get_events', 'get_friend_suggestions', 'get_memories', 'get_marketplace_inbox', 'get_marketplace_listings', 'get_self_profile'],
  instagram: [
    'search', 'get_profile', 'get_user_posts', 'get_followers', 'get_following',
    'get_trending', 'get_saved',
    ...OPENCLI_EXTRA_SPECS.instagram!.map(spec => spec.action)],
  v2ex: [
    'get_topic', 'get_thread', 'get_comments', 'get_profile', 'get_trending',
    'get_community', 'get_community_posts', 'get_notifications',
    ...OPENCLI_EXTRA_SPECS.v2ex!.map(spec => spec.action)],
  linkedin: ['search', 'get_profile', 'get_user_posts', 'get_feed', ...OPENCLI_EXTRA_SPECS.linkedin!.map(spec => spec.action)],
};

export function canonicalActionsFor(platform: SocialPlatform): readonly SocialAction[] {
  return SOCIAL_CANONICAL_ACTIONS[platform];
}

export function isAdvertisedAction(platform: SocialPlatform, action: SocialAction): boolean {
  return SOCIAL_CANONICAL_ACTIONS[platform].includes(action);
}

/**
 * Validate that `action` is an advertised canonical action for the platform.
 * Unknown or unadvertised action names throw unsupported_action — no alias
 * mapping, no fallback spelling. Throws before any backend dispatch.
 */
export function resolveSocialAction(platform: SocialPlatform, action: string): SocialAction {
  if (!isSocialAction(action) || !SOCIAL_CANONICAL_ACTIONS[platform].includes(action)) {
    throw new SocialError('unsupported_action', `Unsupported ${platform} action: ${String(action).slice(0, 32)}`, { platform });
  }
  return action;
}

// ── Errors ──

export type SocialErrorCode =
  | 'invalid_request'
  | 'unsupported_action'
  | 'not_found'
  | 'backend_unavailable'
  | 'authentication_required'
  | 'permission_denied'
  | 'rate_limited'
  | 'upstream_error'
  | 'malformed_upstream'
  | 'cursor_invalid'
  | 'cursor_mismatch';

const RETRYABLE_ERROR_CODES: ReadonlySet<SocialErrorCode> = new Set([
  'backend_unavailable',
  'rate_limited',
  'upstream_error',
  'malformed_upstream',
]);

export class SocialError extends Error {
  readonly code: SocialErrorCode;
  readonly platform?: SocialPlatform;
  readonly backend?: string;
  readonly retryable: boolean;

  constructor(
    code: SocialErrorCode,
    message: string,
    options?: { platform?: SocialPlatform; backend?: string; retryable?: boolean; cause?: unknown },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'SocialError';
    this.code = code;
    if (options?.platform !== undefined) this.platform = options.platform;
    if (options?.backend !== undefined) this.backend = options.backend;
    this.retryable = options?.retryable ?? RETRYABLE_ERROR_CODES.has(code);
  }
}
