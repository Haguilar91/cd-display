// Ties players, CD, art, lyrics and volume into one state.
import { createHash } from 'node:crypto';
import { createHistory, selectPlayer, friendlyLabel } from './players.js';
import { createCd, isCdUrl } from './cd.js';
import { createLyrics, canLookUp } from './lyrics.js';
import { createArtLoader } from './art.js';
import { createVolume } from './volume.js';

const hash = s => createHash('sha1').update(s).digest('hex').slice(0, 12);

export function createApp({ exec, fetch = globalThis.fetch, clock = Date.now, lyricsEnabled = true,
    loadArt = createArtLoader(), readFile, lyricsDelayMs = 400 } = {}) {
    const history = createHistory();
    const listeners = new Set();
    let players = [];
    let picked = null;
    let current = null; // selected player
    let sampledAt = 0;
    let view = null; // track description
    let trackId = null;
    let lyrics = { state: lyricsEnabled ? 'none' : 'off', lines: [] };
    let lyricsKey = '';
    let lyricsTimer = null;
    let art = null; // {key, version, body, type}
    let artKey = '';
    let lastSignature = '';

    const lyricsSource = createLyrics({ fetch, clock });
    const cd = createCd({ exec, fetch, readFile, onChange: () => refresh() });
    const volume = createVolume({ exec, onChange: () => publish() });

    function position() {
        if (!current)
            return 0;
        let ms = current.positionMs;
        if (current.status === 'playing')
            ms += Math.max(0, clock() - sampledAt);
        const duration = view ? view.durationMs : 0;
        return Math.round(duration ? Math.min(ms, duration) : ms);
    }

    function sources() {
        const counts = {};
        return players.map(p => {
            const label = friendlyLabel(p.name);
            counts[label] = (counts[label] || 0) + 1;
            return { id: p.id, label: counts[label] > 1 ? `${label} ${counts[label]}` : label };
        });
    }

    function state() {
        const list = sources();
        const { volume: level, muted } = volume.state;
        return {
            status: current ? current.status : 'none',
            source: current ? list.find(s => s.id === current.id) : null,
            sources: list,
            track: view && {
                id: trackId, title: view.title, artist: view.artist, album: view.album,
                number: view.number, total: view.total, durationMs: view.durationMs,
            },
            positionMs: position(),
            at: clock(),
            artVersion: art ? art.version : null,
            lyrics,
            volume: level,
            muted,
            isCd: Boolean(current && isCdUrl(current.url)),
        };
    }

    function emit(event, data) {
        for (const fn of listeners)
            fn(event, data);
    }

    /** Send the full state only when something other than the position changed. */
    function publish() {
        const s = state();
        const signature = JSON.stringify([s.status, s.source, s.sources, s.track, s.artVersion,
            s.volume, s.muted, s.isCd, s.lyrics.state, lyricsKey]);
        if (signature !== lastSignature) {
            lastSignature = signature;
            emit('state', s);
        }
    }

    function updateLyrics() {
        const query = view && {
            title: view.title, artist: view.artist, album: view.album,
            durationS: view.durationMs ? Math.round(view.durationMs / 1000) : 0,
        };
        const key = query ? `${trackId}|${JSON.stringify(query)}` : '';
        if (key === lyricsKey)
            return;
        lyricsKey = key;
        clearTimeout(lyricsTimer);
        if (!lyricsEnabled) {
            lyrics = { state: 'off', lines: [] };
            return;
        }
        if (!query || !canLookUp(query)) {
            lyrics = { state: 'none', lines: [] };
            return;
        }
        lyrics = { state: 'loading', lines: [] };
        let tries = 0;
        const run = async () => {
            const result = await lyricsSource.get(query);
            if (key !== lyricsKey)
                return; // the track changed meanwhile
            lyrics = { state: result.state, lines: result.lines };
            if (result.failed && ++tries < 3) {
                lyricsTimer = setTimeout(run, Math.min(result.retryAfterMs, 120000));
                lyricsTimer.unref?.();
            }
            publish();
        };
        // A short wait lets metadata settle and avoids a lookup for every skipped song.
        lyricsTimer = setTimeout(run, lyricsDelayMs);
        lyricsTimer.unref?.();
    }

    function updateArt() {
        const urls = view ? [...view.art] : [];
        if (current && current.artUrl)
            urls.push(current.artUrl);
        const key = urls.length ? `${trackId}|${urls.join('|')}` : '';
        if (key === artKey)
            return;
        artKey = key;
        // Old art stays only if it is still one of the candidates (same album).
        if (art && !urls.includes(art.url))
            art = null;
        if (!urls.length)
            return;
        (async () => {
            for (const url of urls) {
                const loaded = await loadArt(url);
                if (key !== artKey)
                    return;
                if (loaded) {
                    art = { url, version: hash(url), body: loaded.body, type: loaded.type };
                    publish();
                    return;
                }
            }
            art = null;
            publish();
        })();
    }

    function describe(p) {
        if (isCdUrl(p.url))
            return cd.describe(p);
        if (!p.title && !p.artist && !p.url)
            return null;
        let title = p.title;
        if (!title) {
            const last = p.url.split(/[?#]/)[0].split('/').pop() || '';
            try {
                title = decodeURIComponent(last);
            } catch {
                title = last;
            }
        }
        return {
            title: title || 'Unknown title', artist: p.artist, album: p.album, number: p.number,
            total: null, durationMs: p.durationMs, art: [],
        };
    }

    function refresh() {
        current = selectPlayer(players, picked);
        view = current ? describe(current) : null;
        const next = view ? hash(JSON.stringify([current.id, current.trackid, current.url, current.title,
            current.artist, current.album, current.number,
            isCdUrl(current.url) ? current.durationMs : 0])) : null;
        if (next !== trackId) {
            trackId = next;
            // Nothing from the previous track survives, except shared album art (see updateArt).
            lyrics = { state: lyricsEnabled ? 'none' : 'off', lines: [] };
            lyricsKey = '';
        }
        updateLyrics();
        updateArt();
        publish();
    }

    return {
        state,
        subscribe(fn) {
            listeners.add(fn);
            return () => listeners.delete(fn);
        },
        setPlayers(list, at = clock()) {
            sampledAt = at;
            players = history(list, at);
            if (picked && !players.some(p => p.id === picked))
                picked = null;
            cd.keep(players.map(p => p.id));
            refresh();
            emit('position', { trackId, status: current ? current.status : 'none', positionMs: position(), at: clock() });
        },
        /** Slow work done once per poll. */
        async tick() {
            await volume.refresh();
            if (current && isCdUrl(current.url))
                cd.update(current).catch(e => console.error(`cd: ${e.message}`));
        },
        art() {
            return art;
        },
        /** cmd must already be validated. Resolves false if it cannot be done. */
        async command(cmd) {
            if (cmd.action === 'volume') {
                volume.change(cmd.delta).catch(e => console.error(`volume: ${e.message}`));
                return true;
            }
            if (cmd.action === 'source') {
                if (!players.length)
                    return false;
                if (cmd.id !== undefined) {
                    if (!players.some(p => p.id === cmd.id))
                        return false;
                    picked = cmd.id;
                } else {
                    const i = players.findIndex(p => current && p.id === current.id);
                    picked = players[(i + 1) % players.length].id;
                }
                refresh();
                emit('position', { trackId, status: current.status, positionMs: position(), at: clock() });
                return true;
            }
            if (!current)
                return false;
            let args;
            if (cmd.action === 'playpause')
                args = ['play-pause'];
            else if (cmd.action === 'back')
                args = position() > 3000 ? ['position', '0'] : ['previous'];
            else
                args = [cmd.action]; // next, previous
            const r = await exec('playerctl', ['-p', current.id, ...args]);
            return r.ok;
        },
    };
}
