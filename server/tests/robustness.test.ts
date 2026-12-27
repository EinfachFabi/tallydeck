import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { buildApp } from '../app.ts';
import { createAnimeService } from '../animeService.ts';
import { openDatabase } from '../db.ts';
import { createEventBus, type AppEvent } from '../events.ts';
import { createFeedService } from '../feedService.ts';
import { defaultFetchText, type FetchText } from '../http.ts';
import * as repo from '../repository.ts';
import { rssFeedXml, youtubeFeedXml } from './fixtures.ts';

const offline: FetchText = async (url) => {
  throw new Error(`unexpected request: ${url}`);
};

async function setup(titles: string[] = []) {
  const db = openDatabase(':memory:');
  const eventBus = createEventBus();
  const events: AppEvent[] = [];
  eventBus.subscribe((e) => events.push(e));
  const app = await buildApp({ db, eventBus, feedService: createFeedService(db, offline) });
  const feedId = repo.insertFeed(db, {
    type: 'rss',
    title: 'News',
    feedUrl: 'https://news.example.com/feed.xml',
    sourceUrl: null,
    siteUrl: null,
    channelId: null,
    iconUrl: null,
  });
  const add = (list: string[]) =>
    repo.insertItems(
      db,
      feedId,
      list.map((title) => ({
        externalId: title,
        title,
        url: `https://news.example.com/${encodeURIComponent(title)}`,
        thumbnailUrl: null,
        author: null,
        summary: 'x'.repeat(400),
        publishedAt: Date.now(),
        isShort: false,
      })),
    );
  add(titles);
  const unread = async () =>
    (await app.inject('/api/items?type=rss&inboxLimit=5000')).json().uncompleted.map((i: { title: string }) => i.title).sort();
  return { db, app, events, add, unread };
}

test('a backup larger than 1 MiB can be restored', async () => {
  const source = await setup(Array.from({ length: 3000 }, (_, i) => `Article ${i}`));
  const payload = (await source.app.inject('/api/backup')).body;
  assert.ok(Buffer.byteLength(payload) > 1024 * 1024);

  const target = await setup();
  const res = await target.app.inject({
    method: 'POST',
    url: '/api/backup',
    headers: { 'content-type': 'application/json' },
    payload,
  });
  assert.equal(res.statusCode, 200, res.body.slice(0, 200));
  assert.equal(res.json().itemsRestored, 3000);
});

test('complete-all: exact count beyond the display limit, respects search, spares new items, and can be undone', async () => {
  const { app, add, unread, events } = await setup([...Array.from({ length: 150 }, (_, i) => `Über Linux ${i}`), 'Other']);
  const count = (await app.inject(`/api/items/unread-count?type=rss&search=${encodeURIComponent('über')}`)).json();
  assert.equal(count.count, 150);

  add(['Über Linux, arrived after the dialog']);
  const post = (url: string, payload: object) =>
    app.inject({ method: 'POST', url, payload, headers: { 'x-client-id': 'tab-1' } });
  const done = await post('/api/items/complete-all', { type: 'rss', search: 'über', maxId: count.maxId });
  assert.equal(done.json().updated, 150);
  assert.deepEqual(await unread(), ['Other', 'Über Linux, arrived after the dialog']);
  assert.deepEqual(events.at(-1)?.detail, { completed: 150, origin: 'tab-1' });

  // An item handled again in the meantime keeps its newer state.
  const { ids, completedAt } = done.json();
  await app.inject({ method: 'PATCH', url: `/api/items/${ids[0]}`, payload: { starred: true } });
  assert.equal((await post('/api/items/complete-all/undo', { ids, completedAt })).json().updated, 149);
  assert.equal((await unread()).length, 151);

  const none = await post('/api/items/complete-all', { type: 'rss', maxId: 0 });
  assert.equal(none.json().updated, 0, 'maxId 0 must not mean "everything"');
  assert.equal((await post('/api/items/complete-all/undo', { ids: ['x'], completedAt })).statusCode, 400);
});

test('completing or starring an item notifies other devices', async () => {
  const { app, events } = await setup(['One']);
  const id = (await app.inject('/api/items?type=rss')).json().uncompleted[0].id;
  await app.inject({ method: 'PATCH', url: `/api/items/${id}`, payload: { completed: true } });
  await app.inject({ method: 'PATCH', url: `/api/items/${id}`, payload: { starred: true } });
  assert.deepEqual(events.map((e) => e.type), ['items', 'items']);
});

