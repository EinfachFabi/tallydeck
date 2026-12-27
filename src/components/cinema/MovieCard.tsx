import { useState } from 'react';
import { CalendarDays, Clapperboard, Star } from 'lucide-react';
import type { Movie } from '../../types';
import { useI18n } from '../../i18n/I18nContext';
import { cn, formatNumber } from '../../utils/format';
import { formatReleaseDate, genreLabel } from './cinemaUtils';

export function Poster({ src, className }: { src: string | null; className?: string }) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  if (!src || failedSrc === src) {
    return (
      <div className={cn('flex items-center justify-center bg-elevated text-muted/50', className)}>
        <Clapperboard className="h-8 w-8" />
      </div>
    );
  }
  return (
    <img
      src={src}
      alt=""
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      onError={() => setFailedSrc(src)}
      className={cn('object-cover', className)}
    />
  );
}

export function RatingBadge({ rating, className }: { rating: number; className?: string }) {
  const { t, locale } = useI18n();
  return (
    <span
      title={t('cinema.ratingTitle')}
      className={cn('inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-semibold tabular-nums', className)}
    >
      <Star className="h-3 w-3 fill-current" />
      {formatNumber(rating, locale)}
    </span>
  );
}

export function MovieCard({ movie, onSelect }: { movie: Movie; onSelect: (movie: Movie) => void }) {
  const { t, locale } = useI18n();
  return (
    <button
      type="button"
      onClick={() => onSelect(movie)}
      className="group flex flex-col overflow-hidden rounded-xl border border-line bg-surface text-left transition-colors hover:border-accent/70"
    >
      <span className="relative block w-full">
        <Poster src={movie.poster} className="aspect-2/3 w-full" />
        {movie.rating !== null && (
          <RatingBadge rating={movie.rating} className="absolute right-2 top-2 bg-black/75 text-amber-400" />
        )}
      </span>
      <span className="flex flex-1 flex-col gap-1 p-2.5">
        <span className="line-clamp-2 text-sm font-semibold leading-snug group-hover:text-accent">{movie.title}</span>
        <span className="flex items-center gap-1.5 text-xs font-medium">
          <CalendarDays className="h-3.5 w-3.5 shrink-0 text-accent" />
          {formatReleaseDate(movie.releaseDate, locale)}
        </span>
        {movie.genres.length > 0 && (
          <span className="truncate text-[11px] text-muted">
            {movie.genres
              .slice(0, 3)
              .map((g) => genreLabel(g, t))
              .join(', ')}
          </span>
        )}
      </span>
    </button>
  );
}
