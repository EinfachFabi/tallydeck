import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  Globe,
  LayoutGrid,
  List,
  LoaderCircle,
  PlayCircle,
  RefreshCw,
  Search,
  Sparkles,
  Star,
  X,
} from 'lucide-react';
import type { AnimeAiring, AnimeMedia, AnimeScheduleResponse, AnimeUpcomingResponse, UpcomingAnime } from '../types';
import { api } from '../api';
import { Chip, EmptyState, Segmented } from '../components/anime/AnimeBits';
import { EpisodeCard, UpcomingCard } from '../components/anime/AnimeCards';
import { AnimeDetailModal } from '../components/anime/AnimeDetailModal';
import {
  formatStarValue,
  hasLanguageStream,
  matchesSearch,
  type AnimeLanguage,
  type SelectedAnime,
} from '../components/anime/animeUtils';
import { useI18n } from '../i18n/I18nContext';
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

export interface AnimePageProps {
  /** Incremented when the server finishes a background Anime sync or settings update. */
  refreshKey?: number;
}

const ANIME_LANGUAGES: { code: AnimeLanguage; label: string }[] = [
  { code: 'ja', label: 'JP' },
  { code: 'de', label: 'DE' },
  { code: 'en', label: 'EN' },
];

const MIN_SCORE_OPTIONS: { score: MinScoreFilter; stars: number }[] = [
  { score: 0, stars: 0 },
  { score: 60, stars: 3.0 },
  { score: 70, stars: 3.5 },
  { score: 80, stars: 4.0 },
  { score: 85, stars: 4.3 },
];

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

        {activeData?.stale && !error && (
          <div
            role="status"
            className="flex items-center gap-2 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-sm text-warning"
          >
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span className="flex-1">
              {t('anime.staleData', { time: formatRelative(activeData.fetchedAt, locale, now) })}
            </span>
            <button
              type="button"
              onClick={() => void load(true)}
              disabled={loading}
              className="rounded px-2 py-0.5 hover:bg-warning/20 disabled:opacity-50"
            >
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
            onClose={() => setSelected(null)}
          />
        )}
      </div>
    </div>
  );
}
