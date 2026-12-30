// The store version end to end: the built bundle in headless Chromium, the extension under
// Node with a stand-in for Deno, and a fake daemon between them. One test uses
// the real Deno, when DENO, the PATH or bridgething's own copy has it.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { inflateRawSync } from 'node:zlib';
import { AUDIO_WINDOW, CHUNK_BYTES, artChunk, createService, toMono, validateMessage } from '../extension/service.js';
import { TOOLS } from '../extension/system.js';
import { build, bundleFiles } from '../store/build.js';
import { browser, FAKE_PROGRAMS, fakeBridge, pause, until, workspace } from './fakebridge.js';
import { deno } from './deno.js';
import { track } from './fakedaemon.js';

const noShell = process.platform === 'win32' && 'needs a POSIX shell';
const noChromium = noShell || (() => {
    try {
        execFileSync(process.env.CHROMIUM || 'chromium', ['--version'], { stdio: 'ignore' });
        return false;
    } catch {
        return 'no Chromium';
    }
})();

const hello = { v: 1, t: 'hello', sid: 's', full: true };

test('messages are taken only exactly as specified', () => {
    assert.ok(validateMessage(hello));
    assert.deepEqual(validateMessage({ v: 1, t: 'cmd', sid: 's', id: 1, command: { action: 'next' } }).command, { action: 'next' });
    assert.ok(validateMessage({ v: 1, t: 'art', sid: 's', id: 1, kind: 'art', version: 'abc', i: 0 }));
    for (const bad of [null, 'hello', [], {}, { ...hello, v: 2 }, { ...hello, sid: '' }, { ...hello, sid: 'x'.repeat(50) },
        { ...hello, full: 1 }, { ...hello, extra: 1 }, { v: 1, t: 'nope', sid: 's' },
        { v: 1, t: 'cmd', sid: 's', id: -1, command: { action: 'next' } },
        { v: 1, t: 'cmd', sid: 's', id: 1, command: { action: 'reboot' } },
        { v: 1, t: 'cmd', sid: 's', id: 1, command: { action: 'next', x: 1 } },
        { v: 1, t: 'art', sid: 's', id: 1, kind: 'file', version: 'a', i: 0 },
        { v: 1, t: 'art', sid: 's', id: 1, kind: 'art', version: 'a', i: 1e9 },
        { v: 1, t: 'audio', sid: 's', on: 'yes' }, { v: 1, t: 'ack', sid: 's', seq: 1.5 },
        { v: 1, t: 'ack', sid: 's', seq: 1, __proto: 1 }])
        assert.equal(validateMessage(bad), null, JSON.stringify(bad));
});

test('art is cut into capped chunks and audio is mixed down', () => {
    const art = { body: Buffer.alloc(CHUNK_BYTES * 2 + 5, 1), type: 'image/png' };
    assert.equal(artChunk(9, 0, art).readUInt16BE(8), 3);
    assert.equal(artChunk(9, 2, art).length, 11 + 5);
    assert.equal(artChunk(9, 0, { body: Buffer.alloc(3 * 1024 * 1024), type: 'image/png' }).readUInt16BE(8), 0);
    assert.equal(artChunk(9, 0, { body: Buffer.alloc(10), type: 'image/svg+xml' }).readUInt16BE(8), 0);
    assert.equal(artChunk(9, 0, null).readUInt16BE(8), 0);
    const frame = Buffer.alloc(2048, 100);
    frame.fill(200, 1024);
    assert.deepEqual(toMono(frame), Buffer.alloc(512, 150));
});

