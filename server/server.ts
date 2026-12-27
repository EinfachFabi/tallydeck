import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { config } from './config.ts';
import { openDatabase } from './db.ts';
import { createEventBus } from './events.ts';
import { createFeedService } from './feedService.ts';
import { createTwitchService } from './twitchService.ts';
import { createAnimeService } from './animeService.ts';
import { createCinemaService } from './cinemaService.ts';
import * as repo from './repository.ts';
import { defaultFetchText } from './http.ts';
import { buildApp } from './app.ts';
import { createVersionService } from './versionService.ts';

const here = dirname(fileURLToPath(import.meta.url));

/** Compiled: dist/server/server.js -> dist/public. Dev (node server/server.ts) -> ../dist/public. */
function findStaticDir(): string | undefined {
  const candidates = config.staticDir ? [config.staticDir] : [resolve(here, '../public'), resolve(here, '../dist/public')];
  return candidates.find((dir) => existsSync(resolve(dir, 'index.html')));
}

async function main() {
  const db = openDatabase(config.dbPath);
  const eventBus = createEventBus();

  let app: FastifyInstance | undefined;
  const logger = {
    info: (msg: string) => app?.log.info(msg),
    warn: (msg: string) => app?.log.warn(msg),
  };
  const feedService = createFeedService(db, defaultFetchText, logger, {
    eventBus,
    allowPrivateFeeds: config.allowPrivateFeeds,
  });
  const twitchService = createTwitchService(db, {
    clientId: config.twitchClientId,
    clientSecret: config.twitchClientSecret,
    defaultPollIntervalMinutes: config.twitchPollIntervalMinutes,
    logger,
    eventBus,
  });
  const initialAnimeInterval = repo.getServerSettings(
    db,
    config.pollIntervalMinutes,
    config.twitchPollIntervalMinutes,
    config.animePollIntervalMinutes,
  ).animePollIntervalMinutes;
  const animeService = createAnimeService({
    db,
    defaultPollIntervalMinutes: initialAnimeInterval,
    libreTranslateUrl: config.libreTranslateUrl,
    logger,
    eventBus,
  });

  const cinemaService = createCinemaService({ db, tmdbApiKey: config.tmdbApiKey, logger, eventBus });

  app = await buildApp({
    db,
    feedService,
    twitchService,
    animeService,
    cinemaService,
    eventBus,
    staticDir: findStaticDir(),
    pollIntervalMinutes: config.pollIntervalMinutes,
    twitchPollIntervalMinutes: config.twitchPollIntervalMinutes,
    animePollIntervalMinutes: config.animePollIntervalMinutes,
    logger: true,
    authPassword: config.authPassword,
    versionService: createVersionService({
      current: config.appVersion,
      repo: config.updateRepo,
      enabled: config.updateCheck,
      db,
    }),
  });

  await app.listen({ port: config.port, host: config.host });
  app.log.info(`TallyDeck v${config.appVersion} running on http://localhost:${config.port} (db: ${config.dbPath})`);

  app.log.info(config.authPassword ? 'Login enabled (AUTH_PASSWORD is set)' : 'Login disabled (set AUTH_PASSWORD to require a password)');
  if (config.allowPrivateFeeds) app.log.info('Feeds from private network addresses are allowed (ALLOW_PRIVATE_FEEDS)');

  const stopScheduler = feedService.startScheduler(config.pollIntervalMinutes);
  const stopTwitchScheduler = twitchService.startScheduler(config.twitchPollIntervalMinutes);
  const stopAnimeScheduler = animeService.startScheduler(initialAnimeInterval);
  const stopCinemaScheduler = cinemaService.startScheduler();
  const activePoll = feedService.getSyncState().pollIntervalMinutes;
  const twitchState = twitchService.getSyncState();
  const animeState = animeService.getSyncState();
  app.log.info(
    activePoll > 0 ? `Background sync every ${activePoll} minutes (adaptive per-feed queue)` : 'Background sync disabled (Off)',
  );
  app.log.info(
    `Twitch background sync (${twitchState.mode.toUpperCase()}) every ${twitchState.twitchPollIntervalMinutes} minutes`,
  );
  app.log.info(`Anime cache & sync every ${animeState.animePollIntervalMinutes} minutes`);

  const shutdown = async () => {
    stopScheduler();
    stopTwitchScheduler();
    stopAnimeScheduler();
    stopCinemaScheduler();
    await app?.close();
    db.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
