import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { createAudioCapture, resolveMonitor, isMonitorName, packFrame, attachedSource, FRAME_BYTES } from '../lib/audio.js';
import { createServer, writeFrame, allowedSite } from '../server.js';

const wait = (ms = 20) => new Promise(r => setTimeout(r, ms));

function fakeSystem() {
    const sys = { sink: 'out', attached: 'out.monitor', spawned: [], killed: 0 };
    sys.exec = async (cmd, args) => {
        const ok = stdout => ({ ok: true, stdout, stderr: '' });
        if (args[0] === 'get-default-sink')
            return ok(`${sys.sink}\n`);
        if (args.includes('source-outputs')) {
            const child = sys.spawned[sys.spawned.length - 1];
            return ok(JSON.stringify([{ source: sys.attached === 'mic' ? 3 : sys.attached === 'other.monitor' ? 2 : 1,
                properties: { 'application.process.id': String(child?.pid) } }]));
        }
        return ok('1\tout.monitor\tx\n2\tother.monitor\tx\n3\tmic\tx\n');
    };
    sys.spawn = (cmd, args) => {
        const child = Object.assign(new EventEmitter(), {
            cmd, args, pid: 100 + sys.spawned.length, stdout: new EventEmitter(),
            kill() { sys.killed++; },
        });
        sys.spawned.push(child);
        return child;
    };
    return sys;
}
const capture = (sys, extra = {}) => createAudioCapture({ exec: sys.exec, spawn: sys.spawn, frameMs: 5,
    checkMs: 15, settleMs: 2, graceMs: 30, log: () => {}, ...extra });
const loud = Buffer.alloc(FRAME_BYTES * 2);
for (let i = 0; i < loud.length; i += 2)
    loud.writeInt16LE(0x4000, i);

test('only a monitor of the default output is ever used', async () => {
    assert.ok(isMonitorName('alsa_output.x.monitor'));
    for (const bad of ['alsa_input.mic', '.monitor', '--x.monitor', 'a b.monitor', 'x.monitor\n', undefined])
        assert.ok(!isMonitorName(bad), String(bad));
    const answer = (sink, sources) => resolveMonitor(async (cmd, args) =>
        ({ ok: true, stdout: args[0] === 'get-default-sink' ? sink : sources }));
    assert.equal(await answer('out\n', '1\tout.monitor\tx\n'), 'out.monitor');
    assert.equal(await answer('out\n', '1\tmic\tx\n'), null);
    assert.equal(await answer('', '1\t.monitor\tx\n'), null);
    assert.equal(await resolveMonitor(async () => ({ ok: false, stdout: '' })), null);
    assert.equal(await attachedSource(async () => ({ ok: true, stdout: 'not json' }), 1), null);
});

test('nothing is captured without a monitor', async () => {
    const sys = fakeSystem();
    sys.sink = 'missing';
    const audio = capture(sys);
    audio.subscribe(() => {});
    await wait();
    assert.equal(sys.spawned.length, 0);
    audio.stop();
});

test('one capture for all viewers, stopped after the last leaves', async () => {
    const sys = fakeSystem();
    const audio = capture(sys);
    const heard = [];
    const first = audio.subscribe(f => heard.push(f));
    const second = audio.subscribe(() => {});
    await wait();
    assert.equal(sys.spawned.length, 1);
    assert.equal(sys.spawned[0].cmd, 'parec');
    assert.ok(sys.spawned[0].args.includes('--device=out.monitor'));
    sys.spawned[0].stdout.emit('data', loud);
    await wait(10);
    assert.equal(heard[heard.length - 1][0], 128 + 64);
    first();
    first();
    await wait(50);
    assert.equal(audio.capturing, true);
    second();
    assert.equal(audio.capturing, true); // grace period
    await wait(60);
    assert.equal(audio.capturing, false);
    assert.equal(sys.killed, 1);
    audio.stop();
});

