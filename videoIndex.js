'use strict';

/**
 * VideoIndex — a durable, human-readable map of Spotify track id -> downloaded video.
 *
 * The index is the source of truth for "which file plays for this track", so playback never
 * has to guess from a fuzzy name match. It is written as plain JSON (song_index.json) so it
 * can be inspected, counted, and used to recover a track id by name even if the underlying
 * video files are later renamed or moved.
 *
 * Shape on disk:
 * {
 *   "version": 1,
 *   "songs": {
 *     "<spotifyTrackId>": {
 *       "filePath": "downloads/Artist/Song.mp4",   // relative to videosDir
 *       "title": "Song",
 *       "artist": "Artist",
 *       "trackName": "Original Spotify track name",
 *       "artistName": "Original Spotify artist string",
 *       "addedAt": "2026-06-21T00:00:00.000Z"
 *     }
 *   }
 * }
 */

const fs = require('fs');
const path = require('path');

class VideoIndex {
    /**
     * @param {object} opts
     * @param {string} opts.indexPath  Absolute path to the JSON index file.
     * @param {string} opts.videosDir  Absolute path the stored relative filePaths resolve against.
     */
    constructor({ indexPath, videosDir }) {
        this.indexPath = indexPath;
        this.videosDir = videosDir;
        this.data = { version: 1, songs: {} };
        this._loaded = false;
        this._dirty = false;
        this._timer = null;
        this._saveDelayMs = 2000;
    }

    load() {
        try {
            if (fs.existsSync(this.indexPath)) {
                const parsed = JSON.parse(fs.readFileSync(this.indexPath, 'utf8'));
                if (!parsed || typeof parsed !== 'object' || !parsed.songs || typeof parsed.songs !== 'object') {
                    // Parses, but isn't our shape (an empty object, an array, a future format).
                    // The mappings in it are unreadable to us but not lost, so it gets exactly the
                    // same treatment as unparseable garbage rather than being silently replaced.
                    throw new Error('index has no "songs" object');
                }
                this.data = { version: parsed.version || 1, songs: parsed.songs };
            }
        } catch (e) {
            // An unusable index should never take the app down — start fresh, but hold on to the
            // file, because the next save() is about to overwrite whatever it still contains.
            const backup = this._backupBadIndex();
            console.error(
                'VideoIndex: cannot use index at ' + this.indexPath + ' (' + e.message + ') — starting EMPTY. ' +
                (backup ? 'Previous file preserved as ' + backup : 'Previous file could NOT be backed up!')
            );
            this.data = { version: 1, songs: {} };
        }
        this._loaded = true;
        return this;
    }

    /**
     * Copy an unusable index aside before anything overwrites it. Each bad load gets a name of
     * its own, so a second failed load can't destroy the backup the first one took.
     */
    _backupBadIndex() {
        try {
            if (!fs.existsSync(this.indexPath)) return null;
            const base = this.indexPath + '.corrupt';
            let target = base;
            for (let n = 1; fs.existsSync(target); n++) {
                target = base + '.' + Date.now() + '-' + n;
            }
            fs.copyFileSync(this.indexPath, target);
            return target;
        } catch (_) {
            return null;
        }
    }

    _ensureLoaded() {
        if (!this._loaded) this.load();
    }

    /** Number of songs currently tracked. */
    count() {
        this._ensureLoaded();
        return Object.keys(this.data.songs).length;
    }

    _absPath(filePath) {
        const root = path.resolve(this.videosDir);
        const abs = path.resolve(root, filePath);
        // A stored filePath is just data in a JSON file; a `../..` in one must not be able to
        // reach anything outside the video library.
        if (abs !== root && !abs.startsWith(root + path.sep)) {
            throw new Error('path escapes videosDir: ' + filePath);
        }
        return abs;
    }

    /** Does the file backing a stored entry still exist on disk? */
    fileExists(filePath) {
        try {
            return !!filePath && fs.existsSync(this._absPath(filePath));
        } catch (_) {
            return false;
        }
    }

    /**
     * Exact lookup by Spotify track id. Returns the entry only if its file still exists,
     * so a stale mapping (file deleted/moved) falls back to a fresh search rather than
     * pointing at a missing file.
     */
    lookup(trackId) {
        this._ensureLoaded();
        if (!trackId) return null;
        const entry = this.data.songs[trackId];
        if (!entry) return null;
        if (!this.fileExists(entry.filePath)) return null;
        return entry;
    }

