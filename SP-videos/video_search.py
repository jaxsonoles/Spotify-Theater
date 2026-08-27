#!/usr/bin/env python3
"""
Finding the right YouTube video for a Spotify track.

Shared by the CLI (sync_playlists.py) and the web app's bulk downloader
(bulk_download.py) so there is one matching implementation, not two.

Deliberately has no Spotify dependency: callers supply the track metadata.
"""

import os
import re

try:
    import yt_dlp
except ImportError:  # pragma: no cover - surfaced by the callers
    yt_dlp = None

VIDEO_EXTENSIONS = ('.mp4', '.mkv', '.webm', '.m4v', '.mov')

# Words that describe a video rather than name a song. Stripped before
# comparing titles so "Song (Official Video)" and "Song" line up.
NOISE = re.compile(
    r'\b(official|video|audio|lyrics?|visualizer|hd|4k|mv|music\s*video|'
    r'live|cover|reaction|karaoke|instrumental|remix|sped\s*up|slowed|'
    r'reverb|8d|nightcore|mashup|full\s*album|compilation|mix|playlist)\b',
    re.IGNORECASE,
)

# Titles that are never the studio track, however well they otherwise match.
BAD_MATCH = re.compile(
    r'\b(reaction|karaoke|instrumental|cover|live\s+at|full\s*album|'
    r'compilation|mix|1\s*hour|10\s*hours?|loop)\b',
    re.IGNORECASE,
)


def normalize(text):
    """Lowercase, strip bracketed asides and descriptors, keep word characters."""
    text = re.sub(r'[\(\[].*?[\)\]]', ' ', (text or '').lower())
    text = NOISE.sub(' ', text)
    text = re.sub(r'[^\w\s]', ' ', text)
    return ' '.join(text.split())


def score_candidate(candidate, track):
    """Rank a YouTube result for this track. Higher is better; None rejects it.

    Taking the first search hit blindly is how hour-long compilations and
    reaction videos end up in a library. Duration is the strongest signal
    available: a real music video runs within a few seconds of the Spotify
    track length.
    """
    title = candidate.get('title') or ''
    duration = candidate.get('duration') or 0

    if BAD_MATCH.search(title):
        return None

    expected = (track.get('duration_ms') or 0) / 1000.0
    if expected and duration:
        drift = abs(duration - expected)
        # More than 90s out, and off by over half, is a different recording.
        if drift > 90 and drift > expected * 0.5:
            return None
        duration_score = max(0.0, 1.0 - (drift / 90.0))
    else:
        duration_score = 0.3  # unknown; neither reward nor punish heavily

    title_tokens = set(normalize(title).split())
    wanted_tokens = set(normalize(track.get('name')).split())
    artist_tokens = set(normalize(track.get('primary_artist')).split())

    title_hit = len(wanted_tokens & title_tokens) / len(wanted_tokens) if wanted_tokens else 0
    artist_hit = len(artist_tokens & title_tokens) / len(artist_tokens) if artist_tokens else 0

    # A result sharing no words with the song title is not the song.
    if title_hit == 0:
        return None

    return (title_hit * 3.0) + (artist_hit * 2.0) + (duration_score * 2.0)


def find_video_url(track, search_count=5, on_error=None):
    """Search YouTube and return the best matching URL, or None.

    @param on_error  optional callable for a human-readable failure note.
    """
    if yt_dlp is None:
        if on_error:
            on_error('yt-dlp is not installed')
        return None

    query = f"{track.get('name', '')} {track.get('primary_artist', '')}".strip()
    if not query:
        return None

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
        if on_error:
            on_error(f"search failed: {error}")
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


def existing_file_for(track, sanitize, downloads_dir='downloads'):
    """Relative path of an already-downloaded file for this track, or None.

    @param sanitize  the downloader's folder/file name sanitizer, passed in so
                     this module does not depend on it.
    """
    artist_dir_name = sanitize(track.get('primary_artist', ''))
    artist_dir = os.path.join(downloads_dir, artist_dir_name)
    if not os.path.isdir(artist_dir):
        return None

    stem = sanitize(track.get('name', '')).lower()
    if not stem:
        return None

    for name in sorted(os.listdir(artist_dir)):
        base, extension = os.path.splitext(name)
        if extension.lower() in VIDEO_EXTENSIONS and base.lower() == stem:
            return f"{downloads_dir}/{artist_dir_name}/{name}".replace('\\', '/')
    return None
