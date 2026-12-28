// Captures what the default output is playing (its monitor, never a microphone) for the
// visualizer. Runs only while someone is watching. Nothing is stored or sent elsewhere.
import { Buffer } from 'node:buffer';
import { spawn as nodeSpawn } from 'node:child_process';

export const SAMPLES = 1024;
export const FRAME_BYTES = SAMPLES * 2; // left window then right window
const PCM_BYTES = SAMPLES * 4;          // s16le stereo

export const isMonitorName = name => typeof name === 'string' && name.length > 8 &&
    !name.startsWith('-') && !/\s/.test(name) && name.endsWith('.monitor');

/** The default output's monitor source name, or null. */
export async function resolveMonitor(exec) {
    const sink = await exec('pactl', ['get-default-sink']);
    if (!sink.ok || !sink.stdout.trim())
        return null;
    const name = `${sink.stdout.trim()}.monitor`;
    if (!isMonitorName(name))
        return null;
    const list = await exec('pactl', ['list', 'short', 'sources']);
    const found = list.ok && list.stdout.split('\n').some(line => line.split('\t')[1] === name);
    return found ? name : null;
}

/**
 * Which source the capture with this process id is really attached to:
 * its name, or null while it cannot be told.
 */
export async function attachedSource(exec, pid) {
    const outputs = await exec('pactl', ['-f', 'json', 'list', 'source-outputs']);
    const sources = await exec('pactl', ['list', 'short', 'sources']);
    if (!outputs.ok || !sources.ok)
        return null;
    let list;
    try {
        list = JSON.parse(outputs.stdout);
    } catch {
        return null;
    }
    const mine = list.find(o => o.properties && o.properties['application.process.id'] === String(pid));
    if (!mine)
        return null;
    const row = sources.stdout.split('\n').map(l => l.split('\t')).find(c => c[0] === String(mine.source));
    return row ? row[1] : null;
}

/** Pack the newest s16le stereo PCM into left and right unsigned 8-bit windows (128 = silence). */
export function packFrame(pcm) {
    const out = Buffer.alloc(FRAME_BYTES, 128);
    const available = Math.min(SAMPLES, Math.floor(pcm.length / 4));
    let at = pcm.length - (pcm.length % 4) - available * 4;
    for (let i = SAMPLES - available; i < SAMPLES; i++, at += 4) {
        out[i] = (pcm.readInt16LE(at) >> 8) + 128;
        out[SAMPLES + i] = (pcm.readInt16LE(at + 2) >> 8) + 128;
    }
    return out;
}

export function createAudioCapture({ exec, spawn = nodeSpawn, clock = Date.now, frameMs = 33,
    checkMs = 2000, settleMs = 250, graceMs = 2000, log = console.error } = {}) {
    const listeners = new Set();
    let child = null;
    let device = null;
    let verified = false;
    let started = 0;
    let pcm = Buffer.alloc(0);
    let heardAt = 0;
    let frames = null;
    let checks = null;
    let settle = null;
    let grace = null;
    let checking = false;
    let running = false;

    function kill() {
        if (child)
            child.kill('SIGTERM');
        child = null;
        device = null;
        verified = false;
        pcm = Buffer.alloc(0);
        clearTimeout(settle);
    }

    function launch(name) {
        // The explicit name plus these properties keep the server from moving us elsewhere.
        const proc = spawn('parec', [`--device=${name}`, '--format=s16le', '--rate=44100', '--channels=2',
            '--latency-msec=30', '--client-name=cd-display', '--property=node.dont-reconnect=true'],
        { stdio: ['ignore', 'pipe', 'ignore'] });
        child = proc;
        device = name;
        started = clock();
        const gone = () => {
            if (child === proc) {
                child = null;
                verified = false;
                pcm = Buffer.alloc(0);
            }
        };
        proc.on('error', e => {
            log(`audio: ${e.message}`);
            gone();
        });
        proc.on('exit', gone);
        proc.stdout.on('data', data => {
            if (child !== proc)
                return;
            pcm = Buffer.concat([pcm, data]);
            if (pcm.length > PCM_BYTES)
                pcm = pcm.subarray(pcm.length - PCM_BYTES - (pcm.length % 4));
            heardAt = clock();
        });
        settle = setTimeout(check, settleMs);
    }

    /** Follow the default output and make sure the stream is still on a monitor. */
    async function check() {
        if (checking || !running)
            return;
        checking = true;
        try {
            const want = await resolveMonitor(exec);
            if (!running)
                return;
            if (child && want !== device)
                kill();
            if (!want) {
                log('audio: no monitor of a default output; not capturing');
                return;
            }
            if (!child) {
                launch(want);
                return;
            }
            const proc = child;
            const actual = await attachedSource(exec, proc.pid);
            if (!running || child !== proc)
                return;
            if (actual === null) {
                // Not listed (yet). Never pass on samples that were not verified.
                verified = false;
                if (clock() - started > 5000)
                    kill();
                else
                    settle = setTimeout(check, settleMs);
            } else if (actual === device && isMonitorName(actual)) {
                verified = true;
            } else {
                log('audio: capture is not on the output monitor; stopping it');
                kill();
            }
        } finally {
            checking = false;
        }
    }

    function tick() {
        // Silence until verified, and when the source stops delivering.
        const live = verified && clock() - heardAt < 250;
        const frame = packFrame(live ? pcm : Buffer.alloc(0));
        for (const send of listeners)
            send(frame);
    }

    function start() {
        running = true;
        frames = setInterval(tick, frameMs);
        checks = setInterval(check, checkMs);
        check();
    }

    function stop() {
        running = false;
        clearInterval(frames);
        clearInterval(checks);
        clearTimeout(grace);
        grace = null;
        kill();
    }

    return {
        /** send(frame) is called about 30 times a second. Returns the unsubscribe function. */
        subscribe(send) {
            listeners.add(send);
            clearTimeout(grace);
            grace = null;
            if (!running)
                start();
            return () => {
                if (listeners.delete(send) && !listeners.size && running)
                    grace = setTimeout(stop, graceMs);
            };
        },
        stop() {
            listeners.clear();
            stop();
        },
        get capturing() {
            return child !== null;
        },
    };
}
