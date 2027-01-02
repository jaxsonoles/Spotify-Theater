"""Logic tests for SP-videos/sync_playlists.py.

Covers the parts that do not need network or Spotify auth: playlist-entry
normalization across both API shapes, and the YouTube match scoring that keeps
hour-long loops, reactions and karaoke out of the library.

Run with:  npm run test:sync    (or: python test_sync_playlists.py)
"""
import os
import sys
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), 'SP-videos'))
import sync_playlists as S       # playlist/entry handling
import video_search as V         # YouTube matching

failures = 0


def check(label, actual, expected):
    global failures
    ok = actual == expected
    if not ok:
        failures += 1
        print(f"  FAIL {label}: got {actual!r}, want {expected!r}")
    else:
        print(f"  ok   {label}")


TRACK = {
    'name': 'Pop Up',
    'primary_artist': 'Shoreline Mafia',
    'artist_string': 'Shoreline Mafia',
    'duration_ms': 216000,
    'id': 'x',
}

print("--- normalize_entry ---")
new_shape = {'added_at': 'x', 'is_local': False, 'item': {
    'type': 'track', 'track': True, 'id': 'abc', 'name': 'Pop Up',
    'duration_ms': 216000, 'artists': [{'name': 'Shoreline Mafia'}, {'name': 'OhGeesy'}]}}
old_shape = {'added_at': 'x', 'track': {
    'type': 'track', 'id': 'def', 'name': 'Old One',
    'duration_ms': 1000, 'artists': [{'name': 'Someone'}]}}

n = S.normalize_entry(new_shape)
check('new /items shape resolves', n is not None, True)
check('  picks the dict, not the boolean', n['name'], 'Pop Up')
check('  primary artist', n['primary_artist'], 'Shoreline Mafia')
check('  full artist string', n['artist_string'], 'Shoreline Mafia, OhGeesy')
check('old /tracks shape resolves', S.normalize_entry(old_shape)['name'], 'Old One')
check('episode dropped', S.normalize_entry({'item': {'type': 'episode', 'id': 'e', 'name': 'Pod'}}), None)
check('local file (no id) dropped', S.normalize_entry({'item': {'type': 'track', 'name': 'L'}}), None)
check('no artists dropped', S.normalize_entry({'item': {'type': 'track', 'id': 'i', 'name': 'N', 'artists': []}}), None)
check('None dropped', S.normalize_entry(None), None)
check('empty dropped', S.normalize_entry({}), None)

print("\n--- playlist_total (both API shapes) ---")
check('new items.total', S.playlist_total({'items': {'total': 24}}), 24)
check('old tracks.total', S.playlist_total({'tracks': {'total': 7}}), 7)
check('missing -> 0', S.playlist_total({}), 0)
check('empty playlist stays 0', S.playlist_total({'items': {'total': 0}}), 0)

print("\n--- score_candidate: rejects the junk the old script accepted ---")
good = {'title': 'Shoreline Mafia - Pop Up (Prod. by thankyoutakeoff) [Official Audio]', 'duration': 216}
check('correct video accepted', V.score_candidate(good, TRACK) is not None, True)

rejects = [
    ('1-hour loop',        {'title': 'Pop Up - Shoreline Mafia [1 HOUR LOOP]', 'duration': 3600}),
    ('reaction video',     {'title': 'Pop Up Shoreline Mafia REACTION', 'duration': 600}),
    ('karaoke',            {'title': 'Pop Up (Karaoke Version)', 'duration': 216}),
    ('full album',         {'title': 'Shoreline Mafia - Full Album', 'duration': 2400}),
    ('unrelated song',     {'title': 'Drake - Headlines', 'duration': 235}),
    ('wrong length',       {'title': 'Pop Up', 'duration': 20}),
]
for label, candidate in rejects:
    check(f'rejects {label}', V.score_candidate(candidate, TRACK), None)

print("\n--- score_candidate: ranking ---")
close = {'title': 'Shoreline Mafia - Pop Up', 'duration': 216}
far = {'title': 'Shoreline Mafia - Pop Up', 'duration': 260}
check('closer duration scores higher',
      V.score_candidate(close, TRACK) > V.score_candidate(far, TRACK), True)

titled = {'title': 'Shoreline Mafia - Pop Up', 'duration': 216}
untitled = {'title': 'Pop Up', 'duration': 216}
check('artist in title scores higher',
      V.score_candidate(titled, TRACK) > V.score_candidate(untitled, TRACK), True)

print("\n--- unknown duration is tolerated, not rejected ---")
check('missing duration still scored',
      V.score_candidate({'title': 'Shoreline Mafia - Pop Up', 'duration': None}, TRACK) is not None, True)

no_len = dict(TRACK, duration_ms=0)
check('track with no duration still scored',
      V.score_candidate({'title': 'Shoreline Mafia - Pop Up', 'duration': 216}, no_len) is not None, True)

print("\n--- sign-in carries a random state ---")
# spotipy only checks the state on the way back if it was given one.
states = []


class FakeSpotify:
    def __init__(self, auth_manager):
        pass

    def current_user(self):
        return {'id': 'me'}


with mock.patch.dict(os.environ, {'SPOTIFY_CLIENT_ID': 'id', 'SPOTIFY_CLIENT_SECRET': 'secret'}), \
        mock.patch('urllib.request.urlopen'), \
        mock.patch.object(S, 'SpotifyOAuth', lambda **options: states.append(options.get('state'))), \
        mock.patch.object(S.spotipy, 'Spotify', FakeSpotify):
    S.authenticate()
    S.authenticate()
check('state is set', all(states), True)
check('state differs between sign-ins', len(set(states)), 2)

print(f"\n{failures} failures" if failures else "\nAll sync_playlists logic checks passed.")
sys.exit(1 if failures else 0)
