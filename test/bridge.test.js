// The store version on a computer that is not Linux (and on a phone): the built page in headless
// Chromium against a fake daemon, with the extension under Node saying it runs on another system.
// No real macOS or Windows is involved.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { bridgeLyrics, sourceLabel } from '../public/link-bridge.js';
import { chooseLink } from '../public/link-store.js';
import { createService, validateMessage } from '../extension/service.js';
import { browser, fakeBridge, pause, until, workspace } from './fakebridge.js';
import { track } from './fakedaemon.js';

const noChromium = (() => {
    if (process.platform === 'win32')
        return 'needs a POSIX shell';
    try {
        execFileSync(process.env.CHROMIUM || 'chromium', ['--version'], { stdio: 'ignore' });
        return false;
    } catch {
        return 'no Chromium';
    }
})();

const linux = { linux: true, missing: [] };
const on = osName => ({ gateway: osName ? { osName } : null });
const choose = fields => chooseLink({ caps: null, ext: null, hasTrack: false, waitedMs: 0, ...fields });

test('which link is shown', () => {
    assert.equal(choose({}), null);
    assert.equal(choose({ ext: linux }), 'local');
    assert.equal(choose({ caps: on('linux') }), null);
    assert.equal(choose({ caps: on('linux'), ext: linux }), 'local');
    assert.equal(choose({ caps: on('linux'), waitedMs: 9000 }), 'bridge');
    assert.equal(choose({ caps: on('linux'), ext: { linux: true, missing: ['playerctl'] } }), 'bridge');
    assert.equal(choose({ caps: on('macos') }), 'bridge');
    assert.equal(choose({ caps: on('windows'), ext: linux }), 'bridge');
    assert.equal(choose({ caps: on(null) }), null);
    assert.equal(choose({ caps: on(null), hasTrack: true }), 'bridge');
});

test('names and lyrics from other systems', () => {
    assert.equal(sourceLabel({ name: 'com.spotify.client' }), 'SPOTIFY');
    assert.equal(sourceLabel({ name: 'com.google.Chrome' }), 'CHROME');
    assert.equal(sourceLabel({ name: 'com.apple.Music' }), 'MUSIC');
    assert.equal(sourceLabel({ name: 'Spotify.exe' }), 'SPOTIFY');
    assert.equal(sourceLabel({ name: 'Microsoft.ZuneMusic_8wekyb3d8bbwe!Microsoft.ZuneMusic' }), 'ZUNEMUSIC');
    assert.equal(sourceLabel({ name: '308046B0AF4A39CB' }), 'PLAYER');
    assert.equal(sourceLabel({ name: 'org.mpris.MediaPlayer2.vlc.instance42' }), 'VLC');
    assert.equal(sourceLabel(undefined, 'spotify:track:1'), 'SPOTIFY');
    assert.equal(bridgeLyrics(null), null);
    assert.deepEqual(bridgeLyrics({ synced: [{ startMs: 5, text: 'a' }], plain: null }), { state: 'synced', lines: [{ t: 5, text: 'a' }] });
    assert.equal(bridgeLyrics({ synced: [], plain: 'one\ntwo\n' }).lines.length, 2);
});

test('the lyrics message is taken only exactly as specified', () => {
    const good = { v: 1, t: 'lyrics', sid: 's', id: 1, title: 'T', artist: 'A', album: '', durationS: 0 };
    assert.ok(validateMessage(good));
    for (const bad of [{ ...good, title: 'x'.repeat(201) }, { ...good, artist: 5 }, { ...good, durationS: -1 },
        { ...good, durationS: 1.5 }, { ...good, durationS: 90000 }, { ...good, extra: 1 }, { ...good, id: 'a' }])
        assert.equal(validateMessage(bad), null, JSON.stringify(bad));
});

test('lyrics lookups are spaced out and only the newest waiting one is kept', async () => {
    const asked = [];
    const sent = [];
    const service = createService({
        host: { send: (d, m) => sent.push(m.data), log() {} }, createRuntime: () => null,
        problem: () => ({ linux: false, missing: [] }),
        findLyrics: async q => (asked.push(q.title), { state: 'none', lines: [] }),
    });
    const say = data => service.message('d', { encoding: 'json', data });
    const lookup = (id, title) => say({ v: 1, t: 'lyrics', sid: 's', id, title, artist: 'A', album: '', durationS: 0 });
    lookup(1, 'before hello');
    say({ v: 1, t: 'hello', sid: 's', full: true });
    lookup(2, 'first');
    await pause(100);
    lookup(3, 'skipped');
    lookup(4, 'last');
    await pause(1000);
    assert.deepEqual(asked, ['first']);
    await pause(800);
    assert.deepEqual(asked, ['first', 'last']);
    assert.deepEqual(sent.filter(m => m.t === 'found').map(m => m.id), [2, 4]);
    service.stop();
});