test('the service is silent until greeted, drops audio it cannot send, and ends the lease', () => {
    let now = 1000;
    const sent = [];
    let listener = null;
    const app = { subscribe: () => () => {}, state: () => ({ sources: [], lyrics: { state: 'none', lines: [] }, track: null }),
        art: () => null, ripArt: () => null };
    const runtime = { app, watcher: { start() {}, stop() {}, poke() {} },
        audio: { subscribe: fn => { listener = fn; return () => { listener = null; }; }, stop() {} } };
    const service = createService({ host: { send: (d, m) => sent.push(m), log() {} }, createRuntime: () => runtime,
        problem: () => ({ linux: true, missing: [] }), clock: () => now, sweepMs: 1e9 });
    const say = data => service.message('d', { encoding: 'json', data });
    service.device('d', true);
    say({ v: 1, t: 'audio', sid: 's', on: true });
    assert.equal(sent.length, 0);
    say(hello);
    say({ v: 1, t: 'audio', sid: 's', on: true });
    const before = sent.length;
    for (let i = 0; i < 20; i++, now += 50)
        listener(Buffer.alloc(2048, 128));
    assert.equal(sent.length - before, AUDIO_WINDOW, 'no acks: only the window goes out');
    say({ v: 1, t: 'ack', sid: 's', seq: 1 });
    listener(Buffer.alloc(2048, 128));
    assert.equal(sent.length - before, AUDIO_WINDOW + 1);
    now += 3100;
    listener(Buffer.alloc(2048, 128));
    assert.equal(listener, null, 'the lease ran out');
    service.stop();
});

test('the manifest allows exactly the programs the extension runs, and nothing broad', async () => {
    const manifest = JSON.parse(await readFile(new URL('../store/manifest.json', import.meta.url)));
    const sideload = JSON.parse(await readFile(new URL('../carthing/app/manifest.json', import.meta.url)));
    assert.equal(manifest.id, sideload.id);
    assert.notEqual(manifest.version, sideload.version);
    const { permissions } = manifest.extension;
    const run = permissions.filter(p => p.startsWith('run:')).map(p => p.slice(4));
    assert.deepEqual(run.sort(), TOOLS.map(t => t[0]).sort());
    assert.ok(FAKE_PROGRAMS.every(p => run.includes(p)));
    for (const p of permissions) {
        assert.match(p, /^(net|read|run|env|sys):[^,]+$/);
        assert.ok(!/^read:(\/|~\/?|\/home|\/tmp)$/.test(p), p);
    }
});

test('the site is reproducible and its catalog matches the files', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'cdd-site-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const first = await build(join(dir, 'a'));
    const second = await build(join(dir, 'b'));
    const zipOf = async r => readFile(join(r.out, r.zipPath));
    assert.deepEqual(await zipOf(first), await zipOf(second));
    assert.equal(await readFile(join(first.out, 'catalog.v1.json'), 'utf8'), await readFile(join(second.out, 'catalog.v1.json'), 'utf8'));
    const [app] = first.catalog.apps;
    const [version] = app.versions;
    const archive = await zipOf(first);
    assert.equal(version.download.size, archive.length);
    assert.equal(version.download.sha256, createHash('sha256').update(archive).digest('hex'));
    assert.ok(app.description.length < 300 && /macOS, Windows/.test(app.description) && /Linux only:/.test(app.description));
    assert.ok(app.screenshots.length >= 1 && app.screenshots.length <= 6);
    for (const url of [...app.screenshots, app.icon, version.download.url])
        await readFile(join(first.out, url.slice(url.indexOf('/cd-display/') + 12)));
    const files = await bundleFiles();
    const names = files.map(f => f.name);
    for (const name of ['manifest.json', 'index.html', 'icon.svg', 'extension/desktop/main.js', 'extension/lib/toc.py', 'LICENSE', 'THIRD-PARTY.md'])
        assert.ok(names.includes(name), name);
    assert.match(String(files.find(f => f.name === 'index.html').data), /name="cd-transport" content="forward"/);
    // Every import inside the bundle is there.
    for (const { name, data } of files.filter(f => /^extension\/.*\.js$/.test(f.name))) {
        for (const [, from] of String(data).matchAll(/from '(\.[^']+)'/g)) {
            const target = new URL(from, `file:///${name}`).pathname.slice(1);
            // The desktop app unpacks extension/ and nothing else.
            assert.ok(target.startsWith('extension/') && names.includes(target), `${name}: ${from}`);
        }
        assert.doesNotMatch(String(data), /console\.log/, name); // stdout is the protocol's
    }
    assert.equal(inflateRawSync(archive.subarray(30 + archive.readUInt16LE(26), 30 + archive.readUInt16LE(26) + archive.readUInt32LE(18))).length,
        archive.readUInt32LE(22));
});

