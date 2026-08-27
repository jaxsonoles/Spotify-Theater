#!/usr/bin/env python3
"""
Direct search - simple and exact matching
"""

import sys
import os
import json
import re

def clean_name(name):
    """Clean a name for exact matching"""
    if not name:
        return ""
    
    # Convert to lowercase
    name = name.lower()

    # Drop anything in (parentheses) or [brackets] that is just a descriptor
    # (feat./ft., official video, lyrics, audio, remaster, prod. by, etc.).
    # These appear in downloaded filenames but not in the Spotify track name, so
    # removing them lets the core titles line up.
    descriptor = (r'feat|ft|featuring|official|video|audio|lyric|lyrics|visualizer|'
                  r'remaster|remastered|version|edit|freestyle|prod|explicit|'
                  r'hd|4k|mv|music\s*video')
    name = re.sub(r'\s*[\(\[][^\)\]]*(?:' + descriptor + r')[^\)\]]*[\)\]]', '', name)

    # Remove a trailing "feat./ft. ..." that isn't wrapped in brackets
    name = re.sub(r'\s*(?:feat\.?|ft\.?|featuring)\s+.*$', '', name)

    # Remove special characters except spaces
    name = re.sub(r'[^\w\s]', '', name)

    # Clean up multiple spaces
    name = ' '.join(name.split())

    return name.strip()


# Short, common words that should not be allowed to carry a match on their own.
STOPWORDS = {'the', 'a', 'an', 'of', 'and', 'to', 'in', 'on', 'with', 'feat', 'ft'}


def tokens(name):
    """Whole-word token set of a cleaned name."""
    return set(clean_name(name).split())


def significant_tokens(name):
    """Tokens minus stopwords (so 'the'/'with' can't carry a match)."""
    return {t for t in tokens(name) if t not in STOPWORDS}


def artist_matches(track_artist, folder_artist):
    """True if the folder artist and the track's artist string are the same act.

    Downloads are organized under the *primary* artist (e.g. 'TruCarr'), while the
    track may list several ('TruCarr, DaBoii'). We accept a match when one artist's
    significant tokens are a subset of the other's — but never on an empty set.
    """
    a = significant_tokens(track_artist)
    b = significant_tokens(folder_artist)
    if not a or not b:
        return False
    return a == b or a.issubset(b) or b.issubset(a)


def song_matches(track_name, file_song):
    """True only for a confident title match (no single-substring guessing)."""
    ct, cs = clean_name(track_name), clean_name(file_song)
    if not ct or not cs:
        return False
    if ct == cs:
        return True
    # Allow one title to fully contain the other as whole words (handles extra
    # descriptors left on a filename), but require the shorter side to be meaningful.
    a = significant_tokens(track_name)
    b = significant_tokens(file_song)
    if not a or not b:
        return False
    if not (a.issubset(b) or b.issubset(a)):
        return False
    # A single-token title is too weak to carry a non-exact match: SZA's "Love"
    # is a subset of her "Love Galore", which used to resolve to the wrong video
    # and then get written into song_index.json permanently. Require at least
    # two significant tokens on the shorter side.
    return min(len(a), len(b)) >= 2

def main():
    # Get input from stdin
    try:
        input_data = json.loads(sys.stdin.read())
        track_name = input_data.get('trackName', '')
        artist_name = input_data.get('artistName', '')
    except:
        print(json.dumps({'available': False, 'error': 'Invalid input'}))
        return
    
    try:
        print(f"Searching for: '{track_name}' by '{artist_name}'", file=sys.stderr)
        print(f"Cleaned: '{clean_name(track_name)}' by '{clean_name(artist_name)}'", file=sys.stderr)

        # Look in downloads directory (overridable for tests)
        downloads_dir = os.environ.get("SPOTIFY_THEATER_DOWNLOADS", "SP-videos/downloads")

        if not os.path.exists(downloads_dir):
            print(json.dumps({'available': False, 'error': 'Downloads directory not found'}))
            return

        # Only consider folders whose artist actually matches the track's artist, so a
        # song title can never be matched against an unrelated artist's library.
        matching_artist_dirs = []
        for artist_dir in sorted(os.listdir(downloads_dir)):
            artist_path = os.path.join(downloads_dir, artist_dir)
            if not os.path.isdir(artist_path):
                continue
            if artist_matches(artist_name, artist_dir):
                matching_artist_dirs.append(artist_dir)

        if not matching_artist_dirs:
            print(f"No matching artist folder for '{artist_name}'", file=sys.stderr)
            print(json.dumps({'available': False, 'trackName': track_name, 'artistName': artist_name}))
            return

        print(f"Artist folders to search: {matching_artist_dirs}", file=sys.stderr)

        clean_track = clean_name(track_name)
        fallback = None  # confident-but-not-exact match, used only if no exact title found

        for artist_dir in matching_artist_dirs:
            artist_path = os.path.join(downloads_dir, artist_dir)
            for file in os.listdir(artist_path):
                if not file.lower().endswith('.mp4'):
                    continue

                song_name = os.path.splitext(file)[0]
                file_path = os.path.join("downloads", artist_dir, file).replace('\\', '/')

                # Exact title match wins immediately
                if clean_name(song_name) == clean_track:
                    print(f"EXACT MATCH: {artist_dir} - {song_name}", file=sys.stderr)
                    print(json.dumps({
                        'available': True,
                        'title': song_name,
                        'artist': artist_dir,
                        'filePath': file_path
                    }))
                    return

                # Otherwise remember the first confident (whole-word) match as a fallback
                if fallback is None and song_matches(track_name, song_name):
                    fallback = {
                        'available': True,
                        'title': song_name,
                        'artist': artist_dir,
                        'filePath': file_path
                    }

        if fallback:
            print(f"FALLBACK MATCH: {fallback['artist']} - {fallback['title']}", file=sys.stderr)
            print(json.dumps(fallback))
            return

        print("No match found", file=sys.stderr)
        print(json.dumps({
            'available': False,
            'trackName': track_name,
            'artistName': artist_name
        }))
        
    except Exception as e:
        print(f"Error: {str(e)}", file=sys.stderr)
        print(json.dumps({
            'available': False,
            'error': str(e),
            'trackName': track_name,
            'artistName': artist_name
        }))

if __name__ == "__main__":
    main()
