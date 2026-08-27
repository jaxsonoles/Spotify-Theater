#!/usr/bin/env python3
"""Tests for direct_search.py's matching logic.

Builds a throwaway library in a temp dir and drives the real script the same way the
server does (JSON over stdin), asserting correct matches and — critically — that the
"wrong song" bug stays fixed (a Travis Scott query must never resolve to Drakeo).
"""

import json
import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "direct_search.py")


def build_library(root):
    """Create a fake downloads/<artist>/<song>.mp4 tree."""
    tracks = {
        "Travis Scott": [
            "Don't Play (feat. The 1975 & Big Sean).mp4",
            "BUTTERFLY EFFECT.mp4",
            "MELTDOWN (feat. Drake).mp4",
        ],
        "Drakeo the Ruler": [
            "Stop Playin Wit That Man.mp4",
            "Flex Freestyle.mp4",
        ],
        "TruCarr": [
            "Outside.mp4",
        ],
    }
    downloads = os.path.join(root, "downloads")
    for artist, songs in tracks.items():
        artist_dir = os.path.join(downloads, artist)
        os.makedirs(artist_dir, exist_ok=True)
        for song in songs:
            with open(os.path.join(artist_dir, song), "w", encoding="utf-8") as f:
                f.write("x")  # contents irrelevant to the search
    return downloads


def search(downloads_dir, track_name, artist_name):
    """Invoke direct_search.py exactly like server.js does."""
    env = dict(os.environ)
    env["SPOTIFY_THEATER_DOWNLOADS"] = downloads_dir
    proc = subprocess.run(
        [sys.executable, SCRIPT],
        input=json.dumps({"trackName": track_name, "artistName": artist_name}),
        capture_output=True,
        text=True,
        env=env,
    )
    return json.loads(proc.stdout.strip())


class DirectSearchTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls._tmp = tempfile.mkdtemp(prefix="sp-search-")
        cls.downloads = build_library(cls._tmp)

    @classmethod
    def tearDownClass(cls):
        import shutil
        shutil.rmtree(cls._tmp, ignore_errors=True)

    def find(self, track, artist):
        return search(self.downloads, track, artist)

    # --- the reported bug ---------------------------------------------------
    def test_dont_play_resolves_to_travis_not_drakeo(self):
        r = self.find("Don't Play", "Travis Scott, The 1975, Big Sean")
        self.assertTrue(r["available"])
        self.assertEqual(r["artist"], "Travis Scott")
        self.assertIn("Don't Play", r["title"])

    def test_dont_play_primary_artist_only(self):
        r = self.find("Don't Play", "Travis Scott")
        self.assertTrue(r["available"])
        self.assertEqual(r["artist"], "Travis Scott")

    def test_travis_query_never_matches_drakeo(self):
        # Even a title that loosely echoes a Drakeo song must not cross artists.
        r = self.find("Play", "Travis Scott")
        if r["available"]:
            self.assertEqual(r["artist"], "Travis Scott")

    # --- normal exact matches ----------------------------------------------
    def test_exact_match_simple(self):
        r = self.find("BUTTERFLY EFFECT", "Travis Scott")
        self.assertTrue(r["available"])
        self.assertEqual(r["artist"], "Travis Scott")

    def test_match_with_feat_in_filename(self):
        r = self.find("MELTDOWN", "Travis Scott, Drake")
        self.assertTrue(r["available"])
        self.assertIn("MELTDOWN", r["title"])

    def test_multi_artist_primary_folder(self):
        r = self.find("Outside", "TruCarr, DaBoii")
        self.assertTrue(r["available"])
        self.assertEqual(r["artist"], "TruCarr")

    def test_drakeo_own_song_resolves(self):
        r = self.find("Stop Playin Wit That Man", "Drakeo the Ruler")
        self.assertTrue(r["available"])
        self.assertEqual(r["artist"], "Drakeo the Ruler")

    # --- negative cases -----------------------------------------------------
    def test_unknown_artist_not_available(self):
        r = self.find("Some Song", "Nonexistent Artist")
        self.assertFalse(r["available"])

    def test_unknown_song_known_artist_not_available(self):
        r = self.find("This Song Does Not Exist Anywhere", "Travis Scott")
        self.assertFalse(r["available"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
