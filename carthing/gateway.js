// The one request install.js needs from bridgething's gateway: "show this webapp".
// The frame format and message shape follow bridgething's push script
// (packages/create-bridgething/template/scripts/push.ts), MIT License,
// Copyright (c) 2026 Joey Eamigh, https://github.com/JoeyEamigh/bridgething
import { randomBytes } from 'node:crypto';

export const GATEWAY_PORT = 8892;
const HEADER = 16;
const MAGIC = 0xDEAD;
const VERSION = 2;

/** MessagePack, only as much as the request needs: maps, strings and byte arrays. */
export function encode(value) {
    if (typeof value === 'string') {
        const s = Buffer.from(value);
        const head = s.length < 32 ? Buffer.from([0xa0 | s.length]) : Buffer.from([0xd9, s.length]);
        return Buffer.concat([head, s]);
    }
    if (value instanceof Uint8Array)
        return Buffer.concat([Buffer.from([0xc4, value.length]), value]);
    const entries = Object.entries(value);
    return Buffer.concat([Buffer.from([0x80 | entries.length]), ...entries.flatMap(([k, v]) => [encode(k), encode(v)])]);
}

export function decode(buffer) {
    let at = 0;
    const take = n => {
        if (at + n > buffer.length)
            throw new Error('short message');
        const part = buffer.subarray(at, at + n);
        at += n;
        return part;
    };
    const uint = n => n === 8 ? Number(take(8).readBigUInt64BE()) : take(n).readUIntBE(0, n);
    const map = n => {
        const out = {};
        for (let i = 0; i < n; i++) {
            const key = next();
            out[key] = next();
        }
        return out;
    };
    const list = n => Array.from({ length: n }, () => next());
    const text = n => take(n).toString('utf8');
    function next() {
        const t = take(1)[0];
        if (t < 0x80) return t;
        if (t < 0x90) return map(t & 15);
        if (t < 0xa0) return list(t & 15);
        if (t < 0xc0) return text(t & 31);
        if (t >= 0xe0) return t - 256;
        switch (t) {
        case 0xc0: return null;
        case 0xc2: return false;
        case 0xc3: return true;
        case 0xc4: case 0xc5: case 0xc6: return take(uint(1 << (t - 0xc4)));
        case 0xca: return take(4).readFloatBE();
        case 0xcb: return take(8).readDoubleBE();
        case 0xcc: case 0xcd: case 0xce: case 0xcf: return uint(1 << (t - 0xcc));
        case 0xd0: return take(1).readInt8();
        case 0xd1: return take(2).readInt16BE();
        case 0xd2: return take(4).readInt32BE();
        case 0xd3: return Number(take(8).readBigInt64BE());
        case 0xd9: case 0xda: case 0xdb: return text(uint(1 << (t - 0xd9)));
        case 0xdc: return list(uint(2));
        case 0xdd: return list(uint(4));
        case 0xde: return map(uint(2));
        case 0xdf: return map(uint(4));
        default: throw new Error(`unknown message type ${t}`);
        }
    }
    return next();
}

export function frame(message) {
    const body = encode(message);
    const header = Buffer.alloc(HEADER);
    header.writeUInt16BE(MAGIC, 0);
    header.writeUInt8(VERSION, 2);
    header.writeBigUInt64BE(BigInt(body.length), 8);
    return Buffer.concat([header, body]);
}

/** Whole messages at the start of buffer, and what is left over. */
export function unframe(buffer) {
    const messages = [];
    while (buffer.length >= HEADER) {
        if (buffer.readUInt16BE(0) !== MAGIC || buffer[2] !== VERSION || buffer[3] !== 0 || buffer[4] !== 0)
            throw new Error('unexpected data from the gateway');
        const length = Number(buffer.readBigUInt64BE(8));
        if (length > 1 << 20)
            throw new Error('gateway message too large');
        if (buffer.length < HEADER + length)
            break;
        messages.push(decode(buffer.subarray(HEADER, HEADER + length)));
        buffer = buffer.subarray(HEADER + length);
    }
    return { messages, rest: buffer };
}

export const uuidBytes = id => Buffer.from(id.replace(/-/g, ''), 'hex');

/** Ask the device to show the webapp. Resolves true; rejects with the reason. */
export function switchTo(address, id, { WebSocket = globalThis.WebSocket, timeout = 15000 } = {}) {
    return new Promise((ok, fail) => {
        const ws = new WebSocket(`ws://${address}:${GATEWAY_PORT}/`);
        ws.binaryType = 'arraybuffer';
        const requestId = randomBytes(16);
        let held = Buffer.alloc(0);
        let sent = false;
        let finished = false;
        const done = error => {
            if (finished)
                return;
            finished = true;
            clearTimeout(timer);
            ws.close();
            if (error)
                fail(new Error(error));
            else
                ok(true);
        };
        const timer = setTimeout(() => done('the gateway did not answer'), timeout);
        ws.addEventListener('open', () => {
            sent = true;
            ws.send(frame({ id: requestId, meta: { kind: 'request' },
                data: { type: 'webapp', data: { event: 'switchTo', data: { id: uuidBytes(id) } } } }));
        });
        ws.addEventListener('message', event => {
            try {
                const out = unframe(Buffer.concat([held, Buffer.from(event.data)]));
                held = out.rest;
                for (const m of out.messages) {
                    const answered = m.meta?.kind === 'response' && m.meta.data?.requestId;
                    if (!answered || !Buffer.from(answered).equals(requestId))
                        continue;
                    const reply = m.data?.data;
                    done(reply?.event === 'switched' ? '' :
                        `the device refused: ${reply?.event === 'webappError' ? reply.data?.type : 'unexpected answer'}`);
                }
            } catch (e) {
                done(e.message);
            }
        });
        // The daemon may drop the connection while it reloads its screen.
        ws.addEventListener('close', () => done(sent ? '' : 'could not reach the gateway'));
        ws.addEventListener('error', () => done('could not reach the gateway'));
    });
}
