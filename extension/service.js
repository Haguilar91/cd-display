// Talks to the page on the Car Thing over bridgething's forward messages. Nothing is sent, and
// no player is watched, unless the page has said hello recently.
//
// Every message is JSON with v (protocol version) and, from the page, sid (the page's session):
//   page: hello{full}  cmd{id,command}  art{id,kind,version,i}  audio{on}  ack{seq}
//         lyrics{id,title,artist,album,durationS}
//   here: here{epoch}  problem{linux,missing}  state{seq,epoch,state}  lyrics{seq,trackId,state,lines}
//         position{seq,position}  rip{seq,rip}  result{id,ok,...}  found{id,state,lines}
// and binary audio and art chunks (audioChunk, artChunk). A message with a missing, extra or
// wrongly typed field is dropped. lyrics/found serves a page that shows the daemon's own player
// (macOS, Windows): title, artist and album are at most 200 characters, durationS at most a day
// (0: unknown); lookups are at least LYRICS_GAP_MS apart and only the newest waiting one is kept.
import { Buffer } from 'node:buffer';
import { runCommand, validateCommand } from '../lib/commands.js';

export const PROTOCOL = 1;
export const PRESENT_MS = 7000;       // the page says hello every 2 s
export const AUDIO_LEASE_MS = 3000;   // and renews the audio lease every second
export const AUDIO_FRAME_MS = 50;     // at most 20 frames a second
export const AUDIO_SAMPLES = 512;     // mono, unsigned 8 bit
export const AUDIO_WINDOW = 4;        // frames on the way at once; more are dropped
const ACK_TIMEOUT_MS = 1000;
export const CHUNK_BYTES = 8192;
export const ART_MAX_BYTES = 2 * 1024 * 1024;
const MAX_MESSAGE = 1024;
const MAX_LYRICS_MESSAGE = 4096;
export const LYRICS_GAP_MS = 1500;
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];

const isInt = (v, max = 0xffffffff) => Number.isInteger(v) && v >= 0 && v <= max;
const isText = (v, max = 200) => typeof v === 'string' && v.length > 0 && v.length <= max;

/** Exactly the known fields with the right types, or null. Commands are checked as POST /command is. */
export function validateMessage(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) || payload.v !== PROTOCOL || !isText(payload.sid, 40))
        return null;
    const has = (...names) => {
        const keys = Object.keys(payload);
        return keys.length === names.length + 3 && names.every(n => Object.prototype.hasOwnProperty.call(payload, n));
    };
    switch (payload.t) {
    case 'hello':
        return has('full') && typeof payload.full === 'boolean' ? payload : null;
    case 'cmd': {
        if (!has('id', 'command') || !isInt(payload.id))
            return null;
        const command = validateCommand(payload.command);
        return command ? { ...payload, command } : null;
    }
    case 'art':
        return has('id', 'kind', 'version', 'i') && isInt(payload.id) && isInt(payload.i, 0xffff) &&
            (payload.kind === 'art' || payload.kind === 'rip') && isText(payload.version, 64) ? payload : null;
    case 'audio':
        return has('on') && typeof payload.on === 'boolean' ? payload : null;
    case 'lyrics':
        return has('id', 'title', 'artist', 'album', 'durationS') && isInt(payload.id) && isInt(payload.durationS, 86400) &&
            [payload.title, payload.artist, payload.album].every(v => typeof v === 'string' && v.length <= 200) ? payload : null;
    case 'ack':
        return has('seq') && isInt(payload.seq) ? payload : null;
    default:
        return null;
    }
}

export function audioChunk(seq, samples) {
    const out = Buffer.alloc(6 + samples.length);
    out[0] = PROTOCOL;
    out[1] = 1;
    out.writeUInt32BE(seq, 2);
    out.set(samples, 6);
    return out;
}

/** [version, 2, u32 request, u16 index, u16 count, image type, bytes]; count 0: no such art. */
export function artChunk(request, index, art) {
    const usable = art && art.body.length <= ART_MAX_BYTES && IMAGE_TYPES.indexOf(art.type) >= 0;
    const count = usable ? Math.ceil(art.body.length / CHUNK_BYTES) : 0;
    const part = usable ? art.body.subarray(index * CHUNK_BYTES, (index + 1) * CHUNK_BYTES) : [];
    const out = Buffer.alloc(11 + part.length);
    out[0] = PROTOCOL;
    out[1] = 2;
    out.writeUInt32BE(request, 2);
    out.writeUInt16BE(index, 6);
    out.writeUInt16BE(count, 8);
    out[10] = usable ? IMAGE_TYPES.indexOf(art.type) : 0;
    out.set(part, 11);
    return out;
}

