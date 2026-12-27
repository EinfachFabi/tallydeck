import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type FeedType = 'youtube' | 'rss';

export const FEED_TYPES: readonly FeedType[] = ['youtube', 'rss'];

export function isFeedType(value: unknown): value is FeedType {
  return value === 'youtube' || value === 'rss';
}

export const LATEST_SCHEMA_VERSION = 2;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS feeds (
  id                      INTEGER PRIMARY KEY AUTOINCREMENT,
  type                    TEXT    NOT NULL CHECK (type IN ('youtube', 'rss')),
  title                   TEXT    NOT NULL,
  feed_url                TEXT    NOT NULL,
  source_url              TEXT,
  site_url                TEXT,
  channel_id              TEXT,
  icon_url                TEXT,
  category                TEXT,
  last_fetched_at         INTEGER,
  last_error              TEXT,
  etag                    TEXT,
  last_modified           TEXT,
  http_status             INTEGER,
  next_fetch_at           INTEGER,
  failure_count           INTEGER NOT NULL DEFAULT 0,
  backoff_until           INTEGER,
  paused_reason           TEXT,
  avg_publish_interval_ms INTEGER,
  cache_control_max_age   INTEGER,
  created_at              INTEGER NOT NULL,
  UNIQUE (type, feed_url)
);

CREATE TABLE IF NOT EXISTS items (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  feed_id       INTEGER NOT NULL REFERENCES feeds(id) ON DELETE CASCADE,
  external_id   TEXT    NOT NULL,
  title         TEXT    NOT NULL,
  url           TEXT    NOT NULL,
  thumbnail_url TEXT,
  author        TEXT,
  summary       TEXT,
  published_at  INTEGER,
  is_short      INTEGER NOT NULL DEFAULT 0,
  is_completed  INTEGER NOT NULL DEFAULT 0,
  completed_at  INTEGER,
  is_starred    INTEGER NOT NULL DEFAULT 0,
  starred_at    INTEGER,
  content_hash  TEXT,
  created_at    INTEGER NOT NULL,
  UNIQUE (feed_id, external_id)
);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS twitch_channels (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  login        TEXT    NOT NULL UNIQUE,
  display_name TEXT    NOT NULL,
  avatar_url   TEXT,
  created_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS anime_translations (
  media_id        INTEGER NOT NULL,
  lang            TEXT    NOT NULL,
  source_text     TEXT    NOT NULL,
  translated_text TEXT    NOT NULL,
  updated_at      INTEGER NOT NULL,
  PRIMARY KEY (media_id, lang)
);

CREATE TABLE IF NOT EXISTS service_cache (
  key        TEXT PRIMARY KEY,
  value      TEXT    NOT NULL,
  fetched_at INTEGER NOT NULL,
  expires_at INTEGER
);

CREATE TABLE IF NOT EXISTS sessions (
  id         TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS fetch_telemetry (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  service      TEXT    NOT NULL,
  host         TEXT    NOT NULL,
  url          TEXT    NOT NULL,
  status       INTEGER,
  not_modified INTEGER NOT NULL DEFAULT 0,
  bytes_in     INTEGER NOT NULL DEFAULT 0,
  duration_ms  INTEGER NOT NULL DEFAULT 0,
  error        TEXT,
  created_at   INTEGER NOT NULL
);
`;

function columnNames(db: DatabaseSync, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as { name?: string }[];
  return new Set(rows.map((r) => String(r.name ?? '')));
}

function addColumnIfMissing(db: DatabaseSync, table: string, column: string, definition: string): void {
  if (!columnNames(db, table).has(column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`);
  }
}

interface Migration {
  version: number;
  apply: (db: DatabaseSync) => void;
}

