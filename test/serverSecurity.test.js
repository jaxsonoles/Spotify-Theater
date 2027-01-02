/**
 * What the local server refuses.
 *
 * It listens on 127.0.0.1 only, but any website open in the browser can still
 * send requests to it, and it serves the folder that also holds .env and
 * exported cookies. This starts the real server.js and checks those limits.
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
let server;
let port;
let lastType;
let printed = '';

function freePort() {
    return new Promise((resolve, reject) => {
        const probe = net.createServer().once('error', reject);
        probe.listen(0, '127.0.0.1', () => {
            const { port: free } = probe.address();
            probe.close(() => resolve(free));
        });
    });
}

/** http.request, because fetch() will not send a chosen Host or Origin. */
function send(method, urlPath, headers = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers }, res => {
            lastType = res.headers['content-type'];
            res.resume();
            res.on('end', () => resolve(res.statusCode));
        });
        req.on('error', reject);
        req.end();
    });
}

before(async () => {
    port = await freePort();
    server = spawn(process.execPath, ['server.js'], {
        cwd: ROOT,
        env: {
            ...process.env,
            PORT: String(port),
            SPOTIFY_CLIENT_ID: 'test-id',
            SPOTIFY_CLIENT_SECRET: 'test-secret',
            SPOTIFY_REDIRECT_URI: `http://127.0.0.1:${port}/callback.html`,
        },
    });
    await new Promise((resolve, reject) => {
        let output = '';
        const read = chunk => {
            output += chunk;
            printed += chunk;
            if (output.includes('Press Ctrl+C to stop')) resolve();
        };
        server.stdout.on('data', read);
        server.stderr.on('data', read);
        server.on('exit', code => reject(new Error(`server.js exited (${code}):\n${output}`)));
    });
});

after(() => server.kill());

test('another website cannot cancel a download', async () => {
    assert.equal(await send('POST', '/api/sync/cancel', { Origin: 'https://evil.example' }), 403);
    assert.equal(await send('POST', '/api/sync/cancel', { Origin: 'null' }), 403);
});

test('the app itself, and tools that send no Origin, still can', async () => {
    assert.equal(await send('POST', '/api/sync/cancel', { Origin: `http://127.0.0.1:${port}` }), 200);
    assert.equal(await send('POST', '/api/sync/cancel', { Origin: `http://localhost:${port}` }), 200);
    assert.equal(await send('POST', '/api/sync/cancel'), 200);
});

test('a foreign Host header is refused', async () => {
    assert.equal(await send('GET', '/api/config', { Host: 'evil.example' }), 403);
});

test('private files are not served', async () => {
    for (const file of ['/.env', '/%2eenv', '/SP-videos/cookies.txt', '/SP-videos/.cache', '/song_index.json']) {
        assert.equal(await send('GET', file), 404, file);
    }
});

test('private files are not served under their other Windows names', { skip: process.platform !== 'win32' }, async () => {
    for (const file of ['/.env::$DATA', '/ENV~1', '/env~1', '/%45NV%7e1', '/SP-videos/CACHE~1', '/SP-VID~1/CACHE~1']) {
        assert.equal(await send('GET', file), 404, file);
    }
});

test('a file nobody listed is answered with the app, not its content', async () => {
    for (const file of ['/auth.test.js', '/videoLibrary.js', '/scripts/setup.js', '/docs/screenshots/playlist.png']) {
        await send('GET', file);
        assert.match(lastType, /html|json/, file);
    }
});

test('a requested name cannot send control codes to the terminal', async () => {
    await send('GET', '/api/video/downloads%2Fmarker%1b%5b2J.mp4');
    for (let i = 0; i < 40 && !printed.includes('marker'); i++) await new Promise(r => setTimeout(r, 50));
    assert.match(printed, /marker\?\[2J/);
    assert.ok(!printed.includes('\x1b'));
});

test('the pages the app is made of still load', async () => {
    for (const file of ['/', '/signin.html', '/callback.html', '/styles.css', '/signin.css', '/auth.js', '/logo.png']) {
        assert.equal(await send('GET', file), 200, file);
    }
});
