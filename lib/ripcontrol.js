// Starting a rip through the CD Mode extension's D-Bus object, and whether that can be done now.
// The drive is never opened: the disc is known from udev's database.
import { access, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const BUS = ['local.CdMode', '/local/CdMode', 'local.CdMode1'];
const BUSCTL = ['--user', '--auto-start=no', '--timeout=4'];
const CHECK_MS = 5000;
const RESULTS = /^s "(started|opened|busy|no-disc|not-configured|failed)"/;
const UUID = 'cd-mode@local';
// Looked up only when needed: asking for the home folder is a permission of its own in the extension.
const installedFiles = () => [join(homedir(), '.local/share'), '/usr/share']
    .map(dir => join(dir, 'gnome-shell/extensions', UUID, 'metadata.json'));

export const hasAudioTracks = properties => /^ID_CDROM_MEDIA_TRACK_COUNT_AUDIO=[1-9]/m.test(properties);

export function createRipControl({ exec, clock = Date.now, busy = () => false, sysDir = '/sys/class/block',
    installedPaths = installedFiles() } = {}) {
    let checkedAt = -Infinity;
    let checking = false;
    let present = false; // the extension answers on D-Bus
    let installed = false;
    let ripper = '';
    let ripping = false;
    let disc = false;

    async function findDisc() {
        const names = await readdir(sysDir).catch(() => []);
        for (const name of names.filter(n => /^sr\d+$/.test(n))) {
            const r = await exec('udevadm', ['info', '--query=property', `--name=/dev/${name}`]);
            if (r.ok && hasAudioTracks(r.stdout))
                return true;
        }
        return false;
    }

    async function check() {
        const r = await exec('busctl', [...BUSCTL, 'get-property', ...BUS, 'Ripping', 'Ripper']);
        const m = r.ok ? /^b (true|false)\s+s "([a-z]*)"/.exec(r.stdout) : null;
        present = Boolean(m);
        ripping = Boolean(m) && m[1] === 'true';
        ripper = m ? m[2] : '';
        installed = present || (await Promise.all(installedPaths.map(p => access(p).then(() => true, () => false))))
            .includes(true);
        // Leave udev alone as well while a rip runs; the disc is evidently there.
        disc = ripping || busy() ? true : await findDisc();
    }

    function state() {
        const reason = !present ? 'no-extension' : ripping || busy() ? 'busy' : !disc ? 'no-disc' : '';
        return { available: !reason, reason, disc, installed, ripper };
    }

    return {
        /** Call once per poll; looks again at most every five seconds. */
        async update() {
            if (checking || clock() - checkedAt < CHECK_MS)
                return;
            checking = true;
            checkedAt = clock();
            try {
                await check();
            } finally {
                checking = false;
            }
        },
        state,
        /** Ask for a rip. Resolves with a result word; never starts a service. */
        async start() {
            if (busy())
                return { result: 'busy', ripper };
            const r = await exec('busctl', [...BUSCTL, 'call', ...BUS, 'RipDisc'], { timeout: 6000 });
            checkedAt = -Infinity;
            const m = r.ok ? RESULTS.exec(r.stdout) : null;
            if (m)
                return { result: m[1], ripper };
            const gone = /not provided by any|ServiceUnknown|does not exist|could not be found/i.test(r.stderr);
            return { result: gone ? 'no-extension' : 'failed', ripper };
        },
    };
}
