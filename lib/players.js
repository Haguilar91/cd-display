// MPRIS players through playerctl.
import { spawn as nodeSpawn } from 'node:child_process';

const START = '\x1e';
const SEP = '\x1f';
const END = '\x1d';

const FIELDS = ['playerInstance', 'playerName', 'status', 'position', 'mpris:trackid',
    'mpris:artUrl', 'mpris:length', 'xesam:title', 'xesam:artist', 'xesam:album',
    'xesam:trackNumber', 'xesam:tracknumber', 'xesam:url'];

export const FORMAT = START + FIELDS.map(f => `{{${f}}}`).join(SEP) + END;

const LABELS = {
    vlc: 'VLC', spotify: 'SPOTIFY', spotifyd: 'SPOTIFY', chromium: 'CHROMIUM', chrome: 'CHROME',
    firefox: 'FIREFOX', brave: 'BRAVE', mpv: 'MPV', rhythmbox: 'RHYTHMBOX', elisa: 'ELISA',
    'plasma-browser-integration': 'BROWSER', kdeconnect: 'PHONE',
};

export function friendlyLabel(name) {
    const base = String(name).split('.')[0];
    if (Object.prototype.hasOwnProperty.call(LABELS, base))
        return LABELS[base];
    return base.replace(/[_-]+/g, ' ').trim().toUpperCase().slice(0, 16) || 'PLAYER';
}

const oneLine = s => String(s || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 500);

function nonNegative(s) {
    const n = Number(s);
    return s !== '' && s !== undefined && Number.isFinite(n) && n >= 0 && n < 1e13 ? n : null;
}

/** Parse playerctl output in FORMAT. Tolerates any missing or malformed field. */
export function parseMetadata(output) {
    const players = [];
    for (const chunk of String(output).split(START)) {
        const end = chunk.indexOf(END);
        if (end < 0)
            continue;
        const parts = chunk.slice(0, end).split(SEP);
        if (parts.length !== FIELDS.length)
            continue;
        const [instance, name, status, position, trackid, artUrl, length, title, artist, album, camel, lower, url] = parts;
        const id = instance.trim() || name.trim();
        if (!id || name.trim() === 'playerctld' || id.startsWith('playerctld'))
            continue;
        const st = status.trim().toLowerCase();
        const pos = nonNegative(position.trim());
        const len = nonNegative(length.trim());
        const num = Number(camel.trim() || lower.trim()); // VLC uses the lower case key
        players.push({
            id,
            name: name.trim() || id,
            status: st === 'playing' || st === 'paused' ? st : 'stopped',
            positionMs: pos === null ? 0 : Math.round(pos / 1000),
            trackid: oneLine(trackid),
            artUrl: artUrl.trim(),
            durationMs: len ? Math.round(len / 1000) : 0,
            title: oneLine(title),
            artist: oneLine(artist),
            album: oneLine(album),
            number: Number.isInteger(num) && num > 0 && num < 1000 ? num : null,
            url: url.trim(),
        });
    }
    return players;
}

const TWIN_FIELDS = ['trackid', 'url', 'title', 'status', 'durationMs'];

/**
 * VLC registers both `vlc` and `vlc.instance123` for one process. Keep the plain name and
 * remember the other in `aliases`. Only one instance is folded into each plain name, the
 * one closest in position, so a second real player stays listed.
 */
export function collapseTwins(players) {
    const dropped = new Map(); // instance id -> plain id
    for (const plain of players) {
        const twins = players.filter(p => p.id.startsWith(`${plain.id}.instance`) &&
            TWIN_FIELDS.every(f => p[f] === plain[f]));
        const distance = p => Math.abs(p.positionMs - plain.positionMs);
        twins.sort((a, b) => distance(a) - distance(b));
        if (twins.length)
            dropped.set(twins[0].id, plain.id);
    }
    return players.filter(p => !dropped.has(p.id)).map(p => ({
        ...p, aliases: [...dropped].filter(([, plain]) => plain === p.id).map(([id]) => id),
    }));
}