test('a manual sync requested during another sync still runs, identical requests are merged', async () => {
  const db = openDatabase(':memory:');
  const urls = { rss: 'https://news.example.com/feed.xml', youtube: 'https://www.youtube.com/feeds/videos.xml?channel_id=UCx' };
  for (const type of ['rss', 'youtube'] as const) {
    repo.insertFeed(db, { type, title: type, feedUrl: urls[type], sourceUrl: null, siteUrl: null, channelId: null, iconUrl: null });
  }
  const hits: string[] = [];
  let release = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const service = createFeedService(db, async (url) => {
    hits.push(url);
    if (url === urls.rss) await gate;
    const text = url === urls.rss ? rssFeedXml([]) : youtubeFeedXml([]);
    return { text, finalUrl: url, contentType: 'text/xml' };
  });

  const rss = service.syncAll('rss');
  const sameRss = service.syncAll('rss');
  const youtube = [service.syncAll('youtube'), service.syncAll('youtube')];
  release();
  assert.equal((await rss).feeds, 1);
  assert.equal(await sameRss, await rss);
  assert.equal((await youtube[0]).feeds, 1);
  assert.equal(await youtube[1], await youtube[0]);
  assert.deepEqual(hits, [urls.rss, urls.youtube]);
  assert.equal(service.getSyncState().syncing, false);
});

test('feeds from private addresses are blocked by default and allowed with allowPrivateFeeds', async () => {
  const srv = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/rss+xml' });
    res.end(rssFeedXml([{ guid: '1', title: 'Local', date: new Date().toUTCString() }]));
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address() as { port: number };
  const url = `http://127.0.0.1:${port}/feed.xml`;
  try {
    const blocked = createFeedService(openDatabase(':memory:'), defaultFetchText);
    await assert.rejects(() => blocked.addFeed('rss', url), { code: 'ssrf_blocked' });

    const allowed = createFeedService(openDatabase(':memory:'), defaultFetchText, undefined, { allowPrivateFeeds: true });
    const { feed, added } = await allowed.addFeed('rss', url);
    assert.equal(added, 1);
    assert.equal((await allowed.syncFeed(feed.id)).errors.length, 0);
  } finally {
    srv.closeAllConnections();
    srv.close();
  }
});

test('anime: serves expired data marked as stale while AniList is down, also after a restart', async () => {
  let now = 1_800_000_000_000;
  let up = true;
  let calls = 0;
  const events: AppEvent[] = [];
  const eventBus = createEventBus();
  eventBus.subscribe((e) => events.push(e));
  const fetchImpl = (async () => {
    calls += 1;
    if (!up) throw new Error('connection refused');
    return new Response(JSON.stringify({ data: { Page: { pageInfo: { hasNextPage: false }, airingSchedules: [], media: [] } } }));
  }) as typeof fetch;
  const db = openDatabase(':memory:');
  const options = { db, fetchImpl, now: () => now, eventBus };
  const [start, end] = [1_800_000_000, 1_800_600_000];

  const service = createAnimeService(options);
  const fresh = await service.getSchedule(start, end);
  assert.equal(fresh.stale, false);
  await service.getUpcoming();

  up = false;
  now += 3 * 3600_000;
  for (const s of [service, createAnimeService(options)]) {
    calls = 0;
    const stale = await s.getSchedule(start, end);
    assert.equal(stale.stale, true);
    assert.equal(stale.fetchedAt, fresh.fetchedAt);
    assert.equal((await s.getUpcoming()).stale, true);
    assert.equal(calls, 2);
    await s.getSchedule(start, end);
    assert.equal(calls, 2, 'no new attempt during the cooldown');
    await s.getSchedule(start, end, true);
    assert.equal(calls, 3, 'a manual refresh always tries again');
  }

  await assert.rejects(() => service.getSchedule(start + 1, end), { code: 'anime_fetch_failed' }, 'nothing cached');

  up = true;
  now += 3 * 60_000;
  const recovered = await service.getSchedule(start, end);
  assert.equal(recovered.stale, false);
  assert.equal(recovered.fetchedAt, now);
});
