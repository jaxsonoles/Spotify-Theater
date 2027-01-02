require('dotenv').config({ quiet: true });

const express = require('express');
const path = require('path');
const fs = require('fs');
const fetch = require('node-fetch');
const { spawn } = require('child_process');
const { VideoIndex } = require('./videoIndex');
const { VideoLibrary } = require('./videoLibrary');

const app = express();

/* ---------------------------------------------------------------------------
 * Configuration
 *
 * Everything secret or machine-specific comes from .env (see .env.example).
 * We fail fast with an actionable message rather than starting a server that
 * will only break later, at the token-exchange step, with an opaque 400.
 * ------------------------------------------------------------------------- */

const SPOTIFY_CLIENT_ID = process.env.SPOTIFY_CLIENT_ID;
const SPOTIFY_CLIENT_SECRET = process.env.SPOTIFY_CLIENT_SECRET;
const PORT = Number(process.env.PORT) || 3000;
const REDIRECT_URI = process.env.SPOTIFY_REDIRECT_URI || `http://127.0.0.1:${PORT}/callback.html`;
const PYTHON_BIN = process.env.PYTHON_BIN || (process.platform === 'win32' ? 'python' : 'python3');

// Scopes live server-side so the auth request and the app's expectations can
// never drift apart; the client reads them from /api/config.
const SPOTIFY_SCOPES = [
    'user-read-private',
    'user-read-email',
    'playlist-read-private',
    'playlist-read-collaborative',
];

function assertConfigured() {
    const missing = [];
    if (!SPOTIFY_CLIENT_ID || SPOTIFY_CLIENT_ID === 'your_client_id_here') {
        missing.push('SPOTIFY_CLIENT_ID');
    }
    if (!SPOTIFY_CLIENT_SECRET || SPOTIFY_CLIENT_SECRET === 'your_client_secret_here') {
        missing.push('SPOTIFY_CLIENT_SECRET');
    }
    if (!missing.length) return;

    console.error(`
-------------------------------------------------------------------
  Spotify Theater cannot start: missing configuration
-------------------------------------------------------------------
  Not set in .env:  ${missing.join(', ')}

  1. cp .env.example .env
  2. Create an app at https://developer.spotify.com/dashboard
  3. Add this exact Redirect URI to the app's settings:
       ${REDIRECT_URI}
  4. Put the Client ID and Client Secret into .env
-------------------------------------------------------------------
`);
    process.exit(1);
}

// Changing PORT without updating the redirect URI produces a sign-in that
// fails with Spotify's opaque INVALID_CLIENT error, so say so up front.
function warnOnRedirectPortMismatch() {
    try {
        const configuredPort = new URL(REDIRECT_URI).port || '80';
        if (configuredPort !== String(PORT)) {
            console.warn(
                `\nWarning: the server listens on port ${PORT}, but SPOTIFY_REDIRECT_URI ` +
                `points at port ${configuredPort}.\n` +
                `Sign-in will fail until they match and the URI is registered on your Spotify app.\n`
            );
        }
    } catch {
        console.warn(`\nWarning: SPOTIFY_REDIRECT_URI is not a valid URL: ${REDIRECT_URI}\n`);
    }
}

assertConfigured();
warnOnRedirectPortMismatch();

// Durable track-id -> video index. This is the source of truth for playback so we
// never have to guess from a fuzzy name match. song_index.json lives at the repo root;
// stored filePaths are relative to the SP-videos directory.
const SP_VIDEOS_DIR = path.join(__dirname, 'SP-videos');
const RESOLVED_SP_VIDEOS_DIR = path.resolve(SP_VIDEOS_DIR);

// yt-dlp does not always land on .mp4; serving .webm as video/mp4 makes some
// browsers refuse to play a file they support perfectly well.
const VIDEO_MIME_TYPES = {
    '.mp4': 'video/mp4',
    '.m4v': 'video/mp4',
    '.webm': 'video/webm',
    '.mkv': 'video/x-matroska',
    '.mov': 'video/quicktime',
};
const videoIndex = new VideoIndex({
    indexPath: path.join(__dirname, 'song_index.json'),
    videosDir: SP_VIDEOS_DIR,
}).load();
console.log(`VideoIndex loaded: ${videoIndex.count()} song(s) tracked`);

// Name-based search over the downloaded files, held in memory. See
// videoLibrary.js for why this replaced a per-track Python subprocess.
const videoLibrary = new VideoLibrary({
    downloadsDir: path.join(SP_VIDEOS_DIR, 'downloads'),
}).refresh();

// Any website can request a URL here, and some URLs are printed. Without this,
// one holding control codes could drive the terminal the server runs in.
for (const level of ['log', 'warn', 'error']) {
    const print = console[level].bind(console);
    console[level] = (...parts) => print(...parts.map(part => (
        typeof part === 'string' ? part.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '?') : part)));
}

// Add JSON parsing middleware
app.use(express.json());

// Add logging middleware
app.use((req, res, next) => {
    // The path only: the query string can carry the OAuth code.
    console.log(`${new Date().toISOString()} - ${req.method} ${req.path}`);
    next();
});