    /**
     * Record (or overwrite) the mapping for a track id. Returns the stored entry.
     * `addedAt` is preserved on the first insert so the file doubles as an add-history log.
     */
    add(trackId, info) {
        this._ensureLoaded();
        if (!trackId || trackId === '__proto__' || !info || !info.filePath) {
            // A dropped mapping means the track gets re-searched and re-downloaded forever, so
            // it has to be visible rather than a quiet null.
            console.warn('VideoIndex: not recording mapping for track', trackId || '(missing id)', '— no filePath in', info || null);
            return null;
        }
        const existing = this.data.songs[trackId];
        const entry = {
            filePath: info.filePath,
            title: info.title || info.trackName || '',
            artist: info.artist || info.artistName || '',
            trackName: info.trackName || info.title || '',
            artistName: info.artistName || info.artist || '',
            addedAt: (existing && existing.addedAt) || new Date().toISOString(),
            updatedAt: new Date().toISOString(),
        };
        this.data.songs[trackId] = entry;
        this._scheduleSave();
        return entry;
    }

    /** Remove a mapping (e.g. when a file is intentionally deleted). */
    remove(trackId) {
        this._ensureLoaded();
        if (this.data.songs[trackId]) {
            delete this.data.songs[trackId];
            this._scheduleSave();
            return true;
        }
        return false;
    }

    /**
     * Reverse lookup: find a track id by name/artist. Case-insensitive; artist is matched
     * loosely (substring) so "Travis Scott" finds "Travis Scott, The 1975". Intended for
     * manual recovery, not the hot path.
     */
    findByName(trackName, artistName) {
        this._ensureLoaded();
        const t = (trackName || '').trim().toLowerCase();
        const a = (artistName || '').trim().toLowerCase();
        if (!t) return null;
        for (const [id, e] of Object.entries(this.data.songs)) {
            const nameOk = (e.trackName || '').toLowerCase() === t || (e.title || '').toLowerCase() === t;
            const artistOk = !a || (e.artistName || '').toLowerCase().includes(a) || (e.artist || '').toLowerCase().includes(a);
            if (nameOk && artistOk) return { trackId: id, ...e };
        }
        return null;
    }

    /** All entries, as an array including the track id (for stats/inspection). */
    all() {
        this._ensureLoaded();
        return Object.entries(this.data.songs).map(([trackId, e]) => ({ trackId, ...e }));
    }

    /**
     * Persist soon rather than on every mutation. A playlist scan can learn a hundred-plus
     * mappings back to back, and serializing the whole index for each one blocks the event loop
     * long enough to stutter video streams already in flight. The first change in a burst is
     * still written straight away so a lone add() is durable immediately; everything that
     * follows within the window coalesces into one trailing write.
     */
    _scheduleSave() {
        this._dirty = true;
        if (this._timer) return;
        this.save();
        this._timer = setTimeout(() => {
            this._timer = null;
            if (this._dirty) this._scheduleSave();
        }, this._saveDelayMs);
        // A pending write must never be the reason the process stays up.
        if (typeof this._timer.unref === 'function') this._timer.unref();
    }

    /** Write out any pending changes right now. Called on shutdown; a no-op when clean. */
    flush() {
        if (this._timer) {
            clearTimeout(this._timer);
            this._timer = null;
        }
        if (this._dirty) this.save();
    }

    /** Atomically persist the index to disk. */
    save() {
        const dir = path.dirname(this.indexPath);
        const json = JSON.stringify(this.data, null, 2);
        const tmp = this.indexPath + '.tmp';
        try {
            if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
            const fd = fs.openSync(tmp, 'w');
            try {
                fs.writeFileSync(fd, json, 'utf8');
                // The rename is atomic, but without this the bytes may still be in the page
                // cache — a power cut then leaves a perfectly renamed empty file.
                fs.fsyncSync(fd);
            } finally {
                fs.closeSync(fd);
            }
            fs.renameSync(tmp, this.indexPath); // atomic replace on the same volume
            this._dirty = false;
        } catch (e) {
            // Fallback to a direct write if the atomic rename is unavailable.
            try {
                fs.writeFileSync(this.indexPath, json, 'utf8');
                this._dirty = false;
            } catch (e2) {
                console.error('VideoIndex: failed to save index:', e2.message);
            }
            try {
                if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
            } catch (_) { /* ignore */ }
        }
    }
}

module.exports = { VideoIndex };
