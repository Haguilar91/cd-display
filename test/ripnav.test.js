import test from 'node:test';
import assert from 'node:assert/strict';
import { createRipNav } from '../public/ripnav.js';
import { createRipKey } from '../public/ripkey.js';

const run = (id = 'a') => ({ id, state: 'running' });
const done = (id = 'a') => ({ id, state: 'done' });
const PLAYING = [true, true];
const IDLE = [false, false];

test('a rip takes over when nothing plays, not during playback', () => {
    const idle = createRipNav('art');
    idle.update(null, ...IDLE);
    idle.update(run(), ...IDLE);
    assert.deepEqual([idle.view(), idle.previous()], ['rip', 'art']);
    const playing = createRipNav('art');
    playing.update(run(), ...PLAYING);
    assert.equal(playing.view(), 'art');
});

test('leaving works, and the same rip does not pull back', () => {
    const nav = createRipNav('lyrics');
    nav.update(run(), ...IDLE); // also a page loaded during a rip with no track
    nav.leave();
    assert.equal(nav.view(), 'lyrics');
    nav.update(run(), ...IDLE);
    nav.update(run(), ...PLAYING);
    nav.update(run(), ...IDLE); // track change
    assert.equal(nav.view(), 'lyrics');
    nav.update(done(), ...IDLE);
    assert.deepEqual([nav.view(), nav.held(), nav.shown().state], ['lyrics', null, 'done']);
    nav.update(null, ...IDLE);
    nav.update(run('b'), ...IDLE); // a new rip may take over
    assert.equal(nav.view(), 'rip');
});

test('the track disappearing during a rip shows it', () => {
    const nav = createRipNav('cd');
    nav.update(run(), ...PLAYING);
    nav.update(run(), ...IDLE);
    assert.equal(nav.view(), 'rip');
});

test('the outcome is held on the view until left, or shown when there is no track', () => {
    const nav = createRipNav('cd');
    nav.update(run(), ...IDLE);
    nav.update(done(), ...IDLE);
    nav.update(null, ...IDLE);
    assert.deepEqual([nav.view(), nav.held().id], ['rip', 'a']);
    nav.leave();
    nav.update(done(), ...IDLE);
    assert.deepEqual([nav.view(), nav.shown()], ['cd', null]);

    const ending = createRipNav('art');
    ending.update(run(), ...PLAYING); // never entered
    ending.update(done(), ...IDLE);
    assert.deepEqual([ending.view(), ending.held().id], ['rip', 'a']);
});

test('?view=rip leaves to cd, and falls back without a rip', () => {
    const nav = createRipNav('rip');
    assert.equal(nav.previous(), 'cd');
    nav.update(run(), ...PLAYING);
    assert.equal(nav.view(), 'rip');
    nav.leave();
    assert.equal(nav.view(), 'cd');
    const none = createRipNav('rip');
    none.update(null, ...PLAYING);
    assert.equal(none.view(), 'cd');
});

test('the placeholder can be left, and becoming the real rip is not a new one', () => {
    const nav = createRipNav('cd');
    nav.update(run('pending'), ...IDLE);
    nav.leave();
    nav.update(run('real'), ...IDLE);
    assert.equal(nav.view(), 'cd');
});

test('VIEW: with a track it cycles through RIP, without it alternates with idle', () => {
    const seen = [];
    const nav = createRipNav('cd', v => seen.push(v));
    nav.update(run(), ...PLAYING);
    assert.deepEqual([1, 2, 3, 4, 5, 6].map(() => nav.cycle()), ['art', 'lyrics', 'viz', 'rip', 'cd', 'art']);
    assert.ok(!seen.includes('rip'));
    nav.update(run(), ...IDLE); // left before, so stays
    assert.equal(nav.view(), 'art');
    assert.deepEqual([nav.cycle(), nav.cycle(), nav.cycle()], ['rip', 'idle', 'rip']);
    nav.toggle();
    assert.equal(nav.view(), 'art');
    nav.toggle();
    assert.equal(nav.view(), 'rip');
});

test('after leaving, the RIP CD key rests and then needs two taps', () => {
    let now = 1000;
    let started = 0;
    const key = createRipKey({
        control: () => ({ available: true }), running: () => false, start: () => started++, open: () => {},
        message: () => {}, changed: () => {}, clock: () => now, setTimer: () => 1, clearTimer: () => {},
    });
    key.rest();
    now += 300;
    key.tap();
    assert.equal(key.armed(), false);
    now += 400;
    key.tap();
    assert.equal(key.armed(), true);
    assert.equal(started, 0);
});
