// Running programs under the extension's permissions, and noticing which are missing.
import { execFile, spawn as nodeSpawn } from 'node:child_process';
import process from 'node:process';

export const TOOLS = [
    ['playerctl', '--version'], ['wpctl', '--version'], ['pactl', '--version'], ['parec', '--version'],
    ['busctl', '--version'], ['udevadm', '--version'], ['cdparanoia', '-V'], ['/usr/bin/python3', '--version'],
];
// Children get these and nothing else. An LD_LIBRARY_PATH inherited from a packaged desktop app
// would otherwise make Deno refuse to run them.
const PASSED = ['PATH', 'HOME', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'LANG'];

export const readEnv = name => {
    try {
        return process.env[name];
    } catch {
        return undefined;
    }
};

export function createSystem({ log = () => {} } = {}) {
    const env = {};
    for (const name of PASSED) {
        if (readEnv(name) !== undefined)
            env[name] = readEnv(name);
    }
    const missing = new Set();
    const noted = (cmd, error) => {
        const name = cmd.split('/').pop();
        if (error && (error.code === 'ENOENT' || error.name === 'NotFound'))
            missing.add(name);
        else if (error && typeof error.code !== 'number' && !error.killed)
            log('warn', `${name}: ${error.message}`); // e.g. a permission the manifest lacks
        else
            missing.delete(name);
    };
    const exec = (cmd, args, { timeout = 4000 } = {}) => new Promise(resolve => {
        const done = (error, stdout = '', stderr = '') => {
            noted(cmd, error);
            resolve({ ok: !error, stdout: stdout || '', stderr: stderr || '' });
        };
        try {
            execFile(cmd, args, { timeout, maxBuffer: 1024 * 1024, encoding: 'utf8', env }, done);
        } catch (error) {
            done(error);
        }
    });
    const spawn = (cmd, args, options) => {
        const child = nodeSpawn(cmd, args, { ...options, env });
        child.on('error', error => noted(cmd, error));
        return child;
    };
    return {
        exec,
        spawn,
        probe: () => Promise.all(TOOLS.map(([cmd, flag]) => exec(cmd, [flag]))),
        missing: () => [...missing].sort(),
    };
}

/**
 * The CD code tells discs apart by /sys/block/srN/size, which Deno only opens with full access.
 * udev's disk sequence number changes with the disc just as well.
 */
export const discReader = exec => async path => {
    const m = /^\/sys\/block\/(sr\d+)\/size$/.exec(path);
    if (!m)
        throw new Error('not a drive');
    const r = await exec('udevadm', ['info', '--query=property', `--name=/dev/${m[1]}`]);
    const found = r.stdout.split('\n').filter(l => /^(DISKSEQ|ID_CDROM_MEDIA_TRACK_COUNT\w*)=/.test(l)).sort();
    if (!r.ok || !found.length)
        throw new Error('no disc information');
    return `${found.join(' ')}\n`;
};

/**
 * One GET without following redirects, for lib/art.js. Deno's node:https checks permissions
 * against the resolved address, not the host name, and throws where nothing can catch it.
 * fetch checks the name, so the manifest's net list decides what can be reached.
 */
export async function fetchGet(url, { signal }) {
    const res = await fetch(url, { signal, redirect: 'manual', headers: { 'User-Agent': 'cd-display/1.0' } });
    const chunks = async function* () {
        if (res.body)
            yield* res.body;
    };
    return {
        status: res.status,
        headers: Object.fromEntries(res.headers),
        body: {
            [Symbol.asyncIterator]: chunks,
            destroy: () => res.body && !res.body.locked && res.body.cancel().catch(() => {}),
        },
    };
}
