import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseFeedXml, looksLikeFeed, canonicalizeUrl, parseFeedDate } from '../feedParser.ts';
import { AppError } from '../errors.ts';
import { extractChannelId, normalizeYouTubeInput, resolveYouTubeFeed, resolveRssFeed, discoverFeedLinks } from '../resolvers.ts';
import type { FetchText } from '../http.ts';
import { ATOM_FEED_XML, CHANNEL_ID, WEBSITE_HTML, YOUTUBE_CHANNEL_HTML, rssFeedXml, youtubeFeedXml } from './fixtures.ts';

function fakeFetch(routes: Record<string, string>): FetchText & { calls: string[] } {
  const calls: string[] = [];
  const fn = (async (url: string) => {
    calls.push(url);
    if (!(url in routes)) throw new Error(`HTTP 404 for ${url}`);
    return { text: routes[url], finalUrl: url, contentType: 'text/html' };
  }) as FetchText & { calls: string[] };
  fn.calls = calls;
  return fn;
}

test('parses a YouTube channel feed incl. thumbnails and shorts detection', async () => {
  const xml = youtubeFeedXml([
    { id: 'aaaaaaaaaaa', title: 'Rust in 100 Seconds', published: '2026-11-17T15:00:00+00:00' },
    { id: 'bbbbbbbbbbb', title: 'Quick tip', published: '2026-11-16T15:00:00+00:00', short: true },
  ]);
  const feed = await parseFeedXml(xml, 'youtube');
  assert.equal(feed.title, 'Fireship');
  assert.equal(feed.channelId, CHANNEL_ID);
  assert.equal(feed.items.length, 2);

  const [video, short] = feed.items;
  assert.equal(video.externalId, 'aaaaaaaaaaa');
  assert.equal(video.title, 'Rust in 100 Seconds');
  assert.equal(video.url, 'https://www.youtube.com/watch?v=aaaaaaaaaaa');
  assert.equal(video.thumbnailUrl, 'https://i.ytimg.com/vi/aaaaaaaaaaa/mqdefault.jpg');
  assert.equal(video.author, 'Fireship');
  assert.equal(video.summary, 'Description of Rust in 100 Seconds');
  assert.equal(video.publishedAt, Date.parse('2026-11-17T15:00:00Z'));
  assert.equal(video.isShort, false);
  assert.equal(short.isShort, true);
});

test('parses an RSS 2.0 feed with image extraction', async () => {
  const xml = rssFeedXml([{ guid: 'n1', title: 'Breaking &amp; news', date: 'Tue, 17 Nov 2026 10:00:00 GMT' }]);
  const feed = await parseFeedXml(xml, 'rss');
  assert.equal(feed.title, 'Example News');
  assert.equal(feed.iconUrl, 'https://news.example.com/logo.png');
  const [item] = feed.items;
  assert.equal(item.externalId, 'n1');
  assert.equal(item.title, 'Breaking & news');
  assert.equal(item.url, 'https://news.example.com/articles/n1');
  assert.equal(item.thumbnailUrl, 'https://news.example.com/img/n1.jpg');
  assert.equal(item.author, 'Jane Doe');
  assert.match(item.summary ?? '', /Summary of Breaking/);
  assert.equal(item.publishedAt, Date.parse('2026-11-17T10:00:00Z'));
});

test('parses an Atom feed and resolves relative links', async () => {
  const feed = await parseFeedXml(ATOM_FEED_XML, 'rss', 'https://blog.example.org/atom.xml');
  assert.equal(feed.title, 'Atom Blog');
  assert.equal(feed.items[0].url, 'https://blog.example.org/posts/hello');
  assert.equal(feed.items[0].externalId, 'urn:uuid:hello');
});

test('rejects non-feed content', async () => {
  assert.equal(looksLikeFeed('<html><body>nope</body></html>'), false);
  await assert.rejects(parseFeedXml('<html><body>nope</body></html>', 'rss'), { code: 'not_a_feed' });
});

test('normalizes YouTube inputs', () => {
  assert.equal(normalizeYouTubeInput('@fireship'), 'https://www.youtube.com/@fireship');
  assert.equal(normalizeYouTubeInput(CHANNEL_ID), `https://www.youtube.com/channel/${CHANNEL_ID}`);
  assert.equal(normalizeYouTubeInput('youtube.com/@fireship'), 'https://youtube.com/@fireship');
  assert.throws(() => normalizeYouTubeInput('not a url'), { code: 'invalid_url' });
});

test('extracts channel id from channel page HTML', () => {
  assert.equal(extractChannelId(YOUTUBE_CHANNEL_HTML), CHANNEL_ID);
  assert.equal(extractChannelId(`{"externalId":"${CHANNEL_ID}"}`), CHANNEL_ID);
  assert.equal(extractChannelId('<html></html>'), null);
});

