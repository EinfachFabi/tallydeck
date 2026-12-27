import type { DatabaseSync } from './db.ts';
import { AppError, errorMessage } from './errors.ts';
import type { EventBus } from './events.ts';
import { USER_AGENT } from './http.ts';
import * as repo from './repository.ts';

/**
 * Cinema releases (recently started and upcoming), independent of the server's location.
 *
 * - Default, no key needed: release dates and countries from Wikidata, posters/details from Cinemeta.
 * - With a TMDB API key: everything from The Movie Database, which has better per-country coverage.
 */

const WIKIDATA_ENDPOINT = 'https://query.wikidata.org/sparql';
const CINEMETA_BASE = 'https://v3-cinemeta.strem.io/meta/movie';
const TMDB_BASE = 'https://api.themoviedb.org/3';
const TMDB_IMAGES = 'https://image.tmdb.org/t/p';

const WIKIDATA_TIMEOUT_MS = 45_000;
const REQUEST_TIMEOUT_MS = 10_000;
const DETAILS_TTL_MS = 12 * 60 * 60_000;
/** How often the scheduler checks whether the configured sync interval has passed. */
const SCHEDULER_TICK_MS = 60 * 60_000;
const FAILURE_COOLDOWN_MS = 5 * 60_000;
const DETAILS_CONCURRENCY = 6;
/** Stop asking Cinemeta after this many failures in a row (service down). */
const MAX_CONSECUTIVE_FAILURES = 8;
const TMDB_PAGES = 4;
const MAX_CACHED_DETAILS = 200;
/** Complete movies that started this long ago hardly change, so their details are reloaded less often. */
const SETTLED_AFTER_DAYS = 14;
const SETTLED_DETAILS_TTL_MS = 7 * repo.DAY_MS;
/** The most recently viewed TMDB countries are kept up to date, older ones are dropped from the cache. */
const MAX_TMDB_REGIONS = 5;

/** Movies count as "in cinemas" for this many days after their release. */
export const IN_CINEMAS_DAYS = 42;
const UPCOMING_DAYS = 180;

export type CinemaSource = 'wikidata' | 'tmdb';
export type TmdbKeyOrigin = 'env' | 'settings' | null;

export interface MovieRelease {
  /** ISO 3166-1 alpha-2 code, or null when the source names no country. */
  country: string | null;
  /** YYYY-MM-DD */
  date: string;
}

export interface MovieDto {
  /** IMDb id (tt…) for Wikidata/Cinemeta, numeric id for TMDB. */
  id: string;
  title: string;
  poster: string | null;
  genres: string[];
  /** YYYY-MM-DD in the requested region, or the first release anywhere. */
  releaseDate: string;
  /** 0–10 */
  rating: number | null;
  /** Relative measure for sorting; only comparable within one source. */
  popularity: number;
}

export interface MovieDetailDto extends Omit<MovieDto, 'releaseDate' | 'popularity'> {
  backdrop: string | null;
  description: string | null;
  runtimeMinutes: number | null;
  directors: string[];
  cast: string[];
  trailerUrl: string | null;
  url: string;
  releases: MovieRelease[];
}

export interface CinemaListResponse {
  source: CinemaSource;
  region: string | null;
  movies: MovieDto[];
  /** Release dates up to and including this day count as "in cinemas". */
  today: string;
  fetchedAt: number;
  /** True when the last refresh failed and older data is served. */
  stale: boolean;
  /** True when TMDB rejected the configured key and Wikidata is used instead. */
  keyRejected: boolean;
}

export interface CinemaConfig {
  source: CinemaSource;
  tmdbKey: TmdbKeyOrigin;
  /** True when TMDB rejected the configured key and Wikidata is used instead. */
  keyRejected: boolean;
}

export interface CinemaServiceOptions {
  db: DatabaseSync;
  /** Key from TMDB_API_KEY; takes precedence over the one saved in the settings. */
  tmdbApiKey?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  logger?: { info: (msg: string) => void; warn: (msg: string) => void };
  eventBus?: EventBus;
}

interface CatalogMovie extends MovieDetailDto {
  popularity: number;
  /** When the Cinemeta details were loaded. */
  detailsAt?: number;
}

interface Cached<T> {
  value: T;
  fetchedAt: number;
}

const isKeyInvalid = (err: unknown) => err instanceof AppError && err.code === 'tmdb_key_invalid';

