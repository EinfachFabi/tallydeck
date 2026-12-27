import { createHash } from 'node:crypto';
import type { DatabaseSync, FeedType } from '../db.ts';
import { getServerSettings } from './settings.ts';
import { DAY_MS, num, str, UNCATEGORIZED_TOKEN, WEEK_MS, type Row } from './shared.ts';

export interface NormalizedItem {
  externalId: string;
  title: string;
  url: string;
  thumbnailUrl: string | null;
  author: string | null;
  summary: string | null;
  publishedAt: number | null;
  isShort: boolean;
}

export interface ItemDto {
  id: number;
  feedId: number;
  feedTitle: string;
  feedIconUrl: string | null;
  feedCategory: string | null;
  externalId: string;
  title: string;
  url: string;
  thumbnailUrl: string | null;
  author: string | null;
  summary: string | null;
  publishedAt: number | null;
  isShort: boolean;
  isCompleted: boolean;
  isArchived?: boolean;
  completedAt: number | null;
  isStarred: boolean;
  starredAt: number | null;
  createdAt: number;
}

export interface StatsDto {
  totalCompleted: number;
  completedThisWeek: number;
  completedLastWeek: number;
  avgPerWeek: number;
  pendingCount: number;
  feedCount: number;
  /** Completed items per rolling 7-day window, oldest first; last entry = current week. */
  weekly: number[];
}

export interface ItemFilter {
  type: FeedType;
  feedId?: number;
  category?: string;
  hideShorts?: boolean;
  /** Case-insensitive match on item title, feed title, or topic (same rule as the search box in the UI). */
  search?: string;
}

function toItemDto(row: Row): ItemDto {
  return {
    id: Number(row.id),
    feedId: Number(row.feed_id),
    feedTitle: String(row.feed_title ?? ''),
    feedIconUrl: str(row.feed_icon_url),
    feedCategory: str(row.feed_category),
    externalId: String(row.external_id),
    title: String(row.title),
    url: String(row.url),
    thumbnailUrl: str(row.thumbnail_url),
    author: str(row.author),
    summary: str(row.summary),
    publishedAt: num(row.published_at),
    isShort: Number(row.is_short) === 1,
    isCompleted: Number(row.is_completed) === 1,
    isArchived: Number(row.is_completed) === 2,
    completedAt: num(row.completed_at),
    isStarred: Number(row.is_starred) === 1,
    starredAt: num(row.starred_at),
    createdAt: Number(row.created_at),
  };
}

function filterClause(filter: ItemFilter, alias = 'i'): { sql: string; params: (string | number)[] } {
  const parts = ['f.type = ?'];
  const params: (string | number)[] = [filter.type];
  if (filter.feedId !== undefined) {
    parts.push(`${alias}.feed_id = ?`);
    params.push(filter.feedId);
  }
  if (filter.category !== undefined && filter.category !== '') {
    if (filter.category === UNCATEGORIZED_TOKEN) {
      parts.push("(f.category IS NULL OR f.category = '')");
    } else {
      parts.push('LOWER(f.category) = LOWER(?)');
      params.push(filter.category);
    }
  }
  if (filter.hideShorts) {
    parts.push(`${alias}.is_short = 0`);
  }
  return { sql: parts.join(' AND '), params };
}

export function computeItemContentHash(item: NormalizedItem): string {
  return createHash('sha256')
    .update(
      [
        item.title,
        item.url,
        item.thumbnailUrl ?? '',
        item.author ?? '',
        item.summary ?? '',
        item.isShort ? '1' : '0',
      ].join('\u001f'),
    )
    .digest('hex')
    .slice(0, 24);
}

/**
 * Inserts new items and safely updates mutable metadata (title, url, thumbnail, author, summary)
 * when an existing item's content hash changes—never overwriting user state (is_completed, is_starred).
 * Returns the number of newly inserted items (metadata updates are not counted as new items).
 */
