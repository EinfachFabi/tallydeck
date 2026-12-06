import { type MouseEvent, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  Clock,
  ExternalLink,
  Film,
  Globe,
  Languages,
  LayoutGrid,
  List,
  LoaderCircle,
  PlayCircle,
  RefreshCw,
  Search,
  Sparkles,
  Star,
  Tv,
  X,
} from 'lucide-react';
import type {
  AnimeAiring,
  AnimeLink,
  AnimeMedia,
  AnimeScheduleResponse,
  AnimeUpcomingResponse,
  UpcomingAnime,
} from '../types';
import { api } from '../api';
import { useI18n, type TFunction } from '../i18n/I18nContext';
import { cn, errorText, formatRelative } from '../utils/format';
import { useLocalStorage } from '../utils/useLocalStorage';
import {
  browserTimeZone,
  dateLocaleFor,
  formatUtcOffset,
  isValidTimeZone,
  listTimeZones,
  zonedDayKey,
  zonedWeek,
} from '../utils/timezone';

type AnimeTab = 'episodes' | 'upcoming';
type ScheduleView = 'calendar' | 'list';
type EpisodesSort = 'time' | 'rating';
type UpcomingSort = 'popularity' | 'rating' | 'date';
type MinScoreFilter = 0 | 60 | 70 | 80 | 85;

/** Language the user watches anime in: decides title language + which streaming offers count. */
export type AnimeLanguage = 'ja' | 'de' | 'en';

export interface AnimePageProps {
  /** Incremented when the server finishes a background Anime sync or settings update. */
  refreshKey?: number;
}

const ANIME_LANGUAGES: { code: AnimeLanguage; label: string }[] = [
  { code: 'ja', label: 'JP' },
  { code: 'de', label: 'DE' },
  { code: 'en', label: 'EN' },
];

const ANILIST_LANGUAGE: Record<AnimeLanguage, string> = { ja: 'Japanese', de: 'German', en: 'English' };

const MIN_SCORE_OPTIONS: { score: MinScoreFilter; stars: number }[] = [
  { score: 0, stars: 0 },
  { score: 60, stars: 3.0 },
  { score: 70, stars: 3.5 },
  { score: 80, stars: 4.0 },
  { score: 85, stars: 4.3 },
];

function displayTitle(media: AnimeMedia, lang: AnimeLanguage): string {
  const { romaji, english, native } = media.title;
  if (lang === 'ja') return native || romaji || english || '?';
  return english || romaji || native || '?';
}

/** Secondary title shown under the main one (romaji, unless it is identical). */
function secondaryTitle(media: AnimeMedia, lang: AnimeLanguage): string | null {
  const main = displayTitle(media, lang);
  const romaji = media.title.romaji;
  return romaji && romaji !== main ? romaji : null;
}

/** Streaming offers in the chosen language (links without a language are treated as universal). */
function linksForLanguage(media: AnimeMedia, lang: AnimeLanguage): AnimeLink[] {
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
function hasLanguageStream(media: AnimeMedia, lang: AnimeLanguage): boolean {
  return linksForLanguage(media, lang).length > 0;
}

function matchesSearch(media: AnimeMedia, query: string): boolean {
  if (!query) return true;
  const { romaji, english, native } = media.title;
  return [romaji, english, native, media.studio].some((v) => v?.toLowerCase().includes(query));
}

function lookupLabel(prefix: string, code: string | null, t: TFunction): string | null {
  if (!code) return null;
  const key = `${prefix}.${code}`;
  const translated = t(key);
  return translated === key ? code.replace(/_/g, ' ') : translated;
}

function translateGenre(genre: string, t: TFunction): string {
  const key = `anime.genres.${genre}`;
  const translated = t(key);
  return translated === key ? genre : translated;
}

function formatStarValue(stars: number, locale: string): string {
  return new Intl.NumberFormat(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(stars);
}

function scoreTooltip(media: AnimeMedia, locale: string, t: TFunction): string | undefined {
  if (media.averageScore === null) return undefined;
  const stars = formatStarValue(media.averageScore / 20, locale);
  const base = `${stars} / 5 ★ (${media.averageScore}%)`;
  if (media.scoreSource === 'prequel') return `${base} · ${t('anime.scoreSource.prequel')}`;
  if (media.scoreSource === 'source') return `${base} · ${t('anime.scoreSource.source')}`;
  return base;
}

function formatStartDateLabel(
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

function Cover({ media, className }: { media: AnimeMedia; className?: string }) {
  const [failed, setFailed] = useState(false);
  if (!media.coverImage || failed) {
    return (
      <div
        className={cn('flex shrink-0 items-center justify-center rounded-md bg-elevated text-muted/50', className)}
        style={media.coverColor ? { backgroundColor: `${media.coverColor}33` } : undefined}
      >
        <Tv className="h-5 w-5" />
      </div>
    );
  }
  return (
    <img
      src={media.coverImage}
      alt=""
      loading="lazy"
      onError={() => setFailed(true)}
      className={cn('shrink-0 rounded-md border border-line object-cover', className)}
    />
  );
}

function StarBadge({ media, locale }: { media: AnimeMedia; locale: string }) {
  const { t } = useI18n();
  if (media.averageScore === null) return null;
  const stars = formatStarValue(media.averageScore / 20, locale);
  return (
    <span
      title={scoreTooltip(media, locale, t)}
      className="inline-flex shrink-0 items-center gap-0.5 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10.5px] font-semibold tabular-nums text-amber-500"
    >
      <Star className="h-2.5 w-2.5 fill-current" />
      {stars}
    </span>
  );
}

/** 5-star visual rating bar with fractional fill for the detail modal. */
function FiveStarDisplay({ media, locale }: { media: AnimeMedia; locale: string }) {
  const { t } = useI18n();
  if (media.averageScore === null) return null;
  const exactStars = media.averageScore / 20;
  const starsLabel = formatStarValue(exactStars, locale);
  const sourceHint =
    media.scoreSource === 'prequel'
      ? t('anime.scoreSource.prequel')
      : media.scoreSource === 'source'
        ? t('anime.scoreSource.source')
        : null;

  return (
    <span
      title={scoreTooltip(media, locale, t)}
      className="inline-flex items-center gap-1.5 rounded-md bg-amber-500/15 px-2 py-0.5 text-xs font-semibold tabular-nums text-amber-500"
    >
      <span className="inline-flex items-center gap-0.5" aria-hidden="true">
        {[0, 1, 2, 3, 4].map((i) => {
          const fillPct = Math.max(0, Math.min(1, exactStars - i)) * 100;
          return (
            <span key={i} className="relative inline-block h-3.5 w-3.5">
              <Star className="h-3.5 w-3.5 text-amber-500/35" />
              {fillPct > 0 && (
                <span className="absolute inset-y-0 left-0 overflow-hidden" style={{ width: `${fillPct}%` }}>
                  <Star className="h-3.5 w-3.5 fill-current text-amber-500" />
                </span>
              )}
            </span>
          );
        })}
      </span>
      <span>{starsLabel}</span>
      <span className="text-[11px] font-medium opacity-80">({media.averageScore}%)</span>
      {sourceHint && <span className="text-[10.5px] font-normal opacity-80">· {sourceHint}</span>}
    </span>
  );
}

function StreamBadges({ links, max = 3 }: { links: AnimeLink[]; max?: number }) {
  if (links.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-1">
      {links.slice(0, max).map((l) => (
        <a
          key={l.site + l.url}
          href={l.url}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(e) => e.stopPropagation()}
          className="inline-flex items-center gap-1 rounded bg-accent/10 px-1.5 py-0.5 text-[10.5px] font-medium text-accent hover:bg-accent/20"
        >
          <PlayCircle className="h-3 w-3" />
          {l.site}
        </a>
      ))}
      {links.length > max && <span className="px-1 text-[10.5px] text-muted">+{links.length - max}</span>}
    </div>
  );
}

function Segmented<T extends string>({
  value,
  options,
  onChange,
  label,
}: {
  value: T;
  options: { value: T; label: string; icon?: ReactNode; title?: string }[];
  onChange: (v: T) => void;
  label: string;
}) {
  return (
    <div role="group" aria-label={label} className="flex h-10 shrink-0 rounded-lg border border-line bg-canvas p-1">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          title={o.title ?? o.label}
          aria-pressed={value === o.value}
          onClick={() => onChange(o.value)}
          className={cn(
            'flex items-center gap-1.5 rounded-md px-2.5 text-xs font-semibold transition-colors',
            value === o.value ? 'bg-accent text-canvas' : 'text-muted hover:text-fg',
          )}
        >
          {o.icon}
          <span className={o.icon ? 'hidden sm:inline' : undefined}>{o.label}</span>
        </button>
      ))}
    </div>
  );
}

