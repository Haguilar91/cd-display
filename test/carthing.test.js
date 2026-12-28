import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { inflateRawSync } from 'node:zlib';
import { findDevice, inDeviceNetwork, KEY_CHANGED_HELP, knownHostsPath, prepareKnownHosts, sshOptions } from '../carthing/common.js';
import { decode, encode, frame, switchTo, unframe, uuidBytes } from '../carthing/gateway.js';
import { APP, folderName, main, receiveScript, removeScript } from '../carthing/install.js';
import { createLink, FORWARD, tunnelArgs } from '../carthing/link.js';

const manifest = JSON.parse(await readFile(join(APP, 'manifest.json'), 'utf8'));
const folder = manifest.id.replace(/-/g, '');

function fakeChild(onKill) {
    const child = new EventEmitter();
    child.stderr = new PassThrough();
    child.stdout = new PassThrough();
    child.stdin = new PassThrough();
    child.killed = [];
    child.kill = signal => {
        child.killed.push(signal);
        onKill?.(child, signal);
    };
    child.finish = (code, message = '') => {
        if (message)
            child.stderr.write(message);
        setImmediate(() => {
            child.emit('exit', code);
            child.emit('close', code);
        });
    };
    return child;
}

const settle = async () => {
    for (let i = 0; i < 6; i++)
        await new Promise(done => setImmediate(done));
};

function rig({ find = async () => '10.42.1.202', onKill = child => child.finish(null) } = {}) {
    const spawned = [];
    const timers = [];
    const logs = [];
    let now = 0;
    const link = createLink({
        find,
        knownHosts: '/state/known_hosts',
        log: line => logs.push(line),
        clock: () => now,
        spawn: (cmd, args) => {
            const child = fakeChild(onKill);
            spawned.push({ cmd, args, child });
            return child;
        },
        setTimer: (fn, ms) => {
            const timer = { fn, ms, live: true };
            timers.push(timer);
            return timer;
        },
        clearTimer: timer => { if (timer) timer.live = false; },
    });
    const fire = async ms => {
        const timer = timers.find(t => t.live && t.ms === ms);
        assert.ok(timer, `no ${ms} ms timer; have ${timers.filter(t => t.live).map(t => t.ms)}`);
        timer.live = false;
        timer.fn();
        await settle();
    };
    return { link, spawned, logs, fire, advance: ms => { now += ms; }, live: () => timers.filter(t => t.live).map(t => t.ms) };
}

test('only the Car Thing network is accepted', () => {
    assert.ok(inDeviceNetwork('10.42.1.202'));
    for (const bad of ['10.42.2.1', '10.42.10.1', '192.168.1.5', '127.0.0.1', '10.42.1.999', 'bridgething.local', '', null])
        assert.ok(!inDeviceNetwork(bad), String(bad));
});

test('the device is found by name, by override, or from the USB address', async () => {
    const none = () => ({});
    const answer = address => async () => [{ address, family: 4 }];
    const gone = async () => { throw new Error('ENOTFOUND'); };
    assert.equal(await findDevice({ env: {}, lookup: answer('10.42.1.202'), interfaces: none }), '10.42.1.202');
    // An mDNS answer from some other network is ignored, never contacted.
    assert.equal(await findDevice({ env: {}, lookup: answer('192.168.1.9'), interfaces: none }), null);
    await assert.rejects(findDevice({ env: { SUPERBIRD_HOST: 'other.local' }, lookup: answer('192.168.1.9'), interfaces: none }), /refusing/);
    assert.equal(await findDevice({ env: { SUPERBIRD_HOST: 'other.local' }, lookup: gone, interfaces: none }), null);
    const usb = () => ({ usb0: [{ family: 'IPv4', netmask: '255.255.255.248', address: '10.42.1.201' }] });
    assert.equal(await findDevice({ env: {}, lookup: gone, interfaces: usb }), '10.42.1.202');
    const lan = () => ({ eth0: [{ family: 'IPv4', netmask: '255.255.255.0', address: '10.42.1.201' }] });
    assert.equal(await findDevice({ env: {}, lookup: gone, interfaces: lan }), null);
});

