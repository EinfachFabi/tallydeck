export type FeedType = 'youtube' | 'rss';

export interface Feed {
  id: number;
  type: FeedType;
  title: string;
  feedUrl: string;
  sourceUrl: string | null;
  siteUrl: string | null;
  channelId: string | null;
  iconUrl: string | null;
  category: string | null;
  lastFetchedAt: number | null;
  lastError: string | null;
  httpStatus?: number | null;
  nextFetchAt?: number | null;
  failureCount?: number;
  pausedReason?: string | null;
  createdAt: number;
  unreadCount: number;
  totalCount: number;
}

export interface Item {
  id: number;
  feedId: number;
  feedTitle: string;
  feedIconUrl: string | null;
  feedCategory: string | null;
  externalId: string;
  title: string;
  url: string;
  thumbnailUrl: string | null;
  author: string | null;
  summary: string | null;
  publishedAt: number | null;
  isShort: boolean;
  isCompleted: boolean;
  isArchived?: boolean;
  completedAt: number | null;
  isStarred: boolean;
  starredAt: number | null;
  createdAt: number;
}

export interface Stats {
  totalCompleted: number;
  completedThisWeek: number;
  completedLastWeek: number;
  avgPerWeek: number;
  pendingCount: number;
  feedCount: number;
  weekly: number[];
}

export interface ItemsResponse {
  uncompleted: Item[];
  completed: Item[];
  completedTotal: number;
  starred: Item[];
  stats: Stats;
}

export interface CompleteAllResult {
  updated: number;
  ids: number[];
  completedAt: number;
}

export interface AuthStatus {
  enabled: boolean;
  authenticated: boolean;
}

export interface SyncResult {
  added: number;
  feeds: number;
  errors: { feedId: number; title: string; error: string }[];
  finishedAt: number;
}

export interface OpmlImportResult {
  imported: number;
  skipped: number;
  failed: number;
  errors: { url: string; error: string }[];
}

export type PollIntervalMinutes = 0 | 5 | 15 | 30 | 60;
export type TwitchPollIntervalMinutes = 15 | 30 | 60 | 120;
export type AnimePollIntervalMinutes = 30 | 60;

export interface ServerSettings {
  pollIntervalMinutes: PollIntervalMinutes;
  twitchPollIntervalMinutes: TwitchPollIntervalMinutes;
  animePollIntervalMinutes: AnimePollIntervalMinutes;
  /** 1–7 */
  cinemaSyncIntervalDays: number;
  autoArchiveEnabled: boolean;
  autoArchiveDays: number;
}

export interface TwitchStream {
  id: number;
  login: string;
  displayName: string;
  avatarUrl: string | null;
  url: string;
  isLive: boolean;
  title: string | null;
  gameName: string | null;
  viewerCount: number | null;
  startedAt: string | null;
  thumbnailUrl: string | null;
  createdAt: number;
}

export interface TwitchStreamsResponse {
  channels: TwitchStream[];
  mode: 'helix' | 'gql';
  lastSyncedAt: number | null;
  syncing: boolean;
  lastError: string | null;
  pollIntervalMinutes: TwitchPollIntervalMinutes;
}

export interface TwitchImportResult {
  imported: number;
  skipped: number;
  failed: number;
  errors: { channel: string; error: string }[];
}

export interface FullBackupPayload {
  app: 'tallydeck';
  version: number;
  exportedAt: number;
  serverSettings?: Partial<ServerSettings>;
  clientSettings?: Record<string, unknown>;
  feeds: unknown[];
  items: unknown[];
}

export interface RestoreBackupResult {
  feedsRestored: number;
  itemsRestored: number;
  serverSettings: ServerSettings;
}

export interface Health {
  status: string;
  version: string;
  pollIntervalMinutes: number | null;
  lastSyncAt: number | null;
  syncing: boolean;
  lastTwitchSyncAt?: number | null;
  twitchSyncing?: boolean;
  lastAnimeSyncAt?: number | null;
  animeSyncing?: boolean;
}

/** Palette index (0..15), custom #rrggbb hex color, or null = automatic color. */
export type TopicColor = number | string | null;

export interface Topic {
  name: string;
  color: TopicColor;
  youtubeCount: number;
  rssCount: number;
}

