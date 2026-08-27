/**
 * Guards the playlist-entry contract between the Spotify Web API and the app.
 *
 * Spotify replaced /v1/playlists/{id}/tracks with /v1/playlists/{id}/items.
 * In the new payload the track object moved from `entry.track` to `entry.item`,
 * and `entry.item` carries its own boolean `track: true` discriminator - so the
 * obvious `entry.track.id` check reads `true.id`, yields undefined, and silently
 * drops every row rather than failing loudly.
 *
 * The implementation is read out of index.html so this test cannot drift from
 * the code it is protecting.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

function loadFromIndexHtml(functionName, endMarker) {
    const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
    const start = html.indexOf(`function ${functionName}`);
    assert.notEqual(start, -1, `${functionName} not found in index.html`);
    const end = html.indexOf(endMarker, start);
    assert.notEqual(end, -1, `end marker "${endMarker}" not found after ${functionName}`);
    const source = html.slice(start, end);
    return new Function(`${source}; return ${functionName};`)();
}

const normalizePlaylistEntry = loadFromIndexHtml('normalizePlaylistEntry', '/** Total track count');
const playlistTrackTotal = loadFromIndexHtml('playlistTrackTotal', 'async function fetchAllPages');

/** The exact entry shape this account is served today. */
function newShapeEntry(overrides = {}) {
    return {
        added_at: '2026-01-01T00:00:00Z',
        added_by: { id: 'exampleuser00000000000000', type: 'user' },
        is_local: false,
        primary_color: null,
        item: {
            is_playable: true,
            explicit: true,
            type: 'track',
            episode: false,
            track: true, // boolean discriminator, NOT the track object
            id: '3n3Ppam7vgaVa1iaRUc9Lp',
            name: 'Mr. Brightside',
            duration_ms: 222075,
            album: { id: 'album001', name: 'Example Album', images: [{ url: 'x', width: 640 }] },
            artists: [{ id: 'artist01', name: 'Example Artist' }],
            ...overrides,
        },
    };
}

/** The historical shape, still accepted. */
const oldShapeEntry = {
    added_at: '2020-01-01T00:00:00Z',
    is_local: false,
    track: {
        type: 'track',
        id: 'oldid123',
        name: 'Old Shape Song',
        duration_ms: 180000,
        album: { images: [{ url: 'y' }] },
        artists: [{ name: 'Someone' }],
    },
};

// The filter renderTracks applies to whatever the normalizer returns.
const passesRenderFilter = item =>
    Boolean(item && item.track && item.track.id && item.track.name && item.track.artists);

test('resolves the track object from the new /items shape', () => {
    const result = normalizePlaylistEntry(newShapeEntry());
    assert.ok(result);
    assert.equal(typeof result.track, 'object', 'must not pick up the boolean discriminator');
    assert.equal(result.track.name, 'Mr. Brightside');
    assert.equal(result.track.id, '3n3Ppam7vgaVa1iaRUc9Lp');
    assert.deepEqual(result.track.artists.map(a => a.name), ['Example Artist']);
    assert.equal(result.added_at, '2026-01-01T00:00:00Z');
});

test('still resolves the old /tracks shape', () => {
    const result = normalizePlaylistEntry(oldShapeEntry);
    assert.ok(result);
    assert.equal(result.track.name, 'Old Shape Song');
    assert.equal(result.track.id, 'oldid123');
});

test('normalized entries pass the filter renderTracks applies', () => {
    assert.equal(passesRenderFilter(normalizePlaylistEntry(newShapeEntry())), true);
    assert.equal(passesRenderFilter(normalizePlaylistEntry(oldShapeEntry)), true);
});

test('regression: the pre-fix check silently dropped every new-shape row', () => {
    const entry = newShapeEntry();
    // `entry.track` is undefined at the top level, and one level down it is the
    // boolean true - which is exactly why the old check produced an empty list
    // instead of an error.
    assert.equal(entry.track, undefined);
    assert.equal(entry.item.track, true);
    assert.equal(Boolean(entry.track && entry.track.id), false);
});

test('drops podcast episodes', () => {
    assert.equal(normalizePlaylistEntry({ item: { type: 'episode', id: 'ep1', name: 'A Podcast' } }), null);
});

test('drops null, undefined and empty entries without throwing', () => {
    assert.equal(normalizePlaylistEntry(null), null);
    assert.equal(normalizePlaylistEntry(undefined), null);
    assert.equal(normalizePlaylistEntry({}), null);
    assert.equal(normalizePlaylistEntry({ item: null }), null);
    assert.equal(normalizePlaylistEntry({ track: null }), null);
});

test('keeps local files but renderTracks excludes them for having no id', () => {
    const local = {
        is_local: true,
        item: { type: 'track', track: true, id: null, name: 'Local File', artists: [{ name: 'Me' }], album: { images: [] } },
    };
    const result = normalizePlaylistEntry(local);
    assert.ok(result);
    assert.equal(result.is_local, true);
    assert.equal(passesRenderFilter(result), false);
});

test('playlistTrackTotal reads both the new and old count fields', () => {
    assert.equal(playlistTrackTotal({ items: { href: 'x', total: 24 } }), 24);
    assert.equal(playlistTrackTotal({ tracks: { href: 'x', total: 7 } }), 7);
    assert.equal(playlistTrackTotal({}), 0);
    assert.equal(playlistTrackTotal(null), 0);
    assert.equal(playlistTrackTotal(undefined), 0);
});

test('playlistTrackTotal preserves a legitimate zero', () => {
    // ?? rather than || so an empty playlist is not confused with a missing field.
    assert.equal(playlistTrackTotal({ items: { total: 0 } }), 0);
});
