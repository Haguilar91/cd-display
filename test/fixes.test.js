import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, mkdir, symlink } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { collapseTwins, parseMetadata } from '../lib/players.js';
import { tocFromEntries, computeDiscId, parseRelease, createCd } from '../lib/cd.js';
import { rateLimited, escapeLucene, matchReleaseGroups, createCoverSearch } from '../lib/musicbrainz.js';
import { folderArt } from '../lib/folderart.js';
import { createApp } from '../lib/app.js';
import { record } from './helpers.js';

const wait = (ms = 20) => new Promise(r => setTimeout(r, ms));
const ok = stdout => ({ ok: true, stdout, stderr: '' });

const ENHANCED = [[1, 0, 0], [2, 24630, 0], [3, 40102, 0], [4, 53805, 0], [5, 59355, 0], [6, 71855, 0],
    [7, 92747, 0], [8, 112347, 0], [9, 130282, 0], [10, 146382, 0], [11, 157437, 0], [12, 173210, 0],
    [13, 235847, 4], [170, 327006, 4]];
const DISC = '3g0uViN1TWyTOShRm.BLBk1u_7g-';

/* 1. twins */
const vlc = (instance, extra = {}) => parseMetadata(record({ instance, name: 'vlc', title: 'A', trackid: '/1', ...extra }))[0];

test('a player registered twice is listed once', () => {
    const one = collapseTwins([vlc('vlc'), vlc('vlc.instance45774')]);
    assert.deepEqual(one.map(p => p.id), ['vlc']);
    assert.deepEqual(one[0].aliases, ['vlc.instance45774']);
    // A second real instance stays, whether it plays something else or the same thing.
    assert.deepEqual(collapseTwins([vlc('vlc'), vlc('vlc.instance1'), vlc('vlc.instance2', { title: 'B' })])
        .map(p => p.id), ['vlc', 'vlc.instance2']);
    assert.deepEqual(collapseTwins([vlc('vlc', { position: '1000000' }), vlc('vlc.instance9', { position: '90000000' }),
        vlc('vlc.instance1', { position: '1000000' })]).map(p => p.id), ['vlc', 'vlc.instance9']);
    assert.equal(collapseTwins([vlc('vlc.instance1'), vlc('vlc.instance2')]).length, 2);
});

test('a picked source survives when only its twin remains', async () => {
    const app = createApp({ exec: async () => ok(''), online: false, loadArt: async () => null });
    const other = parseMetadata(record({ instance: 'spotify', name: 'spotify', title: 'S' }));
    app.setPlayers([vlc('vlc', { status: 'Paused' }), vlc('vlc.instance5', { status: 'Paused' }), ...other]);
    assert.deepEqual(app.state().sources.map(s => s.label), ['VLC', 'SPOTIFY']);
    assert.equal(await app.command({ action: 'source', id: 'vlc' }), true);
    app.setPlayers([vlc('vlc.instance5', { status: 'Paused' }), ...other]);
    assert.equal(app.state().source.id, 'vlc.instance5');
    app.setPlayers([vlc('vlc', { status: 'Paused' }), vlc('vlc.instance5', { status: 'Paused' }), ...other]);
    assert.equal(app.state().source.id, 'vlc');
});

/* 2. track number */
test("VLC's lower case tracknumber is read", () => {
    assert.equal(parseMetadata(record({ lower: '7' }))[0].number, 7);
    assert.equal(parseMetadata(record({ number: '3', lower: '7' }))[0].number, 3);
});

/* 3. table of contents */
test('enhanced CD: the data track is left out and the disc ID matches', () => {
    const toc = tocFromEntries(ENHANCED);
    assert.equal(toc.audio.length, 12);
    assert.equal(toc.audio[11].begin + toc.audio[11].length, 224447);
    assert.equal(computeDiscId(toc.disc), DISC);
});

test('mixed mode: a leading data track counts for the ID but is not a song', () => {
    const toc = tocFromEntries([[1, 0, 4], [2, 1000, 0], [3, 5000, 0], [170, 9000, 0]]);
    assert.deepEqual(toc.audio.map(t => t.number), [2, 3]);
    assert.deepEqual(toc.disc.map(t => t.number), [1, 2, 3]);
    assert.equal(toc.audio[1].length, 4000);
    for (const bad of [null, [], [[1, 0, 4], [170, 9, 4]], [[1, 0, 0]], [[1, 'x', 0], [170, 9, 0]], [[1, 50, 0], [170, 9, 0]]])
        assert.equal(tocFromEntries(bad), null);
});

