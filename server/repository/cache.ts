import type { DatabaseSync } from '../db.ts';
import { num, type Row } from './shared.ts';

// ---------- Anime Synopsis Translation Cache ----------

export function getAnimeTranslation(
  db: DatabaseSync,
  mediaId: number,
  lang: string,
  sourceText: string,
): string | null {
  const row = db
    .prepare('SELECT source_text, translated_text FROM anime_translations WHERE media_id = ? AND lang = ?')
    .get(mediaId, lang) as Row | undefined;
  if (!row) return null;
  if (String(row.source_text) !== sourceText) return null;
  return String(row.translated_text);
}

export function saveAnimeTranslation(
  db: DatabaseSync,
  mediaId: number,
  lang: string,
  sourceText: string,
  translatedText: string,
  now = Date.now(),
): void {
  db.prepare(
    `INSERT INTO anime_translations (media_id, lang, source_text, translated_text, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(media_id, lang) DO UPDATE SET
       source_text     = excluded.source_text,
       translated_text = excluded.translated_text,
       updated_at      = excluded.updated_at`,
  ).run(mediaId, lang, sourceText, translatedText, now);
}

// ---------- Durable Service Cache ----------

export interface ServiceCacheEntry<T> {
  value: T;
  fetchedAt: number;
  expiresAt: number | null;
}

export function getServiceCache<T>(db: DatabaseSync, key: string): ServiceCacheEntry<T> | null {
  try {
    const row = db
      .prepare('SELECT value, fetched_at, expires_at FROM service_cache WHERE key = ?')
      .get(key) as Row | undefined;
    if (!row || typeof row.value !== 'string') return null;
    return {
      value: JSON.parse(row.value) as T,
      fetchedAt: Number(row.fetched_at),
      expiresAt: num(row.expires_at),
    };
  } catch {
    return null;
  }
}

export function setServiceCache(
  db: DatabaseSync,
  key: string,
  value: unknown,
  fetchedAt = Date.now(),
  expiresAt: number | null = null,
): void {
  try {
    db.prepare(
      `INSERT INTO service_cache (key, value, fetched_at, expires_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         value      = excluded.value,
         fetched_at = excluded.fetched_at,
         expires_at = excluded.expires_at`,
    ).run(key, JSON.stringify(value), fetchedAt, expiresAt);
  } catch {
    /* ignore serialization or transient cache write errors */
  }
}

export function deleteServiceCache(db: DatabaseSync, key: string): void {
  try {
    db.prepare('DELETE FROM service_cache WHERE key = ?').run(key);
  } catch {
    /* ignore */
  }
}