test('resolves @handle links to the channel RSS feed', async () => {
  const fetch = fakeFetch({ 'https://www.youtube.com/@fireship': YOUTUBE_CHANNEL_HTML });
  const res = await resolveYouTubeFeed('https://www.youtube.com/@fireship', fetch);
  assert.equal(res.feedUrl, `https://www.youtube.com/feeds/videos.xml?channel_id=${CHANNEL_ID}`);
  assert.equal(res.channelId, CHANNEL_ID);
  assert.equal(res.iconUrl, 'https://yt3.googleusercontent.com/avatar=s900');
});

test('resolves /channel/ links even when the page cannot be loaded', async () => {
  const res = await resolveYouTubeFeed(`https://www.youtube.com/channel/${CHANNEL_ID}/videos`, fakeFetch({}));
  assert.equal(res.feedUrl, `https://www.youtube.com/feeds/videos.xml?channel_id=${CHANNEL_ID}`);
});

test('accepts existing YouTube feed URLs and rejects non-YouTube links', async () => {
  const res = await resolveYouTubeFeed(`https://www.youtube.com/feeds/videos.xml?channel_id=${CHANNEL_ID}`, fakeFetch({}));
  assert.equal(res.channelId, CHANNEL_ID);
  await assert.rejects(resolveYouTubeFeed('https://example.com/@x', fakeFetch({})), { code: 'invalid_url' });
});

test('discovers RSS feeds from a website via <link rel="alternate">', async () => {
  assert.deepEqual(discoverFeedLinks(WEBSITE_HTML, 'https://news.example.com/'), ['https://news.example.com/feed.xml']);
  const xml = rssFeedXml([{ guid: 'x', title: 'X', date: 'Tue, 17 Nov 2026 10:00:00 GMT' }]);
  const fetch = fakeFetch({ 'https://news.example.com/': WEBSITE_HTML, 'https://news.example.com/feed.xml': xml });
  const res = await resolveRssFeed('news.example.com/', fetch);
  assert.equal(res.feedUrl, 'https://news.example.com/feed.xml');
});

// ---------- Adversarial Real-World Syndication Corpus ----------

test('parses JSON Feed 1.1 with authors, banner images, and HTML content', async () => {
  const jsonFeed = JSON.stringify({
    version: 'https://jsonfeed.org/version/1.1',
    title: 'Daring JSON',
    home_page_url: 'https://json.example.com/',
    icon: 'https://json.example.com/icon.png',
    items: [
      {
        id: 'post-1',
        url: 'https://json.example.com/posts/1?utm_source=rss&keep=yes',
        title: 'JSON Feed Works',
        content_html: '<p>Hello <b>world</b><script>alert(1)</script></p><img src="https://json.example.com/pixel.gif" width="1" height="1"><img src="https://json.example.com/hero.jpg">',
        date_published: '2026-12-01T08:00:00Z',
        authors: [{ name: 'Brent Simmons' }],
      },
    ],
  });
  assert.equal(looksLikeFeed(jsonFeed), true);
  const parsed = await parseFeedXml(jsonFeed, 'rss', 'https://json.example.com/feed.json');
  assert.equal(parsed.title, 'Daring JSON');
  assert.equal(parsed.iconUrl, 'https://json.example.com/icon.png');
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.items[0].url, 'https://json.example.com/posts/1?keep=yes');
  assert.equal(parsed.items[0].author, 'Brent Simmons');
  assert.equal(parsed.items[0].thumbnailUrl, 'https://json.example.com/hero.jpg');
  assert.equal(parsed.items[0].summary, 'Hello world');
});

test('parses RDF / RSS 1.0 feeds where items are siblings of <channel>', async () => {
  const rdf = `<?xml version="1.0" encoding="UTF-8"?>
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"
           xmlns="http://purl.org/rss/1.0/"
           xmlns:dc="http://purl.org/dc/elements/1.1/">
    <channel rdf:about="https://rdf.example.org/">
      <title>Classic RDF</title>
      <link>https://rdf.example.org/</link>
    </channel>
    <item rdf:about="https://rdf.example.org/1">
      <title>RDF Entry</title>
      <link>https://rdf.example.org/1</link>
      <dc:creator>Ada</dc:creator>
      <dc:date>2026-12-05T12:00:00Z</dc:date>
      <description>RDF summary text</description>
    </item>
  </rdf:RDF>`;
  assert.equal(looksLikeFeed(rdf), true);
  const parsed = await parseFeedXml(rdf, 'rss');
  assert.equal(parsed.title, 'Classic RDF');
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.items[0].title, 'RDF Entry');
  assert.equal(parsed.items[0].author, 'Ada');
});

