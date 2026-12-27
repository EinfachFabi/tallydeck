import type { DatabaseSync, FeedType } from '../db.ts';
import { normalizeCategory, num, str, type Row } from './shared.ts';

export interface FeedDto {
  id: number;
  type: FeedType;
  title: string;
  feedUrl: string;
  sourceUrl: string | null;
  siteUrl: string | null;
  channelId: string | null;
  iconUrl: string | null;
  category: string | null;
  lastFetchedAt: number | null;
  lastError: string | null;
  etag?: string | null;
  lastModified?: string | null;
  httpStatus?: number | null;
  nextFetchAt?: number | null;
  failureCount?: number;
  backoffUntil?: number | null;
  pausedReason?: string | null;
  avgPublishIntervalMs?: number | null;
  cacheControlMaxAge?: number | null;
  createdAt: number;
  unreadCount: number;
  totalCount: number;
}

export interface NewFeed {
  type: FeedType;
  title: string;
  feedUrl: string;
  sourceUrl: string | null;
  siteUrl: string | null;
  channelId: string | null;
  iconUrl: string | null;
  category?: string | null;
}

function toFeedDto(row: Row): FeedDto {
  return {
    id: Number(row.id),
    type: row.type as FeedType,
    title: String(row.title),
    feedUrl: String(row.feed_url),
    sourceUrl: str(row.source_url),
    siteUrl: str(row.site_url),
    channelId: str(row.channel_id),
    iconUrl: str(row.icon_url),
    category: str(row.category),
    lastFetchedAt: num(row.last_fetched_at),
    lastError: str(row.last_error),
    etag: str(row.etag),
    lastModified: str(row.last_modified),
    httpStatus: num(row.http_status),
    nextFetchAt: num(row.next_fetch_at),
    failureCount: Number(row.failure_count ?? 0),
    backoffUntil: num(row.backoff_until),
    pausedReason: str(row.paused_reason),
    avgPublishIntervalMs: num(row.avg_publish_interval_ms),
    cacheControlMaxAge: num(row.cache_control_max_age),
    createdAt: Number(row.created_at),
    unreadCount: Number(row.unread_count ?? 0),
    totalCount: Number(row.total_count ?? 0),
  };
}

export function listFeeds(db: DatabaseSync, type: FeedType, hideShorts = false): FeedDto[] {
  const shortsFilter = hideShorts ? 'AND i.is_short = 0' : '';
  const rows = db
    .prepare(
      `SELECT f.*,
              COALESCE(SUM(CASE WHEN i.is_completed = 0 AND i.is_starred = 0 ${shortsFilter} THEN 1 ELSE 0 END), 0) AS unread_count,
              COUNT(i.id) AS total_count
         FROM feeds f
         LEFT JOIN items i ON i.feed_id = f.id
        WHERE f.type = ?
        GROUP BY f.id
        ORDER BY COALESCE(f.category, 'zzzz') COLLATE NOCASE ASC, f.title COLLATE NOCASE ASC`,
    )
    .all(type) as Row[];
  return rows.map(toFeedDto);
}

export function getFeed(db: DatabaseSync, id: number): FeedDto | null {
  const row = db.prepare('SELECT * FROM feeds WHERE id = ?').get(id) as Row | undefined;
  return row ? toFeedDto(row) : null;
}

export function getAllFeeds(db: DatabaseSync, type?: FeedType): FeedDto[] {
  const rows = (
    type
      ? db.prepare('SELECT * FROM feeds WHERE type = ?').all(type)
      : db.prepare('SELECT * FROM feeds').all()
  ) as Row[];
  return rows.map(toFeedDto);
}

export function findFeedByUrl(db: DatabaseSync, type: FeedType, feedUrl: string): FeedDto | null {
  const row = db
    .prepare('SELECT * FROM feeds WHERE type = ? AND feed_url = ?')
    .get(type, feedUrl) as Row | undefined;
  return row ? toFeedDto(row) : null;
}

