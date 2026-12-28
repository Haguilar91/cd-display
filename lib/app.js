// Ties players, CD, art, lyrics and volume into one state.
import { createHash } from 'node:crypto';
import { createHistory, selectPlayer, friendlyLabel, collapseTwins } from './players.js';
import { createCd, isCdUrl } from './cd.js';
import { createLyrics, canLookUp } from './lyrics.js';
import { createArtLoader } from './art.js';
import { createVolume } from './volume.js';
import { rateLimited, createCoverSearch } from './musicbrainz.js';
import { folderArt } from './folderart.js';

const hash = s => createHash('sha1').update(s).digest('hex').slice(0, 12);

export function createApp({ exec, fetch = globalThis.fetch, clock = Date.now, lyricsEnabled = true,
    loadArt = createArtLoader(), readFile, lyricsDelayMs = 400, online = true, artDelayMs = 400,
    musicbrainzGapMs, musicbrainzFetch, rip = null, ripControl = null, findFolderArt = folderArt } = {}) {
    // Offline means no request leaves this computer, lyrics included.
    lyricsEnabled = lyricsEnabled && online;
    const history = createHistory();
    const listeners = new Set();
    let players = [];
    let picked = null;
    let pickedAliases = [];
    let current = null; // selected player
    let view = null; // track description
    let trackId = null;
    let lyrics = { state: lyricsEnabled ? 'none' : 'off', lines: [] };
    let lyricsKey = '';
    let lyricsTimer = null;
    let art = null; // {key, version, body, type}
    let artKey = '';
    let lastSignature = '';
    let write = null; // our latest seek or stop, until a later poll confirms it
    let stopped = null; // {id, key}: the player we "stopped" (paused at the start)
    let seekable = true; // of the current track; unknown counts as true

    const lyricsSource = createLyrics({ fetch, clock });
    const musicbrainz = musicbrainzFetch || rateLimited(fetch, { gapMs: musicbrainzGapMs, clock });
    const searchCovers = createCoverSearch({ fetch: musicbrainz });
    const cd = createCd({ exec, fetch: musicbrainz, readFile, online, clock, onChange: () => refresh(),
        driveBusy: () => Boolean(rip && rip.busy()) });
    const volume = createVolume({ exec, onChange: () => publish() });

    const trackKey = p => JSON.stringify([p.trackid, p.url, p.title]);

    function status() {
        if (!current)
            return 'none';
        const atStart = stopped && stopped.id === current.id && current.status === 'paused' && position() <= 1000;
        return atStart ? 'stopped' : current.status;
    }

    function emitPosition() {
        emit('position', { trackId, status: status(), positionMs: position(), at: clock() });
    }

    function position() {
        if (!current)
            return 0;
        let ms = current.positionMs;
        if (current.status === 'playing')
            ms += Math.max(0, clock() - current.sampledAt);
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
            status: status(),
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
            titlesPending: Boolean(view && view.pending),
            canSeek: Boolean(view && view.durationMs && seekable),
            rip: rip ? rip.state() : null,
            ripControl: ripControl ? ripControl.state() : null,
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
            s.volume, s.muted, s.isCd, s.titlesPending, s.canSeek, s.ripControl, s.lyrics.state, lyricsKey]);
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

    /** Addresses worth trying for the current track, best first. Later ones are only found if needed. */
    async function* artCandidates(track, stillCurrent) {
        yield* track.urls;
        if (!track.fallback)
            return;
        yield* await findFolderArt(track.fallback.url);
        if (!online)
            return;
        // Wait a moment so that skipping through songs does not queue searches.
        await new Promise(resolve => setTimeout(resolve, artDelayMs));
        if (stillCurrent())
            yield* await searchCovers(track.fallback);
    }

    function updateArt() {
        const urls = view ? [...view.art] : [];
        if (current && current.artUrl)
            urls.push(current.artUrl);
        const fallback = view && !isCdUrl(current.url) && view.artist && view.album
            ? { url: current.url, artist: view.artist, album: view.album } : null;
        const key = urls.length || fallback ? `${trackId}|${urls.join('|')}|${JSON.stringify(fallback)}` : '';
        if (key === artKey)
            return;
        artKey = key;
        // Old art stays only if it still belongs: a candidate, or found for the same album and folder.
        const group = fallback ? JSON.stringify([fallback.artist, fallback.album,
            fallback.url.slice(0, fallback.url.lastIndexOf('/'))]) : '';
        if (art && !urls.includes(art.url) && !(group && art.group === group && !current.artUrl))
            art = null;
        if (!key)
            return;
        const track = { urls: online ? urls : urls.filter(u => !/^https?:/i.test(u)), fallback };
        const stillCurrent = () => key === artKey;
        (async () => {
            for await (const url of artCandidates(track, stillCurrent)) {
                if (!stillCurrent())
                    return;
                const loaded = await loadArt(url);
                if (!stillCurrent())
                    return;
                if (loaded) {
                    art = { url, group: urls.includes(url) ? '' : group, version: hash(url),
                        body: loaded.body, type: loaded.type };
                    publish();
                    return;
                }
            }
            if (stillCurrent()) {
                art = null;
                publish();
            }
        })().catch(e => console.error(`art: ${e.message}`));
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
            total: null, durationMs: p.durationMs, art: [], pending: false,
        };
    }

    /** Ask once per track whether the player can seek. */
    async function checkSeek(id, track) {
        if (!/^[\w.-]+$/.test(id))
            return;
        const r = await exec('busctl', ['--user', '--timeout=2', 'get-property', `org.mpris.MediaPlayer2.${id}`,
            '/org/mpris/MediaPlayer2', 'org.mpris.MediaPlayer2.Player', 'CanSeek']);
        if (track === trackId && r.ok && /^b false/.test(r.stdout)) {
            seekable = false;
            publish();
        }
    }

    /**
     * Run a seek or stop, showing its result at once. Each step is a playerctl argument list.
     * If a step fails the display goes back to how it was.
     */
    async function control(player, steps, change) {
        const before = { status: player.status, positionMs: position(), at: clock() };
        const mine = { id: player.id, issuedAt: before.at, at: Infinity, ...change };
        write = mine;
        Object.assign(player, change, { sampledAt: before.at });
        refresh();
        emitPosition();
        for (let i = 0; i < steps.length; i++) {
            const r = await exec('playerctl', ['-p', player.id, ...steps[i]]);
            if (r.ok)
                continue;
            if (write === mine)
                write = null;
            const now = clock();
            const playing = i === 0 && before.status === 'playing';
            const target = players.find(p => p.id === player.id);
            if (target) {
                Object.assign(target, {
                    // A pause that did happen stays.
                    status: i === 0 ? before.status : target.status,
                    positionMs: before.positionMs + (playing ? now - before.at : 0),
                    sampledAt: now,
                });
                if (stopped && stopped.id === target.id)
                    stopped = null;
                refresh();
                emitPosition();
            }
            return false;
        }
        mine.at = clock();
        return true;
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
            seekable = true;
            if (current && view)
                checkSeek(current.id, next).catch(e => console.error(`seek check: ${e.message}`));
        }
        updateLyrics();
        updateArt();
        publish();
    }

    return {
        state,
        ripArt: () => (rip ? rip.art() : null),
        /** Resolves {result, ripper}, or null if starting rips is not set up. */
        async startRip() {
            if (!ripControl)
                return null;
            const answer = await ripControl.start();
            publish();
            return answer;
        },
        subscribe(fn) {
            listeners.add(fn);
            return () => listeners.delete(fn);
        },
        setPlayers(list, at = clock()) {
            players = history(collapseTwins(list), at);
            for (const p of players) {
                p.sampledAt = at;
                if (!write || write.id !== p.id)
                    continue;
                if (at < write.at) { // polled before our command took effect
                    p.status = write.status ?? p.status;
                    p.positionMs = write.positionMs + (p.status === 'playing' ? Math.max(0, at - write.issuedAt) : 0);
                } else {
                    write = null;
                }
            }
            if (stopped) {
                const p = players.find(x => x.id === stopped.id);
                if (!p || p.status === 'playing' || trackKey(p) !== stopped.key)
                    stopped = null;
            }
            if (picked && !players.some(p => p.id === picked)) {
                // The pick survives if the other name of the same player is still there.
                const twin = players.find(p => p.aliases.includes(picked) || pickedAliases.includes(p.id));
                picked = twin ? twin.id : null;
            }
            const chosen = players.find(p => p.id === picked);
            if (chosen)
                pickedAliases = chosen.aliases;
            cd.keep(players.map(p => p.id));
            refresh();
            emitPosition();
        },
        /** Slow work done once per poll. */
        async tick() {
            if (rip) {
                // Sent on its own, so progress does not resend the whole state each second.
                const before = JSON.stringify(rip.state());
                await rip.update().catch(e => console.error(`rip: ${e.message}`));
                if (JSON.stringify(rip.state()) !== before)
                    emit('rip', rip.state());
            }
            if (ripControl) {
                await ripControl.update().catch(e => console.error(`rip control: ${e.message}`));
                publish();
            }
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
                pickedAliases = players.find(p => p.id === picked).aliases;
                refresh();
                emitPosition();
                return true;
            }
            if (!current)
                return false;
            if (cmd.action === 'seek') {
                // A late seek must never land on the next song.
                if (!view || cmd.trackId !== trackId || !seekable || !view.durationMs ||
                    !(cmd.positionMs >= 0 && cmd.positionMs <= view.durationMs))
                    return false;
                return control(current, [['position', (cmd.positionMs / 1000).toFixed(3)]],
                    { positionMs: Math.round(cmd.positionMs) });
            }
            if (cmd.action === 'stop') {
                // Not `playerctl stop`: VLC then drops its metadata and leaves the list.
                const player = current;
                const steps = player.status === 'playing' ? [['pause']] : [];
                steps.push(['position', '0']);
                stopped = { id: player.id, key: trackKey(player) };
                picked = player.id; // stays shown until the user switches source
                pickedAliases = player.aliases;
                return control(player, steps, { positionMs: 0, status: 'paused' });
            }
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
