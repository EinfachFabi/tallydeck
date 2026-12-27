import type {
  AnimeScheduleResponse,
  AnimeTranslationResponse,
  AnimeUpcomingResponse,
  AuthStatus,
  CinemaConfig,
  CinemaListResponse,
  CompleteAllResult,
  Feed,
  FeedType,
  FullBackupPayload,
  Health,
  Item,
  ItemsResponse,
  MovieDetail,
  OpmlImportResult,
  RestoreBackupResult,
  ServerSettings,
  SyncResult,
  TelemetrySummary,
  Topic,
  TopicColor,
  TwitchImportResult,
  TwitchStream,
  TwitchStreamsResponse,
  VersionInfo,
} from './types';

export const UNCATEGORIZED_TOKEN = '__uncategorized__';

/** Dispatched on window when the server rejects a request because the session is missing or expired. */
export const UNAUTHORIZED_EVENT = 'tallydeck:unauthorized';

/** Identifies this tab, so it can ignore live events caused by its own changes. */
export const CLIENT_ID = Math.random().toString(36).slice(2) + Date.now().toString(36);

export class ApiError extends Error {
  code: string;
  status: number;

  constructor(code: string, status: number, message: string) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: { 'X-Client-Id': CLIENT_ID, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError('network', 0, 'Network error');
  }
  if (res.status === 204) return undefined as T;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (data.error === 'unauthorized') window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
    throw new ApiError(data.error ?? 'unknown', res.status, data.message ?? res.statusText);
  }
  return data as T;
}

function qs(params: Record<string, string | number | boolean | undefined | null>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') search.set(key, String(value));
  }
  return search.toString();
}

interface UnreadFilter {
  type: FeedType;
  feedId?: number | null;
  category?: string | null;
  hideShorts: boolean;
  search?: string;
}

