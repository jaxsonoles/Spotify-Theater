#!/usr/bin/env python3
"""
Sync Spotify playlists into the local video library, end to end.

This replaces the old two-step dance (spotify_to_youtube.py to write
youtube_links/*.txt, then playlist_downloader.py to read them back). One
command now does the whole job:

    pick playlists -> read their tracks -> find the video on YouTube
                   -> download it -> record it in song_index.json

Recording the Spotify track id in song_index.json is the part that matters:
the web app looks a track up by id first, so anything this script fetches is
found instantly and exactly, with no name guessing.

Usage
-----
    python SP-videos/sync_playlists.py                 # pick playlists interactively
    python SP-videos/sync_playlists.py --all           # every playlist
    python SP-videos/sync_playlists.py --playlist "Road Trip"
    python SP-videos/sync_playlists.py --all --dry-run # search only, download nothing
    python SP-videos/sync_playlists.py --all --limit 20

Safe to interrupt and re-run: anything already downloaded is skipped.
"""

import argparse
import json
import os
import re
import socket
import sys
import time
from datetime import datetime, timezone

# --- Make the sibling modules importable, and anchor the working directory ---
# download_single_video() writes to a relative "downloads" folder, exactly as it
# does when server.js spawns it with cwd=SP-videos. Anchoring here means this
# script fills the same library the app reads.
SP_VIDEOS_DIR = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(SP_VIDEOS_DIR)
sys.path.insert(0, REPO_ROOT)

os.chdir(SP_VIDEOS_DIR)

try:
    from single_video_downloader import download_single_video, sanitize_folder_name
except ImportError as error:
    print(f"Could not import the downloader: {error}")
    print("Run this from a checkout that still has single_video_downloader.py at the repo root.")
    sys.exit(1)

try:
    import spotipy
    from spotipy.oauth2 import SpotifyOAuth
except ImportError:
    print("Missing dependency: spotipy.   Fix:  pip install spotipy")
    sys.exit(1)

try:
    import yt_dlp
except ImportError:
    print("Missing dependency: yt-dlp.    Fix:  pip install -U yt-dlp")
    sys.exit(1)

if sys.platform == 'win32':
    try:
        sys.stdout.reconfigure(encoding='utf-8')
        sys.stderr.reconfigure(encoding='utf-8')
    except AttributeError:
        pass

INDEX_PATH = os.path.join(REPO_ROOT, 'song_index.json')
DOWNLOADS_DIR = 'downloads'
VIDEO_EXTENSIONS = ('.mp4', '.mkv', '.webm', '.m4v', '.mov')

SCOPES = "playlist-read-private playlist-read-collaborative"


# --------------------------------------------------------------------------
# Configuration
# --------------------------------------------------------------------------

def load_env():
    """Minimal .env reader, so this script needs no extra dependency."""
    env_path = os.path.join(REPO_ROOT, '.env')
    if not os.path.exists(env_path):
        return
    with open(env_path, 'r', encoding='utf-8') as handle:
        for line in handle:
            line = line.strip()
            if not line or line.startswith('#') or '=' not in line:
                continue
            key, _, value = line.partition('=')
            os.environ.setdefault(key.strip(), value.strip().strip('"').strip("'"))


