import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync as RawDatabaseSync } from 'node:sqlite';
import { LATEST_SCHEMA_VERSION, openDatabase } from '../db.ts';
import { createEventBus } from '../events.ts';
import { createFeedService } from '../feedService.ts';
import { createTwitchService } from '../twitchService.ts';
import { createAnimeService } from '../animeService.ts';
import { createVersionService } from '../versionService.ts';
import { defaultFetchResource, defaultFetchText, type FetchResource } from '../http.ts';
import { buildApp } from '../app.ts';
import * as repo from '../repository.ts';
import { rssFeedXml } from './fixtures.ts';

test('end-to-end RFC 9110 sync: 304 Not Modified, 301 URL rewrite, 410 auto-pause, 429 backoff, and telemetry', async () => {
  let feedHits = 0;
  let movedHits = 0;
  let goneHits = 0;
  let limitedHits = 0;
  let itemTitle = 'Initial Title';
  let etag = '"v1"';

  const srv = http.createServer((req, res) => {
    const path = req.url ?? '/';
    if (path === '/main.xml') {
      feedHits += 1;
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, { ETag: etag });
        res.end();
        return;
      }
      const xml = rssFeedXml([{ guid: 'g1', title: itemTitle, date: new Date().toUTCString() }]);
      res.writeHead(200, { 'Content-Type': 'application/rss+xml', ETag: etag });
      res.end(xml);
      return;
    }
    if (path === '/old.xml') {
      res.writeHead(301, { Location: '/new.xml' });
      res.end();
      return;
    }
    if (path === '/new.xml') {
      movedHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/rss+xml' });
      res.end(rssFeedXml([{ guid: 'm1', title: 'Moved Item', date: new Date().toUTCString() }]));
      return;
    }
    if (path === '/dead.xml') {
      goneHits += 1;
      res.writeHead(410);
      res.end('Gone');
      return;
    }
    if (path === '/limited.xml') {
      limitedHits += 1;
      res.writeHead(429, { 'Retry-After': '300' });
      res.end('Slow down');
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const addr = srv.address();
  assert.ok(addr && typeof addr === 'object');
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    let fakeNow = Date.now();
    const db = openDatabase(':memory:');
    const localFetch: FetchResource = (url, opts) =>
      defaultFetchResource(url, { ...opts, allowPrivateNetwork: true });
    const feedService = createFeedService(db, defaultFetchText, undefined, {
      fetchResource: localFetch,
      now: () => fakeNow,
      random: () => 0.5,
    });

    // 1. Add feed -> fetches 200 and stores items + ETag on next sync
    const addedMain = await feedService.addFeed('rss', `${base}/main.xml`);
    assert.equal(addedMain.added, 1);

    // First sync populates ETag (200)
    const s1 = await feedService.syncFeed(addedMain.feed.id);
    assert.equal(s1.notModified, 0);
    assert.equal(repo.getFeed(db, addedMain.feed.id)?.etag, '"v1"');

    // Second sync sends If-None-Match -> 304 Not Modified (0 bytes!)
    const s2 = await feedService.syncFeed(addedMain.feed.id);
    assert.equal(s2.notModified, 1);
    assert.equal(s2.added, 0);

    // 2. Mark item completed, then upstream changes title + ETag -> metadata updates WITHOUT losing is_completed!
    const itemsBefore = repo.listUncompleted(db, { type: 'rss' });
    repo.setItemCompleted(db, itemsBefore[0].id, true);
    itemTitle = 'Corrected Title';
    etag = '"v2"';
    const s3 = await feedService.syncFeed(addedMain.feed.id);
    assert.equal(s3.added, 0, 'updating existing item metadata must not count as a newly added item');
    const updatedItem = repo.getItem(db, itemsBefore[0].id);
    assert.equal(updatedItem?.title, 'Corrected Title');
    assert.equal(updatedItem?.isCompleted, true, 'completion flag must never be overwritten by metadata upsert');

    // 3. Permanent 301 redirect updates feeds.feed_url in SQLite
    const movedId = repo.insertFeed(db, {
      type: 'rss',
      title: 'Old Feed',
      feedUrl: `${base}/old.xml`,
      sourceUrl: `${base}/old.xml`,
      siteUrl: null,
      channelId: null,
      iconUrl: null,
    });
    await feedService.syncFeed(movedId);
    assert.equal(repo.getFeed(db, movedId)?.feedUrl, `${base}/new.xml`);
    assert.equal(movedHits, 1);

    // 4. 410 Gone auto-pauses feed -> subsequent syncDue() makes 0 requests to it
    const deadId = repo.insertFeed(db, {
      type: 'rss',
      title: 'Dead Feed',
      feedUrl: `${base}/dead.xml`,
      sourceUrl: `${base}/dead.xml`,
      siteUrl: null,
      channelId: null,
      iconUrl: null,
    });
    await feedService.syncDue();
    assert.equal(goneHits, 1);
    assert.equal(repo.getFeed(db, deadId)?.pausedReason, 'gone_410');
    fakeNow += 24 * 60 * 60 * 1000;
    await feedService.syncDue();
    assert.equal(goneHits, 1, '410 Gone feed must stay paused during background syncDue()');

    // 5. 429 Retry-After pauses feed until backoff_until
    const limId = repo.insertFeed(db, {
      type: 'rss',
      title: 'Rate Limited',
      feedUrl: `${base}/limited.xml`,
      sourceUrl: `${base}/limited.xml`,
      siteUrl: null,
      channelId: null,
      iconUrl: null,
    });
    await feedService.syncDue();
    assert.equal(limitedHits, 1);
    const limFeed = repo.getFeed(db, limId)!;
    assert.equal(limFeed.httpStatus, 429);
    assert.equal(limFeed.backoffUntil, fakeNow + 300_000);
    fakeNow += 120_000; // still inside 300s Retry-After window
    await feedService.syncDue();
    assert.equal(limitedHits, 1, 'must not retry before Retry-After expires');

    // 6. Telemetry ledger accurately recorded outbound traffic and 304 cache hits
    const telemetry = repo.getTelemetrySummary(db, 48, fakeNow);
    assert.ok(telemetry.totalRequests >= 6);
    assert.ok(telemetry.notModifiedCount >= 1);
    assert.ok(telemetry.errorCount >= 2);
    assert.ok(feedHits >= 3);
    db.close();
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('durable SQLite service_cache survives restarts for Twitch, Anime, and Version services', async () => {
  const db = openDatabase(':memory:');
  let twitchCalls = 0;
  let animeCalls = 0;
  let versionCalls = 0;
  const fixedNow = Date.now();

  // 1. Twitch: sync once, then construct brand-new service instance -> warm live data with 0 calls
  const twitchFetch = (async () => {
    twitchCalls += 1;
    return new Response(
      JSON.stringify([
        {
          data: {
            user: {
              login: 'gronkh',
              displayName: 'Gronkh',
              profileImageURL: 'https://cdn.example/g.png',
              stream: { title: 'Live!', viewersCount: 12000, createdAt: '2026-12-19T12:00:00Z', game: { name: 'Indie' } },
            },
          },
        },
      ]),
      { status: 200 },
    );
  }) as typeof fetch;

  const tw1 = createTwitchService(db, { fetchImpl: twitchFetch, now: () => fixedNow });
  await tw1.addChannel('gronkh');
  assert.equal(twitchCalls, 1);

  const tw2 = createTwitchService(db, { fetchImpl: twitchFetch, now: () => fixedNow + 60_000 });
  const warmTwitch = await tw2.getStreams();
  assert.equal(warmTwitch.channels.length, 1);
  assert.equal(warmTwitch.channels[0].isLive, true);
  assert.equal(warmTwitch.channels[0].viewerCount, 12000);
  assert.equal(twitchCalls, 1, 'restarted Twitch service should hydrate warm live state from SQLite');

  // 2. Anime: fetch once, then construct brand-new service -> warm schedule with 0 AniList calls
  const animeFetch = (async () => {
    animeCalls += 1;
    return new Response(
      JSON.stringify({
        data: {
          Page: {
            pageInfo: { hasNextPage: false },
            airingSchedules: [
              {
                id: 1,
                episode: 3,
                airingAt: Math.floor(fixedNow / 1000) + 3600,
                media: { id: 99, title: { romaji: 'Frieren' }, countryOfOrigin: 'JP', popularity: 50000 },
              },
            ],
          },
        },
      }),
      { status: 200 },
    );
  }) as typeof fetch;

  const an1 = createAnimeService({ db, fetchImpl: animeFetch, now: () => fixedNow });
  await an1.getSchedule(1000, 2000);
  assert.equal(animeCalls, 1);

  const an2 = createAnimeService({ db, fetchImpl: animeFetch, now: () => fixedNow + 60_000 });
  const warmAnime = await an2.getSchedule(1000, 2000);
  assert.equal(warmAnime.airings.length, 1);
  assert.equal(animeCalls, 1, 'restarted Anime service should serve persisted schedule cache within TTL');

  // 3. Version check: cached in SQLite across restarts
  const v1 = createVersionService({
    current: '0.7.0',
    repo: 'EinfachFabi/tallydeck',
    enabled: true,
    db,
    now: () => fixedNow,
    fetchLatest: async () => {
      versionCalls += 1;
      return { version: '0.8.0', url: 'https://github.com/EinfachFabi/tallydeck/pkgs/container/tallydeck' };
    },
  });
  await v1.get();
  assert.equal(versionCalls, 1);

  const v2 = createVersionService({
    current: '0.7.0',
    repo: 'EinfachFabi/tallydeck',
    enabled: true,
    db,
    now: () => fixedNow + 60_000,
    fetchLatest: async () => {
      versionCalls += 1;
      return { version: '0.9.0', url: null };
    },
  });
  const warmVer = await v2.get();
  assert.equal(warmVer.latest, '0.8.0');
  assert.equal(versionCalls, 1, 'restarted VersionService must reuse persisted 12h cache');

  db.close();
});

test('API fast-load layer: ETag 304, Brotli/Gzip compression, /api/telemetry, and SSE /api/events', async () => {
  const db = openDatabase(':memory:');
  const eventBus = createEventBus();
  const feedService = createFeedService(db, defaultFetchText, undefined, { eventBus });
  const app = await buildApp({ db, feedService, eventBus });

  // Seed enough items so response exceeds 1 KB compression threshold
  const feedId = repo.insertFeed(db, {
    type: 'rss',
    title: 'Big News',
    feedUrl: 'https://big.example.com/rss',
    sourceUrl: null,
    siteUrl: 'https://big.example.com',
    channelId: null,
    iconUrl: null,
  });
  const items = Array.from({ length: 30 }, (_, i) => ({
    externalId: `item-${i}`,
    title: `Headline number ${i} with plenty of descriptive text for compression testing`,
    url: `https://big.example.com/articles/${i}`,
    thumbnailUrl: null,
    author: 'Reporter',
    summary: 'Summary text '.repeat(12),
    publishedAt: Date.now() - i * 60_000,
    isShort: false,
  }));
  repo.insertItems(db, feedId, items);

  // 1. Gzip + ETag
  const res1 = await app.inject({
    method: 'GET',
    url: '/api/items?type=rss',
    headers: { 'accept-encoding': 'gzip' },
  });
  assert.equal(res1.statusCode, 200);
  assert.equal(res1.headers['content-encoding'], 'gzip');
  assert.ok(typeof res1.headers.etag === 'string' && res1.headers.etag.startsWith('W/"'));
  const decoded = JSON.parse(zlib.gunzipSync(res1.rawPayload).toString('utf8'));
  assert.equal(decoded.uncompleted.length, 30);

  // 2. Conditional 304 Not Modified
  const res304 = await app.inject({
    method: 'GET',
    url: '/api/items?type=rss',
    headers: { 'if-none-match': String(res1.headers.etag) },
  });
  assert.equal(res304.statusCode, 304);
  assert.equal(res304.body, '');

  // 3. Telemetry API
  const telRes = await app.inject({ method: 'GET', url: '/api/telemetry?hours=24' });
  assert.equal(telRes.statusCode, 200);
  assert.equal(telRes.json().windowHours, 24);

  // 4. Live SSE /api/events stream receives pushed event
  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  assert.ok(addr && typeof addr === 'object');

  const received = await new Promise<string>((resolveChunk, rejectChunk) => {
    const req = http.get(`http://127.0.0.1:${addr.port}/api/events`, (res) => {
      assert.equal(res.statusCode, 200);
      assert.match(String(res.headers['content-type']), /text\/event-stream/);
      let buf = '';
      res.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        if (buf.includes('event: ready') && !buf.includes('event: feeds')) {
          eventBus.emit('feeds', { added: 2 });
        }
        if (buf.includes('event: feeds')) {
          req.destroy();
          resolveChunk(buf);
        }
      });
    });
    req.on('error', () => {
      /* expected when destroyed after match */
    });
    setTimeout(() => rejectChunk(new Error('SSE timed out')), 3000).unref();
  });
  assert.match(received, /event: ready/);
  assert.match(received, /event: feeds/);

  await app.close();
  db.close();
});

test('real live data/tallydeck.db migrates cleanly on a temp copy with zero loss or mutation of feeds/items/settings', () => {
  const liveDbPath = resolve(process.cwd(), 'data', 'tallydeck.db');
  if (!existsSync(liveDbPath)) return;

  const dir = mkdtempSync(join(tmpdir(), 'tallydeck-live-copy-'));
  const copyPath = join(dir, 'tallydeck.db');
  try {
    copyFileSync(liveDbPath, copyPath);

    const beforeRaw = new RawDatabaseSync(copyPath, { readOnly: true });
    const beforeFeeds = beforeRaw.prepare('SELECT id, type, title, feed_url, category FROM feeds ORDER BY id').all();
    const beforeItemsCount = (beforeRaw.prepare('SELECT COUNT(*) AS c FROM items').get() as { c: number }).c;
    const beforeCompletedCount = (
      beforeRaw.prepare('SELECT COUNT(*) AS c FROM items WHERE is_completed = 1').get() as { c: number }
    ).c;
    const beforeSettings = beforeRaw.prepare('SELECT key, value FROM settings ORDER BY key').all();
    const beforeTranslations = (
      beforeRaw.prepare('SELECT COUNT(*) AS c FROM anime_translations').get() as { c: number }
    ).c;
    beforeRaw.close();

    const migrated = openDatabase(copyPath);
    const version = (migrated.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    const integrity = (migrated.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check;
    const fkErrors = migrated.prepare('PRAGMA foreign_key_check').all();

    assert.equal(version, LATEST_SCHEMA_VERSION);
    assert.equal(integrity, 'ok');
    assert.equal(fkErrors.length, 0);

    const afterFeeds = migrated.prepare('SELECT id, type, title, feed_url, category FROM feeds ORDER BY id').all();
    const afterItemsCount = (migrated.prepare('SELECT COUNT(*) AS c FROM items').get() as { c: number }).c;
    const afterCompletedCount = (
      migrated.prepare('SELECT COUNT(*) AS c FROM items WHERE is_completed = 1').get() as { c: number }
    ).c;
    const afterSettings = migrated.prepare('SELECT key, value FROM settings ORDER BY key').all();
    const afterTranslations = (
      migrated.prepare('SELECT COUNT(*) AS c FROM anime_translations').get() as { c: number }
    ).c;

    assert.deepEqual(afterFeeds, beforeFeeds);
    assert.equal(afterItemsCount, beforeItemsCount);
    assert.equal(afterCompletedCount, beforeCompletedCount);
    assert.deepEqual(afterSettings, beforeSettings);
    assert.equal(afterTranslations, beforeTranslations);
    migrated.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SQLite scale & EXPLAIN QUERY PLAN gate: 25,000 items across 200 feeds use indexed searches and stay fast', () => {
  const db = openDatabase(':memory:');
  const baseNow = Date.now();

  db.exec('BEGIN');
  const insFeed = db.prepare(
    'INSERT INTO feeds (type, title, feed_url, category, created_at) VALUES (?, ?, ?, ?, ?)',
  );
  const feedIds: number[] = [];
  for (let f = 0; f < 200; f++) {
    const type = f < 100 ? 'rss' : 'youtube';
    const r = insFeed.run(type, `Feed ${f}`, `https://feed${f}.example.com/rss`, f % 5 === 0 ? 'Tech' : null, baseNow);
    feedIds.push(Number(r.lastInsertRowid));
  }

  const insItem = db.prepare(
    `INSERT INTO items (feed_id, external_id, title, url, published_at, is_short, is_completed, completed_at, is_starred, starred_at, created_at)
     VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
  );
  for (let i = 0; i < 25_000; i++) {
    const feedId = feedIds[i % feedIds.length];
    const completed = i % 3 === 0 ? 1 : 0;
    const starred = completed === 0 && i % 25 === 0 ? 1 : 0;
    const pub = baseNow - i * 30_000;
    insItem.run(
      feedId,
      `ext-${i}`,
      `Item ${i}`,
      `https://example.com/${i}`,
      pub,
      completed,
      completed ? baseNow - (i % 10) * 3_600_000 : null,
      starred,
      starred ? pub : null,
      pub,
    );
  }
  db.exec('COMMIT');
  db.exec('ANALYZE;');

  // Verify EXPLAIN QUERY PLAN uses indexes (never full table SCAN items) on hot queries.
  const planLines = (sql: string, params: (string | number)[]) =>
    (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail?: string }[])
      .map((r) => String(r.detail ?? ''))
      .join(' | ');

  const inboxPlan = planLines(
    `SELECT i.*, f.title FROM items i JOIN feeds f ON f.id = i.feed_id
      WHERE f.type = ? AND i.is_completed = 0 AND i.is_starred = 0
      ORDER BY COALESCE(i.published_at, i.created_at) DESC, i.id DESC LIMIT 100`,
    ['rss'],
  );
  assert.ok(!inboxPlan.includes('SCAN items'), `expected indexed search for inbox, got: ${inboxPlan}`);

  const completedPlan = planLines(
    `SELECT i.*, f.title FROM items i JOIN feeds f ON f.id = i.feed_id
      WHERE f.type = ? AND i.is_completed = 1 AND i.completed_at >= ?
      ORDER BY i.completed_at DESC, i.id DESC LIMIT 100`,
    ['rss', baseNow - 7 * repo.DAY_MS],
  );
  assert.ok(!completedPlan.includes('SCAN items'), `expected indexed search for completed, got: ${completedPlan}`);

  const starredPlan = planLines(
    `SELECT i.*, f.title FROM items i JOIN feeds f ON f.id = i.feed_id
      WHERE f.type = ? AND i.is_starred = 1
      ORDER BY COALESCE(i.starred_at, i.published_at, i.created_at) DESC, i.id DESC`,
    ['rss'],
  );
  assert.ok(!starredPlan.includes('SCAN items'), `expected indexed search for starred, got: ${starredPlan}`);

  // Benchmark 10 consecutive hot query bundles (inbox + completed + starred + feeds)
  const times: number[] = [];
  for (let run = 0; run < 10; run++) {
    const t0 = performance.now();
    repo.listUncompleted(db, { type: 'rss' }, 100);
    repo.listCompleted(db, { type: 'rss' }, 100, 7, baseNow);
    repo.listStarred(db, 'rss');
    repo.listFeeds(db, 'rss');
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  const p95 = times[Math.min(times.length - 1, Math.floor(times.length * 0.95))];
  assert.ok(p95 < 100, `expected p95 hot query bundle < 100ms on 25k items, got ${p95.toFixed(1)}ms`);

  db.close();
});