// Answer only to our own names. Without this, a page on another domain that
// re-points its DNS at 127.0.0.1 could read this server from the browser.
const ALLOWED_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
try {
    ALLOWED_HOSTS.add(new URL(REDIRECT_URI).hostname);
} catch {
    // An invalid REDIRECT_URI is already reported at startup.
}
app.use((req, res, next) => {
    const host = String(req.headers.host || '').replace(/:\d+$/, '').toLowerCase();
    if (!ALLOWED_HOSTS.has(host)) {
        return res.status(403).json({ error: 'Unknown host' });
    }
    next();
});

// Browsers send a body-less POST to any address without asking first, so
// another website could cancel a running download. They always attach Origin.
app.use((req, res, next) => {
    const { origin } = req.headers;
    if (origin && req.method !== 'GET') {
        let hostname = null;
        try {
            hostname = new URL(origin).hostname;
        } catch {
            // "null", from a sandboxed frame or a local file: not our page.
        }
        if (!ALLOWED_HOSTS.has(hostname)) {
            return res.status(403).json({ error: 'Unknown origin' });
        }
    }
    next();
});

/* ---------------------------------------------------------------------------
 * Public client configuration
 *
 * The client id is not a secret, but hardcoding it in three files means three
 * places to edit when it changes - and it drifted before. The browser asks for
 * it once at startup instead. The client SECRET is never sent here.
 * ------------------------------------------------------------------------- */
app.get('/api/config', (req, res) => {
    res.json({
        clientId: SPOTIFY_CLIENT_ID,
        redirectUri: REDIRECT_URI,
        scopes: SPOTIFY_SCOPES,
    });
});

/* ---------------------------------------------------------------------------
 * Static files
 *
 * The project directory also contains .env, the video index, and the Python
 * tooling, so only the files named below are served. The checks before them
 * answer 404 for the private ones instead of the app's page.
 * ------------------------------------------------------------------------- */
const BLOCKED_STATIC = new Set([
    'song_index.json',
    'music_library.db',
    'package.json',
    'package-lock.json',
    'server.js',
    'videoindex.js',
]);

app.use((req, res, next) => {
    let decoded;
    try {
        decoded = decodeURIComponent(req.path);
    } catch {
        // Malformed percent-encoding: nothing legitimate looks like this.
        return res.status(400).json({ error: 'Malformed request path' });
    }
    const requested = path.basename(decoded).toLowerCase();
    // A leading dot covers .env and .git. These would otherwise fall through
    // into the SPA catch-all and answer 200 with index.html, which reads like
    // the file exists.
    const isDotFile = decoded.split(/[\\/]/).some(part => part.startsWith('.') && part.length > 1);

    // File names can't contain a colon on Windows, where "name::$DATA" is
    // another way to open "name", which would slip past the checks below. So
    // would a short 8.3 name: ".env" also opens as "ENV~1". Videos are exempt,
    // since a song title may contain "~1" and /api/video has its own checks.
    const isWindowsAlias = process.platform === 'win32'
        && (decoded.includes(':') || (/~\d/.test(decoded) && !req.path.startsWith('/api/')));

    if (isDotFile || isWindowsAlias || BLOCKED_STATIC.has(requested)
        || requested.endsWith('.py') || requested.endsWith('.db')
        // Exported browser cookies (SP-videos/cookies.txt) are login credentials.
        || requested.endsWith('.txt')) {
        return res.status(404).json({ error: 'Not found' });
    }
    next();
});

// Named one by one: whatever else lands in this folder stays private.
for (const file of ['index.html', 'styles.css', 'signin.css', 'auth.js', 'logo.png']) {
    app.get(`/${file}`, (req, res) => res.sendFile(path.join(__dirname, file)));
}

// Handle the root route
app.get('/', (req, res) => {
    console.log('Serving index.html for root route');
    res.sendFile(path.join(__dirname, 'index.html'));
});

// Handle the signin route
app.get('/signin.html', (req, res) => {
    console.log('Serving signin.html');
    res.sendFile(path.join(__dirname, 'signin.html'));
});

// Handle the callback route
app.get('/callback.html', (req, res) => {
    console.log('Serving callback.html');
    res.sendFile(path.join(__dirname, 'callback.html'));
});

// Upper bound on a single bulk availability request, so a malformed or hostile
// body cannot ask the server to resolve an unbounded list.
const MAX_BULK_TRACKS = 1000;

// A real download of a long music video over a slow link; generous, but finite.
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Pull the result object out of a Python script's stdout.
 *
 * The downloader interleaves yt-dlp progress lines with its final JSON, so we
 * cannot just JSON.parse() the whole stream. The previous greedy /\{.*\}/s
 * matched from the FIRST brace anywhere in the progress output to the LAST one,
 * which silently produced garbage whenever progress output contained a brace.
 * Scanning backwards for the last line that parses is both correct and cheap.
 *
 * @returns {object|null} the parsed object, or null if there wasn't one.
 */