function Chip({ active, onClick, children }: { active: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        'flex h-8 shrink-0 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors',
        active ? 'border-accent bg-accent/15 text-accent' : 'border-line bg-canvas text-muted hover:text-fg',
      )}
    >
      {children}
    </button>
  );
}

interface SelectedAnime {
  media: AnimeMedia;
  airing?: { episode: number; airingAt: number };
}

function handleCardClick(e: MouseEvent<HTMLAnchorElement>, onOpen: () => void) {
  // Preserve standard Ctrl/Cmd/Shift/middle-click behavior to open AniList in a new tab.
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
  e.preventDefault();
  onOpen();
}

interface EpisodeProps {
  airing: AnimeAiring;
  lang: AnimeLanguage;
  timeFmt: Intl.DateTimeFormat;
  now: number;
  isNext: boolean;
  locale: string;
  compact?: boolean;
  onSelect: (selected: SelectedAnime) => void;
}

function EpisodeCard({ airing, lang, timeFmt, now, isNext, locale, compact, onSelect }: EpisodeProps) {
  const { t } = useI18n();
  const m = airing.media;
  const aired = airing.airingAt <= now;
  const links = linksForLanguage(m, lang);
  const sub = secondaryTitle(m, lang);
  const episodeLabel = m.episodes
    ? t('anime.episodeOf', { episode: airing.episode, total: m.episodes })
    : t('anime.episode', { episode: airing.episode });

  return (
    <a
      href={m.siteUrl}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(e) => handleCardClick(e, () => onSelect({ media: m, airing: { episode: airing.episode, airingAt: airing.airingAt } }))}
      className={cn(
        'group flex cursor-pointer gap-2.5 rounded-lg border bg-surface p-2 transition-colors hover:border-accent/70',
        isNext ? 'border-accent/70 ring-1 ring-accent/40' : 'border-line',
        aired && 'opacity-60 hover:opacity-100',
      )}
    >
      <Cover media={m} className={compact ? 'h-15 w-10' : 'h-16.5 w-11'} />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5 text-[11px] font-semibold tabular-nums">
          <Clock className={cn('h-3 w-3 shrink-0', isNext ? 'text-accent' : 'text-muted')} />
          <span className={isNext ? 'text-accent' : 'text-fg/80'}>{timeFmt.format(airing.airingAt)}</span>
          {isNext && (
            <span className="truncate font-medium text-accent">· {formatRelative(airing.airingAt, locale, now)}</span>
          )}
          {airing.episode === 1 && (
            <span className="rounded bg-success/15 px-1 text-[10px] font-bold uppercase text-success">
              {t('anime.premiere')}
            </span>
          )}
          <span className="ml-auto">
            <StarBadge media={m} locale={locale} />
          </span>
        </div>
        <div
          className="mt-0.5 line-clamp-2 text-[13px] font-semibold leading-snug group-hover:text-accent"
          title={displayTitle(m, lang)}
        >
          {displayTitle(m, lang)}
        </div>
        {!compact && sub && <div className="truncate text-[11px] text-muted">{sub}</div>}
        <div className="mt-0.5 text-[11px] text-muted">{episodeLabel}</div>
        {links.length > 0 && (
          <div className="mt-1">
            <StreamBadges links={links} max={compact ? 1 : 3} />
          </div>
        )}
      </div>
    </a>
  );
}

