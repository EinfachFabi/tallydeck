import { useEffect, useMemo, useState } from 'react';
import { Check, ExternalLink, Search, Star, X } from 'lucide-react';
import type { FeedType, Item } from '../types';
import { useI18n } from '../i18n/I18nContext';
import { useSettings } from '../context/SettingsContext';
import { cn, formatDateTime, formatRelative } from '../utils/format';
import { ItemCell } from './SplitFeedTables';

interface FavouritesModalProps {
  open: boolean;
  type: FeedType;
  items: Item[];
  onMarkDone: (item: Item) => void;
  onUnstar: (item: Item) => void;
  onClose: () => void;
}

const TH =
  'sticky top-0 z-10 bg-surface/95 px-3 py-2.5 text-left text-[11px] font-semibold uppercase tracking-wide text-muted backdrop-blur';

export function FavouritesModal({ open, type, items, onMarkDone, onUnstar, onClose }: FavouritesModalProps) {
  const { t, locale } = useI18n();
  const { viewDensity } = useSettings();
  const compact = viewDensity === 'compact';
  const [search, setSearch] = useState('');

  useEffect(() => {
    if (!open) return;
    setSearch('');
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  const query = search.trim().toLowerCase();
  const filtered = useMemo(() => {
    if (!query) return items;
    return items.filter(
      (item) =>
        item.title.toLowerCase().includes(query) ||
        item.feedTitle.toLowerCase().includes(query) ||
        (item.feedCategory?.toLowerCase().includes(query) ?? false),
    );
  }, [items, query]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-xs"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="favourites-modal-title"
        className="flex h-[48rem] max-h-[92vh] w-full max-w-5xl animate-fade-in flex-col overflow-hidden rounded-2xl border border-line bg-surface shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-line px-6 py-4">
          <div className="flex items-center gap-2.5">
            <Star className="h-5 w-5 shrink-0 fill-yellow text-yellow" />
            <h2 id="favourites-modal-title" className="text-lg font-semibold">
              {t(`favourites.${type}Title`)}
            </h2>
            <span className="rounded-full bg-yellow/15 px-2.5 py-0.5 text-xs font-semibold tabular-nums text-yellow">
              {items.length}
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg bg-danger p-1.5 text-white transition-colors hover:bg-danger/80"
            aria-label={t('settings.close')}
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Search & retention hint */}
        {items.length > 0 && (
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-line bg-canvas/40 px-6 py-3">
            <div className="relative min-w-[14rem] flex-1 sm:max-w-sm">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
              <input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={t('favourites.searchPlaceholder')}
                className="h-9 w-full rounded-lg border border-line bg-canvas pl-9 pr-8 text-sm placeholder:text-muted/70 focus:border-accent focus:outline-none"
              />
              {search && (
                <button
                  type="button"
                  onClick={() => setSearch('')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md p-0.5 text-muted hover:bg-elevated hover:text-fg"
                  aria-label={t('common.clearSearch')}
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
            <p className="text-xs text-muted">{t('favourites.hint')}</p>
          </div>
        )}

        {/* Body */}
        <div className="min-h-0 flex-1 overflow-y-auto">
          {items.length === 0 ? (
            <div className="flex h-full min-h-48 flex-col items-center justify-center gap-3 px-6 py-12 text-center text-sm text-muted">
              <Star className="h-10 w-10 text-yellow/60" />
              <p className="max-w-sm">{t(`favourites.${type}Empty`)}</p>
            </div>
          ) : filtered.length === 0 ? (
            <div className="flex h-full min-h-48 flex-col items-center justify-center gap-2.5 px-6 py-12 text-center text-sm text-muted">
              <p className="max-w-xs">{t('common.noResults')}</p>
            </div>
          ) : (
            <table className="w-full table-fixed border-collapse">
              <thead>
                <tr>
                  <th className={cn(TH, 'w-16 pl-6')} aria-label={t(`${type}.markDone`)} />
                  <th className={cn(TH, 'pl-2')}>{t('common.item')}</th>
                  <th className={cn(TH, 'hidden w-32 sm:table-cell')}>{t('common.published')}</th>
                  <th className={cn(TH, compact ? 'w-24 pr-6' : 'w-28 pr-6')} />
                </tr>
              </thead>
              <tbody>
                {filtered.map((item) => (
                  <tr key={item.id} className="group animate-fade-in border-t border-line/60 hover:bg-elevated/55">
                    <td className={cn('pl-6 pr-2 align-middle', compact ? 'py-2' : 'py-3')}>
                      <button
                        type="button"
                        onClick={() => onMarkDone(item)}
                        title={t(`${type}.markDone`)}
                        aria-label={t(`${type}.markDone`)}
                        className={cn(
                          'flex items-center justify-center rounded-lg border-2 border-line bg-canvas/70 text-muted/60 transition-all hover:scale-105 hover:border-success hover:bg-success/20 hover:text-success',
                          compact ? 'h-7 w-7' : 'h-9 w-9',
                        )}
                      >
                        <Check className={cn('stroke-[2.5]', compact ? 'h-4 w-4' : 'h-5 w-5')} />
                      </button>
                    </td>
                    <td className={cn('pl-2 pr-3', compact ? 'py-2' : 'py-3')}>
                      <ItemCell item={item} type={type} density={viewDensity} />
                    </td>
                    <td
                      className={cn('hidden px-3 text-xs text-muted sm:table-cell', compact ? 'py-2' : 'py-3')}
                      title={formatDateTime(item.publishedAt, locale)}
                    >
                      {formatRelative(item.publishedAt ?? item.createdAt, locale)}
                    </td>
                    <td className={cn('pr-6 text-right align-middle', compact ? 'py-2' : 'py-3')}>
                      <div className="inline-flex items-center justify-end gap-1">
                        <button
                          type="button"
                          onClick={() => onUnstar(item)}
                          title={t('favourites.remove')}
                          aria-label={t('favourites.remove')}
                          className={cn(
                            'inline-flex items-center justify-center rounded-lg text-yellow transition-colors hover:bg-yellow/15',
                            compact ? 'h-7 w-7' : 'h-9 w-9',
                          )}
                        >
                          <Star className={cn('fill-yellow', compact ? 'h-4 w-4' : 'h-5 w-5')} />
                        </button>
                        <a
                          href={item.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          title={t('common.open')}
                          aria-label={t('common.open')}
                          className={cn(
                            'inline-flex items-center justify-center rounded-lg text-muted transition-colors hover:bg-elevated hover:text-accent',
                            compact ? 'h-7 w-7' : 'h-9 w-9',
                          )}
                        >
                          <ExternalLink className={compact ? 'h-4 w-4' : 'h-5 w-5'} />
                        </a>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  );
}
