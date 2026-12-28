import test from 'node:test';
import assert from 'node:assert/strict';
import { parseMetadata, selectPlayer, createHistory, friendlyLabel, createWatcher } from '../lib/players.js';
import { record } from './helpers.js';

test('metadata with microseconds, newlines and missing or odd fields', () => {
    const [a, b] = parseMetadata(record({ position: '2500000', length: '200000000', title: 'two\nlines | here', number: '3' }) +
        record({ instance: 'x', position: 'abc', length: '-5', number: 'seven', status: 'Weird' }));
    assert.equal(a.positionMs, 2500);
    assert.equal(a.durationMs, 200000);
    assert.equal(a.title, 'two lines | here');
    assert.equal(a.number, 3);
    assert.deepEqual([b.positionMs, b.durationMs, b.number, b.status, b.title], [0, 0, null, 'stopped', '']);
    assert.deepEqual(parseMetadata('garbage\n\x1eshort\x1d'), []);
    assert.deepEqual(parseMetadata(record({ instance: 'playerctld', name: 'playerctld' })), []);
});

test('selection order', () => {
    const p = (id, status, startedAt = 0, activeAt = 0) => ({ id, status, startedAt, activeAt });
    const list = [p('a', 'playing', 5), p('b', 'playing', 9), p('c', 'paused', 0, 50)];
    assert.equal(selectPlayer(list, null).id, 'b');
    assert.equal(selectPlayer(list, 'c').id, 'c');
    assert.equal(selectPlayer(list, 'gone').id, 'b');
    assert.equal(selectPlayer([p('a', 'paused', 0, 1), p('c', 'paused', 0, 2)], null).id, 'c');
    assert.equal(selectPlayer([p('s', 'stopped', 0, 9), p('a', 'paused', 0, 1)], null).id, 'a');
    assert.equal(selectPlayer([], null), null);
});

test('history: the player that most recently started wins', () => {
    const update = createHistory();
    const p = (id, status) => ({ id, status });
    update([p('a', 'playing'), p('b', 'paused')], 100);
    assert.equal(selectPlayer(update([p('a', 'playing'), p('b', 'playing')], 200)).id, 'b');
    assert.equal(selectPlayer(update([p('a', 'playing'), p('b', 'paused')], 300)).id, 'a');
});

test('labels', () => {
    assert.equal(friendlyLabel('vlc'), 'VLC');
    assert.equal(friendlyLabel('some_player.instance2'), 'SOME PLAYER');
    assert.equal(friendlyLabel('constructor'), 'CONSTRUCTOR');
});

test('polls never overlap; no players is an empty list', async () => {
    let active = 0;
    let most = 0;
    let calls = 0;
    const seen = [];
    const watcher = createWatcher({
        exec: async () => {
            calls++;
            most = Math.max(most, ++active);
            await new Promise(r => setTimeout(r, 5));
            active--;
            return { ok: false, stdout: '', stderr: 'No players found' };
        },
        onPlayers: list => seen.push(list),
    });
    await Promise.all([watcher.poll(), watcher.poll(), watcher.poll()]);
    await new Promise(r => setTimeout(r, 30));
    assert.equal(most, 1);
    assert.equal(calls, 2);
    assert.deepEqual(seen, [[], []]);
    watcher.stop();
});
