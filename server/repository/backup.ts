import type { DatabaseSync, FeedType } from '../db.ts';
import { archiveOldUncompleted } from './items.ts';
import { getServerSettings, updateServerSettings, type ServerSettingsDto } from './settings.ts';
import { normalizeCategory, num, str, type Row } from './shared.ts';
import { mergeTopicRegistry, readTopicRegistry, type TopicRecord } from './topics.ts';
import { listTwitchChannels } from './twitch.ts';

export interface BackupFeedRecord {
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
  createdAt: number;
}

export interface BackupItemRecord {
  feedType: FeedType;
  feedUrl: string;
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
  isStarred?: boolean;
  starredAt?: number | null;
  createdAt: number;
}

export interface BackupTwitchChannelRecord {
  login: string;
  displayName: string;
  avatarUrl: string | null;
  createdAt: number;
}

export interface FullBackupPayload {
  app: 'tallydeck';
  version: number;
  exportedAt: number;
  serverSettings?: Partial<ServerSettingsDto>;
  clientSettings?: Record<string, unknown>;
  /** Topic colors and topics without feeds (optional, added in 0.3). */
  topics?: TopicRecord[];
  /** Twitch channels (optional). */
  twitchChannels?: BackupTwitchChannelRecord[];
  feeds: BackupFeedRecord[];
  items: BackupItemRecord[];
}

export interface RestoreBackupResult {
  feedsRestored: number;
  itemsRestored: number;
  serverSettings: ServerSettingsDto;
}

export function exportFullBackup(db: DatabaseSync, defaultPollInterval = 15, now = Date.now()): FullBackupPayload {
  const feedRows = db.prepare('SELECT * FROM feeds ORDER BY id ASC').all() as Row[];
  const itemRows = db
    .prepare(
      `SELECT i.*, f.type AS feed_type, f.feed_url AS feed_url
         FROM items i
         JOIN feeds f ON f.id = i.feed_id
        ORDER BY i.id ASC`,
    )
    .all() as Row[];

  const feeds: BackupFeedRecord[] = feedRows.map((row) => ({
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
    createdAt: Number(row.created_at),
  }));

  const items: BackupItemRecord[] = itemRows.map((row) => ({
    feedType: row.feed_type as FeedType,
    feedUrl: String(row.feed_url),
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
  }));

  const twitchChannels: BackupTwitchChannelRecord[] = listTwitchChannels(db).map((ch) => ({
    login: ch.login,
    displayName: ch.displayName,
    avatarUrl: ch.avatarUrl,
    createdAt: ch.createdAt,
  }));

  return {
    app: 'tallydeck',
    version: 1,
    exportedAt: now,
    serverSettings: getServerSettings(db, defaultPollInterval),
    topics: readTopicRegistry(db),
    twitchChannels,
    feeds,
    items,
  };
}

