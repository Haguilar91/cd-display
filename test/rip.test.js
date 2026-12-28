import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRip, isFresh, matchProcess, overallFraction, parseStatus, scanProc, trackFraction } from '../lib/rip.js';
import { createApp } from '../lib/app.js';
import { ripHeadline, ripReadout, timeLeft } from '../public/ripview.js';
import { nextView } from '../public/input.js';

const record = (extra = {}) => ({ version: 1, state: 'running', stage: 'reading', track: 2, total: 3, title: 'Two',
    album: 'Record', artist: 'Band', hdcd: false, device: '/dev/sr0', startedAt: 500000, updatedAt: 1000000,
    error: '', ...extra });
const CACHE = '/c';
const WAV = '/c/cd-mode/rip-0a1b2c3d/t2.wav';
const paranoia = (wav = WAV, track = '2') => ['cdparanoia', '-d', '/dev/sr0', '-w', track, wav];
// Three audio tracks of 1000, 3000 and 1000 sectors.
const ENTRIES = JSON.stringify([[1, 0, 0], [2, 1000, 0], [3, 4000, 0], [170, 5000, 0]]);

test('status file schema and staleness', () => {
    assert.equal(parseStatus(JSON.stringify(record())).title, 'Two');
    for (const bad of [{ version: 2 }, { state: 'busy' }, { stage: 'x' }, { track: -1 }, { total: 1.5 },
        { device: '/dev/sda' }, { updatedAt: '1' }])
        assert.equal(parseStatus(JSON.stringify(record(bad))), null, JSON.stringify(bad));
    assert.equal(parseStatus('{"version":1'), null);
    assert.equal(parseStatus(JSON.stringify(record({ title: 'a\u0000b', error: 5 }))).title, 'a b');
    assert.equal(isFresh({ updatedAt: 1000000 }, 1029000), true);
    assert.equal(isFresh({ updatedAt: 1000000 }, 1031000), false);
});

test('percentages', () => {
    const toc = [{ number: 1, length: 1000 }, { number: 2, length: 3000 }, { number: 3, length: 1000 }];
    assert.equal(trackFraction(44 + 2352 * 500, 1000), (44 + 2352 * 500) / (2352 * 1000 + 44));
    assert.equal(trackFraction(1e12, 1000), 1);
    assert.equal(trackFraction(100, 0), null);
    assert.equal(overallFraction(toc, 1, 0), 0);
    assert.equal(overallFraction(toc, 2, 0.5), 0.5);
    assert.equal(overallFraction(toc, 3, 1), 1);
    assert.equal(overallFraction(null, 1, 0), null);
});

test('only the ripper\'s exact processes match', () => {
    assert.deepEqual(matchProcess(paranoia(), CACHE),
        { wav: WAV, dir: '/c/cd-mode/rip-0a1b2c3d', track: 2, stage: 'reading', device: '/dev/sr0' });
    for (const argv of [
        ['cdparanoia', '-d', '/dev/sr0', '-Q'],
        paranoia(WAV, '3'),
        paranoia('/tmp/t2.wav'),
        paranoia('/c/cd-mode/rip-0a1b2c3d/../t2.wav'),
        paranoia('/c/cd-mode/other/t2.wav'),
        [...paranoia(), '-x'],
        ['cdparanoia', '-d', '/dev/sda', '-w', '2', WAV],
        ['cat', '-d', '/dev/sr0', '-w', '2', WAV],
    ])
        assert.equal(matchProcess(argv, CACHE), null, argv.join(' '));
    assert.equal(matchProcess(['ffmpeg', '-y', '-i', WAV, '-af', 'hdcd', '-f', 'flac', 'out'], CACHE).hdcd, true);
    assert.equal(matchProcess(['ffmpeg', '-i', WAV, '-af', 'hdcd', '-f', 'null', '-'], CACHE).stage, 'reading');
    assert.equal(matchProcess(['ffmpeg', '-i', '/x.wav', 'o'], CACHE), null);
});

