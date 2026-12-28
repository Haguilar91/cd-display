// Cover art: http(s) URLs and file:// paths that came from a player or the Cover Art Archive.
import { Buffer } from 'node:buffer';
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';
import net from 'node:net';
import { open, constants } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

export const MAX_BYTES = 8 * 1024 * 1024;

const blocked = new net.BlockList();
for (const [addr, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
    ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
    ['224.0.0.0', 4], ['240.0.0.0', 4]])
    blocked.addSubnet(addr, bits, 'ipv4');
for (const [addr, bits] of [['::', 96], ['64:ff9b::', 96], ['fc00::', 7], ['fe80::', 10],
    ['fec0::', 10], ['ff00::', 8], ['2002::', 16]])
    blocked.addSubnet(addr, bits, 'ipv6');

export function isPrivateAddress(address) {
    const family = net.isIP(address);
    if (!family)
        return true;
    return blocked.check(address, family === 6 ? 'ipv6' : 'ipv4');
}

/** Throws unless the URL is a plain http(s) URL that is not obviously local. */
export function checkUrl(url) {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:')
        throw new Error('not http');
    if (u.username || u.password)
        throw new Error('credentials in URL');
    const host = u.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
    if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local'))
        throw new Error('local host');
    if (net.isIP(host) && isPrivateAddress(host))
        throw new Error('private address');
    return u;
}

/** dns.lookup replacement that refuses private results, so the checked address is the used one. */
export function guardedLookup(lookup = dns.lookup) {
    return (hostname, options, callback) => {
        lookup(hostname, { ...options, all: true }, (err, addresses) => {
            if (err)
                return callback(err);
            if (!addresses.length || addresses.some(a => isPrivateAddress(a.address)))
                return callback(new Error('private address'));
            if (options.all)
                return callback(null, addresses);
            return callback(null, addresses[0].address, addresses[0].family);
        });
    };
}

/** One GET without following redirects. */
function httpGet(u, { signal, lookup }) {
    return new Promise((resolve, reject) => {
        const mod = u.protocol === 'https:' ? https : http;
        const req = mod.get(u, { signal, lookup, agent: false, headers: { 'User-Agent': 'cd-display/1.0' } },
            res => resolve({ status: res.statusCode, headers: res.headers, body: res }));
        req.on('error', reject);
    });
}

/** Image type from the first bytes, or null. */
export function sniffImage(buf) {
    if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff)
        return 'image/jpeg';
    if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
        return 'image/png';
    const head = buf.subarray(0, 12).toString('latin1');
    if (head.startsWith('GIF87a') || head.startsWith('GIF89a'))
        return 'image/gif';
    if (head.startsWith('RIFF') && head.slice(8) === 'WEBP')
        return 'image/webp';
    return null;
}

export function createArtLoader({ get = httpGet, lookup = guardedLookup(), timeout = 10000, limit = 8 } = {}) {
    const cache = new Map();

    async function fromHttp(url) {
        const signal = AbortSignal.timeout(timeout);
        let next = url;
        for (let hop = 0; hop < 6; hop++) {
            const u = checkUrl(next); // checked again after every redirect
            const res = await get(u, { signal, lookup });
            const done = () => res.body && res.body.destroy && res.body.destroy();
            if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.location) {
                done();
                next = new URL(res.headers.location, u).href;
                continue;
            }
            const type = String(res.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
            if (res.status !== 200 || !type.startsWith('image/') || type.includes('svg') ||
                Number(res.headers['content-length'] || 0) > MAX_BYTES) {
                done();
                throw new Error(`refused art response (${res.status} ${type})`);
            }
            const chunks = [];
            let size = 0;
            for await (const chunk of res.body) {
                size += chunk.length;
                if (size > MAX_BYTES) {
                    done();
                    throw new Error('art too large');
                }
                chunks.push(chunk);
            }
            return Buffer.concat(chunks);
        }
        throw new Error('too many redirects');
    }

    async function fromFile(url) {
        const path = fileURLToPath(url); // rejects remote hosts
        // O_NONBLOCK: a FIFO must not hang the open.
        const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
        try {
            const info = await handle.stat();
            if (!info.isFile() || info.size > MAX_BYTES)
                throw new Error('not a small regular file');
            const buf = Buffer.alloc(info.size);
            let done = 0;
            while (done < buf.length) {
                const { bytesRead } = await handle.read(buf, done, buf.length - done, done);
                if (!bytesRead)
                    break;
                done += bytesRead;
            }
            return buf.subarray(0, done);
        } finally {
            await handle.close();
        }
    }

    /** Resolves to {body, type} or null. */
    return async function load(url) {
        if (cache.has(url)) {
            const hit = cache.get(url);
            cache.delete(url);
            cache.set(url, hit);
            return hit;
        }
        try {
            let body;
            if (/^https?:/i.test(url))
                body = await fromHttp(url);
            else if (/^file:/i.test(url))
                body = await fromFile(url);
            else
                return null;
            const type = sniffImage(body);
            if (!type)
                return null;
            const result = { body, type };
            cache.set(url, result);
            while (cache.size > limit)
                cache.delete(cache.keys().next().value);
            return result;
        } catch (e) {
            console.error(`art: ${e.message}`);
            return null;
        }
    };
}
