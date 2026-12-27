import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, CheckCheck, Undo2, X } from 'lucide-react';
import type { CompleteAllResult, Feed, FeedType, Item, ItemsResponse } from '../types';
import { api, UNCATEGORIZED_TOKEN } from '../api';
import { useI18n } from '../i18n/I18nContext';
import { useSettings } from '../context/SettingsContext';
import { useTopics } from '../context/TopicsContext';
import { errorText } from '../utils/format';
import { useLocalStorage } from '../utils/useLocalStorage';
import { StatsBar } from '../components/StatsBar';
import { FilterBar } from '../components/FilterBar';
import { SplitFeedTables } from '../components/SplitFeedTables';

const FavouritesModal = lazy(() =>
  import('../components/FavouritesModal').then((m) => ({ default: m.FavouritesModal })),
);

const COMPLETED_PAGE = 100;
/** How long the undo bar stays visible after "mark all". */
const UNDO_VISIBLE_MS = 30_000;

interface DashboardPageProps {
  type: FeedType;
  /** Changes when a sync happened somewhere -> reload. */
  refreshKey: number;
  onManageFeeds: () => void;
}

export function DashboardPage({ type, refreshKey, onManageFeeds }: DashboardPageProps) {
  const { t } = useI18n();
  const { inboxLimit, completedDays } = useSettings();
  const { reload: reloadTopics } = useTopics();
  const [feeds, setFeeds] = useState<Feed[]>([]);
  const [data, setData] = useState<ItemsResponse | null>(null);
  const [selectedFeedId, setSelectedFeedId] = useState<number | null>(null);
  const [selectedCategory, setSelectedCategory] = useState<string | null>(null);
  const [hideShorts, setHideShorts] = useLocalStorage(`tallydeck.${type}.hideShorts`, type === 'youtube');
  const [completedLimit, setCompletedLimit] = useState(COMPLETED_PAGE);
  const [search, setSearch] = useState('');
  const [syncing, setSyncing] = useState(false);
  const [favouritesOpen, setFavouritesOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastCompleteAll, setLastCompleteAll] = useState<CompleteAllResult | null>(null);
  const requestId = useRef(0);

  const effectiveHideShorts = type === 'youtube' && hideShorts;

  const load = useCallback(async () => {
    const id = ++requestId.current;
    try {
      const [nextFeeds, nextData] = await Promise.all([
        api.getFeeds(type, effectiveHideShorts),
        api.getItems({
          type,
          feedId: selectedFeedId,
          category: selectedCategory,
          hideShorts: effectiveHideShorts,
          inboxLimit,
          completedLimit,
          completedDays,
        }),
      ]);
      if (id !== requestId.current) return; // a newer request is in flight
      setFeeds(nextFeeds);
      setData(nextData);
      setError(null);
    } catch (err) {
      if (id === requestId.current) setError(errorText(err, t));
    }
  }, [type, effectiveHideShorts, selectedFeedId, selectedCategory, inboxLimit, completedLimit, completedDays, t]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  // Refresh when the browser tab becomes visible again (live updates arrive via SSE).
  useEffect(() => {
    const onVisible = () => document.visibilityState === 'visible' && void load();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [load]);

  // If the selected feed or category no longer exists, fall back to "All".
  useEffect(() => {
    if (selectedFeedId !== null && feeds.length > 0 && !feeds.some((f) => f.id === selectedFeedId)) {
      setSelectedFeedId(null);
    }
    if (selectedCategory !== null && feeds.length > 0) {
      const exists =
        selectedCategory === UNCATEGORIZED_TOKEN
          ? feeds.some((f) => !f.category)
          : feeds.some((f) => f.category?.toLowerCase() === selectedCategory.toLowerCase());
      if (!exists) setSelectedCategory(null);
    }
  }, [feeds, selectedFeedId, selectedCategory]);

  const toggle = useCallback(
    async (item: Item, completed: boolean) => {
      // Optimistic: move the row immediately between the two tables.
      setData((prev) => {
        if (!prev) return prev;
        const moved = {
          ...item,
          isCompleted: completed,
          completedAt: completed ? Date.now() : null,
          ...(completed ? { isStarred: false, starredAt: null } : {}),
        };
        return completed
          ? {
              ...prev,
              uncompleted: prev.uncompleted.filter((i) => i.id !== item.id),
              starred: prev.starred.filter((i) => i.id !== item.id),
              completed: [moved, ...prev.completed],
              completedTotal: prev.completedTotal + 1,
            }
          : {
              ...prev,
              completed: prev.completed.filter((i) => i.id !== item.id),
              completedTotal: Math.max(0, prev.completedTotal - 1),
              uncompleted: [moved, ...prev.uncompleted].sort(
                (a, b) => (b.publishedAt ?? b.createdAt) - (a.publishedAt ?? a.createdAt),
              ),
            };
      });
      try {
        await api.setCompleted(item.id, completed);
      } catch (err) {
        setError(errorText(err, t));
      }
      void load(); // refresh stats + counters
    },
    [load, t],
  );

  const toggleStar = useCallback(
    async (item: Item, starred: boolean) => {
      setData((prev) => {
        if (!prev) return prev;
        if (starred) {
          const moved = { ...item, isStarred: true, starredAt: Date.now() };
          return {
            ...prev,
            uncompleted: prev.uncompleted.filter((i) => i.id !== item.id),
            starred: [moved, ...prev.starred.filter((i) => i.id !== item.id)],
          };
        }
        return {
          ...prev,
          starred: prev.starred.filter((i) => i.id !== item.id),
        };
      });
      try {
        await api.setStarred(item.id, starred);
      } catch (err) {
        setError(errorText(err, t));
      }
      void load(); // refresh inbox, favourites, feeds & stats
    },
    [load, t],
  );

  const completeAll = useCallback(async () => {
    const filter = {
      type,
      feedId: selectedFeedId,
      category: selectedCategory,
      hideShorts: effectiveHideShorts,
      search: search.trim() || undefined,
    };
    try {
      // Ask the server: the inbox only shows up to `inboxLimit` items, but all matching ones get marked.
      const { count, maxId } = await api.countUnread(filter);
      if (count > 0) {
        if (!window.confirm(t(`${type}.confirmMarkAll`, { count }))) return;
        const result = await api.completeAll({ ...filter, maxId });
        setLastCompleteAll(result.updated > 0 ? result : null);
      }
    } catch (err) {
      setError(errorText(err, t));
      return;
    }
    void load();
  }, [type, selectedFeedId, selectedCategory, effectiveHideShorts, search, load, t]);

  const undoCompleteAll = useCallback(async () => {
    if (!lastCompleteAll) return;
    try {
      await api.undoCompleteAll(lastCompleteAll);
      setLastCompleteAll(null);
    } catch (err) {
      setError(errorText(err, t));
      return;
    }
    void load();
  }, [lastCompleteAll, load, t]);

  useEffect(() => {
    if (!lastCompleteAll) return;
    const timer = setTimeout(() => setLastCompleteAll(null), UNDO_VISIBLE_MS);
    return () => clearTimeout(timer);
  }, [lastCompleteAll]);

  const addFeed = useCallback(
    async (url: string, category: string | null) => {
      try {
        const result = await api.addFeed(type, url, category);
        await load();
        void reloadTopics();
        return t(`${type}.added`, { title: result.feed.title, count: result.added });
      } catch (err) {
        throw new Error(errorText(err, t));
      }
    },
    [type, load, reloadTopics, t],
  );

  const syncFeeds = useCallback(async () => {
    setSyncing(true);
    try {
      await api.sync({ type });
    } catch (err) {
      setError(errorText(err, t));
    } finally {
      setSyncing(false);
      await load();
    }
  }, [type, load, t]);

  // Client-side title/channel/topic search on top of the server-side filters.
  const query = search.trim().toLowerCase();
  const filtered = useMemo(() => {
    const match = (i: Item) =>
      !query ||
      i.title.toLowerCase().includes(query) ||
      i.feedTitle.toLowerCase().includes(query) ||
      (i.feedCategory?.toLowerCase().includes(query) ?? false);
    return {
      uncompleted: (data?.uncompleted ?? []).filter(match),
      completed: (data?.completed ?? []).filter(match),
    };
  }, [data, query]);

  return (
    <div className="mx-auto flex max-w-[1800px] flex-col gap-3.5 p-4 md:p-5 xl:h-full xl:overflow-hidden">
      <StatsBar type={type} stats={data?.stats ?? null} />

      <FilterBar
        type={type}
        feeds={feeds}
        selectedFeedId={selectedFeedId}
        onSelect={setSelectedFeedId}
        selectedCategory={selectedCategory}
        onSelectCategory={setSelectedCategory}
        onAdd={addFeed}
        hideShorts={hideShorts}
        onHideShortsChange={setHideShorts}
        search={search}
        onSearchChange={setSearch}
        onManageFeeds={onManageFeeds}
      />

      {error && (
        <div className="flex items-center gap-2 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-sm text-danger">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span className="flex-1">{error}</span>
          <button type="button" onClick={() => void load()} className="rounded px-2 py-0.5 hover:bg-danger/20">
            {t('common.retry')}
          </button>
        </div>
      )}

      {lastCompleteAll && (
        <div
          role="status"
          className="flex items-center gap-2 rounded-lg border border-success/30 bg-success/10 px-3 py-2 text-sm"
        >
          <CheckCheck className="h-4 w-4 shrink-0 text-success" />
          <span className="flex-1">{t(`${type}.markedAll`, { count: lastCompleteAll.updated })}</span>
          <button
            type="button"
            onClick={() => void undoCompleteAll()}
            className="flex items-center gap-1.5 rounded px-2 py-0.5 font-medium text-success hover:bg-success/20"
          >
            <Undo2 className="h-4 w-4" />
            {t('common.undoAll')}
          </button>
          <button
            type="button"
            onClick={() => setLastCompleteAll(null)}
            aria-label={t('common.dismiss')}
            className="rounded p-1 text-muted hover:bg-elevated hover:text-fg"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      <SplitFeedTables
        type={type}
        uncompleted={filtered.uncompleted}
        completed={filtered.completed}
        completedTotal={query ? filtered.completed.length : (data?.completedTotal ?? 0)}
        completedDays={completedDays}
        starredCount={data?.starred.length ?? 0}
        onToggle={toggle}
        onStar={toggleStar}
        onOpenFavourites={() => setFavouritesOpen(true)}
        onCompleteAll={completeAll}
        onSync={() => void syncFeeds()}
        syncing={syncing}
        onLoadMore={() => setCompletedLimit((l) => l + COMPLETED_PAGE)}
        searching={Boolean(query)}
      />

      {favouritesOpen && (
        <Suspense fallback={null}>
          <FavouritesModal
            open={favouritesOpen}
            type={type}
            items={data?.starred ?? []}
            onMarkDone={(item) => void toggle(item, true)}
            onUnstar={(item) => void toggleStar(item, false)}
            onClose={() => setFavouritesOpen(false)}
          />
        </Suspense>
      )}
    </div>
  );
}