/** A fake /proc, cache and runtime directory, with a clock. */
async function rig(t, options = {}) {
    const root = await mkdtemp(join(tmpdir(), 'rip-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const proc = join(root, 'proc');
    const cache = join(root, 'cache');
    const run = join(root, 'run');
    const dir = join(cache, 'cd-mode', 'rip-0a1b2c3d');
    await Promise.all([mkdir(proc), mkdir(dir, { recursive: true }), mkdir(join(run, 'cd-mode'), { recursive: true })]);
    const calls = [];
    const state = { now: 1000000 };
    const rip = createRip({
        procDir: proc, cacheDir: cache, runtimeDir: run, clock: () => state.now, online: false,
        exec: async (cmd, args) => { calls.push([cmd, ...args].join(' ')); return { ok: true, stdout: ENTRIES }; },
        ...options,
    });
    return {
        rip, state, calls, dir, proc, cache,
        status: extra => writeFile(join(run, 'cd-mode', 'status.json'), JSON.stringify(record({ updatedAt: state.now, ...extra }))),
        async process(pid, argv) {
            await mkdir(join(proc, pid), { recursive: true });
            await writeFile(join(proc, pid, 'comm'), `${argv[0]}\n`);
            await writeFile(join(proc, pid, 'cmdline'), argv.map(a => `${a}\0`).join(''));
        },
        kill: pid => rm(join(proc, pid), { recursive: true }),
        async wav(track, sectors) {
            const file = join(dir, `t${track}.wav`);
            await writeFile(file, '');
            await truncate(file, 44 + 2352 * sectors);
            return file;
        },
    };
}

test('/proc: other users and other programs are ignored', async t => {
    const r = await rig(t);
    const wav = await r.wav(2, 10);
    await r.process('10', ['bash', '-c', 'x']);
    await r.process('11', paranoia(wav));
    assert.equal((await scanProc(r.proc, r.cache, process.getuid())).track, 2);
    assert.equal(await scanProc(r.proc, r.cache, process.getuid() + 1), null);
});

test('status file: percentages, time left, then complete for ten seconds', async t => {
    const r = await rig(t);
    await r.wav(2, 0);
    await r.status();
    await r.rip.update();
    assert.equal(r.rip.state().trackPercent, 0);
    assert.equal(r.rip.state().percent, 20);
    assert.equal(r.rip.state().etaS, null);
    assert.equal(r.rip.busy(), true);

    r.state.now += 25000;
    await r.wav(2, 1500);
    await r.status();
    await r.rip.update();
    let s = r.rip.state();
    assert.deepEqual([s.state, s.track, s.total, s.tracksDone, s.title, s.album], ['running', 2, 3, 1, 'Two', 'Record']);
    assert.deepEqual([s.trackPercent, s.percent, s.etaS], [50, 50, 40]);

    await r.status({ stage: 'encoding' });
    await r.rip.update();
    assert.deepEqual([r.rip.state().trackPercent, r.rip.state().percent], [null, 80]);

    await r.status({ state: 'done', track: 3, hdcd: true });
    await r.rip.update();
    s = r.rip.state();
    assert.deepEqual([s.state, s.tracksDone, s.percent, s.hdcd], ['done', 3, 100, true]);
    assert.equal(r.rip.busy(), false);
    r.state.now += 9000;
    await r.rip.update();
    assert.equal(r.rip.state().state, 'done');
    r.state.now += 2000;
    await r.rip.update();
    assert.equal(r.rip.state(), null);
    assert.ok(r.calls.every(c => !c.includes('cdparanoia')));
    assert.equal(r.calls.filter(c => c.includes('toc.py')).length, 1);
});

test('failed and cancelled outcomes; an old result is not news', async t => {
    for (const state of ['failed', 'cancelled']) {
        const r = await rig(t);
        await r.status();
        await r.rip.update();
        await r.status({ state, error: 'Reading track 2 failed' });
        await r.rip.update();
        assert.equal(r.rip.state().state, state);
    }
    const old = await rig(t);
    await old.status({ state: 'done', updatedAt: old.state.now - 60000 });
    await old.rip.update();
    assert.equal(old.rip.state(), null);
    const quick = await rig(t);
    await quick.status({ state: 'failed' });
    await quick.rip.update();
    assert.equal(quick.rip.state().state, 'failed');
});

test('a stale or linked status file is not believed', async t => {
    const r = await rig(t);
    await r.status({ updatedAt: r.state.now - 31000 });
    await r.rip.update();
    assert.equal(r.rip.state(), null);
    await r.status();
    await r.rip.update();
    r.state.now += 31000; // the writer died
    await r.rip.update();
    assert.equal(r.rip.state().state, 'ended');

    const linked = await rig(t);
    await writeFile(join(linked.cache, 'real.json'), JSON.stringify(record()));
    await symlink(join(linked.cache, 'real.json'), join(linked.cache, '..', 'run', 'cd-mode', 'status.json'));
    await linked.rip.update();
    assert.equal(linked.rip.state(), null);
});

test('without a status file: from the processes, across tracks, then ENDED', async t => {
    const r = await rig(t);
    const wav = await r.wav(2, 750);
    await r.process('20', paranoia(wav));
    await r.rip.update();
    let s = r.rip.state();
    assert.deepEqual([s.state, s.stage, s.track, s.total, s.trackPercent, s.title, s.album],
        ['running', 'reading', 2, 3, 25, 'Track 02', 'Audio CD']);

    await r.kill('20');
    await r.process('21', ['ffmpeg', '-i', wav, '-af', 'hdcd', '-f', 'flac', 'x.part']);
    await r.rip.update();
    assert.deepEqual([r.rip.state().stage, r.rip.state().hdcd, r.rip.state().trackPercent], ['encoding', true, null]);

    await r.kill('21');
    r.state.now += 60000;
    await r.rip.update();
    assert.equal(r.rip.state().state, 'running');
    await rm(r.dir, { recursive: true });
    await r.rip.update();
    assert.equal(r.rip.state().state, 'ended');
});

test('a folder left behind stops counting after 90 seconds', async t => {
    const r = await rig(t);
    await r.process('20', paranoia(await r.wav(2, 1)));
    await r.rip.update();
    await r.kill('20');
    r.state.now += 91000;
    await r.rip.update();
    assert.equal(r.rip.state().state, 'ended');
});

test('names and cover come from the disc lookup, and not when offline', async t => {
    const release = discId => ({ releases: [{ id: 'r1', title: 'Found Album', 'artist-credit': [{ name: 'Found Band' }],
        media: [{ discs: [{ id: discId }], tracks: [{ number: '2', title: 'Found Two' }] }] }] });
    const asked = [];
    const r = await rig(t, {
        online: true,
        fetch: async url => {
            asked.push(url);
            const id = url.split('/discid/')[1].split('?')[0];
            return { status: 200, text: async () => JSON.stringify(release(id)) };
        },
        loadArt: async () => ({ body: Buffer.from('x'), type: 'image/png' }),
    });
    await r.process('20', paranoia(await r.wav(2, 1)));
    await r.rip.update();
    await new Promise(ok => setTimeout(ok, 20));
    await r.rip.update();
    assert.deepEqual([r.rip.state().title, r.rip.state().album], ['Found Two', 'Found Album']);
    assert.ok(r.rip.state().artVersion);
    assert.equal(r.rip.art().type, 'image/png');
    assert.equal(asked.length, 1);
});

test('the app sends rip changes on their own, not as a new state', async t => {
    const r = await rig(t);
    await r.status({ stage: 'encoding' });
    const app = createApp({ exec: async () => ({ ok: true, stdout: '', stderr: '' }), rip: r.rip, lyricsEnabled: false });
    const events = [];
    app.subscribe((name, data) => events.push([name, data]));
    await app.tick();
    await app.tick();
    assert.deepEqual(events.filter(e => e[0] === 'rip').map(e => e[1].stage), ['encoding']);
    assert.equal(app.state().rip.track, 2);
});

test('readout, headline, time left and the view cycle', () => {
    assert.equal(ripReadout(null), '');
    assert.equal(ripReadout({ state: 'running', track: 5, total: 12, percent: 42 }), 'RIP 05/12 42%');
    assert.equal(ripReadout({ state: 'running', track: 0, total: 12, percent: 0 }), 'RIP');
    assert.equal(ripReadout({ state: 'ended' }), 'RIP ENDED');
    assert.equal(ripHeadline({ state: 'running', stage: 'lookup' }), 'LOOKING UP DISC');
    assert.equal(ripHeadline({ state: 'done' }), 'RIP COMPLETE');
    assert.equal(timeLeft(null), '');
    assert.equal(timeLeft(260), 'ABOUT 4 MIN LEFT');
    assert.deepEqual(['viz', 'rip'].map(v => nextView(v, true)), ['rip', 'cd']);
    assert.equal(nextView('viz'), 'cd');
});
