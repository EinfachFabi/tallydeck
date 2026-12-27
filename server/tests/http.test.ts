import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import {
  decodeBody,
  defaultFetchResource,
  HttpFetchError,
  isPrivateOrReservedIp,
  parseCacheControlMaxAge,
  parseRetryAfterMs,
  USER_AGENT,
} from '../http.ts';

let server: http.Server;
let baseUrl: string;
let canaryHits = 0;

before(async () => {
  server = http.createServer((req, res) => {
    const url = req.url ?? '/';

    if (url === '/canary') {
      canaryHits += 1;
      res.writeHead(200);
      res.end('SECRET');
      return;
    }

    if (url === '/etag-feed') {
      const etag = '"v42"';
      const lastMod = 'Wed, 01 Jan 2026 12:00:00 GMT';
      if (req.headers['if-none-match'] === etag || req.headers['if-modified-since'] === lastMod) {
        res.writeHead(304, { ETag: etag, 'Last-Modified': lastMod, 'Cache-Control': 'max-age=1800' });
        res.end();
        return;
      }
      const body = JSON.stringify({
        ua: req.headers['user-agent'],
        ae: req.headers['accept-encoding'],
      });
      res.writeHead(200, {
        'Content-Type': 'application/json',
        ETag: etag,
        'Last-Modified': lastMod,
        'Cache-Control': 'public, max-age=1800',
      });
      res.end(body);
      return;
    }

    if (url === '/gzip') {
      const payload = zlib.gzipSync(Buffer.from('Hello compressed world! '.repeat(50), 'utf8'));
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Encoding': 'gzip' });
      res.end(payload);
      return;
    }

    if (url.startsWith('/dropped-')) {
      // Sends the first half of a compressed body, then drops the connection.
      const encoding = url.slice('/dropped-'.length);
      const body = Buffer.from(Array.from({ length: 5000 }, (_, i) => `line ${i * 7919}`).join('\n'), 'utf8');
      const payload =
        encoding === 'br' ? zlib.brotliCompressSync(body) : encoding === 'gzip' ? zlib.gzipSync(body) : zlib.deflateSync(body);
      res.writeHead(200, { 'Content-Encoding': encoding, 'Content-Length': payload.length });
      res.write(payload.subarray(0, payload.length / 2), () => setTimeout(() => res.destroy(), 20));
      return;
    }

    if (url === '/brotli') {
      const payload = zlib.brotliCompressSync(Buffer.from('Hello brotli world! '.repeat(50), 'utf8'));
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Encoding': 'br' });
      res.end(payload);
      return;
    }

    if (url === '/win1252') {
      // "Café — Größe €" encoded in Windows-1252
      const bytes = Buffer.from([0x43, 0x61, 0x66, 0xe9, 0x20, 0x97, 0x20, 0x47, 0x72, 0xf6, 0xdf, 0x65, 0x20, 0x80]);
      res.writeHead(200, { 'Content-Type': 'text/xml; charset=windows-1252' });
      res.end(bytes);
      return;
    }

    if (url === '/perm-redirect') {
      res.writeHead(301, { Location: '/final-target' });
      res.end();
      return;
    }

    if (url === '/temp-redirect') {
      res.writeHead(302, { Location: '/final-target' });
      res.end();
      return;
    }

    if (url === '/final-target') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('arrived');
      return;
    }

    if (url === '/loop-a') {
      res.writeHead(302, { Location: '/loop-b' });
      res.end();
      return;
    }

    if (url === '/loop-b') {
      res.writeHead(302, { Location: '/loop-a' });
      res.end();
      return;
    }

    if (url === '/gone') {
      res.writeHead(410);
      res.end('Gone');
      return;
    }

    if (url === '/rate-limit-sec') {
      res.writeHead(429, { 'Retry-After': '120' });
      res.end('Too Many Requests');
      return;
    }

    if (url === '/rate-limit-date') {
      const future = new Date(Date.now() + 90_000).toUTCString();
      res.writeHead(429, { 'Retry-After': future });
      res.end('Too Many Requests');
      return;
    }

    if (url === '/oversized-stream') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      const chunk = Buffer.alloc(64 * 1024, 65);
      let sent = 0;
      const push = () => {
        if (res.destroyed || sent >= 200) {
          res.end();
          return;
        }
        sent += 1;
        if (res.write(chunk)) {
          setImmediate(push);
        } else {
          res.once('drain', push);
        }
      };
      push();
      return;
    }

    res.writeHead(404);
    res.end('Not Found');
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

test('SSRF guard classifies private, loopback, link-local, CGNAT, and IPv4-mapped IPv6 addresses', () => {
  for (const ip of [
    '127.0.0.1',
    '127.255.255.254',
    '10.0.0.1',
    '172.16.0.1',
    '172.31.255.254',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '::1',
    '::',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    '::ffff:127.0.0.1',
    '::ffff:169.254.169.254',
    '::ffff:7f00:1',
  ]) {
    assert.equal(isPrivateOrReservedIp(ip), true, `expected ${ip} to be blocked`);
  }

  for (const ip of ['1.1.1.1', '8.8.8.8', '93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946']) {
    assert.equal(isPrivateOrReservedIp(ip), false, `expected ${ip} to be allowed`);
  }
});

test('SSRF protection blocks loopback, metadata IP, DNS-to-private, and records 0 hits on local canary', async () => {
  canaryHits = 0;

  await assert.rejects(
    () => defaultFetchResource(`${baseUrl}/canary`),
    (err: unknown) => err instanceof HttpFetchError && err.code === 'ssrf_blocked',
  );

  await assert.rejects(
    () => defaultFetchResource('http://169.254.169.254/latest/meta-data/'),
    (err: unknown) => err instanceof HttpFetchError && err.code === 'ssrf_blocked',
  );

  await assert.rejects(
    () => defaultFetchResource('http://[::1]:5555/api/health'),
    (err: unknown) => err instanceof HttpFetchError && err.code === 'ssrf_blocked',
  );

  await assert.rejects(
    () => defaultFetchResource('http://localhost:5555/api/health'),
    (err: unknown) => err instanceof HttpFetchError && err.code === 'ssrf_blocked',
  );

  // Simulated DNS rebinding / public hostname resolving to loopback
  await assert.rejects(
    () =>
      defaultFetchResource('http://evil.example.com/canary', {
        dnsLookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
      }),
    (err: unknown) => err instanceof HttpFetchError && err.code === 'ssrf_blocked',
  );

  assert.equal(canaryHits, 0, 'local canary server must never receive a single socket connection');
});

test('RFC 9110 conditional GET sends honest User-Agent, Accept-Encoding, ETag/Last-Modified and handles 304', async () => {
  const first = await defaultFetchResource(`${baseUrl}/etag-feed`, { allowPrivateNetwork: true });
  assert.equal(first.status, 200);
  assert.equal(first.notModified, false);
  assert.equal(first.etag, '"v42"');
  assert.equal(first.lastModified, 'Wed, 01 Jan 2026 12:00:00 GMT');
  assert.equal(first.cacheMaxAgeSec, 1800);
  const meta = JSON.parse(first.text) as { ua: string; ae: string };
  assert.equal(meta.ua, USER_AGENT);
  assert.ok(meta.ua.startsWith('TallyDeck/'));
  assert.ok(meta.ae.includes('br') && meta.ae.includes('gzip'));

  const second = await defaultFetchResource(`${baseUrl}/etag-feed`, {
    allowPrivateNetwork: true,
    etag: first.etag,
    lastModified: first.lastModified,
  });
  assert.equal(second.status, 304);
  assert.equal(second.notModified, true);
  assert.equal(second.bytesIn, 0);
  assert.equal(second.text, '');
});

test('transparently decompresses gzip and brotli responses and decodes Windows-1252 / XML prolog / UTF-16 BOM', async () => {
  const gz = await defaultFetchResource(`${baseUrl}/gzip`, { allowPrivateNetwork: true });
  assert.ok(gz.text.startsWith('Hello compressed world!'));
  assert.ok(gz.bytesIn < gz.text.length);

  const br = await defaultFetchResource(`${baseUrl}/brotli`, { allowPrivateNetwork: true });
  assert.ok(br.text.startsWith('Hello brotli world!'));
  assert.ok(br.bytesIn < br.text.length);

  const win = await defaultFetchResource(`${baseUrl}/win1252`, { allowPrivateNetwork: true });
  assert.equal(win.text, 'Café — Größe €');

  // XML prolog charset detection without HTTP header charset
  const latinXml = Buffer.concat([
    Buffer.from('<?xml version="1.0" encoding="ISO-8859-1"?><t>', 'ascii'),
    Buffer.from([0xdc, 0x62, 0x65, 0x72]), // "Über"
    Buffer.from('</t>', 'ascii'),
  ]);
  assert.equal(decodeBody(latinXml, 'application/xml'), '<?xml version="1.0" encoding="ISO-8859-1"?><t>Über</t>');

  // UTF-16LE BOM
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Hi!', 'utf16le')]);
  assert.equal(decodeBody(utf16, 'text/plain'), 'Hi!');
});

test('tracks 301 permanent redirects vs 302 temporary redirects and rejects redirect loops', async () => {
  const perm = await defaultFetchResource(`${baseUrl}/perm-redirect`, { allowPrivateNetwork: true });
  assert.equal(perm.text, 'arrived');
  assert.equal(perm.permanentRedirectUrl, `${baseUrl}/final-target`);

  const temp = await defaultFetchResource(`${baseUrl}/temp-redirect`, { allowPrivateNetwork: true });
  assert.equal(temp.text, 'arrived');
  assert.equal(temp.permanentRedirectUrl, null);

  await assert.rejects(
    () => defaultFetchResource(`${baseUrl}/loop-a`, { allowPrivateNetwork: true }),
    /Redirect loop/i,
  );
});

test('handles 410 Gone, 429 Retry-After (seconds and HTTP-date), and Cache-Control parsing', async () => {
  await assert.rejects(
    () => defaultFetchResource(`${baseUrl}/gone`, { allowPrivateNetwork: true }),
    (err: unknown) => err instanceof HttpFetchError && err.isGone && err.httpStatus === 410,
  );

  await assert.rejects(
    () => defaultFetchResource(`${baseUrl}/rate-limit-sec`, { allowPrivateNetwork: true }),
    (err: unknown) =>
      err instanceof HttpFetchError && err.isRateLimited && err.retryAfterMs === 120_000,
  );

  await assert.rejects(
    () => defaultFetchResource(`${baseUrl}/rate-limit-date`, { allowPrivateNetwork: true }),
    (err: unknown) =>
      err instanceof HttpFetchError &&
      err.isRateLimited &&
      err.retryAfterMs !== null &&
      err.retryAfterMs >= 60_000 &&
      err.retryAfterMs <= 120_000,
  );

  assert.equal(parseCacheControlMaxAge('public, max-age=3600, stale-while-revalidate=60'), 3600);
  assert.equal(parseRetryAfterMs('45'), 45_000);
});

test('aborts oversized streaming response immediately at maxBytes cap', async () => {
  await assert.rejects(
    () =>
      defaultFetchResource(`${baseUrl}/oversized-stream`, {
        allowPrivateNetwork: true,
        maxBytes: 256 * 1024,
      }),
    (err: unknown) => err instanceof HttpFetchError && /too large/i.test(err.message),
  );
});

test('rejects promptly when the server drops the connection in the middle of a compressed response', { timeout: 5_000 }, async () => {
  for (const encoding of ['gzip', 'br', 'deflate']) {
    await assert.rejects(
      () => defaultFetchResource(`${baseUrl}/dropped-${encoding}`, { allowPrivateNetwork: true }),
      (err: unknown) => err instanceof HttpFetchError && err.code === 'fetch_failed',
      encoding,
    );
  }
});