const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v !== '') : [];

const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);

/** Only http(s) URLs may reach the browser as links or images. */
const httpsUrl = (value: unknown): string | null => {
  const url = text(value);
  return url && /^https?:\/\//i.test(url) ? url : null;
};

function parseRating(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 && n <= 10 ? Math.round(n * 10) / 10 : null;
}

const youtubeUrl = (id: string | null) => (id ? `https://www.youtube.com/watch?v=${encodeURIComponent(id)}` : null);

/** One row per film and full-precision release date; festival/city premieres have a place but no country code. */
function wikidataQuery(from: string, to: string): string {
  return `
SELECT DISTINCT ?film ?date ?place ?cc ?links ?imdb ?label WHERE {
  hint:Query hint:optimizer "None" .
  { SELECT DISTINCT ?film WHERE {
    hint:Query hint:optimizer "None" .
    ?s ps:P577 ?d . hint:Prior hint:rangeSafe true .
    FILTER(?d >= "${from}T00:00:00Z"^^xsd:dateTime && ?d <= "${to}T00:00:00Z"^^xsd:dateTime)
    ?film p:P577 ?s .
    VALUES ?class { wd:Q11424 wd:Q202866 wd:Q29168811 }
    ?film wdt:P31 ?class ; wdt:P345 ?id .
  } }
  ?film wdt:P345 ?imdb ; wikibase:sitelinks ?links ; p:P577 ?st .
  ?st psv:P577 ?v . ?v wikibase:timeValue ?date ; wikibase:timePrecision 11 .
  OPTIONAL { ?st pq:P291 ?place . OPTIONAL { ?place wdt:P297 ?cc } }
  OPTIONAL { ?film rdfs:label ?label FILTER(LANG(?label) = "en") }
}`;
}

/** Earliest release in the region; without a region the earliest one anywhere. */
export function releaseDateFor(releases: MovieRelease[], region: string | null): string | null {
  const dates = releases.filter((r) => region === null || r.country === region).map((r) => r.date);
  return dates.length > 0 ? dates.reduce((a, b) => (a < b ? a : b)) : null;
}

