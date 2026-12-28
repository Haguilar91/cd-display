import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../lib/app.js';
import { parseMetadata } from '../lib/players.js';
import { createServer, validateCommand } from '../server.js';
import { record } from './helpers.js';

const wait = (ms = 20) => new Promise(r => setTimeout(r, ms));
const ok = stdout => ({ ok: true, stdout: stdout || '', stderr: '' });
const player = (instance, extra = {}) => parseMetadata(record({ instance, name: instance, title: 'Song',
    trackid: '/1', length: '200000000', position: '50000000', ...extra }));

function rig({ canSeek = 'b true', fail = () => false } = {}) {
    const calls = [];
    const asked = [];
    const events = [];
    const state = { now: 1000 };
    const app = createApp({
        exec: async (cmd, args) => {
            if (cmd === 'busctl') {
                asked.push(args);
                return ok(canSeek);
            }
            if (cmd !== 'playerctl')
                return ok();
            calls.push(args.join(' '));
            return fail(args) ? { ok: false, stdout: '', stderr: '' } : ok();
        },
        clock: () => state.now,
        lyricsEnabled: false,
        loadArt: async () => null,
    });
    app.subscribe((name, data) => events.push({ name, data }));
    const set = (...lists) => app.setPlayers([].concat(...lists), state.now);
    return { app, calls, asked, events, state, set };
}

test('seek runs playerctl position in seconds and shows it at once', async () => {
    const { app, calls, set, events } = rig();
    set(player('vlc'));
    const { track } = app.state();
    assert.equal(await app.command({ action: 'seek', positionMs: 120500, trackId: track.id }), true);
    assert.deepEqual(calls, ['-p vlc position 120.500']);
    assert.equal(app.state().positionMs, 120500);
    assert.equal(events.filter(e => e.name === 'position').pop().data.positionMs, 120500);
});

test('a seek for another track, or outside the song, does nothing', async () => {
    const { app, calls, set } = rig();
    set(player('vlc'));
    const old = app.state().track.id;
    set(player('vlc', { title: 'Next song', trackid: '/2' }));
    const { track } = app.state();
    assert.equal(await app.command({ action: 'seek', positionMs: 10, trackId: old }), false);
    assert.equal(await app.command({ action: 'seek', positionMs: 200001, trackId: track.id }), false);
    assert.equal(await app.command({ action: 'seek', positionMs: -1, trackId: track.id }), false);
    assert.deepEqual(calls, []);
});

test('a failed seek snaps back', async () => {
    const { app, set, events } = rig({ fail: args => args.includes('position') });
    set(player('vlc', { status: 'Paused' }));
    const id = app.state().track.id;
    assert.equal(await app.command({ action: 'seek', positionMs: 150000, trackId: id }), false);
    assert.equal(app.state().positionMs, 50000);
    assert.equal(events.filter(e => e.name === 'position').pop().data.positionMs, 50000);
});

test('a poll from before the seek does not undo it; a later one corrects it', async () => {
    const { app, set, state } = rig();
    set(player('vlc', { status: 'Paused' }));
    const id = app.state().track.id;
    const started = state.now;
    state.now += 100;
    await app.command({ action: 'seek', positionMs: 150000, trackId: id });
    app.setPlayers(player('vlc', { status: 'Paused' }), started); // stale poll
    assert.equal(app.state().positionMs, 150000);
    state.now += 1000;
    set(player('vlc', { status: 'Paused', position: '149000000' }));
    assert.equal(app.state().positionMs, 149000);
});

test('CanSeek false is reported and asked once per track; unknown counts as true', async () => {
    const no = rig({ canSeek: 'b false' });
    no.set(player('vlc'));
    no.set(player('vlc'));
    await wait();
    no.set(player('vlc'));
    assert.equal(no.app.state().canSeek, false);
    assert.equal(no.asked.length, 1);
    assert.ok(no.asked[0].includes('org.mpris.MediaPlayer2.vlc'));
    assert.equal(await no.app.command({ action: 'seek', positionMs: 1, trackId: no.app.state().track.id }), false);
    assert.deepEqual(no.calls, []);

    const unknown = rig({ canSeek: '' });
    unknown.set(player('vlc'));
    await wait();
    assert.equal(unknown.app.state().canSeek, true);
});

test('stop pauses and rewinds, never playerctl stop, and reports stopped until play or a new track', async () => {
    const { app, calls, set, state } = rig();
    set(player('vlc'));
    assert.equal(await app.command({ action: 'stop' }), true);
    assert.deepEqual(calls, ['-p vlc pause', '-p vlc position 0']);
    assert.equal(app.state().status, 'stopped');
    assert.equal(app.state().positionMs, 0);
    state.now += 1000;
    set(player('vlc', { status: 'Paused', position: '0' }));
    assert.equal(app.state().status, 'stopped');
    set(player('vlc', { status: 'Playing', position: '2000000' }));
    assert.equal(app.state().status, 'playing');
    state.now += 1000;
    set(player('vlc', { status: 'Paused', position: '0' }));
    assert.equal(app.state().status, 'paused'); // the mark is gone
});

test('stop on a paused player only rewinds, and another track clears it', async () => {
    const { app, calls, set, state } = rig();
    set(player('vlc', { status: 'Paused' }));
    await app.command({ action: 'stop' });
    assert.deepEqual(calls, ['-p vlc position 0']);
    state.now += 1000;
    set(player('vlc', { status: 'Paused', position: '0', title: 'Other', trackid: '/2' }));
    assert.equal(app.state().status, 'paused');
});

test('the stopped player stays selected, and play goes to it, while another one plays', async () => {
    const { app, calls, set, state } = rig();
    set(player('vlc'), player('spotify', { status: 'Paused' }));
    await app.command({ action: 'stop' });
    state.now += 1000;
    set(player('vlc', { status: 'Paused', position: '0' }), player('spotify', { status: 'Playing' }));
    assert.equal(app.state().source.id, 'vlc');
    calls.length = 0;
    await app.command({ action: 'playpause' });
    assert.deepEqual(calls, ['-p vlc play-pause']);
    await app.command({ action: 'source' });
    assert.equal(app.state().source.id, 'spotify');
});

test('seek over HTTP: 409 for another track, 400 beyond the end', async t => {
    assert.deepEqual(validateCommand({ action: 'stop' }), { action: 'stop' });
    const { app, set, calls } = rig();
    set(player('vlc'));
    const server = createServer({ app });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    t.after(() => server.close());
    const post = async body => (await fetch(`http://127.0.0.1:${server.address().port}/command`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).status;
    const trackId = app.state().track.id;
    assert.equal(await post({ action: 'seek', positionMs: 5000, trackId: 'other' }), 409);
    assert.equal(await post({ action: 'seek', positionMs: 900000, trackId }), 400);
    assert.equal(await post({ action: 'seek', positionMs: 5000, trackId }), 200);
    assert.deepEqual(calls, ['-p vlc position 5.000']);
});
