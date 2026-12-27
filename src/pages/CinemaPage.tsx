import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, CalendarClock, Clapperboard, Globe, LoaderCircle, Search, Ticket, X } from 'lucide-react';
import type { CinemaListResponse, Movie } from '../types';
import { api } from '../api';
import { Segmented } from '../components/anime/AnimeBits';
import { formatReleaseDate, genreLabel, listRegions } from '../components/cinema/cinemaUtils';
import { MovieCard } from '../components/cinema/MovieCard';
import { MovieDetailModal } from '../components/cinema/MovieDetailModal';
import { SyncButton } from '../components/SyncButton';
import { useI18n } from '../i18n/I18nContext';
import { cn, errorText, formatRelative } from '../utils/format';
import { useLocalStorage } from '../utils/useLocalStorage';

type CinemaTab = 'now' | 'upcoming';
type CinemaSort = 'date' | 'popularity' | 'rating';

const SELECT = 'h-10 rounded-lg border border-line bg-canvas px-2.5 text-sm focus:border-accent focus:outline-none';

interface CinemaPageProps {
  refreshKey: number;
  onOpenSettings: () => void;
}

export function CinemaPage({ refreshKey, onOpenSettings }: CinemaPageProps) {
  const { t, locale } = useI18n();
  const [tab, setTab] = useLocalStorage<CinemaTab>('tallydeck.cinema.tab', 'upcoming');
  /** ISO country code; empty = worldwide. */
  const [region, setRegion] = useLocalStorage('tallydeck.cinema.region', '');
  const [sort, setSort] = useLocalStorage<CinemaSort>('tallydeck.cinema.sort', 'date');
  const [genre, setGenre] = useState('');
  const [search, setSearch] = useState('');
  const [data, setData] = useState<CinemaListResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Movie | null>(null);
  const requestId = useRef(0);

  const load = useCallback(
    async (force = false) => {
      const id = ++requestId.current;
      setLoading(true);
      setError(null);
      try {
        const next = await api.getMovies(region, force);
        if (id === requestId.current) setData(next);
      } catch (err) {
        if (id === requestId.current) setError(errorText(err, t));
      } finally {
        if (id === requestId.current) setLoading(false);
      }
    },
    [region, t],
  );

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  const closeDetail = useCallback(() => setSelected(null), []);
  const regions = useMemo(() => listRegions(locale), [locale]);

  const tabMovies = useMemo(
    () => (data?.movies ?? []).filter((m) => (tab === 'now' ? m.releaseDate <= data!.today : m.releaseDate > data!.today)),
    [data, tab],
  );
  const genres = useMemo(() => [...new Set(tabMovies.flatMap((m) => m.genres))].sort(), [tabMovies]);
  const activeGenre = genres.includes(genre) ? genre : '';

  const movies = useMemo(() => {
    const query = search.trim().toLowerCase();
    const byDate = (a: Movie, b: Movie) =>
      (tab === 'now' ? b.releaseDate.localeCompare(a.releaseDate) : a.releaseDate.localeCompare(b.releaseDate)) ||
      b.popularity - a.popularity;
    return tabMovies
      .filter((m) => (!activeGenre || m.genres.includes(activeGenre)) && m.title.toLowerCase().includes(query))
      .sort((a, b) => {
        if (sort === 'popularity') return b.popularity - a.popularity || byDate(a, b);
        if (sort === 'rating') return (b.rating ?? -1) - (a.rating ?? -1) || byDate(a, b);
        return byDate(a, b);
      });
  }, [tabMovies, activeGenre, search, sort, tab]);

  /** By date, movies are grouped into months; other sort orders show one flat grid. */
  const groups = useMemo(() => {
    if (sort !== 'date') return [{ key: 'all', movies }];
    const map = new Map<string, Movie[]>();
    for (const m of movies) {
      const month = m.releaseDate.slice(0, 7);
      map.set(month, [...(map.get(month) ?? []), m]);
    }
    return [...map].map(([key, list]) => ({ key, movies: list }));
  }, [movies, sort]);

  const lastSync = data ? t('nav.lastSync', { time: formatRelative(data.fetchedAt, locale) }) : t('nav.neverSynced');

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto flex max-w-[1800px] flex-col gap-4 p-4 md:p-5">
        <section className="flex flex-wrap items-center gap-2.5 rounded-xl border border-line bg-surface p-2.5">
          <Segmented<CinemaTab>
            label={t('cinema.tabsLabel')}
            value={tab}
            onChange={setTab}
            options={[
              { value: 'now', label: t('cinema.tabNow'), icon: <Ticket className="h-4 w-4" /> },
              { value: 'upcoming', label: t('cinema.tabUpcoming'), icon: <CalendarClock className="h-4 w-4" /> },
            ]}
          />
          <div className="relative min-w-48 flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4.5 w-4.5 -translate-y-1/2 text-muted" />
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t('cinema.searchPlaceholder')}
              className="h-10 w-full rounded-lg border border-line bg-canvas pl-10 pr-9 text-sm placeholder:text-muted/70 focus:border-accent focus:outline-none"
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch('')}
                aria-label={t('common.clearSearch')}
                className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md p-1 text-muted hover:bg-elevated hover:text-fg"
              >
                <X className="h-4 w-4" />
              </button>
            )}
          </div>
          <label className="flex items-center gap-2" title={t('cinema.regionHint')}>
            <Globe className="h-4 w-4 text-muted" />
            <span className="sr-only">{t('cinema.regionLabel')}</span>
            <select value={region} onChange={(e) => setRegion(e.target.value)} className={SELECT}>
              <option value="">{t('cinema.worldwide')}</option>
              {regions.map((r) => (
                <option key={r.code} value={r.code}>
                  {r.name}
                </option>
              ))}
            </select>
          </label>
          <select value={activeGenre} onChange={(e) => setGenre(e.target.value)} aria-label={t('cinema.genreLabel')} className={SELECT}>
            <option value="">{t('cinema.allGenres')}</option>
            {genres.map((g) => (
              <option key={g} value={g}>
                {genreLabel(g, t)}
              </option>
            ))}
          </select>
          <select
            value={sort}
            onChange={(e) => setSort(e.target.value as CinemaSort)}
            aria-label={t('cinema.sortLabel')}
            className={SELECT}
          >
            <option value="date">{t('cinema.sortDate')}</option>
            <option value="popularity">{t('cinema.sortPopularity')}</option>
            <option value="rating">{t('cinema.sortRating')}</option>
          </select>
          <SyncButton
            label={t('cinema.refresh')}
            tooltip={`${t('cinema.refresh')} · ${lastSync}`}
            busy={loading}
            onClick={() => void load(true)}
          />
        </section>

        {(error || data?.stale) && (
          <div
            role={error ? 'alert' : 'status'}
            className={cn(
              'flex items-center gap-2 rounded-lg border px-3 py-2 text-sm',
              error ? 'border-danger/30 bg-danger/10 text-danger' : 'border-warning/30 bg-warning/10 text-warning',
            )}
          >
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span className="flex-1">
              {error ?? t('cinema.staleData', { time: formatRelative(data!.fetchedAt, locale) })}
            </span>
            <button type="button" onClick={() => void load(true)} disabled={loading} className="rounded px-2 py-0.5 hover:bg-elevated">
              {t('common.retry')}
            </button>
          </div>
        )}

        {data?.keyRejected && (
          <div role="status" className="flex items-center gap-2 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-sm text-warning">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span className="flex-1">{t('cinema.keyRejected')}</span>
            <button type="button" onClick={onOpenSettings} className="rounded px-2 py-0.5 hover:bg-elevated">
              {t('cinema.checkKey')}
            </button>
          </div>
        )}

        {data?.source === 'wikidata' && data.region && !data.keyRejected && (
          <p className="text-xs text-muted">
            {t('cinema.incompleteRegion')}{' '}
            <button type="button" onClick={onOpenSettings} className="text-accent hover:underline">
              {t('cinema.addKey')}
            </button>
          </p>
        )}

        {!data ? (
          loading && (
            <div className="flex flex-col items-center gap-2 py-16 text-sm text-muted">
              <LoaderCircle className="h-6 w-6 animate-spin text-accent" />
              <span>{t('cinema.firstLoad')}</span>
            </div>
          )
        ) : movies.length === 0 ? (
          <div className="flex flex-col items-center gap-2 rounded-2xl border border-line bg-surface/50 px-6 py-14 text-center">
            <Clapperboard className="h-8 w-8 text-muted/60" />
            <h2 className="text-base font-semibold">{t('cinema.empty')}</h2>
            <p className="text-sm text-muted">{t('cinema.emptyHint')}</p>
          </div>
        ) : (
          <div className={cn('space-y-6', loading && 'opacity-60')}>
            {groups.map((group) => (
              <section key={group.key} className="space-y-2.5">
                {sort === 'date' && (
                  <h2 className="text-xs font-semibold uppercase tracking-wider text-muted">
                    {formatReleaseDate(`${group.key}-01`, locale, { month: 'long', year: 'numeric' })}
                    <span className="text-muted/70"> · {group.movies.length}</span>
                  </h2>
                )}
                <div className="grid grid-cols-[repeat(auto-fill,minmax(10rem,1fr))] gap-3">
                  {group.movies.map((m) => (
                    <MovieCard key={m.id} movie={m} onSelect={setSelected} />
                  ))}
                </div>
              </section>
            ))}
          </div>
        )}

        {data && (
          <p className="pb-2 text-center text-[11px] text-muted/70">
            {t(data.source === 'tmdb' ? 'cinema.attributionTmdb' : 'cinema.attributionWikidata')}
          </p>
        )}
        {selected && data && <MovieDetailModal movie={selected} source={data.source} onClose={closeDetail} />}
      </div>
    </div>
  );
}