async function mapConcurrent<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export function createCinemaService(options: CinemaServiceOptions) {
  const { db, logger, eventBus } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;

  const memory = new Map<string, Cached<unknown>>();
  const details = new Map<string, Cached<MovieDetailDto>>();
  const inFlight = new Map<string, Promise<Cached<unknown>>>();
  const failedAt = new Map<string, number>();
  /** The configured key, once TMDB has rejected it. */
  let rejectedKey: string | null = null;

  function tmdbKey(): string | null {
    return options.tmdbApiKey ?? repo.getTmdbApiKey(db);
  }

  const syncIntervalMs = () => repo.getServerSettings(db).cinemaSyncIntervalDays * repo.DAY_MS;

  function getConfig(): CinemaConfig {
    const origin: TmdbKeyOrigin = options.tmdbApiKey ? 'env' : repo.getTmdbApiKey(db) ? 'settings' : null;
    const keyRejected = origin !== null && rejectedKey === tmdbKey();
    return { source: origin && !keyRejected ? 'tmdb' : 'wikidata', tmdbKey: origin, keyRejected };
  }

  /** The query string is never logged or stored, because it can contain the TMDB key. */
  async function getJson(url: string, timeoutMs: number, headers: Record<string, string> = {}): Promise<unknown> {
    const { host, origin, pathname } = new URL(url);
    const started = now();
    const record = (status: number | null, bytesIn: number, error: string | null) =>
      repo.recordFetchTelemetry(db, {
        service: 'cinema',
        host,
        url: origin + pathname,
        status,
        notModified: false,
        bytesIn,
        durationMs: Math.max(0, now() - started),
        error,
        createdAt: now(),
      });

    let status: number | null = null;
    let body: string;
    try {
      const res = await fetchImpl(url, {
        headers: { Accept: 'application/json', 'User-Agent': USER_AGENT, ...headers },
        signal: AbortSignal.timeout(timeoutMs),
      });
      status = res.status;
      body = await res.text();
    } catch (err) {
      record(status, 0, errorMessage(err));
      throw new AppError('cinema_fetch_failed', 502, `Could not reach ${host}: ${errorMessage(err)}`);
    }
    const ok = status >= 200 && status < 300;
    record(status, Buffer.byteLength(body), ok ? null : `HTTP ${status}`);
    if (host === new URL(TMDB_BASE).host && status === 401) {
      throw new AppError('tmdb_key_invalid', 400, 'TMDB rejected the API key.');
    }
    if (!ok) throw new AppError('cinema_fetch_failed', 502, `HTTP ${status} from ${host}`);
    try {
      return JSON.parse(body);
    } catch {
      throw new AppError('cinema_fetch_failed', 502, `Invalid response from ${host}`);
    }
  }

  // ---------- Wikidata + Cinemeta ----------

  async function fetchCatalog(previous: CatalogMovie[]): Promise<CatalogMovie[]> {
    const from = isoDay(now() - IN_CINEMAS_DAYS * repo.DAY_MS);
    const to = isoDay(now() + UPCOMING_DAYS * repo.DAY_MS);
    const url = `${WIKIDATA_ENDPOINT}?${new URLSearchParams({ query: wikidataQuery(from, to), format: 'json' })}`;
    const data = (await getJson(url, WIKIDATA_TIMEOUT_MS)) as {
      results?: { bindings?: Record<string, { value?: string } | undefined>[] };
    };
    if (!Array.isArray(data?.results?.bindings)) {
      throw new AppError('cinema_fetch_failed', 502, 'Invalid response from Wikidata');
    }

    const films = new Map<string, { label: string | null; links: number; releases: MovieRelease[] }>();
    for (const row of data.results.bindings) {
      const id = row.imdb?.value ?? '';
      const date = row.date?.value?.slice(0, 10) ?? '';
      const country = row.cc?.value ?? null;
      if (!/^tt\d+$/.test(id) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
      if (row.place && !country) continue; // festival or city premiere, not a cinema release
      let film = films.get(id);
      if (!film) {
        film = { label: row.label?.value ?? null, links: Number(row.links?.value) || 0, releases: [] };
        films.set(id, film);
      }
      if (!film.releases.some((r) => r.country === country && r.date === date)) film.releases.push({ country, date });
    }

    const known = new Map(previous.map((m) => [m.id, m]));
    let failures = 0;
    const movies = await mapConcurrent([...films], DETAILS_CONCURRENCY, async ([id, film]): Promise<CatalogMovie | null> => {
      const releases = film.releases.sort((a, b) => a.date.localeCompare(b.date));
      const old = known.get(id);
      const settled = releases[0].date < isoDay(now() - SETTLED_AFTER_DAYS * repo.DAY_MS);
      if (old?.poster && old.description && settled && now() - (old.detailsAt ?? 0) < SETTLED_DETAILS_TTL_MS) {
        return { ...old, releases, popularity: film.links };
      }

      let meta: Record<string, unknown> = {};
      let failed = failures >= MAX_CONSECUTIVE_FAILURES;
      if (!failed) {
        try {
          const res = (await getJson(`${CINEMETA_BASE}/${id}.json`, REQUEST_TIMEOUT_MS)) as { meta?: typeof meta } | null;
          meta = res?.meta ?? {};
          failures = 0;
        } catch {
          failures += 1;
          failed = true;
        }
      }
      if (failed && old) return { ...old, releases, popularity: film.links };

      const title = text(meta.name) ?? film.label;
      if (!title) return null;
      const trailers = Array.isArray(meta.trailers) ? (meta.trailers as { source?: unknown }[]) : [];
      return {
        id,
        title,
        poster: httpsUrl(meta.poster),
        backdrop: httpsUrl(meta.background),
        description: text(meta.description),
        genres: strings(meta.genres ?? meta.genre),
        rating: parseRating(meta.imdbRating),
        runtimeMinutes: Number.parseInt(String(meta.runtime ?? ''), 10) || null,
        directors: strings(meta.director),
        cast: strings(meta.cast),
        trailerUrl: youtubeUrl(text(trailers[0]?.source)),
        url: `https://www.imdb.com/title/${id}/`,
        releases,
        popularity: film.links,
        detailsAt: now(),
      };
    });
    if (failures >= MAX_CONSECUTIVE_FAILURES) logger?.warn('Cinemeta is unavailable, some movies have no poster or details');
    return movies.filter((m) => m !== null);
  }

  // ---------- TMDB ----------

  async function tmdbGet(path: string, params: Record<string, string> = {}, key = tmdbKey() ?? ''): Promise<unknown> {
    // v4 read access tokens are JWTs and go into the header, v3 keys into the query string.
    const isToken = key.includes('.');
    const query = new URLSearchParams({ language: 'en-US', ...params, ...(isToken ? {} : { api_key: key }) });
    const headers: Record<string, string> = isToken ? { Authorization: `Bearer ${key}` } : {};
    try {
      const data = await getJson(`${TMDB_BASE}${path}?${query}`, REQUEST_TIMEOUT_MS, headers);
      if (rejectedKey === key) rejectedKey = null;
      return data;
    } catch (err) {
      const isConfigured = key === tmdbKey(); // not a new key that is only being tested
      if (isKeyInvalid(err) && isConfigured && rejectedKey !== key) {
        rejectedKey = key;
        logger?.warn('TMDB rejected the API key, the Cinema tab uses Wikidata until it works again');
        eventBus?.emit('cinema');
      }
      throw err;
    }
  }

  const tmdbImage = (path: unknown, size: string) => (text(path) ? `${TMDB_IMAGES}/${size}${text(path)}` : null);

  async function fetchTmdbList(region: string | null): Promise<MovieDto[]> {
    const day = (offset: number) => isoDay(now() + offset * repo.DAY_MS);
    // Two windows, so that popular running movies do not push out upcoming ones and vice versa.
    const windows = [
      [day(-IN_CINEMAS_DAYS), day(0)],
      [day(1), day(UPCOMING_DAYS)],
    ];
    const field = region ? 'release_date' : 'primary_release_date';
    const genreData = (await tmdbGet('/genre/movie/list')) as { genres?: { id: number; name: string }[] };
    const genres = new Map((genreData.genres ?? []).map((g) => [g.id, g.name]));

    const movies = new Map<string, MovieDto>();
    await Promise.all(
      windows.map(async ([from, to]) => {
        for (let page = 1; page <= TMDB_PAGES; page++) {
          const data = (await tmdbGet('/discover/movie', {
            sort_by: 'popularity.desc',
            include_adult: 'false',
            with_release_type: '2|3',
            [`${field}.gte`]: from,
            [`${field}.lte`]: to,
            page: String(page),
            ...(region ? { region } : {}),
          })) as { results?: Record<string, unknown>[]; total_pages?: number };
          for (const m of data.results ?? []) {
            const title = text(m.title);
            const releaseDate = text(m.release_date);
            if (!title || !releaseDate || releaseDate < windows[0][0] || releaseDate > windows[1][1]) continue;
            movies.set(String(m.id), {
              id: String(m.id),
              title,
              poster: tmdbImage(m.poster_path, 'w342'),
              genres: (Array.isArray(m.genre_ids) ? m.genre_ids : []).flatMap((id: number) => genres.get(id) ?? []),
              releaseDate,
              rating: parseRating(m.vote_average),
              popularity: Number(m.popularity) || 0,
            });
          }
          if (page >= (data.total_pages ?? 1)) break;
        }
      }),
    );
    return [...movies.values()];
  }

  async function fetchTmdbDetail(id: string): Promise<MovieDetailDto> {
    const m = (await tmdbGet(`/movie/${id}`, { append_to_response: 'videos,release_dates,credits' })) as Record<string, unknown> & {
      genres?: { name?: string }[];
      videos?: { results?: { site?: string; type?: string; key?: string }[] };
      release_dates?: { results?: { iso_3166_1: string; release_dates: { type: number; release_date: string }[] }[] };
      credits?: { cast?: { name?: string }[]; crew?: { name?: string; job?: string }[] };
    };
    const releases = (m.release_dates?.results ?? []).flatMap((entry) => {
      const dates = entry.release_dates.filter((d) => d.type === 2 || d.type === 3).map((d) => d.release_date.slice(0, 10));
      return dates.length > 0 ? [{ country: entry.iso_3166_1, date: dates.sort()[0] }] : [];
    });
    const videos = (m.videos?.results ?? []).filter((v) => v.site === 'YouTube');
    const trailer = videos.find((v) => v.type === 'Trailer') ?? videos[0];
    return {
      id,
      title: text(m.title) ?? id,
      poster: tmdbImage(m.poster_path, 'w342'),
      backdrop: tmdbImage(m.backdrop_path, 'w780'),
      description: text(m.overview),
      genres: strings(m.genres?.map((g) => g.name)),
      rating: parseRating(m.vote_average),
      runtimeMinutes: Number(m.runtime) || null,
      directors: strings(m.credits?.crew?.filter((c) => c.job === 'Director').map((c) => c.name)),
      cast: strings(m.credits?.cast?.slice(0, 5).map((c) => c.name)),
      trailerUrl: youtubeUrl(trailer?.key ?? null),
      url: `https://www.themoviedb.org/movie/${id}`,
      releases: releases.sort((a, b) => a.date.localeCompare(b.date)),
    };
  }

  // ---------- Cache ----------

  function readCache<T>(key: string): Cached<T> | null {
    const hit = memory.get(key) as Cached<T> | undefined;
    if (hit) return hit;
    const saved = repo.getServiceCache<T>(db, key);
    if (!saved) return null;
    const entry = { value: saved.value, fetchedAt: saved.fetchedAt };
    memory.set(key, entry);
    return entry;
  }

  function refresh<T>(key: string, load: () => Promise<T>): Promise<Cached<T>> {
    const running = inFlight.get(key) as Promise<Cached<T>> | undefined;
    if (running) return running;
    const promise = (async () => {
      try {
        const entry = { value: await load(), fetchedAt: now() };
        memory.set(key, entry);
        repo.setServiceCache(db, key, entry.value, entry.fetchedAt);
        failedAt.delete(key);
        return entry;
      } catch (err) {
        failedAt.set(key, now());
        logger?.warn(`Cinema refresh failed: ${errorMessage(err)}`);
        throw err;
      } finally {
        inFlight.delete(key);
      }
    })();
    inFlight.set(key, promise);
    return promise;
  }

  /** Expired data is returned immediately and refreshed in the background; browsers reload via the 'cinema' event. */
  async function cachedOrRefresh<T>(key: string, force: boolean, load: () => Promise<T>): Promise<Cached<T> & { stale: boolean }> {
    const cached = readCache<T>(key);
    if (!cached) return { ...(await refresh(key, load)), stale: false };
    if (force) {
      try {
        return { ...(await refresh(key, load)), stale: false };
      } catch {
        return { ...cached, stale: true };
      }
    }
    const lastFailure = failedAt.get(key);
    const coolingDown = lastFailure !== undefined && now() - lastFailure < FAILURE_COOLDOWN_MS;
    if (now() - cached.fetchedAt >= syncIntervalMs() && !coolingDown) {
      refresh(key, load).then(
        () => eventBus?.emit('cinema'),
        () => eventBus?.emit('cinema', { failed: true }),
      );
    }
    return { ...cached, stale: lastFailure !== undefined };
  }

  const CATALOG_KEY = 'cinema:wikidata_v1';
  const TMDB_LIST_PREFIX = 'cinema:tmdb_v1:';

  const TMDB_REGIONS_KEY = 'cinema:tmdb_regions';
  const tmdbListKey = (region: string | null) => `${TMDB_LIST_PREFIX}${region ?? 'world'}`;

  /** Recently viewed regions, newest first; survives restarts. */
  const recentRegions = () => readCache<(string | null)[]>(TMDB_REGIONS_KEY)?.value ?? [];

  function rememberRegion(region: string | null): void {
    const previous = recentRegions();
    if (previous[0] === region && previous.length > 0) return;
    const regions = [region, ...previous.filter((r) => r !== region)];
    for (const dropped of regions.splice(MAX_TMDB_REGIONS)) {
      memory.delete(tmdbListKey(dropped));
      repo.deleteServiceCache(db, tmdbListKey(dropped));
    }
    memory.set(TMDB_REGIONS_KEY, { value: regions, fetchedAt: now() });
    repo.setServiceCache(db, TMDB_REGIONS_KEY, regions, now());
  }

  const loadTmdbList = (region: string | null, force = false) =>
    cachedOrRefresh(tmdbListKey(region), force, () => fetchTmdbList(region));

  // ---------- Public API ----------

  async function getMovies(region: string | null, force = false): Promise<CinemaListResponse> {
    if (force) rejectedKey = null; // give a rejected key another chance
    const today = isoDay(now());
    const from = isoDay(now() - IN_CINEMAS_DAYS * repo.DAY_MS);
    const inWindow = (m: MovieDto) => m.releaseDate >= from;

    if (getConfig().source === 'tmdb') {
      rememberRegion(region);
      const res = await loadTmdbList(region, force).catch((err: unknown) => {
        if (isKeyInvalid(err)) return null;
        throw err;
      });
      if (res && !getConfig().keyRejected) {
        const { fetchedAt, stale } = res;
        return { source: 'tmdb', region, movies: res.value.filter(inWindow), today, fetchedAt, stale, keyRejected: false };
      }
    }

    const res = await cachedOrRefresh(CATALOG_KEY, force, () => fetchCatalog(readCache<CatalogMovie[]>(CATALOG_KEY)?.value ?? []));
    const to = isoDay(now() + UPCOMING_DAYS * repo.DAY_MS);
    const movies = res.value.flatMap((m): MovieDto[] => {
      const releaseDate = releaseDateFor(m.releases, region);
      if (!releaseDate || releaseDate > to) return [];
      const { id, title, poster, genres, rating, popularity } = m;
      return [{ id, title, poster, genres, rating, popularity, releaseDate }];
    });
    return {
      source: 'wikidata',
      region,
      movies: movies.filter(inWindow),
      today,
      fetchedAt: res.fetchedAt,
      stale: res.stale,
      keyRejected: getConfig().keyRejected,
    };
  }

  async function getMovie(id: string): Promise<MovieDetailDto> {
    const notFound = () => new AppError('movie_not_found', 404, 'Movie not found.');
    if (/^tt\d+$/.test(id)) {
      const movie = readCache<CatalogMovie[]>(CATALOG_KEY)?.value.find((m) => m.id === id);
      if (!movie) throw notFound();
      const { popularity: _popularity, detailsAt: _detailsAt, ...detail } = movie;
      return detail;
    }
    if (!/^\d+$/.test(id) || !tmdbKey()) throw notFound();
    const cached = details.get(id);
    if (cached && now() - cached.fetchedAt < DETAILS_TTL_MS) return cached.value;
    const value = await fetchTmdbDetail(id);
    details.delete(id);
    details.set(id, { value, fetchedAt: now() });
    if (details.size > MAX_CACHED_DETAILS) details.delete(details.keys().next().value!);
    return value;
  }

  /** Refreshes lists that are older than the sync interval. Does nothing until the Cinema tab has been used. */
  function syncIfDue(): void {
    // Only lists that are already cached, so this just starts background refreshes.
    if (getConfig().source === 'tmdb') {
      for (const region of recentRegions()) {
        if (readCache(tmdbListKey(region))) loadTmdbList(region).catch(() => {});
      }
    } else if (readCache(CATALOG_KEY)) {
      getMovies(null).catch(() => {});
    }
  }

  /** A rejected key may work again later, for example after a problem at TMDB. */
  async function recheckRejectedKey(): Promise<void> {
    if (!getConfig().keyRejected) return;
    try {
      await tmdbGet('/configuration');
      eventBus?.emit('cinema');
    } catch {
      /* still rejected or TMDB is unreachable */
    }
  }

  function startScheduler(): () => void {
    syncIfDue();
    const timer = setInterval(() => void recheckRejectedKey().then(syncIfDue), SCHEDULER_TICK_MS);
    timer.unref();
    return () => clearInterval(timer);
  }

  function assertKeyEditable(): void {
    if (options.tmdbApiKey) {
      throw new AppError('tmdb_key_managed', 409, 'The TMDB key is set by the server (TMDB_API_KEY).');
    }
  }

  /** Verifies the key with TMDB before saving it. */
  async function setTmdbKey(rawKey: string): Promise<CinemaConfig> {
    assertKeyEditable();
    const key = rawKey.trim();
    if (!/^[\w.-]{16,1000}$/.test(key)) throw new AppError('tmdb_key_invalid', 400, 'This is not a valid TMDB API key.');
    await tmdbGet('/configuration', {}, key);
    repo.setTmdbApiKey(db, key);
    failedAt.clear();
    eventBus?.emit('cinema');
    return getConfig();
  }

  function removeTmdbKey(): CinemaConfig {
    assertKeyEditable();
    repo.setTmdbApiKey(db, null);
    eventBus?.emit('cinema');
    return getConfig();
  }

  return { getMovies, getMovie, getConfig, setTmdbKey, removeTmdbKey, syncIfDue, recheckRejectedKey, startScheduler };
}

export type CinemaService = ReturnType<typeof createCinemaService>;
