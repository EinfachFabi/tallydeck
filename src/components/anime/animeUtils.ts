import type { MouseEvent } from 'react';
import type { AnimeLink, AnimeMedia } from '../../types';
import type { TFunction } from '../../i18n/I18nContext';

/** Language the user watches anime in: decides title language + which streaming offers count. */
export type AnimeLanguage = 'ja' | 'de' | 'en';

export interface SelectedAnime {
  media: AnimeMedia;
  airing?: { episode: number; airingAt: number };
}

export const ANILIST_LANGUAGE: Record<AnimeLanguage, string> = { ja: 'Japanese', de: 'German', en: 'English' };

export function displayTitle(media: AnimeMedia, lang: AnimeLanguage): string {
  const { romaji, english, native } = media.title;
  if (lang === 'ja') return native || romaji || english || '?';
  return english || romaji || native || '?';
}

/** Secondary title shown under the main one (romaji, unless it is identical). */
export function secondaryTitle(media: AnimeMedia, lang: AnimeLanguage): string | null {
  const main = displayTitle(media, lang);
  const romaji = media.title.romaji;
  return romaji && romaji !== main ? romaji : null;
}

/** Streaming offers in the chosen language (links without a language are treated as universal). */
export function linksForLanguage(media: AnimeMedia, lang: AnimeLanguage): AnimeLink[] {
  const wanted = ANILIST_LANGUAGE[lang];
  const seen = new Set<string>();
  return media.streamingLinks.filter((l) => {
    if (l.language && l.language !== wanted) return false;
    if (seen.has(l.site)) return false;
    seen.add(l.site);
    return true;
  });
}

/** True if there is a legal stream in the chosen language or a multi-language one (AniList often omits the language). */
export function hasLanguageStream(media: AnimeMedia, lang: AnimeLanguage): boolean {
  return linksForLanguage(media, lang).length > 0;
}

export function matchesSearch(media: AnimeMedia, query: string): boolean {
  if (!query) return true;
  const { romaji, english, native } = media.title;
  return [romaji, english, native, media.studio].some((v) => v?.toLowerCase().includes(query));
}

export function lookupLabel(prefix: string, code: string | null, t: TFunction): string | null {
  if (!code) return null;
  const key = `${prefix}.${code}`;
  const translated = t(key);
  return translated === key ? code.replace(/_/g, ' ') : translated;
}

export function translateGenre(genre: string, t: TFunction): string {
  const key = `anime.genres.${genre}`;
  const translated = t(key);
  return translated === key ? genre : translated;
}

export function formatStarValue(stars: number, locale: string): string {
  return new Intl.NumberFormat(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(stars);
}

export function scoreTooltip(media: AnimeMedia, locale: string, t: TFunction): string | undefined {
  if (media.averageScore === null) return undefined;
  const stars = formatStarValue(media.averageScore / 20, locale);
  const base = `${stars} / 5 ★ (${media.averageScore}%)`;
  if (media.scoreSource === 'prequel') return `${base} · ${t('anime.scoreSource.prequel')}`;
  if (media.scoreSource === 'source') return `${base} · ${t('anime.scoreSource.source')}`;
  return base;
}

export function formatStartDateLabel(
  media: AnimeMedia,
  firstAiringAt: number | null | undefined,
  dateLocale: string,
  tz: string,
  t: TFunction,
): string {
  if (firstAiringAt) {
    return new Intl.DateTimeFormat(dateLocale, {
      timeZone: tz,
      weekday: 'short',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(firstAiringAt);
  }
  const { year, month, day } = media.startDate;
  if (year && month && day) {
    return new Intl.DateTimeFormat(dateLocale, {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      timeZone: 'UTC',
    }).format(Date.UTC(year, month - 1, day));
  }
  if (year && month) {
    return new Intl.DateTimeFormat(dateLocale, { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(
      Date.UTC(year, month - 1, 1),
    );
  }
  if (media.season && media.seasonYear) {
    return `${t(`anime.seasons.${media.season}`)} ${media.seasonYear}`;
  }
  if (year) return String(year);
  return t('anime.dateTba');
}

export function handleCardClick(e: MouseEvent<HTMLAnchorElement>, onOpen: () => void) {
  // Preserve standard Ctrl/Cmd/Shift/middle-click behavior to open AniList in a new tab.
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
  e.preventDefault();
  onOpen();
}