test('samples from a microphone are never passed on', async () => {
    const sys = fakeSystem();
    sys.attached = 'mic';
    const audio = capture(sys, { checkMs: 1000 });
    const heard = [];
    audio.subscribe(f => heard.push(f));
    await wait(1);
    sys.spawned[0]?.stdout.emit('data', loud);
    await wait(30);
    assert.ok(sys.killed >= 1);
    assert.ok(heard.every(frame => frame.every(v => v === 128)));
    audio.stop();
});

test('capture follows the default output', async () => {
    const sys = fakeSystem();
    const audio = capture(sys);
    audio.subscribe(() => {});
    await wait();
    sys.sink = 'other';
    sys.attached = 'other.monitor';
    await wait(50);
    assert.equal(sys.spawned.length, 2);
    assert.ok(sys.spawned[1].args.includes('--device=other.monitor'));
    audio.stop();
});

test('frame packing: newest samples, two 8-bit channels, 128 is silence', () => {
    assert.ok(packFrame(Buffer.alloc(0)).every(v => v === 128));
    const pcm = Buffer.alloc(8 + 3);
    pcm.writeInt16LE(32767, 0);
    pcm.writeInt16LE(-32768, 2);
    pcm.writeInt16LE(256, 4);
    pcm.writeInt16LE(-256, 6);
    const frame = packFrame(pcm);
    assert.equal(frame.length, 2048);
    assert.deepEqual([frame[1022], frame[1023], frame[2046], frame[2047], frame[0]], [255, 129, 0, 127, 128]);
});

test('a slow client loses frames instead of piling them up', () => {
    let written = 0;
    const res = { writableLength: 0, write: () => written++ };
    assert.equal(writeFrame(res, Buffer.alloc(FRAME_BYTES)), true);
    res.writableLength = FRAME_BYTES * 4;
    assert.equal(writeFrame(res, Buffer.alloc(FRAME_BYTES)), false);
    assert.equal(written, 1);
});

test('/audio rules and the separate CSP of the visualizer page', async t => {
    let subscribers = 0;
    const audio = { subscribe: send => { subscribers++; send(Buffer.alloc(FRAME_BYTES, 128)); return () => subscribers--; } };
    const server = createServer({ app: { subscribe: () => () => {} }, audio });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    t.after(() => { server.closeAllConnections(); server.close(); });
    const { port } = server.address();
    const get = (path, headers = {}) => new Promise(resolve => {
        const req = http.get({ host: '127.0.0.1', port, path, headers }, res => {
            let size = 0;
            const done = () => { req.destroy(); resolve({ status: res.statusCode, headers: res.headers, size }); };
            res.on('data', d => { size += d.length; if (path === '/audio' && size >= FRAME_BYTES) done(); });
            res.on('end', done);
        });
    });

    const main = (await get('/')).headers['content-security-policy'];
    const viz = (await get('/viz.html')).headers['content-security-policy'];
    assert.doesNotMatch(main, /unsafe/);
    assert.match(main, /frame-ancestors 'none'/);
    assert.match(viz, /script-src 'self' 'unsafe-eval'/);
    assert.match(viz, /default-src 'none'.*frame-ancestors 'self'/);
    assert.doesNotMatch(viz, /connect-src|unsafe-inline/);
    assert.equal((await get('/viz.js')).headers['content-security-policy'], main);

    const stream = await get('/audio');
    assert.equal(stream.status, 200);
    assert.equal(stream.size, FRAME_BYTES);
    assert.equal(stream.headers['access-control-allow-origin'], undefined);
    await wait();
    assert.equal(subscribers, 0);
    assert.equal((await get('/audio', { host: 'evil.example' })).status, 403);
    assert.equal((await get('/audio', { origin: 'https://evil.example' })).status, 403);
    assert.equal((await get('/audio', { 'sec-fetch-site': 'cross-site' })).status, 403);
    assert.ok(allowedSite('same-origin') && allowedSite(undefined) && !allowedSite('same-site'));
});
