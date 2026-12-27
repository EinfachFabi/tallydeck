import type { DatabaseSync, FeedType } from './db.ts';
import {
  defaultFetchResource,
  defaultFetchText,
  HttpFetchError,
  type FetchResource,
  type FetchText,
} from './http.ts';
import { parseFeedXml } from './feedParser.ts';
import { resolveRssFeed, resolveYouTubeFeed } from './resolvers.ts';
import { parseOpml } from './opml.ts';
import { AppError, errorMessage } from './errors.ts';
import * as repo from './repository.ts';
import type { EventBus } from './events.ts';

export interface OpmlImportResult {
  imported: number;
  skipped: number;
  failed: number;
  errors: { url: string; error: string }[];
}

export interface SyncResult {
  added: number;
  feeds: number;
  notModified?: number;
  errors: { feedId: number; title: string; error: string }[];
  finishedAt: number;
}

export interface Logger {
  info: (msg: string) => void;
  warn: (msg: string) => void;
}

export interface FeedServiceOptions {
  fetchResource?: FetchResource;
  eventBus?: EventBus;
  now?: () => number;
  random?: () => number;
  /** How often the due-queue dispatcher checks SQLite for due feeds (ms). */
  dispatchTickMs?: number;
  /** Allow feeds on private/loopback addresses (applies to the default HTTP client only). */
  allowPrivateFeeds?: boolean;
}

const SYNC_CONCURRENCY = 4;
const PER_HOST_CONCURRENCY = 2;
const DISPATCH_TICK_MS = 15_000;
const MIN_BACKOFF_MS = 60_000;
const MAX_BACKOFF_MS = 6 * 60 * 60 * 1000;
const MAX_ADAPTIVE_INTERVAL_MS = 4 * 60 * 60 * 1000;

function extractHost(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return 'unknown';
  }
}

/**
 * Runs async work across items with both a global concurrency limit and a per-host concurrency cap,
 * preventing bursts against a single origin (e.g. YouTube) while keeping other hosts fast.
 */
async function mapWithHostConcurrency<T, R>(
  items: T[],
  globalLimit: number,
  perHostLimit: number,
  getHost: (item: T) => string,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  const pending = items.map((item, index) => ({ item, index, host: getHost(item) }));
  const inFlightByHost = new Map<string, number>();
  let active = 0;

  return new Promise<R[]>((resolve, reject) => {
    let failed = false;

    const pump = () => {
      if (failed) return;
      if (pending.length === 0 && active === 0) {
        resolve(results);
        return;
      }

      while (active < globalLimit && pending.length > 0) {
        const idx = pending.findIndex((p) => (inFlightByHost.get(p.host) ?? 0) < perHostLimit);
        if (idx === -1) break;
        const [task] = pending.splice(idx, 1);
        active += 1;
        inFlightByHost.set(task.host, (inFlightByHost.get(task.host) ?? 0) + 1);

        fn(task.item)
          .then((res) => {
            results[task.index] = res;
          })
          .catch((err) => {
            if (!failed) {
              failed = true;
              reject(err);
            }
          })
          .finally(() => {
            active -= 1;
            const prev = (inFlightByHost.get(task.host) ?? 1) - 1;
            if (prev <= 0) inFlightByHost.delete(task.host);
            else inFlightByHost.set(task.host, prev);
            pump();
          });
      }
    };

    pump();
  });
}

function wrapFetchTextAsResource(fetchText: FetchText): FetchResource {
  return async (url) => {
    const started = Date.now();
    const res = await fetchText(url);
    return {
      status: 200,
      notModified: false,
      text: res.text,
      finalUrl: res.finalUrl || url,
      contentType: res.contentType,
      etag: null,
      lastModified: null,
      cacheMaxAgeSec: null,
      retryAfterMs: null,
      permanentRedirectUrl: null,
      headers: {},
      bytesIn: Buffer.byteLength(res.text, 'utf8'),
      durationMs: Date.now() - started,
    };
  };
}