function extractJson(stdout) {
    const trimmed = stdout.trim();
    if (!trimmed) return null;

    try {
        return JSON.parse(trimmed);
    } catch {
        // Mixed output - fall through to the scans below.
    }

    // Split on BOTH carriage returns and newlines. yt-dlp draws progress bars
    // with bare \r and no \n, so a whole download's output can arrive as one
    // 21KB "line" with the JSON buried at the end - splitting on \n alone finds
    // nothing and a successful download reads as a failure.
    const segments = trimmed.split(/[\r\n]+/);
    for (let i = segments.length - 1; i >= 0; i--) {
        const segment = segments[i].trim();
        if (!segment.startsWith('{')) continue;
        try {
            return JSON.parse(segment);
        } catch {
            // Not this segment; keep scanning upwards.
        }
    }

    // Last resort: find the final balanced {...} anywhere in the stream, so
    // output with no separator at all still yields its result object.
    //
    // Collect the opening positions up front rather than walking backwards with
    // lastIndexOf: `lastIndexOf('{', -1)` returns 0 rather than -1, which turns
    // the obvious backwards loop into an infinite one whenever the string
    // begins with a brace.
    const openings = [];
    for (let i = 0; i < trimmed.length; i++) {
        if (trimmed[i] === '{') openings.push(i);
    }

    for (let k = openings.length - 1; k >= 0; k--) {
        const start = openings[k];
        let depth = 0;
        let inString = false;
        let escaped = false;
        for (let i = start; i < trimmed.length; i++) {
            const char = trimmed[i];
            if (escaped) { escaped = false; continue; }
            if (char === '\\') { escaped = true; continue; }
            if (char === '"') { inString = !inString; continue; }
            if (inString) continue;
            if (char === '{') depth++;
            else if (char === '}' && --depth === 0) {
                try {
                    return JSON.parse(trimmed.slice(start, i + 1));
                } catch {
                    // Not valid JSON; try an earlier opening brace.
                }
                break;
            }
        }
    }

    return null;
}

// Print the "install Python" guidance once per run rather than once per track -
// a 200-track playlist would otherwise emit 200 identical stack traces.
let pythonMissingWarned = false;
function warnPythonMissing() {
    if (pythonMissingWarned) return;
    pythonMissingWarned = true;
    console.error(`
-------------------------------------------------------------------
  Could not run "${PYTHON_BIN}".

  Video search and download need Python 3 on your PATH. Install it,
  or set PYTHON_BIN in .env to the interpreter you want to use
  (commonly "python" on Windows, "python3" on macOS/Linux).

  The app still runs: videos already on disk play fine, but searching
  for and downloading new ones will fail.
-------------------------------------------------------------------
`);
}

/**
 * Resolve one track to a local video.
 *
 * Two tiers, both in-memory:
 *   1. Exact Spotify track-id lookup in the durable index - never wrong.
 *   2. Name search over the in-memory library scan.
 *
 * Tier 2 used to spawn a Python process per track. See videoLibrary.js.
 */
function resolveTrack({ trackName, artistName, trackId }) {
    // 1. Exact lookup by Spotify track id.
    if (trackId) {
        const indexed = videoIndex.lookup(trackId);
        if (indexed) {
            return {
                available: true,
                filePath: indexed.filePath,
                title: indexed.title,
                artist: indexed.artist,
                source: 'index',
            };
        }
    }

    // 2. Fall back to the name search for tracks not yet in the index.
    const video = videoLibrary.search(trackName, artistName);

    if (video.available) {
        // Learn the mapping so the next play is an exact, instant lookup.
        if (trackId) {
            videoIndex.add(trackId, {
                filePath: video.filePath,
                title: video.title,
                artist: video.artist,
                trackName,
                artistName,
            });
        }
        return {
            available: true,
            filePath: video.filePath,
            title: video.title,
            artist: video.artist,
            source: 'search',
        };
    }

    return { available: false, trackName, artistName };
}

// API endpoint to check if a video is available locally
app.post('/api/check-video', (req, res) => {
    const { trackName, artistName, trackId } = req.body;

    if (!trackName || !artistName) {
        return res.status(400).json({ error: 'Track name and artist name are required' });
    }

    try {
        res.json(resolveTrack({ trackName, artistName, trackId }));
    } catch (error) {
        console.error('Error checking video availability:', error);
        res.status(500).json({ error: 'Failed to check video availability' });
    }
});

/**
 * Bulk availability check.
 *
 * The client used to fire one request per track in batches of five with a
 * hardcoded 100ms pause between batches - a 200-track playlist paid 40 round
 * trips and 3.9 seconds of pure sleep before it could show anything. Resolving
 * the whole playlist in one call takes single-digit milliseconds.
 */
