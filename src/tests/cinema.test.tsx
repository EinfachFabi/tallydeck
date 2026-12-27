import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { ApiSettings } from '../components/ApiSettings';
import { I18nProvider } from '../i18n/I18nContext';
import { CinemaPage } from '../pages/CinemaPage';

const movie = (id: string, title: string, releaseDate: string, genre: string) => ({
  id, title, releaseDate, genres: [genre], poster: null, rating: 7.5, popularity: 1,
});
const movies = [
  movie('tt1', 'Running Movie', '2027-01-05', 'Drama'),
  movie('tt2', 'Next Movie', '2027-02-01', 'Action'),
  movie('tt3', 'Later Movie', '2027-03-01', 'Drama'),
];
let requests: string[];
let keyOrigin: 'settings' | null;
let keyRejected: boolean;

beforeEach(() => {
  localStorage.clear();
  requests = [];
  keyOrigin = null;
  keyRejected = false;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    requests.push(`${init.method} ${url}`);
    if (url.startsWith('/api/cinema/movies/')) {
      return Response.json({
        ...movies[1], backdrop: null, description: 'The plot', runtimeMinutes: 100, directors: ['Jane Doe'], cast: [],
        trailerUrl: null, url: 'https://www.imdb.com/title/tt2/', releases: [{ country: 'DE', date: '2027-02-01' }],
      });
    }
    if (url === '/api/cinema/tmdb-key') {
      if (init.method === 'PUT' && !String(init.body).includes('good')) {
        return Response.json({ error: 'tmdb_key_invalid' }, { status: 400 });
      }
      keyOrigin = init.method === 'PUT' ? 'settings' : null;
    }
    if (url.startsWith('/api/cinema/')) return Response.json({ source: keyOrigin ? 'tmdb' : 'wikidata', tmdbKey: keyOrigin, keyRejected });
    const region = new URL(url, 'http://x').searchParams.get('region');
    return Response.json({ source: 'wikidata', region, movies, today: '2027-01-10', fetchedAt: Date.now(), stale: false, keyRejected });
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test('splits running and upcoming movies, filters by genre and country, and shows details', async () => {
  const user = userEvent.setup();
  const onOpenSettings = vi.fn<() => void>();
  render(<I18nProvider><CinemaPage refreshKey={0} onOpenSettings={onOpenSettings} /></I18nProvider>);

  await screen.findByText('Next Movie');
  expect(screen.queryByText('Running Movie')).toBeNull();
  expect(screen.getByText('February 2027')).toBeTruthy();
  await user.selectOptions(screen.getByLabelText('Genre'), 'Drama');
  expect(screen.queryByText('Next Movie')).toBeNull();
  await user.selectOptions(screen.getByLabelText('Genre'), '');

  await user.click(screen.getByText('Next Movie'));
  await screen.findByText('The plot');
  expect(screen.getByRole('dialog').textContent).toContain('Germany');
  await user.keyboard('{Escape}');
  expect(screen.queryByRole('dialog')).toBeNull();

  await user.selectOptions(screen.getByLabelText('Country'), 'DE');
  await waitFor(() => expect(requests).toContain('GET /api/cinema?region=DE'));
  await user.click(await screen.findByText('Add a free key in the settings'));
  expect(onOpenSettings).toHaveBeenCalledOnce();

  await user.click(screen.getByText('In cinemas'));
  expect(screen.getByText('Running Movie')).toBeTruthy();
});

test('settings: rejects a wrong key, saves a valid one without showing it, and removes it', async () => {
  const user = userEvent.setup();
  render(<I18nProvider><ApiSettings /></I18nProvider>);
  const input = await screen.findByLabelText<HTMLInputElement>('TMDB API key (optional)');
  await user.type(input, 'wrong{Enter}');
  await screen.findByText('TMDB does not accept this key. Please check it.');
  await user.clear(input);
  await user.type(input, 'good{Enter}');
  await screen.findByText('Key saved');
  expect(input.value).toBe('');
  await user.click(screen.getByText('Remove'));
  await waitFor(() => expect(screen.queryByText('Key saved')).toBeNull());
});

test('shows a hint in the tab and in the settings when TMDB rejects the key', async () => {
  const user = userEvent.setup();
  keyOrigin = 'settings';
  keyRejected = true;
  const onOpenSettings = vi.fn<() => void>();
  render(<I18nProvider><CinemaPage refreshKey={0} onOpenSettings={onOpenSettings} /><ApiSettings /></I18nProvider>);
  await screen.findByText('TMDB rejected the API key. Wikidata is used for now.');
  await screen.findByText('Key rejected by TMDB');
  expect(screen.queryByText('Key saved')).toBeNull();
  expect(screen.getByText('Next Movie')).toBeTruthy();
  await user.click(screen.getByText('Check key'));
  expect(onOpenSettings).toHaveBeenCalledOnce();
});
