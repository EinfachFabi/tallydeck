import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { buildApp } from '../app.ts';
import { createAuthService, SESSION_COOKIE, SESSION_TTL_MS } from '../auth.ts';
import { openDatabase, type DatabaseSync } from '../db.ts';
import { createFeedService } from '../feedService.ts';

const PASSWORD = 'correct horse';

async function makeApp(authPassword?: string, db: DatabaseSync = openDatabase(':memory:')) {
  const fetchText = async (): Promise<never> => {
    throw new Error('no network in tests');
  };
  return { db, app: await buildApp({ db, feedService: createFeedService(db, fetchText), authPassword }) };
}

type App = Awaited<ReturnType<typeof makeApp>>['app'];

const login = (app: App, password: string, headers: Record<string, string> = {}) =>
  app.inject({ method: 'POST', url: '/api/auth/login', payload: { password }, headers });

const cookieOf = (res: { headers: Record<string, unknown> }) => String(res.headers['set-cookie']).split(';')[0];

test('without AUTH_PASSWORD the API stays open and no cookie is issued', async () => {
  const { app } = await makeApp();
  assert.deepEqual((await app.inject('/api/auth')).json(), { enabled: false, authenticated: true });
  assert.equal((await app.inject('/api/items?type=rss')).statusCode, 200);
  assert.equal((await login(app, 'anything')).headers['set-cookie'], undefined);
});

test('with a password every API route except health and auth requires a session', async () => {
  const { app } = await makeApp(PASSWORD);
  const blocked: [string, string][] = [
    ['GET', '/api/items?type=rss'],
    ['HEAD', '/api/items?type=rss'],
    ['GET', '/%61pi/items?type=rss'],
    ['GET', '/api/backup'],
    ['POST', '/api/backup'],
    ['PATCH', '/api/items/1'],
    ['DELETE', '/api/feeds/1'],
    ['GET', '/api/events'],
    ['GET', '/api/feeds/opml?type=rss'],
    ['GET', '/api/does-not-exist'],
  ];
  for (const [method, url] of blocked) {
    const res = await app.inject({ method: method as 'GET', url });
    assert.equal(res.statusCode, 401, `${method} ${url}`);
  }
  assert.deepEqual((await app.inject('/api/health')).json(), { status: 'ok' }, 'no details without a session');
  assert.deepEqual((await app.inject('/api/auth')).json(), { enabled: true, authenticated: false });
});

test('login sets a hardened cookie, logout ends the session on the server', async () => {
  const { app } = await makeApp(PASSWORD);
  const wrong = await login(app, 'nope');
  assert.equal(wrong.statusCode, 401);
  assert.equal(wrong.json().error, 'invalid_credentials');
  assert.equal(wrong.headers['set-cookie'], undefined);

  const ok = await login(app, PASSWORD);
  assert.equal(ok.statusCode, 200);
  assert.match(String(ok.headers['set-cookie']), /HttpOnly; SameSite=Strict/);
  assert.doesNotMatch(String(ok.headers['set-cookie']), /Secure/, 'plain HTTP must keep working');
  const viaProxy = await login(app, PASSWORD, { 'x-forwarded-proto': 'https' });
  assert.match(String(viaProxy.headers['set-cookie']), /; Secure$/);

  const headers = { cookie: `other=1; ${cookieOf(ok)}` };
  assert.equal((await app.inject({ url: '/api/items?type=rss', headers })).statusCode, 200);
  assert.ok((await app.inject({ url: '/api/health', headers })).json().version);

  assert.equal((await app.inject({ method: 'POST', url: '/api/auth/logout', headers })).statusCode, 204);
  assert.equal((await app.inject({ url: '/api/items?type=rss', headers })).statusCode, 401);
});

test('sessions survive a restart, but not a password change; the backup contains no credentials', async () => {
  const { app, db } = await makeApp(PASSWORD);
  const headers = { cookie: cookieOf(await login(app, PASSWORD)) };

  const { app: restarted } = await makeApp(PASSWORD, db);
  const backup = await restarted.inject({ url: '/api/backup', headers });
  assert.equal(backup.statusCode, 200);
  assert.doesNotMatch(backup.body, /authVerifier|session/i);

  const { app: changed } = await makeApp('new password', db);
  assert.equal((await changed.inject({ url: '/api/items?type=rss', headers })).statusCode, 401);
});

test('sessions expire and parallel password guesses are rate limited per client', async () => {
  let now = 1_000_000;
  const auth = await createAuthService(openDatabase(':memory:'), { password: PASSWORD, now: () => now });
  const cookie = `${SESSION_COOKIE}=${await auth.login(PASSWORD, 'a')}`;
  assert.ok(auth.authenticate(cookie));
  now += SESSION_TTL_MS;
  assert.equal(auth.authenticate(cookie), null);

  const results = await Promise.allSettled(Array.from({ length: 15 }, () => auth.login('guess', 'a')));
  const codes = results.map((r) => (r.status === 'rejected' ? r.reason.code : 'ok'));
  assert.equal(codes.filter((c) => c === 'invalid_credentials').length, 10);
  assert.equal(codes.filter((c) => c === 'login_rate_limited').length, 5);
  await assert.rejects(() => auth.login(PASSWORD, 'a'), /Too many/);
  assert.ok(await auth.login(PASSWORD, 'b'), 'other clients are not affected');
  now += 5 * 60_000;
  assert.ok(await auth.login(PASSWORD, 'a'), 'unlocked after the window');
});

test('logout closes the live event stream of that session', { timeout: 5_000 }, async () => {
  const { app } = await makeApp(PASSWORD);
  const headers = { cookie: cookieOf(await login(app, PASSWORD)) };
  const base = await app.listen({ port: 0, host: '127.0.0.1' });
  try {
    await new Promise<void>((resolve, reject) => {
      http
        .get(`${base}/api/events`, { headers }, (res) => {
          assert.equal(res.statusCode, 200);
          res.once('data', () => void app.inject({ method: 'POST', url: '/api/auth/logout', headers }));
          res.on('end', resolve);
        })
        .on('error', reject);
    });
  } finally {
    await app.close();
  }
});