function UpcomingCard({
  anime,
  lang,
  tz,
  locale,
  dateLocale,
  now,
  onSelect,
}: {
  anime: UpcomingAnime;
  lang: AnimeLanguage;
  tz: string;
  /** UI locale (relative texts like "in 3 days"). */
  locale: string;
  /** Locale for dates/times, derived from anime language + time zone. */
  dateLocale: string;
  now: number;
  onSelect: (selected: SelectedAnime) => void;
}) {
  const { t } = useI18n();
  const links = linksForLanguage(anime, lang);
  const sub = secondaryTitle(anime, lang);
  const dateLabel = formatStartDateLabel(anime, anime.firstAiringAt, dateLocale, tz, t);

  const meta = [
    lookupLabel('anime.formats', anime.format, t),
    anime.episodes ? t('anime.episodesCount', { count: anime.episodes }) : null,
    anime.studio,
  ].filter(Boolean);

  const translatedGenres = anime.genres.slice(0, 4).map((g) => translateGenre(g, t));

  return (
    <a
      href={anime.siteUrl}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(e) =>
        handleCardClick(e, () =>
          onSelect({
            media: anime,
            airing: anime.firstAiringAt ? { episode: 1, airingAt: anime.firstAiringAt } : undefined,
          }),
        )
      }
      className="group flex cursor-pointer gap-3 rounded-xl border border-line bg-surface p-3 transition-colors hover:border-accent/70"
    >
      <Cover media={anime} className="h-30 w-20" />
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex items-start justify-between gap-2">
          <div className="line-clamp-2 text-sm font-semibold leading-snug group-hover:text-accent" title={displayTitle(anime, lang)}>
            {displayTitle(anime, lang)}
          </div>
          <StarBadge media={anime} locale={locale} />
        </div>
        {sub && <div className="truncate text-xs text-muted">{sub}</div>}
        <div className="mt-1.5 flex items-center gap-1.5 text-xs font-medium">
          <CalendarDays className="h-3.5 w-3.5 shrink-0 text-accent" />
          <span className="truncate">{dateLabel}</span>
        </div>
        {anime.firstAiringAt && (
          <div className="text-[11px] text-accent">{formatRelative(anime.firstAiringAt, locale, now)}</div>
        )}
        {meta.length > 0 && <div className="mt-1 truncate text-[11px] text-muted">{meta.join(' · ')}</div>}
        {translatedGenres.length > 0 && (
          <div className="mt-1 truncate text-[11px] text-muted/80">{translatedGenres.join(', ')}</div>
        )}
        {links.length > 0 && (
          <div className="mt-auto pt-1.5">
            <StreamBadges links={links} />
          </div>
        )}
      </div>
    </a>
  );
}

