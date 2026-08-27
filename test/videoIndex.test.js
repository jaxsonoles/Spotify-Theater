'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { VideoIndex } = require('../videoIndex');

// Build an isolated temp workspace: a videos dir with a real file + an index path.
function makeFixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vidindex-'));
    const videosDir = path.join(root, 'SP-videos');
    const songDir = path.join(videosDir, 'downloads', 'Travis Scott');
    fs.mkdirSync(songDir, { recursive: true });
    const relPath = 'downloads/Travis Scott/Don\'t Play.mp4';
    fs.writeFileSync(path.join(videosDir, relPath), 'fake video bytes');
    const indexPath = path.join(root, 'song_index.json');
    return { root, videosDir, indexPath, relPath };
}

function cleanup(root) {
    fs.rmSync(root, { recursive: true, force: true });
}

test('starts empty when no index file exists', () => {
    const fx = makeFixture();
    try {
        const idx = new VideoIndex({ indexPath: fx.indexPath, videosDir: fx.videosDir }).load();
        assert.strictEqual(idx.count(), 0);
        assert.strictEqual(idx.lookup('anything'), null);
    } finally {
        cleanup(fx.root);
    }
});

test('add + lookup returns the entry and bumps count', () => {
    const fx = makeFixture();
    try {
        const idx = new VideoIndex({ indexPath: fx.indexPath, videosDir: fx.videosDir }).load();
        idx.add('track123', { filePath: fx.relPath, title: "Don't Play", artist: 'Travis Scott', trackName: "Don't Play", artistName: 'Travis Scott, The 1975' });
        assert.strictEqual(idx.count(), 1);
        const got = idx.lookup('track123');
        assert.ok(got);
        assert.strictEqual(got.filePath, fx.relPath);
        assert.strictEqual(got.artist, 'Travis Scott');
        assert.ok(got.addedAt, 'addedAt should be set');
    } finally {
        cleanup(fx.root);
    }
});

test('lookup of unknown id returns null', () => {
    const fx = makeFixture();
    try {
        const idx = new VideoIndex({ indexPath: fx.indexPath, videosDir: fx.videosDir }).load();
        idx.add('track123', { filePath: fx.relPath });
        assert.strictEqual(idx.lookup('nope'), null);
    } finally {
        cleanup(fx.root);
    }
});

test('lookup returns null when the backing file is missing (stale entry)', () => {
    const fx = makeFixture();
    try {
        const idx = new VideoIndex({ indexPath: fx.indexPath, videosDir: fx.videosDir }).load();
        idx.add('gone', { filePath: 'downloads/Travis Scott/Missing.mp4' });
        assert.strictEqual(idx.lookup('gone'), null, 'stale mapping must not resolve');
    } finally {
        cleanup(fx.root);
    }
});

test('persists across instances (durable file)', () => {
    const fx = makeFixture();
    try {
        const a = new VideoIndex({ indexPath: fx.indexPath, videosDir: fx.videosDir }).load();
        a.add('track123', { filePath: fx.relPath, trackName: "Don't Play", artistName: 'Travis Scott' });

        // The on-disk file should be valid JSON listing the song.
        const onDisk = JSON.parse(fs.readFileSync(fx.indexPath, 'utf8'));
        assert.ok(onDisk.songs.track123, 'song_index.json should contain the track id');

        // A fresh instance must see the same data.
        const b = new VideoIndex({ indexPath: fx.indexPath, videosDir: fx.videosDir }).load();
        assert.strictEqual(b.count(), 1);
        assert.strictEqual(b.lookup('track123').filePath, fx.relPath);
    } finally {
        cleanup(fx.root);
    }
});

test('add overwrites (replace) but preserves addedAt', async () => {
    const fx = makeFixture();
    try {
        const idx = new VideoIndex({ indexPath: fx.indexPath, videosDir: fx.videosDir }).load();
        const first = idx.add('track123', { filePath: fx.relPath });
        await new Promise(r => setTimeout(r, 5));
        // Add an alternate real file and re-point the mapping.
        const altRel = 'downloads/Travis Scott/Don\'t Play v2.mp4';
        fs.writeFileSync(path.join(fx.videosDir, altRel), 'new bytes');
        const second = idx.add('track123', { filePath: altRel });
        assert.strictEqual(idx.count(), 1, 'replace must not create a duplicate');
        assert.strictEqual(idx.lookup('track123').filePath, altRel);
        assert.strictEqual(second.addedAt, first.addedAt, 'addedAt preserved on replace');
        assert.ok(second.updatedAt >= first.addedAt, 'updatedAt should advance');
    } finally {
        cleanup(fx.root);
    }
});

test('findByName recovers the track id (loose artist match)', () => {
    const fx = makeFixture();
    try {
        const idx = new VideoIndex({ indexPath: fx.indexPath, videosDir: fx.videosDir }).load();
        idx.add('track123', { filePath: fx.relPath, trackName: "Don't Play", artistName: 'Travis Scott, The 1975, Big Sean' });
        const found = idx.findByName("don't play", 'Travis Scott');
        assert.ok(found);
        assert.strictEqual(found.trackId, 'track123');
        assert.strictEqual(idx.findByName('nonexistent song', ''), null);
    } finally {
        cleanup(fx.root);
    }
});

test('remove deletes a mapping', () => {
    const fx = makeFixture();
    try {
        const idx = new VideoIndex({ indexPath: fx.indexPath, videosDir: fx.videosDir }).load();
        idx.add('track123', { filePath: fx.relPath });
        assert.strictEqual(idx.remove('track123'), true);
        assert.strictEqual(idx.count(), 0);
        assert.strictEqual(idx.remove('track123'), false);
    } finally {
        cleanup(fx.root);
    }
});

test('recovers from a corrupt index file', () => {
    const fx = makeFixture();
    try {
        fs.writeFileSync(fx.indexPath, '{ this is not valid json');
        const idx = new VideoIndex({ indexPath: fx.indexPath, videosDir: fx.videosDir }).load();
        assert.strictEqual(idx.count(), 0, 'corrupt index should load as empty');
        // A backup of the corrupt file should have been kept.
        assert.ok(fs.existsSync(fx.indexPath + '.corrupt'));
        // And it should still be usable afterwards.
        idx.add('track123', { filePath: fx.relPath });
        assert.strictEqual(idx.count(), 1);
    } finally {
        cleanup(fx.root);
    }
});