def authenticate():
    """Sign in to Spotify, opening a browser once and caching the token."""
    load_env()

    client_id = os.environ.get('SPOTIFY_CLIENT_ID')
    client_secret = os.environ.get('SPOTIFY_CLIENT_SECRET')
    redirect_uri = os.environ.get('SPOTIFY_BATCH_REDIRECT_URI', 'http://127.0.0.1:8888/callback')

    if not client_id or not client_secret or client_id.startswith('your_'):
        print("\nMissing SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET.")
        print("Copy .env.example to .env at the repo root and fill them in.")
        print(f"Also add {redirect_uri} as a Redirect URI on your Spotify app.\n")
        sys.exit(1)

    # Check the credentials before starting the OAuth dance. Without this, bad
    # keys open a browser and fail there with Spotify's opaque INVALID_CLIENT
    # page, which looks like a problem with the login rather than with .env.
    try:
        import base64
        import urllib.request
        import urllib.error

        basic = base64.b64encode(f"{client_id}:{client_secret}".encode()).decode()
        request = urllib.request.Request(
            'https://accounts.spotify.com/api/token',
            data=b'grant_type=client_credentials',
            headers={'Authorization': f'Basic {basic}',
                     'Content-Type': 'application/x-www-form-urlencoded'},
        )
        urllib.request.urlopen(request, timeout=15).read()
    except urllib.error.HTTPError as error:
        if error.code in (400, 401):
            print("\n  Spotify rejected these credentials (invalid_client).")
            print("  Check SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET in .env against")
            print("  https://developer.spotify.com/dashboard\n")
            sys.exit(1)
        # Anything else (rate limit, outage) is not a credentials problem.
    except Exception:
        pass  # offline or DNS trouble; let the real flow report it

    cache_path = os.path.join(SP_VIDEOS_DIR, '.cache')

    def build():
        return spotipy.Spotify(auth_manager=SpotifyOAuth(
            client_id=client_id,
            client_secret=client_secret,
            redirect_uri=redirect_uri,
            scope=SCOPES,
            cache_path=cache_path,
            open_browser=True,
        ))

    try:
        client = build()
        client.current_user()          # force the token exchange to happen now
        return client
    except Exception as first_error:
        # A cached token from a previous Spotify app (or one whose secret was
        # rotated) cannot be refreshed, and spotipy surfaces that as a raw
        # HTTP 400 traceback. Discard the stale cache and sign in again.
        if not os.path.exists(cache_path):
            print(f"\nCould not authenticate with Spotify: {first_error}\n")
            sys.exit(1)

        print("\n  Stored Spotify login is no longer valid (the app or its secret changed).")
        print("  Clearing it and signing in again...\n")
        try:
            os.remove(cache_path)
        except OSError:
            pass

        try:
            client = build()
            client.current_user()
            return client
        except Exception as second_error:
            print(f"\nCould not authenticate with Spotify: {second_error}")
            print(f"Check SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET in .env, and that")
            print(f"{redirect_uri} is registered as a Redirect URI on your Spotify app.\n")
            sys.exit(1)


def server_is_running(port=None):
    """True if the web app looks like it is listening.

    It keeps the song index in memory and flushes on shutdown, so it would
    overwrite whatever this script adds. Better to say so than to lose work.
    """
    port = port or int(os.environ.get('PORT', '3000'))
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        probe.settimeout(0.4)
        return probe.connect_ex(('127.0.0.1', port)) == 0


# --------------------------------------------------------------------------
# Spotify reads
# --------------------------------------------------------------------------

def get_all_playlists(sp):
    """Every playlist in the user's library."""
    playlists, offset = [], 0
    while True:
        page = sp.current_user_playlists(limit=50, offset=offset)
        items = [p for p in page.get('items', []) if p]
        playlists.extend(items)
        if not page.get('next'):
            break
        offset += 50
    return playlists


def playlist_total(playlist):
    """Track count, across both API shapes."""
    for key in ('items', 'tracks'):
        container = playlist.get(key)
        if isinstance(container, dict) and isinstance(container.get('total'), int):
            return container['total']
    return 0


def normalize_entry(entry):
    """Pull the track object out of a playlist entry, whichever shape it is.

    Spotify replaced /playlists/{id}/tracks with /playlists/{id}/items. In the
    new payload the track moved from entry['track'] to entry['item'] - and
    entry['item'] carries its own boolean 'track': True flag, so the obvious
    entry['track']['id'] lookup silently yields nothing instead of failing.
    """
    if not entry:
        return None

    candidate = entry.get('item')
    if not isinstance(candidate, dict):
        candidate = entry.get('track')
    if not isinstance(candidate, dict):
        return None

    # Playlists can hold podcast episodes, which have no artists.
    if candidate.get('type') not in (None, 'track'):
        return None
    if not candidate.get('id') or not candidate.get('name'):
        return None  # local files have no id and cannot be matched

    artists = [a['name'] for a in candidate.get('artists', []) if a.get('name')]
    if not artists:
        return None

    return {
        'id': candidate['id'],
        'name': candidate['name'],
        'artists': artists,
        'primary_artist': artists[0],
        'artist_string': ', '.join(artists),
        'duration_ms': candidate.get('duration_ms') or 0,
    }


