import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, mkdir } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Readable } from 'node:stream';
import { createArtLoader, checkUrl, isPrivateAddress, guardedLookup, sniffImage, MAX_BYTES } from '../lib/art.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
const reply = (status, headers, body = PNG) => ({ status, headers, body: Readable.from([body]) });

test('private and local hosts are refused', () => {
    for (const a of ['127.0.0.1', '10.1.2.3', '192.168.0.1', '172.20.0.1', '169.254.1.1', '0.0.0.0', '100.100.0.1',
        '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:192.168.1.1'])
        assert.ok(isPrivateAddress(a), a);
    assert.ok(!isPrivateAddress('93.184.216.34') && !isPrivateAddress('2606:2800:220:1::1'));
    for (const url of ['http://localhost/a', 'http://127.1/a', 'http://2130706433/', 'http://[::1]/',
        'http://printer.local/', 'ftp://example.com/', 'http://user:pw@example.com/'])
        assert.throws(() => checkUrl(url), url);
    assert.equal(checkUrl('https://example.com/x.jpg').hostname, 'example.com');
});

test('a name resolving to a private address is refused', (t, done) => {
    const lookup = guardedLookup((host, options, cb) => cb(null, [{ address: '192.168.1.1', family: 4 }]));
    lookup('rebind.example', {}, err => {
        assert.match(err.message, /private/);
        done();
    });
});

test('http art: images only, redirects checked, size capped', async () => {
    const load = responses => {
        const asked = [];
        const loader = createArtLoader({ get: async u => { asked.push(u.href); return responses.shift(); } });
        return loader('https://example.com/a').then(result => ({ result, asked }));
    };
    assert.equal((await load([reply(200, { 'content-type': 'image/png' })])).result.type, 'image/png');
    const moved = await load([reply(302, { location: 'https://images.example.org/b' }), reply(200, { 'content-type': 'image/png' })]);
    assert.equal(moved.asked.length, 2);
    const inward = await load([reply(302, { location: 'http://127.0.0.1:8790/art' }), reply(200, { 'content-type': 'image/png' })]);
    assert.equal(inward.result, null);
    assert.equal(inward.asked.length, 1);
    assert.equal((await load([reply(200, { 'content-type': 'image/svg+xml' }, Buffer.from('<svg/>'))])).result, null);
    assert.equal((await load([reply(200, { 'content-type': 'text/html' })])).result, null);
    assert.equal((await load([reply(200, { 'content-type': 'image/png' }, Buffer.from('<html>'))])).result, null);
    const huge = Buffer.concat([PNG, Buffer.alloc(MAX_BYTES)]);
    assert.equal((await load([reply(200, { 'content-type': 'image/png' }, huge)])).result, null);
});

test('file art: regular image files only', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'cd-display-test-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, 'a b.png'), PNG);
    await writeFile(join(dir, 'secret.png'), 'not an image');
    await mkdir(join(dir, 'folder'));
    execFileSync('mkfifo', [join(dir, 'pipe')]);
    const load = createArtLoader();
    const url = name => pathToFileURL(join(dir, name)).href;
    assert.equal((await load(url('a b.png'))).type, 'image/png');
    for (const bad of [url('secret.png'), url('folder'), url('pipe'), url('missing'), 'file://otherhost/x.png',
        'file:///dev/zero', 'data:image/png;base64,AAAA', 'garbage'])
        assert.equal(await load(bad), null, bad);
    assert.equal(sniffImage(Buffer.from('RIFF0000WEBP')), 'image/webp');
});