app.post('/api/check-videos', (req, res) => {
    const { tracks } = req.body;

    if (!Array.isArray(tracks)) {
        return res.status(400).json({ error: 'Expected { tracks: [...] }' });
    }
    if (tracks.length > MAX_BULK_TRACKS) {
        return res.status(413).json({ error: `Too many tracks; the limit is ${MAX_BULK_TRACKS}.` });
    }

    try {
        const started = Date.now();
        const results = tracks.map(track => {
            if (!track || !track.trackName || !track.artistName) {
                return { available: false, trackId: track && track.trackId };
            }
            return { ...resolveTrack(track), trackId: track.trackId };
        });

        const playable = results.filter(r => r.available).length;
        console.log(`Bulk check: ${playable}/${results.length} playable in ${Date.now() - started}ms`);
        res.json({ results });
    } catch (error) {
        console.error('Error in bulk availability check:', error);
        res.status(500).json({ error: 'Failed to check video availability' });
    }
});

// Library stats / reverse lookup — handy for confirming how many songs are tracked
// and recovering a track id by name.
app.get('/api/library/stats', (req, res) => {
    const { trackName, artistName } = req.query;
    if (trackName) {
        const found = videoIndex.findByName(trackName, artistName);
        return res.json({ count: videoLibrary.size, indexed: videoIndex.count(), match: found });
    }
    // `count` is the number of video FILES on disk - the honest answer to
    // "how big is my library". `indexed` is how many Spotify track ids we have
    // learned a mapping for, which is a different (and usually larger) number.
    res.json({ count: videoLibrary.size, indexed: videoIndex.count() });
});

// API endpoint to serve local video files
app.get('/api/video/:filename(*)', (req, res) => {
    // Express has already percent-decoded the route param. Decoding it a second
    // time corrupts any filename containing a literal '%' ("50% Off.mp4") and
    // throws URIError on some inputs.
    const filename = req.params.filename;

    // The filename comes from direct_search.py as "downloads/ArtistName/SongName.mp4"
    const videoPath = path.join(SP_VIDEOS_DIR, filename);

    // Security check: the resolved path must be strictly INSIDE SP-videos.
    // A plain startsWith() would also accept a sibling directory whose name
    // merely begins with "SP-videos" (e.g. SP-videos-backup), so compare the
    // relative path instead.
    const resolvedPath = path.resolve(videoPath);
    const relative = path.relative(RESOLVED_SP_VIDEOS_DIR, resolvedPath);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
        console.warn(`Blocked path traversal attempt: ${resolvedPath}`);
        return res.status(403).json({ error: 'Access denied' });
    }

    // Only video files: SP-videos can also hold exported browser cookies.
    if (!VIDEO_MIME_TYPES[path.extname(resolvedPath).toLowerCase()]) {
        return res.status(404).json({ error: 'Video file not found' });
    }

    // Check if file exists
    if (!fs.existsSync(videoPath)) {
        console.log(`Video not found: ${videoPath}`);
        return res.status(404).json({ error: 'Video file not found' });
    }

    // Get file stats
    const stats = fs.statSync(videoPath);
    const fileSize = stats.size;
    const range = req.headers.range;
    
    console.log(`Serving video: ${videoPath} (${fileSize} bytes)`);
    
    const contentType = VIDEO_MIME_TYPES[path.extname(videoPath).toLowerCase()] || 'video/mp4';

    if (range) {
        // Handle range requests for video seeking.
        const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
        if (!match || (!match[1] && !match[2])) {
            res.setHeader('Content-Range', `bytes */${fileSize}`);
            return res.status(416).end();
        }

        // "bytes=-500" means the last 500 bytes, not "from 0 to 500".
        let start = match[1] ? parseInt(match[1], 10) : fileSize - parseInt(match[2], 10);
        let end = match[1] && match[2] ? parseInt(match[2], 10) : fileSize - 1;

        start = Math.max(0, start);
        end = Math.min(end, fileSize - 1);

        // An unsatisfiable range used to reach createReadStream and hang the
        // response with no reply at all.
        if (start > end) {
            res.setHeader('Content-Range', `bytes */${fileSize}`);
            return res.status(416).end();
        }

        const file = fs.createReadStream(videoPath, { start, end });
        file.on('error', err => {
            console.error(`Video stream error for ${videoPath}:`, err.message);
            res.destroy();
        });
        // If the user seeks away or closes the tab, stop reading from disk.
        res.on('close', () => file.destroy());

        res.writeHead(206, {
            'Content-Range': `bytes ${start}-${end}/${fileSize}`,
            'Accept-Ranges': 'bytes',
            'Content-Length': end - start + 1,
            'Content-Type': contentType,
        });
        file.pipe(res);
    } else {
        // Serve entire file
        const file = fs.createReadStream(videoPath);
        file.on('error', err => {
            console.error(`Video stream error for ${videoPath}:`, err.message);
            res.destroy();
        });
        res.on('close', () => file.destroy());

        res.writeHead(200, {
            'Content-Length': fileSize,
            'Content-Type': contentType,
            'Accept-Ranges': 'bytes',
        });
        file.pipe(res);
    }
});

