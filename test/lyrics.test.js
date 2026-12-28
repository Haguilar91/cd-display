import test from 'node:test';
import assert from 'node:assert/strict';
import { parseLrc, pickSearchResult, canLookUp, createLyrics } from '../lib/lyrics.js';

const response = (status, body, headers = {}) => ({ status, json: async () => body, headers: { get: k => headers[k] ?? null } });
const query = { title: 'Invented', artist: 'Nobody', album: 'None', durationS: 200 };

test('LRC parsing', () => {
    const lines = parseLrc('[ar:x]\n[ti:y]\n\n[00:12.50][01:00.00]twice\r\n[00:01.250] three digits\n[00:20.00]\n');
    assert.deepEqual(lines, [{ t: 1250, text: 'three digits' }, { t: 12500, text: 'twice' },
        { t: 20000, text: '' }, { t: 60000, text: 'twice' }]);
    assert.deepEqual(parseLrc('[offset:500]\n[00:02.00]a'), [{ t: 1500, text: 'a' }]);
    assert.deepEqual(parseLrc('[offset:-500]\n[00:02.00]a'), [{ t: 2500, text: 'a' }]);
    assert.deepEqual(parseLrc(null), []);
});

test('search results need a matching artist and duration', () => {
    const r = (artistName, duration, extra = { plainLyrics: 'x' }) => ({ artistName, duration, ...extra });
    const want = { artist: 'The Ünknowns', durationS: 200 };
    assert.equal(pickSearchResult([r('Someone Else', 200)], want), null);
    assert.equal(pickSearchResult([r('Unknowns', 204)], want), null);
    assert.equal(pickSearchResult([r('unknowns', 203)], want).duration, 203);
    assert.equal(pickSearchResult([r('unknowns', 200), r('unknowns', 201, { syncedLyrics: '[00:01.00]a' })], want).duration, 201);
    assert.equal(pickSearchResult([r('unknowns', 200)], { artist: 'unknowns', durationS: 0 }), null);
    assert.equal(pickSearchResult(null, want), null);
});

test('no lookup for missing or generic names', () => {
    assert.equal(canLookUp({ title: 'Track 03', artist: 'Someone' }), false);
    assert.equal(canLookUp({ title: 'Audio CD - Track 3', artist: 'Someone' }), false);
    assert.equal(canLookUp({ title: 'Song', artist: '' }), false);
    assert.equal(canLookUp({ title: 'Song', artist: 'Unknown Artist' }), false);
    assert.equal(canLookUp({ title: 'Song', artist: 'Someone' }), true);
});

test('404 falls back to search, misses are cached', async () => {
    const urls = [];
    const lyrics = createLyrics({
        fetch: async url => {
            urls.push(url);
            return url.includes('/get?') ? response(404) : response(200, []);
        },
    });
    assert.equal((await lyrics.get(query)).state, 'none');
    assert.equal((await lyrics.get(query)).state, 'none');
    assert.equal(urls.length, 2);
    assert.match(urls[0], /track_name=Invented&artist_name=Nobody&album_name=None&duration=200/);
});

test('network errors are not cached and Retry-After is honoured', async () => {
    let now = 0;
    let calls = 0;
    let mode = 'down';
    const lyrics = createLyrics({
        clock: () => now,
        fetch: async () => {
            calls++;
            if (mode === 'down')
                throw new Error('offline');
            if (mode === 'limit')
                return response(429, null, { 'retry-after': '60' });
            return response(200, { instrumental: true });
        },
    });
    assert.equal((await lyrics.get(query)).failed, true);
    mode = 'limit';
    assert.equal((await lyrics.get(query)).retryAfterMs, 60000);
    mode = 'ok';
    now = 30000;
    assert.equal((await lyrics.get(query)).failed, true);
    assert.equal(calls, 2);
    now = 61000;
    assert.equal((await lyrics.get(query)).state, 'instrumental');
});