/**
 * Which player to show. A user pick wins while it exists; else the player that most
 * recently started playing; else the most recently active paused one; else any.
 */
export function selectPlayer(players, picked) {
    if (picked) {
        const p = players.find(x => x.id === picked);
        if (p)
            return p;
    }
    const newest = (list, key) => list.reduce((best, p) => (!best || (p[key] || 0) > (best[key] || 0) ? p : best), null);
    return newest(players.filter(p => p.status === 'playing'), 'startedAt') ||
        newest(players.filter(p => p.status === 'paused'), 'activeAt') ||
        newest(players, 'activeAt');
}

/** Track player history (when each started playing / was last active) across polls. */
export function createHistory() {
    const seen = new Map();
    let order = 0;
    return function update(players, now) {
        const ids = new Set(players.map(p => p.id));
        for (const id of seen.keys()) {
            if (!ids.has(id))
                seen.delete(id);
        }
        return players.map(p => {
            let h = seen.get(p.id);
            if (!h) {
                h = { order: order++, status: null, startedAt: 0, activeAt: 0 };
                seen.set(p.id, h);
            }
            if (p.status === 'playing') {
                if (h.status !== 'playing')
                    h.startedAt = now;
                h.activeAt = now;
            } else if (h.status !== p.status) {
                h.activeAt = now;
            }
            h.status = p.status;
            return { ...p, startedAt: h.startedAt, activeAt: h.activeAt, order: h.order };
        }).sort((a, b) => a.order - b.order);
    };
}

/**
 * Watch players. `playerctl --follow` is only a "something changed" hint; the once a
 * second poll is what counts. Polls never overlap.
 */
export function createWatcher({ exec, onPlayers, onTick, spawn = nodeSpawn, interval = 1000, clock = Date.now }) {
    let timer = null;
    let soon = null;
    let child = null;
    let respawn = null;
    let backoff = 500;
    let running = false;
    let again = false;
    let stopped = false;

    async function poll() {
        if (running) {
            again = true;
            return;
        }
        running = true;
        try {
            do {
                again = false;
                const started = clock();
                const r = await exec('playerctl', ['--all-players', '--ignore-player=playerctld',
                    'metadata', '--format', FORMAT]);
                const at = Math.round((started + clock()) / 2);
                const none = /No players? (found|could handle)/i.test(r.stderr);
                // A timeout or other failure with no output keeps the previous list.
                if (!stopped && (r.ok || r.stdout || none))
                    onPlayers(parseMetadata(r.stdout), at);
                if (!stopped && onTick)
                    await onTick();
            } while (again && !stopped);
        } catch (e) {
            console.error(`players: ${e.message}`);
        } finally {
            running = false;
        }
    }

    function pokeSoon(delay = 60) {
        if (soon || stopped)
            return;
        soon = setTimeout(() => {
            soon = null;
            poll();
        }, delay);
    }

    function follow() {
        if (stopped)
            return;
        const started = clock();
        let done = false;
        const retry = () => {
            // A child from before a stop must not start a second follower.
            if (done || stopped || child !== mine)
                return;
            done = true;
            child = null;
            if (clock() - started > 30000)
                backoff = 500;
            respawn = setTimeout(follow, backoff);
            backoff = Math.min(backoff * 2, 30000);
        };
        const mine = spawn('playerctl', ['--follow', '--all-players', '--ignore-player=playerctld',
            'metadata', '--format', `{{playerInstance}}{{status}}{{mpris:trackid}}{{xesam:title}}`],
            { stdio: ['ignore', 'pipe', 'ignore'] });
        child = mine;
        mine.stdout.on('data', () => pokeSoon());
        mine.on('error', retry);
        mine.on('exit', retry);
    }

    return {
        start() {
            stopped = false;
            poll();
            timer = setInterval(poll, interval);
            follow();
        },
        poke: pokeSoon,
        poll,
        stop() {
            stopped = true;
            clearInterval(timer);
            clearTimeout(soon);
            clearTimeout(respawn);
            soon = null;
            if (child)
                child.kill();
            child = null;
        },
    };
}
