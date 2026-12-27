import type { DatabaseSync } from '../db.ts';
import { getSettingValue, setSettingValue } from './shared.ts';

// ---------- Server Settings & Auto-Cleanup ----------

export const VALID_POLL_INTERVALS = [0, 5, 15, 30, 60] as const;
export type PollIntervalMinutes = (typeof VALID_POLL_INTERVALS)[number];

export const VALID_TWITCH_POLL_INTERVALS = [15, 30, 60, 120] as const;
export type TwitchPollIntervalMinutes = (typeof VALID_TWITCH_POLL_INTERVALS)[number];

export const VALID_ANIME_POLL_INTERVALS = [30, 60] as const;
export type AnimePollIntervalMinutes = (typeof VALID_ANIME_POLL_INTERVALS)[number];

export const MIN_CINEMA_SYNC_DAYS = 1;
export const MAX_CINEMA_SYNC_DAYS = 7;

export const isCinemaSyncDays = (n: number): boolean =>
  Number.isInteger(n) && n >= MIN_CINEMA_SYNC_DAYS && n <= MAX_CINEMA_SYNC_DAYS;

const TMDB_KEY_SETTING = 'tmdbApiKey';

/** Kept out of ServerSettingsDto on purpose, so it never reaches the browser or a backup file. */
export function getTmdbApiKey(db: DatabaseSync): string | null {
  return getSettingValue(db, TMDB_KEY_SETTING) || null;
}

export function setTmdbApiKey(db: DatabaseSync, key: string | null): void {
  setSettingValue(db, TMDB_KEY_SETTING, key ?? '');
}

export interface ServerSettingsDto {
  pollIntervalMinutes: PollIntervalMinutes;
  twitchPollIntervalMinutes: TwitchPollIntervalMinutes;
  animePollIntervalMinutes: AnimePollIntervalMinutes;
  /** 1–7 */
  cinemaSyncIntervalDays: number;
  autoArchiveEnabled: boolean;
  autoArchiveDays: number;
}

export function normalizePollInterval(value: unknown, fallback: PollIntervalMinutes = 15): PollIntervalMinutes {
  const n = Number(value);
  if ((VALID_POLL_INTERVALS as readonly number[]).includes(n)) {
    return n as PollIntervalMinutes;
  }
  return fallback;
}

export function normalizeTwitchPollInterval(
  value: unknown,
  fallback: TwitchPollIntervalMinutes = 15,
): TwitchPollIntervalMinutes {
  const n = Number(value);
  if ((VALID_TWITCH_POLL_INTERVALS as readonly number[]).includes(n)) {
    return n as TwitchPollIntervalMinutes;
  }
  return fallback;
}

export function normalizeAnimePollInterval(
  value: unknown,
  fallback: AnimePollIntervalMinutes = 60,
): AnimePollIntervalMinutes {
  const n = Number(value);
  if ((VALID_ANIME_POLL_INTERVALS as readonly number[]).includes(n)) {
    return n as AnimePollIntervalMinutes;
  }
  return fallback;
}