test('toc.py refuses anything but an optical drive', () => {
    for (const arg of ['/etc/passwd', '/dev/sda', '/dev/sr0x']) {
        assert.throws(() => execFileSync('/usr/bin/python3',
            ['-I', new URL('../lib/toc.py', import.meta.url).pathname, arg], { stdio: 'pipe' }), /usage/);
    }
});

const player = { id: 'vlc', url: 'cdda:///dev/sr0', trackid: '1', number: 1, title: '', artist: '', album: '', durationMs: 328400 };
const release = (extra = {}) => ({ id: 'r1', title: 'Album', 'release-group': { id: 'g1' },
    media: [{ discs: [{ id: DISC }], tracks: [{ number: '1', title: 'Named' }] }], ...extra });

test('a failed table read is retried after a few seconds; cdparanoia is only the fallback', async () => {
    let now = 0;
    let works = false;
    const ran = [];
    const cd = createCd({
        exec: async cmd => {
            ran.push(cmd);
            return works && cmd.endsWith('python3') ? ok(JSON.stringify(ENHANCED)) : { ok: false, stdout: '', stderr: '' };
        },
        online: false, clock: () => now, readFile: async () => '1',
    });
    await cd.update(player);
    assert.deepEqual(ran, ['/usr/bin/python3', 'cdparanoia']);
    now = 4000;
    await cd.update(player);
    assert.equal(ran.length, 2);
    works = true;
    now = 5000;
    await cd.update(player);
    assert.deepEqual(ran.slice(2), ['/usr/bin/python3']);
    assert.equal(cd.describe(player).total, 12);
});

/* 4. MusicBrainz */
test('a disc lookup keeps trying once a minute, then caches the disc', async () => {
    let now = 0;
    let status = 503;
    let calls = 0;
    let changes = 0;
    const cd = createCd({
        exec: async () => ok(JSON.stringify(ENHANCED)),
        fetch: async () => { calls++; return { status, text: async () => JSON.stringify({ releases: [release()] }) }; },
        readFile: async () => '1', clock: () => now, delaysMs: [0], sleep: async () => {},
        onChange: () => changes++,
    });
    await cd.update(player);
    await wait();
    assert.equal(calls, 2); // the quick retries
    assert.equal(cd.describe(player).pending, true);
    now = 59000;
    await cd.update(player);
    assert.equal(calls, 2);
    now = 60000;
    await cd.update(player);
    await wait();
    assert.equal(calls, 3);
    status = 200;
    now = 120000;
    await cd.update(player);
    await wait();
    assert.equal(cd.describe(player).pending, false);
    assert.equal(cd.describe(player).title, 'Named');
    now = 999999;
    await cd.update(player);
    assert.equal(calls, 4);
    cd.keep([]); // player gone, then back with the same disc
    await cd.update(player);
    assert.equal(cd.describe(player).title, 'Named');
    assert.equal(calls, 4);
});

test('no match is final', async () => {
    let now = 0;
    let calls = 0;
    const cd = createCd({
        exec: async () => ok(JSON.stringify(ENHANCED)),
        fetch: async () => { calls++; return { status: 404, text: async () => '' }; },
        readFile: async () => '1', clock: () => now,
    });
    await cd.update(player);
    await wait();
    now = 600000;
    await cd.update(player);
    assert.equal(calls, 1);
    assert.equal(cd.describe(player).pending, false);
});

test('among equal releases, date and front art win; the others supply more art', () => {
    const releases = [release({ id: 'plain' }), release({ id: 'good', date: '1997', 'cover-art-archive': { front: true } }),
        release({ id: 'dated', date: '1998', 'release-group': { id: 'g2' } })];
    const info = parseRelease({ releases }, DISC);
    assert.equal(info.releaseId, 'good');
    assert.deepEqual(info.others.map(o => o.releaseId), ['dated', 'plain']);
    assert.equal(parseRelease({ releases: [release({ id: 'a' }), release({ id: 'b' })] }, DISC).releaseId, 'a');
});