const screen = b => b.run('document.getElementById("screen").dataset.screen');
const text = (b, id) => b.run(`document.getElementById(${JSON.stringify(id)}).textContent`);
const hidden = (b, id) => b.run(`document.getElementById(${JSON.stringify(id)}).hidden`);
const artShown = b => b.run('(i => !i.hidden && i.src.startsWith("blob:") && i.naturalWidth === 96)(document.getElementById("disc-art"))');
const kinds = (bridge, t) => bridge.link.sent.filter(s => s.message.data?.t === t);
const audioFrames = (bridge, since) => bridge.link.sent.filter(s => s.at >= since && s.bytes && s.bytes[1] === 1);

test('the extension runs under the real Deno with only the manifest\'s permissions', { skip: (!deno && 'no Deno') || (process.platform !== 'linux' && 'the stand-in programs are Linux ones'), timeout: 30000 }, async t => {
    const space = await workspace();
    t.after(() => space.remove());
    const bridge = await fakeBridge(space);
    t.after(() => bridge.close());
    await bridge.host.start({ DENO_DIR: join(space.dir, 'deno'), DENO_NO_UPDATE_CHECK: '1', NO_COLOR: '1' }, { deno });
    bridge.host.fromPage({ encoding: 'json', data: hello });
    await until(() => kinds(bridge, 'state').some(s => s.message.data.state.track?.title === 'Test Song'), 'the track');
    bridge.host.fromPage({ encoding: 'json', data: { v: 1, t: 'cmd', sid: 's', id: 1, command: { action: 'next' } } });
    await until(async () => /-p vlc next/.test(await space.read('commands')), 'next');
    bridge.host.fromPage({ encoding: 'json', data: { v: 1, t: 'audio', sid: 's', on: true } });
    await until(() => audioFrames(bridge, 0).length >= 3, 'sound');
    assert.equal(await bridge.host.stop(), 0);
    assert.doesNotMatch(bridge.logs.join('\n'), /Requires (run|env|sys) access|Uncaught|Module not found/);
});

