// What link.js and install.js share: finding the Car Thing and the ssh settings.
import { lookup as dnsLookup } from 'node:dns/promises';
import { mkdir, rm } from 'node:fs/promises';
import { homedir, networkInterfaces } from 'node:os';
import { dirname, join } from 'node:path';

export const DEFAULT_HOST = 'bridgething.local';

/** The Car Thing's USB network. Nothing outside it is ever contacted. */
export function inDeviceNetwork(address) {
    const m = /^10\.42\.1\.(\d{1,3})$/.exec(address || '');
    return Boolean(m) && Number(m[1]) <= 255;
}

/**
 * The device's address, or null while it is not there. SUPERBIRD_HOST overrides the name.
 * Without a working mDNS name it follows from the PC's own USB address: bridgething gives
 * each device a /29 with the PC at .1 and itself at .2 of it.
 */
export async function findDevice({ env = process.env, lookup = dnsLookup, interfaces = networkInterfaces } = {}) {
    const name = env.SUPERBIRD_HOST || DEFAULT_HOST;
    let found = [];
    try {
        found = await lookup(name, { family: 4, all: true });
    } catch {
        // not resolvable (yet)
    }
    const good = found.find(f => inDeviceNetwork(f.address));
    if (good)
        return good.address;
    if (env.SUPERBIRD_HOST) {
        if (found.length)
            throw new Error(`refusing ${name}: ${found[0].address} is not in the Car Thing's network 10.42.1.0/24`);
        return null;
    }
    for (const list of Object.values(interfaces())) {
        for (const a of list || []) {
            if (a.family !== 'IPv4' || a.netmask !== '255.255.255.248' || !inDeviceNetwork(a.address))
                continue;
            const own = Number(a.address.split('.')[3]);
            const device = (own & ~7) + 2;
            if (device !== own)
                return `10.42.1.${device}`;
        }
    }
    return null;
}

export function knownHostsPath(env = process.env) {
    return join(env.XDG_STATE_HOME || join(homedir(), '.local/state'), 'cd-display', 'known_hosts');
}

export async function prepareKnownHosts(path, { forget = false } = {}) {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    if (forget)
        await rm(path, { force: true });
}

/** No user configuration, keys or agent, nothing forwarded, and our own list of host keys. */
export function sshOptions(knownHosts) {
    const options = [
        'BatchMode=yes', 'ConnectTimeout=5', 'ServerAliveInterval=5', 'ServerAliveCountMax=3',
        'StrictHostKeyChecking=accept-new', `UserKnownHostsFile="${knownHosts}"`, 'GlobalKnownHostsFile=/dev/null',
        'HostKeyAlias=cd-display-carthing', 'CheckHostIP=no', 'UpdateHostKeys=no',
        'PubkeyAuthentication=no', 'IdentityAgent=none', 'IdentityFile=none',
        'ForwardAgent=no', 'ForwardX11=no', 'PermitLocalCommand=no',
    ];
    return ['-F', '/dev/null', '-a', '-x', ...options.flatMap(o => ['-o', o])];
}

export const keyChanged = stderr => /REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed/.test(stderr);

export const KEY_CHANGED_HELP = 'The Car Thing\'s SSH key has changed. That is expected after flashing it again.\n' +
    'If you did, run the same command once with --forget-key.';
