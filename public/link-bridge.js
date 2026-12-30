// The page's link to bridgething's own media surfaces: whatever the desktop app (or a phone)
// reports, on any system. Produces the same state the other links do.
// Shapes follow crates/lib of bridgething (player, asset, audio, lyrics, capabilities).

const POLL_MS = 3000;          // position changes alone are not announced, so ask now and then
const LYRICS_DELAY_MS = 500;   // skipping through songs asks only for the last one
const ART_MAX_BYTES = 2 * 1024 * 1024;
const ART_RETRIES = 3;
const SEEK_STEP_GUARD_MS = 1500;

const text = (value, max = 500) => (typeof value === 'string' ? value.slice(0, max) : '');
const count = value => (Number.isFinite(value) && value > 0 ? Math.floor(value) : null);

const APPS = { msedge: 'EDGE', 'com.brave.browser': 'BRAVE', 'com.apple.music': 'MUSIC' };

/** A short name for the app that is playing: a bundle id, an AUMID, an .exe or an MPRIS name. */
export function sourceLabel(app, uri) {
    const raw = text(app && (app.name || app.id), 200).trim();
    if (!raw || raw === 'phone')
        return /^spotify:/.test(uri || '') ? 'SPOTIFY' : 'PLAYER';
    let name = APPS[raw.toLowerCase()] || raw.replace(/^org\.mpris\.MediaPlayer2\./i, '');
    name = name.split('!').pop().replace(/\.exe$/i, '').replace(/\.instance[\w-]*$/i, '');
    const parts = name.split('.');
    // com.spotify.client -> spotify, com.google.Chrome -> Chrome, Microsoft.ZuneMusic -> ZuneMusic
    while (parts.length > 2 && /^(client|app|player|desktop|mac|macos)$/i.test(parts[parts.length - 1]))
        parts.pop();
    const dotted = (parts.length > 1 && /^(com|org|net|io|app|tv|de|co)$/i.test(parts[0])) || parts[0] === 'Microsoft';
    name = dotted ? parts[parts.length - 1] : parts[0];
    if (/^[0-9A-F]{12,}$/.test(name))
        return 'PLAYER'; // a Windows id that says nothing
    return name.replace(/[_-]+/g, ' ').trim().toUpperCase().slice(0, 16) || 'PLAYER';
}

function sniff(bytes) {
    if (bytes[0] === 0xff && bytes[1] === 0xd8)
        return 'image/jpeg';
    if (bytes[0] === 0x89 && bytes[1] === 0x50)
        return 'image/png';
    if (bytes[0] === 0x47 && bytes[1] === 0x49)
        return 'image/gif';
    if (bytes[0] === 0x52 && bytes[8] === 0x57)
        return 'image/webp';
    return null;
}

/** The daemon's lyrics in the page's shape, or null when it has none. */
export function bridgeLyrics(lyrics) {
    if (!lyrics)
        return null;
    const synced = Array.isArray(lyrics.synced) ? lyrics.synced
        .filter(l => l && Number.isFinite(l.startMs))
        .slice(0, 600)
        .map(l => ({ t: Math.max(0, l.startMs), text: text(l.text, 200) }))
        .sort((a, b) => a.t - b.t) : [];
    if (synced.some(l => l.text))
        return { state: 'synced', lines: synced };
    const plain = text(lyrics.plain, 60000).split(/\r?\n/).map(s => s.trim());
    while (plain.length && !plain[plain.length - 1])
        plain.pop();
    if (plain.some(Boolean))
        return { state: 'plain', lines: plain.slice(0, 600).map(line => ({ text: line.slice(0, 200) })) };
    return null;
}

/**
 * fallback(query) resolves to {state, lines} from somewhere else, or rejects. on.state is
 * called only once a player state has arrived.
 */