/** Computes full-jitter exponential backoff (AWS formula) capped at MAX_BACKOFF_MS. */
export function computeBackoffMs(
  failureCount: number,
  baseIntervalMs: number,
  retryAfterMs: number | null,
  random: () => number = Math.random,
): number {
  if (retryAfterMs !== null && retryAfterMs >= 0) {
    return Math.max(MIN_BACKOFF_MS, Math.min(retryAfterMs, MAX_BACKOFF_MS));
  }
  const base = Math.max(baseIntervalMs, MIN_BACKOFF_MS);
  const exp = Math.min(MAX_BACKOFF_MS, base * 2 ** Math.min(Math.max(failureCount - 1, 0), 8));
  // Full jitter bounded below by MIN_BACKOFF_MS so broken feeds never tight-loop.
  return Math.round(MIN_BACKOFF_MS + random() * Math.max(0, exp - MIN_BACKOFF_MS));
}

/** Computes the next due timestamp for a feed using base cadence, publisher hints, adaptive slowdown, and ±10% jitter. */
export function computeNextFetchDelayMs(params: {
  baseIntervalMs: number;
  added: number;
  notModified: boolean;
  cacheMaxAgeSec: number | null;
  ttlMinutes: number | null;
  avgPublishIntervalMs: number | null;
  random?: () => number;
}): number {
  const { baseIntervalMs, added, notModified, cacheMaxAgeSec, ttlMinutes, avgPublishIntervalMs } = params;
  if (baseIntervalMs <= 0) return 60 * 60_000;

  let delay = baseIntervalMs;

  // Respect Cache-Control max-age and RSS <ttl> / <sy:updatePeriod> when longer than base interval.
  const maxAllowed = Math.min(Math.max(baseIntervalMs * 4, 60 * 60_000), MAX_ADAPTIVE_INTERVAL_MS);
  if (cacheMaxAgeSec && cacheMaxAgeSec * 1000 > delay) {
    delay = Math.min(cacheMaxAgeSec * 1000, maxAllowed);
  }
  if (ttlMinutes && ttlMinutes * 60_000 > delay) {
    delay = Math.min(ttlMinutes * 60_000, maxAllowed);
  }

  // Adaptive polling: if no new items arrived and the feed publishes infrequently (median gap > 24h),
  // gently slow down polling up to 4x (capped at 4h); reset immediately when new items arrive.
  if (added === 0 && avgPublishIntervalMs !== null && avgPublishIntervalMs > 24 * 60 * 60 * 1000) {
    const adaptive = Math.min(baseIntervalMs * (notModified ? 3 : 2), maxAllowed);
    delay = Math.max(delay, adaptive);
  } else if (added > 0) {
    delay = baseIntervalMs;
  }

  // Desynchronize feeds with ±10% jitter so they don't thundering-herd in lockstep.
  const rand = params.random ?? Math.random;
  const jitterFactor = 0.9 + rand() * 0.2;
  return Math.max(60_000, Math.round(delay * jitterFactor));
}

