// CD Display's desktop half: run by bridgething's desktop app under Deno. On Linux it watches the
// players itself. Elsewhere it starts, runs no program and only looks up lyrics when asked.
import { join } from 'node:path';
import { createApp } from '../lib/app.js';
import { createArtLoader } from '../lib/art.js';
import { createAudioCapture } from '../lib/audio.js';
import { canLookUp, createLyrics } from '../lib/lyrics.js';
import { rateLimited } from '../lib/musicbrainz.js';
import { createWatcher } from '../lib/players.js';
import { createRip } from '../lib/rip.js';
import { createRipControl } from '../lib/ripcontrol.js';
import { runHost } from './host.js';
import { createService } from './service.js';
import { createSystem, discReader, fetchGet, readEnv } from './system.js';

const linux = Deno.build.os === 'linux';

function start(host) {
    const log = (level, text) => host.log(level, text);
    const system = createSystem({ log });
    if (linux)
        system.probe().catch(e => log('error', e.message));

    function createRuntime() {
        if (!linux)
            return null;
        try {
            const { exec, spawn } = system;
            const musicbrainzFetch = rateLimited(globalThis.fetch);
            const home = readEnv('HOME') || '';
            const loadArt = createArtLoader({ get: fetchGet });
            const rip = createRip({
                exec, fetch: musicbrainzFetch, loadArt,
                runtimeDir: readEnv('XDG_RUNTIME_DIR') || '',
                cacheDir: readEnv('XDG_CACHE_HOME') || join(home, '.cache'),
                uid: Deno.uid(),
                procDir: '', // reading /proc needs full access; CD Mode's status file is enough
            });
            // Only an extension that answers counts, so no look through the file system.
            const ripControl = createRipControl({ exec, busy: rip.busy, installedPaths: [] });
            // No cover images from the music's folder: that would need permission to read every file.
            const app = createApp({
                exec, rip, ripControl, loadArt, musicbrainzFetch, readFile: discReader(exec),
                findFolderArt: async () => [],
            });
            const watcher = createWatcher({
                exec, spawn,
                onPlayers: (players, at) => app.setPlayers(players, at),
                onTick: () => app.tick(),
            });
            return { app, watcher, audio: createAudioCapture({ exec, spawn }) };
        } catch (e) {
            log('error', `could not start: ${e.stack || e.message}`);
            return null;
        }
    }

    log('info', `CD Display extension on ${Deno.build.os}`);
    const lyrics = createLyrics();
    const findLyrics = async query => (canLookUp(query) ? lyrics.get(query) : { state: 'none', lines: [] });
    return createService({ host, createRuntime, findLyrics, problem: () => ({ linux, missing: system.missing() }) });
}

await runHost({ readable: Deno.stdin.readable, writable: Deno.stdout.writable, start });
Deno.exit(0);
