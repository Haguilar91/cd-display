import test from 'node:test';
import assert from 'node:assert/strict';
import { parseToc, computeDiscId, parseRelease, lookupDisc, deviceFromUrl, trackNumberFor, createCd } from '../lib/cd.js';

const TOC = [[32, 14195], [14227, 13740], [27967, 14765], [42732, 9018], [51750, 7140], [58890, 13807],
    [72697, 9923], [82620, 11220], [93840, 15522], [109362, 49453]]
    .map(([begin, length], i) => ({ number: i + 1, begin, length }));
const DISC = 'qiTvO3C44CZlkY9_.4V3FSaeHqY-';

const msf = s => `[${String(Math.floor(s / 4500)).padStart(2, '0')}:${String(Math.floor(s / 75) % 60).padStart(2, '0')}.${String(s % 75).padStart(2, '0')}]`;
const cdparanoia = toc => `cdparanoia III release 10.2

Table of contents (audio tracks only):
track        length               begin        copy pre ch
===========================================================
${toc.map(t => `${String(t.number).padStart(3)}.    ${t.length} ${msf(t.length)}       ${t.begin} ${msf(t.begin)}    no   no  2`).join('\n')}
TOTAL 158783 [35:17.08]    (audio only)
`;

const release = {
    releases: [{
        id: 'rel-1', title: 'Invented Album', date: '1997-02-01',
        'artist-credit': [{ name: 'Invented Band' }], 'release-group': { id: 'rg-1' },
        media: [{ position: 1, discs: [{ id: DISC }], tracks: [{ number: '2', title: 'Second', position: 2 }] }],
    }],
};

test('disc ID matches the known value', () => {
    assert.equal(computeDiscId(TOC), DISC);
});

test('parseToc reads cdparanoia output', () => {
    assert.deepEqual(parseToc(cdparanoia(TOC)), TOC);
    assert.deepEqual(parseToc('no disc here'), []);
});

test('parseRelease picks the disc and release group; tolerates junk', () => {
    const info = parseRelease(release, DISC);
    assert.equal(info.album, 'Invented Album');
    assert.equal(info.releaseGroupId, 'rg-1');
    assert.deepEqual(info.tracks[2], { title: 'Second', artist: 'Invented Band' });
    assert.equal(parseRelease({}, DISC).found, false);
});

test('MusicBrainz lookup retries 503 and stops on 404', async () => {
    const statuses = [503, 200];
    let calls = 0;
    const fetch = async () => ({ status: statuses[calls++], text: async () => JSON.stringify(release) });
    const info = await lookupDisc(DISC, { fetch, delaysMs: [0, 0], sleep: async () => {} });
    assert.equal(info.found, true);
    assert.equal(calls, 2);
    const missing = await lookupDisc(DISC, { fetch: async () => ({ status: 404, text: async () => '' }) });
    assert.deepEqual(missing, { found: false, failed: false });
});

test('only /dev/sr<digits> is accepted', () => {
    assert.equal(deviceFromUrl('cdda:///dev/sr1'), '/dev/sr1');
    assert.equal(deviceFromUrl('cdda:///dev/sr0#3'), '/dev/sr0');
    for (const url of ['cdda:///dev/sda', 'cdda:///etc/passwd', 'cdda:///dev/sr1x', 'cdda://', ''])
        assert.equal(deviceFromUrl(url), '/dev/sr0');
});

test('track number from metadata, title, url or unambiguous length', () => {
    const base = { number: null, title: '', url: 'cdda:///dev/sr0', durationMs: 0 };
    assert.equal(trackNumberFor({ ...base, number: 4 }, TOC), 4);
    assert.equal(trackNumberFor({ ...base, title: 'Audio CD - Track 07' }, TOC), 7);
    assert.equal(trackNumberFor({ ...base, url: 'cdda:///dev/sr0#3' }, TOC), 3);
    assert.equal(trackNumberFor({ ...base, durationMs: Math.round(7140 / 75 * 1000) }, TOC), 5);
    const twins = [{ number: 1, begin: 0, length: 7500 }, { number: 2, begin: 7500, length: 7500 }];
    assert.equal(trackNumberFor({ ...base, durationMs: 100000 }, twins), null);
    assert.equal(trackNumberFor({ ...base, number: 55 }, TOC), null);
});

test('the drive is read once per disc and again when the disc changes', async () => {
    let reads = 0;
    let toc = TOC;
    const cd = createCd({
        exec: async cmd => {
            if (cmd !== 'cdparanoia')
                return { ok: false, stdout: '', stderr: '' };
            reads++;
            return { ok: true, stdout: '', stderr: cdparanoia(toc) };
        },
        fetch: async () => ({ status: 200, text: async () => JSON.stringify(release) }),
        readFile: async () => '100\n',
    });
    const player = { id: 'vlc', url: 'cdda:///dev/sr0', trackid: '2', number: 2, title: '', artist: '', album: '', durationMs: 183200 };
    await cd.update(player);
    await cd.update(player);
    await new Promise(r => setImmediate(r));
    assert.equal(reads, 1);
    const named = cd.describe(player);
    assert.equal(named.title, 'Second');
    assert.equal(named.total, 10);
    assert.match(named.art[0], /release\/rel-1\/front-500$/);
    assert.match(named.art[1], /release-group\/rg-1\/front-500$/);
    toc = TOC.slice(0, 3);
    await cd.update({ ...player, trackid: '9', durationMs: 300000 });
    assert.equal(reads, 2);
});