test('MusicBrainz requests start at least a second apart', async () => {
    let now = 0;
    const started = [];
    const limited = rateLimited(async () => { started.push(now); }, {
        gapMs: 1000, clock: () => now, sleep: async ms => { now += ms; },
    });
    await limited('a');
    await limited('b');
    now += 5000;
    await limited('c');
    assert.deepEqual(started, [0, 1000, 6000]);
});

/* 5. art for local files */
const groups = { 'release-groups': [
    { id: 'wrong-artist', title: 'nimrod.', 'artist-credit': [{ name: 'Someone' }] },
    { id: 'single', title: 'Nimrod', 'primary-type': 'Single', 'artist-credit': [{ name: 'Green Day' }] },
    { id: 'album', title: 'nimrod.', 'primary-type': 'Album', 'artist-credit': [{ name: 'Green Day' }] },
    { id: 'wrong-title', title: 'Dookie', 'artist-credit': [{ name: 'Green Day' }] },
] };

test('cover search: escaped, strict matching, cached including misses, errors not cached', async () => {
    assert.equal(escapeLucene('a"b\\c (d): e?'), 'a\\"b\\\\c \\(d\\)\\: e\\?');
    assert.deepEqual(matchReleaseGroups(groups, { artist: 'Green Day', album: 'nimrod.' }), ['album', 'single']);
    const urls = [];
    let fail = true;
    const search = createCoverSearch({ fetch: async url => {
        urls.push(url);
        if (fail)
            throw new Error('down');
        return { status: 200, json: async () => ({ 'release-groups': [] }) };
    } });
    const query = { artist: 'Green Day', album: 'nimrod.' };
    assert.deepEqual(await search(query), []);
    fail = false;
    await search(query);
    await search(query);
    assert.equal(urls.length, 2);
});

test('cover images beside the file: names, regular files, file URLs only', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'cd-display-folder-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    for (const name of ['FRONT.PNG', 'Cover.jpeg', 'back.jpg', 'cover.gif', '01 song.flac'])
        await writeFile(join(dir, name), 'x');
    await mkdir(join(dir, 'folder.jpg'));
    await symlink('/etc/hostname', join(dir, 'front.jpg'));
    const found = await folderArt(pathToFileURL(join(dir, '01 song.flac')).href);
    assert.deepEqual(found, ['Cover.jpeg', 'FRONT.PNG'].map(n => pathToFileURL(join(dir, n)).href));
    for (const url of ['https://example.com/a.flac', 'cdda:///dev/sr0', 'file://host/x/a.flac', '', 'file:///nope/a'])
        assert.deepEqual(await folderArt(url), []);
});

const local = url => parseMetadata(record({ title: 'T', artist: 'Green Day', album: 'nimrod.', url }));

test('art falls back to the search; --offline makes no request at all', async t => {
    const run = async online => {
        const asked = [];
        const loaded = [];
        const app = createApp({
            exec: async () => ok(''), online, artDelayMs: 0, lyricsDelayMs: 0, musicbrainzGapMs: 0,
            fetch: async url => {
                asked.push(url);
                return { status: 200, headers: { get: () => null }, json: async () => groups };
            },
            loadArt: async url => {
                loaded.push(url);
                return url.includes('coverartarchive') ? { body: Buffer.from('x'), type: 'image/png' } : null;
            },
        });
        app.setPlayers(parseMetadata(record({ title: 'T', artist: 'Green Day', album: 'nimrod.',
            art: 'https://example.com/broken.jpg', url: 'file:///nope/a.flac' })));
        await wait(60);
        return { app, asked, loaded };
    };
    const on = await run(true);
    assert.equal(on.loaded[0], 'https://example.com/broken.jpg');
    assert.match(on.loaded[1], /release-group\/album\/front-500$/);
    assert.ok(on.app.art());
    const off = await run(false);
    assert.deepEqual([off.asked, off.loaded, off.app.art()], [[], [], null]);
    assert.equal(off.app.state().lyrics.state, 'off');

    const dir = await mkdtemp(join(tmpdir(), 'cd-display-offline-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, 'cover.jpg'), 'x');
    const app = createApp({ exec: async () => ok(''), online: false,
        loadArt: async url => (url.endsWith('cover.jpg') ? { body: Buffer.from('y'), type: 'image/jpeg' } : null) });
    app.setPlayers(local(pathToFileURL(join(dir, 'a.flac')).href));
    await wait();
    assert.equal(app.art().body.toString(), 'y');
});
