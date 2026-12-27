import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import fastifyStatic from '@fastify/static';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import type { DatabaseSync } from './db.ts';
import { isFeedType, type FeedType } from './db.ts';
import type { FeedService } from './feedService.ts';
import { AppError } from './errors.ts';
import { buildOpml } from './opml.ts';
import * as repo from './repository.ts';
import { config } from './config.ts';
import { createVersionService, type VersionService } from './versionService.ts';
import { createTwitchService, type TwitchService } from './twitchService.ts';
import { createAnimeService, type AnimeService } from './animeService.ts';
import { createCinemaService, type CinemaService } from './cinemaService.ts';
import { createEventBus, type EventBus } from './events.ts';
import { createAuthService, sessionCookie } from './auth.ts';

const brotliCompressAsync = promisify(zlib.brotliCompress);
const gzipAsync = promisify(zlib.gzip);

const COMPRESS_MIN_BYTES = 1024;
const AUTO_ARCHIVE_THROTTLE_MS = 15 * 60_000;
/** Full backups grow with the item history and easily exceed Fastify's 1 MiB default. */
const BACKUP_BODY_LIMIT = 100 * 1024 * 1024;
const IMPORT_BODY_LIMIT = 10 * 1024 * 1024;

/** API routes reachable without a session when the login is enabled. */
const PUBLIC_API_ROUTES = new Set(['/api/health', '/api/auth', '/api/auth/login', '/api/auth/logout']);

const ETAG_PREFIXES = [
  '/api/items',
  '/api/feeds',
  '/api/topics',
  '/api/twitch/streams',
  '/api/anime/schedule',
  '/api/anime/upcoming',
  '/api/cinema',
  '/api/telemetry',
];

function isCompressibleContentType(ct: string): boolean {
  const base = ct.toLowerCase().split(';')[0].trim();
  return (
    base === 'application/json' ||
    base === 'text/html' ||
    base === 'text/css' ||
    base === 'application/javascript' ||
    base === 'text/javascript' ||
    base === 'image/svg+xml' ||
    base === 'text/x-opml' ||
    base === 'text/plain'
  );
}

function shouldAttachEtag(url: string): boolean {
  const path = url.split('?')[0];
  return ETAG_PREFIXES.includes(path);
}

export interface AppOptions {
  db: DatabaseSync;
  feedService: FeedService;
  twitchService?: TwitchService;
  animeService?: AnimeService;
  cinemaService?: CinemaService;
  eventBus?: EventBus;
  staticDir?: string;
  pollIntervalMinutes?: number;
  twitchPollIntervalMinutes?: number;
  animePollIntervalMinutes?: number;
  logger?: boolean;
  /** Enables the login; without it the API is open. */
  authPassword?: string;
  /** Update check service; defaults to a disabled checker (no outgoing requests, e.g. in tests). */
  versionService?: VersionService;
}

function parseType(value: unknown): FeedType {
  if (!isFeedType(value)) throw new AppError('invalid_type', 400, 'Parameter "type" must be "youtube" or "rss".');
  return value;
}

function parseId(value: unknown, name = 'id'): number {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) throw new AppError('invalid_id', 400, `Invalid ${name}.`);
  return id;
}

