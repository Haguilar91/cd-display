// CD Display service: local web page plus player state and controls.
import http from 'node:http';
import { readFile, realpath } from 'node:fs/promises';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './lib/app.js';
import { createWatcher } from './lib/players.js';
import { exec } from './lib/exec.js';
import { createRip } from './lib/rip.js';
import { createRipControl } from './lib/ripcontrol.js';
import { createArtLoader } from './lib/art.js';
import { rateLimited } from './lib/musicbrainz.js';
import { createAudioCapture, FRAME_BYTES } from './lib/audio.js';

const PUBLIC = join(dirname(fileURLToPath(import.meta.url)), 'public');
const TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.woff2': 'font/woff2',
};
const HEADERS = {
    'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; object-src 'none'; " +
        "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
};

// The visualizer page alone may compile code (MilkDrop presets use new Function).
// It gets no network access at all; the main page hands it the audio.
const VIZ_CSP = "default-src 'none'; script-src 'self' 'unsafe-eval'; style-src 'self'; img-src data:; " +
    "base-uri 'none'; form-action 'none'; frame-ancestors 'self'";

// The Car Thing's loader page (bridgething serves webapps there) may ask whether we are here.
const DEVICE_ORIGIN = 'http://127.0.0.1:8891';

export const allowedHost = (host, port) => host === `localhost:${port}` || host === `127.0.0.1:${port}`;

/** No Origin (not a browser) is fine; "null" and foreign origins are not. */
export const allowedOrigin = (origin, port) => origin === undefined ||
    origin === `http://localhost:${port}` || origin === `http://127.0.0.1:${port}`;

/** A page on another site must not be able to start the capture. */
export const allowedSite = site => site === undefined || site === 'same-origin' || site === 'none';

/** Send an audio frame unless this client is falling behind. */
export function writeFrame(res, frame) {
    if (res.writableLength > FRAME_BYTES * 3)
        return false;
    res.write(frame);
    return true;
}

/** File under public/ for a request path, or null. */
export function staticPath(pathname, root = PUBLIC) {
    let p;
    try {
        p = decodeURIComponent(pathname);
    } catch {
        return null;
    }
    if (p.includes('\0') || p.includes('\\') || p.split('/').includes('..'))
        return null;
    const file = resolve(root, `.${p === '/' ? '/index.html' : p}`);
    return file.startsWith(root + sep) && TYPES[extname(file)] ? file : null;
}

/** Returns the clean command, or null if the body is not an allowed command. */
export function validateCommand(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body))
        return null;
    const keys = Object.keys(body).filter(k => k !== 'action');
    switch (body.action) {
    case 'rip':
    case 'playpause':
    case 'stop':
    case 'next':
    case 'previous':
    case 'back':
        return keys.length ? null : { action: body.action };
    case 'volume':
        return keys.length === 1 && Number.isFinite(body.delta) ? { action: 'volume', delta: body.delta } : null;
    case 'seek':
        return keys.length === 2 && Number.isFinite(body.positionMs) && body.positionMs >= 0 &&
            typeof body.trackId === 'string' && body.trackId
            ? { action: 'seek', positionMs: body.positionMs, trackId: body.trackId } : null;
    case 'source':
        if (!keys.length)
            return { action: 'source' };
        return keys.length === 1 && typeof body.id === 'string' && body.id ? { action: 'source', id: body.id } : null;
    default:
        return null;
    }
}

function send(res, status, body = '', type = 'text/plain; charset=utf-8', extra = {}) {
    res.writeHead(status, { ...HEADERS, 'Content-Type': type, ...extra });
    res.end(body);
}

function readBody(req, limit) {
    return new Promise((ok, fail) => {
        const chunks = [];
        let size = 0;
        req.on('data', chunk => {
            size += chunk.length;
            if (size > limit)
                fail(Object.assign(new Error('too large'), { status: 413 }));
            else
                chunks.push(chunk);
        });
        req.on('end', () => ok(Buffer.concat(chunks).toString('utf8')));
        req.on('error', fail);
    });
}