test('store version end to end', { skip: noChromium, timeout: 180000 }, async t => {
    const space = await workspace();
    t.after(() => space.remove());
    const bridge = await fakeBridge(space);
    t.after(() => bridge.close());
    const b = await browser();
    t.after(() => b.close());
    const commands = () => space.read('commands');

    await t.test('waits for the computer', async () => {
        await b.go(bridge.url);
        await until(async () => await screen(b) === 'signal', 'waiting screen');
        assert.equal(await text(b, 'signal-hint'), 'OPEN BRIDGETHING ON YOUR PC');
    });

    await t.test('snapshot: player, volume, art in chunks; no RIP key without CD Mode', async () => {
        await bridge.host.start();
        await until(async () => await screen(b) === 'cd', 'player');
        await until(async () => await text(b, 'leg-level') === '50', 'volume');
        await until(() => artShown(b), 'art');
        assert.ok(bridge.link.sent.filter(s => s.bytes && s.bytes[1] === 2).length >= 3, 'several chunks');
        assert.equal(await hidden(b, 'ripkey'), true);
        assert.equal(await hidden(b, 'problem'), true);
    });

    await t.test('commands and seek reach the player', async () => {
        await b.click('#key-next');
        await until(async () => /-p vlc next/.test(await commands()), 'next');
        await b.key('2');
        await until(async () => /-p vlc play-pause/.test(await commands()), 'play-pause');
        await b.click('#seek', 0.75);
        await until(async () => /-p vlc position 1(49|50|51)\./.test(await commands()), 'seek');
    });

    await t.test('lyrics', async () => {
        await b.key('m');
        await b.key('m');
        await until(async () => await screen(b) === 'lyrics', 'lyrics view');
        await until(async () => /first test line/.test(await text(b, 'lyrics-lines')), 'lines');
    });

    await t.test('visualizer: audio at about 20 frames a second, stopped by the lease', async () => {
        await b.key('m');
        await until(async () => await screen(b) === 'viz', 'visualizer');
        await until(() => audioFrames(bridge, 0).length > 10, 'audio');
        await pause(500);
        const since = Date.now();
        await pause(3000);
        const frames = audioFrames(bridge, since);
        const rate = frames.reduce((sum, f) => sum + f.size, 0) / 3;
        t.diagnostic(`audio: ${(frames.length / 3).toFixed(1)} frames/s, ${Math.round(rate)} bytes/s with overhead`);
        assert.ok(frames.length > 40 && frames.length <= 63, `${frames.length} frames in 3 s`);
        assert.equal(await b.run('document.getElementById("viz-demo").hidden'), true, 'real audio is not labelled');
        // The page stops being heard (closed, crashed): the capture must end by itself.
        bridge.link.dropFromPage = true;
        await pause(4000);
        const after = Date.now();
        await pause(1000);
        assert.equal(audioFrames(bridge, after).length, 0, 'audio after the lease ran out');
        const pid = Number(await space.read('parec.pid'));
        await until(() => {
            try {
                process.kill(pid, 0);
                return false;
            } catch {
                return true;
            }
        }, 'capture ended');
        bridge.link.dropFromPage = false;
        // If the page counted the gap as a slow link, it tries real sound again only after 30 s.
        await until(async () => audioFrames(bridge, Date.now() - 500).length > 3, 'audio again', 45000);
    });

    await t.test('slow link: simulated and labelled; commands and lyrics still work', async () => {
        bridge.link.rate = 3000;
        await until(async () => await text(b, 'viz-demo') === 'SIMULATED MOTION: SLOW LINK', 'notice', 30000);
        await pause(1500);
        const before = (await commands()).length;
        const asked = Date.now();
        await b.key('4');
        await until(async () => /next/.test((await commands()).slice(before)), 'command over a slow link', 3000);
        await until(() => kinds(bridge, 'result').some(s => s.at >= asked), 'result', 3000);
        assert.equal(audioFrames(bridge, Date.now() - 1000).length, 0, 'no audio while simulating');
        await b.key('m');
        await b.key('m');
        await b.key('m');
        await until(async () => await screen(b) === 'lyrics', 'lyrics on a slow link');
        assert.match(await text(b, 'lyrics-lines'), /first test line/);
        bridge.link.rate = 0;
    });

    await t.test('away to another app: not a byte and no polling; back: a fresh picture', async () => {
        await b.key('m'); // lyrics -> visualizer, so that leaving stops audio too
        await b.go(`${bridge.url}away.html`);
        bridge.host.setActive(false);
        await pause(1500);
        const quiet = bridge.link.sent.length;
        const polls = (await space.read('polls')).length;
        await pause(3000);
        assert.equal(bridge.link.sent.length, quiet);
        assert.equal((await space.read('polls')).length, polls);
        await space.player({ title: 'Changed Meanwhile', trackid: '/t/2', number: '4' });
        bridge.host.setActive(true);
        await b.go(bridge.url);
        await until(() => kinds(bridge, 'state').some(s => s.message.data.state.track?.title === 'Changed Meanwhile'), 'snapshot');
    });

    await t.test('the desktop app restarts: waiting screen, then back', async () => {
        await b.key('m'); // visualizer -> cd
        await until(async () => await screen(b) === 'cd', 'cd view');
        assert.equal(await bridge.host.stop(), 0);
        bridge.daemon.become('linux', { connected: false, next: null }); // the desktop app is closed
        await until(async () => await screen(b) === 'signal', 'lost');
        assert.equal(await text(b, 'signal-hint'), 'OPEN BRIDGETHING ON YOUR PC');
        bridge.daemon.become('linux', { next: track() });
        await space.cdMode();
        await bridge.host.start();
        await until(async () => await screen(b) === 'cd', 'back');
        await until(async () => await hidden(b, 'ripkey') === false, 'RIP key with CD Mode');
        await until(() => artShown(b), 'art again');
    });

    await t.test('malformed messages change nothing', async () => {
        const before = await commands();
        const sid = 'attacker';
        for (const message of [{ encoding: 'text', data: 'next' }, { encoding: 'binary', data: 'AAAA' }, { encoding: 'json' },
            { encoding: 'json', data: 'next' }, { encoding: 'json', data: { v: 1, t: 'cmd', sid, id: 1, command: { action: 'next' } } },
            { encoding: 'json', data: { ...hello, extra: 'x'.repeat(5000) } },
            { encoding: 'json', data: { v: 1, t: 'cmd', sid, id: 1, command: { action: 'source', id: '; rm -rf /' } } }])
            bridge.host.fromPage(message);
        for (const line of [null, 5, 'x', [], { t: 'device.message' }, { t: 'device.message', device: 'car-thing' }, { t: 'wat', device: 'x' }])
            bridge.host.write(line);
        await pause(1000);
        assert.equal(await commands(), before);
        await b.click('#key-next');
        await until(async () => (await commands()).length > before.length, 'still working');
    });

    // Linux with its extension never asks the daemon to do the work.
    assert.deepEqual(bridge.daemon.commands, []);
    assert.ok(!bridge.daemon.requests.some(r => r === 'asset.get' || r === 'lyrics.get'), String(bridge.daemon.requests));
    assert.deepEqual(bridge.bad, []);
    assert.deepEqual(b.problems, []);
    assert.deepEqual(bridge.logs.filter(l => /^error|Error/.test(l)), []);
});