export function createFeedService(
  db: DatabaseSync,
  fetchText: FetchText = defaultFetchText,
  logger?: Logger,
  options: FeedServiceOptions = {},
) {
  const fetchResource: FetchResource =
    options.fetchResource ??
    (fetchText === defaultFetchText
      ? (url, opts) => defaultFetchResource(url, { allowPrivateNetwork: options.allowPrivateFeeds ?? false, ...opts })
      : wrapFetchTextAsResource(fetchText));
  const resolverFetchText: FetchText =
    fetchText === defaultFetchText
      ? async (url) => {
          const r = await fetchResource(url);
          return { text: r.text, finalUrl: r.finalUrl, contentType: r.contentType };
        }
      : fetchText;

  const eventBus = options.eventBus;
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  const dispatchTickMs = options.dispatchTickMs ?? DISPATCH_TICK_MS;

  let lastSyncAt: number | null = null;
  let running: Promise<SyncResult> | null = null;
  /** What the running sync covers: every feed, one feed type, or only the currently due feeds. */
  let runningScope: 'all' | 'due' | FeedType = 'due';
  /** Manual syncs waiting for the running one, keyed by requested scope. */
  const queued = new Map<'all' | FeedType, Promise<SyncResult>>();
  let schedulerTimer: ReturnType<typeof setInterval> | null = null;
  let startupTimer: ReturnType<typeof setTimeout> | null = null;
  let schedulerActive = false;
  let currentPollIntervalMinutes: repo.PollIntervalMinutes = repo.getServerSettings(db).pollIntervalMinutes;

  function baseIntervalMs(): number {
    return currentPollIntervalMinutes > 0 ? currentPollIntervalMinutes * 60_000 : 15 * 60_000;
  }

  function applyAutoArchive(): number {
    const settings = repo.getServerSettings(db);
    if (!settings.autoArchiveEnabled) return 0;
    const archived = repo.archiveOldUncompleted(db, settings.autoArchiveDays, now());
    if (archived > 0) {
      logger?.info(`Auto-archived ${archived} unread items older than ${settings.autoArchiveDays} days`);
    }
    return archived;
  }

  async function fetchFeedInitial(feedUrl: string, type: FeedType) {
    const res = await fetchResource(feedUrl);
    repo.recordFetchTelemetry(db, {
      service: type,
      host: extractHost(res.finalUrl || feedUrl),
      url: res.finalUrl || feedUrl,
      status: res.status,
      notModified: false,
      bytesIn: res.bytesIn,
      durationMs: res.durationMs,
      createdAt: now(),
    });
    const parsed = await parseFeedXml(res.text, type, res.finalUrl || feedUrl);
    return { res, parsed };
  }

  /** Adds a YouTube channel or RSS feed, loads its current items and returns the new feed. */
  async function addFeed(
    type: FeedType,
    input: string,
    category?: string | null,
  ): Promise<{ feed: repo.FeedDto; added: number }> {
    let feedUrl: string;
    let sourceUrl: string;
    let channelId: string | null = null;
    let iconUrl: string | null = null;
    let fallbackTitle: string | null = null;
    let parsed;
    let etag: string | null = null;
    let lastModified: string | null = null;
    let cacheMaxAgeSec: number | null = null;
    let httpStatus = 200;

    if (type === 'youtube') {
      const resolved = await resolveYouTubeFeed(input, resolverFetchText);
      feedUrl = resolved.feedUrl;
      sourceUrl = resolved.sourceUrl;
      channelId = resolved.channelId;
      iconUrl = resolved.iconUrl;
      fallbackTitle = resolved.pageTitle;
      if (repo.findFeedByUrl(db, type, feedUrl)) {
        throw new AppError('feed_exists', 409, 'This channel has already been added.');
      }
      const initial = await fetchFeedInitial(feedUrl, type);
      parsed = initial.parsed;
      etag = initial.res.etag;
      lastModified = initial.res.lastModified;
      cacheMaxAgeSec = initial.res.cacheMaxAgeSec;
      httpStatus = initial.res.status;
    } else {
      const resolved = await resolveRssFeed(input, resolverFetchText);
      feedUrl = resolved.feedUrl;
      sourceUrl = resolved.sourceUrl;
      if (repo.findFeedByUrl(db, type, feedUrl)) {
        throw new AppError('feed_exists', 409, 'This feed has already been added.');
      }
      parsed = await parseFeedXml(resolved.xml, type, feedUrl);
      iconUrl = parsed.iconUrl;
    }

    const siteUrl =
      type === 'youtube' && (channelId ?? parsed.channelId)
        ? `https://www.youtube.com/channel/${channelId ?? parsed.channelId}`
        : parsed.siteUrl;

    let title = parsed.title ?? fallbackTitle;
    if (!title) {
      try {
        title = new URL(siteUrl ?? feedUrl).hostname.replace(/^www\./, '');
      } catch {
        title = feedUrl;
      }
    }

    const ts = now();
    const feedId = repo.insertFeed(
      db,
      {
        type,
        title,
        feedUrl,
        sourceUrl,
        siteUrl,
        channelId: channelId ?? parsed.channelId,
        iconUrl,
        category,
      },
      ts,
    );
    const added = repo.insertItems(db, feedId, parsed.items, ts);
    const avgPub = repo.estimateFeedPublishIntervalMs(db, feedId);
    const nextDelay = computeNextFetchDelayMs({
      baseIntervalMs: baseIntervalMs(),
      added,
      notModified: false,
      cacheMaxAgeSec,
      ttlMinutes: parsed.ttlMinutes ?? null,
      avgPublishIntervalMs: avgPub,
      random,
    });
    repo.updateFeedSyncSuccess(db, feedId, {
      httpStatus,
      etag,
      lastModified,
      nextFetchAt: ts + nextDelay,
      avgPublishIntervalMs: avgPub,
      cacheControlMaxAge: cacheMaxAgeSec,
      now: ts,
    });
    applyAutoArchive();
    logger?.info(`Added ${type} feed "${title}" with ${added} items`);
    eventBus?.emit('feeds', { feedId, added });

    const feed = repo.listFeeds(db, type).find((f) => f.id === feedId) ?? repo.getFeed(db, feedId)!;
    return { feed, added };
  }

  async function syncOne(
    feed: repo.FeedDto,
    manual = false,
  ): Promise<{ added: number; notModified: boolean; error: string | null }> {
    const startedAt = now();
    const host = extractHost(feed.feedUrl);
    try {
      const res = await fetchResource(feed.feedUrl, {
        etag: feed.etag ?? null,
        lastModified: feed.lastModified ?? null,
      });

      const ts = now();
      repo.recordFetchTelemetry(db, {
        service: feed.type,
        host: extractHost(res.finalUrl || feed.feedUrl),
        url: res.finalUrl || feed.feedUrl,
        status: res.status,
        notModified: res.notModified,
        bytesIn: res.bytesIn,
        durationMs: res.durationMs,
        createdAt: ts,
      });

      if (res.notModified) {
        const nextDelay = computeNextFetchDelayMs({
          baseIntervalMs: baseIntervalMs(),
          added: 0,
          notModified: true,
          cacheMaxAgeSec: res.cacheMaxAgeSec ?? feed.cacheControlMaxAge ?? null,
          ttlMinutes: null,
          avgPublishIntervalMs: feed.avgPublishIntervalMs ?? null,
          random,
        });
        repo.updateFeedSyncSuccess(db, feed.id, {
          httpStatus: 304,
          etag: res.etag ?? feed.etag ?? null,
          lastModified: res.lastModified ?? feed.lastModified ?? null,
          nextFetchAt: ts + nextDelay,
          cacheControlMaxAge: res.cacheMaxAgeSec ?? feed.cacheControlMaxAge ?? null,
          permanentRedirectUrl: res.permanentRedirectUrl,
          now: ts,
        });
        return { added: 0, notModified: true, error: null };
      }

      const parsed = await parseFeedXml(res.text, feed.type, res.finalUrl || feed.feedUrl);
      const added = repo.insertItems(db, feed.id, parsed.items, ts);
      const avgPub = repo.estimateFeedPublishIntervalMs(db, feed.id);
      const nextDelay = computeNextFetchDelayMs({
        baseIntervalMs: baseIntervalMs(),
        added,
        notModified: false,
        cacheMaxAgeSec: res.cacheMaxAgeSec,
        ttlMinutes: parsed.ttlMinutes ?? null,
        avgPublishIntervalMs: avgPub,
        random,
      });

      repo.updateFeedSyncSuccess(db, feed.id, {
        httpStatus: res.status,
        etag: res.etag,
        lastModified: res.lastModified,
        nextFetchAt: ts + nextDelay,
        avgPublishIntervalMs: avgPub,
        cacheControlMaxAge: res.cacheMaxAgeSec,
        permanentRedirectUrl: res.permanentRedirectUrl,
        iconUrl: feed.iconUrl ? null : parsed.iconUrl,
        siteUrl: feed.siteUrl ? null : parsed.siteUrl,
        now: ts,
      });
      return { added, notModified: false, error: null };
    } catch (err) {
      const ts = now();
      const message = errorMessage(err);
      const httpErr = err instanceof HttpFetchError ? err : null;
      const httpStatus = httpErr?.httpStatus ?? null;
      const retryAfterMs = httpErr?.retryAfterMs ?? null;
      const isGone = httpErr?.isGone ?? false;

      repo.recordFetchTelemetry(db, {
        service: feed.type,
        host,
        url: feed.feedUrl,
        status: httpStatus,
        notModified: false,
        bytesIn: httpErr?.bytesIn ?? 0,
        durationMs: httpErr?.durationMs ?? Math.max(0, ts - startedAt),
        error: message,
        createdAt: ts,
      });

      const nextFailures = (feed.failureCount ?? 0) + 1;
      if (isGone) {
        // RFC 9110 §15.5.11: 410 Gone -> permanently pause background polling (manual retry still allowed).
        repo.updateFeedSyncFailure(db, feed.id, {
          error: `${message} (paused: 410 Gone)`,
          httpStatus: 410,
          failureCount: nextFailures,
          backoffUntil: null,
          nextFetchAt: null,
          pausedReason: 'gone_410',
          now: ts,
        });
      } else {
        const backoff = computeBackoffMs(nextFailures, baseIntervalMs(), retryAfterMs, random);
        repo.updateFeedSyncFailure(db, feed.id, {
          error: message,
          httpStatus,
          failureCount: nextFailures,
          backoffUntil: ts + backoff,
          nextFetchAt: ts + backoff,
          pausedReason: manual ? null : feed.pausedReason ?? null,
          now: ts,
        });
      }

      logger?.warn(`Sync failed for "${feed.title}": ${message}`);
      return { added: 0, notModified: false, error: message };
    }
  }

  async function runSync(feeds: repo.FeedDto[], manual = false): Promise<SyncResult> {
    const results = await mapWithHostConcurrency(
      feeds,
      SYNC_CONCURRENCY,
      PER_HOST_CONCURRENCY,
      (f) => extractHost(f.feedUrl),
      (f) => syncOne(f, manual),
    );
    const result: SyncResult = {
      added: 0,
      feeds: feeds.length,
      notModified: 0,
      errors: [],
      finishedAt: now(),
    };
    results.forEach((r, i) => {
      result.added += r.added;
      if (r.notModified) result.notModified = (result.notModified ?? 0) + 1;
      if (r.error) result.errors.push({ feedId: feeds[i].id, title: feeds[i].title, error: r.error });
    });
    applyAutoArchive();
    return result;
  }

  /**
   * Syncs all feeds (optionally of one type). Joins the running sync if that already covers the
   * request; otherwise the request runs right after it (identical waiting requests are merged).
   */
  async function syncAll(type?: FeedType): Promise<SyncResult> {
    const scope = type ?? 'all';
    if (running) {
      if (runningScope === 'all' || runningScope === scope) return running;
      const waiting = queued.get(scope);
      if (waiting) return waiting;
      const next = running
        .catch(() => undefined)
        .then(() => {
          queued.delete(scope);
          return syncAll(type);
        });
      queued.set(scope, next);
      return next;
    }
    runningScope = scope;
    running = (async () => {
      try {
        const result = await runSync(repo.getAllFeeds(db, type), true);
        lastSyncAt = result.finishedAt;
        if (result.feeds > 0) {
          logger?.info(
            `Synced ${result.feeds} feeds (${result.notModified ?? 0} unchanged/304), ${result.added} new items, ${result.errors.length} errors`,
          );
          eventBus?.emit('feeds', { added: result.added, feeds: result.feeds });
        }
        return result;
      } finally {
        running = null;
      }
    })();
    return running;
  }

  /** Background scheduler tick: fetches only feeds whose next_fetch_at and backoff_until are due. */
  async function syncDue(): Promise<SyncResult> {
    if (running) return running;
    const due = repo.listDueFeeds(db, now());
    if (due.length === 0) {
      return { added: 0, feeds: 0, notModified: 0, errors: [], finishedAt: now() };
    }
    runningScope = 'due';
    running = (async () => {
      try {
        const result = await runSync(due, false);
        lastSyncAt = result.finishedAt;
        logger?.info(
          `Synced ${result.feeds} due feeds (${result.notModified ?? 0} unchanged/304), ${result.added} new items, ${result.errors.length} errors`,
        );
        if (result.added > 0 || result.errors.length > 0) {
          eventBus?.emit('feeds', { added: result.added, feeds: result.feeds });
        }
        return result;
      } finally {
        running = null;
      }
    })();
    return running;
  }

  async function syncFeed(feedId: number): Promise<SyncResult> {
    const feed = repo.getFeed(db, feedId);
    if (!feed) throw new AppError('feed_not_found', 404, 'Feed not found.');
    const result = await runSync([feed], true);
    lastSyncAt = result.finishedAt;
    eventBus?.emit('feeds', { feedId, added: result.added });
    return result;
  }

  async function importOpml(type: FeedType, opmlXml: string): Promise<OpmlImportResult> {
    const entries = parseOpml(opmlXml);
    if (entries.length === 0) {
      throw new AppError('invalid_opml', 400, 'No feeds found in the OPML file.');
    }

    let imported = 0;
    let skipped = 0;
    let failed = 0;
    const errors: { url: string; error: string }[] = [];

    for (const entry of entries) {
      const candidateUrl = entry.url.trim();
      if (!candidateUrl) continue;

      if (repo.findFeedByUrl(db, type, candidateUrl)) {
        skipped += 1;
        continue;
      }

      try {
        await addFeed(type, candidateUrl, entry.category);
        imported += 1;
      } catch (err) {
        if (err instanceof AppError && err.code === 'feed_exists') {
          skipped += 1;
          continue;
        }
        const isYouTubeXml =
          type === 'youtube' &&
          /^https?:\/\/(www\.)?youtube\.com\/feeds\/videos\.xml\?(channel_id|playlist_id)=/i.test(candidateUrl);
        const isHttpUrl = /^https?:\/\//i.test(candidateUrl);
        if ((type === 'rss' && isHttpUrl) || isYouTubeXml) {
          if (repo.findFeedByUrl(db, type, candidateUrl)) {
            skipped += 1;
            continue;
          }
          const chMatch = candidateUrl.match(/[?&]channel_id=(UC[\w-]{22})/);
          const fallbackTitle =
            entry.title ||
            (() => {
              try {
                return new URL(entry.siteUrl ?? candidateUrl).hostname.replace(/^www\./, '');
              } catch {
                return candidateUrl;
              }
            })();
          const feedId = repo.insertFeed(db, {
            type,
            title: fallbackTitle,
            feedUrl: candidateUrl,
            sourceUrl: entry.siteUrl ?? candidateUrl,
            siteUrl:
              entry.siteUrl ??
              (chMatch ? `https://www.youtube.com/channel/${chMatch[1]}` : null),
            channelId: chMatch ? chMatch[1] : null,
            iconUrl: null,
            category: entry.category,
          });
          repo.updateFeedFetchState(db, feedId, errorMessage(err));
          imported += 1;
        } else {
          failed += 1;
          errors.push({ url: candidateUrl, error: errorMessage(err) });
        }
      }
    }

    if (imported > 0) eventBus?.emit('feeds', { imported });
    return { imported, skipped, failed, errors };
  }

  function clearSchedulerTimers(): void {
    if (startupTimer) {
      clearTimeout(startupTimer);
      startupTimer = null;
    }
    if (schedulerTimer) {
      clearInterval(schedulerTimer);
      schedulerTimer = null;
    }
  }

  function scheduleDispatcher(intervalMinutes: number, runInitial = false): void {
    clearSchedulerTimers();
    currentPollIntervalMinutes = repo.normalizePollInterval(intervalMinutes, 15);
    if (!schedulerActive || currentPollIntervalMinutes <= 0) return;

    const tick = () => {
      syncDue().catch((err) => logger?.warn(`Scheduled sync failed: ${errorMessage(err)}`));
    };
    if (runInitial) {
      startupTimer = setTimeout(tick, 3_000);
      startupTimer.unref?.();
    }
    schedulerTimer = setInterval(tick, dispatchTickMs);
    schedulerTimer.unref?.();
  }

  function startScheduler(initialIntervalMinutes?: number): () => void {
    schedulerActive = true;
    const saved = repo.getServerSettings(db, initialIntervalMinutes ?? 15);
    scheduleDispatcher(saved.pollIntervalMinutes, true);
    return () => {
      schedulerActive = false;
      clearSchedulerTimers();
    };
  }

  function setPollInterval(intervalMinutes: repo.PollIntervalMinutes): void {
    currentPollIntervalMinutes = intervalMinutes;
    if (intervalMinutes > 0) {
      repo.rescheduleActiveFeeds(db, intervalMinutes * 60_000, now());
    }
    if (schedulerActive) {
      scheduleDispatcher(intervalMinutes, false);
      logger?.info(
        intervalMinutes > 0
          ? `Background sync interval updated to every ${intervalMinutes} minutes`
          : 'Background sync disabled (Off)',
      );
    }
  }

  return {
    addFeed,
    importOpml,
    syncAll,
    syncDue,
    syncFeed,
    startScheduler,
    setPollInterval,
    applyAutoArchive,
    getSyncState: () => ({
      lastSyncAt,
      syncing: running !== null,
      pollIntervalMinutes: currentPollIntervalMinutes,
    }),
  };
}

export type FeedService = ReturnType<typeof createFeedService>;
