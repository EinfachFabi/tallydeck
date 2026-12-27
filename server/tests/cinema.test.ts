import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../app.ts';
import { createCinemaService } from '../cinemaService.ts';
import { openDatabase } from '../db.ts';
import { createEventBus, type AppEvent } from '../events.ts';
import { createFeedService } from '../feedService.ts';

const NOW = Date.parse('2027-01-10T12:00:00Z');
const HOUR = 3600_000;
const TMDB_KEY = '0123456789abcdef0123456789abcdef';

const row = (imdb: string, date: string, cc?: string, extra: Record<string, unknown> = {}) => ({
  imdb: { value: imdb },
  date: { value: `${date}T00:00:00Z` },
  links: { value: '5' },
  label: { value: `Label ${imdb}` },
  ...(cc ? { place: { value: 'country' }, cc: { value: cc } } : {}),
  ...extra,
});

const ROWS = [
  // First release long ago, German start still ahead: upcoming in DE, not a new movie worldwide.
  row('tt1', '2026-08-01', 'US'),
  row('tt1', '2027-02-01', 'DE'),
  // City premiere without a country code must not count as release.
  row('tt2', '2026-12-01', undefined, { place: { value: 'Cannes' } }),
  row('tt2', '2027-01-07', 'DE'),
  row('tt3', '2027-03-01'),
];

function setup(tmdbApiKey?: string) {
  const state = { now: NOW, wikidataUp: true, cinemetaUp: true, keyRevoked: false, rows: ROWS, requests: [] as { url: URL; auth: string | null }[] };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const fetchImpl = (async (input: string, init: RequestInit) => {
    const url = new URL(input);
    const auth = new Headers(init.headers).get('authorization');
    state.requests.push({ url, auth });
    if (url.host === 'query.wikidata.org') {
      return state.wikidataUp ? json({ results: { bindings: state.rows } }) : json({}, 503);
    }
    if (url.host === 'v3-cinemeta.strem.io') {
      if (!state.cinemetaUp) throw new Error('down');
      if (!url.pathname.includes('tt2')) return json({});
      return json({
        meta: {
          name: 'Second', poster: 'https://img.example/2.jpg', background: 'javascript:alert(1)', imdbRating: '7.3',
          runtime: '101 min', genres: ['Drama'], trailers: [{ source: 'abc' }], description: 'Plot',
        },
      });
    }
    if (state.keyRevoked || (url.searchParams.get('api_key') !== TMDB_KEY && !auth)) return json({}, 401);
    if (url.pathname.endsWith('/genre/movie/list')) return json({ genres: [{ id: 18, name: 'Drama' }] });
    if (url.pathname.endsWith('/discover/movie')) {
      const from = url.searchParams.get(url.searchParams.has('region') ? 'release_date.gte' : 'primary_release_date.gte')!;
      return json({
        total_pages: 1,
        results: [{ id: from < '2027' ? 1 : 2, title: `From ${from}`, release_date: from, genre_ids: [18, 99], vote_average: 0, popularity: 3 }],
      });
    }
    if (url.pathname.endsWith('/movie/2')) {
      return json({
        title: 'Detail',
        poster_path: '/p.jpg',
        runtime: 90,
        videos: { results: [{ site: 'YouTube', type: 'Teaser', key: 't' }, { site: 'YouTube', type: 'Trailer', key: 'x' }] },
        release_dates: {
          results: [
            { iso_3166_1: 'US', release_dates: [{ type: 4, release_date: '2027-01-01T00:00:00Z' }] },
            { iso_3166_1: 'DE', release_dates: [{ type: 3, release_date: '2027-02-02T00:00:00Z' }] },
          ],
        },
      });
    }
    return json({});
  }) as typeof fetch;
  const db = openDatabase(':memory:');
  const events: AppEvent[] = [];
  const eventBus = createEventBus();
  eventBus.subscribe((e) => events.push(e));
  const make = () => createCinemaService({ db, tmdbApiKey, fetchImpl, now: () => state.now, eventBus });
  return { db, state, events, make, service: make() };
}

const ids = (res: { movies: { id: string }[] }) => res.movies.map((m) => m.id);