function optionalId(value: unknown, name: string): number | undefined {
  return value === undefined || value === '' || value === null ? undefined : parseId(value, name);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function parseItemFilter(source: Record<string, unknown>): repo.ItemFilter {
  return {
    type: parseType(source.type),
    feedId: optionalId(source.feedId, 'feedId'),
    category: optionalString(source.category),
    hideShorts: parseBool(source.hideShorts),
  };
}

/** Random per-tab id sent by the UI, echoed in 'items' events so a tab can skip its own changes. */
function clientId(request: FastifyRequest): string | undefined {
  return optionalString(request.headers['x-client-id'])?.slice(0, 64);
}

function isHttps(request: FastifyRequest): boolean {
  const forwarded = String(request.headers['x-forwarded-proto'] ?? '').split(',')[0].trim();
  return request.protocol === 'https' || forwarded === 'https';
}

function parseBool(value: unknown): boolean {
  return value === true || value === 'true' || value === '1';
}

export async function buildApp(options: AppOptions): Promise<FastifyInstance> {
  const { db, feedService } = options;
  const eventBus = options.eventBus ?? createEventBus();
  const defaultPollInterval = options.pollIntervalMinutes ?? 15;
  const defaultTwitchPollInterval = options.twitchPollIntervalMinutes ?? 15;
  const defaultAnimePollInterval = options.animePollIntervalMinutes ?? 60;
  const twitchService =
    options.twitchService ??
    createTwitchService(db, {
      clientId: config.twitchClientId,
      clientSecret: config.twitchClientSecret,
      defaultPollIntervalMinutes: defaultTwitchPollInterval,
      eventBus,
    });
  const initialAnimeInterval = repo.getServerSettings(
    db,
    defaultPollInterval,
    defaultTwitchPollInterval,
    defaultAnimePollInterval,
  ).animePollIntervalMinutes;
  const animeService =
    options.animeService ??
    createAnimeService({
      db,
      defaultPollIntervalMinutes: initialAnimeInterval,
      libreTranslateUrl: config.libreTranslateUrl,
      eventBus,
    });
  const cinemaService = options.cinemaService ?? createCinemaService({ db, tmdbApiKey: config.tmdbApiKey, eventBus });
  const versionService =
    options.versionService ??
    createVersionService({ current: config.appVersion, repo: config.updateRepo, enabled: false });
  const auth = await createAuthService(db, { password: options.authPassword });
  const app = Fastify({ logger: options.logger ?? false });

  // Checks the matched route pattern, not the raw URL, so encoded paths cannot bypass the login.
  // The static frontend stays public: it contains no user data and has to render the login page.
  app.addHook('onRequest', async (request) => {
    if (!auth.enabled) return;
    const route = request.routeOptions.url;
    if (!route?.startsWith('/api/') || PUBLIC_API_ROUTES.has(route)) return;
    if (!auth.authenticate(request.headers.cookie)) {
      throw new AppError('unauthorized', 401, 'Login required.');
    }
  });

  /** Open SSE connections with the session they belong to (null = login disabled). */
  const sseClosers = new Map<() => void, string | null>();
  app.addHook('onClose', async () => {
    for (const close of sseClosers.keys()) close();
    sseClosers.clear();
  });

  // Weak ETag (304 Not Modified) + Brotli/Gzip response compression for fast loads.
  app.addHook('onSend', async (request, reply, payload) => {
    if (reply.statusCode !== 200) return payload;
    const ct = String(reply.getHeader('content-type') ?? '');
    if (ct.startsWith('text/event-stream')) return payload;
    if (typeof payload !== 'string' && !Buffer.isBuffer(payload)) return payload;

    const buf = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;

    if (request.method === 'GET' && shouldAttachEtag(request.url)) {
      const etag = `W/"${createHash('sha1').update(buf).digest('base64url').slice(0, 16)}"`;
      reply.header('ETag', etag);
      reply.header('Cache-Control', 'no-cache');
      const inm = request.headers['if-none-match'];
      if (typeof inm === 'string' && inm.split(',').some((t) => t.trim() === etag)) {
        reply.code(304);
        reply.removeHeader('content-length');
        return '';
      }
    }

    if (buf.length < COMPRESS_MIN_BYTES || !isCompressibleContentType(ct) || reply.getHeader('content-encoding')) {
      return payload;
    }

    const acceptEncoding = String(request.headers['accept-encoding'] ?? '').toLowerCase();
    reply.header('Vary', 'Accept-Encoding');

    if (acceptEncoding.includes('br')) {
      const compressed = await brotliCompressAsync(buf, {
        params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 },
      });
      reply.header('Content-Encoding', 'br');
      reply.header('Content-Length', compressed.length);
      return compressed;
    }

    if (acceptEncoding.includes('gzip')) {
      const compressed = await gzipAsync(buf, { level: 6 });
      reply.header('Content-Encoding', 'gzip');
      reply.header('Content-Length', compressed.length);
      return compressed;
    }

    return payload;
  });

  app.setErrorHandler((err, request, reply) => {
    if (err instanceof AppError) {
      return reply.status(err.status).send({ error: err.code, message: err.message });
    }
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    if (status >= 500) request.log.error(err);
    return reply.status(status).send({ error: status >= 500 ? 'internal' : 'bad_request', message: (err as Error).message });
  });

  let lastAutoArchiveRunAt = 0;

  // ---------- API ----------

  app.get('/api/auth', async (request) => ({
    enabled: auth.enabled,
    authenticated: !auth.enabled || auth.authenticate(request.headers.cookie) !== null,
  }));

  app.post('/api/auth/login', { bodyLimit: 16 * 1024 }, async (request, reply) => {
    if (auth.enabled) {
      const { password } = (request.body ?? {}) as Record<string, unknown>;
      const token = await auth.login(typeof password === 'string' ? password : '', request.ip);
      reply.header('Set-Cookie', sessionCookie(token, isHttps(request)));
    }
    return { enabled: auth.enabled, authenticated: true };
  });

  app.post('/api/auth/logout', async (request, reply) => {
    const session = auth.authenticate(request.headers.cookie);
    auth.logout(request.headers.cookie);
    if (session) {
      for (const [close, owner] of sseClosers) if (owner === session) close();
    }
    return reply.header('Set-Cookie', sessionCookie(null, isHttps(request))).status(204).send();
  });

  app.get('/api/health', async (request) => {
    // Stays reachable for container health checks, but reveals nothing else without a session.
    if (auth.enabled && !auth.authenticate(request.headers.cookie)) return { status: 'ok' };
    const syncState = feedService.getSyncState();
    const twitchState = twitchService.getSyncState();
    const animeState = animeService.getSyncState();
    return {
      status: 'ok',
      version: versionService.current,
      ...syncState,
      lastTwitchSyncAt: twitchState.lastTwitchSyncAt,
      twitchSyncing: twitchState.twitchSyncing,
      lastAnimeSyncAt: animeState.lastAnimeSyncAt,
      animeSyncing: animeState.animeSyncing,
    };
  });

  /** Server-Sent Events stream pushing instant sync/mutation notifications to connected browsers. */
  app.get('/api/events', async (request, reply) => {
    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    raw.write(`event: ready\ndata: ${JSON.stringify({ ts: Date.now() })}\n\n`);

    const unsubscribe = eventBus.subscribe((evt) => {
      if (!raw.writableEnded) {
        raw.write(`event: ${evt.type}\ndata: ${JSON.stringify(evt)}\n\n`);
      }
    });

    const heartbeat = setInterval(() => {
      if (!raw.writableEnded) raw.write(': ping\n\n');
    }, 25_000);
    heartbeat.unref?.();

    const cleanup = () => {
      clearInterval(heartbeat);
      unsubscribe();
      sseClosers.delete(cleanup);
      if (!raw.writableEnded) raw.end();
    };

    sseClosers.set(cleanup, auth.authenticate(request.headers.cookie));
    request.raw.on('close', cleanup);
    request.raw.on('error', cleanup);
  });

  /** Measured outbound HTTP telemetry (24h default window, up to 7d). */
  app.get('/api/telemetry', async (request) => {
    const q = (request.query ?? {}) as Record<string, unknown>;
    const hours = Number(q.hours) || 24;
    return repo.getTelemetrySummary(db, hours);
  });

  app.get('/api/version', async () => versionService.get());

  app.post('/api/version/check', async () => versionService.refresh());

  app.get('/api/settings', async () => ({
    settings: repo.getServerSettings(db, defaultPollInterval, defaultTwitchPollInterval, defaultAnimePollInterval),
  }));

  app.patch('/api/settings', async (request) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const patch: Partial<repo.ServerSettingsDto> = {};
    if (body.pollIntervalMinutes !== undefined) {
      const n = Number(body.pollIntervalMinutes);
      if (!(repo.VALID_POLL_INTERVALS as readonly number[]).includes(n)) {
        throw new AppError('bad_request', 400, 'Invalid pollIntervalMinutes. Allowed: 0, 5, 15, 30, 60.');
      }
      patch.pollIntervalMinutes = n as repo.PollIntervalMinutes;
    }
    if (body.twitchPollIntervalMinutes !== undefined) {
      const n = Number(body.twitchPollIntervalMinutes);
      if (!(repo.VALID_TWITCH_POLL_INTERVALS as readonly number[]).includes(n)) {
        throw new AppError('bad_request', 400, 'Invalid twitchPollIntervalMinutes. Allowed: 15, 30, 60, 120.');
      }
      patch.twitchPollIntervalMinutes = n as repo.TwitchPollIntervalMinutes;
    }
    if (body.animePollIntervalMinutes !== undefined) {
      const n = Number(body.animePollIntervalMinutes);
      if (!(repo.VALID_ANIME_POLL_INTERVALS as readonly number[]).includes(n)) {
        throw new AppError('bad_request', 400, 'Invalid animePollIntervalMinutes. Allowed: 30, 60.');
      }
      patch.animePollIntervalMinutes = n as repo.AnimePollIntervalMinutes;
    }
    if (body.cinemaSyncIntervalDays !== undefined) {
      const days = Number(body.cinemaSyncIntervalDays);
      if (!repo.isCinemaSyncDays(days)) {
        throw new AppError('bad_request', 400, 'cinemaSyncIntervalDays must be a whole number between 1 and 7.');
      }
      patch.cinemaSyncIntervalDays = days;
    }
    if (body.autoArchiveEnabled !== undefined) {
      if (typeof body.autoArchiveEnabled !== 'boolean') {
        throw new AppError('bad_request', 400, 'autoArchiveEnabled must be a boolean.');
      }
      patch.autoArchiveEnabled = body.autoArchiveEnabled;
    }
    if (body.autoArchiveDays !== undefined) {
      const days = Number(body.autoArchiveDays);
      if (!Number.isFinite(days) || days < 1 || days > 365) {
        throw new AppError('bad_request', 400, 'autoArchiveDays must be between 1 and 365.');
      }
      patch.autoArchiveDays = Math.round(days);
    }

    const settings = repo.updateServerSettings(
      db,
      patch,
      defaultPollInterval,
      defaultTwitchPollInterval,
      defaultAnimePollInterval,
    );
    feedService.setPollInterval(settings.pollIntervalMinutes);
    twitchService.setPollInterval(settings.twitchPollIntervalMinutes);
    animeService.setPollInterval(settings.animePollIntervalMinutes);
    if (patch.cinemaSyncIntervalDays !== undefined) cinemaService.syncIfDue();
    const archived = settings.autoArchiveEnabled ? repo.archiveOldUncompleted(db, settings.autoArchiveDays) : 0;
    lastAutoArchiveRunAt = Date.now();
    eventBus.emit('settings', { archived });
    return { settings, archived };
  });

  app.get('/api/backup', async () => repo.exportFullBackup(db, defaultPollInterval));

  app.post('/api/backup', { bodyLimit: BACKUP_BODY_LIMIT }, async (request) => {
    const body = (request.body ?? {}) as Partial<repo.FullBackupPayload>;
    if (body.app !== 'tallydeck' || !Array.isArray(body.feeds) || !Array.isArray(body.items)) {
      throw new AppError('invalid_backup', 400, 'Invalid TallyDeck backup file.');
    }
    const result = repo.restoreFullBackup(db, body as repo.FullBackupPayload, defaultPollInterval);
    feedService.setPollInterval(result.serverSettings.pollIntervalMinutes);
    twitchService.setPollInterval(result.serverSettings.twitchPollIntervalMinutes);
    animeService.setPollInterval(result.serverSettings.animePollIntervalMinutes);
    eventBus.emit('feeds', { restored: true });
    eventBus.emit('twitch', { restored: true });
    eventBus.emit('topics', { restored: true });
    return result;
  });

  app.get('/api/feeds', async (request) => {
    const q = request.query as Record<string, unknown>;
    return { feeds: repo.listFeeds(db, parseType(q.type), parseBool(q.hideShorts)) };
  });

  app.post('/api/feeds', async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const type = parseType(body.type);
    if (typeof body.url !== 'string' || !body.url.trim()) {
      throw new AppError('invalid_url', 400, 'Please provide a URL.');
    }
    const category = typeof body.category === 'string' ? body.category : null;
    const result = await feedService.addFeed(type, body.url, category);
    return reply.status(201).send(result);
  });

  app.patch('/api/feeds/:id', async (request) => {
    const id = parseId((request.params as Record<string, unknown>).id);
    const body = (request.body ?? {}) as Record<string, unknown>;
    const category = typeof body.category === 'string' ? body.category : null;
    const feed = repo.updateFeedCategory(db, id, category);
    if (!feed) throw new AppError('feed_not_found', 404, 'Feed not found.');
    eventBus.emit('feeds', { feedId: id });
    eventBus.emit('topics');
    return { feed };
  });

  app.delete('/api/feeds/:id', async (request, reply) => {
    const id = parseId((request.params as Record<string, unknown>).id);
    if (!repo.deleteFeed(db, id)) throw new AppError('feed_not_found', 404, 'Feed not found.');
    eventBus.emit('feeds', { deleted: id });
    eventBus.emit('topics');
    return reply.status(204).send();
  });

  // ---------- Topics ----------

  app.get('/api/topics', async () => ({ topics: repo.listTopics(db) }));

  app.post('/api/topics', async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const topics = repo.createTopic(db, body.name, body.color);
    if (!topics) throw new AppError('invalid_topic', 400, 'Please provide a topic name.');
    eventBus.emit('topics');
    return reply.status(201).send({ topics });
  });

  app.patch('/api/topics/:name', async (request) => {
    const name = String((request.params as Record<string, unknown>).name ?? '');
    const body = (request.body ?? {}) as Record<string, unknown>;
    if (body.newName !== undefined && !repo.normalizeCategory(body.newName)) {
      throw new AppError('invalid_topic', 400, 'Please provide a topic name.');
    }
    const topics = repo.updateTopic(db, name, { newName: body.newName, color: body.color });
    if (!topics) throw new AppError('topic_not_found', 404, 'Topic not found.');
    eventBus.emit('topics');
    eventBus.emit('feeds');
    return { topics };
  });

  app.delete('/api/topics/:name', async (request) => {
    const name = String((request.params as Record<string, unknown>).name ?? '');
    if (!repo.deleteTopic(db, name)) throw new AppError('topic_not_found', 404, 'Topic not found.');
    eventBus.emit('topics');
    eventBus.emit('feeds');
    return { topics: repo.listTopics(db) };
  });

  app.post('/api/feeds/sync', async (request) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const feedId = optionalId(body.feedId, 'feedId');
    if (feedId !== undefined) return feedService.syncFeed(feedId);
    return feedService.syncAll(body.type === undefined ? undefined : parseType(body.type));
  });

  app.get('/api/feeds/opml', async (request, reply) => {
    const q = request.query as Record<string, unknown>;
    const type = parseType(q.type);
    const feeds = repo.listFeeds(db, type);
    const xml = buildOpml(type, feeds);
    const date = new Date().toISOString().slice(0, 10);
    const filename = `tallydeck-${type}-${date}.opml`;
    return reply
      .header('Content-Type', 'text/x-opml; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="${filename}"`)
      .send(xml);
  });

  app.post('/api/feeds/opml', { bodyLimit: IMPORT_BODY_LIMIT }, async (request) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const type = parseType(body.type);
    if (typeof body.opml !== 'string' || !body.opml.trim()) {
      throw new AppError('invalid_opml', 400, 'Please provide a valid OPML file.');
    }
    return feedService.importOpml(type, body.opml);
  });

  app.get('/api/items', async (request) => {
    const q = request.query as Record<string, unknown>;
    const filter = parseItemFilter(q);
    // Throttle auto-archive on GET so /api/items stays a pure read-only SQLite query under normal load.
    const nowTs = Date.now();
    if (nowTs - lastAutoArchiveRunAt >= AUTO_ARCHIVE_THROTTLE_MS) {
      const serverSettings = repo.getServerSettings(db, options.pollIntervalMinutes ?? 15);
      if (serverSettings.autoArchiveEnabled) {
        repo.archiveOldUncompleted(db, serverSettings.autoArchiveDays, nowTs);
      }
      lastAutoArchiveRunAt = nowTs;
    }
    const inboxLimit = Math.min(Math.max(Number(q.inboxLimit) || 100, 1), 5000);
    const completedLimit = Math.min(Math.max(Number(q.completedLimit) || 100, 1), 5000);
    const completedDays = Math.min(Math.max(Number(q.completedDays) || 7, 1), 30);
    const completed = repo.listCompleted(db, filter, completedLimit, completedDays);
    return {
      uncompleted: repo.listUncompleted(db, filter, inboxLimit),
      completed: completed.items,
      completedTotal: completed.total,
      starred: repo.listStarred(db, filter.type),
      // Stats always cover the whole page type (all feeds), independent of the channel filter.
      stats: repo.getStats(db, { type: filter.type, hideShorts: filter.hideShorts }),
    };
  });

  app.patch('/api/items/:id', async (request) => {
    const id = parseId((request.params as Record<string, unknown>).id);
    const body = (request.body ?? {}) as Record<string, unknown>;
    const hasCompleted = typeof body.completed === 'boolean';
    const hasStarred = typeof body.starred === 'boolean';
    if (!hasCompleted && !hasStarred) {
      throw new AppError('bad_request', 400, 'Body must contain "completed" or "starred" boolean.');
    }
    let item: repo.ItemDto | null = null;
    if (hasStarred) {
      item = repo.setItemStarred(db, id, body.starred as boolean, Date.now(), defaultPollInterval);
    }
    if (hasCompleted) {
      item = repo.setItemCompleted(db, id, body.completed as boolean);
    }
    if (!item) throw new AppError('item_not_found', 404, 'Item not found.');
    eventBus.emit('items', { itemId: id, origin: clientId(request) });
    return { item };
  });

  app.post('/api/items/complete-all', async (request) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const filter = { ...parseItemFilter(body), search: optionalString(body.search) };
    // maxId 0 (nothing matched while counting) is valid and must not mean "no limit".
    const maxId = body.maxId === undefined || body.maxId === null ? undefined : Number(body.maxId);
    if (maxId !== undefined && (!Number.isInteger(maxId) || maxId < 0)) {
      throw new AppError('invalid_id', 400, 'Invalid maxId.');
    }
    const result = repo.completeAll(db, filter, maxId);
    if (result.updated > 0) eventBus.emit('items', { completed: result.updated, origin: clientId(request) });
    return result;
  });

  app.post('/api/items/complete-all/undo', { bodyLimit: IMPORT_BODY_LIMIT }, async (request) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const completedAt = Number(body.completedAt);
    if (!Array.isArray(body.ids) || !body.ids.every((id) => Number.isInteger(id)) || !Number.isInteger(completedAt)) {
      throw new AppError('bad_request', 400, 'Body must contain "ids" and "completedAt" from complete-all.');
    }
    const updated = repo.undoCompleteAll(db, body.ids as number[], completedAt);
    if (updated > 0) eventBus.emit('items', { reverted: updated, origin: clientId(request) });
    return { updated };
  });

  /** Exact number of unread items matching the filter, regardless of the inbox display limit. */
  app.get('/api/items/unread-count', async (request) => {
    const q = request.query as Record<string, unknown>;
    return repo.countUnread(db, { ...parseItemFilter(q), search: optionalString(q.search) });
  });

  // ---------- Twitch ----------

  app.get('/api/twitch/streams', async () => twitchService.getStreams());

  app.post('/api/twitch/channels', async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    if (typeof body.channel !== 'string' || !body.channel.trim()) {
      throw new AppError('invalid_twitch_channel', 400, 'Please enter a Twitch channel name or URL.');
    }
    const channel = await twitchService.addChannel(body.channel);
    return reply.status(201).send({ channel });
  });

  app.delete('/api/twitch/channels/:id', async (request, reply) => {
    const id = parseId((request.params as Record<string, unknown>).id);
    if (!twitchService.removeChannel(id)) {
      throw new AppError('twitch_channel_not_found', 404, 'Twitch channel not found.');
    }
    return reply.status(204).send();
  });

  app.post('/api/twitch/sync', async () => twitchService.refresh());

  app.get('/api/twitch/channels/export', async (_request, reply) => {
    const channels = repo.listTwitchChannels(db).map((ch) => ({
      login: ch.login,
      displayName: ch.displayName,
      avatarUrl: ch.avatarUrl,
    }));
    const date = new Date().toISOString().slice(0, 10);
    const filename = `tallydeck-twitch-${date}.json`;
    const payload = {
      app: 'tallydeck-twitch',
      version: 1,
      exportedAt: Date.now(),
      channels,
    };
    return reply
      .header('Content-Type', 'application/json; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="${filename}"`)
      .send(JSON.stringify(payload, null, 2));
  });

  app.post('/api/twitch/channels/import', async (request) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    if (typeof body.content !== 'string' || !body.content.trim()) {
      throw new AppError('invalid_twitch_import', 400, 'Please provide a valid Twitch channels file.');
    }
    return twitchService.importChannels(body.content);
  });

  // ---------- Anime (AniList) ----------

  app.get('/api/anime/schedule', async (request) => {
    const query = (request.query ?? {}) as Record<string, unknown>;
    return animeService.getSchedule(Number(query.start), Number(query.end), parseBool(query.force));
  });

  app.get('/api/anime/upcoming', async (request) => {
    const query = (request.query ?? {}) as Record<string, unknown>;
    return animeService.getUpcoming(parseBool(query.force));
  });

  app.post('/api/anime/translate', async (request) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const mediaId = parseId(body.mediaId, 'mediaId');
    const lang = body.lang === 'de' ? 'de' : body.lang === 'en' ? 'en' : null;
    if (!lang) {
      throw new AppError('bad_request', 400, 'Parameter "lang" must be "de" or "en".');
    }
    const text = typeof body.text === 'string' ? body.text : '';
    return animeService.translateDescription(mediaId, lang, text);
  });

  // ---------- Cinema (Wikidata + Cinemeta, or TMDB) ----------

  app.get('/api/cinema', async (request) => {
    const query = (request.query ?? {}) as Record<string, unknown>;
    const region = optionalString(query.region)?.toUpperCase() ?? null;
    if (region !== null && !/^[A-Z]{2}$/.test(region)) {
      throw new AppError('bad_request', 400, 'Parameter "region" must be a two-letter country code.');
    }
    return cinemaService.getMovies(region, parseBool(query.force));
  });

  app.get('/api/cinema/movies/:id', async (request) =>
    cinemaService.getMovie(String((request.params as Record<string, unknown>).id)),
  );

  app.get('/api/cinema/config', async () => cinemaService.getConfig());

  app.put('/api/cinema/tmdb-key', async (request) => {
    const { key } = (request.body ?? {}) as Record<string, unknown>;
    return cinemaService.setTmdbKey(typeof key === 'string' ? key : '');
  });

  app.delete('/api/cinema/tmdb-key', async () => cinemaService.removeTmdbKey());

  app.all('/api/*', async () => {
    throw new AppError('not_found', 404, 'Unknown API endpoint.');
  });

  // ---------- Frontend (single-page app) ----------

  if (options.staticDir && existsSync(join(options.staticDir, 'index.html'))) {
    await app.register(fastifyStatic, {
      root: options.staticDir,
      wildcard: false,
      setHeaders: (res, filePath) => {
        if (filePath.includes('/assets/') || filePath.includes('\\assets\\')) {
          res.header('Cache-Control', 'public, max-age=31536000, immutable');
        } else if (filePath.endsWith('index.html')) {
          res.header('Cache-Control', 'no-cache');
        } else {
          res.header('Cache-Control', 'public, max-age=3600');
        }
      },
    });
    app.setNotFoundHandler((request, reply) => {
      if (request.method !== 'GET' || request.url.startsWith('/api/')) {
        return reply.status(404).send({ error: 'not_found', message: 'Not found.' });
      }
      reply.header('Cache-Control', 'no-cache');
      return reply.type('text/html').sendFile('index.html');
    });
  } else {
    app.get('/', async () => ({
      name: 'TallyDeck API',
      message: 'Frontend not built. Run "npm run build" or use "npm run dev" (Vite on :5173).',
    }));
  }

  return app;
}
