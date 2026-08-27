/**
 * In-memory index of the downloaded video library.
 *
 * WHY THIS EXISTS
 * ---------------
 * Checking whether a track has a local video used to spawn a Python process per
 * track (`direct_search.py`). Loading a 200-track playlist therefore cost up to
 * 200 interpreter starts - roughly 7 seconds of wall time, most of it CPython
 * startup, plus a re-listing of all ~577 artist directories on every single one.
 *
 * The work that process actually did is a string match over a directory tree
 * that Node can read in ~12ms. So we read it once, keep it in memory, and answer
 * from RAM. Same matching rules, same results, no subprocess.
 *
 * `direct_search.py` is still the reference implementation of the matching rules
 * and is kept in sync with this file; see `test/videoLibrary.test.js`.
 */

const fs = require('fs');
const path = require('path');

/** Extensions we treat as playable video. */
const VIDEO_EXTENSIONS = new Set(['.mp4', '.m4v', '.webm', '.mkv', '.mov']);

/**
 * Bracketed descriptors that appear in downloaded filenames but never in a
 * Spotify track name - "(Official Video)", "[HD]", "(feat. X)" and friends.
 */
const DESCRIPTOR = [
    'feat', 'ft', 'featuring', 'official', 'video', 'audio', 'lyric', 'lyrics',
    'visualizer', 'remaster', 'remastered', 'version', 'edit', 'freestyle',
    'prod', 'explicit', 'hd', '4k', 'mv', 'music\\s*video',
].join('|');

const BRACKETED_DESCRIPTOR = new RegExp(
    `\\s*[\\(\\[][^\\)\\]]*(?:${DESCRIPTOR})[^\\)\\]]*[\\)\\]]`, 'g'
);
const TRAILING_FEATURE = /\s*(?:feat\.?|ft\.?|featuring)\s+.*$/;

// Unicode-aware: Python's \w matches accented letters, JavaScript's does not.
// Using the Unicode property escapes keeps "Beyoncé" and "Björk" intact.
const PUNCTUATION = /[^\p{L}\p{N}_\s]/gu;

/** Short, common words that must not be able to carry a match on their own. */
const STOPWORDS = new Set(['the', 'a', 'an', 'of', 'and', 'to', 'in', 'on', 'with', 'feat', 'ft']);

/**
 * Normalize a track or file name for comparison.
 * Mirrors `clean_name` in direct_search.py exactly.
 */
function cleanName(name) {
    if (!name) return '';
    return String(name)
        .toLowerCase()
        .replace(BRACKETED_DESCRIPTOR, '')
        .replace(TRAILING_FEATURE, '')
        .replace(PUNCTUATION, '')
        .trim()
        .split(/\s+/)
        .filter(Boolean)
        .join(' ');
}

/** Whole-word tokens of a cleaned name, minus stopwords. */
function significantTokens(name) {
    const cleaned = cleanName(name);
    if (!cleaned) return new Set();
    const result = new Set();
    for (const token of cleaned.split(' ')) {
        if (token && !STOPWORDS.has(token)) result.add(token);
    }
    return result;
}

/** True if every member of `a` is in `b`. */
function isSubset(a, b) {
    if (a.size > b.size) return false;
    for (const value of a) {
        if (!b.has(value)) return false;
    }
    return true;
}

/**
 * True if two token sets describe the same act / title.
 *
 * Downloads are organized under the *primary* artist ("TruCarr") while the
 * Spotify track may list several ("TruCarr, DaBoii"), so a subset in either
 * direction counts - but never on an empty set, or every unknown artist would
 * match everything.
 */
function tokenSetsMatch(a, b) {
    if (!a.size || !b.size) return false;
    return isSubset(a, b) || isSubset(b, a);
}

/**
 * True if two titles are confidently the same song, short of an exact match.
 *
 * Subset matching alone is too permissive for titles: a one-word track like
 * SZA's "Love" is a token subset of her "Love Galore", so the search happily
 * returned the wrong video - and because the caller then writes the result into
 * song_index.json, the wrong answer became permanent.
 *
 * Requiring the shorter title to carry at least two significant tokens keeps
 * the useful cases (a filename with leftover descriptors) while making
 * single-word titles match exactly or not at all.
 */
function songTitlesMatch(a, b) {
    if (!tokenSetsMatch(a, b)) return false;
    // Identical token sets are the same title however they were punctuated
    // ("The Love" vs "Love"), so the two-token floor must not reject them.
    if (a.size === b.size) return true;
    return Math.min(a.size, b.size) >= 2;
}

class VideoLibrary {
    /**
     * @param {object} options
     * @param {string} options.downloadsDir Absolute path to SP-videos/downloads.
     * @param {number} [options.ttlMs] How long a scan stays fresh before a lazy rescan.
     */
    constructor({ downloadsDir, ttlMs = 60_000 }) {
        this.downloadsDir = downloadsDir;
        this.ttlMs = ttlMs;

        /** @type {Array<{artistDir:string,songName:string,filePath:string,cleanSong:string,songTokens:Set<string>}>} */
        this.entries = [];
        /** @type {Map<string, Set<string>>} artist directory name -> its significant tokens */
        this.artistTokens = new Map();

        this.scannedAt = 0;
        this.available = false;

        // Query cache. Both hits and misses are cached: previously a track with
        // no local video re-ran the full search on every playlist load, forever.
        this.queryCache = new Map();
    }