def get_playlist_tracks(sp, playlist_id):
    """Every track in a playlist, using whichever endpoint this account has.

    spotipy's playlist_tracks()/playlist_items() both still call the old
    /tracks path, which now returns 403 - so the request is issued directly.
    """
    tracks, offset = [], 0
    endpoints = ('items', 'tracks')

    for endpoint in endpoints:
        try:
            tracks, offset = [], 0
            while True:
                page = sp._get(f"playlists/{playlist_id}/{endpoint}", limit=100, offset=offset)
                entries = page.get('items', [])
                for entry in entries:
                    track = normalize_entry(entry)
                    if track:
                        tracks.append(track)
                if not page.get('next'):
                    return tracks
                offset += 100
        except spotipy.SpotifyException as error:
            if endpoint == endpoints[-1]:
                raise
            if error.http_status not in (403, 404):
                raise
            # Fall through and try the other endpoint.
            continue

    return tracks


# --------------------------------------------------------------------------
# The local song index (shared with videoIndex.js)
# --------------------------------------------------------------------------

class SongIndex:
    """Read/modify/write song_index.json in the format videoIndex.js expects."""

    def __init__(self, path):
        self.path = path
        self.songs = {}
        self.version = 1
        self.dirty = False
        self.load()

    def load(self):
        if not os.path.exists(self.path):
            return
        try:
            with open(self.path, 'r', encoding='utf-8') as handle:
                data = json.load(handle)
        except (json.JSONDecodeError, OSError) as error:
            backup = f"{self.path}.corrupt.{int(time.time())}"
            print(f"  ! song_index.json is unreadable ({error}); backing it up to {backup}")
            try:
                os.replace(self.path, backup)
            except OSError:
                pass
            return

        if isinstance(data, dict) and isinstance(data.get('songs'), dict):
            self.songs = data['songs']
            self.version = data.get('version', 1)
        else:
            # Valid JSON, wrong shape: never silently overwrite it.
            backup = f"{self.path}.unexpected.{int(time.time())}"
            print(f"  ! song_index.json has an unexpected shape; backing it up to {backup}")
            try:
                os.replace(self.path, backup)
            except OSError:
                pass

    def has(self, track_id):
        """True only if the mapping exists AND the file is still on disk."""
        entry = self.songs.get(track_id)
        if not entry:
            return False
        return os.path.exists(os.path.join(SP_VIDEOS_DIR, entry.get('filePath', '')))

    def add(self, track_id, file_path, track):
        now = datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.') \
            + f"{datetime.now(timezone.utc).microsecond // 1000:03d}Z"
        existing = self.songs.get(track_id, {})
        self.songs[track_id] = {
            'filePath': file_path.replace('\\', '/'),
            'title': track['name'],
            'artist': track['primary_artist'],
            'trackName': track['name'],
            'artistName': track['artist_string'],
            'addedAt': existing.get('addedAt', now),
            'updatedAt': now,
        }
        self.dirty = True

    def save(self):
        """Atomic write, matching videoIndex.js: temp file then rename."""
        if not self.dirty:
            return
        payload = {'version': self.version, 'songs': self.songs}
        temp = f"{self.path}.tmp"
        with open(temp, 'w', encoding='utf-8') as handle:
            json.dump(payload, handle, indent=2, ensure_ascii=False)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp, self.path)
        self.dirty = False


# --------------------------------------------------------------------------
# Finding the right video
# --------------------------------------------------------------------------

NOISE = re.compile(
    r'\b(official|video|audio|lyrics?|visualizer|hd|4k|mv|music\s*video|'
    r'live|cover|reaction|karaoke|instrumental|remix|sped\s*up|slowed|'
    r'reverb|8d|nightcore|mashup|full\s*album|compilation|mix|playlist)\b',
    re.IGNORECASE,
)
BAD_MATCH = re.compile(
    r'\b(reaction|karaoke|instrumental|cover|live\s+at|full\s*album|'
    r'compilation|mix|1\s*hour|10\s*hours?|loop)\b',
    re.IGNORECASE,
)


def normalize(text):
    text = re.sub(r'[\(\[].*?[\)\]]', ' ', text.lower())
    text = NOISE.sub(' ', text)
    text = re.sub(r'[^\w\s]', ' ', text)
    return ' '.join(text.split())


