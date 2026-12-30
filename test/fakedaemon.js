// What bridgething's daemon answers on its player, asset, audio, lyrics and capabilities
// surfaces, in the shapes of crates/lib (ts bindings). Fields the daemon leaves out when they are
// empty are left out here too.
import { randomUUID } from 'node:crypto';

const PROFILES = {
    linux: { osName: 'linux', app: { id: 'org.mpris.MediaPlayer2.vlc', name: 'org.mpris.MediaPlayer2.vlc' } },
    mac: { osName: 'macos', app: { id: 'com.spotify.client', name: 'com.spotify.client' } },
    windows: { osName: 'windows', app: { id: 'Microsoft.ZuneMusic_8wekyb3d8bbwe!Microsoft.ZuneMusic', name: 'Spotify.exe' } },
    // A phone on the car profile alone: no companion, so no gateway, no lyrics and no volume scope.
    phone: { osName: null, app: null },
};

export const track = (fields = {}) => ({
    uri: 'system:player:123', persistentId: 'system:player:123', title: 'Bridge Song', artist: 'Bridge Band',
    album: 'Bridge Album', artworkId: 'art-1', durationMs: 200000, ...fields,
});

export function fakeDaemon(profile, { cover }) {
    const sockets = new Set();
    const daemon = {
        profile,
        os: PROFILES[profile],
        connected: profile !== 'phone',
        track: track(),
        playing: true,
        position: 2000,
        positionAt: Date.now(),
        canSeek: true,
        volume: { level: 0.3, muted: false },
        assets: new Map([['art-1', { bytes: cover, mime: 'image/png' }]]),
        lyrics: { synced: [{ startMs: 1000, text: 'daemon first line' }, { startMs: 30000, text: 'daemon second line' }], plain: null, source: 'lrclib' },
        delay: { asset: 0, lyrics: 0, stateGet: 0 },
        commands: [],
        requests: [],
        fail: false,
    };

    const capabilities = () => ({
        capabilities: {
            gateway: daemon.connected ? {
                address: `id-${daemon.profile}`, name: 'bridgething', osName: daemon.os.osName, appName: 'bridgething',
                appVersion: '0.17.1', adapterVersion: '', libVersion: '0.17.1', libbridgethingVersion: '0.17.1',
            } : null,
            available: { lyrics: daemon.connected, forward: false },
            authority: daemon.connected && daemon.track ? ['nowPlayingPlayback', 'nowPlayingMetadata', 'volume'] : [],
            uriSchemes: [],
        },
    });

    const now = () => Math.round(daemon.position + (daemon.playing ? Date.now() - daemon.positionAt : 0));

    function stateReply() {
        const t = daemon.track && Object.fromEntries(Object.entries(daemon.track).filter(([, v]) => v !== null && v !== undefined));
        const playback = { state: daemon.playing ? 'playing' : 'paused', positionMs: now(), shuffle: false, repeat: 'off' };
        if (daemon.canSeek !== null)
            playback.setElapsedTimeAvailable = daemon.canSeek;
        const state = { playback, queue: [], options: { speed: 1 } };
        if (t)
            state.track = t;
        return t && daemon.os.app ? { state, activeApp: daemon.os.app } : { state };
    }

    const send = (socket, data, meta = { kind: 'event' }) => socket.send(JSON.stringify({ id: randomUUID(), meta, data }));
    const all = data => sockets.forEach(socket => send(socket, data));
    const player = (event, data) => ({ type: 'player', data: { event, data } });

    Object.assign(daemon, {
        announce() {
            all({ type: 'capabilities', data: { event: 'update', data: capabilities() } });
        },
        broadcast() {
            all(player('snapshot', stateReply()));
        },
        sendVolume() {
            all({ type: 'audio', data: { event: 'volumeChanged', data: daemon.volume } });
        },
        /** Change what plays, as the computer would report it. */
        play(next, { position = 0, playing = true } = {}) {
            Object.assign(daemon, { track: next, position, positionAt: Date.now(), playing });
            daemon.announce();
            daemon.broadcast();
        },
        /** Another computer takes over, or the desktop app goes (connected: false). */
        become(name, { connected = true, next = daemon.track } = {}) {
            Object.assign(daemon, { profile: name, os: PROFILES[name], connected });
            // The new computer's level may arrive before the news of which computer it is.
            daemon.sendVolume();
            daemon.play(next, { position: daemon.position });
        },
        join(socket) {
            sockets.add(socket);
            send(socket, { type: 'capabilities', data: { event: 'update', data: capabilities() } });
            send(socket, { type: 'audio', data: { event: 'volumeChanged', data: daemon.volume } });
        },
        leave(socket) {
            sockets.delete(socket);
        },
        /** One message from the page; false if the daemon would not have understood it. */
        receive(socket, message) {
            const { id, meta, data } = message;
            if (!/^[0-9a-f-]{36}$/.test(id) || !data?.data?.event)
                return false;
            const { event, data: args } = data.data;
            const answer = (body, after = 0) => setTimeout(() => {
                if (sockets.has(socket))
                    send(socket, body, { kind: 'response', data: { requestId: id } });
            }, after);
            const request = meta.kind === 'request';
            daemon.requests.push(`${data.type}.${event}`);
            if (request && data.type === 'capabilities' && event === 'get') {
                answer({ type: 'capabilities', data: { event: 'snapshot', data: capabilities() } });
            } else if (request && data.type === 'player' && event === 'stateGet') {
                answer(player('stateReply', stateReply()), daemon.delay.stateGet);
            } else if (request && data.type === 'asset' && event === 'get') {
                if (!/^[0-9a-f-]{36}$/.test(args.requestId) || typeof args.id !== 'string')
                    return false;
                const asset = daemon.assets.get(args.id);
                answer({ type: 'asset', data: asset
                    ? { event: 'got', data: { requestId: args.requestId, id: args.id, bytes: Array.from(asset.bytes), mime: asset.mime } }
                    : { event: 'notFound', data: { requestId: args.requestId, id: args.id } } }, daemon.delay.asset);
            } else if (request && data.type === 'lyrics' && event === 'get') {
                const t = daemon.track;
                answer({ type: 'lyrics', data: daemon.lyrics === 'error'
                    ? { event: 'lyricsErrorReply', data: { error: { type: 'lookupFailed', data: { reason: 'x' } } } }
                    : { event: 'lyricsReply', data: { trackUri: t?.uri, trackPersistentId: t?.persistentId, lyrics: daemon.lyrics } } },
                daemon.delay.lyrics);
            } else if (meta.kind === 'command' && (data.type === 'player' || data.type === 'audio')) {
                daemon.commands.push(args ? `${event} ${JSON.stringify(args)}` : event);
                if (daemon.fail) {
                    send(socket, data.type === 'player' ? player('errorEvent', { error: { type: 'playFailed', data: { reason: 'x' } } })
                        : { type: 'audio', data: { event: 'errorEvent', data: { error: { type: 'x' } } } });
                } else if (event === 'pause' || event === 'resume') {
                    daemon.position = now();
                    daemon.positionAt = Date.now();
                    daemon.playing = event === 'resume';
                    daemon.broadcast();
                } else if (event === 'seekTo') {
                    if (!Number.isInteger(args.positionMs))
                        return false;
                    daemon.position = args.positionMs;
                    daemon.positionAt = Date.now();
                    daemon.broadcast();
                } else if (event === 'skipNext') {
                    daemon.play(track({ uri: 'system:player:456', persistentId: 'system:player:456', title: 'Next Song' }));
                } else if (event === 'skipPrev') {
                    if (typeof args.allowSeeking !== 'boolean')
                        return false;
                } else if (event === 'setVolume') {
                    daemon.volume = { ...daemon.volume, level: args.level };
                    daemon.sendVolume();
                } else if (event === 'setMute') {
                    daemon.volume = { ...daemon.volume, muted: args.muted };
                    daemon.sendVolume();
                } else {
                    return false;
                }
            } else {
                return false;
            }
            return true;
        },
    });
    return daemon;
}
