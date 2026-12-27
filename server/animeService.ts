import type { DatabaseSync } from './db.ts';
import { AppError, errorMessage } from './errors.ts';
import { decodeHtmlEntities, stripHtmlToText } from './htmlTokenizer.ts';
import { parseRetryAfterMs } from './http.ts';
import type { EventBus } from './events.ts';
import * as repo from './repository.ts';

/**
 * Anime data via the public AniList GraphQL API (https://docs.anilist.co).
 * No API key needed. Responses are cached in memory and refreshed every
 * 30–60 minutes so the frontend never hits AniList directly and we stay
 * well below its rate limit.
 */

const ANILIST_ENDPOINT = 'https://graphql.anilist.co';
const MYMEMORY_ENDPOINT = 'https://api.mymemory.translated.net/get';
const REQUEST_TIMEOUT_MS = 15_000;
const TRANSLATE_TIMEOUT_MS = 10_000;
const MYMEMORY_MAX_BYTES = 450;
const MAX_SYNOPSIS_CHARS = 8_000;
const PER_PAGE = 50;
/** Safety cap: a week of airings is usually 150–300 entries (3–6 pages). */
const MAX_SCHEDULE_PAGES = 12;
const UPCOMING_PAGES = 2;
/** Max allowed schedule window (in seconds) per request. */
const MAX_RANGE_SECONDS = 15 * 24 * 3600;
/** Expired schedules are kept as a fallback for AniList outages; the oldest are dropped beyond this. */
const MAX_CACHED_SCHEDULES = 12;
/** After a failure, serve stale data directly for this long instead of waiting on AniList every time. */
const FAILURE_COOLDOWN_MS = 2 * 60_000;

export type AnimeScoreSource = 'self' | 'prequel' | 'source';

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

export interface AnimeTrailer {
  url: string;
  site: string;
}

export interface AnimeMediaDto {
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
  /** 0–100 score (direct score if available, otherwise prequel or source material score). */
  averageScore: number | null;
  scoreSource: AnimeScoreSource | null;
  countryOfOrigin: string | null;
  popularity: number;
  genres: string[];
  studio: string | null;
  description: string | null;
  trailer: AnimeTrailer | null;
  nextAiring: { episode: number; airingAt: number } | null;
  streamingLinks: AnimeLink[];
}

export interface AnimeAiringDto {
  id: number;
  episode: number;
  /** Unix timestamp in milliseconds (original broadcast time, usually JST). */
  airingAt: number;
  media: AnimeMediaDto;
}

export interface UpcomingAnimeDto extends AnimeMediaDto {
  /** Exact first-episode broadcast time (ms) when AniList already knows it. */
  firstAiringAt: number | null;
}

export interface AnimeScheduleResponse {
  start: number;
  end: number;
  airings: AnimeAiringDto[];
  fetchedAt: number;
  /** True when AniList is unavailable and expired cached data is served instead. */
  stale: boolean;
  pollIntervalMinutes: repo.AnimePollIntervalMinutes;
}

export interface AnimeUpcomingResponse {
  anime: UpcomingAnimeDto[];
  fetchedAt: number;
  /** True when AniList is unavailable and expired cached data is served instead. */
  stale: boolean;
  pollIntervalMinutes: repo.AnimePollIntervalMinutes;
}

export interface AnimeTranslationResponse {
  mediaId: number;
  lang: 'de' | 'en';
  text: string;
  translated: boolean;
  cached: boolean;
}

export interface AnimeLogger {
  info: (msg: string) => void;
  warn: (msg: string) => void;
}

export interface AnimeServiceOptions {
  db?: DatabaseSync;
  fetchImpl?: typeof fetch;
  now?: () => number;
  defaultPollIntervalMinutes?: number;
  libreTranslateUrl?: string;
  logger?: AnimeLogger;
  eventBus?: EventBus;
}

const MEDIA_FIELDS = `
  id siteUrl format status source episodes duration season seasonYear averageScore meanScore
  countryOfOrigin popularity isAdult genres
  description(asHtml: false)
  title { romaji english native }
  coverImage { large color }
  bannerImage
  startDate { year month day }
  studios(isMain: true) { nodes { name } }
  trailer { id site }
  nextAiringEpisode { airingAt episode }
  relations { edges { relationType node { type averageScore meanScore } } }
  externalLinks { site url type language }
`;