def score_candidate(candidate, track):
    """Rank a YouTube result for this track. Higher is better; None rejects it.

    The old script took the first search hit blindly, which is how hour-long
    compilations and reaction videos ended up in the library. Duration is the
    strongest signal available: a real music video is within a few seconds of
    the Spotify track length.
    """
    title = candidate.get('title') or ''
    duration = candidate.get('duration') or 0

    if BAD_MATCH.search(title):
        return None

    expected = (track['duration_ms'] or 0) / 1000.0
    if expected and duration:
        drift = abs(duration - expected)
        # More than 90s out, or off by over half, is a different recording.
        if drift > 90 and drift > expected * 0.5:
            return None
        duration_score = max(0.0, 1.0 - (drift / 90.0))
    else:
        duration_score = 0.3  # unknown; neither reward nor punish heavily

    title_tokens = set(normalize(title).split())
    wanted_tokens = set(normalize(track['name']).split())
    artist_tokens = set(normalize(track['primary_artist']).split())

    title_hit = len(wanted_tokens & title_tokens) / len(wanted_tokens) if wanted_tokens else 0
    artist_hit = len(artist_tokens & title_tokens) / len(artist_tokens) if artist_tokens else 0

    # A result that shares no words with the song title is not the song.
    if title_hit == 0:
        return None

    return (title_hit * 3.0) + (artist_hit * 2.0) + (duration_score * 2.0)


def find_video_url(track, search_count=5):
    """Search YouTube and return the best matching URL, or None."""
    query = f"{track['name']} {track['primary_artist']}"
    options = {
        'quiet': True,
        'no_warnings': True,
        'skip_download': True,
        'extract_flat': True,
        'ignoreerrors': True,
    }

    try:
        with yt_dlp.YoutubeDL(options) as ydl:
            info = ydl.extract_info(f"ytsearch{search_count}:{query}", download=False)
    except Exception as error:
        print(f"      search failed: {error}")
        return None

    if not info or not info.get('entries'):
        return None

    best, best_score = None, 0.0
    for entry in info['entries']:
        if not entry:
            continue
        score = score_candidate(entry, track)
        if score is not None and score > best_score:
            best, best_score = entry, score

    if not best:
        return None

    return best.get('url') or f"https://www.youtube.com/watch?v={best['id']}"


def existing_file_for(track):
    """Path of an already-downloaded file for this track, if there is one."""
    artist_dir = os.path.join(DOWNLOADS_DIR, sanitize_folder_name(track['primary_artist']))
    if not os.path.isdir(artist_dir):
        return None
    stem = sanitize_folder_name(track['name']).lower()
    for name in os.listdir(artist_dir):
        base, extension = os.path.splitext(name)
        if extension.lower() in VIDEO_EXTENSIONS and base.lower() == stem:
            return os.path.join(DOWNLOADS_DIR, os.path.basename(artist_dir), name).replace('\\', '/')
    return None


# --------------------------------------------------------------------------
# Driving it
# --------------------------------------------------------------------------

def select_playlists(playlists):
    """Interactive picker."""
    print("\n" + "=" * 64)
    print("YOUR SPOTIFY PLAYLISTS")
    print("=" * 64)
    for index, playlist in enumerate(playlists, 1):
        print(f"{index:>3}. {playlist['name']}  ({playlist_total(playlist)} songs)")

    print("\nEnter numbers separated by commas (e.g. 1,3,5), a range (1-4), or 'all'.")
    while True:
        try:
            selection = input("Your selection: ").strip().lower()
        except (EOFError, KeyboardInterrupt):
            print()
            sys.exit(0)

        if selection == 'all':
            return playlists
        if not selection:
            continue

        chosen = []
        try:
            for part in selection.split(','):
                part = part.strip()
                if '-' in part:
                    start, end = (int(x) for x in part.split('-', 1))
                    chosen.extend(range(start, end + 1))
                else:
                    chosen.append(int(part))
            picked = [playlists[i - 1] for i in chosen if 1 <= i <= len(playlists)]
            if picked:
                return picked
        except (ValueError, IndexError):
            pass
        print("  Could not read that. Try again.")


