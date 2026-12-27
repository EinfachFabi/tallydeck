import { useEffect, useState } from 'react';
import { AlertTriangle, CalendarDays, ExternalLink, Film, LoaderCircle, X } from 'lucide-react';
import type { CinemaSource, Movie, MovieDetail } from '../../types';
import { api } from '../../api';
import { useI18n } from '../../i18n/I18nContext';
import { errorText } from '../../utils/format';
import { countryName, formatReleaseDate, genreLabel } from './cinemaUtils';
import { Poster, RatingBadge } from './MovieCard';

interface MovieDetailModalProps {
  movie: Movie;
  source: CinemaSource;
  onClose: () => void;
}

export function MovieDetailModal({ movie, source, onClose }: MovieDetailModalProps) {
  const { t, locale } = useI18n();
  const [detail, setDetail] = useState<MovieDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  useEffect(() => {
    let cancelled = false;
    setDetail(null);
    setError(null);
    api
      .getMovie(movie.id)
      .then((d) => {
        if (!cancelled) setDetail(d);
      })
      .catch((err) => {
        if (!cancelled) setError(errorText(err, t));
      });
    return () => {
      cancelled = true;
    };
  }, [movie.id, t]);

  const facts = [
    detail?.runtimeMinutes ? [t('cinema.detail.runtime'), t('cinema.detail.minutes', { minutes: detail.runtimeMinutes })] : null,
    detail?.directors.length ? [t('cinema.detail.director'), detail.directors.join(', ')] : null,
    detail?.cast.length ? [t('cinema.detail.cast'), detail.cast.join(', ')] : null,
  ].filter((f) => f !== null);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-xs"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="movie-detail-title"
        onClick={(e) => e.stopPropagation()}
        className="relative flex max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-line bg-surface shadow-2xl"
      >
        <button
          type="button"
          onClick={onClose}
          aria-label={t('common.dismiss')}
          className="absolute right-3 top-3 z-30 rounded-lg bg-black/65 p-1.5 text-white/90 transition-colors hover:bg-black/85 hover:text-white"
        >
          <X className="h-4.5 w-4.5" />
        </button>

        <div className="min-h-0 flex-1 overflow-y-auto">
          {detail?.backdrop && (
            <img src={detail.backdrop} alt="" referrerPolicy="no-referrer" className="h-40 w-full object-cover sm:h-52" />
          )}
          <div className="space-y-5 p-5">
            <div className="flex gap-4 pr-8">
              <Poster src={movie.poster} className="h-36 w-24 shrink-0 rounded-lg border border-line" />
              <div className="min-w-0 space-y-2">
                <h2 id="movie-detail-title" className="text-lg font-bold leading-snug sm:text-xl">
                  {movie.title}
                </h2>
                <p className="flex items-center gap-1.5 text-sm font-medium">
                  <CalendarDays className="h-4 w-4 text-accent" />
                  {formatReleaseDate(movie.releaseDate, locale)}
                  {movie.rating !== null && <RatingBadge rating={movie.rating} className="ml-1 bg-amber-500/15 text-amber-500" />}
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {movie.genres.map((g) => (
                    <span key={g} className="rounded-full border border-line bg-canvas px-2.5 py-0.5 text-xs text-muted">
                      {genreLabel(g, t)}
                    </span>
                  ))}
                </div>
              </div>
            </div>

            {error ? (
              <p role="alert" className="flex items-center gap-2 text-sm text-danger">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                {error}
              </p>
            ) : !detail ? (
              <p className="flex items-center gap-2 text-sm text-muted">
                <LoaderCircle className="h-4 w-4 animate-spin text-accent" />
                {t('common.loading')}
              </p>
            ) : (
              <>
                <p className="text-sm leading-relaxed text-fg/90">
                  {detail.description ?? <span className="italic text-muted">{t('cinema.detail.noDescription')}</span>}
                </p>

                {facts.length > 0 && (
                  <dl className="space-y-1.5 text-sm">
                    {facts.map(([label, value]) => (
                      <div key={label} className="flex gap-3">
                        <dt className="w-24 shrink-0 text-muted">{label}</dt>
                        <dd>{value}</dd>
                      </div>
                    ))}
                  </dl>
                )}

                {detail.releases.length > 0 && (
                  <section>
                    <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-muted">
                      {t('cinema.detail.releases')}
                    </h3>
                    <ul className="grid max-h-48 grid-cols-1 gap-x-6 gap-y-1 overflow-y-auto text-sm sm:grid-cols-2">
                      {detail.releases.map((r) => (
                        <li key={`${r.country}-${r.date}`} className="flex justify-between gap-3">
                          <span className="truncate">{r.country ? countryName(r.country, locale) : t('cinema.detail.noCountry')}</span>
                          <span className="shrink-0 tabular-nums text-muted">{formatReleaseDate(r.date, locale)}</span>
                        </li>
                      ))}
                    </ul>
                  </section>
                )}

                <div className="flex flex-wrap gap-2 border-t border-line pt-4">
                  {detail.trailerUrl && (
                    <a
                      href={detail.trailerUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1.5 rounded-lg bg-accent/15 px-3 py-1.5 text-xs font-semibold text-accent hover:bg-accent/25"
                    >
                      <Film className="h-3.5 w-3.5" />
                      {t('cinema.detail.trailer')}
                    </a>
                  )}
                  <a
                    href={detail.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-canvas px-3 py-1.5 text-xs font-semibold text-muted hover:border-accent hover:text-fg"
                  >
                    {t('cinema.detail.openOn', { site: source === 'tmdb' ? 'TMDB' : 'IMDb' })}
                    <ExternalLink className="h-3.5 w-3.5" />
                  </a>
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