export interface VersionInfo {
  current: string;
  latest: string | null;
  updateAvailable: boolean;
  packageUrl: string | null;
  packagesUrl: string;
  repoUrl: string;
  dockerImage: string;
  checkEnabled: boolean;
  checkedAt: number | null;
  error: string | null;
}

// ---------- Anime (AniList) ----------

export interface AnimeTitle {
  romaji: string | null;
  english: string | null;
  native: string | null;
}

export interface AnimeLink {
  site: string;
  url: string;
  language: string | null;
}

export type AnimeScoreSource = 'self' | 'prequel' | 'source';

export interface AnimeTrailer {
  url: string;
  site: string;
}

export interface AnimeMedia {
  id: number;
  siteUrl: string;
  title: AnimeTitle;
  coverImage: string | null;
  bannerImage: string | null;
  coverColor: string | null;
  format: string | null;
  status: string | null;
  source: string | null;
  episodes: number | null;
  duration: number | null;
  season: string | null;
  seasonYear: number | null;
  startDate: { year: number | null; month: number | null; day: number | null };
  averageScore: number | null;
  scoreSource?: AnimeScoreSource | null;
  countryOfOrigin: string | null;
  popularity: number;
  genres: string[];
  studio: string | null;
  description: string | null;
  trailer: AnimeTrailer | null;
  nextAiring: { episode: number; airingAt: number } | null;
  streamingLinks: AnimeLink[];
}

export interface AnimeAiring {
  id: number;
  episode: number;
  /** Unix ms of the original broadcast. */
  airingAt: number;
  media: AnimeMedia;
}

export interface UpcomingAnime extends AnimeMedia {
  firstAiringAt: number | null;
}

export interface AnimeScheduleResponse {
  start: number;
  end: number;
  airings: AnimeAiring[];
  fetchedAt: number;
  /** AniList is unavailable; this is the last saved data. */
  stale: boolean;
  pollIntervalMinutes: AnimePollIntervalMinutes;
}

export interface AnimeUpcomingResponse {
  anime: UpcomingAnime[];
  fetchedAt: number;
  /** AniList is unavailable; this is the last saved data. */
  stale: boolean;
  pollIntervalMinutes: AnimePollIntervalMinutes;
}

// ---------- Cinema ----------

export type CinemaSource = 'wikidata' | 'tmdb';

export interface Movie {
  id: string;
  title: string;
  poster: string | null;
  genres: string[];
  /** YYYY-MM-DD */
  releaseDate: string;
  rating: number | null;
  popularity: number;
}

export interface MovieDetail extends Omit<Movie, 'releaseDate' | 'popularity'> {
  backdrop: string | null;
  description: string | null;
  runtimeMinutes: number | null;
  directors: string[];
  cast: string[];
  trailerUrl: string | null;
  url: string;
  releases: { country: string | null; date: string }[];
}

export interface CinemaListResponse {
  source: CinemaSource;
  region: string | null;
  movies: Movie[];
  today: string;
  fetchedAt: number;
  /** The last refresh failed; this is older saved data. */
  stale: boolean;
  /** TMDB rejected the configured key, so Wikidata is used instead. */
  keyRejected: boolean;
}

export interface CinemaConfig {
  source: CinemaSource;
  /** Where the TMDB key comes from; the key itself is never sent to the browser. */
  tmdbKey: 'env' | 'settings' | null;
  /** TMDB rejected the configured key, so Wikidata is used instead. */
  keyRejected: boolean;
}

export interface AnimeTranslationResponse {
  mediaId: number;
  lang: 'de' | 'en';
  text: string;
  translated: boolean;
  cached: boolean;
}

export interface TelemetryServiceStats {
  service: string;
  requests: number;
  notModified: number;
  errors: number;
  bytesIn: number;
  avgDurationMs: number;
}

export interface TelemetryHostStats {
  host: string;
  requests: number;
  notModified: number;
  errors: number;
  bytesIn: number;
}

export interface TelemetrySummary {
  windowHours: number;
  totalRequests: number;
  notModifiedCount: number;
  notModifiedRate: number;
  errorCount: number;
  totalBytesIn: number;
  avgDurationMs: number;
  byService: TelemetryServiceStats[];
  topHosts: TelemetryHostStats[];
  recentErrors: { service: string; host: string; status: number | null; error: string; createdAt: number }[];
}