test('without a key: worldwide uses the first release anywhere, a country uses its own dates', async () => {
  const { service, state } = setup();
  const world = await service.getMovies(null);
  assert.equal(world.source, 'wikidata');
  assert.deepEqual(ids(world), ['tt2', 'tt3']);
  assert.equal(world.movies[0].releaseDate, '2027-01-07');
  assert.equal(world.movies[0].title, 'Second');
  assert.equal(world.movies[1].title, 'Label tt3', 'falls back to the Wikidata label');

  const germany = await service.getMovies('DE');
  assert.deepEqual(germany.movies.map((m) => [m.id, m.releaseDate]), [['tt1', '2027-02-01'], ['tt2', '2027-01-07']]);
  assert.equal(state.requests.filter((r) => r.url.host === 'query.wikidata.org').length, 1, 'one catalog for all countries');

  const detail = await service.getMovie('tt2');
  assert.equal(detail.runtimeMinutes, 101);
  assert.equal(detail.trailerUrl, 'https://www.youtube.com/watch?v=abc');
  assert.equal(detail.backdrop, null, 'only http(s) URLs are passed on');
  await assert.rejects(() => service.getMovie('tt999'), { code: 'movie_not_found' });
});

test('expired data is served immediately, refreshed in the background, and marked stale on failure', async () => {
  const { service, state, events, make } = setup();
  await service.getMovies(null);
  const settled = async () => {
    const count = events.length;
    while (events.length === count) await new Promise((r) => setTimeout(r, 2));
  };

  state.now += 25 * HOUR;
  state.cinemetaUp = false;
  assert.equal((await service.getMovies(null)).fetchedAt, NOW);
  await settled();
  const refreshed = await service.getMovies(null);
  assert.equal(refreshed.fetchedAt, state.now);
  assert.equal(refreshed.movies[0].title, 'Second', 'details survive a Cinemeta outage');

  state.now += 25 * HOUR;
  state.wikidataUp = false;
  const restarted = make();
  await restarted.getMovies(null);
  await settled();
  const stale = await restarted.getMovies(null);
  assert.equal(stale.stale, true);
  assert.equal(stale.movies.length, 2);
  assert.equal((await restarted.getMovies(null, true)).stale, true);
  await assert.rejects(() => { const empty = setup(); empty.state.wikidataUp = false; return empty.service.getMovies(null); }, { code: 'cinema_fetch_failed' });
});

test('TMDB key: verified before saving, never exposed, removable', async () => {
  const { db, service, state, events } = setup();
  const app = await buildApp({
    db,
    cinemaService: service,
    feedService: createFeedService(db, async () => { throw new Error('offline'); }),
  });
  const put = (key: string) => app.inject({ method: 'PUT', url: '/api/cinema/tmdb-key', payload: { key } });

  assert.equal((await put('short')).json().error, 'tmdb_key_invalid');
  assert.equal((await put('f'.repeat(32))).json().error, 'tmdb_key_invalid');
  assert.deepEqual((await app.inject('/api/cinema/config')).json(), { source: 'wikidata', tmdbKey: null, keyRejected: false });

  const saved = await put(` ${TMDB_KEY} `);
  assert.deepEqual(saved.json(), { source: 'tmdb', tmdbKey: 'settings', keyRejected: false });
  assert.equal(events.at(-1)?.type, 'cinema');

  const list = (await app.inject('/api/cinema?region=de')).json();
  assert.equal(list.source, 'tmdb');
  assert.deepEqual(ids(list).sort(), ['1', '2']);
  assert.deepEqual(list.movies[0].genres, ['Drama']);
  assert.equal(list.movies[0].rating, null, 'no votes yet');
  assert.ok(state.requests.some((r) => r.url.searchParams.get('region') === 'DE'));

  const detail = (await app.inject('/api/cinema/movies/2')).json();
  assert.equal(detail.trailerUrl, 'https://www.youtube.com/watch?v=x');
  assert.deepEqual(detail.releases, [{ country: 'DE', date: '2027-02-02' }], 'digital releases are not cinema releases');

  for (const url of ['/api/cinema/config', '/api/settings', '/api/backup', '/api/telemetry']) {
    assert.ok(!(await app.inject(url)).body.includes(TMDB_KEY), url);
  }
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM fetch_telemetry').all()).includes(TMDB_KEY));

  assert.equal((await app.inject({ method: 'DELETE', url: '/api/cinema/tmdb-key' })).json().source, 'wikidata');
  assert.equal((await app.inject('/api/cinema?region=xyz')).statusCode, 400);
});

test('TMDB_API_KEY takes precedence and locks the setting; tokens are sent as a header', async () => {
  const { service, state } = setup('header.payload.signature');
  assert.deepEqual(service.getConfig(), { source: 'tmdb', tmdbKey: 'env', keyRejected: false });
  await assert.rejects(() => service.setTmdbKey(TMDB_KEY), { code: 'tmdb_key_managed' });
  await service.getMovies(null);
  assert.ok(state.requests.every((r) => r.auth === 'Bearer header.payload.signature' && !r.url.searchParams.has('api_key')));
});

