import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import App from '../App';
import { CLIENT_ID } from '../api';
import { AuthProvider } from '../context/AuthContext';
import { SettingsProvider } from '../context/SettingsContext';
import { I18nProvider } from '../i18n/I18nContext';

/** Minimal in-memory backend: 150 unread items on the server, of which only one is displayed. */
let server: { authEnabled: boolean; signedIn: boolean; unread: number; calls: { path: string; body: unknown }[] };
let sources: FakeEventSource[];

class FakeEventSource extends EventTarget {
  onerror: (() => void) | null = null;
  constructor() {
    super();
    sources.push(this);
  }
  close() {}
  push(type: string, detail: object) {
    this.dispatchEvent(new MessageEvent(type, { data: JSON.stringify({ type, detail }) }));
  }
}

const item = {
  id: 1, feedId: 1, feedTitle: 'News', feedIconUrl: null, feedCategory: null, externalId: 'a', title: 'Visible article',
  url: 'https://example.com', thumbnailUrl: null, author: null, summary: null, publishedAt: 1, isShort: false,
  isCompleted: false, completedAt: null, isStarred: false, starredAt: null, createdAt: 1,
};
const stats = {
  totalCompleted: 0, completedThisWeek: 0, completedLastWeek: 0, avgPerWeek: 0, pendingCount: 0, feedCount: 1,
  weekly: [0, 0, 0, 0, 0, 0, 0, 0],
};

function respond(path: string, body: { password?: string }): [number, unknown] {
  if (path === '/api/auth') return [200, { enabled: server.authEnabled, authenticated: !server.authEnabled || server.signedIn }];
  if (path === '/api/auth/login') {
    if (body.password !== 'secret') return [401, { error: 'invalid_credentials' }];
    server.signedIn = true;
    return [200, { enabled: true, authenticated: true }];
  }
  if (path === '/api/auth/logout') {
    server.signedIn = false;
    return [204, null];
  }
  if (server.authEnabled && !server.signedIn) return [401, { error: 'unauthorized' }];
  switch (path) {
    case '/api/feeds': return [200, { feeds: [] }];
    case '/api/topics': return [200, { topics: [] }];
    case '/api/items':
      return [200, { uncompleted: server.unread ? [item] : [], completed: [], completedTotal: 0, starred: [], stats }];
    case '/api/items/unread-count': return [200, { count: server.unread, maxId: 150 }];
    case '/api/items/complete-all':
      server.unread = 0;
      return [200, { updated: 150, ids: [1], completedAt: 42 }];
    case '/api/items/complete-all/undo':
      server.unread = 150;
      return [200, { updated: 150 }];
    default: return [404, { error: 'not_found' }];
  }
}

const callsTo = (path: string) => server.calls.filter((c) => c.path === path);

beforeEach(() => {
  localStorage.clear();
  sources = [];
  server = { authEnabled: false, signedIn: false, unread: 150, calls: [] };
  vi.stubGlobal('EventSource', FakeEventSource);
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const body = init.body ? JSON.parse(String(init.body)) : {};
    const path = url.split('?')[0];
    server.calls.push({ path, body });
    const [status, data] = respond(path, body);
    return new Response(status === 204 ? null : JSON.stringify(data), { status });
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function renderApp() {
  render(
    <I18nProvider>
      <SettingsProvider>
        <AuthProvider>
          <MemoryRouter initialEntries={['/rss']}>
            <App />
          </MemoryRouter>
        </AuthProvider>
      </SettingsProvider>
    </I18nProvider>,
  );
}

test('without a server password the app opens directly and offers no sign-out', async () => {
  renderApp();
  await screen.findByText('Visible article');
  expect(screen.queryByLabelText('Sign out')).toBeNull();
});

test('login: wrong password, success, sign-out, and expired session', async () => {
  server.authEnabled = true;
  const user = userEvent.setup();
  renderApp();

  await user.type(await screen.findByLabelText('Password'), 'wrong{Enter}');
  expect((await screen.findByRole('alert')).textContent).toBe('Wrong password.');
  expect(callsTo('/api/items')).toHaveLength(0);

  await user.type(screen.getByLabelText('Password'), 'secret{Enter}');
  await screen.findByText('Visible article');

  await user.click(screen.getByLabelText('Sign out'));
  await user.type(await screen.findByLabelText('Password'), 'secret{Enter}');
  await screen.findByText('Visible article');

  server.signedIn = false; // e.g. password changed on the server
  sources.at(-1)!.push('feeds', {});
  await screen.findByLabelText('Password');
});

test('mark all: confirms the real server count, sends the search, and can be undone', async () => {
  const confirm = vi.fn<(message?: string) => boolean>(() => true);
  vi.stubGlobal('confirm', confirm);
  const user = userEvent.setup();
  renderApp();
  await screen.findByText('Visible article');
  await user.type(screen.getByPlaceholderText('Search titles or channels…'), 'visible');
  await user.click(screen.getByText('Mark all as read'));

  await screen.findByText('Marked 150 articles as read.');
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining('150'));
  expect(callsTo('/api/items/complete-all')[0].body).toMatchObject({ type: 'rss', search: 'visible', maxId: 150 });
  await waitFor(() => expect(screen.queryByText('Visible article')).toBeNull());

  await user.click(screen.getByText('Undo'));
  await screen.findByText('Visible article');
  expect(callsTo('/api/items/complete-all/undo')[0].body).toEqual({ ids: [1], completedAt: 42 });
});

test('item changes from other devices reload the list, own changes do not', async () => {
  renderApp();
  await screen.findByText('Visible article');
  const before = callsTo('/api/items').length;

  sources.at(-1)!.push('items', { origin: CLIENT_ID });
  await new Promise((r) => setTimeout(r, 30));
  expect(callsTo('/api/items')).toHaveLength(before);

  server.unread = 0;
  sources.at(-1)!.push('items', { origin: 'another-tab' });
  await waitFor(() => expect(screen.queryByText('Visible article')).toBeNull());
});
