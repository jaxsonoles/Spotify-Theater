'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
    VideoLibrary,
    cleanName,
    significantTokens,
    tokenSetsMatch,
    songTitlesMatch,
} = require('../videoLibrary');

// ---------------------------------------------------------------------------
// Fixtures: real temp directories holding real (empty) video files.
//
// `tree` is { '<Artist Folder>': ['File One.mp4', 'notes.txt', ...] }. Every
// fixture lives under os.tmpdir() and is removed by cleanup(); nothing here
// touches the real SP-videos/downloads directory, so the suite passes on a
// machine with no library at all.
// ---------------------------------------------------------------------------
function makeFixture(tree) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vidlib-'));
    const downloadsDir = path.join(root, 'SP-videos', 'downloads');
    fs.mkdirSync(downloadsDir, { recursive: true });
    for (const [artist, files] of Object.entries(tree || {})) {
        const artistDir = path.join(downloadsDir, artist);
        fs.mkdirSync(artistDir, { recursive: true });
        for (const file of files) fs.writeFileSync(path.join(artistDir, file), '');
    }
    return { root, downloadsDir };
}

function cleanup(root) {
    fs.rmSync(root, { recursive: true, force: true });
}

/** A library pointed at the fixture, with a long TTL so caching is observable. */
function libraryFor(fx, ttlMs = 600000) {
    return new VideoLibrary({ downloadsDir: fx.downloadsDir, ttlMs });
}

/** Add a file to a fixture after the library has already scanned it. */
function addFile(fx, artist, file) {
    const artistDir = path.join(fx.downloadsDir, artist);
    fs.mkdirSync(artistDir, { recursive: true });
    fs.writeFileSync(path.join(artistDir, file), '');
}

// ---------------------------------------------------------------------------
// 1. Exact title match
// ---------------------------------------------------------------------------

test('exact title match inside a matching artist folder', () => {
    const fx = makeFixture({ 'Travis Scott': ['SICKO MODE.mp4'] });
    try {
        const lib = libraryFor(fx);
        const got = lib.search('SICKO MODE', 'Travis Scott');
        assert.equal(got.available, true);
        assert.equal(got.title, 'SICKO MODE');
        assert.equal(got.artist, 'Travis Scott');
        assert.equal(got.filePath, 'downloads/Travis Scott/SICKO MODE.mp4');
    } finally {
        cleanup(fx.root);
    }
});

test('exact match ignores case and punctuation differences', () => {
    const fx = makeFixture({ 'Travis Scott': ["Don't Play.mp4"] });
    try {
        const lib = libraryFor(fx);
        const got = lib.search('dont play', 'travis scott');
        assert.equal(got.available, true);
        assert.equal(got.title, "Don't Play");
    } finally {
        cleanup(fx.root);
    }
});

test('an exact title beats a merely-confident candidate in the same folder', () => {
    const fx = makeFixture({
        'Travis Scott': ['Highest In The Room (Extended Cut).mp4', 'Highest In The Room.mp4'],
    });
    try {
        const lib = libraryFor(fx);
        const got = lib.search('Highest In The Room', 'Travis Scott');
        assert.equal(got.available, true);
        assert.equal(got.title, 'Highest In The Room');
    } finally {
        cleanup(fx.root);
    }
});

// ---------------------------------------------------------------------------
// 2. Descriptor stripping
// ---------------------------------------------------------------------------

test('descriptor stripping: "Sicko Mode" matches "Sicko Mode (Official Video).mp4"', () => {
    const fx = makeFixture({ 'Travis Scott': ['Sicko Mode (Official Video).mp4'] });
    try {
        const lib = libraryFor(fx);
        const got = lib.search('Sicko Mode', 'Travis Scott');
        assert.equal(got.available, true);
        assert.equal(got.title, 'Sicko Mode (Official Video)');
        assert.equal(got.filePath, 'downloads/Travis Scott/Sicko Mode (Official Video).mp4');
    } finally {
        cleanup(fx.root);
    }
});

test('descriptor stripping: [HD], (feat. X) and a trailing unbracketed "feat. X"', () => {
    const fx = makeFixture({
        Drake: [
            'Energy [HD].mp4',
            'Jumpman (feat. Future).mp4',
            'Sicko Mode feat. Drake.mp4',
        ],
    });
    try {
        const lib = libraryFor(fx);
        assert.equal(lib.search('Energy', 'Drake').title, 'Energy [HD]');
        assert.equal(lib.search('Jumpman', 'Drake').title, 'Jumpman (feat. Future)');
        assert.equal(lib.search('Sicko Mode', 'Drake').title, 'Sicko Mode feat. Drake');
    } finally {
        cleanup(fx.root);
    }
});