test('honors Atom xml:base inheritance, multiple links, published vs updated, and RSS <ttl>', async () => {
  const atom = `<?xml version="1.0" encoding="utf-8"?>
  <feed xmlns="http://www.w3.org/2005/Atom" xml:base="https://sub.example.org/blog/">
    <title>Base Test</title>
    <link rel="self" href="atom.xml"/>
    <link rel="alternate" type="text/html" href="index.html"/>
    <entry xml:base="2026/12/">
      <id>urn:post:1</id>
      <title type="html">&lt;em&gt;Relative&lt;/em&gt; &amp; Safe</title>
      <link rel="replies" href="comments.xml"/>
      <link rel="alternate" type="text/html" href="hello.html?fbclid=xyz&amp;id=7"/>
      <published>2026-12-01T10:00:00Z</published>
      <updated>2026-12-10T10:00:00Z</updated>
      <summary>Body</summary>
    </entry>
  </feed>`;
  const parsed = await parseFeedXml(atom, 'rss');
  assert.equal(parsed.siteUrl, 'https://sub.example.org/blog/index.html');
  assert.equal(parsed.items[0].url, 'https://sub.example.org/blog/2026/12/hello.html?id=7');
  assert.equal(parsed.items[0].title, 'Relative & Safe');
  assert.equal(parsed.items[0].publishedAt, Date.parse('2026-12-01T10:00:00Z'));

  const ttlRss = `<rss version="2.0" xmlns:sy="http://purl.org/rss/1.0/modules/syndication/">
    <channel>
      <title>Slow Blog</title>
      <link>https://slow.example.org</link>
      <ttl>120</ttl>
      <item><title>A</title><link>https://slow.example.org/a</link><pubDate>Mon, 10 Nov 26 12:00:00 CEST</pubDate></item>
    </channel>
  </rss>`;
  const slow = await parseFeedXml(ttlRss, 'rss');
  assert.equal(slow.ttlMinutes, 120);
  assert.equal(slow.items[0].publishedAt, Date.parse('2026-11-10T10:00:00Z'));
});

test('canonicalizes tracking query parameters without harming YouTube watch URLs and parses legacy dates', () => {
  assert.equal(
    canonicalizeUrl('https://news.example.com/a?utm_source=x&utm_medium=y&fbclid=123&page=2', null),
    'https://news.example.com/a?page=2',
  );
  assert.equal(
    canonicalizeUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ&utm_campaign=share', null),
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
  );
  assert.equal(parseFeedDate('Mon, 10 Nov 26 08:30:00 EDT'), Date.parse('2026-11-10T12:30:00Z'));
  assert.equal(parseFeedDate('Tue, 10 Nov 2026 09:00:00 JST'), Date.parse('2026-11-10T00:00:00Z'));
});

test('rejects XML Billion Laughs / ENTITY expansion attacks cleanly', async () => {
  const bomb = `<?xml version="1.0"?>
  <!DOCTYPE lolz [
    <!ENTITY lol "lol">
    <!ENTITY lol2 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;">
  ]>
  <rss version="2.0"><channel><title>&lol2;</title></channel></rss>`;
  await assert.rejects(parseFeedXml(bomb, 'rss'), (err: unknown) => err instanceof AppError && err.code === 'not_a_feed');
});

test('parser fuzz test: 300 adversarial mutated XML/HTML/JSON inputs produce zero uncaught crashes', async () => {
  let seed = 1337;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const fragments = [
    '<rss version="2.0"><channel>',
    '<feed xmlns="http://www.w3.org/2005/Atom">',
    '<item><title>',
    '<entry><link href="',
    '<![CDATA[',
    ']]>',
    '<!-- comment -->',
    '&amp;&invalid;&#999999999;&#x110000;',
    '</channel></rss>',
    '</feed>',
    '{"version":"https://jsonfeed.org/version/1.1","items":[',
    '{"id":1,"url":"javascript:alert(1)"}]}',
    '<script>var x = "<img src=1>";</script>',
    '<<<>>>"""\'\'\'',
    '\u0000\ufffd',
  ];

  for (let i = 0; i < 300; i++) {
    const parts: string[] = [];
    const count = 1 + Math.floor(nextRand() * 14);
    for (let j = 0; j < count; j++) {
      parts.push(fragments[Math.floor(nextRand() * fragments.length)]);
    }
    const mutated = parts.join('');
    try {
      await parseFeedXml(mutated, nextRand() > 0.5 ? 'rss' : 'youtube', 'https://fuzz.example.test/feed');
    } catch (err) {
      assert.ok(err instanceof AppError, `unexpected non-AppError crash on fuzz input #${i}: ${String(err)}`);
    }
  }
});