// Helper function to download YouTube video using single_video_downloader.py
async function downloadYouTubeVideo(trackName, artistName, youtubeUrl, action) {
    try {
        // For replace action, find and backup the existing video
        let existingVideoPath = null;
        if (action === 'replace') {
            const searchResult = videoLibrary.search(trackName, artistName);
            if (searchResult.available) {
                existingVideoPath = path.join(__dirname, 'SP-videos', searchResult.filePath);
                console.log(`Found existing video to replace: ${existingVideoPath}`);
            }
        }
        
        // Use the Python script for downloading
        const scriptPath = path.join(__dirname, 'single_video_downloader.py');
        
        return new Promise((resolve) => {
            console.log(`Starting single video downloader for: "${trackName}" by "${artistName}"`);
            console.log(`YouTube URL: ${youtubeUrl}`);
            
            let settled = false;
            const settle = value => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve(value);
            };

            const pythonProcess = spawn(PYTHON_BIN, [scriptPath, youtubeUrl, trackName, artistName, 'video'], {
                cwd: SP_VIDEOS_DIR,
                stdio: ['pipe', 'pipe', 'pipe']
            });

            // A download can legitimately take minutes, but not forever - an
            // unbounded yt-dlp stall used to hold the HTTP request open until
            // the browser gave up with no error shown.
            const timer = setTimeout(() => {
                console.warn(`Download timed out after ${DOWNLOAD_TIMEOUT_MS}ms: "${trackName}"`);
                pythonProcess.kill();
                settle({ success: false, error: 'Download timed out. The video may be very long, or yt-dlp may need updating.' });
            }, DOWNLOAD_TIMEOUT_MS);

            let stdout = '';
            let stderr = '';

            pythonProcess.stdout.on('data', (data) => {
                stdout += data.toString();
            });

            pythonProcess.stderr.on('data', (data) => {
                stderr += data.toString();
                console.log(`Python stderr: ${data.toString()}`);
            });

            pythonProcess.on('error', (error) => {
                if (error.code === 'ENOENT') {
                    warnPythonMissing();
                    settle({ success: false, error: `Could not run "${PYTHON_BIN}". Set PYTHON_BIN in .env to your Python 3 interpreter.` });
                    return;
                }
                console.error(`Python process error: ${error}`);
                settle({ success: false, error: `Process error: ${error.message}` });
            });

            pythonProcess.on('close', (code) => {
                console.log(`Python process closed with code: ${code}`);

                const result = extractJson(stdout);
                if (!result) {
                    console.error('Could not parse downloader output.');
                    console.log(`Stdout: ${stdout}`);
                    console.log(`Stderr: ${stderr}`);
                    settle({
                        success: false,
                        error: stderr.trim().split('\n').pop() || 'The downloader produced no usable output.',
                    });
                    return;
                }

                if (!result.success) {
                    console.log(`Download failed: ${result.error}`);
                    settle({ success: false, error: result.error });
                    return;
                }

                // For replace action, delete the old video - but ONLY if it is a
                // different file. In the common case (same track, same artist)
                // yt-dlp writes to the exact path we just looked up, so the
                // "old" video IS the new download, and deleting it left the
                // user with no video at all.
                if (action === 'replace' && existingVideoPath) {
                    const newPath = path.resolve(SP_VIDEOS_DIR, result.file_path);
                    const oldPath = path.resolve(existingVideoPath);
                    if (oldPath !== newPath && fs.existsSync(oldPath)) {
                        try {
                            fs.unlinkSync(oldPath);
                            console.log(`Deleted old video: ${oldPath}`);
                        } catch (deleteError) {
                            console.log(`Warning: Could not delete old video: ${deleteError.message}`);
                        }
                    } else if (oldPath === newPath) {
                        console.log(`Replacement overwrote the original in place: ${newPath}`);
                    }
                }

                // The library scan is now stale: force a rescan so the new file
                // is findable by name immediately rather than after the TTL.
                videoLibrary.invalidate();

                console.log(`Download successful: ${result.message}`);
                settle({
                    success: true,
                    filePath: result.file_path,
                    message: `Video ${action === 'download' ? 'downloaded' : 'replaced'} successfully`,
                });
            });

            pythonProcess.stdin.on('error', () => {});
        });
        
    } catch (error) {
        console.error('Error in downloadYouTubeVideo:', error);
        return { success: false, error: error.message };
    }
}


// API endpoint to download YouTube video for unavailable song
app.post('/api/download-youtube', async (req, res) => {
    const { trackName, artistName, youtubeUrl, trackId } = req.body;

    if (!trackName || !artistName || !youtubeUrl) {
        return res.status(400).json({ error: 'Track name, artist name, and YouTube URL are required' });
    }

    try {
        console.log(`Downloading YouTube video for: "${trackName}" by "${artistName}"`);
        console.log(`YouTube URL: ${youtubeUrl}`);

        const result = await downloadYouTubeVideo(trackName, artistName, youtubeUrl, 'download');

        if (result.success) {
            // Record the exact track-id -> file mapping for future instant lookups.
            if (trackId) {
                videoIndex.add(trackId, { filePath: result.filePath, trackName, artistName });
            }
            res.json({ success: true, message: 'Video downloaded successfully', filePath: result.filePath });
        } else {
            res.status(500).json({ success: false, error: result.error });
        }
    } catch (error) {
        console.error('Error downloading YouTube video:', error);
        res.status(500).json({ success: false, error: 'Failed to download video' });
    }
});