test('cleanName strips descriptors the way direct_search.py does', () => {
    assert.equal(cleanName('Sicko Mode (Official Video)'), 'sicko mode');
    assert.equal(cleanName('Energy [HD]'), 'energy');
    assert.equal(cleanName('Jumpman (feat. Future)'), 'jumpman');
    assert.equal(cleanName('Jumpman ft. Future'), 'jumpman');
    assert.equal(cleanName('Jumpman featuring Future'), 'jumpman');
    assert.equal(cleanName('Nights [Official Music Video]'), 'nights');
    assert.equal(cleanName('Alright (Lyrics)'), 'alright');
    assert.equal(cleanName('Hey Ya! (2024 Remaster)'), 'hey ya');
    assert.equal(cleanName("Don't   Play"), 'dont play');
    assert.equal(cleanName(''), '');
    assert.equal(cleanName(null), '');
    assert.equal(cleanName(undefined), '');
});

test('cleanName keeps bracketed text that is not a descriptor', () => {
    // "(Remix)" carries no descriptor keyword, so the words survive.
    assert.equal(cleanName('Bad Guy (Remix)'), 'bad guy remix');
});

// ---------------------------------------------------------------------------
// 3. Multi-artist tracks
// ---------------------------------------------------------------------------

test('multi-artist track matches a primary-artist folder (subset one way)', () => {
    const fx = makeFixture({ TruCarr: ['Bookie.mp4'] });
    try {
        const lib = libraryFor(fx);
        const got = lib.search('Bookie', 'TruCarr, DaBoii');
        assert.equal(got.available, true);
        assert.equal(got.artist, 'TruCarr');
        assert.equal(got.filePath, 'downloads/TruCarr/Bookie.mp4');
    } finally {
        cleanup(fx.root);
    }
});

test('single-artist track matches a multi-artist folder (subset the other way)', () => {
    const fx = makeFixture({ 'TruCarr, DaBoii': ['Bookie.mp4'] });
    try {
        const lib = libraryFor(fx);
        const got = lib.search('Bookie', 'TruCarr');
        assert.equal(got.available, true);
        assert.equal(got.artist, 'TruCarr, DaBoii');
    } finally {
        cleanup(fx.root);
    }
});

test('tokenSetsMatch accepts subsets either way but never an empty set', () => {
    const both = significantTokens('TruCarr, DaBoii');
    const one = significantTokens('TruCarr');
    assert.equal(tokenSetsMatch(both, one), true);
    assert.equal(tokenSetsMatch(one, both), true);
    assert.equal(tokenSetsMatch(both, both), true);
    assert.equal(tokenSetsMatch(new Set(), one), false);
    assert.equal(tokenSetsMatch(one, new Set()), false);
    assert.equal(tokenSetsMatch(significantTokens('Drake'), significantTokens('Future')), false);
});

test('stopwords cannot carry an artist match on their own', () => {
    assert.deepEqual(significantTokens('The Weeknd'), new Set(['weeknd']));
    assert.equal(
        tokenSetsMatch(significantTokens('The Weeknd'), significantTokens('The 1975')),
        false
    );
});

// ---------------------------------------------------------------------------
// 4. Cross-artist leakage
// ---------------------------------------------------------------------------

test('a title under artist A is never returned when querying artist B', () => {
    const fx = makeFixture({
        Drake: ['Jumpman.mp4'],
        Future: ['Mask Off.mp4'],
    });
    try {
        const lib = libraryFor(fx);

        // Positive control: the owning artist finds it.
        const hit = lib.search('Jumpman', 'Drake');
        assert.equal(hit.available, true);
        assert.equal(hit.artist, 'Drake');

        // Leakage check: same title, different artist.
        assert.equal(lib.search('Jumpman', 'Future').available, false);
    } finally {
        cleanup(fx.root);
    }
});

test('an artist with no folder matches nothing even when the title exists', () => {
    const fx = makeFixture({ Drake: ['Jumpman.mp4'] });
    try {
        const lib = libraryFor(fx);
        assert.equal(lib.search('Jumpman', 'Nobody At All').available, false);
    } finally {
        cleanup(fx.root);
    }
});

// ---------------------------------------------------------------------------
// 5. REGRESSION: a one-word title must not match a longer title
// ---------------------------------------------------------------------------

