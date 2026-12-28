import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRipControl, hasAudioTracks } from '../lib/ripcontrol.js';
import { createApp } from '../lib/app.js';
import { createServer, validateCommand } from '../server.js';
import { ARM_MS, createRipKey, ripAnswer, ripRefusal } from '../public/ripkey.js';

const ok = stdout => ({ ok: true, stdout, stderr: '' });
const fail = stderr => ({ ok: false, stdout: '', stderr });

async function rig(t, answers = {}) {
    const root = await mkdtemp(join(tmpdir(), 'ripc-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    await Promise.all(['sda', 'sr1'].map(n => mkdir(join(root, n))));
    await writeFile(join(root, 'metadata.json'), '{}');
    const calls = [];
    const state = { now: 1000, busy: false,
        props: ok('b false\ns "builtin"\n'),
        udev: ok('ID_CDROM_MEDIA=1\nID_CDROM_MEDIA_TRACK_COUNT_AUDIO=12\n'),
        call: ok('s "started"\n'), ...answers };
    const control = createRipControl({
        sysDir: root, installedPaths: [join(root, 'metadata.json')], clock: () => state.now, busy: () => state.busy,
        exec: async (cmd, args) => {
            calls.push([cmd, ...args].join(' '));
            if (cmd === 'udevadm')
                return state.udev;
            return args.includes('call') ? state.call : state.props;
        },
    });
    return { control, calls, state, root };
}

test('available with the extension, an audio disc and no rip', async t => {
    const r = await rig(t);
    await r.control.update();
    assert.deepEqual(r.control.state(), { available: true, reason: '', disc: true, installed: true, ripper: 'builtin' });
    assert.deepEqual(r.calls, [
        'busctl --user --auto-start=no --timeout=4 get-property local.CdMode /local/CdMode local.CdMode1 Ripping Ripper',
        'udevadm info --query=property --name=/dev/sr1',
    ]);
    r.state.now += 4000;
    await r.control.update();
    assert.equal(r.calls.length, 2); // at most every five seconds
    assert.equal(hasAudioTracks('ID_CDROM_MEDIA_TRACK_COUNT_AUDIO=0\n'), false);
});

test('reasons: no extension, no disc, busy; the drive is not asked while ripping', async t => {
    const gone = await rig(t, { props: fail('The name is not provided') });
    await gone.control.update();
    assert.deepEqual([gone.control.state().reason, gone.control.state().installed], ['no-extension', true]);
    const empty = await rig(t, { udev: ok('ID_CDROM=1\n') });
    await empty.control.update();
    assert.equal(empty.control.state().reason, 'no-disc');
    for (const answers of [{ busy: true }, { props: ok('b true\ns "builtin"\n') }]) {
        const r = await rig(t, answers);
        await r.control.update();
        assert.equal(r.control.state().reason, 'busy');
        assert.ok(r.calls.every(c => c.startsWith('busctl')));
    }
});

test('start passes on the answer and copes with failures and time outs', async t => {
    const r = await rig(t);
    for (const word of ['started', 'opened', 'busy', 'no-disc', 'not-configured', 'failed']) {
        r.state.call = ok(`s "${word}"\n`);
        assert.equal((await r.control.start()).result, word);
    }
    assert.equal(r.calls[0], 'busctl --user --auto-start=no --timeout=4 call local.CdMode /local/CdMode local.CdMode1 RipDisc');
    r.state.call = fail('Call failed: Connection timed out');
    assert.equal((await r.control.start()).result, 'failed');
    r.state.call = fail('Call failed: The name is not activatable... ServiceUnknown');
    assert.equal((await r.control.start()).result, 'no-extension');
    r.state.call = ok('s "rm -rf"\n');
    assert.equal((await r.control.start()).result, 'failed');
    r.state.busy = true;
    const before = r.calls.length;
    assert.equal((await r.control.start()).result, 'busy');
    assert.equal(r.calls.length, before);
});

test('rip over HTTP takes no other fields and returns the result', async t => {
    assert.deepEqual(validateCommand({ action: 'rip' }), { action: 'rip' });
    assert.equal(validateCommand({ action: 'rip', device: '/dev/sr0' }), null);
    const r = await rig(t);
    const app = createApp({ exec: async () => ok(''), lyricsEnabled: false, ripControl: r.control });
    await app.tick();
    assert.equal(app.state().ripControl.available, true);
    const server = createServer({ app });
    await new Promise(done => server.listen(0, '127.0.0.1', done));
    t.after(() => server.close());
    const url = `http://127.0.0.1:${server.address().port}/command`;
    const post = (body, headers = {}) => fetch(url,
        { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    assert.equal((await post({ action: 'rip' }, { Origin: 'http://example.com' })).status, 403);
    assert.equal((await post({ action: 'rip', command: 'x' })).status, 400);
    assert.ok(r.calls.every(c => !c.includes(' call ')));
    const res = await post({ action: 'rip' });
    assert.deepEqual(await res.json(), { ok: true, result: 'started', ripper: 'builtin' });
});

function keyRig(control = { available: true, reason: '' }) {
    const log = [];
    const timers = [];
    const state = { now: 0, running: false, control };
    const key = createRipKey({
        control: () => state.control, running: () => state.running,
        start: () => log.push('start'), open: () => log.push('open'), message: m => log.push(m), changed: () => {},
        clock: () => state.now, setTimer: (fn, ms) => timers.push({ fn, ms }) - 1,
        clearTimer: id => { timers[id].fn = null; },
    });
    return { key, log, timers, state };
}

test('two taps start a rip; a bounce does not count', () => {
    const r = keyRig();
    r.key.tap();
    assert.equal(r.key.armed(), true);
    r.state.now = 100;
    r.key.tap();
    assert.deepEqual(r.log, []);
    r.state.now = 900;
    r.key.tap();
    assert.deepEqual([r.log, r.key.armed()], [['start'], false]);
});

test('the first tap expires after four seconds and can be disarmed', () => {
    const r = keyRig();
    r.key.tap();
    assert.equal(r.timers[0].ms, ARM_MS);
    r.timers[0].fn();
    assert.equal(r.key.armed(), false);
    r.state.now = 5000;
    r.key.tap();
    r.key.disarm();
    assert.equal(r.timers[1].fn, null);
    r.state.now = 6000;
    r.key.tap();
    assert.deepEqual(r.log, []); // that was a first tap again
});

test('while ripping one tap opens the status; refusals are explained', () => {
    const running = keyRig();
    running.state.running = true;
    running.key.tap();
    assert.deepEqual(running.log, ['open']);
    const dim = keyRig({ available: false, reason: 'no-extension', installed: true });
    dim.key.tap();
    dim.key.tap();
    assert.deepEqual(dim.log, ['LOG OUT AND BACK IN TO ENABLE', 'LOG OUT AND BACK IN TO ENABLE']);
    assert.equal(ripRefusal('no-extension', { installed: false }), 'CD MODE NOT INSTALLED');
    assert.deepEqual(['busy', 'no-disc', 'not-configured', 'failed', 'started'].map(result => ripAnswer({ result })),
        ['ALREADY RIPPING', 'NO AUDIO CD', 'SET UP RIPPER IN CD MODE', 'COULD NOT START', '']);
    assert.equal(ripAnswer({ result: 'opened', ripper: 'laser' }), 'OPENED LASER');
});