// API endpoint to replace existing video with YouTube download
app.post('/api/replace-youtube', async (req, res) => {
    const { trackName, artistName, youtubeUrl, trackId } = req.body;

    if (!trackName || !artistName || !youtubeUrl) {
        return res.status(400).json({ error: 'Track name, artist name, and YouTube URL are required' });
    }

    try {
        console.log(`Replacing video for: "${trackName}" by "${artistName}"`);
        console.log(`YouTube URL: ${youtubeUrl}`);

        const result = await downloadYouTubeVideo(trackName, artistName, youtubeUrl, 'replace');

        if (result.success) {
            // Update the mapping to point at the freshly downloaded file.
            if (trackId) {
                videoIndex.add(trackId, { filePath: result.filePath, trackName, artistName });
            }
            res.json({ success: true, message: 'Video replaced successfully', filePath: result.filePath });
        } else {
            res.status(500).json({ success: false, error: result.error });
        }
    } catch (error) {
        console.error('Error replacing YouTube video:', error);
        res.status(500).json({ success: false, error: 'Failed to replace video' });
    }
});

/* ---------------------------------------------------------------------------
 * Bulk download
 *
 * The browser already knows which tracks a playlist holds and which have no
 * local video, so it posts that list here and the Python worker just fetches
 * them. Progress comes back as newline-delimited JSON on the worker's stdout
 * and is relayed to the page over Server-Sent Events.
 *
 * One job at a time: these are network- and disk-heavy, and two concurrent
 * runs would fight over the same files.
 * ------------------------------------------------------------------------- */

const syncJob = {
    id: null,
    child: null,
    startedAt: 0,
    total: 0,
    completed: 0,
    downloaded: 0,
    failed: 0,
    skipped: 0,
    current: null,
    finished: false,
    cancelled: false,
    errors: [],
    listeners: new Set(),
};

function broadcastSyncEvent(event) {
    const payload = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of syncJob.listeners) {
        try {
            res.write(payload);
        } catch {
            syncJob.listeners.delete(res);
        }
    }
}

function syncSnapshot() {
    return {
        jobId: syncJob.id,
        running: Boolean(syncJob.child) && !syncJob.finished,
        total: syncJob.total,
        completed: syncJob.completed,
        downloaded: syncJob.downloaded,
        failed: syncJob.failed,
        skipped: syncJob.skipped,
        current: syncJob.current,
        finished: syncJob.finished,
        cancelled: syncJob.cancelled,
        errors: syncJob.errors.slice(-20),
    };
}

/** Apply one worker event to server state, then fan it out to the page. */
function handleSyncEvent(event) {
    if (event.event === 'start') {
        syncJob.total = event.total;
    } else if (event.event === 'progress') {
        syncJob.current = {
            index: event.index,
            trackName: event.trackName,
            artistName: event.artistName,
            status: event.status,
        };
    } else if (event.event === 'result') {
        syncJob.completed += 1;
        if (event.ok) {
            if (event.skipped) syncJob.skipped += 1;
            else syncJob.downloaded += 1;

            // Record the mapping so the app resolves this track by id from now
            // on, exactly as the single-track download endpoint does.
            if (event.trackId && event.filePath) {
                videoIndex.add(event.trackId, {
                    filePath: event.filePath,
                    trackName: event.trackName,
                    artistName: event.artistName,
                });
            }
            videoLibrary.invalidate();
        } else {
            syncJob.failed += 1;
            syncJob.errors.push({
                trackId: event.trackId,
                trackName: event.trackName,
                error: event.error,
            });
        }
    } else if (event.event === 'done') {
        syncJob.finished = true;
        syncJob.current = null;
    }

    broadcastSyncEvent({ ...event, progress: syncSnapshot() });
}

/**
 * Remove yt-dlp's partial-download scratch files.
 *
 * Killing a download mid-flight leaves a .part (which can be tens of MB) and a
 * .ytdl resume file in the artist folder. yt-dlp's own cleanup only sweeps the
 * top level of downloads/, so these were never collected.
 */
function cleanupPartialDownloads() {
    const downloadsDir = path.join(SP_VIDEOS_DIR, 'downloads');
    let removed = 0;

    let artistDirs;
    try {
        artistDirs = fs.readdirSync(downloadsDir, { withFileTypes: true });
    } catch {
        return;
    }

    for (const dirent of artistDirs) {
        if (!dirent.isDirectory()) continue;
        const artistPath = path.join(downloadsDir, dirent.name);
        let files;
        try {
            files = fs.readdirSync(artistPath);
        } catch {
            continue;
        }
        for (const file of files) {
            if (!/\.(part|ytdl|temp)$/i.test(file)) continue;
            try {
                fs.unlinkSync(path.join(artistPath, file));
                removed++;
            } catch {
                // Still locked by a dying process; it will be caught next time.
            }
        }
    }

    if (removed) console.log(`Cleaned up ${removed} partial download file(s)`);
}