def sync_playlist(sp, playlist, index, args):
    """Process one playlist. Returns a counts dict."""
    counts = {'total': 0, 'have': 0, 'downloaded': 0, 'not_found': 0, 'failed': 0}
    name = playlist['name']

    print(f"\n{'=' * 64}\n{name}\n{'=' * 64}")

    try:
        tracks = get_playlist_tracks(sp, playlist['id'])
    except Exception as error:
        print(f"  Could not read this playlist: {error}")
        counts['failed'] += 1
        return counts

    if args.limit:
        tracks = tracks[:args.limit]
    counts['total'] = len(tracks)
    print(f"  {len(tracks)} playable track(s)\n")

    for position, track in enumerate(tracks, 1):
        label = f"[{position}/{len(tracks)}] {track['name']} - {track['artist_string']}"

        # Already indexed and the file is still there.
        if not args.redownload and index.has(track['id']):
            counts['have'] += 1
            if args.verbose:
                print(f"  {label}\n      have it (indexed)")
            continue

        # On disk from an earlier run but not yet indexed: record it, no download.
        existing = existing_file_for(track)
        if existing and not args.redownload:
            index.add(track['id'], existing, track)
            counts['have'] += 1
            print(f"  {label}\n      have it, indexed -> {existing}")
            continue

        print(f"  {label}")

        url = find_video_url(track)
        if not url:
            counts['not_found'] += 1
            print("      no good YouTube match")
            continue

        if args.dry_run:
            counts['downloaded'] += 1
            print(f"      would download {url}")
            continue

        result = download_single_video(url, track['name'], track['primary_artist'], 'video')
        if result.get('success'):
            index.add(track['id'], result['file_path'], track)
            counts['downloaded'] += 1
            print(f"      downloaded ({result.get('file_size_mb', 0):.1f} MB)")
            index.save()  # checkpoint, so an interrupt never loses progress
        else:
            counts['failed'] += 1
            print(f"      failed: {result.get('error', 'unknown error')}")

    return counts


def main():
    parser = argparse.ArgumentParser(
        description="Fetch Spotify playlists and download their music videos in one pass.",
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument('--all', action='store_true', help="process every playlist")
    parser.add_argument('--playlist', action='append', metavar='NAME',
                        help="process a playlist by name (repeatable, case-insensitive)")
    parser.add_argument('--limit', type=int, metavar='N', help="at most N tracks per playlist")
    parser.add_argument('--dry-run', action='store_true',
                        help="search and report, download nothing")
    parser.add_argument('--redownload', action='store_true',
                        help="re-fetch even tracks already in the library")
    parser.add_argument('--verbose', action='store_true', help="also list tracks that were skipped")
    args = parser.parse_args()

    if not args.dry_run and server_is_running():
        print("\n  The web app looks like it is running on this machine.")
        print("  It holds song_index.json in memory and rewrites it on exit, which would")
        print("  discard what this script adds. Stop the server (Ctrl+C) and run this again.\n")
        try:
            if input("  Continue anyway? [y/N] ").strip().lower() not in ('y', 'yes'):
                return 1
        except (EOFError, KeyboardInterrupt):
            print()
            return 1

    sp = authenticate()
    me = sp.current_user()
    print(f"\nSigned in as {me.get('display_name') or me['id']}")

    playlists = get_all_playlists(sp)
    print(f"Found {len(playlists)} playlist(s)")

    if args.playlist:
        wanted = {n.strip().lower() for n in args.playlist}
        selected = [p for p in playlists if p['name'].strip().lower() in wanted]
        missing = wanted - {p['name'].strip().lower() for p in selected}
        for name in missing:
            print(f"  ! no playlist named {name!r}")
        if not selected:
            return 1
    elif args.all:
        selected = playlists
    else:
        selected = select_playlists(playlists)

    print(f"\nProcessing {len(selected)} playlist(s)"
          + ("  [DRY RUN - nothing will be downloaded]" if args.dry_run else ""))

    index = SongIndex(INDEX_PATH)
    print(f"Song index: {len(index.songs)} track(s) already mapped")

    totals = {'total': 0, 'have': 0, 'downloaded': 0, 'not_found': 0, 'failed': 0}
    started = time.time()

    try:
        for playlist in selected:
            counts = sync_playlist(sp, playlist, index, args)
            for key in totals:
                totals[key] += counts[key]
    except KeyboardInterrupt:
        print("\n\nInterrupted. Saving progress...")
    finally:
        index.save()

    elapsed = int(time.time() - started)
    print(f"\n{'=' * 64}")
    print("SUMMARY" + ("  (dry run)" if args.dry_run else ""))
    print(f"{'=' * 64}")
    print(f"  tracks seen        {totals['total']}")
    print(f"  already had        {totals['have']}")
    print(f"  {'would download ' if args.dry_run else 'downloaded     '}    {totals['downloaded']}")
    print(f"  no match found     {totals['not_found']}")
    print(f"  failed             {totals['failed']}")
    print(f"  song index now     {len(index.songs)} track(s)")
    print(f"  elapsed            {elapsed // 60}m {elapsed % 60}s")

    if not args.dry_run and totals['downloaded']:
        print("\n  Start the app and the new videos are already matched by track id.")

    return 0


if __name__ == '__main__':
    sys.exit(main())