const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    apply: (db) => {
      // Compatibility with pre-0.6 databases.
      addColumnIfMissing(db, 'feeds', 'category', 'TEXT');
      addColumnIfMissing(db, 'items', 'is_starred', 'INTEGER NOT NULL DEFAULT 0');
      addColumnIfMissing(db, 'items', 'starred_at', 'INTEGER');
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_items_feed      ON items (feed_id);
        CREATE INDEX IF NOT EXISTS idx_items_completed ON items (is_completed, completed_at);
        CREATE INDEX IF NOT EXISTS idx_items_published ON items (published_at);
        CREATE INDEX IF NOT EXISTS idx_items_starred   ON items (is_starred, starred_at);
      `);
    },
  },
  {
    version: 2,
    apply: (db) => {
      // Conditional HTTP, adaptive scheduling, backoff, and pause state per feed.
      addColumnIfMissing(db, 'feeds', 'etag', 'TEXT');
      addColumnIfMissing(db, 'feeds', 'last_modified', 'TEXT');
      addColumnIfMissing(db, 'feeds', 'http_status', 'INTEGER');
      addColumnIfMissing(db, 'feeds', 'next_fetch_at', 'INTEGER');
      addColumnIfMissing(db, 'feeds', 'failure_count', 'INTEGER NOT NULL DEFAULT 0');
      addColumnIfMissing(db, 'feeds', 'backoff_until', 'INTEGER');
      addColumnIfMissing(db, 'feeds', 'paused_reason', 'TEXT');
      addColumnIfMissing(db, 'feeds', 'avg_publish_interval_ms', 'INTEGER');
      addColumnIfMissing(db, 'feeds', 'cache_control_max_age', 'INTEGER');

      // Content fingerprint for safe metadata upserts without touching completion/star state.
      addColumnIfMissing(db, 'items', 'content_hash', 'TEXT');

      // Durable service cache (Twitch live snapshot, AniList schedule/upcoming, version check)
      // and bounded outbound fetch telemetry ledger.
      db.exec(`
        CREATE TABLE IF NOT EXISTS service_cache (
          key        TEXT PRIMARY KEY,
          value      TEXT    NOT NULL,
          fetched_at INTEGER NOT NULL,
          expires_at INTEGER
        );

        CREATE TABLE IF NOT EXISTS fetch_telemetry (
          id           INTEGER PRIMARY KEY AUTOINCREMENT,
          service      TEXT    NOT NULL,
          host         TEXT    NOT NULL,
          url          TEXT    NOT NULL,
          status       INTEGER,
          not_modified INTEGER NOT NULL DEFAULT 0,
          bytes_in     INTEGER NOT NULL DEFAULT 0,
          duration_ms  INTEGER NOT NULL DEFAULT 0,
          error        TEXT,
          created_at   INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_items_feed_state_pub
          ON items (feed_id, is_completed, is_starred, published_at DESC, id DESC);
        CREATE INDEX IF NOT EXISTS idx_items_inbox_sort
          ON items (is_completed, is_starred, feed_id, published_at DESC, id DESC);
        CREATE INDEX IF NOT EXISTS idx_items_completed_feed
          ON items (is_completed, completed_at DESC, feed_id, id DESC);
        CREATE INDEX IF NOT EXISTS idx_items_starred_feed
          ON items (is_starred, starred_at DESC, feed_id, id DESC);
        CREATE INDEX IF NOT EXISTS idx_feeds_type_cat_title
          ON feeds (type, category, title);
        CREATE INDEX IF NOT EXISTS idx_feeds_due
          ON feeds (paused_reason, next_fetch_at);
        CREATE INDEX IF NOT EXISTS idx_fetch_telemetry_time
          ON fetch_telemetry (created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_fetch_telemetry_service_time
          ON fetch_telemetry (service, created_at DESC);
      `);
    },
  },
];

function getSchemaVersion(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
  return Number(row?.user_version ?? 0);
}

function migrate(db: DatabaseSync): void {
  let currentVersion = getSchemaVersion(db);
  for (const m of MIGRATIONS) {
    if (currentVersion >= m.version) continue;
    db.exec('BEGIN');
    try {
      m.apply(db);
      db.exec(`PRAGMA user_version = ${m.version};`);
      db.exec('COMMIT');
      currentVersion = m.version;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  db.exec('PRAGMA optimize;');
}

export function openDatabase(path: string): DatabaseSync {
  if (path !== ':memory:') {
    mkdirSync(dirname(path), { recursive: true });
  }
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA temp_store = MEMORY;');
  db.exec('PRAGMA cache_size = -16000;');
  db.exec(SCHEMA);
  migrate(db);
  return db;
}

export type { DatabaseSync };