function AnimeDetailModal({
  selected,
  lang,
  tz,
  locale,
  dateLocale,
  now,
  onClose,
}: {
  selected: SelectedAnime;
  lang: AnimeLanguage;
  tz: string;
  locale: string;
  dateLocale: string;
  now: number;
  onClose: () => void;
}) {
  const { t, language: uiLanguage } = useI18n();
  const [bannerFailed, setBannerFailed] = useState(false);
  const [translatedText, setTranslatedText] = useState<string | null>(null);
  const [isTranslated, setIsTranslated] = useState(false);
  const [translating, setTranslating] = useState(false);
  const [showOriginal, setShowOriginal] = useState(false);
  const { media } = selected;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  useEffect(() => {
    setBannerFailed(false);
    setShowOriginal(false);
  }, [media.id]);

  // Translate the English AniList synopsis whenever the top-right UI language is set to German.
  useEffect(() => {
    if (!media.description || uiLanguage !== 'de') {
      setTranslatedText(null);
      setIsTranslated(false);
      setTranslating(false);
      return;
    }

    let cancelled = false;
    setTranslating(true);
    api
      .translateAnimeSynopsis(media.id, 'de', media.description)
      .then((res) => {
        if (cancelled) return;
        setTranslatedText(res.text);
        setIsTranslated(res.translated);
      })
      .catch(() => {
        if (cancelled) return;
        setTranslatedText(null);
        setIsTranslated(false);
      })
      .finally(() => {
        if (!cancelled) setTranslating(false);
      });

    return () => {
      cancelled = true;
    };
  }, [media.id, media.description, uiLanguage]);

  const mainTitle = displayTitle(media, lang);
  const otherTitles = [media.title.romaji, media.title.english, media.title.native].filter(
    (v, idx, arr): v is string => Boolean(v && v !== mainTitle && arr.indexOf(v) === idx),
  );

  const airingInfo = selected.airing ?? media.nextAiring;
  const airingFormatter = useMemo(
    () =>
      new Intl.DateTimeFormat(dateLocale, {
        timeZone: tz,
        weekday: 'short',
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      }),
    [dateLocale, tz],
  );

  const preferredLinks = linksForLanguage(media, lang);
  const allStreamingLinks = useMemo(() => {
    const seen = new Set<string>();
    return media.streamingLinks.filter((l) => {
      const key = `${l.site}|${l.language ?? ''}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }, [media.streamingLinks]);
  const linksToShow = preferredLinks.length > 0 ? preferredLinks : allStreamingLinks;

  const formatStr = lookupLabel('anime.formats', media.format, t);
  const statusStr = lookupLabel('anime.statuses', media.status, t);
  const sourceStr = lookupLabel('anime.sources', media.source, t);
  const seasonStr =
    media.season && media.seasonYear ? `${t(`anime.seasons.${media.season}`)} ${media.seasonYear}` : null;
  const startStr = formatStartDateLabel(media, null, dateLocale, tz, t);

  const facts: { label: string; value: string }[] = [];
  if (formatStr) facts.push({ label: t('anime.detail.format'), value: formatStr });
  if (statusStr) facts.push({ label: t('anime.detail.status'), value: statusStr });
  if (media.episodes) {
    const epVal = media.duration
      ? `${media.episodes} · ${t('anime.detail.minutesShort', { minutes: media.duration })}`
      : String(media.episodes);
    facts.push({ label: t('anime.detail.episodes'), value: epVal });
  } else if (media.duration) {
    facts.push({ label: t('anime.detail.duration'), value: t('anime.detail.minutesShort', { minutes: media.duration }) });
  }
  if (media.studio) facts.push({ label: t('anime.detail.studio'), value: media.studio });
  if (sourceStr) facts.push({ label: t('anime.detail.source'), value: sourceStr });
  if (seasonStr) {
    facts.push({ label: t('anime.detail.season'), value: seasonStr });
  } else if (startStr) {
    facts.push({ label: t('anime.detail.startDate'), value: startStr });
  }

  const activeDescription =
    uiLanguage === 'de' && isTranslated && translatedText && !showOriginal ? translatedText : media.description;
  const paragraphs = activeDescription ? activeDescription.split(/\n{2,}/) : [];
  const showBanner = Boolean(media.bannerImage && !bannerFailed);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-xs"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="anime-detail-title"
        onClick={(e) => e.stopPropagation()}
        className="relative flex max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-line bg-surface shadow-2xl"
      >
        <button
          type="button"
          onClick={onClose}
          aria-label={t('common.dismiss')}
          className="absolute right-3 top-3 z-30 rounded-lg bg-black/65 p-1.5 text-white/90 backdrop-blur-xs transition-colors hover:bg-black/85 hover:text-white"
        >
          <X className="h-4.5 w-4.5" />
        </button>

        {/* Single scroll container so the overlapping cover is never clipped by a separate scroll boundary */}
        <div className="min-h-0 flex-1 overflow-y-auto">
          {/* Banner / Header */}
          <div
            className="relative h-32 w-full overflow-hidden bg-elevated sm:h-40"
            style={
              !showBanner
                ? {
                    background: media.coverColor
                      ? `linear-gradient(135deg, ${media.coverColor}55, transparent)`
                      : undefined,
                  }
                : undefined
            }
          >
            {showBanner && (
              <>
                <img
                  src={media.bannerImage!}
                  alt=""
                  onError={() => setBannerFailed(true)}
                  className="h-full w-full object-cover"
                />
                <div className="absolute inset-0 bg-gradient-to-t from-surface/90 via-surface/25 to-black/25" />
              </>
            )}
          </div>

          <div className="px-5 pb-5">
            {/* Cover + Title row: only the cover pulls up into the banner; title stays cleanly on bg-surface */}
            <div className="flex items-start gap-4 pt-3">
              <div className="relative z-10 -mt-14 shrink-0 sm:-mt-16">
                <Cover media={media} className="h-33 w-22 border-2 border-surface shadow-xl sm:h-36 sm:w-24" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <FiveStarDisplay media={media} locale={locale} />
                  {formatStr && (
                    <span className="rounded-md bg-elevated px-2 py-0.5 text-xs font-medium text-muted">{formatStr}</span>
                  )}
                </div>
                <h2 id="anime-detail-title" className="mt-1.5 text-lg font-bold leading-snug text-fg sm:text-xl">
                  {mainTitle}
                </h2>
                {otherTitles.length > 0 && (
                  <p className="mt-0.5 line-clamp-2 text-xs text-muted" title={otherTitles.join(' · ')}>
                    {otherTitles.join(' · ')}
                  </p>
                )}
              </div>
            </div>

            {/* Airing callout */}
            {airingInfo && (
              <div className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-accent/40 bg-accent/10 px-3.5 py-2.5 text-xs">
                <div className="flex items-center gap-2 font-semibold text-fg">
                  <Clock className="h-4 w-4 shrink-0 text-accent" />
                  <span>
                    {media.episodes
                      ? t('anime.episodeOf', { episode: airingInfo.episode, total: media.episodes })
                      : t('anime.episode', { episode: airingInfo.episode })}
                  </span>
                  <span className="text-muted">·</span>
                  <span className="tabular-nums">{airingFormatter.format(airingInfo.airingAt)}</span>
                </div>
                <span className="font-semibold text-accent">{formatRelative(airingInfo.airingAt, locale, now)}</span>
              </div>
            )}

            {/* Genres */}
            {media.genres.length > 0 && (
              <div className="mt-4 flex flex-wrap gap-1.5">
                {media.genres.map((g) => (
                  <span
                    key={g}
                    className="rounded-full border border-line bg-canvas px-2.5 py-0.5 text-xs font-medium text-muted"
                  >
                    {translateGenre(g, t)}
                  </span>
                ))}
              </div>
            )}

            {/* Synopsis */}
            <div className="mt-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-muted">
                  {t('anime.detail.synopsis')}
                </h3>
                {translating ? (
                  <span className="inline-flex items-center gap-1.5 text-[11px] text-muted">
                    <LoaderCircle className="h-3 w-3 animate-spin text-accent" />
                    {t('anime.detail.translating')}
                  </span>
                ) : (
                  uiLanguage === 'de' &&
                  isTranslated && (
                    <button
                      type="button"
                      onClick={() => setShowOriginal((v) => !v)}
                      className="inline-flex items-center gap-1 rounded-md border border-line bg-canvas px-2 py-0.5 text-[11px] font-medium text-muted transition-colors hover:border-accent hover:text-accent"
                    >
                      <Languages className="h-3 w-3" />
                      <span>
                        {showOriginal ? t('anime.detail.showTranslation') : t('anime.detail.autoTranslated')}
                      </span>
                    </button>
                  )
                )}
              </div>
              {paragraphs.length > 0 ? (
                <div className={cn('mt-1.5 space-y-2.5 text-sm leading-relaxed text-fg/90', translating && 'opacity-70')}>
                  {paragraphs.map((p, idx) => (
                    <p key={idx} className="whitespace-pre-line">
                      {p}
                    </p>
                  ))}
                </div>
              ) : (
                <p className="mt-1.5 text-sm italic text-muted">{t('anime.detail.noSynopsis')}</p>
              )}
            </div>

            {/* Facts grid */}
            {facts.length > 0 && (
              <dl className="mt-5 grid grid-cols-2 gap-2.5 sm:grid-cols-3">
                {facts.map((f) => (
                  <div key={f.label} className="rounded-lg border border-line bg-canvas/70 px-3 py-2">
                    <dt className="text-[11px] font-medium text-muted">{f.label}</dt>
                    <dd className="mt-0.5 truncate text-xs font-semibold text-fg" title={f.value}>
                      {f.value}
                    </dd>
                  </div>
                ))}
              </dl>
            )}

            {/* Streaming & External links */}
            <div className="mt-5 flex flex-wrap items-center justify-between gap-2 border-t border-line pt-4">
              <div className="flex flex-wrap items-center gap-1.5">
                {linksToShow.map((l) => (
                  <a
                    key={l.site + l.url}
                    href={l.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 rounded-lg bg-accent/15 px-3 py-1.5 text-xs font-semibold text-accent transition-colors hover:bg-accent/25"
                  >
                    <PlayCircle className="h-3.5 w-3.5" />
                    <span>{l.site}</span>
                    {l.language && preferredLinks.length === 0 && (
                      <span className="text-[10px] opacity-75">({l.language})</span>
                    )}
                  </a>
                ))}
                {media.trailer && (
                  <a
                    href={media.trailer.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-canvas px-3 py-1.5 text-xs font-semibold text-fg transition-colors hover:border-accent hover:text-accent"
                  >
                    <Film className="h-3.5 w-3.5" />
                    <span>{t('anime.detail.trailer')}</span>
                  </a>
                )}
              </div>

              <a
                href={media.siteUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-canvas px-3 py-1.5 text-xs font-semibold text-muted transition-colors hover:border-accent hover:text-fg"
              >
                <span>{t('anime.detail.openAnilist')}</span>
                <ExternalLink className="h-3.5 w-3.5" />
              </a>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export function AnimePage({ refreshKey = 0 }: AnimePageProps) {
  const { t, locale } = useI18n();
  const [tab, setTab] = useLocalStorage<AnimeTab>('tallydeck.anime.tab', 'episodes');
  const [view, setView] = useLocalStorage<ScheduleView>('tallydeck.anime.view', 'calendar');
  const [lang, setLang] = useLocalStorage<AnimeLanguage>('tallydeck.anime.language', 'de');
  const [storedTz, setTz] = useLocalStorage<string>('tallydeck.anime.timeZone', browserTimeZone());
  const [japanOnly, setJapanOnly] = useLocalStorage('tallydeck.anime.japanOnly', true);
  const [streamOnly, setStreamOnly] = useLocalStorage('tallydeck.anime.streamOnly', false);
  const [minScore, setMinScore] = useLocalStorage<MinScoreFilter>('tallydeck.anime.minScore', 0);
  const [episodesSort, setEpisodesSort] = useLocalStorage<EpisodesSort>('tallydeck.anime.episodesSort', 'time');
  const [upcomingSort, setUpcomingSort] = useLocalStorage<UpcomingSort>('tallydeck.anime.upcomingSort', 'popularity');
  const [weekOffset, setWeekOffset] = useState(0);
  const [search, setSearch] = useState('');
  const [now, setNow] = useState(() => Date.now());
  const [selected, setSelected] = useState<SelectedAnime | null>(null);

  const tz = isValidTimeZone(storedTz) ? storedTz : browserTimeZone();
  const timeZones = useMemo(() => listTimeZones(), []);

  const [schedule, setSchedule] = useState<AnimeScheduleResponse | null>(null);
  const [upcoming, setUpcoming] = useState<AnimeUpcomingResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestId = useRef(0);

  // Keep countdowns and the "already aired" state fresh (UI-only clock, no network request).
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);

  const week = useMemo(() => zonedWeek(now, tz, weekOffset), [now, tz, weekOffset]);
  const weekStart = week.days[0];
  const weekEnd = week.end;

  const load = useCallback(
    async (force = false) => {
      const id = ++requestId.current;
      setLoading(true);
      setError(null);
      try {
        if (tab === 'episodes') {
          // AniList's airingAt_greater is exclusive, so start one second earlier.
          const next = await api.getAnimeSchedule(Math.floor(weekStart / 1000) - 1, Math.floor(weekEnd / 1000), force);
          if (id === requestId.current) setSchedule(next);
        } else {
          const next = await api.getAnimeUpcoming(force);
          if (id === requestId.current) setUpcoming(next);
        }
      } catch (err) {
        if (id === requestId.current) setError(errorText(err, t));
      } finally {
        if (id === requestId.current) setLoading(false);
      }
    },
    [tab, weekStart, weekEnd, t],
  );

  // Reload on mount, tab/week change, and whenever the server's 30–60 min background sync completes.
  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  const query = search.trim().toLowerCase();

  const filterMedia = useCallback(
    (m: AnimeMedia) =>
      (!japanOnly || m.countryOfOrigin === 'JP') &&
      (!streamOnly || hasLanguageStream(m, lang)) &&
      (minScore === 0 || (m.averageScore !== null && m.averageScore >= minScore)) &&
      matchesSearch(m, query),
    [japanOnly, streamOnly, minScore, lang, query],
  );

  const airings = useMemo(
    () => (schedule?.airings ?? []).filter((a) => filterMedia(a.media)),
    [schedule, filterMedia],
  );

  const airingsByDay = useMemo(() => {
    const map = new Map<string, AnimeAiring[]>();
    for (const a of airings) {
      const key = zonedDayKey(a.airingAt, tz);
      const list = map.get(key);
      if (list) list.push(a);
      else map.set(key, [a]);
    }
    if (episodesSort === 'rating') {
      for (const list of map.values()) {
        list.sort(
          (a, b) =>
            (b.media.averageScore ?? -1) - (a.media.averageScore ?? -1) ||
            b.media.popularity - a.media.popularity ||
            a.airingAt - b.airingAt,
        );
      }
    }
    return map;
  }, [airings, tz, episodesSort]);

  const nextAiringId = useMemo(() => airings.find((a) => a.airingAt > now)?.id ?? null, [airings, now]);

  const upcomingList = useMemo(() => {
    const list = (upcoming?.anime ?? []).filter(filterMedia);
    if (upcomingSort === 'rating') {
      return [...list].sort(
        (a, b) => (b.averageScore ?? -1) - (a.averageScore ?? -1) || b.popularity - a.popularity,
      );
    }
    if (upcomingSort === 'date') {
      const sortKey = (a: UpcomingAnime) =>
        a.firstAiringAt ??
        (a.startDate.year
          ? Date.UTC(a.startDate.year, (a.startDate.month ?? 12) - 1, a.startDate.day ?? 28)
          : Number.MAX_SAFE_INTEGER);
      return [...list].sort((a, b) => sortKey(a) - sortKey(b));
    }
    return list;
  }, [upcoming, filterMedia, upcomingSort]);

  // Dates/times follow the anime language + time zone (e.g. DE + Berlin -> 24h, 06.12.2026).
  const dateLocale = dateLocaleFor(lang, tz);
  const timeFmt = useMemo(
    () => new Intl.DateTimeFormat(dateLocale, { timeZone: tz, hour: '2-digit', minute: '2-digit' }),
    [dateLocale, tz],
  );
  const dayFmt = useMemo(
    () =>
      new Intl.DateTimeFormat(dateLocale, { timeZone: tz, weekday: 'long', day: '2-digit', month: '2-digit', year: 'numeric' }),
    [dateLocale, tz],
  );
  const shortDayFmt = useMemo(
    () =>
      new Intl.DateTimeFormat(dateLocale, { timeZone: tz, weekday: 'short', day: '2-digit', month: '2-digit', year: 'numeric' }),
    [dateLocale, tz],
  );
  const rangeFmt = useMemo(
    () => new Intl.DateTimeFormat(dateLocale, { timeZone: tz, day: '2-digit', month: '2-digit', year: 'numeric' }),
    [dateLocale, tz],
  );
  const clockFmt = useMemo(
    () =>
      new Intl.DateTimeFormat(dateLocale, {
        timeZone: tz,
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      }),
    [dateLocale, tz],
  );

  const todayKey = zonedDayKey(now, tz);
  const activeData = tab === 'episodes' ? schedule : upcoming;
  const fetchedAt = activeData?.fetchedAt;
  const pollMinutes = activeData?.pollIntervalMinutes ?? 60;
  const lastSyncLabel = fetchedAt ? t('nav.lastSync', { time: formatRelative(fetchedAt, locale, now) }) : t('nav.neverSynced');
  const syncTooltip = `${t('anime.refresh')} · ${lastSyncLabel} (${t('settings.pollMinutes', { minutes: pollMinutes })})`;
  const langName = t(`anime.languages.${lang}`);

  const weekLabel =
    weekOffset === 0
      ? t('anime.thisWeek')
      : weekOffset === 1
        ? t('anime.nextWeek')
        : weekOffset === -1
          ? t('anime.lastWeek')
          : `${rangeFmt.format(weekStart)} – ${rangeFmt.format(weekEnd - 1)}`;

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto flex max-w-[1800px] flex-col gap-4 p-4 md:p-5">
        {/* Toolbar */}
        <section className="shrink-0 space-y-2.5 rounded-xl border border-line bg-surface p-2.5">
          <div className="flex flex-wrap items-center gap-2.5">
            <Segmented<AnimeTab>
              label={t('anime.tabsLabel')}
              value={tab}
              onChange={setTab}
              options={[
                { value: 'episodes', label: t('anime.tabEpisodes'), icon: <CalendarDays className="h-4 w-4" /> },
                { value: 'upcoming', label: t('anime.tabUpcoming'), icon: <Sparkles className="h-4 w-4" /> },
              ]}
            />

            <div className="relative min-w-[12rem] flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4.5 w-4.5 -translate-y-1/2 text-muted" />
              <input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={t('anime.searchPlaceholder')}
                className="h-10 w-full rounded-lg border border-line bg-canvas pl-10 pr-9 text-sm placeholder:text-muted/70 focus:border-accent focus:outline-none"
              />
              {search && (
                <button
                  type="button"
                  onClick={() => setSearch('')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md p-1 text-muted hover:bg-elevated hover:text-fg"
                  aria-label={t('common.clearSearch')}
                >
                  <X className="h-4 w-4" />
                </button>
              )}
            </div>

            {/* Anime language */}
            <Segmented<AnimeLanguage>
              label={t('anime.languageLabel')}
              value={lang}
              onChange={setLang}
              options={ANIME_LANGUAGES.map((l) => ({
                value: l.code,
                label: l.label,
                title: `${t('anime.languageLabel')}: ${t(`anime.languages.${l.code}`)}`,
              }))}
            />

            {/* Time zone */}
            <label
              className="flex h-10 min-w-0 shrink-0 items-center gap-2 rounded-lg border border-line bg-canvas pl-3 pr-1 text-sm"
              title={t('anime.timeZoneHint')}
            >
              <Globe className="h-4 w-4 shrink-0 text-muted" />
              <span className="sr-only">{t('anime.timeZoneLabel')}</span>
              <select
                value={tz}
                onChange={(e) => setTz(e.target.value)}
                className="h-full max-w-[13rem] cursor-pointer bg-transparent pr-1 text-sm focus:outline-none"
              >
                {timeZones.map((zone) => (
                  <option key={zone} value={zone} className="bg-surface">
                    {zone.replace(/_/g, ' ')}
                  </option>
                ))}
              </select>
              <span
                title={t('anime.localTimeHint', { format: dateLocale })}
                className="hidden shrink-0 rounded-md bg-elevated px-1.5 py-0.5 text-[11px] font-semibold tabular-nums text-muted lg:inline"
              >
                {clockFmt.format(now)} · {formatUtcOffset(now, tz)}
              </span>
            </label>

            <button
              type="button"
              onClick={() => void load(true)}
              disabled={loading}
              title={syncTooltip}
              aria-label={t('anime.refresh')}
              className="flex h-10 shrink-0 items-center gap-2 rounded-lg border border-line bg-canvas px-3 text-sm font-medium text-muted transition-colors hover:border-muted/60 hover:text-fg disabled:opacity-50"
            >
              <RefreshCw className={cn('h-4 w-4', loading && 'animate-spin text-accent')} />
              <span className="hidden text-xs 2xl:inline">{lastSyncLabel}</span>
            </button>
          </div>

          {/* Second row: context controls + filters */}
          <div className="flex flex-wrap items-center gap-2">
            {tab === 'episodes' ? (
              <>
                <div className="flex h-8 items-center rounded-lg border border-line bg-canvas">
                  <button
                    type="button"
                    onClick={() => setWeekOffset((w) => w - 1)}
                    aria-label={t('anime.prevWeek')}
                    className="flex h-full items-center px-1.5 text-muted hover:text-fg"
                  >
                    <ChevronLeft className="h-4 w-4" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setWeekOffset(0)}
                    title={`${rangeFmt.format(weekStart)} – ${rangeFmt.format(weekEnd - 1)}`}
                    className="min-w-[7.5rem] px-2 text-xs font-semibold"
                  >
                    {weekLabel}
                  </button>
                  <button
                    type="button"
                    onClick={() => setWeekOffset((w) => w + 1)}
                    aria-label={t('anime.nextWeekAria')}
                    className="flex h-full items-center px-1.5 text-muted hover:text-fg"
                  >
                    <ChevronRight className="h-4 w-4" />
                  </button>
                </div>
                <div className="flex h-8 rounded-lg border border-line bg-canvas p-0.5">
                  {(
                    [
                      ['calendar', LayoutGrid, t('anime.viewCalendar')],
                      ['list', List, t('anime.viewList')],
                    ] as const
                  ).map(([value, Icon, label]) => (
                    <button
                      key={value}
                      type="button"
                      title={label}
                      aria-pressed={view === value}
                      onClick={() => setView(value)}
                      className={cn(
                        'flex items-center gap-1 rounded-md px-2 text-xs font-medium',
                        view === value ? 'bg-elevated text-fg' : 'text-muted hover:text-fg',
                      )}
                    >
                      <Icon className="h-3.5 w-3.5" />
                      <span className="hidden sm:inline">{label}</span>
                    </button>
                  ))}
                </div>
                <select
                  value={episodesSort}
                  onChange={(e) => setEpisodesSort(e.target.value as EpisodesSort)}
                  aria-label={t('anime.sortLabel')}
                  className="h-8 rounded-lg border border-line bg-canvas px-2 text-xs font-medium focus:outline-none"
                >
                  <option value="time" className="bg-surface">{t('anime.sortTime')}</option>
                  <option value="rating" className="bg-surface">{t('anime.sortRating')}</option>
                </select>
              </>
            ) : (
              <select
                value={upcomingSort}
                onChange={(e) => setUpcomingSort(e.target.value as UpcomingSort)}
                aria-label={t('anime.sortLabel')}
                className="h-8 rounded-lg border border-line bg-canvas px-2 text-xs font-medium focus:outline-none"
              >
                <option value="popularity" className="bg-surface">{t('anime.sortPopularity')}</option>
                <option value="rating" className="bg-surface">{t('anime.sortRating')}</option>
                <option value="date" className="bg-surface">{t('anime.sortDate')}</option>
              </select>
            )}

            {/* Minimum star rating filter */}
            <label
              title={t('anime.ratingFilterLabel')}
              className={cn(
                'flex h-8 shrink-0 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors',
                minScore > 0 ? 'border-accent bg-accent/15 text-accent' : 'border-line bg-canvas text-muted hover:text-fg',
              )}
            >
              <Star className={cn('h-3.5 w-3.5 shrink-0', minScore > 0 ? 'fill-current text-accent' : 'fill-amber-500 text-amber-500')} />
              <span className="sr-only">{t('anime.ratingFilterLabel')}</span>
              <select
                value={minScore}
                onChange={(e) => setMinScore(Number(e.target.value) as MinScoreFilter)}
                className="h-full cursor-pointer bg-transparent text-xs font-medium focus:outline-none"
              >
                {MIN_SCORE_OPTIONS.map((opt) => (
                  <option key={opt.score} value={opt.score} className="bg-surface text-fg">
                    {opt.score === 0
                      ? t('anime.ratingAll')
                      : t('anime.ratingMinStars', { stars: formatStarValue(opt.stars, locale) })}
                  </option>
                ))}
              </select>
            </label>

            <Chip active={japanOnly} onClick={() => setJapanOnly((v) => !v)}>
              {t('anime.japanOnly')}
            </Chip>
            <Chip active={streamOnly} onClick={() => setStreamOnly((v) => !v)}>
              <PlayCircle className="h-3.5 w-3.5" />
              {t('anime.streamOnly', { language: langName })}
            </Chip>

            <span className="ml-auto hidden text-[11px] text-muted md:inline">{t('anime.broadcastHint')}</span>
          </div>
        </section>

        {error && (
          <div className="flex items-center gap-2 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-sm text-danger">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span className="flex-1">{error}</span>
            <button type="button" onClick={() => void load(true)} className="rounded px-2 py-0.5 hover:bg-danger/20">
              {t('common.retry')}
            </button>
          </div>
        )}

        {loading && !(tab === 'episodes' ? schedule : upcoming) ? (
          <div className="flex items-center justify-center gap-2 py-16 text-sm text-muted">
            <LoaderCircle className="h-5 w-5 animate-spin text-accent" />
            <span>{t('common.loading')}</span>
          </div>
        ) : tab === 'episodes' ? (
          airings.length === 0 && !loading && schedule ? (
            <EmptyState title={query ? t('common.noMatches') : t('anime.noEpisodes')} hint={t('anime.noEpisodesHint')} />
          ) : view === 'calendar' ? (
            <div className={cn('grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-4 xl:grid-cols-7', loading && 'opacity-60')}>
              {week.days.map((dayTs) => {
                const key = zonedDayKey(dayTs, tz);
                const list = airingsByDay.get(key) ?? [];
                const isToday = key === todayKey;
                return (
                  <section
                    key={key}
                    className={cn(
                      'flex min-w-0 flex-col rounded-xl border bg-surface/60 p-2',
                      isToday ? 'border-accent/60 bg-accent/5' : 'border-line',
                    )}
                  >
                    <h2 className="flex items-center justify-between px-1 pb-2 text-xs font-semibold uppercase tracking-wider">
                      <span className={isToday ? 'text-accent' : 'text-muted'}>{shortDayFmt.format(dayTs)}</span>
                      <span className="rounded-md bg-elevated px-1.5 py-0.5 tabular-nums text-muted">{list.length}</span>
                    </h2>
                    <div className="flex flex-col gap-2">
                      {list.length === 0 ? (
                        <p className="px-1 py-4 text-center text-xs text-muted/70">{t('anime.noEpisodesDay')}</p>
                      ) : (
                        list.map((a) => (
                          <EpisodeCard
                            key={a.id}
                            airing={a}
                            lang={lang}
                            timeFmt={timeFmt}
                            now={now}
                            isNext={a.id === nextAiringId}
                            locale={locale}
                            compact
                            onSelect={setSelected}
                          />
                        ))
                      )}
                    </div>
                  </section>
                );
              })}
            </div>
          ) : (
            <div className={cn('flex flex-col gap-5', loading && 'opacity-60')}>
              {week.days.map((dayTs) => {
                const key = zonedDayKey(dayTs, tz);
                const list = airingsByDay.get(key);
                if (!list?.length) return null;
                const isToday = key === todayKey;
                return (
                  <section key={key} className="space-y-2">
                    <h2
                      className={cn(
                        'flex items-center gap-2 text-xs font-semibold uppercase tracking-wider',
                        isToday ? 'text-accent' : 'text-muted',
                      )}
                    >
                      <span>{dayFmt.format(dayTs)}</span>
                      {isToday && <span className="rounded bg-accent/15 px-1.5 py-0.5 normal-case">{t('anime.today')}</span>}
                      <span className="text-muted/70">· {list.length}</span>
                    </h2>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4">
                      {list.map((a) => (
                        <EpisodeCard
                          key={a.id}
                          airing={a}
                          lang={lang}
                          timeFmt={timeFmt}
                          now={now}
                          isNext={a.id === nextAiringId}
                          locale={locale}
                          onSelect={setSelected}
                        />
                      ))}
                    </div>
                  </section>
                );
              })}
            </div>
          )
        ) : upcomingList.length === 0 && !loading && upcoming ? (
          <EmptyState title={query ? t('common.noMatches') : t('anime.noUpcoming')} hint={t('anime.noEpisodesHint')} />
        ) : (
          <div className={cn('grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4', loading && 'opacity-60')}>
            {upcomingList.map((a) => (
              <UpcomingCard
                key={a.id}
                anime={a}
                lang={lang}
                tz={tz}
                locale={locale}
                dateLocale={dateLocale}
                now={now}
                onSelect={setSelected}
              />
            ))}
          </div>
        )}

        <p className="pb-2 text-center text-[11px] text-muted/70">
          {t('anime.dataSource')}{' '}
          <a href="https://anilist.co" target="_blank" rel="noopener noreferrer" className="underline hover:text-accent">
            AniList
          </a>
        </p>

        {selected && (
          <AnimeDetailModal
            selected={selected}
            lang={lang}
            tz={tz}
            locale={locale}
            dateLocale={dateLocale}
            now={now}
            onClose={() => setSelected(null)}
          />
        )}
      </div>
    </div>
  );
}

function EmptyState({ title, hint }: { title: string; hint: string }) {
  return (
    <div className="flex flex-col items-center justify-center rounded-2xl border border-line bg-surface/50 px-6 py-14 text-center">
      <Tv className="h-8 w-8 text-muted/60" />
      <h2 className="mt-3 text-base font-semibold">{title}</h2>
      <p className="mt-1 max-w-md text-sm text-muted">{hint}</p>
    </div>
  );
}
