<h1 align="center">
  <img src="static/favicon.svg" alt="Tallydeck Logo" width="32" height="32" align="absmiddle" /> Tallydeck
</h1>

<p align="center">
  <strong>Your feeds, tallied.</strong>
</p>

<p align="center">
  A self-hosted inbox-zero dashboard for <strong>RSS/Atom news feeds</strong>, <strong>YouTube channels</strong>, <strong>Twitch streams</strong>, <strong>new anime releases</strong>, and <strong>cinema movies</strong> — featuring a warm Monokai dark theme and full <strong>Docker</strong> support on port <code>5555</code>.
</p>

<p align="center">
  <img src=".github/screenshot.png" alt="Tallydeck Dashboard" width="100%" />
</p>

---

## Features

- **Two-Table Inbox-Zero Workflow:** Unread videos and news on the left, recently watched/read items on the right with one-click **Undo**, while keeping lifetime stats and duplicate protection in SQLite.
- **YouTube Without API Key & RSS Auto-Discovery:** Paste any YouTube channel link (`@handle`, `/channel/UC…`, or video URL) or website/feed URL – TallyDeck resolves the feed automatically and includes a **Hide Shorts** toggle.
- **Twitch Live Streams Tab (Zero Setup):** Track your favorite Twitch streamers as responsive 16:9 tiles showing live thumbnails, viewer counts, current game/category, and stream uptime – no API key or Twitch account required. Includes search, an **Online only / All channels** toggle, and configurable polling (minimum 15 min).
- **Anime Overview & Release Schedule (Zero Setup):** Browse new anime episodes in a weekly calendar or list view alongside an **Upcoming Anime** overview – powered by the public AniList API with no API key required. Includes automatic timezone conversion, rating, genre, language & stream filters, detail views with trailers and auto-translated synopses, and configurable polling (30 or 60 min).
- **Cinema (Zero Setup):** See movies currently in cinemas and upcoming releases, worldwide or for a selected country. Includes search, genre filter, sorting by date, popularity, or rating, detail views with trailers and release dates per country, and a configurable sync interval (1–7 days). No API key required; an optional free TMDB key adds more complete dates for single countries, see [Cinema Data Sources](#cinema-data-sources).
- **Topics & Tag Grouping:** Organize YouTube channels and RSS feeds by color-coded topics (e.g. *Tech*, *Gaming*, *Homelab*, *News*) with instant topic filters.
- **Statistics & Weekly Trend:** Tracks total watched/read, weekly progress vs. last week, weekly average, unread count, and an 8-week bar chart.
- **Customizable Settings Menu:**
  - **Themes & Layout:** Dark/Light mode, 5 color themes (*Monokai*, *Dracula*, *Nord*, *Catppuccin*, *Gruvbox*), and *Comfortable* or *Compact* table view.
  - **Sync & Inbox Control:** Configurable background sync intervals (feeds, Twitch, Anime & Cinema), inbox display limits, history retention days, and optional auto-cleanup for old unread items.
  - **Backups, OPML & Twitch Import/Export:** Full database JSON backup & restore, separate OPML 2.0 import/export for YouTube and RSS, plus JSON/text import & export for Twitch channels.
- **Optional Login:** Protect the UI and API with a single password (`AUTH_PASSWORD`).
- **Multilingual UI:** English (default) and German included.

---

## Run with Docker

TallyDeck runs in a single container on port **`5555`** and stores its SQLite database in `/app/data/tallydeck.db`. Multi-architecture images (`linux/amd64` and `linux/arm64`) are published automatically to the GitHub Container Registry (`ghcr.io`).

### Option 1: `docker run` (Pre-built Image)

```bash
docker run -d \
  --name tallydeck \
  -p 5555:5555 \
  -v tallydeck-data:/app/data \
  -e PORT=5555 \
  --restart unless-stopped \
  ghcr.io/einfachfabi/tallydeck:latest
```

Then open **<http://localhost:5555>** in your browser.

### Option 2: `docker compose` (Pre-built Image)

Save this as `docker-compose.yml` and run `docker compose up -d`:

```yaml
services:
  tallydeck:
    image: ghcr.io/einfachfabi/tallydeck:latest
    container_name: tallydeck
    ports:
      - "5555:5555"
    volumes:
      - tallydeck-data:/app/data
    environment:
      - PORT=5555
      - DB_PATH=/app/data/tallydeck.db
      # Optional login: set AUTH_PASSWORD in a .env file next to this file (empty = no login)
      - AUTH_PASSWORD=${AUTH_PASSWORD:-}
    restart: unless-stopped

volumes:
  tallydeck-data:
```

**Optional password:** To require a login, create a file named `.env` in the same folder as `docker-compose.yml`:

```env
AUTH_PASSWORD='choose-a-long-password'
```

Then run `docker compose up -d` again to apply it. Without a `.env` file, TallyDeck starts without a login. The single quotes keep characters such as `$` and `#` intact. Do not commit the `.env` file to Git. See [Login](#login-optional) for details.

### Option 3: Build Locally with Docker Compose

If you cloned this repository and want to build the image locally:

```bash
git clone https://github.com/EinfachFabi/tallydeck.git
cd tallydeck
docker compose up -d --build
```

The included `docker-compose.yml` supports the same optional `.env` file for a password as Option 2.

Then open **<http://localhost:5555>**.

---

## Configuration (Environment Variables)

| Variable                       | Default                  | Description                                               |
| ------------------------------ | ------------------------ | --------------------------------------------------------- |
| `PORT`                         | `5555`                   | HTTP server port                                          |
| `HOST`                         | `0.0.0.0`                | Address the HTTP server listens on                        |
| `DB_PATH`                      | `/app/data/tallydeck.db` | Path to the SQLite database file                          |
| `AUTH_PASSWORD`                | *(unset, no login)*      | Requires this password to use the UI and API, see [Login](#login-optional) |
| `ALLOW_PRIVATE_FEEDS`          | `false`                  | `true` allows feeds from private addresses, see [Feeds from Your Home Network](#feeds-from-your-home-network) |
| `POLL_INTERVAL_MINUTES`        | `15`                     | Default feed sync interval in minutes (`5`, `15`, `30`, or `60`) |
| `TWITCH_POLL_INTERVAL_MINUTES` | `15`                     | Default Twitch polling interval in minutes (`15`, `30`, `60`, or `120`) |
| `ANIME_POLL_INTERVAL_MINUTES`  | `60`                     | Default Anime sync interval in minutes (`30` or `60`)     |
| `TWITCH_CLIENT_ID`             | *(unset)*                | Optional Twitch API client ID; together with the secret, the official Helix API is used instead of the public web endpoint |
| `TWITCH_CLIENT_SECRET`         | *(unset)*                | Optional Twitch API client secret                         |
| `TMDB_API_KEY`                 | *(unset)*                | Optional [TMDB](https://www.themoviedb.org/settings/api) key for the Cinema tab; can also be saved in **Settings → API**, see [Cinema Data Sources](#cinema-data-sources) |
| `LIBRETRANSLATE_URL`           | *(public MyMemory API)*  | Optional self-hosted LibreTranslate URL for anime synopses |
| `UPDATE_CHECK`                 | `true`                   | `false` disables the check for new versions on GitHub     |

> Intervals saved in the **Settings** menu take precedence over the defaults above.

> **Tip:** Background sync intervals (Feeds: *Off / 5 / 15 / 30 / 60 min*, Twitch: *15 / 30 / 60 / 120 min*, Anime: *30 / 60 min*, Cinema: *1–7 days*) and full database backups can be configured directly in the **Settings** menu inside the web UI.

### Login (Optional)

By default there is no login: anyone who can reach the port can read, change, and delete everything. To require a password, set `AUTH_PASSWORD`:

```bash
docker run -d --name tallydeck -p 5555:5555 -v tallydeck-data:/app/data \
  -e AUTH_PASSWORD='choose-a-long-password' \
  --restart unless-stopped ghcr.io/einfachfabi/tallydeck:latest
```

With Docker Compose, put the password in a `.env` file as shown in [Option 2](#option-2-docker-compose-pre-built-image).

- You stay signed in for 30 days per browser, also across restarts. Changing the password signs everyone out.
- After 10 failed attempts within 5 minutes, further attempts from that address are blocked for the rest of that time. Behind a reverse proxy, all visitors share one address.
- `/api/health` stays reachable for container health checks but only returns `{"status":"ok"}` without a session.
- Over plain HTTP the password is sent unencrypted. If TallyDeck is reachable from the internet, put it behind a reverse proxy with HTTPS or a VPN. The proxy should send `X-Forwarded-Proto` and allow large request bodies for restoring backups (up to 100 MB).

### Cinema Data Sources

The Cinema tab works out of the box: release dates come from [Wikidata](https://www.wikidata.org), posters and details from Cinemeta. Dates for single countries are often incomplete there. For better coverage, add a free [TMDB API key](https://www.themoviedb.org/settings/api) in one of two ways:

- **Settings → API:** The key is verified before it is saved. It is stored unencrypted in the SQLite database, but never sent back to the browser and not part of JSON backups.
- **`TMDB_API_KEY`:** Takes precedence over a saved key and cannot be changed in the web UI.

If TMDB rejects the key, the tab shows a notice and uses Wikidata until the key works again. Nothing is fetched until the Cinema tab has been opened for the first time.

This product uses the TMDB API but is not endorsed or certified by TMDB.

### Feeds from Your Home Network

Feeds on private addresses (such as `192.168.x.x`, `10.x.x.x`, or `localhost`) are blocked by default, so that a feed URL cannot be used to reach internal services. Set `ALLOW_PRIVATE_FEEDS=true` to allow them. Only do this if you trust everyone who can add feeds.

### Database Backup

```bash
docker cp tallydeck:/app/data/tallydeck.db ./tallydeck-backup.db
```

---

## Local Development (Without Docker)

Requires **Node.js ≥ 22.13** (uses Node's built-in `node:sqlite`).

```bash
npm install
npm run dev        # Fastify API on :5555, Vite dev server on :5173 (proxying /api)
npm test           # Run backend (node:test) and frontend (Vitest) tests
npm run lint       # Lint with Oxlint
npm run build      # Typecheck + production bundle into dist/
npm start          # Start the production server on http://localhost:5555
```

### Project Structure

```text
.github/workflows/ GitHub Actions workflow (tests + multi-arch GHCR Docker publish)
server/            Fastify API, SQLite repository, RSS/Atom parser, YouTube resolver, Twitch, Anime & Cinema services, schedulers
  repository/      Database access, one module per domain (re-exported by repository.ts)
  tests/           node:test unit + API tests with fixtures
src/               React + Vite + Tailwind CSS frontend (Monokai theme)
  components/      Sidebar, TopBar, StatsBar, FilterBar, SplitFeedTables, SettingsModal, ApiSettings, SyncButton, anime/, cinema/
  pages/           DashboardPage (News & YouTube), TwitchPage, AnimePage, CinemaPage
  i18n/            en.json, de.json, I18nContext
  tests/           Vitest frontend tests
  utils/           Formatting helpers, localStorage hook, Monokai topic color palette
  navigation.ts    Sidebar navigation entries – extend here to add new pages
```

### REST API

| Method   | Endpoint                                          | Description                                                |
| -------- | ------------------------------------------------- | ---------------------------------------------------------- |
| `GET`    | `/api/health`                                     | Health status, sync interval, and last sync timestamps     |
| `GET`    | `/api/auth`                                       | `{ enabled, authenticated }` – login status                |
| `POST`   | `/api/auth/login`                                 | `{ password }` – sign in (sets a session cookie)           |
| `POST`   | `/api/auth/logout`                                | End the current session                                    |
| `GET`    | `/api/settings`                                   | Get server settings (sync intervals, auto-archive config)  |
| `PATCH`  | `/api/settings`                                   | Update server settings (`pollIntervalMinutes`, `twitchPollIntervalMinutes`, `animePollIntervalMinutes`, `cinemaSyncIntervalDays`, auto-archive) |
| `GET`    | `/api/backup`                                     | Export full JSON backup (feeds, items, Twitch channels, stats, settings) |
| `POST`   | `/api/backup`                                     | Restore full JSON backup                                   |
| `GET`    | `/api/feeds?type=youtube\|rss`                    | List subscribed channels or feeds with unread counts       |
| `POST`   | `/api/feeds`                                      | `{ type, url, category? }` – add channel/feed              |
| `PATCH`  | `/api/feeds/:id`                                  | `{ category }` – assign or change a feed's topic           |
| `DELETE` | `/api/feeds/:id`                                  | Remove a channel/feed and all its items                    |
| `POST`   | `/api/feeds/sync`                                 | `{ type?, feedId? }` – trigger immediate feed refresh      |
| `GET`    | `/api/feeds/opml?type=youtube\|rss`               | Export subscribed channels or feeds as an OPML 2.0 file    |
| `POST`   | `/api/feeds/opml`                                 | `{ type, opml }` – import channels or feeds from OPML XML  |
| `GET`    | `/api/items?type=&feedId=&category=&hideShorts=&inboxLimit=&completedDays=` | Uncompleted items, completed items, & stats |
| `PATCH`  | `/api/items/:id`                                  | `{ completed: boolean }` – mark item watched/read or undo  |
| `GET`    | `/api/items/unread-count?type=&feedId=&category=&hideShorts=&search=` | `{ count, maxId }` – exact number of matching unread items |
| `POST`   | `/api/items/complete-all`                         | `{ type, feedId?, category?, hideShorts?, search?, maxId? }` – complete all matching items; returns `{ updated, ids, completedAt }` |
| `POST`   | `/api/items/complete-all/undo`                    | `{ ids, completedAt }` – revert a `complete-all`           |
| `GET`    | `/api/twitch/streams`                             | Cached Twitch channels with live status, viewers, & game   |
| `POST`   | `/api/twitch/channels`                            | `{ channel }` – add Twitch channel by name or URL          |
| `DELETE` | `/api/twitch/channels/:id`                        | Remove a Twitch channel                                    |
| `POST`   | `/api/twitch/sync`                                | Trigger immediate Twitch live status refresh               |
| `GET`    | `/api/twitch/channels/export`                     | Export saved Twitch channels as JSON                       |
| `POST`   | `/api/twitch/channels/import`                     | `{ content }` – import Twitch channels from JSON or text   |
| `GET`    | `/api/anime/schedule?start=&end=&force=`          | Weekly airing schedule of new anime episodes (AniList)     |
| `GET`    | `/api/anime/upcoming?force=`                      | Upcoming anime releases (AniList)                          |
| `GET`    | `/api/cinema?region=&force=`                      | Movies in cinemas and upcoming; `region` is a two-letter country code, empty = worldwide |
| `GET`    | `/api/cinema/movies/:id`                          | Movie details, trailer, and release dates per country      |
| `GET`    | `/api/cinema/config`                              | Active data source, where the TMDB key comes from, and whether TMDB rejected it (never the key itself) |
| `PUT`    | `/api/cinema/tmdb-key`                            | `{ key }` – verify and save a TMDB key                     |
| `DELETE` | `/api/cinema/tmdb-key`                            | Remove the saved TMDB key                                  |
| `POST`   | `/api/anime/translate`                            | `{ mediaId, lang, text }` – translate anime synopsis       |
