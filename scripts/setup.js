#!/usr/bin/env node
/**
 * First-run setup check.
 *
 * Creates .env from the template if it is missing, then reports which optional
 * pieces (Python, yt-dlp, ffmpeg) are present. Everything it checks is
 * something that otherwise fails much later with a confusing error.
 *
 * Run with: npm run setup
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const ENV_PATH = path.join(ROOT, '.env');
const ENV_EXAMPLE_PATH = path.join(ROOT, '.env.example');

const ok = message => console.log(`  [ok]   ${message}`);
const warn = message => console.log(`  [warn] ${message}`);
const fail = message => console.log(`  [MISS] ${message}`);

let blocking = 0;

console.log('\nSpotify Theater setup check\n');

/* --- Node ---------------------------------------------------------------- */
const nodeMajor = Number(process.versions.node.split('.')[0]);
if (nodeMajor >= 18) {
    ok(`Node ${process.versions.node}`);
} else {
    fail(`Node ${process.versions.node} - version 18 or newer is required`);
    blocking++;
}

/* --- .env ---------------------------------------------------------------- */
if (!fs.existsSync(ENV_PATH)) {
    if (fs.existsSync(ENV_EXAMPLE_PATH)) {
        fs.copyFileSync(ENV_EXAMPLE_PATH, ENV_PATH);
        warn('created .env from .env.example - open it and add your Spotify credentials');
        blocking++;
    } else {
        fail('.env is missing and .env.example was not found');
        blocking++;
    }
} else {
    require('dotenv').config({ path: ENV_PATH, quiet: true });
    const id = process.env.SPOTIFY_CLIENT_ID;
    const secret = process.env.SPOTIFY_CLIENT_SECRET;
    const placeholder = value => !value || value.startsWith('your_');

    if (placeholder(id) || placeholder(secret)) {
        fail('.env exists but SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET are not filled in');
        blocking++;
    } else {
        ok('.env has Spotify credentials');
        const redirect = process.env.SPOTIFY_REDIRECT_URI
            || `http://127.0.0.1:${process.env.PORT || 3000}/callback.html`;
        console.log(`         redirect URI: ${redirect}`);
        console.log('         this must match the one registered on your Spotify app exactly');
    }
}

/* --- Optional tooling ---------------------------------------------------- */
// These are only needed to DOWNLOAD new videos. Playback of an existing
// library works without any of them, so none of these are blocking.
function probe(command, args) {
    try {
        const result = spawnSync(command, args, { encoding: 'utf8', timeout: 10_000 });
        if (result.error || result.status !== 0) return null;
        return (result.stdout || result.stderr || '').trim().split('\n')[0];
    } catch {
        return null;
    }
}

const pythonBin = process.env.PYTHON_BIN || (process.platform === 'win32' ? 'python' : 'python3');
const pythonVersion = probe(pythonBin, ['--version']);
if (pythonVersion) {
    ok(`${pythonBin}: ${pythonVersion}`);

    const ytdlp = probe(pythonBin, ['-m', 'yt_dlp', '--version']);
    if (ytdlp) ok(`yt-dlp ${ytdlp}`);
    else warn(`yt-dlp not installed - downloads will fail. Fix: ${pythonBin} -m pip install -U yt-dlp`);
} else {
    warn(`could not run "${pythonBin}" - downloads will not work, playback still will`);
    warn(`set PYTHON_BIN in .env if your interpreter has a different name`);
}

const ffmpeg = probe('ffmpeg', ['-version']);
if (ffmpeg) ok(ffmpeg.slice(0, 60));
else warn('ffmpeg not found - yt-dlp cannot merge video+audio without it');

/* --- Library ------------------------------------------------------------- */
const downloadsDir = path.join(ROOT, 'SP-videos', 'downloads');
if (fs.existsSync(downloadsDir)) {
    const artists = fs.readdirSync(downloadsDir, { withFileTypes: true })
        .filter(entry => entry.isDirectory()).length;
    ok(`video library: ${artists} artist folder(s) in SP-videos/downloads`);
} else {
    warn('no SP-videos/downloads directory yet - the library is empty');
}

/* --- Verdict ------------------------------------------------------------- */
console.log('');
if (blocking) {
    console.log(`${blocking} thing(s) still need your attention (see [MISS]/[warn] above).\n`);
    process.exit(1);
}
console.log('Ready. Start the app with:  npm start\n');