test('ssh uses no user configuration, keys or forwarding, and our own known_hosts', () => {
    const args = sshOptions('/a b/known_hosts');
    assert.deepEqual(args.slice(0, 4), ['-F', '/dev/null', '-a', '-x']);
    for (const option of ['BatchMode=yes', 'ConnectTimeout=5', 'ServerAliveInterval=5', 'StrictHostKeyChecking=accept-new',
        'UserKnownHostsFile="/a b/known_hosts"', 'IdentityFile=none', 'IdentityAgent=none', 'PubkeyAuthentication=no',
        'ForwardAgent=no', 'ForwardX11=no'])
        assert.ok(args.includes(option), option);
    const tunnel = tunnelArgs('10.42.1.202', '/k');
    assert.equal(FORWARD, '127.0.0.1:8790:127.0.0.1:8790');
    assert.deepEqual(tunnel.slice(-7), ['-N', '-T', '-o', 'ExitOnForwardFailure=yes', '-R', FORWARD, 'root@10.42.1.202']);
    assert.equal(knownHostsPath({ XDG_STATE_HOME: '/s' }), '/s/cd-display/known_hosts');
});

test('--forget-key removes only our known_hosts', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cdd-'));
    const path = join(dir, 'cd-display', 'known_hosts');
    await prepareKnownHosts(path);
    await writeFile(path, 'key');
    await prepareKnownHosts(path);
    assert.equal(await readFile(path, 'utf8'), 'key');
    await prepareKnownHosts(path, { forget: true });
    await assert.rejects(stat(path));
    await rm(dir, { recursive: true });
});

test('the link waits for the device, reconnects with backoff and stops cleanly', async () => {
    let address = null;
    const r = rig({ find: async () => address });
    const done = r.link.run();
    await settle();
    assert.equal(r.spawned.length, 0);
    await r.fire(2000);
    address = '10.42.1.202';
    await r.fire(2000);
    assert.equal(r.spawned.length, 1);
    assert.equal(r.spawned[0].cmd, 'ssh');
    assert.deepEqual(r.spawned[0].args, tunnelArgs(address, '/state/known_hosts'));
    await r.fire(6000);
    assert.match(r.logs.at(-1), /link up/);
    for (const wait of [1000, 2000, 4000, 8000, 10000, 10000]) {
        r.spawned.at(-1).child.finish(255, 'Connection refused\n');
        await settle();
        await r.fire(wait);
    }
    // After a connection that held, the wait starts again from the bottom.
    r.advance(60000);
    r.spawned.at(-1).child.finish(255, 'Timeout, server not responding.\n');
    await settle();
    await r.fire(1000);
    const last = r.spawned.at(-1).child;
    await r.link.stop();
    assert.deepEqual(last.killed, ['SIGTERM']);
    assert.equal(await done, 'stopped');
    assert.equal(r.spawned.length, 8);
    assert.deepEqual(r.live(), []);
});

test('an ssh that ignores SIGTERM is killed; stopping while waiting spawns nothing', async () => {
    const stubborn = rig({ onKill: (child, signal) => { if (signal === 'SIGKILL') child.finish(null); } });
    const done = stubborn.link.run();
    await settle();
    const stopping = stubborn.link.stop();
    await stubborn.fire(3000);
    await stopping;
    await done;
    assert.deepEqual(stubborn.spawned[0].child.killed, ['SIGTERM', 'SIGKILL']);

    const idle = rig({ find: async () => null });
    const waiting = idle.link.run();
    await settle();
    await idle.link.stop();
    assert.equal(await waiting, 'stopped');
    assert.equal(idle.spawned.length, 0);
});

test('a changed host key ends the link with a clear message', async () => {
    const r = rig();
    const done = r.link.run();
    await settle();
    r.spawned[0].child.finish(255, '@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @\nHost key verification failed.\n');
    assert.equal(await done, 'key-changed');
    assert.equal(r.spawned.length, 1);
    assert.match(KEY_CHANGED_HELP, /--forget-key/);
});