const SCHEDULE_QUERY = `
query ($page: Int, $start: Int, $end: Int) {
  Page(page: $page, perPage: ${PER_PAGE}) {
    pageInfo { hasNextPage }
    airingSchedules(airingAt_greater: $start, airingAt_lesser: $end, sort: TIME) {
      id episode airingAt
      media { ${MEDIA_FIELDS} }
    }
  }
}`;

const UPCOMING_QUERY = `
query ($page: Int) {
  Page(page: $page, perPage: ${PER_PAGE}) {
    pageInfo { hasNextPage }
    media(type: ANIME, status: NOT_YET_RELEASED, isAdult: false, sort: [POPULARITY_DESC]) {
      ${MEDIA_FIELDS}
    }
  }
}`;

interface RawRelationEdge {
  relationType?: string | null;
  node?: {
    type?: string | null;
    averageScore?: number | null;
    meanScore?: number | null;
  } | null;
}

interface RawMedia {
  id: number;
  siteUrl?: string | null;
  format?: string | null;
  status?: string | null;
  source?: string | null;
  episodes?: number | null;
  duration?: number | null;
  season?: string | null;
  seasonYear?: number | null;
  averageScore?: number | null;
  meanScore?: number | null;
  countryOfOrigin?: string | null;
  popularity?: number | null;
  isAdult?: boolean | null;
  genres?: (string | null)[] | null;
  description?: string | null;
  title?: Partial<AnimeTitle> | null;
  coverImage?: { large?: string | null; color?: string | null } | null;
  bannerImage?: string | null;
  startDate?: { year?: number | null; month?: number | null; day?: number | null } | null;
  studios?: { nodes?: ({ name?: string | null } | null)[] | null } | null;
  trailer?: { id?: string | null; site?: string | null } | null;
  nextAiringEpisode?: { airingAt?: number | null; episode?: number | null } | null;
  relations?: { edges?: (RawRelationEdge | null)[] | null } | null;
  externalLinks?: ({ site?: string | null; url?: string | null; type?: string | null; language?: string | null } | null)[] | null;
}

interface RawAiring {
  id: number;
  episode: number;
  airingAt: number;
  media: RawMedia | null;
}

interface PageResponse<K extends string, T> {
  data?: { Page?: { pageInfo?: { hasNextPage?: boolean }; [key: string]: unknown } & Record<K, T[]> };
  errors?: { message?: string; status?: number }[];
}

/**
 * Strips residual HTML / AniList markdown from synopsis strings using the HTML tokenizer
 * (no HTML regexes) and normalizes line breaks into clean plain-text paragraphs.
 */
export function cleanAnimeDescription(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const withoutSpoilers = raw.replace(/~!.+?!~/gs, '');
  const text = stripHtmlToText(withoutSpoilers, true);
  return text.length > 0 ? text : null;
}

/** Splits a paragraph into UTF-8 byte-safe segments (e.g. <= 450 bytes for MyMemory). */
export function splitParagraphByBytes(paragraph: string, maxBytes = MYMEMORY_MAX_BYTES): string[] {
  const trimmed = paragraph.trim();
  if (!trimmed) return [];
  if (Buffer.byteLength(trimmed, 'utf8') <= maxBytes) return [trimmed];

  const out: string[] = [];

  function pushWords(segment: string) {
    let current = '';
    for (const word of segment.split(/\s+/).filter(Boolean)) {
      if (Buffer.byteLength(word, 'utf8') > maxBytes) {
        if (current) {
          out.push(current);
          current = '';
        }
        let slice = '';
        for (const ch of word) {
          if (Buffer.byteLength(slice + ch, 'utf8') > maxBytes) {
            out.push(slice);
            slice = ch;
          } else {
            slice += ch;
          }
        }
        if (slice) current = slice;
        continue;
      }
      const next = current ? `${current} ${word}` : word;
      if (Buffer.byteLength(next, 'utf8') <= maxBytes) {
        current = next;
      } else {
        if (current) out.push(current);
        current = word;
      }
    }
    if (current) out.push(current);
  }

  let current = '';
  for (const sentence of trimmed.split(/(?<=[.!?])\s+/).filter(Boolean)) {
    if (Buffer.byteLength(sentence, 'utf8') > maxBytes) {
      if (current) {
        out.push(current);
        current = '';
      }
      pushWords(sentence);
      continue;
    }
    const candidate = current ? `${current} ${sentence}` : sentence;
    if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) {
      current = candidate;
    } else {
      if (current) out.push(current);
      current = sentence;
    }
  }
  if (current) out.push(current);
  return out;
}

