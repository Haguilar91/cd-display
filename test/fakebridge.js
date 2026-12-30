// Stand-ins for the store version's test: the daemon (page files and websocket), the desktop
// app's extension host, and the programs the extension runs. Nothing real is touched.
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, extname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { deflateSync, crc32 } from 'node:zlib';
import { bundleFiles } from '../store/build.js';
import { fakeDaemon } from './fakedaemon.js';
import { record } from './helpers.js';

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2',
    '.svg': 'image/svg+xml', '.json': 'application/json' };

/** A noisy PNG, so that it is large enough to need several chunks. */
export function png(size = 96) {
    const chunk = (type, data) => {
        const head = Buffer.alloc(4);
        head.writeUInt32BE(data.length);
        const body = Buffer.concat([Buffer.from(type), data]);
        const sum = Buffer.alloc(4);
        sum.writeUInt32BE(crc32(body));
        return Buffer.concat([head, body, sum]);
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(size, 0);
    ihdr.writeUInt32BE(size, 4);
    ihdr.set([8, 2, 0, 0, 0], 8);
    let seed = 7;
    const raw = Buffer.alloc(size * (size * 3 + 1));
    for (let i = 0; i < raw.length; i++)
        raw[i] = i % (size * 3 + 1) ? (seed = (seed * 75 + 74) % 65537) & 255 : 0;
    return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr),
        chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const SCRIPTS = {
    playerctl: dir => `case "$*" in
*--follow*) exec sleep 120;;
*metadata*) echo poll >> ${dir}/polls; cat ${dir}/player;;
*) echo "$*" >> ${dir}/commands;;
esac`,
    wpctl: dir => `case "$1" in get-volume) echo "Volume: 0.50";; *) echo "volume $*" >> ${dir}/commands;; esac`,
    pactl: dir => `case "$*" in
get-default-sink) echo out;;
"list short sources") printf '5\\tout.monitor\\tx\\n';;
*) printf '[{"source":5,"properties":{"application.process.id":"%s"}}]' "$(cat ${dir}/parec.pid)";;
esac`,
    parec: dir => `[ "$1" = --version ] && exit 0
echo $$ > ${dir}/parec.pid
while :; do head -c 4096 /dev/urandom; sleep 0.02; done`,
    busctl: dir => `case "$*" in
*CanSeek*) echo "b true";;
*"get-property local.CdMode"*) [ -e ${dir}/cdmode ] || { echo "The name is not provided by any .service files" >&2; exit 1; }; printf 'b false\\ns "flac"\\n';;
*) exit 1;;
esac`,
    udevadm: () => 'exit 0',
    cdparanoia: () => 'exit 0',
};
export const FAKE_PROGRAMS = Object.keys(SCRIPTS);

// Stands for Deno under Node, and for the two online services the page's data comes from.
const SHIM = `
import { Readable, Writable } from 'node:stream';
globalThis.Deno = {
    build: { os: process.env.FAKE_OS || 'linux' },
    stdin: { readable: Readable.toWeb(process.stdin) },
    stdout: { writable: Writable.toWeb(process.stdout) },
    uid: () => process.getuid(),
    exit: code => process.exit(code),
};
globalThis.fetch = async url => {
    const body = String(url).startsWith('https://lrclib.net/')
        ? { syncedLyrics: '[00:01.00]first test line\\n[00:30.00]second test line', plainLyrics: 'first test line', duration: 200 }
        : {};
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
};
`;

/** The bundle, as installed, plus fake programs; without: leave these programs out. */
export async function workspace({ without = [] } = {}) {
    const dir = await mkdtemp(join(tmpdir(), 'cdd-store-'));
    const app = join(dir, 'app');   // on the device: everything
    const host = join(dir, 'host'); // on the computer: the desktop app unpacks extension/ only
    for (const { name, data } of await bundleFiles()) {
        for (const root of name.startsWith('extension/') ? [app, host] : [app]) {
            await mkdir(dirname(join(root, name)), { recursive: true });
            await writeFile(join(root, name), data);
        }
    }
    await writeFile(join(host, 'package.json'), '{"type":"module"}'); // Node needs telling; Deno does not
    await writeFile(join(dir, 'shim.mjs'), SHIM);
    const bin = join(dir, 'bin');
    await mkdir(bin);
    for (const [name, script] of Object.entries(SCRIPTS)) {
        if (without.includes(name))
            continue;
        await writeFile(join(bin, name), `#!/bin/sh\n${script(dir)}\n`);
        await chmod(join(bin, name), 0o755);
    }
    for (const tool of ['sh', 'cat', 'head', 'sleep'])
        await symlink(`/usr/bin/${tool}`, join(bin, tool));
    await writeFile(join(dir, 'cover.png'), png());
    await writeFile(join(dir, 'commands'), '');
    await writeFile(join(dir, 'polls'), '');
    const player = (fields = {}) => writeFile(join(dir, 'player'), record({
        instance: 'vlc', status: 'Playing', position: '2000000', trackid: '/t/1', length: '200000000',
        title: 'Test Song', artist: 'Test Band', album: 'Test Album', number: '3',
        art: pathToFileURL(join(dir, 'cover.png')).href, url: 'file:///music/test.flac', ...fields,
    }));
    await player();
    return {
        dir, app, host, bin, player,
        read: name => readFile(join(dir, name), 'utf8'),
        cdMode: () => writeFile(join(dir, 'cdmode'), ''),
        remove: () => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
    };
}

function wsFrame(text) {
    const data = Buffer.from(text);
    const head = data.length < 126 ? Buffer.from([0x81, data.length])
        : data.length < 65536 ? Buffer.from([0x81, 126, data.length >> 8, data.length & 255])
            : Buffer.concat([Buffer.from([0x81, 127]), (b => (b.writeBigUInt64BE(BigInt(data.length)), b))(Buffer.alloc(8))]);
    return Buffer.concat([head, data]);
}

function wsReader(socket, onText) {
    let held = Buffer.alloc(0);
    socket.on('data', data => {
        held = Buffer.concat([held, data]);
        for (;;) {
            if (held.length < 2)
                return;
            let length = held[1] & 127;
            let at = 2;
            if (length === 126) {
                if (held.length < 4)
                    return;
                length = held.readUInt16BE(2);
                at = 4;
            } else if (length === 127) {
                if (held.length < 10)
                    return;
                length = Number(held.readBigUInt64BE(2));
                at = 10;
            }
            if (held.length < at + 4 + length)
                return;
            const mask = held.subarray(at, at + 4);
            const body = Buffer.from(held.subarray(at + 4, at + 4 + length));
            for (let i = 0; i < body.length; i++)
                body[i] ^= mask[i % 4];
            const opcode = held[0] & 15;
            held = held.subarray(at + 4 + length);
            if (opcode === 1)
                onText(body.toString());
            else if (opcode === 8)
                socket.end();
        }
    });
}

async function denoFlags(space) {
    const manifest = JSON.parse(await readFile(join(space.app, 'manifest.json'), 'utf8'));
    const kinds = {};
    for (const permission of manifest.extension.permissions) {
        const [, kind, scope] = /^(\w+):(.+)$/.exec(permission);
        if (kind === 'net')
            continue; // tests stay offline
        (kinds[kind] ??= []).push(scope.replace(/^~/, space.dir));
    }
    return Object.entries(kinds).map(([kind, scopes]) => `--allow-${kind}=${scopes.join(',')}`);
}

/** The daemon and the extension host in one. */
export async function fakeBridge(space, { profile = 'linux' } = {}) {
    const daemon = fakeDaemon(profile, { cover: png() });
    const DEVICE = 'car-thing';
    const pages = new Set();
    const bad = [];
    const logs = [];
    let child = null;
    let active = true;
    // The link from the computer to the device: bytes per second (0 = unlimited).
    const link = { rate: 0, free: 0, dropFromPage: false, sent: [] };

    function toPage(message) {
        // What the wireless link would carry: the payload itself, binary stays binary.
        const binary = message.encoding === 'binary';
        const bytes = binary ? Buffer.from(message.data, 'base64') : null;
        const size = (binary ? bytes.length : JSON.stringify(message.data).length) + 70;
        link.sent.push({ at: Date.now(), size, message, bytes });
        const text = JSON.stringify({ id: randomUUID(), meta: { kind: 'event' },
            data: { type: 'forward', data: binary ? { encoding: 'binary', data: Array.from(bytes) } : message } });
        const deliver = () => {
            if (active)
                pages.forEach(socket => socket.write(wsFrame(text)));
        };
        if (!link.rate)
            return deliver();
        const now = Date.now();
        link.free = Math.max(now, link.free) + size / link.rate * 1000;
        setTimeout(deliver, link.free - now);
    }

    const host = {
        write(message) {
            child?.stdin.write(`${JSON.stringify(message)}\n`);
        },
        fromPage(data) {
            host.write({ t: 'device.message', device: DEVICE, message: data });
        },
        /** With deno: the real thing under the manifest's permissions, as the desktop app runs it. */
        async start(env = {}, { deno } = {}) {
            const command = deno
                ? [deno, ['run', '--no-prompt', '--cached-only', ...await denoFlags(space), 'extension/desktop/main.js']]
                : [process.execPath, ['--import', pathToFileURL(join(space.dir, 'shim.mjs')).href, 'extension/desktop/main.js']];
            child = spawn(...command, {
                cwd: space.host,
                env: { PATH: space.bin, HOME: space.dir, XDG_RUNTIME_DIR: space.dir, DBUS_SESSION_BUS_ADDRESS: 'unix:path=/nonexistent', ...env },
                stdio: ['pipe', 'pipe', 'pipe'],
            });
            const mine = child;
            mine.stderr.on('data', d => logs.push(String(d)));
            createInterface({ input: mine.stdout }).on('line', line => {
                let m;
                try {
                    m = JSON.parse(line);
                } catch {
                    bad.push(line);
                    return;
                }
                if (m.t === 'device.send' && m.device === DEVICE)
                    toPage(m.message);
                else if (m.t === 'log')
                    logs.push(`${m.level}: ${m.message}`);
                else if (m.t !== 'ready')
                    bad.push(line);
            });
            host.write({ t: 'hello', api: 1, webapp: { id: 'x', name: 'CD Display', version: '0.2.0' }, dataDir: space.dir });
            host.write({ t: 'device.connected', device: DEVICE, name: 'Car Thing', config: {}, active });
        },
        /** The host's polite stop; resolves with the exit code. */
        async stop() {
            const mine = child;
            if (!mine || mine.exitCode !== null)
                return mine?.exitCode;
            const gone = once(mine, 'exit');
            host.write({ t: 'stop' });
            const hard = setTimeout(() => mine.kill('SIGKILL'), 5000);
            const [code] = await gone;
            clearTimeout(hard);
            child = null;
            return code;
        },
        setActive(on) {
            active = on;
            host.write({ t: 'device.active', device: DEVICE, active: on });
        },
    };

    const server = http.createServer(async (req, res) => {
        const name = new URL(req.url, 'http://x').pathname.slice(1) || 'index.html';
        if (name === 'away.html') {
            res.writeHead(200, { 'Content-Type': 'text/html' });
            return res.end('<p>another app</p>');
        }
        try {
            const data = await readFile(join(space.app, name));
            res.writeHead(200, { 'Content-Type': TYPES[extname(name)] || 'application/octet-stream' });
            res.end(data);
        } catch {
            res.writeHead(404).end();
        }
    });
    server.on('upgrade', (req, socket) => {
        const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
        socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
        pages.add(socket);
        const client = { send: text => socket.write(wsFrame(text)) };
        const gone = () => {
            pages.delete(socket);
            daemon.leave(client);
        };
        socket.on('close', gone);
        socket.on('error', gone);
        daemon.join(client);
        wsReader(socket, text => {
            const m = JSON.parse(text);
            if (m.data.type !== 'forward')
                return daemon.receive(client, m) || bad.push(text);
            // As the daemon reads it: a forward event from the active webapp.
            if (!/^[0-9a-f-]{36}$/.test(m.id) || m.meta.kind !== 'event')
                return bad.push(text);
            if (!link.dropFromPage)
                host.fromPage(m.data.data);
        });
    });
    await new Promise(done => server.listen(0, '127.0.0.1', done));

    return {
        host, link, bad, logs, daemon,
        url: `http://127.0.0.1:${server.address().port}/`,
        async close() {
            await host.stop();
            pages.forEach(socket => socket.destroy());
            server.closeAllConnections();
            server.close();
        },
    };
}

/** Headless Chromium, driven over the DevTools protocol. */
export async function browser() {
    const profile = await mkdtemp(join(tmpdir(), 'cdd-chromium-'));
    const child = spawn(process.env.CHROMIUM || 'chromium', ['--headless=new', '--remote-debugging-port=0',
        `--user-data-dir=${profile}`, '--window-size=800,480', '--no-first-run', '--enable-unsafe-swiftshader',
        '--use-angle=swiftshader', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
    const port = await new Promise((ok, fail) => {
        let text = '';
        child.stderr.on('data', d => {
            text += d;
            const m = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(text);
            if (m)
                ok(m[1]);
        });
        child.once('exit', () => fail(new Error('Chromium ended')));
    });
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const ws = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl);
    await once(ws, 'open');
    let next = 0;
    const waiting = new Map();
    const problems = [];
    ws.addEventListener('message', event => {
        const m = JSON.parse(event.data);
        if (m.id)
            waiting.get(m.id)?.(m.result);
        if (m.method === 'Runtime.exceptionThrown' || (m.method === 'Log.entryAdded' && /Content Security Policy/.test(m.params.entry.text)))
            problems.push(JSON.stringify(m.params).slice(0, 400));
    });
    const call = (method, params = {}) => new Promise(done => {
        waiting.set(++next, done);
        ws.send(JSON.stringify({ id: next, method, params }));
    });
    await call('Runtime.enable');
    await call('Log.enable');
    await call('Page.enable');
    return {
        problems,
        call,
        go: url => call('Page.navigate', { url }),
        run: async expression => (await call('Runtime.evaluate', { expression, returnByValue: true })).result?.value,
        async key(key) {
            await call('Input.dispatchKeyEvent', { type: 'keyDown', key });
            await call('Input.dispatchKeyEvent', { type: 'keyUp', key });
        },
        async click(selector, fraction = 0.5) {
            const box = JSON.parse((await call('Runtime.evaluate', { returnByValue: true,
                expression: `JSON.stringify(document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect())` })).result.value);
            const at = { x: box.x + box.width * fraction, y: box.y + box.height / 2, button: 'left', clickCount: 1 };
            await call('Input.dispatchMouseEvent', { type: 'mousePressed', ...at });
            await call('Input.dispatchMouseEvent', { type: 'mouseReleased', ...at });
        },
        async close() {
            ws.close();
            const gone = once(child, 'exit');
            child.kill();
            await gone;
            await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
        },
    };
}

export async function until(check, what, timeout = 20000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
        if (await Promise.resolve().then(check).catch(() => false))
            return;
        await new Promise(done => setTimeout(done, 100));
    }
    throw new Error(`timed out: ${what}`);
}
export const pause = ms => new Promise(done => setTimeout(done, ms));
