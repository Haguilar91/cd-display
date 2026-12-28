import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../lib/app.js';
import { createVolume, parseVolume } from '../lib/volume.js';
import { parseMetadata } from '../lib/players.js';
import { record } from './helpers.js';

const wait = (ms = 20) => new Promise(r => setTimeout(r, ms));
const song = (title, extra = {}) => parseMetadata(record({ instance: 'spotify', name: 'spotify', title,
    artist: 'Nobody', length: '200000000', ...extra }));

test('lyrics that arrive late never reach the next track', async () => {
    const pending = [];
    const app = createApp({
        exec: async () => ({ ok: true, stdout: '', stderr: '' }),
        fetch: url => new Promise(resolve => pending.push({ url, resolve })),
        loadArt: async () => null,
        lyricsDelayMs: 0,
    });
    app.setPlayers(song('First'));
    await wait();
    app.setPlayers(song('Second'));
    assert.deepEqual(app.state().lyrics.lines, []);
    await wait();
    const answer = text => ({ status: 200, headers: { get: () => null }, json: async () => ({ plainLyrics: text }) });
    pending[0].resolve(answer('old words'));
    await wait();
    assert.equal(app.state().lyrics.state, 'loading');
    pending[1].resolve(answer('new words'));
    await wait();
    assert.deepEqual(app.state().lyrics.lines, [{ text: 'new words' }]);
});

test('late art is discarded and state changes do not repeat lyrics every second', async () => {
    const loads = [];
    const app = createApp({
        exec: async () => ({ ok: true, stdout: '', stderr: '' }),
        lyricsEnabled: false,
        loadArt: url => new Promise(resolve => loads.push({ url, resolve })),
    });
    const events = [];
    app.subscribe(event => events.push(event));
    app.setPlayers(song('First', { art: 'https://example.com/1' }));
    await wait();
    app.setPlayers(song('Second', { art: 'https://example.com/2' }));
    loads[0].resolve({ body: Buffer.from('1'), type: 'image/png' });
    await wait();
    assert.equal(app.art(), null);
    loads[1].resolve({ body: Buffer.from('2'), type: 'image/png' });
    await wait();
    assert.equal(app.art().body.toString(), '2');
    assert.equal(app.state().lyrics.state, 'off');
    events.length = 0;
    app.setPlayers(song('Second', { art: 'https://example.com/2', position: '5000000' }));
    assert.deepEqual(events, ['position']);
});

test('back restarts after three seconds, otherwise goes to the previous track', async () => {
    const calls = [];
    let now = 1000;
    const app = createApp({
        exec: async (cmd, args) => { calls.push(args.join(' ')); return { ok: true, stdout: '', stderr: '' }; },
        clock: () => now,
        lyricsEnabled: false,
        loadArt: async () => null,
    });
    assert.equal(await app.command({ action: 'back' }), false);
    app.setPlayers(song('A', { position: '2000000' }));
    await app.command({ action: 'back' });
    now += 1500;
    await app.command({ action: 'back' });
    assert.deepEqual(calls.filter(c => c.indexOf('-p ') === 0), ['-p spotify previous', '-p spotify position 0']);
});

test('source cycling', async () => {
    const app = createApp({ exec: async () => ({ ok: true }), lyricsEnabled: false, loadArt: async () => null });
    app.setPlayers([...song('A'), ...parseMetadata(record({ title: 'B', status: 'Paused' }))]);
    assert.equal(app.state().source.id, 'spotify');
    await app.command({ action: 'source' });
    assert.equal(app.state().source.id, 'vlc.instance1');
    assert.equal(await app.command({ action: 'source', id: 'nope' }), false);
    app.setPlayers(song('A'));
    assert.equal(app.state().source.id, 'spotify');
});

test('volume is clamped, coalesced and unmuted only when turned up', async () => {
    const calls = [];
    let current = 'Volume: 0.97 [MUTED]\n';
    const volume = createVolume({
        exec: async (cmd, args) => {
            calls.push(args.join(' '));
            await wait(5);
            return { ok: true, stdout: current };
        },
    });
    await volume.refresh();
    calls.length = 0;
    await volume.change(-0.02);
    assert.ok(!calls.some(c => c.startsWith('set-mute')));
    await volume.change(5);
    assert.equal(volume.state.volume, 1);
    assert.equal(volume.state.muted, false);
    assert.ok(calls.includes('set-mute @DEFAULT_AUDIO_SINK@ 0'));
    calls.length = 0;
    await Promise.all([volume.change(-5), volume.change(-0.1), volume.change(-0.1), volume.change(-0.1)]);
    assert.equal(volume.state.volume, 0.6);
    assert.deepEqual(calls, ['set-volume @DEFAULT_AUDIO_SINK@ 0.90', 'set-volume @DEFAULT_AUDIO_SINK@ 0.60']);
    assert.deepEqual(parseVolume('Volume: 1.40'), { volume: 1, muted: false });
    assert.equal(parseVolume('nonsense'), null);
});
