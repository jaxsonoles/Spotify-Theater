/**
 * Guards the contract between single_video_downloader.py and server.js.
 *
 * The downloader's stdout is a result channel carrying one JSON object. yt-dlp
 * does not honour quiet/no_progress for fragmented downloads and writes
 * carriage-return progress bars to stdout regardless - a real download produced
 * 21KB of output containing 300 CRs and exactly one LF. A parser that splits on
 * newlines alone sees that as a single unparseable line and reports a
 * successful download as a failure.
 *
 * extractJson is read out of server.js so this test cannot drift from it.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const serverSource = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const start = serverSource.indexOf('function extractJson');
assert.notEqual(start, -1, 'extractJson not found in server.js');
const end = serverSource.indexOf('\n}', start) + 2;
const extractJson = new Function(`${serverSource.slice(start, end)}; return extractJson;`)();

const RESULT = {
    success: true,
    file_path: 'downloads/Shoreline Mafia/Pop Up.mp4',
    file_size_mb: 10.231476783752441,
    title: 'Shoreline Mafia - Pop Up (Prod. by thankyoutakeoff) [Official Audio]',
    message: 'Video downloaded successfully to Shoreline Mafia/Pop Up.mp4',
};
const JSON_LINE = JSON.stringify(RESULT);

/** Reproduce the real capture: leading CR, 300 CR-separated bars, one LF. */
function realWorldStdout() {
    let out = '';
    for (let i = 0; i < 300; i++) {
        out += `\r[download] ${(i / 3).toFixed(1)}% of ~   43.11KiB at    3.69KiB/s ETA Unknown (frag ${i}/31)`;
    }
    return out + JSON_LINE + '\n';
}

test('clean output parses', () => {
    assert.deepEqual(extractJson(JSON_LINE), RESULT);
    assert.deepEqual(extractJson(`  ${JSON_LINE}  \n`), RESULT);
});

test('REGRESSION: carriage-return progress with no newlines still yields the result', () => {
    const stdout = realWorldStdout();
    assert.equal(stdout.split('\n').length - 1, 1, 'fixture must have exactly one LF');
    assert.ok(stdout.split('\r').length - 1 >= 300, 'fixture must be CR-heavy');
    assert.deepEqual(extractJson(stdout), RESULT);
});

test('progress with no separator at all before the JSON', () => {
    assert.deepEqual(extractJson(`[download] 100% of 4MiB${JSON_LINE}`), RESULT);
});

test('newline-separated progress still works', () => {
    assert.deepEqual(extractJson(`line one\nline two\n${JSON_LINE}\n`), RESULT);
});

test('picks the LAST object when several appear', () => {
    const earlier = JSON.stringify({ success: false, error: 'first attempt failed' });
    assert.deepEqual(extractJson(`${earlier}\r${JSON_LINE}`), RESULT);
});

test('braces inside string values do not confuse the scan', () => {
    const tricky = { success: true, file_path: 'downloads/A/B.mp4', title: 'Song {Remix} [feat. }{ ]' };
    assert.deepEqual(extractJson(`\rprogress\r${JSON.stringify(tricky)}`), tricky);
});

test('escaped quotes inside string values are handled', () => {
    const tricky = { success: true, title: 'He said \\"hi\\" {not json}' };
    assert.deepEqual(extractJson(`noise${JSON.stringify(tricky)}`), tricky);
});

test('returns null rather than throwing on unusable output', () => {
    assert.equal(extractJson(''), null);
    assert.equal(extractJson('   \r\n  '), null);
    assert.equal(extractJson('no json here at all'), null);
    assert.equal(extractJson('{ this is not valid json'), null);
    assert.equal(extractJson('Traceback (most recent call last):\r  File "x"\r'), null);
});

test('a failure result is returned as-is, not swallowed', () => {
    const failure = { success: false, error: 'Video unavailable', age_restricted: true };
    assert.deepEqual(extractJson(`\rprogress\r${JSON.stringify(failure)}\n`), failure);
});
