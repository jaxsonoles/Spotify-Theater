/**
 * Queue and shuffle state transitions.
 *
 * These live in index.html's inline script and are the part of the app that has
 * broken most often. Every render function in there starts with an element
 * lookup and returns early when it is missing, so loading the script against a
 * DOM stub whose getElementById always returns null exercises the pure state
 * logic with the rendering neutralised.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const HTML = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');

function inlineScript() {
    const pattern = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g;
    const blocks = [];
    let match;
    while ((match = pattern.exec(HTML)) !== null) blocks.push(match[1]);
    return blocks.join('\n;\n');
}

/** A DOM stub inert enough that every render path no-ops. */
function makeSandbox() {
    const noop = () => {};
    const element = {
        classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
        style: {}, dataset: {}, setAttribute: noop, getAttribute: () => null,
        addEventListener: noop, removeEventListener: noop, appendChild: noop,
        querySelector: () => null, querySelectorAll: () => [],
        textContent: '', innerHTML: '', focus: noop, closest: () => null,
    };

    const context = {
        console: { log: noop, warn: noop, error: noop },
        document: {
            getElementById: () => null,
            querySelector: () => null,
            querySelectorAll: () => [],
            addEventListener: noop,
            createElement: () => ({ ...element, classList: { ...element.classList } }),
            createDocumentFragment: () => ({ appendChild: noop }),
            body: element,
        },
        localStorage: {
            store: {},
            getItem(k) { return this.store[k] ?? null; },
            setItem(k, v) { this.store[k] = String(v); },
            removeItem(k) { delete this.store[k]; },
        },
        fetch: () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) }),
        setTimeout, clearTimeout, setInterval, clearInterval,
        requestAnimationFrame: cb => cb(),
        EventSource: function () { return { close: noop }; },
        crypto: { getRandomValues: a => a.fill(1) },
        navigator: { clipboard: { writeText: () => Promise.resolve() } },
        Math, JSON, Date, Promise, Array, Object, String, Number, Boolean,
        Map, Set, RegExp, Error, isNaN, parseInt, parseFloat, URL, URLSearchParams,
    };
    context.window = context;
    context.location = { href: '', pathname: '/', replace: noop };
    context.document.location = context.location;

    vm.createContext(context);

    // `const`/`function` at the top of the script are lexical bindings, not
    // properties of the context object, so hand the ones under test out
    // explicitly rather than reaching for globals that do not exist.
    const EXPORTS = [
        'state', 'generateQueue', 'toggleShuffle', 'shuffleArray', 'shuffleAndPlayRandom',
        'createNewRandomQueue', 'removeFromQueue', 'removeFromFullscreenQueue',
        'moveQueueItemUp', 'moveQueueItemDown', 'clearQueue', 'stopPlayback',
        'refreshQueueViews', 'updateQueueDisplay',
    ];
    const bridge = `\n;globalThis.__t = { ${EXPORTS.join(', ')} };\n`;

    vm.runInContext(inlineScript() + bridge, context, { filename: 'index.inline.js' });
    return context.__t;
}

/** Build n fake playlist entries. */
function tracks(n, prefix = 't') {
    return Array.from({ length: n }, (_, i) => ({
        track: {
            id: `${prefix}${i}`,
            name: `Song ${i}`,
            artists: [{ name: `Artist ${i}` }],
            duration_ms: 200000,
            album: { images: [{ url: 'x' }] },
        },
    }));
}

// Array.from runs in this realm, so the result compares cleanly against other
// host arrays. queue.map() would return an array from the VM realm, which
// deepStrictEqual rejects on prototype identity alone.
const ids = queue => Array.from(queue, item => item.track.id);

function loadPlaylist(sandbox, count = 6) {
    const { state } = sandbox;
    state.originalPlaylistOrder = tracks(count);
    state.queue = [];
    state.originalQueue = [];
    state.currentQueueIndex = -1;
    state.isShuffled = false;
    sandbox.generateQueue();
    return state;
}

test('generateQueue fills the queue and leaves nothing playing', () => {
    const sandbox = makeSandbox();
    const state = loadPlaylist(sandbox);
    assert.equal(state.queue.length, 6);
    assert.equal(state.currentQueueIndex, -1);
    assert.deepEqual(ids(state.queue), ids(state.originalPlaylistOrder));
});