function finishSyncJob(reason) {
    syncJob.finished = true;
    syncJob.child = null;
    syncJob.current = null;

    // A cancelled or crashed run leaves partial files behind. Sweep on a short
    // delay: a killed yt-dlp can still be flushing when its process exits, and
    // a file created a moment after the sweep would survive it.
    if (reason !== 'complete') {
        setTimeout(cleanupPartialDownloads, 2000).unref();
    }
    broadcastSyncEvent({ event: 'end', reason, progress: syncSnapshot() });
    // Listeners stay connected: the same page may start another download, and
    // reopening the stream per job would race with the job starting.
    //
    // Persist everything learned during the run rather than waiting for the
    // debounce, since a long sync can add hundreds of mappings.
    if (typeof videoIndex.flush === 'function') videoIndex.flush();
}

app.post('/api/sync/start', (req, res) => {
    const { tracks } = req.body;

    if (!Array.isArray(tracks) || tracks.length === 0) {
        return res.status(400).json({ error: 'Expected { tracks: [...] } with at least one track' });
    }
    if (tracks.length > MAX_BULK_TRACKS) {
        return res.status(413).json({ error: `Too many tracks; the limit is ${MAX_BULK_TRACKS}.` });
    }
    if (syncJob.child && !syncJob.finished) {
        return res.status(409).json({ error: 'A download is already running.', progress: syncSnapshot() });
    }

    const scriptPath = path.join(SP_VIDEOS_DIR, 'bulk_download.py');
    if (!fs.existsSync(scriptPath)) {
        return res.status(500).json({ error: 'bulk_download.py is missing from SP-videos/' });
    }

    // Clear scratch files left by a previous cancel or crash before adding more.
    cleanupPartialDownloads();

    Object.assign(syncJob, {
        id: `sync_${Date.now()}`,
        startedAt: Date.now(),
        total: tracks.length,
        completed: 0,
        downloaded: 0,
        failed: 0,
        skipped: 0,
        current: null,
        finished: false,
        cancelled: false,
        errors: [],
    });

    const child = spawn(PYTHON_BIN, [scriptPath], {
        cwd: SP_VIDEOS_DIR,
        stdio: ['pipe', 'pipe', 'pipe'],
    });
    syncJob.child = child;

    let buffer = '';
    child.stdout.on('data', chunk => {
        buffer += chunk.toString();
        // Events are newline-delimited; hold back the trailing partial line.
        const lines = buffer.split('\n');
        buffer = lines.pop();
        for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            try {
                handleSyncEvent(JSON.parse(trimmed));
            } catch {
                console.warn(`Unparseable sync event: ${trimmed.slice(0, 200)}`);
            }
        }
    });

    child.stderr.on('data', chunk => {
        // Worker diagnostics and yt-dlp noise; useful in the terminal only.
        const text = chunk.toString().trim();
        if (text) console.log(`[sync] ${text.split('\n').pop()}`);
    });

    child.on('error', error => {
        if (error.code === 'ENOENT') warnPythonMissing();
        syncJob.errors.push({ error: `Could not run ${PYTHON_BIN}: ${error.message}` });
        finishSyncJob('error');
    });

    child.on('close', code => {
        finishSyncJob(syncJob.cancelled ? 'cancelled' : (code === 0 ? 'complete' : `exit ${code}`));
    });

    child.stdin.on('error', () => {});
    child.stdin.write(JSON.stringify({ tracks }));
    child.stdin.end();

    console.log(`Bulk download started: ${tracks.length} track(s)`);
    res.json({ jobId: syncJob.id, progress: syncSnapshot() });
});

// Live progress. One long-lived response per open page.
app.get('/api/sync/events', (req, res) => {
    res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
    });

    // Send current state immediately so a page that connects late, or
    // reconnects, renders the right thing straight away.
    res.write(`data: ${JSON.stringify({ event: 'snapshot', progress: syncSnapshot() })}\n\n`);

    // Stay subscribed even when nothing is running. The page opens this stream
    // once on load, long before the user starts a download - closing it here
    // meant the job that followed had nobody listening.
    syncJob.listeners.add(res);
    // Comment frames keep proxies and idle timeouts from closing the stream.
    const keepAlive = setInterval(() => {
        try { res.write(': ping\n\n'); } catch { /* closed */ }
    }, 15_000);

    req.on('close', () => {
        clearInterval(keepAlive);
        syncJob.listeners.delete(res);
    });
});

app.get('/api/sync/status', (req, res) => res.json(syncSnapshot()));

app.post('/api/sync/cancel', (req, res) => {
    if (!syncJob.child || syncJob.finished) {
        return res.json({ cancelled: false, progress: syncSnapshot() });
    }

    syncJob.cancelled = true;
    const { pid } = syncJob.child;

    // yt-dlp shells out to ffmpeg, so kill the whole tree. On Windows a plain
    // kill() leaves the merge running and holding the output file open.
    if (process.platform === 'win32') {
        spawn('taskkill', ['/pid', String(pid), '/t', '/f']);
    } else {
        try { process.kill(-pid, 'SIGKILL'); } catch { syncJob.child.kill('SIGKILL'); }
    }

    console.log('Bulk download cancelled');
    res.json({ cancelled: true, progress: syncSnapshot() });
});

