// The page's link to the desktop extension over bridgething's forward messages, used by the
// store version. The daemon's websocket is on the same address that serves the page.
import { createSimulator, FRAME } from './simulate.js';

const PROTOCOL = 1;
const HELLO_MS = 2000;
const SILENCE_MS = 6500;    // nothing heard for this long: the computer is not there
const REFRESH_MS = 30000;   // a full snapshot now and then, in case a message was dropped
const SLOW_FRAMES = 24;     // fewer than this in 3 s (8 a second) is too slow to follow music
const RETRY_AUDIO_MS = 30000;
const ART_WINDOW = 2;
const TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
export const WAITING = { title: 'CONNECT TO PC', text: 'OPEN BRIDGETHING ON YOUR PC' };

const uuid = () => crypto.randomUUID();

export function createForwardLink(daemon) {
    let lyricsId = 0;
    const lookups = new Map(); // lyrics id -> resolve
    let on = null;
    let sid = '';
    let epoch = '';
    let heard = 0;
    let refreshed = 0;
    let missing = [];
    let commandId = 0;
    let artId = 0;
    const waiting = new Map(); // command id -> resolve, reject
    const listeners = { audio: null };
    let state = null;
    let stateAt = 0;
    let lyrics = null;
    let ripState = null;
    let seen = {};
    const art = { art: picture('art'), rip: picture('rip') };

    function send(message) {
        const data = Object.assign({ v: PROTOCOL, sid }, message);
        return daemon.send({ type: 'forward', data: { encoding: 'json', data } }, 'event');
    }

    /* ---------- cover art, in chunks ---------- */

    function picture(kind) {
        let version = null;
        let url = null;
        let urlVersion = null;
        let job = null;
        let timer = 0;

        function ask(i) {
            job.asked.add(i);
            send({ t: 'art', id: job.id, kind, version: job.version, i });
        }

        function more() {
            clearTimeout(timer);
            while (job.next < job.count && job.asked.size < ART_WINDOW)
                ask(job.next++);
            timer = setTimeout(() => {
                if (!job || ++job.tries > 3) {
                    job = null;
                    return;
                }
                job.asked.forEach(i => ask(i));
                more();
            }, 5000);
        }

        return {
            /** Ask for this version unless it is held or on its way. */
            want(next) {
                if (next === version && (job || urlVersion === next))
                    return;
                version = next;
                clearTimeout(timer);
                job = null;
                if (!next || urlVersion === next)
                    return;
                job = { id: ++artId, version: next, count: 1, next: 0, parts: [], got: 0, asked: new Set(), tries: 0 };
                more();
            },
            url: () => (version && urlVersion === version ? url : null),
            /** Ask again after the link was lost. */
            reset() {
                clearTimeout(timer);
                job = null;
                version = null;
            },
            chunk(id, index, count, type, bytes) {
                if (!job || job.id !== id || !job.asked.has(index) || count > 512)
                    return false;
                job.asked.delete(index);
                job.tries = 0;
                if (!count || type >= TYPES.length) {
                    clearTimeout(timer);
                    job = null;
                    return false;
                }
                job.count = count;
                job.parts[index] = bytes;
                job.got++;
                if (job.got < count) {
                    more();
                    return false;
                }
                clearTimeout(timer);
                if (url)
                    URL.revokeObjectURL(url);
                url = URL.createObjectURL(new Blob(job.parts, { type: TYPES[type] }));
                urlVersion = job.version;
                job = null;
                return true;
            },
        };
    }

    /* ---------- state ---------- */

    function decorate(rip) {
        if (!rip)
            return rip;
        art.rip.want(rip.artVersion);
        const url = art.rip.url();
        return Object.assign({}, rip, { artVersion: url ? rip.artVersion : null, artUrl: url });
    }

    function publish() {
        if (!state)
            return;
        const next = Object.assign({}, state);
        const trackId = next.track ? next.track.id : '';
        next.lyrics = lyrics && lyrics.trackId === trackId
            ? { state: lyrics.state, lines: lyrics.lines } : { state: 'loading', lines: [] };
        if (next.status === 'playing')
            next.positionMs += performance.now() - stateAt;
        art.art.want(next.artVersion);
        next.artUrl = art.art.url();
        if (!next.artUrl)
            next.artVersion = null;
        next.rip = decorate(ripState);
        // Without the CD Mode extension there is nothing to rip with: no key at all.
        if (next.ripControl && !next.ripControl.installed)
            next.ripControl = null;
        on.state(next);
    }

    /** Messages can overtake each other on the way: keep only the newest of each kind. */
    function newer(kind, seq) {
        if (!(seq > (seen[kind] || 0)))
            return false;
        seen[kind] = seq;
        return true;
    }

    function forget(nextEpoch) {
        epoch = nextEpoch;
        seen = {};
    }

    function problem(m) {
        missing = Array.isArray(m.missing) ? m.missing.map(String) : [];
        on.computer({ linux: m.linux !== false, missing });
        on.problem(missing.length ? `MISSING ON YOUR PC: ${missing.join(', ')}` : '');
    }

    function json(m) {
        if (!m || m.v !== PROTOCOL)
            return;
        heard = performance.now();
        if (m.t === 'here') {
            if (m.epoch !== epoch)
                forget(m.epoch);
        } else if (m.t === 'state' && m.state) {
            if (m.epoch !== epoch)
                forget(m.epoch);
            if (newer('state', m.seq)) {
                state = m.state;
                stateAt = performance.now();
                ripState = state.rip;
                publish();
            }
        } else if (m.t === 'lyrics') {
            if (newer('lyrics', m.seq)) {
                lyrics = m;
                publish();
            }
        } else if (m.t === 'position' && m.position) {
            const p = m.position;
            if (newer('position', m.seq) && state && state.track && state.track.id === p.trackId && state.status === p.status) {
                state.positionMs = p.positionMs;
                stateAt = performance.now();
                on.position(p);
            }
        } else if (m.t === 'rip') {
            if (newer('rip', m.seq)) {
                ripState = m.rip;
                on.rip(decorate(ripState));
            }
        } else if (m.t === 'found') {
            const resolve = lookups.get(m.id);
            if (resolve && typeof m.state === 'string' && Array.isArray(m.lines)) {
                lookups.delete(m.id);
                resolve({ state: m.state, lines: m.lines });
            }
        } else if (m.t === 'result') {
            const call = waiting.get(m.id);
            if (call) {
                waiting.delete(m.id);
                call.resolve(m);
            }
        } else if (m.t === 'problem') {
            problem(m);
            publish();
        }
    }

    function binary(bytes) {
        if (bytes.length < 6 || bytes[0] !== PROTOCOL)
            return;
        heard = performance.now();
        const view = new DataView(bytes.buffer);
        if (bytes[1] === 1) {
            send({ t: 'ack', seq: view.getUint32(2) });
            if (listeners.audio)
                listeners.audio(bytes.subarray(6));
        } else if (bytes[1] === 2 && bytes.length >= 11) {
            const id = view.getUint32(2);
            const index = view.getUint16(6);
            const count = view.getUint16(8);
            const part = bytes.slice(11);
            const rip = art.rip.chunk(id, index, count, bytes[10], part);
            if (art.art.chunk(id, index, count, bytes[10], part) || rip) {
                publish();
                if (rip && ripState)
                    on.rip(decorate(ripState));
            }
        }
    }

    /* ---------- connection ---------- */

    function drop() {
        heard = 0;
        state = null;
        lyrics = null;
        art.art.reset();
        art.rip.reset();
        waiting.forEach(call => call.reject(new Error('link lost')));
        waiting.clear();
        on.lost(WAITING);
    }

    function hello(full) {
        if (full)
            refreshed = performance.now();
        send({ t: 'hello', full });
    }

    function receive(data) {
        if (data.type !== 'forward' || !data.data)
            return;
        if (data.data.encoding === 'json')
            json(data.data.data);
        else if (data.data.encoding === 'binary' && Array.isArray(data.data.data))
            binary(Uint8Array.from(data.data.data));
    }

    function connect(handlers) {
        on = handlers;
        sid = uuid();
        daemon.onMessage(receive);
        daemon.onOpen(() => {
            sid = uuid();
            hello(true);
        });
        daemon.onClose(drop);
        setInterval(() => {
            const now = performance.now();
            if (heard && now - heard > SILENCE_MS)
                drop();
            hello(!state || now - refreshed > REFRESH_MS);
        }, HELLO_MS);
    }

    /** Forget everything heard, e.g. because another computer now answers. */
    function restart() {
        sid = uuid();
        drop();
    }

    /** Lyrics looked up by the computer, for a track the daemon has none for. */
    function findLyrics(query) {
        const id = ++lyricsId;
        return new Promise((resolve, reject) => {
            if (!heard || !send(Object.assign({ t: 'lyrics', id }, query))) {
                reject(new Error('no extension'));
                return;
            }
            const timer = setTimeout(() => {
                lookups.delete(id);
                reject(new Error('no answer'));
            }, 25000);
            lookups.set(id, found => {
                clearTimeout(timer);
                resolve(found);
            });
        });
    }

    /* ---------- commands and audio ---------- */

    function call(command, timeout) {
        const id = ++commandId;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                waiting.delete(id);
                reject(new Error('no answer'));
            }, timeout);
            waiting.set(id, {
                resolve: m => { clearTimeout(timer); resolve(m); },
                reject: e => { clearTimeout(timer); reject(e); },
            });
            if (!send({ t: 'cmd', id, command })) {
                clearTimeout(timer);
                waiting.delete(id);
                reject(new Error('not connected'));
            }
        });
    }

    /**
     * deliver(frame) gets audio in the visualizer's format; note(text) says when what it
     * gets is not the real thing. Returns the function that stops it.
     */
    function audio(deliver, note, playing) {
        const simulate = createSimulator();
        let count = 0;
        let slow = 0;
        let synth = 0;
        let retry = 0;
        let lease = 0;
        let check = 0;

        const real = () => {
            clearInterval(synth);
            synth = 0;
            count = 0;
            slow = 0;
            note(missing.indexOf('parec') >= 0 || missing.indexOf('pactl') >= 0 ? 'NO AUDIO: PAREC OR PACTL MISSING' : '');
            listeners.audio = mono => {
                const frame = new Uint8Array(FRAME);
                const half = FRAME / 2;
                for (let i = 0; i < half; i++)
                    frame[i] = frame[half + i] = mono[Math.floor(i * mono.length / half)];
                count++;
                deliver(frame);
            };
            const renew = () => send({ t: 'audio', on: true });
            renew();
            lease = setInterval(renew, 1000);
            check = setInterval(() => {
                // Silence from a link that is down is not slowness: that has its own screen.
                slow = count < SLOW_FRAMES && performance.now() - heard < 2500 ? slow + 1 : 0;
                count = 0;
                if (slow >= 2)
                    pretend();
            }, 3000);
        };
        const quiet = () => {
            listeners.audio = null;
            clearInterval(lease);
            clearInterval(check);
            send({ t: 'audio', on: false });
        };
        const pretend = () => {
            quiet();
            note('SIMULATED MOTION: SLOW LINK');
            synth = setInterval(() => deliver(simulate(playing())), 50);
            retry = setTimeout(real, RETRY_AUDIO_MS);
        };
        real();
        return () => {
            quiet();
            clearInterval(synth);
            clearTimeout(retry);
        };
    }

    return {
        connect,
        restart,
        lyrics: findLyrics,
        send: command => call(command, 4000).catch(() => {}),
        startRip: () => call({ action: 'rip' }, 10000),
        audio,
    };
}