export function insertItems(db: DatabaseSync, feedId: number, items: NormalizedItem[], now = Date.now()): number {
  if (items.length === 0) return 0;
  const selectExisting = db.prepare('SELECT id, content_hash FROM items WHERE feed_id = ? AND external_id = ?');
  const insertStmt = db.prepare(
    `INSERT INTO items
       (feed_id, external_id, title, url, thumbnail_url, author, summary, published_at, is_short, content_hash, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const updateMetaStmt = db.prepare(
    `UPDATE items
        SET title         = ?,
            url           = ?,
            thumbnail_url = COALESCE(?, thumbnail_url),
            author        = COALESCE(?, author),
            summary       = COALESCE(?, summary),
            is_short      = ?,
            content_hash  = ?
      WHERE id = ?`,
  );
  let added = 0;
  db.exec('BEGIN');
  try {
    for (const item of items) {
      const hash = computeItemContentHash(item);
      const existing = selectExisting.get(feedId, item.externalId) as Row | undefined;
      if (!existing) {
        insertStmt.run(
          feedId,
          item.externalId,
          item.title,
          item.url,
          item.thumbnailUrl,
          item.author,
          item.summary,
          item.publishedAt,
          item.isShort ? 1 : 0,
          hash,
          now,
        );
        added += 1;
      } else if (str(existing.content_hash) !== hash) {
        updateMetaStmt.run(
          item.title,
          item.url,
          item.thumbnailUrl,
          item.author,
          item.summary,
          item.isShort ? 1 : 0,
          hash,
          Number(existing.id),
        );
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return added;
}

const ITEM_SELECT = `
  SELECT i.*, f.title AS feed_title, f.icon_url AS feed_icon_url, f.category AS feed_category
    FROM items i
    JOIN feeds f ON f.id = i.feed_id`;

export function listUncompleted(db: DatabaseSync, filter: ItemFilter, limit = 100): ItemDto[] {
  const where = filterClause(filter);
  const rows = db
    .prepare(
      `${ITEM_SELECT}
        WHERE ${where.sql} AND i.is_completed = 0 AND i.is_starred = 0
        ORDER BY COALESCE(i.published_at, i.created_at) DESC, i.id DESC
        LIMIT ?`,
    )
    .all(...where.params, limit) as Row[];
  return rows.map(toItemDto);
}

export function listStarred(db: DatabaseSync, type: FeedType): ItemDto[] {
  const rows = db
    .prepare(
      `${ITEM_SELECT}
        WHERE f.type = ? AND i.is_starred = 1
        ORDER BY COALESCE(i.starred_at, i.published_at, i.created_at) DESC, i.id DESC`,
    )
    .all(type) as Row[];
  return rows.map(toItemDto);
}

/**
 * Lists completed (watched / read) items from the last N days (default: 7 days, max: 30 days).
 * Older completed items remain in the database for deduplication and lifetime statistics.
 */
export function listCompleted(
  db: DatabaseSync,
  filter: ItemFilter,
  limit = 100,
  completedDays = 7,
  now = Date.now(),
): { items: ItemDto[]; total: number } {
  const where = filterClause(filter);
  const days = Math.min(Math.max(Math.round(completedDays) || 7, 1), 30);
  const cutoff = now - days * DAY_MS;
  const rows = db
    .prepare(
      `${ITEM_SELECT}
        WHERE ${where.sql} AND i.is_completed = 1 AND i.completed_at >= ?
        ORDER BY i.completed_at DESC, i.id DESC
        LIMIT ?`,
    )
    .all(...where.params, cutoff, limit) as Row[];
  const totalRow = db
    .prepare(
      `SELECT COUNT(*) AS c FROM items i JOIN feeds f ON f.id = i.feed_id
        WHERE ${where.sql} AND i.is_completed = 1 AND i.completed_at >= ?`,
    )
    .get(...where.params, cutoff) as Row;
  return { items: rows.map(toItemDto), total: Number(totalRow.c) };
}

export function getItem(db: DatabaseSync, id: number): ItemDto | null {
  const row = db.prepare(`${ITEM_SELECT} WHERE i.id = ?`).get(id) as Row | undefined;
  return row ? toItemDto(row) : null;
}

export function setItemCompleted(db: DatabaseSync, id: number, completed: boolean, now = Date.now()): ItemDto | null {
  if (completed) {
    db.prepare(
      'UPDATE items SET is_completed = 1, completed_at = ?, is_starred = 0, starred_at = NULL WHERE id = ?',
    ).run(now, id);
  } else {
    db.prepare('UPDATE items SET is_completed = 0, completed_at = NULL WHERE id = ?').run(id);
  }
  return getItem(db, id);
}

export function setItemStarred(
  db: DatabaseSync,
  id: number,
  starred: boolean,
  now = Date.now(),
  defaultPollInterval = 15,
): ItemDto | null {
  const existing = getItem(db, id);
  if (!existing) return null;
  if (starred) {
    db.prepare(
      'UPDATE items SET is_starred = 1, starred_at = ?, is_completed = 0, completed_at = NULL WHERE id = ?',
    ).run(now, id);
  } else {
    const settings = getServerSettings(db, defaultPollInterval);
    const clampedDays = Math.min(Math.max(Math.round(settings.autoArchiveDays), 1), 365);
    const cutoff = now - clampedDays * DAY_MS;
    const itemTimestamp = existing.publishedAt ?? existing.createdAt;
    const shouldArchive = settings.autoArchiveEnabled && itemTimestamp < cutoff;
    db.prepare(
      'UPDATE items SET is_starred = 0, starred_at = NULL, is_completed = ?, completed_at = NULL WHERE id = ?',
    ).run(shouldArchive ? 2 : 0, id);
  }
  return getItem(db, id);
}

/** Ids of every unread item matching the filter, independent of the inbox display limit. */
function listUnreadIds(db: DatabaseSync, filter: ItemFilter, maxId?: number): number[] {
  const where = filterClause(filter);
  const rows = db
    .prepare(
      `SELECT i.id, i.title, f.title AS feed_title, f.category AS feed_category
         FROM items i JOIN feeds f ON f.id = i.feed_id
        WHERE ${where.sql} AND i.is_completed = 0 AND i.is_starred = 0 AND i.id <= ?`,
    )
    .all(...where.params, maxId ?? Number.MAX_SAFE_INTEGER) as Row[];
  // Matched in JS because SQLite's LOWER() only handles ASCII ("Über" would not match "über").
  const query = filter.search?.trim().toLowerCase();
  const matches = query
    ? rows.filter((r) => [r.title, r.feed_title, r.feed_category].some((v) => str(v)?.toLowerCase().includes(query)))
    : rows;
  return matches.map((r) => Number(r.id));
}

export interface UnreadCount {
  count: number;
  /** Newest matching item; pass it to completeAll so items arriving after the count stay unread. */
  maxId: number;
}

export function countUnread(db: DatabaseSync, filter: ItemFilter): UnreadCount {
  const ids = listUnreadIds(db, filter);
  return { count: ids.length, maxId: ids.reduce((max, id) => Math.max(max, id), 0) };
}

export interface CompleteAllResult {
  updated: number;
  /** Items changed by this call plus their shared timestamp; pass both to undoCompleteAll. */
  ids: number[];
  completedAt: number;
}

export function completeAll(db: DatabaseSync, filter: ItemFilter, maxId?: number, now = Date.now()): CompleteAllResult {
  const ids = listUnreadIds(db, filter, maxId);
  db.prepare(
    'UPDATE items SET is_completed = 1, completed_at = ? WHERE id IN (SELECT value FROM json_each(?))',
  ).run(now, JSON.stringify(ids));
  return { updated: ids.length, ids, completedAt: now };
}

/** Reverts a completeAll call. Items changed again since then (different completed_at) are left alone. */
export function undoCompleteAll(db: DatabaseSync, ids: number[], completedAt: number): number {
  const result = db
    .prepare(
      `UPDATE items SET is_completed = 0, completed_at = NULL
        WHERE is_completed = 1 AND completed_at = ? AND id IN (SELECT value FROM json_each(?))`,
    )
    .run(completedAt, JSON.stringify(ids));
  return Number(result.changes);
}

/**
 * Automatically archives unread items (`is_completed = 0`) whose published_at (or created_at)
 * is older than `days` days by setting `is_completed = 2` (archived without being watched/read).
 *
 * - Newer unread items (e.g. from today or within the last `days` days) stay untouched in the inbox.
 * - Already watched/read items (`is_completed = 1`) stay untouched and keep their stats.
 * - Archived items (`is_completed = 2`) are removed from the inbox, stay in SQLite so background sync
 *   never re-imports them, and do NOT count toward watched/read statistics or appear in the right table.
 */
export function archiveOldUncompleted(db: DatabaseSync, days: number, now = Date.now()): number {
  const clampedDays = Math.min(Math.max(Math.round(days), 1), 365);
  const cutoff = now - clampedDays * DAY_MS;
  const result = db
    .prepare(
      `UPDATE items
          SET is_completed = 2,
              completed_at = NULL
        WHERE is_completed = 0
          AND is_starred = 0
          AND COALESCE(published_at, created_at) < ?`,
    )
    .run(cutoff);
  return Number(result.changes);
}

// ---------- Stats ----------

export function getStats(db: DatabaseSync, filter: ItemFilter, now = Date.now(), weeks = 8): StatsDto {
  const where = filterClause(filter);

  const totals = db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN i.is_completed = 1 THEN 1 ELSE 0 END), 0) AS completed,
         COALESCE(SUM(CASE WHEN i.is_completed = 0 AND i.is_starred = 0 THEN 1 ELSE 0 END), 0) AS pending,
         MIN(CASE WHEN i.is_completed = 1 THEN i.completed_at END)         AS first_completed
       FROM items i JOIN feeds f ON f.id = i.feed_id
      WHERE ${where.sql}`,
    )
    .get(...where.params) as Row;

  const since = now - weeks * WEEK_MS;
  const recent = db
    .prepare(
      `SELECT i.completed_at AS t FROM items i JOIN feeds f ON f.id = i.feed_id
        WHERE ${where.sql} AND i.is_completed = 1 AND i.completed_at > ?`,
    )
    .all(...where.params, since) as Row[];

  const weekly = new Array<number>(weeks).fill(0);
  for (const r of recent) {
    const age = now - Number(r.t);
    const bucket = Math.floor(age / WEEK_MS);
    if (bucket >= 0 && bucket < weeks) weekly[weeks - 1 - bucket] += 1;
  }

  const feedCountRow = db.prepare('SELECT COUNT(*) AS c FROM feeds WHERE type = ?').get(filter.type) as Row;

  const totalCompleted = Number(totals.completed);
  const firstCompleted = num(totals.first_completed);
  const weeksActive = firstCompleted === null ? 1 : Math.max(1, (now - firstCompleted) / WEEK_MS);

  return {
    totalCompleted,
    completedThisWeek: weekly[weeks - 1],
    completedLastWeek: weekly[weeks - 2] ?? 0,
    avgPerWeek: Math.round((totalCompleted / weeksActive) * 10) / 10,
    pendingCount: Number(totals.pending),
    feedCount: Number(feedCountRow.c),
    weekly,
  };
}
