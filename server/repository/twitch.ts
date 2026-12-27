import type { DatabaseSync } from '../db.ts';
import { str, type Row } from './shared.ts';

export interface TwitchChannelDto {
  id: number;
  login: string;
  displayName: string;
  avatarUrl: string | null;
  createdAt: number;
}

export interface NewTwitchChannel {
  login: string;
  displayName: string;
  avatarUrl: string | null;
}

function toTwitchChannelDto(row: Row): TwitchChannelDto {
  return {
    id: Number(row.id),
    login: String(row.login),
    displayName: String(row.display_name),
    avatarUrl: str(row.avatar_url),
    createdAt: Number(row.created_at),
  };
}

export function listTwitchChannels(db: DatabaseSync): TwitchChannelDto[] {
  const rows = db
    .prepare('SELECT * FROM twitch_channels ORDER BY display_name COLLATE NOCASE ASC')
    .all() as Row[];
  return rows.map(toTwitchChannelDto);
}

export function getTwitchChannel(db: DatabaseSync, id: number): TwitchChannelDto | null {
  const row = db.prepare('SELECT * FROM twitch_channels WHERE id = ?').get(id) as Row | undefined;
  return row ? toTwitchChannelDto(row) : null;
}

export function findTwitchChannelByLogin(db: DatabaseSync, login: string): TwitchChannelDto | null {
  const row = db.prepare('SELECT * FROM twitch_channels WHERE login = ?').get(login.toLowerCase()) as Row | undefined;
  return row ? toTwitchChannelDto(row) : null;
}

export function insertTwitchChannel(db: DatabaseSync, channel: NewTwitchChannel, now = Date.now()): number {
  const result = db
    .prepare(
      `INSERT INTO twitch_channels (login, display_name, avatar_url, created_at)
       VALUES (?, ?, ?, ?)`,
    )
    .run(channel.login.toLowerCase(), channel.displayName, channel.avatarUrl, now);
  return Number(result.lastInsertRowid);
}

export function updateTwitchChannelMeta(
  db: DatabaseSync,
  id: number,
  meta: { displayName?: string | null; avatarUrl?: string | null },
): void {
  db.prepare(
    `UPDATE twitch_channels
        SET display_name = COALESCE(?, display_name),
            avatar_url   = COALESCE(?, avatar_url)
      WHERE id = ?`,
  ).run(meta.displayName ?? null, meta.avatarUrl ?? null, id);
}

export function deleteTwitchChannel(db: DatabaseSync, id: number): boolean {
  const result = db.prepare('DELETE FROM twitch_channels WHERE id = ?').run(id);
  return Number(result.changes) > 0;
}
