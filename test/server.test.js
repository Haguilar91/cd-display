import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createServer, validateCommand, staticPath, allowedHost, allowedOrigin, parseArgs } from '../server.js';

const commands = [];
const app = {
    subscribe: () => () => {},
    state: () => ({ sources: [{ id: 'vlc' }] }),
    art: () => null,
    command: async c => { commands.push(c); return true; },
};

function request(port, { method = 'GET', path = '/', headers = {}, body } = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, method, path, headers }, res => {
            let text = '';
            res.on('data', d => {
                text += d;
                if (path === '/events' && text.includes('event: state'))
                    req.destroy(), resolve({ status: res.statusCode, headers: res.headers, text });
            });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
        });
        req.on('error', reject);
        req.end(body);
    });
}

test('command validation', () => {
    assert.deepEqual(validateCommand({ action: 'volume', delta: 0.05 }), { action: 'volume', delta: 0.05 });
    assert.deepEqual(validateCommand({ action: 'source' }), { action: 'source' });
    assert.deepEqual(validateCommand({ action: 'source', id: 'vlc' }), { action: 'source', id: 'vlc' });
    for (const bad of [null, [], 'next', {}, { action: 'seek' }, { action: 'seek', positionMs: -1, trackId: 'a' }, { action: 'seek', positionMs: '5', trackId: 'a' },
        { action: 'seek', positionMs: 5 }, { action: 'seek', positionMs: 5, trackId: '' }, { action: 'stop', x: 1 },
        { action: 'volume' }, { action: 'volume', delta: '1' },
        { action: 'next', extra: 1 }, { action: 'source', id: 5 }, { action: '__proto__' }])
        assert.equal(validateCommand(bad), null);
});

test('Host and Origin rules', () => {
    assert.ok(allowedHost('localhost:8790', 8790) && allowedHost('127.0.0.1:8790', 8790));
    for (const host of ['evil.example:8790', 'localhost', 'localhost:1', undefined])
        assert.ok(!allowedHost(host, 8790));
    assert.ok(allowedOrigin(undefined, 8790) && allowedOrigin('http://localhost:8790', 8790));
    for (const origin of ['null', 'https://evil.example', 'http://localhost:3000', ''])
        assert.ok(!allowedOrigin(origin, 8790));
});

test('no path traversal', () => {
    assert.ok(staticPath('/').endsWith('/public/index.html'));
    for (const p of ['/../server.js', '/%2e%2e/server.js', '/%2e%2e%2fserver.js', '/..%5cserver.js',
        '//etc/hosts.js/../../x.js', '/a%00.js', '/%zz', '/package.json', '/public'])
        assert.equal(staticPath(p), null, p);
});

test('options', () => {
    assert.deepEqual(parseArgs([]), { port: 8790, lyrics: true, offline: false });
    assert.deepEqual(parseArgs(['--port', '9000', '--no-lyrics']), { port: 9000, lyrics: false, offline: false });
    assert.equal(parseArgs(['--offline']).offline, true);
    assert.throws(() => parseArgs(['--port', 'x']));
    assert.throws(() => parseArgs(['--host=0.0.0.0']));
});

test('HTTP behaviour', async t => {
    const server = createServer({ app });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    t.after(() => { server.closeAllConnections(); server.close(); });
    const { port } = server.address();
    const host = `127.0.0.1:${port}`;
    const post = (body, headers = {}) => request(port, { method: 'POST', path: '/command', body,
        headers: { host, 'content-type': 'application/json', ...headers } });

    const page = await request(port, { headers: { host } });
    assert.equal(page.status, 200);
    assert.match(page.headers['content-type'], /^text\/html/);
    assert.equal(page.headers['cache-control'], 'no-store');
    assert.equal(page.headers['x-content-type-options'], 'nosniff');
    assert.match(page.headers['content-security-policy'], /default-src 'self'/);
    assert.equal((await request(port, { headers: { host: 'evil.example' } })).status, 403);
    assert.equal((await request(port, { path: '/art', headers: { host } })).status, 404);
    const ping = await request(port, { path: '/ping', headers: { host, origin: 'http://127.0.0.1:8891' } });
    assert.equal(ping.status, 204);
    assert.equal(ping.headers['access-control-allow-origin'], 'http://127.0.0.1:8891');
    assert.equal((await request(port, { path: '/ping', headers: { host: 'evil.example' } })).status, 403);
    assert.equal(page.headers['access-control-allow-origin'], undefined);
    const font = await request(port, { path: '/fonts/roboto-condensed-regular.woff2', headers: { host } });
    assert.equal(font.status, 200);
    assert.equal(font.headers['content-type'], 'font/woff2');
    assert.match((await request(port, { path: '/events', headers: { host } })).text, /event: state/);

    assert.equal((await post('{"action":"next"}')).status, 200);
    assert.equal((await post('{"action":"next"}', { origin: `http://${host}` })).status, 200);
    assert.equal((await post('{"action":"next"}', { origin: 'null' })).status, 403);
    assert.equal((await post('{"action":"next"}', { origin: 'https://evil.example' })).status, 403);
    assert.equal((await post('{"action":"next"}', { 'content-type': 'text/plain' })).status, 415);
    assert.equal((await post('{"action":"reboot"}')).status, 400);
    assert.equal((await post('not json')).status, 400);
    assert.equal((await post('{"action":"source","id":"other"}')).status, 400);
    assert.equal((await post(JSON.stringify({ action: 'next', pad: 'x'.repeat(2000) }))).status, 413);
    assert.equal(commands.length, 2);
});