export function createBridgeLink(daemon, { fallback, capabilities, active }) {
    let on = null;
    let caps = null;
    let reply = null;          // the last PlayerStateReply
    let at = 0;                // when it arrived
    let generation = 0;        // announced states so far: an older answer is dropped
    let volume = null;         // {level, muted}
    let trackId = '';
    let stoppedAt = '';        // the track STOP was pressed on
    let lyrics = { state: 'none', lines: [] };
    let lyricsTimer = 0;
    let art = { id: '', url: null, tries: 0, timer: 0 };

    const item = () => reply && reply.state && reply.state.track;
    const playback = () => (reply && reply.state && reply.state.playback) || {};
    const identity = t => (t ? JSON.stringify([t.uri, t.persistentId, t.title, t.artist, t.album]) : '');

    function position() {
        const p = playback();
        const t = item();
        let ms = count(p.positionMs) || 0;
        if (p.state === 'playing')
            ms += (count(p.positionAgeMs) || 0) + (performance.now() - at);
        const length = t && count(t.durationMs);
        return Math.round(length ? Math.min(ms, length) : ms);
    }

    function status() {
        if (!item())
            return 'none';
        const s = playback().state;
        if (s === 'playing')
            return 'playing';
        return stoppedAt && stoppedAt === trackId && position() <= 1000 ? 'stopped' : s === 'paused' ? 'paused' : 'stopped';
    }

    function canSeek() {
        const t = item();
        return Boolean(t && count(t.durationMs) && playback().setElapsedTimeAvailable !== false);
    }

    function state() {
        const t = item();
        const source = t ? { id: 'host', label: sourceLabel(reply.activeApp, t.uri) } : null;
        const scoped = caps && Array.isArray(caps.authority) && caps.authority.indexOf('volume') >= 0;
        return {
            status: status(),
            source,
            sources: source ? [source] : [],
            track: t ? {
                id: trackId,
                title: text(t.title),
                artist: text(t.artist),
                album: text(t.album),
                number: count(t.trackNumber),
                total: count(t.trackCount),
                durationMs: count(t.durationMs) || 0,
            } : null,
            positionMs: position(),
            at: Date.now(),
            artVersion: t && art.url && art.id === t.artworkId ? art.id : null,
            artUrl: t && art.url && art.id === t.artworkId ? art.url : null,
            lyrics: t ? lyrics : { state: 'none', lines: [] },
            // Without authority the daemon's level is a stand-in, not this computer's.
            volume: scoped && volume ? volume.level : null,
            muted: Boolean(scoped && volume && volume.muted),
            isCd: false, // nothing reported says a disc is playing
            titlesPending: false,
            canSeek: canSeek(),
            rip: null,
            ripControl: null,
        };
    }

    function publish() {
        if (on && reply)
            on.state(state());
    }

    /* ---------- art ---------- */

    function fetchArt(id) {
        const mine = art;
        const again = () => {
            if (art === mine && ++mine.tries <= ART_RETRIES)
                mine.timer = setTimeout(() => fetchArt(id), 1500 * mine.tries);
        };
        daemon.request({ type: 'asset', data: { event: 'get', data: { id, requestId: crypto.randomUUID() } } }, 15000).then(data => {
            if (art !== mine)
                return;
            const inner = data.type === 'asset' && data.data;
            if (!inner || inner.event !== 'got' || !inner.data || inner.data.id !== id) {
                again();
                return;
            }
            const raw = inner.data.bytes;
            if (!Array.isArray(raw) || !raw.length || raw.length > ART_MAX_BYTES)
                return;
            const bytes = Uint8Array.from(raw);
            const type = sniff(bytes);
            if (!type)
                return;
            mine.url = URL.createObjectURL(new Blob([bytes], { type }));
            publish();
        }).catch(again);
    }

    function wantArt(id) {
        if (id === art.id)
            return;
        clearTimeout(art.timer);
        if (art.url)
            URL.revokeObjectURL(art.url);
        art = { id, url: null, tries: 0, timer: 0 };
        if (id)
            fetchArt(id);
    }

    /* ---------- lyrics ---------- */

    function wantLyrics() {
        clearTimeout(lyricsTimer);
        const t = item();
        if (!t) {
            lyrics = { state: 'none', lines: [] };
            return;
        }
        lyrics = { state: 'loading', lines: [] };
        const id = trackId;
        const settle = found => {
            if (id !== trackId)
                return; // late: another track is playing
            lyrics = found;
            publish();
        };
        const elsewhere = () => {
            const now = item();
            if (id !== trackId || !now)
                return;
            fallback({
                title: text(now.title, 200),
                artist: text(now.artist, 200),
                album: text(now.album, 200),
                durationS: Math.min(86400, Math.round((count(now.durationMs) || 0) / 1000)),
            }).then(settle, () => settle({ state: 'none', lines: [] }));
        };
        lyricsTimer = setTimeout(() => {
            if (!active())
                return;
            if (!caps || !caps.available || !caps.available.lyrics) {
                elsewhere();
                return;
            }
            daemon.request({ type: 'lyrics', data: { event: 'get' } }, 15000).then(data => {
                const inner = data.type === 'lyrics' && data.data;
                const got = inner && inner.event === 'lyricsReply' && inner.data;
                const now = item();
                // The daemon answers for whatever was playing when it was asked.
                if (got && now && (got.trackUri || got.trackPersistentId) &&
                    ((got.trackUri || null) !== (now.uri || null) ||
                        (got.trackPersistentId || null) !== (now.persistentId || null))) {
                    elsewhere();
                    return;
                }
                const found = got && bridgeLyrics(got.lyrics);
                if (found)
                    settle(found);
                else
                    elsewhere();
            }, elsewhere);
        }, LYRICS_DELAY_MS);
    }

    /* ---------- state from the daemon ---------- */

    function take(next) {
        if (!next || !next.state || !next.state.playback)
            return;
        reply = next;
        at = performance.now();
        const t = item();
        const id = identity(t);
        if (playback().state === 'playing' || id !== stoppedAt)
            stoppedAt = '';
        if (id !== trackId) {
            trackId = id;
            stoppedAt = '';
            if (active())
                wantLyrics();
        }
        if (active())
            wantArt(t ? text(t.artworkId) : '');
        publish();
    }

    function ask() {
        const seen = generation;
        daemon.request({ type: 'player', data: { event: 'stateGet' } }, 5000).then(data => {
            const inner = data.type === 'player' && data.data;
            if (inner && inner.event === 'stateReply' && seen === generation)
                take(inner.data);
        }, () => {});
    }

    function message(data) {
        const inner = data.data;
        if (!inner)
            return;
        if (data.type === 'player') {
            if (inner.event === 'snapshot') {
                generation++;
                take(inner.data);
            } else if ((inner.event === 'errorEvent' || inner.event === 'errorReply') && active()) {
                on.notice('THE PLAYER DID NOT ACCEPT THAT');
                ask();
            }
        } else if (data.type === 'audio') {
            if (inner.event === 'volumeChanged' && inner.data && Number.isFinite(inner.data.level)) {
                volume = { level: Math.min(1, Math.max(0, inner.data.level)), muted: Boolean(inner.data.muted) };
                publish();
            } else if (inner.event === 'errorEvent' && active()) {
                on.notice('THE VOLUME DID NOT CHANGE');
            }
        }
    }

    /* ---------- commands ---------- */

    const player = (event, data) => daemon.send({ type: 'player', data: data ? { event, data } : { event } });
    const audio = (event, data) => daemon.send({ type: 'audio', data: data ? { event, data } : { event } });

    function seekTo(ms) {
        player('seekTo', { positionMs: Math.round(ms) });
        if (reply) {
            reply.state.playback.positionMs = Math.round(ms);
            reply.state.playback.positionAgeMs = null;
            at = performance.now();
        }
    }

    function run(command) {
        const playing = playback().state === 'playing';
        if (command.action === 'volume') {
            if (!volume || state().volume === null)
                return;
            const level = Math.round(Math.min(1, Math.max(0, volume.level + command.delta)) * 100) / 100;
            const unmute = command.delta > 0 && volume.muted;
            volume = { level, muted: unmute ? false : volume.muted };
            audio('setVolume', { level });
            if (unmute)
                audio('setMute', { muted: false });
            publish();
            return;
        }
        if (!item())
            return;
        if (command.action === 'playpause') {
            stoppedAt = '';
            player(playing ? 'pause' : 'resume');
        } else if (command.action === 'stop') {
            // Pause and rewind: a real stop would drop the session on some players.
            if (playing)
                player('pause');
            if (canSeek()) {
                reply.state.playback.state = 'paused';
                seekTo(0);
                stoppedAt = trackId;
                publish();
            }
        } else if (command.action === 'next') {
            player('skipNext');
        } else if (command.action === 'previous' || command.action === 'back') {
            player('skipPrev', { allowSeeking: command.action === 'back' });
        } else if (command.action === 'seek') {
            if (command.trackId !== trackId || !canSeek() || command.positionMs > (item().durationMs || 0))
                return;
            if (command.positionMs > SEEK_STEP_GUARD_MS)
                stoppedAt = '';
            seekTo(command.positionMs);
            publish();
        } else {
            return;
        }
        setTimeout(ask, 400);
    }

    daemon.onMessage(message);
    daemon.onOpen(ask);
    setInterval(() => {
        if (active() && item())
            ask();
    }, POLL_MS);

    return {
        connect(handlers) {
            on = handlers;
        },
        send(command) {
            run(command);
            // A short breath, so that turning the dial does not send a flood.
            return new Promise(done => setTimeout(done, 80));
        },
        setCapabilities(next) {
            caps = next;
            publish();
        },
        hasTrack: () => Boolean(item()),
        /** Called when this link becomes the one shown: fetch what was not worth fetching before. */
        resume() {
            const t = item();
            wantArt(t ? text(t.artworkId) : '');
            if (t && lyrics.state !== 'synced' && lyrics.state !== 'plain')
                wantLyrics();
            ask();
            publish();
        },
        /**
         * The daemon went away, or the Car Thing moved to another computer. The level is kept in
         * the second case: the new computer may have reported its own already.
         */
        reset(gone) {
            reply = null;
            if (gone)
                volume = null;
            trackId = '';
            stoppedAt = '';
            generation++;
            clearTimeout(lyricsTimer);
            lyrics = { state: 'none', lines: [] };
            wantArt('');
        },
        ask,
    };
}