export function createServer({ app, audio = null, root = PUBLIC, heartbeat = 5000 }) {
    const streams = new Set();
    const write = (res, event, data) => {
        // A client that stopped reading is dropped rather than buffered for ever.
        if (res.writableLength > 1024 * 1024)
            res.destroy();
        else
            res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    const unsubscribe = app.subscribe((event, data) => {
        for (const res of streams)
            write(res, event, data);
    });
    const beat = setInterval(() => {
        for (const res of streams) {
            res.write(': beat\n');
            write(res, 'ping', {});
        }
    }, heartbeat);
    beat.unref();

    async function handle(req, res) {
        const port = req.socket.localPort;
        if (!allowedHost(req.headers.host, port))
            return send(res, 403, 'forbidden');
        const { pathname } = new URL(req.url, 'http://localhost');

        if (req.method === 'POST' && pathname === '/command') {
            if (!allowedOrigin(req.headers.origin, port))
                return send(res, 403, 'forbidden');
            if (String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase() !== 'application/json')
                return send(res, 415, 'json only');
            let cmd;
            try {
                cmd = validateCommand(JSON.parse(await readBody(req, 1024)));
            } catch (e) {
                return send(res, e.status || 400, 'bad request', undefined, { Connection: 'close' });
            }
            if (!cmd)
                return send(res, 400, 'bad command');
            if (cmd.id !== undefined && !app.state().sources.some(s => s.id === cmd.id))
                return send(res, 400, 'unknown source');
            if (cmd.action === 'seek') {
                const { track } = app.state();
                if (!track || track.id !== cmd.trackId)
                    return send(res, 409, JSON.stringify({ ok: false }), 'application/json');
                if (cmd.positionMs > track.durationMs)
                    return send(res, 400, 'bad position');
            }
            if (cmd.action === 'rip') {
                const answer = app.startRip ? await app.startRip() : null;
                if (!answer)
                    return send(res, 409, JSON.stringify({ ok: false }), 'application/json');
                const started = answer.result === 'started' || answer.result === 'opened';
                return send(res, 200, JSON.stringify({ ok: started, ...answer }), 'application/json');
            }
            const ok = await app.command(cmd);
            return send(res, ok ? 200 : 409, JSON.stringify({ ok }), 'application/json');
        }
        if (req.method !== 'GET')
            return send(res, 405, 'method not allowed');

        if (pathname === '/ping') {
            // Says nothing but "running", and only that one origin may read it.
            res.writeHead(204, { ...HEADERS, 'Access-Control-Allow-Origin': DEVICE_ORIGIN, Vary: 'Origin' });
            return res.end();
        }
        if (pathname === '/events') {
            res.writeHead(200, { ...HEADERS, 'Content-Type': 'text/event-stream; charset=utf-8' });
            res.write('retry: 2000\n\n');
            write(res, 'state', app.state());
            streams.add(res);
            res.on('close', () => streams.delete(res));
            return undefined;
        }
        if (pathname === '/audio' && audio) {
            if (!allowedOrigin(req.headers.origin, port) || !allowedSite(req.headers['sec-fetch-site']))
                return send(res, 403, 'forbidden');
            res.writeHead(200, { ...HEADERS, 'Content-Type': 'application/octet-stream' });
            res.flushHeaders();
            const unsubscribe = audio.subscribe(frame => writeFrame(res, frame));
            res.on('close', unsubscribe);
            return undefined;
        }
        if (pathname === '/art') {
            const art = app.art();
            return art ? send(res, 200, art.body, art.type) : send(res, 404, 'no art');
        }
        if (pathname === '/rip-art') {
            const art = app.ripArt && app.ripArt();
            return art ? send(res, 200, art.body, art.type) : send(res, 404, 'no art');
        }
        const file = staticPath(pathname, root);
        if (file) {
            try {
                if ((await realpath(file)).startsWith(await realpath(root) + sep))
                    return send(res, 200, await readFile(file), TYPES[extname(file)],
                        file === resolve(root, 'viz.html') ? { 'Content-Security-Policy': VIZ_CSP } : {});
            } catch {
                // not there
            }
        }
        return send(res, 404, 'not found');
    }

    const server = http.createServer((req, res) => {
        handle(req, res).catch(e => {
            console.error(`server: ${e.message}`);
            if (!res.headersSent)
                send(res, 500, 'error');
            else
                res.destroy();
        });
    });
    server.on('close', () => {
        clearInterval(beat);
        unsubscribe();
    });
    return server;
}

export function parseArgs(argv) {
    const options = { port: 8790, lyrics: true, offline: false };
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--no-lyrics') {
            options.lyrics = false;
        } else if (argv[i] === '--offline') {
            options.offline = true;
        } else if (argv[i] === '--port' || argv[i].startsWith('--port=')) {
            const port = Number(argv[i] === '--port' ? argv[++i] : argv[i].slice(7));
            if (!Number.isInteger(port) || port < 1 || port > 65535)
                throw new Error('--port needs a number from 1 to 65535');
            options.port = port;
        } else {
            throw new Error(`unknown option ${argv[i]}`);
        }
    }
    return options;
}

function main() {
    let options;
    try {
        options = parseArgs(process.argv.slice(2));
    } catch (e) {
        console.error(`${e.message}\nUsage: node server.js [--port N] [--no-lyrics] [--offline]`);
        process.exit(2);
    }
    const musicbrainzFetch = rateLimited(globalThis.fetch); // one limit for both users of it
    const rip = createRip({ exec, online: !options.offline, fetch: musicbrainzFetch, loadArt: createArtLoader() });
    const ripControl = createRipControl({ exec, busy: rip.busy });
    const app = createApp({ exec, rip, ripControl, musicbrainzFetch, lyricsEnabled: options.lyrics, online: !options.offline });
    const watcher = createWatcher({
        exec,
        onPlayers: (players, at) => app.setPlayers(players, at),
        onTick: () => app.tick(),
    });
    const audio = createAudioCapture({ exec });
    const server = createServer({ app, audio });
    process.on('exit', () => audio.stop());
    server.on('error', e => {
        console.error(`server: ${e.message}`);
        process.exit(1);
    });
    server.listen(options.port, '127.0.0.1', () => {
        watcher.start();
        console.log(`CD Display on http://localhost:${options.port}/${options.offline ? ' (offline)' : options.lyrics ? '' : ' (lyrics off)'}`);
    });
    // Commands should be reflected quickly.
    server.on('request', req => {
        if (req.method === 'POST')
            watcher.poke(250);
    });
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
        process.on(signal, () => {
            audio.stop();
            watcher.stop();
            process.exit(0);
        });
    }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
    main();
