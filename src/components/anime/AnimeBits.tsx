import { useState, type ReactNode } from 'react';
import { PlayCircle, Star, Tv } from 'lucide-react';
import type { AnimeLink, AnimeMedia } from '../../types';
import { useI18n } from '../../i18n/I18nContext';
import { cn } from '../../utils/format';
import { formatStarValue, scoreTooltip } from './animeUtils';

export function Cover({ media, className }: { media: AnimeMedia; className?: string }) {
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

export function StarBadge({ media, locale }: { media: AnimeMedia; locale: string }) {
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
export function FiveStarDisplay({ media, locale }: { media: AnimeMedia; locale: string }) {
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

export function StreamBadges({ links, max = 3 }: { links: AnimeLink[]; max?: number }) {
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

export function Segmented<T extends string>({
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

export function Chip({ active, onClick, children }: { active: boolean; onClick: () => void; children: ReactNode }) {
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

export function EmptyState({ title, hint }: { title: string; hint: string }) {
  return (
    <div className="flex flex-col items-center justify-center rounded-2xl border border-line bg-surface/50 px-6 py-14 text-center">
      <Tv className="h-8 w-8 text-muted/60" />
      <h2 className="mt-3 text-base font-semibold">{title}</h2>
      <p className="mt-1 max-w-md text-sm text-muted">{hint}</p>
    </div>
  );
}
