import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import type { FeedType, VersionInfo } from './types';
import type { SettingsTab } from './components/SettingsModal';
import { Sidebar } from './components/Sidebar';
import { TopBar } from './components/TopBar';
import { DashboardPage } from './pages/DashboardPage';
import { TopicsProvider } from './context/TopicsContext';
import { api, CLIENT_ID } from './api';
import { useLocalStorage } from './utils/useLocalStorage';

const TwitchPage = lazy(() => import('./pages/TwitchPage').then((m) => ({ default: m.TwitchPage })));
const AnimePage = lazy(() => import('./pages/AnimePage').then((m) => ({ default: m.AnimePage })));
const CinemaPage = lazy(() => import('./pages/CinemaPage').then((m) => ({ default: m.CinemaPage })));
const SettingsModal = lazy(() => import('./components/SettingsModal').then((m) => ({ default: m.SettingsModal })));

const FALLBACK_HEALTH_POLL_MS = 60_000;
const VERSION_POLL_MS = 6 * 60 * 60 * 1000;

function RouteFallback() {
  return (
    <div className="flex h-full items-center justify-center p-8">
      <div className="h-6 w-6 animate-spin rounded-full border-2 border-line border-t-accent" />
    </div>
  );
}

export default function App() {
  const location = useLocation();
  const activeFeedType: FeedType = location.pathname.startsWith('/rss') ? 'rss' : 'youtube';

  const [collapsed, setCollapsed] = useLocalStorage('tallydeck.sidebarCollapsed', false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab | null>(null);
  const [versionInfo, setVersionInfo] = useState<VersionInfo | null>(null);
  /** Incremented whenever data may have changed (manual, OPML import, or background sync) -> pages reload. */
  const [refreshKey, setRefreshKey] = useState(0);
  /** Incremented when another tab or device changed items; topics do not need a reload then. */
  const [itemsKey, setItemsKey] = useState(0);
  const [twitchRefreshKey, setTwitchRefreshKey] = useState(0);
  const [animeRefreshKey, setAnimeRefreshKey] = useState(0);
  const [cinemaRefreshKey, setCinemaRefreshKey] = useState(0);
  const knownSyncAt = useRef<number | null>(null);
  const knownTwitchSyncAt = useRef<number | null>(null);
  const knownAnimeSyncAt = useRef<number | null>(null);

  const checkHealth = useCallback(async () => {
    try {
      const health = await api.health();
      if (health.lastSyncAt && knownSyncAt.current !== null && health.lastSyncAt !== knownSyncAt.current) {
        setRefreshKey((k) => k + 1);
      }
      knownSyncAt.current = health.lastSyncAt ?? 0;

      if (
        health.lastTwitchSyncAt &&
        knownTwitchSyncAt.current !== null &&
        health.lastTwitchSyncAt !== knownTwitchSyncAt.current
      ) {
        setTwitchRefreshKey((k) => k + 1);
      }
      knownTwitchSyncAt.current = health.lastTwitchSyncAt ?? 0;

      if (
        health.lastAnimeSyncAt &&
        knownAnimeSyncAt.current !== null &&
        health.lastAnimeSyncAt !== knownAnimeSyncAt.current
      ) {
        setAnimeRefreshKey((k) => k + 1);
      }
      knownAnimeSyncAt.current = health.lastAnimeSyncAt ?? 0;
    } catch {
      /* server temporarily unavailable */
    }
  }, []);

  // Subscribe to Server-Sent Events for instant sync updates; only fall back to health polling if SSE fails.
  useEffect(() => {
    let fallbackTimer: ReturnType<typeof setInterval> | null = null;
    const startFallback = () => {
      if (fallbackTimer) return;
      void checkHealth();
      fallbackTimer = setInterval(checkHealth, FALLBACK_HEALTH_POLL_MS);
    };
    const stopFallback = () => {
      if (!fallbackTimer) return;
      clearInterval(fallbackTimer);
      fallbackTimer = null;
    };

    if (typeof EventSource === 'undefined') {
      startFallback();
      return stopFallback;
    }

    const es = new EventSource('/api/events');
    es.addEventListener('ready', stopFallback);
    es.addEventListener('feeds', () => setRefreshKey((k) => k + 1));
    es.addEventListener('items', (e) => {
      const { detail } = JSON.parse((e as MessageEvent<string>).data) as { detail?: { origin?: string } };
      if (detail?.origin !== CLIENT_ID) setItemsKey((k) => k + 1);
    });
    es.addEventListener('topics', () => setRefreshKey((k) => k + 1));
    es.addEventListener('settings', () => setRefreshKey((k) => k + 1));
    es.addEventListener('twitch', () => setTwitchRefreshKey((k) => k + 1));
    es.addEventListener('anime', () => setAnimeRefreshKey((k) => k + 1));
    es.addEventListener('cinema', () => setCinemaRefreshKey((k) => k + 1));
    es.onerror = () => {
      startFallback();
    };

    return () => {
      es.close();
      stopFallback();
    };
  }, [checkHealth]);

  // Defer the non-critical version check until after initial paint so first load stays snappy.
  useEffect(() => {
    const fetchVersion = () => {
      api
        .version()
        .then(setVersionInfo)
        .catch(() => {
          /* ignore if server unavailable */
        });
    };
    const deferTimer = setTimeout(fetchVersion, 1_500);
    const intervalId = setInterval(fetchVersion, VERSION_POLL_MS);
    return () => {
      clearTimeout(deferTimer);
      clearInterval(intervalId);
    };
  }, []);

  return (
    <TopicsProvider refreshKey={refreshKey}>
      <div className="flex h-full overflow-hidden">
        <Sidebar
          collapsed={collapsed}
          onToggle={() => setCollapsed((c) => !c)}
          onOpenSettings={() => setSettingsTab('appearance')}
          versionInfo={versionInfo}
        />
        <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
          <TopBar />
          <main className="flex-1 min-h-0 overflow-y-auto xl:overflow-hidden">
            <Suspense fallback={<RouteFallback />}>
              <Routes>
                <Route path="/" element={<Navigate to="/rss" replace />} />
                <Route
                  path="/youtube"
                  element={
                    <DashboardPage
                      key="youtube"
                      type="youtube"
                      refreshKey={refreshKey + itemsKey}
                      onManageFeeds={() => setSettingsTab('manage')}
                    />
                  }
                />
                <Route
                  path="/rss"
                  element={
                    <DashboardPage
                      key="rss"
                      type="rss"
                      refreshKey={refreshKey + itemsKey}
                      onManageFeeds={() => setSettingsTab('manage')}
                    />
                  }
                />
                <Route path="/twitch" element={<TwitchPage refreshKey={twitchRefreshKey} />} />
                <Route path="/anime" element={<AnimePage refreshKey={animeRefreshKey} />} />
                <Route
                  path="/cinema"
                  element={<CinemaPage refreshKey={cinemaRefreshKey} onOpenSettings={() => setSettingsTab('api')} />}
                />
                <Route path="*" element={<Navigate to="/rss" replace />} />
              </Routes>
            </Suspense>
          </main>
        </div>
        {settingsTab !== null && (
          <Suspense fallback={null}>
            <SettingsModal
              open={true}
              initialTab={settingsTab}
              activeFeedType={activeFeedType}
              versionInfo={versionInfo}
              onVersionChange={setVersionInfo}
              onClose={() => setSettingsTab(null)}
              onImported={() => {
                setRefreshKey((k) => k + 1);
                setTwitchRefreshKey((k) => k + 1);
                setAnimeRefreshKey((k) => k + 1);
              }}
            />
          </Suspense>
        )}
      </div>
    </TopicsProvider>
  );
}