/* ---------------------------------------------------------------------------
 * Spotify token endpoints
 *
 * The client secret never leaves the server, so both the initial code exchange
 * and the hourly refresh have to be proxied through here.
 * ------------------------------------------------------------------------- */

const SPOTIFY_BASIC_AUTH = `Basic ${Buffer
    .from(`${SPOTIFY_CLIENT_ID}:${SPOTIFY_CLIENT_SECRET}`)
    .toString('base64')}`;

/**
 * POST a grant to Spotify and relay the answer verbatim.
 *
 * Spotify's error responses matter: a 429 must not be reported as a 400, or the
 * client retries into a rate limit it cannot see. And on gateway errors Spotify
 * returns HTML, so response.json() throws - that used to turn a readable
 * upstream failure into a generic 500.
 */
async function requestSpotifyToken(res, params, label) {
    try {
        const tokenResponse = await fetch('https://accounts.spotify.com/api/token', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                'Authorization': SPOTIFY_BASIC_AUTH,
            },
            body: new URLSearchParams(params),
        });

        const raw = await tokenResponse.text();
        let payload;
        try {
            payload = JSON.parse(raw);
        } catch {
            payload = { error: 'spotify_unavailable', error_description: raw.slice(0, 300) };
        }

        if (!tokenResponse.ok) {
            console.error(`${label} failed (${tokenResponse.status}):`, payload.error_description || payload.error);
            // Forward the real status so the client can distinguish "your code
            // expired" (400) from "slow down" (429) from "Spotify is down" (5xx).
            return res.status(tokenResponse.status).json(payload);
        }

        return res.json(payload);
    } catch (error) {
        console.error(`${label} error:`, error);
        return res.status(502).json({
            error: 'spotify_unreachable',
            error_description: 'Could not reach Spotify. Check your internet connection.',
        });
    }
}

// Exchange the one-time authorization code for an access + refresh token.
app.post('/api/token', async (req, res) => {
    const { code } = req.body;

    if (!code) {
        return res.status(400).json({ error: 'Authorization code is required' });
    }

    return requestSpotifyToken(res, {
        grant_type: 'authorization_code',
        code,
        redirect_uri: REDIRECT_URI,
    }, 'Token exchange');
});

// Trade a refresh token for a fresh access token. Without this the app hard
// expired to the sign-in page after exactly one hour, every time, even though
// callback.html had been storing a perfectly good refresh token all along.
app.post('/api/refresh', async (req, res) => {
    const { refresh_token: refreshToken } = req.body;

    if (!refreshToken) {
        return res.status(400).json({ error: 'Refresh token is required' });
    }

    return requestSpotifyToken(res, {
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
    }, 'Token refresh');
});

// Handle all other routes
app.get('*', (req, res) => {
    // An unknown /api/* path is a bug, not a deep link. Returning index.html for
    // it made the client's response.json() fail with "Unexpected token <",
    // which is a genuinely confusing way to learn you typo'd an endpoint.
    if (req.path.startsWith('/api/')) {
        return res.status(404).json({ error: `No such endpoint: ${req.path}` });
    }
    console.log('Serving index.html for catch-all route:', req.url);
    res.sendFile(path.join(__dirname, 'index.html'));
});

// Error handling
app.use((err, req, res, next) => {
    console.error('Server error:', err);
    res.status(500).send('Internal Server Error');
});

const server = app.listen(PORT, '127.0.0.1', () => {
    console.log(`
  Spotify Theater is running
    http://127.0.0.1:${PORT}

    Library:      ${videoLibrary.size} video file(s), ${videoIndex.count()} track mapping(s)
    Redirect URI: ${REDIRECT_URI}
    Python:       ${PYTHON_BIN}

  Press Ctrl+C to stop
`);
});

// Without this, restarting after a crash hits EADDRINUSE with a raw stack trace.
server.on('error', error => {
    if (error.code === 'EADDRINUSE') {
        console.error(`\nPort ${PORT} is already in use - another copy of the server is probably running.`);
        console.error(`Stop it, or set a different PORT in .env (and update SPOTIFY_REDIRECT_URI to match).\n`);
        process.exit(1);
    }
    throw error;
});

// The video index batches writes, so anything learned in the last couple of
// seconds is still in memory. Flush it on every way out of the process, not
// just Ctrl+C - an uncaught exception would otherwise silently drop mappings.
function flushVideoIndex() {
    try {
        if (typeof videoIndex.flush === 'function') videoIndex.flush();
    } catch (error) {
        console.error('Could not flush the video index:', error.message);
    }
}

// 'exit' only permits synchronous work, which is exactly what flush() does.
process.on('exit', flushVideoIndex);

process.on('uncaughtException', error => {
    console.error('Uncaught exception:', error);
    process.exit(1);
});

let shuttingDown = false;
for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
        if (shuttingDown) return;
        shuttingDown = true;
        console.log('\nShutting down...');
        flushVideoIndex();
        server.close(() => process.exit(0));
        // Don't let a hung video stream keep the process alive forever.
        setTimeout(() => process.exit(0), 2000).unref();
    });
}
