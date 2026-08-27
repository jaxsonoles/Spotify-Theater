#!/usr/bin/env python3
"""
Bulk-download worker for the web app.

The browser already knows which tracks a playlist holds and which of them have
no local video, so this script needs no Spotify credentials at all: it reads a
track list on stdin and reports progress on stdout.

Protocol
--------
stdin   one JSON object:
            {"tracks": [{"trackId": "...", "trackName": "...",
                         "artistName": "...", "durationMs": 216000}, ...]}

stdout  newline-delimited JSON, one event per line:
            {"event":"start",    "total":42}
            {"event":"progress", "index":0, "trackId":"...", "status":"searching"}
            {"event":"progress", "index":0, "trackId":"...", "status":"downloading", "url":"..."}
            {"event":"result",   "index":0, "trackId":"...", "ok":true,
                                 "filePath":"downloads/Artist/Song.mp4"}
            {"event":"result",   "index":0, "trackId":"...", "ok":false, "error":"..."}
            {"event":"done",     "downloaded":38, "failed":2, "skipped":2}

stderr  human-readable noise, including everything yt-dlp prints.

Every stdout line is flushed immediately so the server can stream it. As with
single_video_downloader.py, stdout is swapped for stderr while work happens -
yt-dlp writes carriage-return progress bars to stdout regardless of
quiet/no_progress, which would corrupt the event stream.
"""

import json
import os
import sys

SP_VIDEOS_DIR = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(SP_VIDEOS_DIR)
sys.path.insert(0, REPO_ROOT)
sys.path.insert(0, SP_VIDEOS_DIR)

# download_single_video() writes to a relative "downloads" folder, matching how
# server.js spawns the single-track downloader.
os.chdir(SP_VIDEOS_DIR)

from video_search import find_video_url, existing_file_for  # noqa: E402

try:
    from single_video_downloader import download_single_video, sanitize_folder_name
except ImportError as error:  # pragma: no cover
    print(json.dumps({'event': 'done', 'downloaded': 0, 'failed': 0, 'skipped': 0,
                      'fatal': f'downloader unavailable: {error}'}), flush=True)
    sys.exit(1)

if sys.platform == 'win32':
    try:
        sys.stdout.reconfigure(encoding='utf-8')
        sys.stderr.reconfigure(encoding='utf-8')
    except AttributeError:
        pass


def main():
    # stdout is the event channel; keep a private handle and point the public
    # one at stderr so nothing else can write into the stream.
    events = sys.stdout
    sys.stdout = sys.stderr

    def emit(payload):
        events.write(json.dumps(payload) + '\n')
        events.flush()

    try:
        request = json.loads(sys.stdin.read() or '{}')
    except json.JSONDecodeError as error:
        emit({'event': 'done', 'downloaded': 0, 'failed': 0, 'skipped': 0,
              'fatal': f'could not read the track list: {error}'})
        return 1

    tracks = request.get('tracks') or []
    if not isinstance(tracks, list):
        emit({'event': 'done', 'downloaded': 0, 'failed': 0, 'skipped': 0,
              'fatal': 'expected {"tracks": [...]}'})
        return 1

    emit({'event': 'start', 'total': len(tracks)})

    downloaded = failed = skipped = 0

    for index, raw in enumerate(tracks):
        track_id = (raw or {}).get('trackId')
        name = (raw or {}).get('trackName') or ''
        artist_string = (raw or {}).get('artistName') or ''
        # Downloads are organised under the primary artist, matching the
        # existing library layout and the search rules in direct_search.py.
        primary_artist = artist_string.split(',')[0].strip()

        track = {
            'name': name,
            'primary_artist': primary_artist,
            'artist_string': artist_string,
            'duration_ms': (raw or {}).get('durationMs') or 0,
        }

        if not name or not primary_artist:
            failed += 1
            emit({'event': 'result', 'index': index, 'trackId': track_id,
                  'trackName': name, 'artistName': artist_string,
                  'ok': False, 'error': 'missing track name or artist'})
            continue

        # Already on disk from an earlier run: report it so the server can
        # index it, without spending a download.
        existing = existing_file_for(track, sanitize_folder_name)
        if existing:
            skipped += 1
            emit({'event': 'result', 'index': index, 'trackId': track_id,
                  'trackName': name, 'artistName': artist_string,
                  'ok': True, 'filePath': existing, 'skipped': True})
            continue

        emit({'event': 'progress', 'index': index, 'trackId': track_id,
              'status': 'searching', 'trackName': name, 'artistName': artist_string})

        notes = []
        url = find_video_url(track, on_error=notes.append)
        if not url:
            failed += 1
            emit({'event': 'result', 'index': index, 'trackId': track_id,
                  'trackName': name, 'artistName': artist_string, 'ok': False,
                  'error': notes[0] if notes else 'no matching video found on YouTube'})
            continue

        emit({'event': 'progress', 'index': index, 'trackId': track_id,
              'status': 'downloading', 'url': url,
              'trackName': name, 'artistName': artist_string})

        try:
            result = download_single_video(url, name, primary_artist, 'video')
        except Exception as error:
            result = {'success': False, 'error': str(error)}

        if result.get('success'):
            downloaded += 1
            emit({'event': 'result', 'index': index, 'trackId': track_id,
                  'trackName': name, 'artistName': artist_string, 'ok': True,
                  'filePath': result['file_path'],
                  'sizeMb': round(result.get('file_size_mb', 0), 1)})
        else:
            failed += 1
            emit({'event': 'result', 'index': index, 'trackId': track_id,
                  'trackName': name, 'artistName': artist_string, 'ok': False,
                  'error': result.get('error', 'download failed')})

    emit({'event': 'done', 'downloaded': downloaded, 'failed': failed, 'skipped': skipped})
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        # The server kills this process on cancel; exit quietly.
        sys.exit(130)