test('REGRESSION: one-word title "Love" must NOT match "Love Galore" by the same artist', () => {
    const fx = makeFixture({ SZA: ['Love Galore (feat. Travis Scott).mp4'] });
    try {
        const lib = libraryFor(fx);

        const miss = lib.search('Love', 'SZA');
        assert.equal(
            miss.available,
            false,
            'a single significant token is too weak to carry a non-exact match'
        );

        // Positive control: the full title still resolves.
        const hit = lib.search('Love Galore', 'SZA');
        assert.equal(hit.available, true);
        assert.equal(hit.title, 'Love Galore (feat. Travis Scott)');
    } finally {
        cleanup(fx.root);
    }
});

test('REGRESSION: a one-word title still matches its own exactly-named file', () => {
    const fx = makeFixture({ SZA: ['Love Galore.mp4', 'Love.mp4'] });
    try {
        const lib = libraryFor(fx);
        const got = lib.search('Love', 'SZA');
        assert.equal(got.available, true);
        assert.equal(got.title, 'Love', 'the exact title must win over the longer one');
    } finally {
        cleanup(fx.root);
    }
});

test('songTitlesMatch requires two significant tokens on the shorter side', () => {
    assert.equal(
        songTitlesMatch(significantTokens('Love'), significantTokens('Love Galore')),
        false
    );
    assert.equal(
        songTitlesMatch(
            significantTokens('Love Galore'),
            significantTokens('Love Galore (Official Video)')
        ),
        true
    );
    assert.equal(
        songTitlesMatch(significantTokens('Love Galore'), significantTokens('Broken Clocks')),
        false
    );
    assert.equal(songTitlesMatch(new Set(), significantTokens('Love Galore')), false);
});

// ---------------------------------------------------------------------------
// 6. Empty / missing inputs
// ---------------------------------------------------------------------------

test('empty and missing inputs return available:false and never throw', () => {
    const fx = makeFixture({ 'Travis Scott': ['Sicko Mode.mp4'] });
    try {
        const lib = libraryFor(fx);
        const cases = [
            ['', 'Travis Scott'],
            ['Sicko Mode', ''],
            ['', ''],
            ['   ', '   '],
            [undefined, undefined],
            [null, null],
        ];
        for (const [track, artist] of cases) {
            const label = `search(${JSON.stringify(track)}, ${JSON.stringify(artist)})`;
            let got;
            assert.doesNotThrow(() => {
                got = lib.search(track, artist);
            }, `${label} must not throw`);
            assert.equal(got.available, false, `${label} must miss`);
        }
    } finally {
        cleanup(fx.root);
    }
});

test('a title made only of stopwords cannot fall back onto a longer title', () => {
    const fx = makeFixture({ 'Travis Scott': ['The Plan.mp4'] });
    try {
        const lib = libraryFor(fx);
        assert.equal(lib.search('The', 'Travis Scott').available, false);
        assert.equal(lib.search('The Plan', 'Travis Scott').available, true);
    } finally {
        cleanup(fx.root);
    }
});

// ---------------------------------------------------------------------------
// 7. Missing downloads directory
// ---------------------------------------------------------------------------

test('a missing downloads directory does not throw and yields no matches', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vidlib-missing-'));
    try {
        const missing = path.join(root, 'does', 'not', 'exist');
        const lib = new VideoLibrary({ downloadsDir: missing });
        assert.doesNotThrow(() => lib.refresh());
        assert.equal(lib.available, false);
        assert.equal(lib.size, 0);
        assert.equal(lib.search('Sicko Mode', 'Travis Scott').available, false);
    } finally {
        cleanup(root);
    }
});

test('an empty downloads directory is available but matches nothing', () => {
    const fx = makeFixture({});
    try {
        const lib = libraryFor(fx).refresh();
        assert.equal(lib.available, true);
        assert.equal(lib.size, 0);
        assert.equal(lib.search('Sicko Mode', 'Travis Scott').available, false);
    } finally {
        cleanup(fx.root);
    }
});

// ---------------------------------------------------------------------------
// 8. Non-video files
// ---------------------------------------------------------------------------

test('non-video files in an artist folder are ignored', () => {
    const fx = makeFixture({
        'Travis Scott': [
            'Sicko Mode.mp4',
            'Sicko Mode.txt',
            'metadata.json',
            'Antidote.mp4.part',
            'cover.jpg',
        ],
    });
    try {
        const lib = libraryFor(fx).refresh();
        assert.equal(lib.size, 1, 'only the .mp4 should be indexed');
        assert.equal(lib.entries[0].songName, 'Sicko Mode');
        assert.equal(lib.search('metadata', 'Travis Scott').available, false);
        assert.equal(
            lib.search('Antidote', 'Travis Scott').available,
            false,
            'a half-downloaded .part file must not be served'
        );
    } finally {
        cleanup(fx.root);
    }
});