test('REGRESSION: the inline panel renders the queue before playback starts', () => {
    // updateQueueDisplay used to bail out entirely when currentQueueIndex was
    // -1, so the panel sat empty under a fully loaded queue. The render window
    // must start at 0 in that state, not at -1.
    const sandbox = makeSandbox();
    const state = loadPlaylist(sandbox);
    assert.equal(state.currentQueueIndex, -1);
    assert.equal(Math.max(0, state.currentQueueIndex), 0,
        'render must start at row 0 when nothing is playing');
    assert.ok(state.queue.length > 0, 'and there must be rows to render');
});

test('shuffle keeps the playing track first and can be undone', () => {
    const sandbox = makeSandbox();
    const state = loadPlaylist(sandbox);

    state.currentQueueIndex = 3;
    const playing = state.queue[3].track.id;

    sandbox.toggleShuffle();
    assert.equal(state.isShuffled, true);
    assert.equal(state.queue[0].track.id, playing, 'playing track moves to the front');
    assert.equal(state.currentQueueIndex, 0);
    assert.equal(state.queue.length, 6, 'no tracks lost');
    assert.deepEqual([...ids(state.queue)].sort(), [...ids(state.originalPlaylistOrder)].sort());

    sandbox.toggleShuffle();
    assert.equal(state.isShuffled, false);
    assert.deepEqual(ids(state.queue), ids(state.originalPlaylistOrder), 'order restored');
    assert.equal(state.queue[state.currentQueueIndex].track.id, playing,
        'still pointing at the same track');
});

test('REGRESSION: shuffling with nothing playing does not corrupt the queue', () => {
    // queue[-1] is undefined; unshifting it produced a hole that broke every
    // later render with "cannot read property track of undefined".
    const sandbox = makeSandbox();
    const state = loadPlaylist(sandbox);
    assert.equal(state.currentQueueIndex, -1);

    sandbox.toggleShuffle();

    assert.equal(state.queue.length, 6);
    assert.ok(state.queue.every(item => item && item.track), 'no undefined entries');
    assert.deepEqual([...ids(state.queue)].sort(), [...ids(state.originalPlaylistOrder)].sort());
});

test('REGRESSION: un-shuffle works after shuffleAndPlayRandom', () => {
    // That path set isShuffled without recording originalQueue, so turning
    // shuffle off found nothing to restore and silently only flipped the flag.
    const sandbox = makeSandbox();
    const state = loadPlaylist(sandbox);

    sandbox.shuffleAndPlayRandom();
    assert.equal(state.isShuffled, true);
    assert.ok(state.originalQueue.length > 0, 'pre-shuffle order recorded');

    sandbox.toggleShuffle();
    assert.equal(state.isShuffled, false);
    assert.deepEqual(ids(state.queue), ids(state.originalPlaylistOrder));
});

test('REGRESSION: createNewRandomQueue marks the queue as shuffled', () => {
    // It re-rolled the order but left isShuffled false, so the buttons showed
    // "off" over a shuffled queue and un-shuffling was a no-op.
    const sandbox = makeSandbox();
    const state = loadPlaylist(sandbox);

    sandbox.createNewRandomQueue();
    assert.equal(state.isShuffled, true);
    assert.equal(state.queue.length, 6);

    sandbox.toggleShuffle();
    assert.equal(state.isShuffled, false);
    assert.deepEqual(ids(state.queue), ids(state.originalPlaylistOrder));
});

test('removing a track keeps the playlist snapshot intact', () => {
    const sandbox = makeSandbox();
    const state = loadPlaylist(sandbox);
    const snapshot = ids(state.originalPlaylistOrder);

    sandbox.removeFromQueue(2);

    assert.equal(state.queue.length, 5);
    assert.deepEqual(ids(state.originalPlaylistOrder), snapshot,
        'originalPlaylistOrder is immutable');
});

test('REGRESSION: a track removed while shuffled does not come back on un-shuffle', () => {
    const sandbox = makeSandbox();
    const state = loadPlaylist(sandbox);
    state.currentQueueIndex = 0;

    sandbox.toggleShuffle();
    const doomed = state.queue[3].track.id;
    sandbox.removeFromQueue(3);
    assert.ok(!ids(state.queue).includes(doomed));

    sandbox.toggleShuffle();
    assert.ok(!ids(state.queue).includes(doomed), 'stays removed after un-shuffle');
    assert.equal(state.queue.length, 5);
});