    /** Walk the downloads directory and rebuild the index. */
    refresh() {
        const started = Date.now();
        this.entries = [];
        this.artistTokens = new Map();
        this.queryCache.clear();
        this.scannedAt = started;

        let artistDirs;
        try {
            artistDirs = fs.readdirSync(this.downloadsDir, { withFileTypes: true });
        } catch (error) {
            // A fresh checkout has no downloads directory yet. That is a normal
            // state, not an error - the library is simply empty.
            if (error.code !== 'ENOENT') {
                console.error(`Could not read ${this.downloadsDir}: ${error.message}`);
            }
            this.available = false;
            return this;
        }

        this.available = true;

        // Sorted for deterministic results: the Python version left file order
        // up to the filesystem, so which "fallback" match won could vary
        // between machines for the same library.
        for (const dirent of artistDirs.sort((a, b) => a.name.localeCompare(b.name))) {
            if (!dirent.isDirectory()) continue;

            const artistDir = dirent.name;
            this.artistTokens.set(artistDir, significantTokens(artistDir));

            let files;
            try {
                files = fs.readdirSync(path.join(this.downloadsDir, artistDir));
            } catch (error) {
                console.warn(`Skipping unreadable directory ${artistDir}: ${error.message}`);
                continue;
            }

            for (const file of files.sort((a, b) => a.localeCompare(b))) {
                if (!VIDEO_EXTENSIONS.has(path.extname(file).toLowerCase())) continue;

                const songName = path.basename(file, path.extname(file));
                this.entries.push({
                    artistDir,
                    songName,
                    // Always forward slashes: this string becomes part of a URL.
                    filePath: `downloads/${artistDir}/${file}`,
                    cleanSong: cleanName(songName),
                    songTokens: significantTokens(songName),
                });
            }
        }

        console.log(
            `VideoLibrary scanned: ${this.entries.length} video(s) across ` +
            `${this.artistTokens.size} artist folder(s) in ${Date.now() - started}ms`
        );
        return this;
    }

    /** Rescan if the last scan has gone stale. Cheap no-op when fresh. */
    maybeRefresh() {
        if (Date.now() - this.scannedAt > this.ttlMs) this.refresh();
        return this;
    }

    /** Force the next lookup to rescan. Call after adding or removing a file. */
    invalidate() {
        this.scannedAt = 0;
        this.queryCache.clear();
    }

    get size() {
        return this.entries.length;
    }

    /**
     * Find a local video for a track.
     *
     * An exact cleaned-title match inside a matching artist folder always wins.
     * Failing that, the first confident whole-word match is used. A title is
     * never matched against an unrelated artist's folder.
     *
     * @returns {{available:true,title:string,artist:string,filePath:string}|{available:false}}
     */
    search(trackName, artistName) {
        this.maybeRefresh();

        // NUL-separated: joining the two fields with a space would let
        // ("Travis", "Sicko Mode") and ("Travis Sicko", "Mode") collide.

        const cacheKey = `${artistName}\u0000${trackName}`;
        const cached = this.queryCache.get(cacheKey);
        if (cached) return cached;

        // Frozen because this exact object instance is handed back on every
        // later cache hit - a caller mutating it would poison the cache.
        const result = Object.freeze(this._search(trackName, artistName));
        this.queryCache.set(cacheKey, result);
        return result;
    }

    /** @private */
    _search(trackName, artistName) {
        const miss = { available: false, trackName, artistName };

        const trackArtistTokens = significantTokens(artistName);
        if (!trackArtistTokens.size) return miss;

        // Narrow to artist folders belonging to this act first, so a common
        // title can never be served from an unrelated artist's library.
        const matchingDirs = new Set();
        for (const [artistDir, folderTokens] of this.artistTokens) {
            if (tokenSetsMatch(trackArtistTokens, folderTokens)) matchingDirs.add(artistDir);
        }
        if (!matchingDirs.size) return miss;

        const cleanTrack = cleanName(trackName);
        if (!cleanTrack) return miss;
        const trackTokens = significantTokens(trackName);

        let fallback = null;

        for (const entry of this.entries) {
            if (!matchingDirs.has(entry.artistDir)) continue;

            // Exact title match wins immediately.
            if (entry.cleanSong === cleanTrack) {
                return {
                    available: true,
                    title: entry.songName,
                    artist: entry.artistDir,
                    filePath: entry.filePath,
                };
            }

            // Otherwise remember the first confident whole-word match.
            if (!fallback && entry.cleanSong && songTitlesMatch(trackTokens, entry.songTokens)) {
                fallback = {
                    available: true,
                    title: entry.songName,
                    artist: entry.artistDir,
                    filePath: entry.filePath,
                };
            }
        }

        return fallback || miss;
    }
}

module.exports = { VideoLibrary, cleanName, significantTokens, tokenSetsMatch, songTitlesMatch };