export function insertFeed(db: DatabaseSync, feed: NewFeed, now = Date.now()): number {
  const result = db
    .prepare(
      `INSERT INTO feeds (type, title, feed_url, source_url, site_url, channel_id, icon_url, category, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      feed.type,
      feed.title,
      feed.feedUrl,
      feed.sourceUrl,
      feed.siteUrl,
      feed.channelId,
      feed.iconUrl,
      normalizeCategory(feed.category),
      now,
    );
  return Number(result.lastInsertRowid);
}

export function updateFeedCategory(db: DatabaseSync, id: number, category: string | null): FeedDto | null {
  const existing = getFeed(db, id);
  if (!existing) return null;
  db.prepare('UPDATE feeds SET category = ? WHERE id = ?').run(normalizeCategory(category), id);
  return listFeeds(db, existing.type).find((f) => f.id === id) ?? getFeed(db, id);
}

export function deleteFeed(db: DatabaseSync, id: number): boolean {
  const result = db.prepare('DELETE FROM feeds WHERE id = ?').run(id);
  return Number(result.changes) > 0;
}

export function updateFeedFetchState(db: DatabaseSync, id: number, error: string | null, now = Date.now()): void {
  db.prepare('UPDATE feeds SET last_fetched_at = ?, last_error = ? WHERE id = ?').run(now, error, id);
}

export interface FeedSyncSuccessPatch {
  httpStatus: number;
  etag?: string | null;
  lastModified?: string | null;
  nextFetchAt: number;
  avgPublishIntervalMs?: number | null;
  cacheControlMaxAge?: number | null;
  permanentRedirectUrl?: string | null;
  title?: string | null;
  iconUrl?: string | null;
  siteUrl?: string | null;
  now?: number;
}

/** Updates a feed after a successful (200 or 304) sync, including conditional HTTP headers and 301/308 URL rewrite. */
export function updateFeedSyncSuccess(db: DatabaseSync, id: number, patch: FeedSyncSuccessPatch): void {
  const now = patch.now ?? Date.now();
  db.prepare(
    `UPDATE feeds
        SET last_fetched_at         = ?,
            last_error              = NULL,
            http_status             = ?,
            etag                    = CASE WHEN ? IS NOT NULL THEN ? ELSE etag END,
            last_modified           = CASE WHEN ? IS NOT NULL THEN ? ELSE last_modified END,
            next_fetch_at           = ?,
            failure_count           = 0,
            backoff_until           = NULL,
            paused_reason           = NULL,
            avg_publish_interval_ms = COALESCE(?, avg_publish_interval_ms),
            cache_control_max_age   = ?,
            title                   = COALESCE(?, title),
            icon_url                = COALESCE(?, icon_url),
            site_url                = COALESCE(?, site_url)
      WHERE id = ?`,
  ).run(
    now,
    patch.httpStatus,
    patch.etag ?? null,
    patch.etag ?? null,
    patch.lastModified ?? null,
    patch.lastModified ?? null,
    patch.nextFetchAt,
    patch.avgPublishIntervalMs ?? null,
    patch.cacheControlMaxAge ?? null,
    patch.title ?? null,
    patch.iconUrl ?? null,
    patch.siteUrl ?? null,
    id,
  );

  // Persist 301/308 permanent redirect if it does not collide with another existing feed.
  if (patch.permanentRedirectUrl) {
    const existing = getFeed(db, id);
    if (existing && existing.feedUrl !== patch.permanentRedirectUrl) {
      const collision = findFeedByUrl(db, existing.type, patch.permanentRedirectUrl);
      if (!collision) {
        db.prepare('UPDATE feeds SET feed_url = ? WHERE id = ?').run(patch.permanentRedirectUrl, id);
      }
    }
  }
}

export interface FeedSyncFailurePatch {
  error: string;
  httpStatus?: number | null;
  failureCount: number;
  backoffUntil: number | null;
  nextFetchAt: number | null;
  pausedReason?: string | null;
  now?: number;
}

/** Updates a feed after a failed sync (records backoff, Retry-After, or 410 Gone auto-pause). */
export function updateFeedSyncFailure(db: DatabaseSync, id: number, patch: FeedSyncFailurePatch): void {
  const now = patch.now ?? Date.now();
  db.prepare(
    `UPDATE feeds
        SET last_fetched_at = ?,
            last_error      = ?,
            http_status     = COALESCE(?, http_status),
            failure_count   = ?,
            backoff_until   = ?,
            next_fetch_at   = ?,
            paused_reason   = ?
      WHERE id = ?`,
  ).run(
    now,
    patch.error,
    patch.httpStatus ?? null,
    patch.failureCount,
    patch.backoffUntil,
    patch.nextFetchAt,
    patch.pausedReason ?? null,
    id,
  );
}

/** Returns non-paused feeds whose next_fetch_at and backoff_until are due. */
export function listDueFeeds(db: DatabaseSync, now = Date.now()): FeedDto[] {
  const rows = db
    .prepare(
      `SELECT * FROM feeds
        WHERE paused_reason IS NULL
          AND (next_fetch_at IS NULL OR next_fetch_at <= ?)
          AND (backoff_until IS NULL OR backoff_until <= ?)
        ORDER BY COALESCE(next_fetch_at, 0) ASC, id ASC`,
    )
    .all(now, now) as Row[];
  return rows.map(toFeedDto);
}

/** Adjusts scheduled next_fetch_at when the user changes pollIntervalMinutes without triggering a thundering herd. */
export function rescheduleActiveFeeds(db: DatabaseSync, intervalMs: number, now = Date.now()): void {
  if (intervalMs <= 0) return;
  const ceiling = now + intervalMs;
  db.prepare(
    `UPDATE feeds
        SET next_fetch_at = ?
      WHERE paused_reason IS NULL
        AND (backoff_until IS NULL OR backoff_until <= ?)
        AND next_fetch_at > ?`,
  ).run(ceiling, now, ceiling);
}

/** Computes the median interval between recent published items for adaptive polling. */
export function estimateFeedPublishIntervalMs(db: DatabaseSync, feedId: number): number | null {
  const rows = db
    .prepare(
      `SELECT published_at FROM items
        WHERE feed_id = ? AND published_at IS NOT NULL
        ORDER BY published_at DESC
        LIMIT 12`,
    )
    .all(feedId) as Row[];
  if (rows.length < 2) return null;
  const gaps: number[] = [];
  for (let i = 0; i < rows.length - 1; i++) {
    const gap = Number(rows[i].published_at) - Number(rows[i + 1].published_at);
    if (gap > 0) gaps.push(gap);
  }
  if (gaps.length === 0) return null;
  gaps.sort((a, b) => a - b);
  return gaps[Math.floor(gaps.length / 2)];
}

export function updateFeedMeta(
  db: DatabaseSync,
  id: number,
  meta: { title?: string | null; iconUrl?: string | null; siteUrl?: string | null },
): void {
  db.prepare(
    `UPDATE feeds
        SET title    = COALESCE(?, title),
            icon_url = COALESCE(?, icon_url),
            site_url = COALESCE(?, site_url)
      WHERE id = ?`,
  ).run(meta.title ?? null, meta.iconUrl ?? null, meta.siteUrl ?? null, id);
}