function installer({ sshCode = 0, sshError = '', find = async () => '10.42.1.202', show } = {}) {
    const spawned = [];
    const logs = [];
    const shown = [];
    const deps = {
        knownHosts: join(tmpdir(), `cdd-test-${process.pid}`, 'known_hosts'),
        log: line => logs.push(line),
        find,
        show: show || (async (...args) => shown.push(args)),
        spawn: (cmd, args) => {
            const child = fakeChild();
            spawned.push({ cmd, args, child });
            if (cmd === 'tar')
                setImmediate(() => { child.stdout.end('archive'); child.finish(0); });
            else
                child.finish(sshCode, sshError);
            return child;
        },
    };
    return { spawned, logs, shown, run: argv => main(argv, deps) };
}

test('install stages the folder, swaps it in and opens the app', async () => {
    const i = installer();
    assert.equal(await i.run([]), 0);
    const [ssh, tar] = i.spawned;
    assert.equal(ssh.cmd, 'ssh');
    assert.equal(ssh.args.at(-2), 'root@10.42.1.202');
    assert.equal(ssh.args.at(-1), receiveScript(folder));
    assert.equal(tar.cmd, 'tar');
    assert.deepEqual(tar.args.slice(-3), ['-C', APP, '.']);
    assert.deepEqual(i.shown, [['10.42.1.202', manifest.id]]);
});

test('the remote scripts touch nothing but our own folder', () => {
    assert.match(folder, /^[0-9a-f]{32}$/);
    assert.throws(() => folderName('../x; rm -rf /'));
    const root = '/var/bridgething/webapps';
    assert.equal(removeScript(folder), `rm -rf ${root}/${folder} ${root}/.push.${folder} ${root}/.old.${folder}`);
    const script = receiveScript(folder);
    assert.ok(script.startsWith(`set -e; cd ${root}; `));
    for (const command of script.split(/; (?:then |fi)?/).filter(c => /^(rm|mv) /.test(c)))
        for (const word of command.split(' ').slice(1).filter(w => !w.startsWith('-')))
            assert.ok(word.endsWith(folder), command);
});

test('the receive script works on a real folder and leaves the others alone', async () => {
    const { execFileSync } = await import('node:child_process');
    const dir = await mkdtemp(join(tmpdir(), 'cdd-'));
    const root = join(dir, 'webapps');
    execFileSync('mkdir', ['-p', join(root, 'other'), join(root, folder)]);
    await writeFile(join(root, folder, 'stale'), 'x');
    const archive = execFileSync('tar', ['-czf', '-', '-C', APP, '.']);
    execFileSync('sh', ['-c', receiveScript(folder).replace('/var/bridgething/webapps', root)], { input: archive });
    assert.deepEqual((await readdir(root)).sort(), [folder, 'other'].sort());
    assert.deepEqual((await readdir(join(root, folder))).sort(), (await readdir(APP)).sort());
    await rm(dir, { recursive: true });
});

test('failures, a missing device, removal and dry runs', async () => {
    const failed = installer({ sshCode: 255, sshError: 'Connection refused\n' });
    await assert.rejects(failed.run([]), /ssh failed \(255\): Connection refused/);
    assert.equal(failed.shown.length, 0);
    const rekeyed = installer({ sshCode: 255, sshError: 'Host key verification failed.\n' });
    await assert.rejects(rekeyed.run([]), /--forget-key/);

    const absent = installer({ find: async () => null });
    assert.equal(await absent.run([]), 1);
    assert.equal(absent.spawned.length, 0);

    const remove = installer();
    assert.equal(await remove.run(['--remove']), 0);
    assert.equal(remove.spawned.length, 1);
    assert.equal(remove.spawned[0].args.at(-1), removeScript(folder));

    for (const argv of [['--dry-run'], ['--remove', '--dry-run']]) {
        const dry = installer({ find: async () => assert.fail('looked for the device') });
        assert.equal(await dry.run(argv), 0);
        assert.equal(dry.spawned.length, 0);
        assert.match(dry.logs.join('\n'), /root@<car-thing>/);
    }
    assert.equal(await installer().run(['--zip', '--remove']), 2);

    const unshown = installer({ show: async () => { throw new Error('no answer'); } });
    assert.equal(await unshown.run([]), 0);
    assert.match(unshown.logs.at(-1), /launcher/);
});

