/**
 * The `state` check in callback.html, the page Spotify redirects back to.
 *
 * Without it, a link to callback.html?code=... on any website could sign the
 * user in to somebody else's Spotify account.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const HTML = fs.readFileSync(path.join(__dirname, '..', 'callback.html'), 'utf8');
const SCRIPT = /<script>([\s\S]*?)<\/script>/.exec(HTML)[1];

/** Open callback.html with this query string; returns the codes it exchanged. */
async function openCallback(search, storedState) {
    const exchanged = [];
    const store = storedState === undefined ? {} : { spotify_auth_state: storedState };
    let onLoad;
    vm.runInNewContext(SCRIPT, {
        URLSearchParams,
        console: { log() {}, error() {} },
        window: { location: { search, replace() {} } },
        document: {
            addEventListener: (_, handler) => { onLoad = handler; },
            querySelector: () => ({ style: {} }),
            getElementById: () => ({ style: {} }),
        },
        localStorage: {
            getItem: key => store[key] ?? null,
            setItem: (key, value) => { store[key] = String(value); },
            removeItem: key => { delete store[key]; },
        },
        fetch: async (_, options) => {
            exchanged.push(JSON.parse(options.body).code);
            return { ok: true, status: 200, json: async () => ({ access_token: 'a', refresh_token: 'r', expires_in: 3600 }) };
        },
    });
    await onLoad();
    return exchanged;
}

test('a sign-in started here completes', async () => {
    assert.deepEqual(await openCallback('?code=mine&state=abc', 'abc'), ['mine']);
});

test('a code with the wrong state is refused', async () => {
    assert.deepEqual(await openCallback('?code=theirs&state=xyz', 'abc'), []);
});

test('a code with no state is refused when no sign-in was started', async () => {
    assert.deepEqual(await openCallback('?code=theirs'), []);
    assert.deepEqual(await openCallback('?code=theirs&state=', ''), []);
});