test('sync interval: 1 day by default, up to 7 days, applied by the scheduler', async () => {
  const { db, service, state } = setup();
  const app = await buildApp({
    db,
    cinemaService: service,
    feedService: createFeedService(db, async () => { throw new Error('offline'); }),
  });
  const patch = (days: unknown) =>
    app.inject({ method: 'PATCH', url: '/api/settings', payload: { cinemaSyncIntervalDays: days } });
  const syncs = () => state.requests.filter((r) => r.url.host === 'query.wikidata.org').length;

  assert.equal((await app.inject('/api/settings')).json().settings.cinemaSyncIntervalDays, 1);
  for (const invalid of [0, 8, 1.5, 'x']) assert.equal((await patch(invalid)).statusCode, 400);

  service.syncIfDue();
  assert.equal(syncs(), 0, 'no requests before the tab was used');
  await service.getMovies(null);
  assert.equal((await patch(7)).json().settings.cinemaSyncIntervalDays, 7);

  state.now += 6 * 24 * HOUR;
  service.syncIfDue();
  assert.equal(syncs(), 1, 'not due yet');
  await patch(5);
  assert.equal(syncs(), 2, 'a shorter interval applies right away');
});

test('a rejected key falls back to Wikidata and TMDB returns once the key works again', async () => {
  const { service, state, events } = setup(TMDB_KEY);
  state.keyRevoked = true;
  const fallback = await service.getMovies('DE');
  assert.equal(fallback.source, 'wikidata');
  assert.equal(fallback.keyRejected, true);
  assert.deepEqual(ids(fallback), ['tt1', 'tt2']);
  assert.deepEqual(service.getConfig(), { source: 'wikidata', tmdbKey: 'env', keyRejected: true });

  const tmdbCalls = () => state.requests.filter((r) => r.url.host === 'api.themoviedb.org').length;
  const before = tmdbCalls();
  await service.getMovies('DE');
  assert.equal(tmdbCalls(), before, 'a rejected key is not sent again on every visit');

  await service.recheckRejectedKey();
  assert.equal(service.getConfig().keyRejected, true);
  state.keyRevoked = false;
  await service.recheckRejectedKey();
  assert.equal(events.at(-1)?.type, 'cinema');
  assert.equal((await service.getMovies('DE')).source, 'tmdb');

  // Revoked while TMDB data is cached: the manual refresh switches over as well.
  state.keyRevoked = true;
  assert.equal((await service.getMovies('DE', true)).source, 'wikidata');
  state.keyRevoked = false;
  assert.equal((await service.getMovies('DE', true)).source, 'tmdb');
});

test('details of complete movies that started a while ago are reloaded only once a week', async () => {
  const { service, state } = setup();
  state.rows = [row('tt2', '2026-12-20'), row('tt22', '2027-01-09'), row('tt3', '2026-12-20')];
  const reloaded = async () => {
    state.requests.length = 0;
    await service.getMovies(null, true);
    return state.requests.filter((r) => r.url.host === 'v3-cinemeta.strem.io').map((r) => r.url.pathname.match(/tt\d+/)![0]).sort();
  };
  assert.deepEqual(await reloaded(), ['tt2', 'tt22', 'tt3']);
  state.now += 24 * HOUR;
  assert.deepEqual(await reloaded(), ['tt22', 'tt3'], 'new or incomplete movies are still updated');
  assert.equal((await service.getMovie('tt2')).description, 'Plot');
  assert.ok(!('detailsAt' in (await service.getMovie('tt2'))));
  state.now += 6 * 24 * HOUR;
  assert.ok((await reloaded()).includes('tt2'));
});

test('recently viewed TMDB countries are refreshed after a restart, at most five', async () => {
  const { db, service, state, make } = setup(TMDB_KEY);
  for (const region of ['US', 'FR', 'GB', null, 'AT', 'DE']) await service.getMovies(region);
  const cached = db.prepare("SELECT COUNT(*) AS n FROM service_cache WHERE key LIKE 'cinema:tmdb_v1:%'").get() as { n: number };
  assert.equal(cached.n, 5);

  state.now += 25 * HOUR;
  state.requests.length = 0;
  make().syncIfDue();
  await new Promise((r) => setTimeout(r, 50));
  const discover = state.requests.filter((r) => r.url.pathname.endsWith('/discover/movie'));
  assert.deepEqual([...new Set(discover.map((r) => r.url.searchParams.get('region') ?? 'world'))].sort(), ['AT', 'DE', 'FR', 'GB', 'world']);
});