export const api = {
  authStatus: () => request<AuthStatus>('GET', '/api/auth'),

  login: (password: string) => request<AuthStatus>('POST', '/api/auth/login', { password }),

  logout: () => request<void>('POST', '/api/auth/logout'),

  health: () => request<Health>('GET', '/api/health'),

  getTelemetry: (hours = 24) => request<TelemetrySummary>('GET', `/api/telemetry?${qs({ hours })}`),

  version: () => request<VersionInfo>('GET', '/api/version'),

  checkVersion: () => request<VersionInfo>('POST', '/api/version/check'),

  getTopics: () => request<{ topics: Topic[] }>('GET', '/api/topics').then((r) => r.topics),

  createTopic: (name: string, color?: TopicColor) =>
    request<{ topics: Topic[] }>('POST', '/api/topics', { name, color }).then((r) => r.topics),

  updateTopic: (name: string, patch: { newName?: string; color?: TopicColor }) =>
    request<{ topics: Topic[] }>('PATCH', `/api/topics/${encodeURIComponent(name)}`, patch).then((r) => r.topics),

  deleteTopic: (name: string) =>
    request<{ topics: Topic[] }>('DELETE', `/api/topics/${encodeURIComponent(name)}`).then((r) => r.topics),

  getSettings: () => request<{ settings: ServerSettings }>('GET', '/api/settings').then((r) => r.settings),

  updateSettings: (patch: Partial<ServerSettings>) =>
    request<{ settings: ServerSettings; archived: number }>('PATCH', '/api/settings', patch),

  exportBackup: () => request<FullBackupPayload>('GET', '/api/backup'),

  restoreBackup: (payload: FullBackupPayload) =>
    request<RestoreBackupResult>('POST', '/api/backup', payload),

  getFeeds: (type: FeedType, hideShorts: boolean) =>
    request<{ feeds: Feed[] }>('GET', `/api/feeds?${qs({ type, hideShorts })}`).then((r) => r.feeds),

  addFeed: (type: FeedType, url: string, category?: string | null) =>
    request<{ feed: Feed; added: number }>('POST', '/api/feeds', { type, url, category }),

  updateFeedCategory: (id: number, category: string | null) =>
    request<{ feed: Feed }>('PATCH', `/api/feeds/${id}`, { category }).then((r) => r.feed),

  deleteFeed: (id: number) => request<void>('DELETE', `/api/feeds/${id}`),

  sync: (opts: { type?: FeedType; feedId?: number } = {}) => request<SyncResult>('POST', '/api/feeds/sync', opts),

  exportOpmlUrl: (type: FeedType) => `/api/feeds/opml?${qs({ type })}`,

  importOpml: (type: FeedType, opml: string) =>
    request<OpmlImportResult>('POST', '/api/feeds/opml', { type, opml }),

  getItems: (params: {
    type: FeedType;
    feedId?: number | null;
    category?: string | null;
    hideShorts: boolean;
    inboxLimit?: number;
    completedLimit: number;
    completedDays?: number;
  }) => request<ItemsResponse>('GET', `/api/items?${qs(params)}`),

  setCompleted: (id: number, completed: boolean) =>
    request<{ item: Item }>('PATCH', `/api/items/${id}`, { completed }).then((r) => r.item),

  setStarred: (id: number, starred: boolean) =>
    request<{ item: Item }>('PATCH', `/api/items/${id}`, { starred }).then((r) => r.item),

  /** Exact number of unread items for a filter, not capped by the inbox display limit. */
  countUnread: (filter: UnreadFilter) =>
    request<{ count: number; maxId: number }>('GET', `/api/items/unread-count?${qs({ ...filter })}`),

  completeAll: (params: UnreadFilter & { maxId: number }) =>
    request<CompleteAllResult>('POST', '/api/items/complete-all', params),

  undoCompleteAll: (result: CompleteAllResult) =>
    request<{ updated: number }>('POST', '/api/items/complete-all/undo', {
      ids: result.ids,
      completedAt: result.completedAt,
    }),

  getTwitchStreams: () => request<TwitchStreamsResponse>('GET', '/api/twitch/streams'),

  addTwitchChannel: (channel: string) =>
    request<{ channel: TwitchStream }>('POST', '/api/twitch/channels', { channel }).then((r) => r.channel),

  deleteTwitchChannel: (id: number) => request<void>('DELETE', `/api/twitch/channels/${id}`),

  syncTwitch: () => request<TwitchStreamsResponse>('POST', '/api/twitch/sync'),

  exportTwitchChannelsUrl: () => '/api/twitch/channels/export',

  importTwitchChannels: (content: string) =>
    request<TwitchImportResult>('POST', '/api/twitch/channels/import', { content }),

  /** start/end are Unix timestamps in seconds. */
  getAnimeSchedule: (start: number, end: number, force = false) =>
    request<AnimeScheduleResponse>('GET', `/api/anime/schedule?${qs({ start, end, force: force || undefined })}`),

  getAnimeUpcoming: (force = false) =>
    request<AnimeUpcomingResponse>('GET', `/api/anime/upcoming?${qs({ force: force || undefined })}`),

  /** region is a two-letter country code; empty = worldwide. */
  getMovies: (region: string, force = false) =>
    request<CinemaListResponse>('GET', `/api/cinema?${qs({ region, force: force || undefined })}`),

  getMovie: (id: string) => request<MovieDetail>('GET', `/api/cinema/movies/${encodeURIComponent(id)}`),

  getCinemaConfig: () => request<CinemaConfig>('GET', '/api/cinema/config'),

  setTmdbKey: (key: string) => request<CinemaConfig>('PUT', '/api/cinema/tmdb-key', { key }),

  removeTmdbKey: () => request<CinemaConfig>('DELETE', '/api/cinema/tmdb-key'),

  translateAnimeSynopsis: (mediaId: number, lang: 'de' | 'en', text: string) =>
    request<AnimeTranslationResponse>('POST', '/api/anime/translate', { mediaId, lang, text }),
};