function unzip(buffer) {
    const end = buffer.length - 22;
    assert.equal(buffer.readUInt32LE(end), 0x06054b50);
    const files = {};
    let at = buffer.readUInt32LE(end + 16);
    for (let i = 0; i < buffer.readUInt16LE(end + 10); i++) {
        assert.equal(buffer.readUInt32LE(at), 0x02014b50);
        const size = buffer.readUInt32LE(at + 20);
        const nameLength = buffer.readUInt16LE(at + 28);
        const local = buffer.readUInt32LE(at + 42);
        const name = buffer.toString('utf8', at + 46, at + 46 + nameLength);
        const start = local + 30 + nameLength;
        files[name] = inflateRawSync(buffer.subarray(start, start + size));
        at += 46 + nameLength;
    }
    return files;
}

test('--zip writes the bundle with the manifest at the root', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cdd-'));
    const out = join(dir, 'app.zip');
    const i = installer();
    assert.equal(await i.run(['--zip', out]), 0);
    assert.equal(i.spawned.length, 0);
    const files = unzip(await readFile(out));
    assert.deepEqual(Object.keys(files).sort(), ['icon.svg', 'index.html', 'loader.js', 'manifest.json', 'style.css']);
    for (const [name, data] of Object.entries(files))
        assert.deepEqual(data, await readFile(join(APP, name)), name);
    // A second opinion on the format from the system's own unzip.
    const { execFileSync } = await import('node:child_process');
    execFileSync('python3', ['-I', '-c', 'import sys,zipfile; sys.exit(1 if zipfile.ZipFile(sys.argv[1]).testzip() else 0)', out]);
    await rm(dir, { recursive: true });
});

test('the manifest asks for nothing and has a version 7 uuid', () => {
    assert.match(manifest.id, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(manifest.name, 'CD Display');
    assert.deepEqual(manifest.permissions, []);
});

test('the gateway message has bridgething\'s frame and shape', () => {
    const id = uuidBytes(manifest.id);
    const message = { id, meta: { kind: 'request' }, data: { type: 'webapp', data: { event: 'switchTo', data: { id } } } };
    const bytes = frame(message);
    assert.deepEqual([...bytes.subarray(0, 8)], [0xde, 0xad, 2, 0, 0, 0, 0, 0]);
    assert.equal(Number(bytes.readBigUInt64BE(8)), bytes.length - 16);
    const { messages, rest } = unframe(Buffer.concat([bytes, bytes.subarray(0, 5)]));
    assert.deepEqual(messages, [message]);
    assert.equal(rest.length, 5);
    assert.deepEqual(decode(encode('x'.repeat(40))), 'x'.repeat(40));
    assert.deepEqual(decode(Buffer.from([0x92, 0xcd, 1, 0, 0xc0])), [256, null]);
    assert.throws(() => unframe(Buffer.alloc(16, 1)));
});

test('switchTo matches its own answer and reports refusals', async () => {
    const socket = reply => class extends EventTarget {
        constructor(url) {
            super();
            assert.equal(url, 'ws://10.42.1.202:8892/');
            setImmediate(() => this.dispatchEvent(new Event('open')));
        }

        send(bytes) {
            const [asked] = unframe(Buffer.from(bytes)).messages;
            const answer = frame({ id: asked.id, meta: { kind: 'response', data: { requestId: asked.id } },
                data: { type: 'webapp', data: reply } });
            const event = new Event('message');
            event.data = answer;
            setImmediate(() => this.dispatchEvent(event));
        }

        close() {}
    };
    assert.equal(await switchTo('10.42.1.202', manifest.id, { WebSocket: socket({ event: 'switched' }) }), true);
    await assert.rejects(switchTo('10.42.1.202', manifest.id,
        { WebSocket: socket({ event: 'webappError', data: { type: 'webappNotFound' } }) }), /webappNotFound/);
});

test('no symbol characters in the page: marks are drawn as SVG', async () => {
    const root = new URL('../public/', import.meta.url);
    for (const name of await readdir(root)) {
        if (!/\.(html|css|js)$/.test(name))
            continue;
        const text = (await readFile(new URL(name, root), 'utf8'))
            .replace(/&#x([0-9a-f]+);/gi, (m, n) => String.fromCodePoint(parseInt(n, 16)))
            .replace(/&#(\d+);/g, (m, n) => String.fromCodePoint(Number(n)));
        assert.deepEqual(text.match(/(?![\x00-\x7f])\p{S}/gu), null, name);
    }
});