test('loose files directly under downloads/ are ignored (only folders are indexed)', () => {
    const fx = makeFixture({ 'Travis Scott': ['Sicko Mode.mp4'] });
    try {
        fs.writeFileSync(path.join(fx.downloadsDir, 'Stray.mp4'), '');
        const lib = libraryFor(fx).refresh();
        assert.equal(lib.size, 1);
        assert.equal(lib.entries[0].artistDir, 'Travis Scott');
    } finally {
        cleanup(fx.root);
    }
});

// ---------------------------------------------------------------------------
// 9. filePath format
// ---------------------------------------------------------------------------

test('filePath is downloads/<Artist>/<File>.mp4 with forward slashes on every platform', () => {
    const fx = makeFixture({ 'Travis Scott': ['Sicko Mode (Official Video).mp4'] });
    try {
        const lib = libraryFor(fx);
        const got = lib.search('Sicko Mode', 'Travis Scott');
        assert.equal(got.available, true);
        assert.equal(got.filePath, 'downloads/Travis Scott/Sicko Mode (Official Video).mp4');
        assert.equal(
            got.filePath.includes('\\'),
            false,
            `filePath must never contain a backslash (platform=${process.platform}); it becomes part of a URL`
        );
        assert.match(got.filePath, /^downloads\/[^/]+\/[^/]+\.mp4$/);
        // The path still resolves back to the real file on disk.
        assert.equal(
            fs.existsSync(path.join(path.dirname(fx.downloadsDir), got.filePath)),
            true
        );
    } finally {
        cleanup(fx.root);
    }
});

test('every indexed entry has a forward-slash filePath', () => {
    const fx = makeFixture({
        'Travis Scott': ['A.mp4', 'B.mp4'],
        SZA: ['C.mp4'],
    });
    try {
        const lib = libraryFor(fx).refresh();
        assert.equal(lib.size, 3);
        for (const entry of lib.entries) {
            assert.equal(entry.filePath.includes('\\'), false);
            assert.equal(entry.filePath.startsWith('downloads/'), true);
        }
    } finally {
        cleanup(fx.root);
    }
});

// ---------------------------------------------------------------------------
// 10. Caching + invalidation
// ---------------------------------------------------------------------------

test('a MISS is cached and only re-evaluated after invalidate()', () => {
    const fx = makeFixture({ 'Travis Scott': ['Antidote.mp4'] });
    try {
        const lib = libraryFor(fx);

        assert.equal(lib.search('Sicko Mode', 'Travis Scott').available, false);

        addFile(fx, 'Travis Scott', 'Sicko Mode.mp4');

        assert.equal(
            lib.search('Sicko Mode', 'Travis Scott').available,
            false,
            'caching a miss is deliberate: it must survive until invalidate()'
        );

        lib.invalidate();

        const got = lib.search('Sicko Mode', 'Travis Scott');
        assert.equal(got.available, true, 'invalidate() must pick up the new file');
        assert.equal(got.filePath, 'downloads/Travis Scott/Sicko Mode.mp4');
    } finally {
        cleanup(fx.root);
    }
});

test('a HIT is cached and survives the file disappearing until invalidate()', () => {
    const fx = makeFixture({ 'Travis Scott': ['Sicko Mode.mp4'] });
    try {
        const lib = libraryFor(fx);
        const first = lib.search('Sicko Mode', 'Travis Scott');
        assert.equal(first.available, true);

        // Identical object identity proves the answer came from the cache.
        assert.equal(lib.search('Sicko Mode', 'Travis Scott'), first);

        fs.rmSync(path.join(fx.downloadsDir, 'Travis Scott', 'Sicko Mode.mp4'));
        assert.equal(lib.search('Sicko Mode', 'Travis Scott').available, true);

        lib.invalidate();
        assert.equal(lib.search('Sicko Mode', 'Travis Scott').available, false);
    } finally {
        cleanup(fx.root);
    }
});

test('a stale TTL triggers a lazy rescan without an explicit invalidate()', () => {
    const fx = makeFixture({ 'Travis Scott': ['Antidote.mp4'] });
    try {
        const lib = new VideoLibrary({ downloadsDir: fx.downloadsDir, ttlMs: -1 });
        assert.equal(lib.search('Sicko Mode', 'Travis Scott').available, false);
        addFile(fx, 'Travis Scott', 'Sicko Mode.mp4');
        assert.equal(lib.search('Sicko Mode', 'Travis Scott').available, true);
    } finally {
        cleanup(fx.root);
    }
});