export function restoreFullBackup(
  db: DatabaseSync,
  payload: FullBackupPayload,
  defaultPollInterval = 15,
  now = Date.now(),
): RestoreBackupResult {
  const upsertFeedStmt = db.prepare(
    `INSERT INTO feeds (type, title, feed_url, source_url, site_url, channel_id, icon_url, category, last_fetched_at, last_error, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(type, feed_url) DO UPDATE SET
       title      = excluded.title,
       source_url = COALESCE(excluded.source_url, feeds.source_url),
       site_url   = COALESCE(excluded.site_url, feeds.site_url),
       channel_id = COALESCE(excluded.channel_id, feeds.channel_id),
       icon_url   = COALESCE(excluded.icon_url, feeds.icon_url),
       category   = COALESCE(excluded.category, feeds.category)`,
  );

  const selectFeedIdStmt = db.prepare('SELECT id FROM feeds WHERE type = ? AND feed_url = ?');

  const upsertItemStmt = db.prepare(
    `INSERT INTO items
       (feed_id, external_id, title, url, thumbnail_url, author, summary, published_at, is_short, is_completed, completed_at, is_starred, starred_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(feed_id, external_id) DO UPDATE SET
       is_completed = CASE
         WHEN items.is_completed = 1 OR excluded.is_completed = 1 THEN 1
         WHEN items.is_starred = 1 OR excluded.is_starred = 1 THEN 0
         WHEN items.is_completed = 2 OR excluded.is_completed = 2 THEN 2
         ELSE 0
       END,
       completed_at = CASE
         WHEN items.is_completed = 1 OR excluded.is_completed = 1 THEN COALESCE(items.completed_at, excluded.completed_at)
         ELSE NULL
       END,
       is_starred = CASE
         WHEN items.is_completed = 1 OR excluded.is_completed = 1 THEN 0
         WHEN items.is_starred = 1 OR excluded.is_starred = 1 THEN 1
         ELSE 0
       END,
       starred_at = CASE
         WHEN items.is_completed = 1 OR excluded.is_completed = 1 THEN NULL
         WHEN items.is_starred = 1 OR excluded.is_starred = 1 THEN COALESCE(items.starred_at, excluded.starred_at)
         ELSE NULL
       END`,
  );

  let feedsRestored = 0;
  let itemsRestored = 0;
  const feedIdMap = new Map<string, number>();

  db.exec('BEGIN');
  try {
    for (const f of payload.feeds ?? []) {
      if ((f.type !== 'youtube' && f.type !== 'rss') || typeof f.feedUrl !== 'string' || !f.feedUrl.trim()) {
        continue;
      }
      const feedUrl = f.feedUrl.trim();
      upsertFeedStmt.run(
        f.type,
        typeof f.title === 'string' && f.title.trim() ? f.title.trim() : feedUrl,
        feedUrl,
        str(f.sourceUrl),
        str(f.siteUrl),
        str(f.channelId),
        str(f.iconUrl),
        normalizeCategory(f.category),
        num(f.lastFetchedAt),
        str(f.lastError),
        Number.isFinite(Number(f.createdAt)) ? Number(f.createdAt) : now,
      );
      const row = selectFeedIdStmt.get(f.type, feedUrl) as Row | undefined;
      if (row) {
        feedIdMap.set(`${f.type}|${feedUrl}`, Number(row.id));
        feedsRestored += 1;
      }
    }

    for (const item of payload.items ?? []) {
      if (
        (item.feedType !== 'youtube' && item.feedType !== 'rss') ||
        typeof item.feedUrl !== 'string' ||
        typeof item.externalId !== 'string' ||
        !item.externalId.trim()
      ) {
        continue;
      }
      const key = `${item.feedType}|${item.feedUrl.trim()}`;
      let feedId = feedIdMap.get(key);
      if (feedId === undefined) {
        const row = selectFeedIdStmt.get(item.feedType, item.feedUrl.trim()) as Row | undefined;
        if (row) {
          feedId = Number(row.id);
          feedIdMap.set(key, feedId);
        }
      }
      if (feedId === undefined) continue;

      const isStarred = Boolean(item.isStarred) && !item.isCompleted && !item.isArchived;
      const completionState = item.isCompleted ? 1 : item.isArchived ? 2 : 0;
      upsertItemStmt.run(
        feedId,
        item.externalId.trim(),
        typeof item.title === 'string' && item.title.trim() ? item.title.trim() : item.externalId,
        typeof item.url === 'string' ? item.url : '',
        str(item.thumbnailUrl),
        str(item.author),
        str(item.summary),
        num(item.publishedAt),
        item.isShort ? 1 : 0,
        completionState,
        item.isCompleted ? (num(item.completedAt) ?? now) : null,
        isStarred ? 1 : 0,
        isStarred ? (num(item.starredAt) ?? now) : null,
        Number.isFinite(Number(item.createdAt)) ? Number(item.createdAt) : now,
      );
      itemsRestored += 1;
    }

    if (Array.isArray(payload.twitchChannels)) {
      const upsertTwitchStmt = db.prepare(
        `INSERT INTO twitch_channels (login, display_name, avatar_url, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(login) DO UPDATE SET
           display_name = excluded.display_name,
           avatar_url   = COALESCE(excluded.avatar_url, twitch_channels.avatar_url)`,
      );
      for (const ch of payload.twitchChannels) {
        if (typeof ch?.login !== 'string' || !ch.login.trim()) continue;
        const login = ch.login.trim().toLowerCase();
        const displayName =
          typeof ch.displayName === 'string' && ch.displayName.trim() ? ch.displayName.trim() : login;
        upsertTwitchStmt.run(
          login,
          displayName,
          str(ch.avatarUrl),
          Number.isFinite(Number(ch.createdAt)) ? Number(ch.createdAt) : now,
        );
      }
    }

    if (payload.serverSettings) {
      updateServerSettings(db, payload.serverSettings, defaultPollInterval);
    }
    mergeTopicRegistry(db, payload.topics);

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  const serverSettings = getServerSettings(db, defaultPollInterval);
  if (serverSettings.autoArchiveEnabled) {
    archiveOldUncompleted(db, serverSettings.autoArchiveDays, now);
  }

  return {
    feedsRestored,
    itemsRestored,
    serverSettings,
  };
}
