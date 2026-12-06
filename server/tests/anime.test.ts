import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../db.ts';
import { createFeedService } from '../feedService.ts';
import { cleanAnimeDescription, createAnimeService, splitParagraphByBytes } from '../animeService.ts';
import { buildApp } from '../app.ts';
import type { FetchText } from '../http.ts';

const noopFetchText: FetchText = async (url) => {
  throw new Error(`Unexpected fetchText: ${url}`);
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function media(id: number, extra: Record<string, unknown> = {}) {
  return {
    id,
    siteUrl: `https://anilist.co/anime/${id}`,
    format: 'TV',
    status: 'RELEASING',
    source: 'MANGA',
    episodes: 12,
    duration: 24,
    season: 'FALL',
    seasonYear: 2026,
    averageScore: 84,
    meanScore: 82,
    countryOfOrigin: 'JP',
    popularity: 1000 - id,
    isAdult: false,
    genres: ['Action', null],
    description: 'First line.<br><br><i>Second</i> &amp; ~!secret spoiler!~ end.',
    title: { romaji: `Romaji ${id}`, english: id % 2 ? `English ${id}` : null, native: `ネイティブ${id}` },
    coverImage: { large: `https://img/${id}.jpg`, color: '#ff0000' },
    bannerImage: `https://img/banner-${id}.jpg`,
    startDate: { year: 2026, month: 10, day: 4 },
    studios: { nodes: [{ name: 'MAPPA' }] },
    trailer: { id: 'abc123XYZ', site: 'youtube' },
    nextAiringEpisode: { airingAt: 1_800_000_500, episode: 6 },
    relations: { edges: [] },
    externalLinks: [
      { site: 'Crunchyroll', url: 'https://crunchyroll.com/x', type: 'STREAMING', language: 'German' },
      { site: 'Twitter', url: 'https://twitter.com/x', type: 'SOCIAL', language: 'Japanese' },
    ],
    ...extra,
  };
}

test('cleanAnimeDescription and splitParagraphByBytes sanitize and chunk UTF-8 safely', () => {
  assert.equal(
    cleanAnimeDescription('Hello<br><br><b>World</b> &amp; &#39;friends&#39; ~!hidden spoiler!~!\n\n\n(Source: MAL)'),
    "Hello\n\nWorld & 'friends' !\n\n(Source: MAL)",
  );
  assert.equal(cleanAnimeDescription('   <br>  '), null);
  assert.equal(cleanAnimeDescription(null), null);

  const longParagraph = Array.from({ length: 12 }, (_, i) => `Sentence number ${i + 1} with Übergröße.`).join(' ');
  const chunks = splitParagraphByBytes(longParagraph, 120);
  assert.ok(chunks.length >= 3);
  for (const ch of chunks) {
    assert.ok(Buffer.byteLength(ch, 'utf8') <= 120, `chunk exceeded 120 bytes: ${ch}`);
  }
  assert.equal(chunks.join(' '), longParagraph);
});

test('anime schedule: paginates, filters adult, maps rich detail fields, and respects 30–60m cache TTL', async () => {
  const calls: { page: number; start: number; end: number }[] = [];
  let fakeNow = 1_000_000_000_000;
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const { variables } = JSON.parse(String(init.body));
    calls.push(variables);
    if (variables.page === 1) {
      return jsonResponse({
        data: {
          Page: {
            pageInfo: { hasNextPage: true },
            airingSchedules: [
              { id: 2, episode: 5, airingAt: 1_800_000_200, media: media(2) },
              { id: 3, episode: 1, airingAt: 1_800_000_300, media: media(3, { isAdult: true }) },
            ],
          },
        },
      });
    }
    return jsonResponse({
      data: {
        Page: {
          pageInfo: { hasNextPage: false },
          airingSchedules: [{ id: 1, episode: 3, airingAt: 1_800_000_100, media: media(1) }],
        },
      },
    });
  }) as typeof fetch;

  const service = createAnimeService({ fetchImpl, now: () => fakeNow, defaultPollIntervalMinutes: 60 });
  const result = await service.getSchedule(1_800_000_000, 1_800_600_000);

  assert.equal(calls.length, 2);
  assert.equal(result.pollIntervalMinutes, 60);
  const m = result.airings[0].media;
  assert.equal(m.title.english, 'English 1');
  assert.equal(m.studio, 'MAPPA');
  assert.equal(m.averageScore, 84);
  assert.equal(m.scoreSource, 'self');
  assert.equal(m.bannerImage, 'https://img/banner-1.jpg');
  assert.equal(m.description, 'First line.\n\nSecond &  end.');
  assert.deepEqual(m.trailer, { site: 'YouTube', url: 'https://www.youtube.com/watch?v=abc123XYZ' });

  // Within 45 minutes: still cached under 60-min interval
  fakeNow += 45 * 60_000;
  await service.getSchedule(1_800_000_000, 1_800_600_000);
  assert.equal(calls.length, 2, '45 min < 60 min TTL -> served from cache');

  // Lowering interval to 30 min makes the 45-min-old entry stale -> refetches
  service.setPollInterval(30);
  const refreshed = await service.getSchedule(1_800_000_000, 1_800_600_000);
  assert.equal(calls.length, 4, '45 min >= 30 min TTL -> refetched');
  assert.equal(refreshed.pollIntervalMinutes, 30);
});

