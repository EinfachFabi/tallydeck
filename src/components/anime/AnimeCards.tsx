import { CalendarDays, Clock } from 'lucide-react';
import type { AnimeAiring, UpcomingAnime } from '../../types';
import { useI18n } from '../../i18n/I18nContext';
import { cn } from '../../utils/format';
import { Cover, StarBadge, StreamBadges } from './AnimeBits';
import {
  displayTitle,
  formatStartDateLabel,
  handleCardClick,
  linksForLanguage,
  lookupLabel,
  secondaryTitle,
  translateGenre,
  type AnimeLanguage,
  type SelectedAnime,
} from './animeUtils';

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

export function EpisodeCard({ airing, lang, timeFmt, now, isNext, locale, compact, onSelect }: EpisodeProps) {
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

export function UpcomingCard({
  anime,
  lang,
  tz,
  locale,
  dateLocale,
  onSelect,
}: {
  anime: UpcomingAnime;
  lang: AnimeLanguage;
  tz: string;
  locale: string;
  /** Locale for dates/times, derived from anime language + time zone. */
  dateLocale: string;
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