const js = id => `document.getElementById(${JSON.stringify(id)})`;
const page = b => ({
    screen: () => b.run(`${js('screen')}.dataset.screen`),
    text: id => b.run(`${js(id)}.textContent`),
    hidden: id => b.run(`${js(id)}.hidden`),
    has: (id, name) => b.run(`${js(id)}.classList.contains(${JSON.stringify(name)})`),
    art: () => b.run(`(i => !i.hidden && i.src.startsWith("blob:") && i.naturalWidth === 96)(${js('disc-art')})`),
    seconds: () => b.run(`Number(${js('seek')}.getAttribute("aria-valuenow"))`),
    // The title is drawn in dots, so read what the page was told.
    lyrics: () => b.run(`${js('lyrics-lines')}.textContent`),
});

async function setup(t, profile, os) {
    const space = await workspace();
    t.after(() => space.remove());
    const bridge = await fakeBridge(space, { profile });
    t.after(() => bridge.close());
    const b = await browser();
    t.after(() => b.close());
    if (os)
        await bridge.host.start({ FAKE_OS: os });
    await b.go(bridge.url);
    const p = page(b);
    await until(async () => await p.screen() === 'cd', 'the player');
    return { space, bridge, b, p, d: bridge.daemon };
}

const clean = ({ bridge, b }) => {
    assert.deepEqual(bridge.bad, []);
    assert.deepEqual(b.problems, []);
};

test('macOS: the player, its controls, and nothing run on the computer', { skip: noChromium, timeout: 60000 }, async t => {
    const all = await setup(t, 'mac', 'darwin');
    const { space, bridge, b, p, d } = all;

    await until(p.art, 'art');
    await until(async () => await p.text('leg-level') === '30', 'volume');
    assert.equal(await p.text('leg-source'), sourceLabel(d.os.app));
    assert.equal(await p.has('leg-cd', 'on'), false);
    assert.equal(await p.hidden('ripkey'), true);
    assert.equal(await p.hidden('problem'), true);

    await b.key('2');
    await until(async () => d.commands.includes('pause') && await p.has('leg-pause', 'on'), 'pause');
    await b.key('2');
    await until(async () => d.commands.includes('resume') && await p.has('leg-play', 'on'), 'resume');

    await b.click('#seek', 0.75);
    await until(() => d.commands.some(c => /^seekTo \{"positionMs":1(49|50|51)\d{3}\}/.test(c)), 'seek');
    await b.click('#key-stop');
    await until(async () => await p.has('leg-stop', 'on') && await p.seconds() === 0, 'stopped at the start');
    assert.ok(d.commands.includes('pause') && d.commands.includes('seekTo {"positionMs":0}'), String(d.commands));
    await b.key('2');
    await until(() => p.has('leg-play', 'on'), 'playing again');

    await b.key('ArrowUp');
    await until(() => d.commands.includes('setVolume {"level":0.34}'), 'volume up');
    await until(async () => await p.text('leg-level') === '34', 'volume shown');

    // A seek made on the computer is not announced: the page notices by asking.
    d.position = 100000;
    d.positionAt = Date.now();
    await until(async () => Math.abs(await p.seconds() - 101) < 4, 'position followed', 8000);

    await b.key('m');
    await b.key('m');
    await until(async () => /daemon first line/.test(await p.lyrics()), 'the daemon\'s lyrics');
    await b.key('m');
    await until(async () => await p.screen() === 'viz' && await p.text('viz-demo') === 'SIMULATED MOTION', 'honest label');
    await pause(1500);
    assert.equal(bridge.link.sent.filter(s => s.bytes).length, 0, 'no sound or art from the extension');
    assert.equal(await space.read('polls'), '', 'no program was run');
    assert.equal(await space.read('commands'), '');
    assert.deepEqual(bridge.logs.filter(l => /warn|error/i.test(l)), []);
    assert.equal(await bridge.host.stop(), 0);
    clean(all);
});