export function getServerSettings(
  db: DatabaseSync,
  defaultPollInterval = 15,
  defaultTwitchPollInterval = 15,
  defaultAnimePollInterval = 60,
): ServerSettingsDto {
  const rawPoll = getSettingValue(db, 'pollIntervalMinutes');
  const rawTwitchPoll = getSettingValue(db, 'twitchPollIntervalMinutes');
  const rawAnimePoll = getSettingValue(db, 'animePollIntervalMinutes');
  const rawAutoEnabled = getSettingValue(db, 'autoArchiveEnabled');
  const rawAutoDays = getSettingValue(db, 'autoArchiveDays');

  const pollIntervalMinutes =
    rawPoll !== null
      ? normalizePollInterval(rawPoll, normalizePollInterval(defaultPollInterval, 15))
      : normalizePollInterval(defaultPollInterval, 15);
  const twitchPollIntervalMinutes =
    rawTwitchPoll !== null
      ? normalizeTwitchPollInterval(rawTwitchPoll, normalizeTwitchPollInterval(defaultTwitchPollInterval, 15))
      : normalizeTwitchPollInterval(defaultTwitchPollInterval, 15);
  const animePollIntervalMinutes =
    rawAnimePoll !== null
      ? normalizeAnimePollInterval(rawAnimePoll, normalizeAnimePollInterval(defaultAnimePollInterval, 60))
      : normalizeAnimePollInterval(defaultAnimePollInterval, 60);
  const cinemaDays = Number(getSettingValue(db, 'cinemaSyncIntervalDays'));
  const cinemaSyncIntervalDays = isCinemaSyncDays(cinemaDays) ? cinemaDays : MIN_CINEMA_SYNC_DAYS;
  const autoArchiveEnabled = rawAutoEnabled === 'true' || rawAutoEnabled === '1';
  const parsedDays = Number(rawAutoDays);
  const autoArchiveDays = Number.isFinite(parsedDays) && parsedDays >= 1 ? Math.min(Math.round(parsedDays), 365) : 30;

  return {
    pollIntervalMinutes,
    twitchPollIntervalMinutes,
    animePollIntervalMinutes,
    cinemaSyncIntervalDays,
    autoArchiveEnabled,
    autoArchiveDays,
  };
}

export function updateServerSettings(
  db: DatabaseSync,
  patch: Partial<ServerSettingsDto>,
  defaultPollInterval = 15,
  defaultTwitchPollInterval = 15,
  defaultAnimePollInterval = 60,
): ServerSettingsDto {
  const current = getServerSettings(db, defaultPollInterval, defaultTwitchPollInterval, defaultAnimePollInterval);
  const next: ServerSettingsDto = {
    pollIntervalMinutes:
      patch.pollIntervalMinutes !== undefined
        ? normalizePollInterval(patch.pollIntervalMinutes, current.pollIntervalMinutes)
        : current.pollIntervalMinutes,
    twitchPollIntervalMinutes:
      patch.twitchPollIntervalMinutes !== undefined
        ? normalizeTwitchPollInterval(patch.twitchPollIntervalMinutes, current.twitchPollIntervalMinutes)
        : current.twitchPollIntervalMinutes,
    animePollIntervalMinutes:
      patch.animePollIntervalMinutes !== undefined
        ? normalizeAnimePollInterval(patch.animePollIntervalMinutes, current.animePollIntervalMinutes)
        : current.animePollIntervalMinutes,
    cinemaSyncIntervalDays: isCinemaSyncDays(Number(patch.cinemaSyncIntervalDays))
      ? Number(patch.cinemaSyncIntervalDays)
      : current.cinemaSyncIntervalDays,
    autoArchiveEnabled:
      typeof patch.autoArchiveEnabled === 'boolean' ? patch.autoArchiveEnabled : current.autoArchiveEnabled,
    autoArchiveDays:
      patch.autoArchiveDays !== undefined && Number.isFinite(Number(patch.autoArchiveDays))
        ? Math.min(Math.max(Math.round(Number(patch.autoArchiveDays)), 1), 365)
        : current.autoArchiveDays,
  };

  setSettingValue(db, 'pollIntervalMinutes', String(next.pollIntervalMinutes));
  setSettingValue(db, 'twitchPollIntervalMinutes', String(next.twitchPollIntervalMinutes));
  setSettingValue(db, 'animePollIntervalMinutes', String(next.animePollIntervalMinutes));
  setSettingValue(db, 'cinemaSyncIntervalDays', String(next.cinemaSyncIntervalDays));
  setSettingValue(db, 'autoArchiveEnabled', next.autoArchiveEnabled ? 'true' : 'false');
  setSettingValue(db, 'autoArchiveDays', String(next.autoArchiveDays));
  return next;
}
