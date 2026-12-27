# Spotify Theater

Play your Spotify playlists as music videos, using a library of video files on
your own machine. Spotify supplies the playlists and track metadata; the videos
come from `SP-videos/downloads/` and are served by a small local Node server.

Nothing is uploaded anywhere. The server binds to `127.0.0.1` only.

![Now playing: a playlist track playing as a video, with the queue and the playlist's track list](docs/screenshots/now-playing.png)

<sub>Screenshots use a stubbed demo account and placeholder videos; no real
Spotify data or downloaded music videos are shown.</sub>

---

## Features

- **Your playlists, as videos.** Sign in with Spotify, pick a playlist, and
  every track with a local video plays back to back in the browser.
- **Availability at a glance.** A whole playlist is checked against the local
  library in one request; each row shows whether a video is on disk, and the
  header shows "N of M playable".
- **Fill the gaps from YouTube.** Download a single track by pasting a YouTube
  URL, or press **Get N missing** to have the server search YouTube and download
  every missing track in the playlist, with live progress and a cancel button.
- **Careful matching.** Bulk downloads score the top YouTube results on title,
  artist and duration against the Spotify track, and reject loops, reactions,
  karaoke, covers and full-album uploads.
- **Player controls.** Queue with drag-to-reorder, shuffle, repeat, volume,
  fullscreen, and a filter box for long playlists.
- **Session handling.** Spotify OAuth (authorization-code flow) with the client
  secret kept server-side; access tokens are refreshed automatically before
  they expire.

| Playlist view | Bulk download in progress |
|---|---|
| ![Playlist with 8 of 12 tracks playable and download buttons on the rest](docs/screenshots/playlist.png) | ![The "Downloading videos" panel showing 2 of 4 done](docs/screenshots/sync-progress.png) |

---

## Setup

**Requirements:** Node 18+. Python 3 with `yt-dlp` and `ffmpeg` are needed only
to *download* new videos — playback of an existing library works without them.

```bash
npm install
npm run setup     # creates .env and tells you what's missing
pip install yt-dlp spotipy   # optional: only needed for downloading videos
```

Then create a Spotify app and fill in `.env`:

1. Go to <https://developer.spotify.com/dashboard> and create an app.
2. In the app's **Settings**, add this exact Redirect URI:
   ```
   http://127.0.0.1:3000/callback.html
   ```
   Spotify rejects `localhost` here — it must be the IPv4 loopback address.
3. Copy the **Client ID** and **Client Secret** into `.env`.

```bash
npm start
```

Open <http://127.0.0.1:3000>.

Run `npm run setup` any time to re-check your configuration.

---

## Configuration

All configuration lives in `.env`, which is gitignored. `.env.example` is the
committed template.

| Variable | Required | Purpose |
|---|---|---|
| `SPOTIFY_CLIENT_ID` | yes | From the Spotify developer dashboard |
| `SPOTIFY_CLIENT_SECRET` | yes | Same; never sent to the browser |
| `SPOTIFY_REDIRECT_URI` | no | Defaults to `http://127.0.0.1:$PORT/callback.html` |
| `PORT` | no | Defaults to `3000` |
| `PYTHON_BIN` | no | `python` on Windows, `python3` elsewhere |
| `SPOTIFY_BATCH_REDIRECT_URI` | no | Callback for the bulk sync script; defaults to `http://127.0.0.1:8888/callback` |

The server refuses to start with a clear message if the two required values are
missing, rather than failing later at the token exchange.

**If you change `PORT`,** update `SPOTIFY_REDIRECT_URI` to match *and* register
the new URI on your Spotify app.

---

## How it works

```
browser ──── Spotify Web API ────────────────► playlists, tracks, album art
   │
   └──── local Node server (server.js) ──────► which tracks have a video?
                    │                          the video bytes themselves
                    ├── videoIndex.js .......  trackId -> file  (song_index.json)
                    ├── videoLibrary.js .....  in-memory scan of downloads/
                    └── single_video_downloader.py ... yt-dlp, on demand
```

Resolving a track to a video happens in two tiers, both in memory:

1. **Exact match by Spotify track id** in `song_index.json`. Fast and never
   wrong. The index learns a mapping the first time a track resolves.
2. **Name search** over an in-memory scan of `SP-videos/downloads/`, matching
   artist folder and title with descriptors like `(Official Video)` stripped.

`direct_search.py` is the reference implementation of those matching rules;
`videoLibrary.js` is a faithful port of it and is what actually runs. They are
kept in sync, and `test/videoLibrary.test.js` plus `test_direct_search.py` cover
the shared behavior.

The client resolves a whole playlist in one `POST /api/check-videos` call and
caches the answers — including misses — for the session.

### API

| Endpoint | Purpose |
|---|---|
| `GET /api/config` | Public client id, redirect URI, scopes |
| `POST /api/token` | Exchange the authorization code for tokens |
| `POST /api/refresh` | Renew an expired access token |
| `POST /api/check-video` | Resolve one track |
| `POST /api/check-videos` | Resolve many tracks in one request |
| `GET /api/video/:path` | Stream a video file, with range support |
| `GET /api/library/stats` | Library size |
| `POST /api/download-youtube` | Download a video for a track |
| `POST /api/replace-youtube` | Replace an existing video |
| `POST /api/sync/start` | Start a bulk download for a list of tracks |
| `GET /api/sync/events` | Live progress (Server-Sent Events) |
| `GET /api/sync/status` | Current job state, for a page that loads mid-run |
| `POST /api/sync/cancel` | Stop the running job |

---

## Building the library

Videos live in `SP-videos/downloads/<Artist>/<Song>.mp4`. Three ways to add them:

- **One track, in the app.** A track with no local video shows a download
  button; paste a YouTube URL and it is fetched with `yt-dlp` and indexed.
- **A whole playlist, in the app.** Once the availability sweep finishes, a
  **Get N missing** button appears in the playlist header. It fetches every
  track in that playlist with no local video, showing live progress with a
  cancel button, and each row flips to available as its video lands. No YouTube
  URLs to paste — the server finds them.
- **From the terminal**, for a big first-time fill:

```bash
npm run sync                                  # pick playlists interactively
npm run sync -- --all                         # every playlist
npm run sync -- --playlist "Road Trip"
npm run sync -- --all --dry-run               # search and report, download nothing
npm run sync -- --all --limit 20              # first 20 tracks of each
```

`sync_playlists.py` does the whole job in one pass: read the playlist, find each
song on YouTube, download it, and record the Spotify **track id** in
`song_index.json`. That last step matters — the app looks a track up by id
first, so everything this fetches is matched exactly rather than by name.

It is safe to interrupt and re-run. Tracks already in the library are skipped,
and a file that exists on disk but is not yet indexed gets indexed without being
re-downloaded. Progress is checkpointed after every download.

Matches are chosen by comparing the YouTube result's **duration** against the
Spotify track length and scoring title/artist overlap across the top 5 results,
so hour-long loops, reactions, karaoke and full-album uploads are rejected
rather than silently downloaded.

**Stop the web app before running a bulk sync.** The server keeps the song
index in memory and rewrites it on exit, which would discard what the sync adds.
The script checks for this and warns you.

Age-restricted videos need a YouTube `cookies.txt` exported from a logged-in
browser session, placed in `SP-videos/`. Use a "Get cookies.txt" browser
extension — cookie files are gitignored.

If a download still fails, the downloader asks yt-dlp to read the YouTube login
cookies from your installed Chrome, Firefox or Edge as a last resort. To turn
that off, remove the browser loop in `single_video_downloader.py`.

---

## Tests

```bash
npm run lint        # undeclared-identifier check (also runs as part of npm test)
npm test            # lint + Node test suites in test/
npm run test:search # Python suite for direct_search.py
npm run test:sync   # Python suite for sync_playlists.py
npm run test:all    # everything
```

`npm run lint` parses every JS file *and the inline `<script>` blocks in the
HTML pages*, then reports identifiers that are read but never declared in any
enclosing scope. `node --check` cannot see that class of mistake — a leftover
reference to a deleted variable is valid syntax, and inside a `try/catch` it
surfaces as some unrelated-looking failure rather than an obvious crash.

---

## Layout

| Path | What it is |
|---|---|
| `server.js` | Express server, all API endpoints |
| `index.html` | The whole app UI (markup + inline script) |
| `auth.js` / `signin.html` / `callback.html` | Spotify sign-in flow |
| `videoIndex.js` | Durable track-id → file index (`song_index.json`) |
| `videoLibrary.js` | In-memory name search over the downloads tree |
| `direct_search.py` | Reference implementation of the matching rules |
| `single_video_downloader.py` | yt-dlp wrapper used by the download endpoints |
| `scripts/setup.js` | First-run configuration check |
| `scripts/check-refs.js` | The `npm run lint` undeclared-identifier check |
| `SP-videos/video_search.py` | YouTube search + match scoring, shared by both bulk paths |
| `SP-videos/bulk_download.py` | Worker behind the in-app bulk download |
| `SP-videos/sync_playlists.py` | CLI bulk sync (also does the Spotify reads) |
| `SP-videos/downloads/` | The video library (gitignored) |
| `song_index.json` | Learned track-id mappings (gitignored) |

---

## Notes

- Access tokens last an hour and are refreshed automatically before they expire
  (and once more if Spotify answers 401).
- `song_index.json` and the video files are machine-specific and gitignored.
  Deleting `song_index.json` is safe; it is rebuilt as tracks resolve.
- If Python is missing, the app still runs and plays your existing library;
  track lookup is done in Node. Only downloading needs Python.
- Spotify's Web API only serves playlist contents to the playlist's owner, so
  playlists you follow but don't own are hidden from the list.

---

## Personal use and terms

Spotify Theater is a personal project meant to run locally, for one person and
their own library. It does not host, stream or redistribute any media. If you
use it, you are responsible for following the
[Spotify Developer Terms](https://developer.spotify.com/terms), YouTube's Terms
of Service, and the copyright rules that apply to you. YouTube's terms generally
don't allow downloading videos without permission. This project is not
affiliated with Spotify or YouTube.

---

## How it was built

This project was built with AI pair-programming. The commits in this
repository were co-authored with Claude (Anthropic's coding assistant) through
Claude Code, as the `Co-Authored-By` trailers in the history show, and the
current visual design in `styles.css` was generated with Claude Design from a
written redesign brief.