test('invalidate() empties the query cache and marks the scan stale', () => {
    const fx = makeFixture({ 'Travis Scott': ['Sicko Mode.mp4'] });
    try {
        const lib = libraryFor(fx);
        lib.search('Sicko Mode', 'Travis Scott');
        assert.ok(lib.queryCache.size > 0, 'the query should have been cached');
        lib.invalidate();
        assert.equal(lib.queryCache.size, 0);
        assert.equal(lib.scannedAt, 0);
    } finally {
        cleanup(fx.root);
    }
});

// ---------------------------------------------------------------------------
// 11. Unicode
// ---------------------------------------------------------------------------

test('accented artists and titles match (Unicode property escapes, not \\w)', () => {
    const fx = makeFixture({ 'Beyoncé': ['Déjà Vu (Official Video).mp4'] });
    try {
        const lib = libraryFor(fx);
        const got = lib.search('Déjà Vu', 'Beyoncé');
        assert.equal(got.available, true);
        assert.equal(got.artist, 'Beyoncé');
        assert.equal(got.filePath, 'downloads/Beyoncé/Déjà Vu (Official Video).mp4');
    } finally {
        cleanup(fx.root);
    }
});

test('cleanName preserves accented letters and digits, drops punctuation', () => {
    assert.equal(cleanName('Beyoncé'), 'beyoncé');
    assert.equal(cleanName('Déjà Vu'), 'déjà vu');
    assert.equal(cleanName('Björk'), 'björk');
    assert.equal(cleanName('Sigur Rós - Hoppípolla'), 'sigur rós hoppípolla');
    assert.equal(cleanName('99 Problems!'), '99 problems');
    assert.deepEqual(significantTokens('Beyoncé'), new Set(['beyoncé']));
});

test('an accented artist does not match its unaccented spelling', () => {
    // Documented consequence of preserving accents: the tokens genuinely differ.
    const fx = makeFixture({ 'Beyoncé': ['Halo.mp4'] });
    try {
        const lib = libraryFor(fx);
        assert.equal(lib.search('Halo', 'Beyoncé').available, true);
        assert.equal(lib.search('Halo', 'Beyonce').available, false);
    } finally {
        cleanup(fx.root);
    }
});

// ---------------------------------------------------------------------------
// 12. Determinism
// ---------------------------------------------------------------------------

test('fallback selection is stable across repeated scans (files are sorted)', () => {
    // Both files are non-exact but confident matches for "Night Time".
    const fx = makeFixture({
        'Test Artist': ['Night Time Story.mp4', 'Night Time Blues.mp4'],
    });
    try {
        const titles = [];
        for (let i = 0; i < 5; i++) {
            const lib = libraryFor(fx).refresh();
            const got = lib.search('Night Time', 'Test Artist');
            assert.equal(got.available, true);
            titles.push(got.title);
        }
        assert.deepEqual(
            titles,
            new Array(5).fill('Night Time Blues'),
            'the alphabetically first candidate must win every time'
        );
    } finally {
        cleanup(fx.root);
    }
});

test('artist folders and their files are indexed in sorted order', () => {
    const fx = makeFixture({
        Zebra: ['b.mp4', 'a.mp4'],
        Apple: ['z.mp4', 'y.mp4'],
    });
    try {
        const lib = libraryFor(fx).refresh();
        assert.deepEqual(lib.entries.map(e => e.filePath), [
            'downloads/Apple/y.mp4',
            'downloads/Apple/z.mp4',
            'downloads/Zebra/a.mp4',
            'downloads/Zebra/b.mp4',
        ]);
    } finally {
        cleanup(fx.root);
    }
});

// ---------------------------------------------------------------------------
// Index shape
// ---------------------------------------------------------------------------

test('refresh() is idempotent and size reflects the video count', () => {
    const fx = makeFixture({
        'Travis Scott': ['Sicko Mode.mp4', 'Antidote.mp4'],
        SZA: ['Love Galore.mp4'],
    });
    try {
        const lib = libraryFor(fx);
        lib.refresh();
        const firstSize = lib.size;
        lib.refresh();
        assert.equal(lib.size, firstSize);
        assert.equal(lib.size, 3);
        assert.equal(lib.artistTokens.size, 2);
    } finally {
        cleanup(fx.root);
    }
});