test('macOS: lyrics from the computer, late answers, errors and reconnecting', { skip: noChromium, timeout: 60000 }, async t => {
    const all = await setup(t, 'mac', 'darwin');
    const { bridge, b, p, d } = all;
    await b.key('m');
    await b.key('m');
    await until(async () => /daemon first line/.test(await p.lyrics()), 'lyrics');

    d.lyrics = null; // the daemon has none: the extension looks them up
    d.play(track({ uri: 'system:player:2', persistentId: 'system:player:2', title: 'Second' }));
    await until(async () => /first test line/.test(await p.lyrics()), 'the extension\'s lyrics');
    d.lyrics = 'error';
    d.play(track({ uri: 'system:player:3', persistentId: 'system:player:3', title: 'Third' }));
    await until(async () => /first test line/.test(await p.lyrics()), 'after a failed lookup');

    // Answers that arrive after the track has changed.
    d.lyrics = { synced: [{ startMs: 0, text: 'OLD WORDS' }], plain: null, source: 'x' };
    d.delay = { asset: 2500, lyrics: 2500, stateGet: 0 };
    d.assets.set('art-old', d.assets.get('art-1'));
    d.play(track({ uri: 'system:player:4', persistentId: 'system:player:4', title: 'Slow', artworkId: 'art-old' }));
    await pause(1000);
    d.lyrics = { synced: [{ startMs: 0, text: 'NEW WORDS' }], plain: null, source: 'x' };
    d.delay = { asset: 0, lyrics: 0, stateGet: 0 };
    d.play(track({ uri: 'system:player:5', persistentId: 'system:player:5', title: 'Now', artworkId: 'art-none' }));
    await pause(2500);
    assert.match(await p.lyrics(), /NEW WORDS/);
    assert.equal(await b.run(`${js('disc-art')}.hidden`), true, 'the old cover is not shown');

    // A state answered late must not undo a newer one.
    d.delay.stateGet = 1500;
    await until(() => d.requests.filter(r => r === 'player.stateGet').length > 0, 'asked');
    await pause(3200);
    d.play(track({ uri: 'system:player:6', persistentId: 'system:player:6', title: 'Latest', durationMs: null }));
    await pause(2000);
    d.delay.stateGet = 0;
    await until(async () => await p.has('seek', 'dim'), 'a live stream cannot be sought');
    await b.click('#seek', 0.5);
    d.play(track({ uri: 'system:player:7', persistentId: 'system:player:7' }));
    d.canSeek = false;
    d.broadcast();
    await until(async () => await p.has('seek', 'dim'), 'seeking refused');
    await b.click('#seek', 0.5);
    await b.click('#key-stop');
    await until(() => p.has('leg-pause', 'on'), 'paused, not rewound');
    assert.ok(!d.commands.some(c => c.startsWith('seekTo')), String(d.commands));

    d.fail = true;
    await b.click('#key-next');
    await until(async () => /DID NOT ACCEPT/.test(await p.text('rip-message')), 'a refusal is said');
    d.fail = false;

    d.play(null, { playing: false });
    await until(async () => await p.screen() === 'idle', 'nothing playing');

    await b.go('about:blank');
    d.play(track());
    await b.go(bridge.url);
    await until(async () => await p.screen() !== 'signal' && await p.text('leg-source') !== '', 'back');
    clean(all);
});

test('Windows and a phone without a companion app', { skip: noChromium, timeout: 60000 }, async t => {
    await t.test('Windows', async s => {
        const all = await setup(s, 'windows', 'windows');
        assert.equal(await all.p.text('leg-source'), 'SPOTIFY');
        await until(all.p.art, 'art');
        await all.b.click('#key-next');
        await until(() => all.d.commands.includes('skipNext'), 'next');
        await all.b.key('1');
        await until(() => all.d.commands.includes('skipPrev {"allowSeeking":true}'), 'back');
        clean(all);
    });
    await t.test('a phone', async s => {
        const space = await workspace();
        s.after(() => space.remove());
        const bridge = await fakeBridge(space, { profile: 'phone' });
        s.after(() => bridge.close());
        const b = await browser();
        s.after(() => b.close());
        bridge.daemon.track = track({ uri: 'spotify:track:1', persistentId: null });
        await b.go(bridge.url);
        const p = page(b);
        await until(async () => await p.screen() === 'cd', 'the player');
        assert.equal(await p.text('leg-source'), 'SPOTIFY');
        assert.equal(await p.text('leg-level'), '', 'no volume it does not know');
        await b.key('m');
        await b.key('m');
        await until(async () => await p.screen() === 'lyrics' && await b.run(`${js('lyrics-box')}.className`) === 'none', 'no lyrics');
        bridge.daemon.play(null, { playing: false });
        await until(async () => await p.screen() === 'signal', 'waiting');
        assert.equal(await p.text('signal-hint'), 'OPEN BRIDGETHING ON YOUR PC');
        clean({ bridge, b });
    });
});

test('the Car Thing moves between a Linux computer and a Mac', { skip: noChromium, timeout: 60000 }, async t => {
    const all = await setup(t, 'linux', 'linux');
    const { space, bridge, b, p, d } = all;
    await until(async () => await p.text('leg-level') === '50', 'the extension\'s volume');
    assert.equal(await p.text('cd-total'), '');
    await until(p.art, 'art');

    await bridge.host.stop();
    d.become('mac', { next: track({ title: 'On The Mac' }) });
    await bridge.host.start({ FAKE_OS: 'darwin' });
    await until(async () => await p.text('leg-level') === '30' && await p.text('leg-source') === sourceLabel(d.os.app), 'the Mac', 8000);
    const before = await space.read('commands');
    await b.click('#key-next');
    await until(() => d.commands.includes('skipNext'), 'next on the Mac');
    assert.equal(await space.read('commands'), before);

    await bridge.host.stop();
    d.become('linux');
    await bridge.host.start();
    await until(async () => await p.text('leg-level') === '50' && await p.text('leg-source') === 'VLC', 'Linux again', 15000);
    const asked = d.commands.length;
    await b.click('#key-next');
    await until(async () => /-p vlc next/.test(await space.read('commands')), 'next on Linux');
    assert.equal(d.commands.length, asked);
    clean(all);
});