test('missing programs are named; without playerctl or Linux the player still shows', { skip: noChromium, timeout: 60000 }, async t => {
    const b = await browser();
    t.after(() => b.close());
    async function withHost(options, env, check) {
        const space = await workspace(options);
        const bridge = await fakeBridge(space, { profile: env.FAKE_OS ? 'windows' : 'linux' });
        try {
            await bridge.host.start(env);
            await pause(500);
            await b.go(bridge.url);
            await check(bridge);
        } finally {
            await b.go('about:blank');
            await bridge.close();
            await space.remove();
        }
    }
    await withHost({ without: ['parec', 'wpctl'] }, {}, async () => {
        await until(async () => await text(b, 'problem') === 'MISSING ON YOUR PC: parec, wpctl', 'banner');
        assert.equal(await screen(b), 'cd');
        assert.equal(await text(b, 'cd-total'), '', 'the extension\'s own picture');
    });
    // Without playerctl the computer's own media controls still work: show the player, not an error.
    await withHost({ without: ['playerctl'] }, {}, async bridge => {
        await until(async () => await screen(b) === 'cd', 'the player');
        await until(async () => await text(b, 'problem') === 'MISSING ON YOUR PC: playerctl', 'banner');
        assert.equal(await text(b, 'leg-source'), 'VLC');
        await b.click('#key-next');
        await until(() => bridge.daemon.commands.includes('skipNext'), 'next through the daemon');
    });
    // Another system: its own player, no banner, nothing about Linux.
    await withHost({}, { FAKE_OS: 'windows' }, async () => {
        await until(async () => await screen(b) === 'cd', 'the player');
        await pause(2500);
        assert.equal(await screen(b), 'cd');
        assert.equal(await hidden(b, 'problem'), true);
        assert.equal(await hidden(b, 'ripkey'), true);
    });
});