/** 1024 left and 1024 right samples down to 512 mono. */
export function toMono(frame) {
    const out = Buffer.alloc(AUDIO_SAMPLES);
    for (let i = 0; i < AUDIO_SAMPLES; i++)
        out[i] = (frame[2 * i] + frame[2 * i + 1] + frame[1024 + 2 * i] + frame[1025 + 2 * i] + 2) >> 2;
    return out;
}

const clip = (key, value) => typeof value === 'string' && value.length > 500 ? value.slice(0, 500) : value;
const trim = data => JSON.parse(JSON.stringify(data, clip));

/**
 * createRuntime() builds {app, watcher, audio} on first use; problem() says what is wrong with
 * this computer ({linux, missing}).
 */
export function createService({ host, createRuntime, problem, findLyrics = null, clock = Date.now, sweepMs = 500,
    epoch = `${clock().toString(36)}-${Math.floor(Math.random() * 1e6)}` }) {
    const devices = new Map();
    let runtime = null;
    let watching = false;
    let unsubscribe = null;
    let problemSent = '';
    let seq = 0;
    let wanted = null;      // the lyrics lookup waiting its turn
    let lookupTimer = null;
    let lookedUp = -Infinity;

    const sendJson = (id, message) => host.send(id, { encoding: 'json', data: { v: PROTOCOL, ...message } });
    const sendBytes = (id, bytes) => host.send(id, { encoding: 'binary', data: bytes.toString('base64') });
    const present = d => d.active && d.sid && clock() - d.helloAt <= PRESENT_MS;
    const toPresent = fn => {
        for (const [id, d] of devices) {
            if (present(d))
                fn(id, d);
        }
    };

    function record(id) {
        let d = devices.get(id);
        if (!d) {
            d = { active: true, sid: '', helloAt: 0, audio: null, lyrics: '' };
            devices.set(id, d);
        }
        return d;
    }

    function sendLyrics(id, d, state, force) {
        const lyrics = state.lyrics || { state: 'none', lines: [] };
        const body = {
            trackId: state.track ? state.track.id : '',
            state: lyrics.state,
            lines: (lyrics.lines || []).slice(0, 600).map(l => ({ ...l, text: String(l.text || '').slice(0, 200) })),
        };
        const key = JSON.stringify(body);
        if (!force && key === d.lyrics)
            return;
        d.lyrics = key;
        sendJson(id, { t: 'lyrics', seq: ++seq, ...body });
    }

    function sendState(id, d, state, force = false) {
        const { lyrics, ...rest } = state;
        sendLyrics(id, d, state, force);
        sendJson(id, { t: 'state', seq: ++seq, epoch, state: trim(rest) });
    }

    function sendProblem() {
        const p = problem();
        const key = JSON.stringify(p);
        if (key === problemSent)
            return;
        problemSent = key;
        toPresent(id => sendJson(id, { t: 'problem', ...p }));
    }

    function begin() {
        if (!runtime) {
            runtime = createRuntime();
            if (runtime) {
                unsubscribe = runtime.app.subscribe((event, data) => {
                    toPresent((id, d) => {
                        if (event === 'state')
                            sendState(id, d, data);
                        else if (event === 'position')
                            sendJson(id, { t: 'position', seq: ++seq, position: data });
                        else if (event === 'rip')
                            sendJson(id, { t: 'rip', seq: ++seq, rip: data });
                    });
                });
            }
        }
        if (runtime && !watching) {
            watching = true;
            runtime.watcher.start();
        }
    }

    function stopAudio(d) {
        if (!d.audio)
            return;
        d.audio.unsubscribe?.();
        d.audio = null;
    }

    function audio(id, d, on) {
        if (!on || !runtime)
            return stopAudio(d);
        if (d.audio) {
            d.audio.until = clock() + AUDIO_LEASE_MS;
            return undefined;
        }
        const a = { until: clock() + AUDIO_LEASE_MS, next: 0, seq: 0, waiting: new Map(), unsubscribe: null };
        d.audio = a;
        a.unsubscribe = runtime.audio.subscribe(frame => {
            const now = clock();
            if (now > a.until || !present(d))
                return stopAudio(d);
            // The capture ticks every 33 ms: keep an even average of one frame per 50 ms.
            if (now < a.next)
                return undefined;
            a.next = Math.max(a.next + AUDIO_FRAME_MS, now);
            for (const [n, at] of a.waiting) {
                if (now - at > ACK_TIMEOUT_MS)
                    a.waiting.delete(n);
            }
            // The link is behind: drop this frame rather than queue it.
            if (a.waiting.size >= AUDIO_WINDOW)
                return undefined;
            a.seq = (a.seq + 1) >>> 0;
            a.waiting.set(a.seq, now);
            return sendBytes(id, audioChunk(a.seq, toMono(frame)));
        });
        return undefined;
    }

    function hello(id, d, m) {
        const fresh = d.sid !== m.sid || !d.helloAt || clock() - d.helloAt > PRESENT_MS;
        if (d.sid !== m.sid)
            stopAudio(d);
        d.sid = m.sid;
        d.helloAt = clock();
        sendJson(id, { t: 'here', epoch });
        if (!fresh && !m.full)
            return;
        sendJson(id, { t: 'problem', ...problem() });
        problemSent = JSON.stringify(problem());
        begin();
        if (runtime) {
            sendState(id, d, runtime.app.state(), true);
            runtime.watcher.poke(50);
        }
    }

    async function command(id, m) {
        let answer = { ok: false };
        if (runtime) {
            const { body } = await runCommand(runtime.app, m.command);
            answer = typeof body === 'string' ? { ok: false } : body;
            runtime.watcher.poke(250);
        }
        sendJson(id, { t: 'result', id: m.id, ...answer });
    }

    function art(id, m) {
        const held = runtime && (m.kind === 'art' ? runtime.app.art() : runtime.app.ripArt());
        sendBytes(id, artChunk(m.id, m.i, held && held.version === m.version ? held : null));
    }

    function lookUp() {
        if (lookupTimer || !wanted)
            return;
        lookupTimer = setTimeout(async () => {
            const { id, m } = wanted;
            wanted = null;
            lookedUp = clock();
            let found = null;
            try {
                found = await findLyrics({ title: m.title, artist: m.artist, album: m.album, durationS: m.durationS });
            } catch (e) {
                host.log('warn', `lyrics: ${e.message}`);
            }
            const d = devices.get(id);
            if (d && present(d) && d.sid === m.sid) {
                sendJson(id, {
                    t: 'found', id: m.id, state: found ? found.state : 'none',
                    lines: (found?.lines || []).slice(0, 600).map(l => ({ ...l, text: String(l.text || '').slice(0, 200) })),
                });
            }
            lookupTimer = null;
            lookUp();
        }, Math.max(0, lookedUp + LYRICS_GAP_MS - clock()));
    }

    function idle() {
        if (watching && ![...devices.values()].some(present)) {
            watching = false;
            runtime.watcher.stop();
        }
    }

    const sweep = setInterval(() => {
        for (const d of devices.values()) {
            if (d.audio && (clock() > d.audio.until || !present(d)))
                stopAudio(d);
        }
        idle();
        if (watching)
            sendProblem();
    }, sweepMs);

    function drop(d) {
        stopAudio(d);
        d.sid = '';
        d.helloAt = 0;
        d.lyrics = '';
    }

    return {
        device(id, active) {
            const d = record(id);
            d.active = active;
            if (!active)
                drop(d);
            idle();
        },
        gone(id) {
            const d = devices.get(id);
            if (d)
                drop(d);
            devices.delete(id);
            idle();
        },
        message(id, wire) {
            const limit = wire.data?.t === 'lyrics' ? MAX_LYRICS_MESSAGE : MAX_MESSAGE;
            if (wire.encoding !== 'json' || JSON.stringify(wire.data ?? null).length > limit)
                return;
            const m = validateMessage(wire.data);
            if (!m)
                return;
            // A message from the page means our page is what the device shows.
            const d = record(id);
            d.active = true;
            if (m.t === 'hello')
                return hello(id, d, m);
            if (m.sid !== d.sid || !present(d))
                return;
            if (m.t === 'cmd')
                command(id, m).catch(e => host.log('error', `command: ${e.message}`));
            else if (m.t === 'art')
                art(id, m);
            else if (m.t === 'audio')
                audio(id, d, m.on);
            else if (m.t === 'lyrics' && findLyrics) {
                wanted = { id, m };
                lookUp();
            } else if (m.t === 'ack' && d.audio)
                d.audio.waiting.delete(m.seq);
        },
        stop() {
            clearInterval(sweep);
            clearTimeout(lookupTimer);
            wanted = null;
            for (const d of devices.values())
                stopAudio(d);
            unsubscribe?.();
            if (runtime) {
                runtime.watcher.stop();
                runtime.audio.stop();
            }
        },
    };
}