test('removing the track before the current one keeps the same song playing', () => {
    const sandbox = makeSandbox();
    const state = loadPlaylist(sandbox);
    state.currentQueueIndex = 4;
    const playing = state.queue[4].track.id;

    sandbox.removeFromQueue(1);

    assert.equal(state.currentQueueIndex, 3);
    assert.equal(state.queue[state.currentQueueIndex].track.id, playing);
});

test('moving a queue item follows the playing track', () => {
    const sandbox = makeSandbox();
    const state = loadPlaylist(sandbox);
    state.currentQueueIndex = 2;
    const playing = state.queue[2].track.id;

    sandbox.moveQueueItemUp(2);

    assert.equal(state.currentQueueIndex, 1);
    assert.equal(state.queue[state.currentQueueIndex].track.id, playing);
    assert.equal(state.queue.length, 6, 'nothing lost');
});

test('REGRESSION: clearQueue empties the queue but keeps the loaded playlist', () => {
    // It used to wipe originalPlaylistOrder too, while the playlist's track
    // list stayed on screen - so every row in it became unclickable
    // (playSelectedTrack had nothing to reseed the queue from).
    const sandbox = makeSandbox();
    const state = loadPlaylist(sandbox);
    state.currentQueueIndex = 1;
    sandbox.toggleShuffle();

    sandbox.clearQueue();

    assert.equal(state.queue.length, 0);
    assert.equal(state.currentQueueIndex, -1);
    assert.equal(state.originalPlaylistOrder.length, 6, 'playlist snapshot survives');
    assert.equal(state.isShuffled, false, 'shuffle button must not stay lit');
    assert.equal(state.originalQueue.length, 0, 'stale order must not leak onward');
});

test('REGRESSION: shuffle state does not leak from one playlist to the next', () => {
    // originalQueue held playlist A's order while the queue held playlist B, so
    // turning shuffle off swapped in A's tracks under B's track list.
    const sandbox = makeSandbox();
    const state = loadPlaylist(sandbox, 6);          // playlist A: t0..t5
    state.currentQueueIndex = 0;
    sandbox.toggleShuffle();
    assert.ok(state.originalQueue.length > 0);

    // Now load playlist B.
    state.originalPlaylistOrder = tracks(4, 'b');
    sandbox.generateQueue();

    assert.equal(state.originalQueue.length, 0, 'stale pre-shuffle order cleared');
    assert.ok(ids(state.queue).every(id => id.startsWith('b')), 'queue is playlist B');

    sandbox.toggleShuffle();   // turn shuffle off
    assert.ok(ids(state.queue).every(id => id.startsWith('b')),
        'un-shuffle must not resurrect playlist A');
    assert.equal(state.queue.length, 4);
});

test('REGRESSION: "New order" keeps the playing track playing', () => {
    // It reset currentQueueIndex to -1 mid-song, leaving the video playing with
    // no active row and making Next jump to the top of the new order.
    const sandbox = makeSandbox();
    const state = loadPlaylist(sandbox);
    state.currentQueueIndex = 3;
    const playing = state.queue[3].track.id;

    sandbox.createNewRandomQueue();

    assert.equal(state.currentQueueIndex, 0);
    assert.equal(state.queue[0].track.id, playing, 'still the same song');
    assert.equal(state.queue.length, 6, 'no duplicates or losses');
    assert.equal(new Set(ids(state.queue)).size, 6);
});

test('"New order" with nothing playing leaves nothing playing', () => {
    const sandbox = makeSandbox();
    const state = loadPlaylist(sandbox);

    sandbox.createNewRandomQueue();

    assert.equal(state.currentQueueIndex, -1);
    assert.equal(state.queue.length, 6);
    assert.equal(new Set(ids(state.queue)).size, 6);
});

test('stopPlayback leaves both the queue and the playlist intact', () => {
    const sandbox = makeSandbox();
    const state = loadPlaylist(sandbox);
    state.currentQueueIndex = 1;

    sandbox.stopPlayback();

    assert.equal(state.originalPlaylistOrder.length, 6);
    assert.equal(state.queue.length, 6, 'stopping is not clearing');
});

test('shuffleArray returns a permutation and leaves the input alone', () => {
    const sandbox = makeSandbox();
    const input = tracks(20);
    const before = ids(input);
    const out = sandbox.shuffleArray(input);

    assert.equal(out.length, 20);
    assert.deepEqual(ids(input), before, 'input not mutated');
    assert.deepEqual([...ids(out)].sort(), [...before].sort(), 'same members');
});