function validScore(n: unknown): number | null {
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

function resolveScore(raw: RawMedia): { averageScore: number | null; scoreSource: AnimeScoreSource | null } {
  const direct = validScore(raw.averageScore) ?? validScore(raw.meanScore);
  if (direct !== null) return { averageScore: direct, scoreSource: 'self' };

  const edges = raw.relations?.edges ?? [];
  let bestPrequel: number | null = null;
  let bestSource: number | null = null;

  for (const edge of edges) {
    if (!edge?.node) continue;
    const s = validScore(edge.node.averageScore) ?? validScore(edge.node.meanScore);
    if (s === null) continue;
    if ((edge.relationType === 'PREQUEL' || edge.relationType === 'PARENT') && edge.node.type === 'ANIME') {
      if (bestPrequel === null || s > bestPrequel) bestPrequel = s;
    } else if (edge.relationType === 'ADAPTATION') {
      if (bestSource === null || s > bestSource) bestSource = s;
    }
  }

  if (bestPrequel !== null) return { averageScore: bestPrequel, scoreSource: 'prequel' };
  if (bestSource !== null) return { averageScore: bestSource, scoreSource: 'source' };
  return { averageScore: null, scoreSource: null };
}

function mapTrailer(raw: RawMedia['trailer']): AnimeTrailer | null {
  const id = raw?.id?.trim();
  const site = raw?.site?.trim().toLowerCase();
  if (!id || !site) return null;
  if (site === 'youtube') {
    return { site: 'YouTube', url: `https://www.youtube.com/watch?v=${encodeURIComponent(id)}` };
  }
  if (site === 'dailymotion') {
    return { site: 'Dailymotion', url: `https://www.dailymotion.com/video/${encodeURIComponent(id)}` };
  }
  return null;
}

export function mapMedia(raw: RawMedia): AnimeMediaDto {
  const next = raw.nextAiringEpisode;
  const { averageScore, scoreSource } = resolveScore(raw);
  return {
    id: raw.id,
    siteUrl: raw.siteUrl || `https://anilist.co/anime/${raw.id}`,
    title: {
      romaji: raw.title?.romaji ?? null,
      english: raw.title?.english ?? null,
      native: raw.title?.native ?? null,
    },
    coverImage: raw.coverImage?.large ?? null,
    bannerImage: raw.bannerImage ?? null,
    coverColor: raw.coverImage?.color ?? null,
    format: raw.format ?? null,
    status: raw.status ?? null,
    source: raw.source ?? null,
    episodes: raw.episodes ?? null,
    duration: raw.duration ?? null,
    season: raw.season ?? null,
    seasonYear: raw.seasonYear ?? null,
    startDate: {
      year: raw.startDate?.year ?? null,
      month: raw.startDate?.month ?? null,
      day: raw.startDate?.day ?? null,
    },
    averageScore,
    scoreSource,
    countryOfOrigin: raw.countryOfOrigin ?? null,
    popularity: raw.popularity ?? 0,
    genres: (raw.genres ?? []).filter((g): g is string => typeof g === 'string'),
    studio: raw.studios?.nodes?.find((n) => n?.name)?.name ?? null,
    description: cleanAnimeDescription(raw.description),
    trailer: mapTrailer(raw.trailer),
    nextAiring:
      next?.airingAt && typeof next.episode === 'number'
        ? { episode: next.episode, airingAt: next.airingAt * 1000 }
        : null,
    streamingLinks: (raw.externalLinks ?? [])
      .filter((l) => l?.type === 'STREAMING' && l.url && l.site)
      .map((l) => ({ site: l!.site!, url: l!.url!, language: l!.language ?? null })),
  };
}

function mapUpcoming(raw: RawMedia): UpcomingAnimeDto {
  const base = mapMedia(raw);
  const next = raw.nextAiringEpisode;
  return {
    ...base,
    firstAiringAt: next?.airingAt && next.episode === 1 ? next.airingAt * 1000 : null,
  };
}

type CachedSchedule = Omit<AnimeScheduleResponse, 'pollIntervalMinutes' | 'stale'>;
type CachedUpcoming = Omit<AnimeUpcomingResponse, 'pollIntervalMinutes' | 'stale'>;

interface ScheduleCacheEntry {
  startSec: number;
  endSec: number;
  value: CachedSchedule;
  fetchedAt: number;
}

interface UpcomingCacheEntry {
  value: CachedUpcoming;
  fetchedAt: number;
}

const ANIME_UPCOMING_CACHE_KEY = 'anime:upcoming_v1';
const ANIME_LAST_SCHEDULE_CACHE_KEY = 'anime:last_schedule_v1';

export function createAnimeService(options: AnimeServiceOptions = {}) {
  const db = options.db;
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const logger = options.logger;
  const eventBus = options.eventBus;
  const libreTranslateUrl = options.libreTranslateUrl?.replace(/\/+$/, '');

  let currentPollIntervalMinutes: repo.AnimePollIntervalMinutes = repo.normalizeAnimePollInterval(
    options.defaultPollIntervalMinutes ?? 60,
    60,
  );

  const scheduleCache = new Map<string, ScheduleCacheEntry>();
  let lastScheduleKey: string | null = null;
  let upcomingCache: UpcomingCacheEntry | null = null;
  const memoryTranslationCache = new Map<string, { source: string; translated: string }>();
  const inFlight = new Map<string, Promise<unknown>>();
  /** Time of the last failed refresh per request key. */
  const failedAt = new Map<string, number>();

  let lastSyncedAt: number | null = null;
  let syncingCount = 0;
  let schedulerActive = false;
  let schedulerTimer: ReturnType<typeof setInterval> | null = null;

  // Hydrate persisted Anime caches from SQLite so restarts serve instant warm responses.
  if (db) {
    const savedSchedule = repo.getServiceCache<ScheduleCacheEntry & { key: string }>(db, ANIME_LAST_SCHEDULE_CACHE_KEY);
    if (savedSchedule?.value?.key && savedSchedule.value.value) {
      lastScheduleKey = savedSchedule.value.key;
      scheduleCache.set(savedSchedule.value.key, {
        startSec: savedSchedule.value.startSec,
        endSec: savedSchedule.value.endSec,
        value: savedSchedule.value.value,
        fetchedAt: savedSchedule.value.fetchedAt,
      });
      lastSyncedAt = Math.max(lastSyncedAt ?? 0, savedSchedule.value.fetchedAt);
    }
    const savedUpcoming = repo.getServiceCache<UpcomingCacheEntry>(db, ANIME_UPCOMING_CACHE_KEY);
    if (savedUpcoming?.value?.value) {
      upcomingCache = savedUpcoming.value;
      lastSyncedAt = Math.max(lastSyncedAt ?? 0, savedUpcoming.value.fetchedAt);
    }
  }

  function ttlMs(): number {
    return currentPollIntervalMinutes * 60_000;
  }

  async function query<T>(gql: string, variables: Record<string, unknown>): Promise<T> {
    const started = now();
    let res: Response;
    try {
      res = await fetchImpl(ANILIST_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ query: gql, variables }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      if (db) {
        repo.recordFetchTelemetry(db, {
          service: 'anime',
          host: 'graphql.anilist.co',
          url: ANILIST_ENDPOINT,
          status: null,
          notModified: false,
          bytesIn: 0,
          durationMs: Math.max(0, now() - started),
          error: errorMessage(err),
          createdAt: now(),
        });
      }
      throw new AppError('anime_fetch_failed', 502, `Could not reach AniList: ${errorMessage(err)}`);
    }

    const rawText = await res.text().catch(() => '');
    const bytesIn = Buffer.byteLength(rawText, 'utf8');
    const durationMs = Math.max(0, now() - started);

    if (res.status === 429) {
      const retry = res.headers?.get?.('retry-after');
      const retryMs = parseRetryAfterMs(retry, now());
      if (db) {
        repo.recordFetchTelemetry(db, {
          service: 'anime',
          host: 'graphql.anilist.co',
          url: ANILIST_ENDPOINT,
          status: 429,
          notModified: false,
          bytesIn,
          durationMs,
          error: `HTTP 429${retry ? ` (retry-after: ${retry})` : ''}`,
          createdAt: now(),
        });
      }
      throw new AppError(
        'anime_rate_limited',
        503,
        `AniList rate limit reached${retryMs ? `, retry in ${Math.ceil(retryMs / 1000)}s` : retry ? `, retry in ${retry}s` : ''}.`,
      );
    }

    let body: (T & { errors?: { message?: string }[] }) | null = null;
    try {
      body = rawText ? (JSON.parse(rawText) as T & { errors?: { message?: string }[] }) : null;
    } catch {
      body = null;
    }

    if (!res.ok || !body || (body.errors && body.errors.length > 0)) {
      const msg = body?.errors?.[0]?.message ?? `HTTP ${res.status}`;
      if (db) {
        repo.recordFetchTelemetry(db, {
          service: 'anime',
          host: 'graphql.anilist.co',
          url: ANILIST_ENDPOINT,
          status: res.status,
          notModified: false,
          bytesIn,
          durationMs,
          error: msg,
          createdAt: now(),
        });
      }
      throw new AppError('anime_fetch_failed', 502, `AniList request failed: ${msg}`);
    }

    if (db) {
      repo.recordFetchTelemetry(db, {
        service: 'anime',
        host: 'graphql.anilist.co',
        url: ANILIST_ENDPOINT,
        status: res.status,
        notModified: false,
        bytesIn,
        durationMs,
        createdAt: now(),
      });
    }

    // Pace paginated requests gently if AniList signals we are nearing its rate limit.
    const remainingRaw = res.headers?.get?.('x-ratelimit-remaining');
    const remaining = remainingRaw !== null && remainingRaw !== undefined ? Number(remainingRaw) : Number.NaN;
    if (Number.isFinite(remaining) && remaining <= 5 && remaining >= 0) {
      await new Promise((r) => setTimeout(r, 1_000));
    }

    return body;
  }

  /** Deduplicates concurrent identical requests (e.g. two tabs loading at once). */
  function once<T>(key: string, fn: () => Promise<T>, trackSync = true): Promise<T> {
    const existing = inFlight.get(key) as Promise<T> | undefined;
    if (existing) return existing;
    if (trackSync) syncingCount += 1;
    const p = fn().finally(() => {
      if (trackSync) syncingCount = Math.max(0, syncingCount - 1);
      inFlight.delete(key);
    });
    inFlight.set(key, p);
    return p;
  }

  async function fetchSchedule(start: number, end: number): Promise<CachedSchedule> {
    const airings: AnimeAiringDto[] = [];
    for (let page = 1; page <= MAX_SCHEDULE_PAGES; page++) {
      const body = await query<PageResponse<'airingSchedules', RawAiring>>(SCHEDULE_QUERY, { page, start, end });
      const pageData = body.data?.Page;
      for (const a of pageData?.airingSchedules ?? []) {
        if (!a?.media || a.media.isAdult) continue;
        airings.push({ id: a.id, episode: a.episode, airingAt: a.airingAt * 1000, media: mapMedia(a.media) });
      }
      if (!pageData?.pageInfo?.hasNextPage) break;
    }
    airings.sort((a, b) => a.airingAt - b.airingAt);
    const fetchedAt = now();
    lastSyncedAt = fetchedAt;
    return { start: start * 1000, end: end * 1000, airings, fetchedAt };
  }

  async function fetchUpcoming(): Promise<CachedUpcoming> {
    const anime: UpcomingAnimeDto[] = [];
    const seen = new Set<number>();
    for (let page = 1; page <= UPCOMING_PAGES; page++) {
      const body = await query<PageResponse<'media', RawMedia>>(UPCOMING_QUERY, { page });
      const pageData = body.data?.Page;
      for (const m of pageData?.media ?? []) {
        if (!m || m.isAdult || seen.has(m.id)) continue;
        seen.add(m.id);
        anime.push(mapUpcoming(m));
      }
      if (!pageData?.pageInfo?.hasNextPage) break;
    }
    const fetchedAt = now();
    lastSyncedAt = fetchedAt;
    return { anime, fetchedAt };
  }

  function pruneScheduleCache(): void {
    const byAge = [...scheduleCache].sort(([, a], [, b]) => a.fetchedAt - b.fetchedAt);
    for (const [key] of byAge.slice(0, Math.max(0, byAge.length - MAX_CACHED_SCHEDULES))) {
      scheduleCache.delete(key);
      failedAt.delete(`schedule:${key}`);
    }
  }

  /** Refreshes a cached value; if AniList fails, falls back to the expired copy marked as stale. */
  async function refreshOrStale<T>(
    key: string,
    cached: T | undefined,
    force: boolean,
    refresh: () => Promise<T>,
  ): Promise<T & { stale: boolean }> {
    if (cached && !force && now() - (failedAt.get(key) ?? -Infinity) < FAILURE_COOLDOWN_MS) {
      return { ...cached, stale: true };
    }
    try {
      const value = await once(key, refresh);
      failedAt.delete(key);
      return { ...value, stale: false };
    } catch (err) {
      if (!cached) throw err;
      failedAt.set(key, now());
      logger?.warn(`Serving stale anime data (${key}): ${errorMessage(err)}`);
      return { ...cached, stale: true };
    }
  }

  async function getSchedule(start: number, end: number, force = false): Promise<AnimeScheduleResponse> {
    if (!Number.isInteger(start) || !Number.isInteger(end) || start <= 0 || end <= start) {
      throw new AppError('bad_request', 400, 'Parameters "start" and "end" must be Unix timestamps (seconds) with end > start.');
    }
    if (end - start > MAX_RANGE_SECONDS) {
      throw new AppError('bad_request', 400, 'Schedule window must not exceed 15 days.');
    }
    const key = `${start}-${end}`;
    lastScheduleKey = key;
    const cached = scheduleCache.get(key);
    if (cached && !force && now() - cached.fetchedAt < ttlMs()) {
      return { ...cached.value, stale: false, pollIntervalMinutes: currentPollIntervalMinutes };
    }
    const value = await refreshOrStale(`schedule:${key}`, cached?.value, force, async () => {
      const res = await fetchSchedule(start, end);
      const entry: ScheduleCacheEntry = { startSec: start, endSec: end, value: res, fetchedAt: res.fetchedAt };
      scheduleCache.set(key, entry);
      pruneScheduleCache();
      if (db) {
        repo.setServiceCache(db, ANIME_LAST_SCHEDULE_CACHE_KEY, { key, ...entry }, res.fetchedAt);
      }
      return res;
    });
    return { ...value, pollIntervalMinutes: currentPollIntervalMinutes };
  }

  async function getUpcoming(force = false): Promise<AnimeUpcomingResponse> {
    if (upcomingCache && !force && now() - upcomingCache.fetchedAt < ttlMs()) {
      return { ...upcomingCache.value, stale: false, pollIntervalMinutes: currentPollIntervalMinutes };
    }
    const value = await refreshOrStale('upcoming', upcomingCache?.value, force, async () => {
      const res = await fetchUpcoming();
      upcomingCache = { value: res, fetchedAt: res.fetchedAt };
      if (db) {
        repo.setServiceCache(db, ANIME_UPCOMING_CACHE_KEY, upcomingCache, res.fetchedAt);
      }
      return res;
    });
    return { ...value, pollIntervalMinutes: currentPollIntervalMinutes };
  }

  async function translateViaLibre(text: string, target: 'de'): Promise<string | null> {
    if (!libreTranslateUrl) return null;
    const endpoint = libreTranslateUrl.endsWith('/translate') ? libreTranslateUrl : `${libreTranslateUrl}/translate`;
    const started = now();
    let host = 'libretranslate';
    try {
      host = new URL(endpoint).hostname.toLowerCase();
    } catch {
      /* ignore */
    }
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ q: text, source: 'en', target, format: 'text' }),
      signal: AbortSignal.timeout(TRANSLATE_TIMEOUT_MS),
    });
    const rawText = await res.text().catch(() => '');
    if (db) {
      repo.recordFetchTelemetry(db, {
        service: 'translate',
        host,
        url: endpoint,
        status: res.status,
        notModified: false,
        bytesIn: Buffer.byteLength(rawText, 'utf8'),
        durationMs: Math.max(0, now() - started),
        error: res.ok ? null : `HTTP ${res.status}`,
        createdAt: now(),
      });
    }
    if (!res.ok) return null;
    let data: { translatedText?: unknown } | null = null;
    try {
      data = rawText ? (JSON.parse(rawText) as { translatedText?: unknown }) : null;
    } catch {
      data = null;
    }
    const out = typeof data?.translatedText === 'string' ? data.translatedText.trim() : '';
    return out || null;
  }

  async function translateChunkMyMemory(chunk: string, target: 'de'): Promise<string | null> {
    const url = `${MYMEMORY_ENDPOINT}?q=${encodeURIComponent(chunk)}&langpair=${encodeURIComponent(`en|${target}`)}`;
    const started = now();
    const res = await fetchImpl(url, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(TRANSLATE_TIMEOUT_MS),
    });
    const rawText = await res.text().catch(() => '');
    if (db) {
      repo.recordFetchTelemetry(db, {
        service: 'translate',
        host: 'api.mymemory.translated.net',
        url: MYMEMORY_ENDPOINT,
        status: res.status,
        notModified: false,
        bytesIn: Buffer.byteLength(rawText, 'utf8'),
        durationMs: Math.max(0, now() - started),
        error: res.ok ? null : `HTTP ${res.status}`,
        createdAt: now(),
      });
    }
    if (!res.ok) return null;
    interface MyMemoryBody {
      responseStatus?: number | string;
      quotaFinished?: boolean;
      responseData?: { translatedText?: unknown };
    }
    let body: MyMemoryBody | null = null;
    try {
      body = rawText ? (JSON.parse(rawText) as MyMemoryBody) : null;
    } catch {
      body = null;
    }
    if (!body || body.quotaFinished || Number(body.responseStatus) !== 200) return null;
    const raw = typeof body.responseData?.translatedText === 'string' ? body.responseData.translatedText : '';
    const cleaned = decodeHtmlEntities(raw).trim();
    if (!cleaned || /^MYMEMORY WARNING/i.test(cleaned) || /^QUERY LENGTH LIMIT/i.test(cleaned)) {
      return null;
    }
    return cleaned;
  }

  async function performTranslation(sourceText: string, target: 'de'): Promise<string | null> {
    try {
      if (libreTranslateUrl) {
        const libre = await translateViaLibre(sourceText, target);
        if (libre) return libre;
      }

      const rawParagraphs = sourceText.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
      if (rawParagraphs.length === 0) return null;

      // Translate trailing "(Source: Crunchyroll)" attribution directly without wasting API quota.
      let attribution: string | null = null;
      const last = rawParagraphs[rawParagraphs.length - 1];
      const sourceMatch = /^\(Source:\s*([^)]+)\)$/i.exec(last);
      if (sourceMatch) {
        attribution = `(Quelle: ${sourceMatch[1].trim()})`;
        rawParagraphs.pop();
      } else if (/^\[Written by [^\]]+\]$/i.test(last)) {
        attribution = last;
        rawParagraphs.pop();
      }

      const translatedParagraphs: string[] = [];
      for (const p of rawParagraphs) {
        const chunks = splitParagraphByBytes(p, MYMEMORY_MAX_BYTES);
        const translatedChunks: string[] = [];
        for (const chunk of chunks) {
          const piece = await translateChunkMyMemory(chunk, target);
          if (!piece) return null;
          translatedChunks.push(piece);
        }
        translatedParagraphs.push(translatedChunks.join(' '));
      }

      if (attribution) translatedParagraphs.push(attribution);
      const joined = translatedParagraphs.join('\n\n').trim();
      return joined || null;
    } catch (err) {
      logger?.warn(`Anime synopsis translation failed: ${errorMessage(err)}`);
      return null;
    }
  }

  function readCachedTranslation(mediaId: number, lang: string, sourceText: string): string | null {
    if (db) {
      return repo.getAnimeTranslation(db, mediaId, lang, sourceText);
    }
    const hit = memoryTranslationCache.get(`${mediaId}:${lang}`);
    return hit && hit.source === sourceText ? hit.translated : null;
  }

  function writeCachedTranslation(mediaId: number, lang: string, sourceText: string, translatedText: string): void {
    if (db) {
      repo.saveAnimeTranslation(db, mediaId, lang, sourceText, translatedText, now());
    } else {
      memoryTranslationCache.set(`${mediaId}:${lang}`, { source: sourceText, translated: translatedText });
    }
  }

  /**
   * Translates an English AniList synopsis into the requested UI language ('de' or 'en'),
   * persisting translations in SQLite so each anime is translated at most once.
   */
  async function translateDescription(
    mediaId: number,
    lang: 'de' | 'en',
    rawText: string,
  ): Promise<AnimeTranslationResponse> {
    if (!Number.isInteger(mediaId) || mediaId <= 0) {
      throw new AppError('bad_request', 400, 'Invalid mediaId.');
    }
    const cleaned = cleanAnimeDescription(rawText.slice(0, MAX_SYNOPSIS_CHARS)) ?? '';
    if (!cleaned || lang === 'en') {
      return { mediaId, lang, text: cleaned, translated: false, cached: true };
    }

    const cached = readCachedTranslation(mediaId, lang, cleaned);
    if (cached) {
      return { mediaId, lang, text: cached, translated: true, cached: true };
    }

    return once(
      `translate:${mediaId}:${lang}`,
      async () => {
        const translatedText = await performTranslation(cleaned, lang);
        if (!translatedText) {
          return { mediaId, lang, text: cleaned, translated: false, cached: false };
        }
        writeCachedTranslation(mediaId, lang, cleaned, translatedText);
        return { mediaId, lang, text: translatedText, translated: true, cached: false };
      },
      false,
    );
  }

  /** Refreshes warm cache entries in the background (avoids hitting AniList when nobody uses the Anime tab). */
  async function refreshWarmCaches(): Promise<void> {
    try {
      let refreshed = false;
      if (lastScheduleKey) {
        const entry = scheduleCache.get(lastScheduleKey);
        if (entry) {
          const { stale } = await getSchedule(entry.startSec, entry.endSec, true);
          refreshed ||= !stale;
        }
      }
      if (upcomingCache) {
        const { stale } = await getUpcoming(true);
        refreshed ||= !stale;
      }
      if (refreshed) {
        eventBus?.emit('anime', { fetchedAt: lastSyncedAt });
      }
    } catch (err) {
      logger?.warn(`Anime background sync failed: ${errorMessage(err)}`);
    }
  }

  function applySchedulerTimer(): void {
    if (schedulerTimer) {
      clearInterval(schedulerTimer);
      schedulerTimer = null;
    }
    if (!schedulerActive) return;
    schedulerTimer = setInterval(() => {
      void refreshWarmCaches();
    }, ttlMs());
    schedulerTimer.unref?.();
  }

  function setPollInterval(minutes: repo.AnimePollIntervalMinutes): void {
    currentPollIntervalMinutes = repo.normalizeAnimePollInterval(minutes, 60);
    applySchedulerTimer();
    logger?.info(`Anime sync interval updated to every ${currentPollIntervalMinutes} minutes`);
  }

  function startScheduler(initialMinutes?: number): () => void {
    schedulerActive = true;
    if (initialMinutes !== undefined) {
      currentPollIntervalMinutes = repo.normalizeAnimePollInterval(initialMinutes, 60);
    }
    applySchedulerTimer();
    return () => {
      schedulerActive = false;
      if (schedulerTimer) {
        clearInterval(schedulerTimer);
        schedulerTimer = null;
      }
    };
  }

  function getSyncState() {
    return {
      animePollIntervalMinutes: currentPollIntervalMinutes,
      lastAnimeSyncAt: lastSyncedAt,
      animeSyncing: syncingCount > 0,
    };
  }

  return {
    getSchedule,
    getUpcoming,
    translateDescription,
    setPollInterval,
    startScheduler,
    getSyncState,
  };
}

export type AnimeService = ReturnType<typeof createAnimeService>;