test('anime upcoming: resolves prequel and source material scores when direct score is null', async () => {
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const { variables } = JSON.parse(String(init.body));
    return jsonResponse({
      data: {
        Page: {
          pageInfo: { hasNextPage: false },
          media:
            variables.page === 1
              ? [
                  media(10, {
                    averageScore: null,
                    meanScore: null,
                    relations: {
                      edges: [
                        { relationType: 'ADAPTATION', node: { type: 'MANGA', averageScore: 81, meanScore: 81 } },
                        { relationType: 'PREQUEL', node: { type: 'ANIME', averageScore: 88, meanScore: 87 } },
                      ],
                    },
                  }),
                  media(11, {
                    averageScore: null,
                    meanScore: null,
                    relations: {
                      edges: [{ relationType: 'ADAPTATION', node: { type: 'MANGA', averageScore: 83, meanScore: 82 } }],
                    },
                  }),
                  media(12, { averageScore: null, meanScore: null, relations: { edges: [] } }),
                ]
              : [],
        },
      },
    });
  }) as typeof fetch;

  const service = createAnimeService({ fetchImpl });
  const result = await service.getUpcoming();
  assert.equal(result.anime.length, 3);
  assert.equal(result.anime[0].averageScore, 88);
  assert.equal(result.anime[0].scoreSource, 'prequel');
  assert.equal(result.anime[1].averageScore, 83);
  assert.equal(result.anime[1].scoreSource, 'source');
  assert.equal(result.anime[2].averageScore, null);
  assert.equal(result.anime[2].scoreSource, null);
});

test('anime synopsis translation: translates to German, converts Source tag, caches in SQLite, and falls back gracefully', async () => {
  const db = openDatabase(':memory:');
  let translateCalls = 0;
  let shouldFail = false;

  const fetchImpl = (async (url: string) => {
    assert.ok(url.startsWith('https://api.mymemory.translated.net/get?'));
    translateCalls += 1;
    if (shouldFail) {
      return jsonResponse({ responseStatus: 429, quotaFinished: true, responseData: { translatedText: '' } }, 200);
    }
    const parsed = new URL(url);
    const q = parsed.searchParams.get('q') ?? '';
    return jsonResponse({
      responseStatus: 200,
      quotaFinished: false,
      responseData: { translatedText: `[DE] ${q}` },
    });
  }) as typeof fetch;

  const animeService = createAnimeService({ db, fetchImpl });
  const app = await buildApp({ db, feedService: createFeedService(db, noopFetchText), animeService });

  // English requests require zero network calls
  const enRes = await app.inject({
    method: 'POST',
    url: '/api/anime/translate',
    payload: { mediaId: 99, lang: 'en', text: 'Hello world.\n\n(Source: Crunchyroll)' },
  });
  assert.equal(enRes.statusCode, 200);
  assert.equal(enRes.json().translated, false);
  assert.equal(translateCalls, 0);

  // First German request calls translation API and caches in SQLite
  const deRes1 = await app.inject({
    method: 'POST',
    url: '/api/anime/translate',
    payload: { mediaId: 99, lang: 'de', text: 'Hello world.\n\n(Source: Crunchyroll)' },
  });
  assert.equal(deRes1.statusCode, 200);
  assert.deepEqual(deRes1.json(), {
    mediaId: 99,
    lang: 'de',
    text: '[DE] Hello world.\n\n(Quelle: Crunchyroll)',
    translated: true,
    cached: false,
  });
  assert.equal(translateCalls, 1);

  // Second German request is served from SQLite cache with zero network calls
  const deRes2 = await app.inject({
    method: 'POST',
    url: '/api/anime/translate',
    payload: { mediaId: 99, lang: 'de', text: 'Hello world.\n\n(Source: Crunchyroll)' },
  });
  assert.equal(deRes2.json().cached, true);
  assert.equal(deRes2.json().text, '[DE] Hello world.\n\n(Quelle: Crunchyroll)');
  assert.equal(translateCalls, 1);

  // Quota exhaustion falls back cleanly to original English text without caching the failure
  shouldFail = true;
  const fallback = await app.inject({
    method: 'POST',
    url: '/api/anime/translate',
    payload: { mediaId: 100, lang: 'de', text: 'Untranslated fallback.' },
  });
  assert.equal(fallback.statusCode, 200);
  assert.deepEqual(fallback.json(), {
    mediaId: 100,
    lang: 'de',
    text: 'Untranslated fallback.',
    translated: false,
    cached: false,
  });

  await app.close();
  db.close();
});

test('anime API: rate limit error + settings validation (only 30 or 60 min)', async () => {
  const db = openDatabase(':memory:');
  const animeService = createAnimeService({
    db,
    fetchImpl: (async () => new Response('{}', { status: 429, headers: { 'Retry-After': '30' } })) as typeof fetch,
  });
  const app = await buildApp({ db, feedService: createFeedService(db, noopFetchText), animeService });

  const res = await app.inject({ method: 'GET', url: '/api/anime/upcoming' });
  assert.equal(res.statusCode, 503);
  assert.equal(res.json().error, 'anime_rate_limited');

  const patch30 = await app.inject({
    method: 'PATCH',
    url: '/api/settings',
    payload: { animePollIntervalMinutes: 30 },
  });
  assert.equal(patch30.statusCode, 200);
  assert.equal(patch30.json().settings.animePollIntervalMinutes, 30);

  const patchInvalid = await app.inject({
    method: 'PATCH',
    url: '/api/settings',
    payload: { animePollIntervalMinutes: 5 },
  });
  assert.equal(patchInvalid.statusCode, 400);

  await app.close();
  db.close();
});
