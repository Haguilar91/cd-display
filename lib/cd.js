// Audio CD support: table of contents, MusicBrainz disc ID and names.
// parseToc, parseRelease, pad2 and the retry policy come from the CD Mode ripper.
import { createHash } from 'node:crypto';
import { readFile as nodeReadFile } from 'node:fs/promises';

export const USER_AGENT = 'cd-display/1.0';
const RETRY_DELAYS_MS = [2000, 4000, 8000, 16000];
const RETRY_STATUSES = [429, 500, 502, 503, 504];

/** Parse `cdparanoia -Q` output (stderr) into [{number, length, begin}]. */
export function parseToc(text) {
    const tracks = [];
    for (const line of text.split('\n')) {
        const m = line.match(/^\s*(\d+)\.\s+(\d+)\s+\[[^\]]*\]\s+(\d+)\s+\[/);
        if (m)
            tracks.push({ number: parseInt(m[1], 10), length: parseInt(m[2], 10), begin: parseInt(m[3], 10) });
    }
    return tracks;
}

const hex = (n, w) => (n >>> 0).toString(16).toUpperCase().padStart(w, '0');

/** MusicBrainz disc ID from a parsed TOC. */
export function computeDiscId(tracks) {
    const first = tracks[0].number;
    const last = tracks[tracks.length - 1].number;
    const lastT = tracks[tracks.length - 1];
    const leadout = lastT.begin + lastT.length + 150;
    const offsets = {};
    for (const t of tracks)
        offsets[t.number] = t.begin + 150;
    let s = hex(first, 2) + hex(last, 2) + hex(leadout, 8);
    for (let i = 1; i <= 99; i++)
        s += hex(offsets[i] || 0, 8);
    return createHash('sha1').update(s).digest('base64')
        .replace(/\+/g, '.').replace(/\//g, '_').replace(/=/g, '-');
}

function creditString(credits) {
    if (!Array.isArray(credits))
        return '';
    return credits.map(c => (c.name ?? c.artist?.name ?? '') + (c.joinphrase ?? '')).join('');
}

export function pad2(n) {
    return String(n).padStart(2, '0');
}

/** Pick a release (fewest media) containing the disc and build the info object. */
export function parseRelease(data, discId) {
    const info = { found: false, failed: false };
    let best = null;
    for (const rel of data.releases ?? []) {
        const medium = (rel.media ?? []).find(m => (m.discs ?? []).some(d => d.id === discId));
        if (!medium)
            continue;
        if (!best || (rel.media ?? []).length < (best.rel.media ?? []).length)
            best = { rel, medium };
    }
    if (!best)
        return info;
    const { rel, medium } = best;
    info.found = true;
    info.album = rel.title;
    info.albumArtist = creditString(rel['artist-credit']) || 'Unknown Artist';
    info.year = (rel.date ?? '').substring(0, 4);
    info.releaseId = rel.id;
    info.releaseGroupId = rel['release-group']?.id ?? null;
    if ((rel.media ?? []).length > 1 && (medium.title ?? '').trim() !== '')
        info.album = medium.title.trim();
    info.tracks = {};
    for (const t of medium.tracks ?? []) {
        info.tracks[parseInt(t.number, 10) || t.position] = {
            title: t.title,
            artist: creditString(t['artist-credit']) || info.albumArtist,
        };
    }
    return info;
}

const sleepMs = ms => new Promise(resolve => setTimeout(resolve, ms));

async function defaultFetchText(url, fetchImpl) {
    const res = await fetchImpl(url, {
        headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
        signal: AbortSignal.timeout(15000),
    });
    return { status: res.status, text: await res.text() };
}

/**
 * MusicBrainz lookup with retries (503/500/... and network errors).
 * info.found false + info.failed true means "could not reach"; false/false means no match.
 */
export async function lookupDisc(discId, { fetch = globalThis.fetch, delaysMs = RETRY_DELAYS_MS,
    sleep = sleepMs, stillWanted = () => true } = {}) {
    const url = `https://musicbrainz.org/ws/2/discid/${discId}?inc=recordings+artist-credits+release-groups&fmt=json`;
    const max = delaysMs.length + 1;
    let lastError = '';
    for (let attempt = 1; attempt <= max; attempt++) {
        let retry = true;
        try {
            const { status, text } = await defaultFetchText(url, fetch);
            if (status === 200)
                return parseRelease(JSON.parse(text), discId);
            if (status === 404)
                return { found: false, failed: false };
            lastError = `HTTP ${status}`;
            retry = RETRY_STATUSES.includes(status);
        } catch (e) {
            lastError = e.message;
            retry = !(e instanceof SyntaxError);
        }
        console.error(`MusicBrainz lookup failed: ${lastError} (attempt ${attempt}/${max})`);
        if (!retry || attempt === max || !stillWanted())
            break;
        await sleep(delaysMs[attempt - 1]);
    }
    return { found: false, failed: true, error: lastError };
}

export const isCdUrl = url => /^cdda:\/\//i.test(url || '');

/** Only /dev/sr<digits> is ever accepted. */
export function deviceFromUrl(url) {
    const m = /^cdda:\/\/\/*(dev\/sr\d+)(?=$|[\/#?@:])/i.exec(url || '');
    return m ? `/${m[1].toLowerCase()}` : '/dev/sr0';
}

const trackSeconds = t => t.length / 75;

/** Work out which CD track is playing. toc may be null. */
export function trackNumberFor(player, toc) {
    const valid = n => Number.isInteger(n) && n >= 1 && n <= 99 && (!toc || toc.some(t => t.number === n));
    if (valid(player.number))
        return player.number;
    let m = /\bTrack\s*0*(\d{1,2})\b/i.exec(player.title || '');
    if (m && valid(Number(m[1])))
        return Number(m[1]);
    m = /(?:#|\?|&)(?:track=|title=)?0*(\d{1,2})$/i.exec(player.url || '') ||
        /\/Track\s*0*(\d{1,2})(?:\.\w+)?$/i.exec(player.url || '');
    if (m && valid(Number(m[1])))
        return Number(m[1]);
    if (toc && player.durationMs > 0) {
        const near = toc.filter(t => Math.abs(trackSeconds(t) - player.durationMs / 1000) <= 1.5);
        if (near.length === 1)
            return near[0].number;
    }
    return null;
}

/** Does this player's track fit the cached table of contents? */
function fitsToc(player, toc) {
    if (player.number && !toc.some(t => t.number === player.number))
        return false;
    if (!(player.durationMs > 0))
        return true;
    const seconds = player.durationMs / 1000;
    const n = trackNumberFor({ ...player, durationMs: 0 }, toc);
    const candidates = n ? toc.filter(t => t.number === n) : toc;
    return candidates.some(t => Math.abs(trackSeconds(t) - seconds) <= 3);
}

/**
 * Keeps the table of contents and names of the disc in the drive. update() is cheap;
 * the drive is read once per disc. onChange fires when something new is known.
 */
export function createCd({ exec, fetch = globalThis.fetch, onChange = () => {},
    readFile = nodeReadFile, delaysMs, sleep } = {}) {
    let disc = null; // {key, size, toc, discId, info}
    let reading = false;
    let checkedTrack = '';

    async function discSize(device) {
        try {
            return (await readFile(`/sys/block/${device.slice(5)}/size`, 'utf8')).trim();
        } catch {
            return '';
        }
    }

    async function load(device, key, size) {
        const d = { key, size, toc: null, discId: null, info: null };
        const r = await exec('cdparanoia', ['-d', device, '-Q'], { timeout: 30000 });
        const toc = parseToc(`${r.stderr}\n${r.stdout}`);
        disc = d;
        if (!toc.length) {
            console.error('cd: could not read the table of contents');
            return;
        }
        d.toc = toc;
        d.discId = computeDiscId(toc);
        onChange();
        lookupDisc(d.discId, { fetch, delaysMs, sleep, stillWanted: () => disc === d }).then(info => {
            if (disc !== d)
                return;
            d.info = info;
            onChange();
        });
    }

    return {
        /** Call for each poll while the shown player is on a CD. */
        async update(player) {
            if (reading)
                return;
            reading = true;
            try {
                const device = deviceFromUrl(player.url);
                const key = `${player.id}|${device}`;
                const size = await discSize(device);
                const trackKey = `${key}|${player.trackid}|${player.title}|${player.durationMs}|${player.number}`;
                const changed = !disc || disc.key !== key || disc.size !== size;
                // A failed or mismatching read is retried once per track change.
                const suspect = !changed && trackKey !== checkedTrack && (!disc.toc || !fitsToc(player, disc.toc));
                checkedTrack = trackKey;
                if (changed || suspect)
                    await load(device, key, size);
            } finally {
                reading = false;
            }
        },
        /** Forget the disc, e.g. when its player has gone. */
        keep(playerIds) {
            if (disc && !playerIds.includes(disc.key.split('|')[0]))
                disc = null;
        },
        /** Names and numbers for the player's current track. */
        describe(player) {
            const device = deviceFromUrl(player.url);
            const d = disc && disc.key === `${player.id}|${device}` && disc.toc && fitsToc(player, disc.toc) ? disc : null;
            const number = trackNumberFor(player, d ? d.toc : null);
            const info = d && d.info && d.info.found ? d.info : null;
            const named = info && number ? info.tracks[number] : null;
            const generic = !player.title || /^(audio cd\s*-?\s*)?(track\s*\d+)?$/i.test(player.title) ||
                isCdUrl(player.title) || /^sr\d+$/i.test(player.title);
            const tocTrack = d && number ? d.toc.find(t => t.number === number) : null;
            const art = [];
            if (info && info.releaseId)
                art.push(`https://coverartarchive.org/release/${encodeURIComponent(info.releaseId)}/front-500`);
            if (info && info.releaseGroupId)
                art.push(`https://coverartarchive.org/release-group/${encodeURIComponent(info.releaseGroupId)}/front-500`);
            return {
                number,
                total: d ? d.toc.length : null,
                title: named ? named.title : (generic ? (number ? `Track ${pad2(number)}` : 'Audio CD') : player.title),
                artist: named ? named.artist : player.artist,
                album: info ? info.album : player.album,
                durationMs: player.durationMs || (tocTrack ? Math.round(tocTrack.length / 75 * 1000) : 0),
                art,
            };
        },
    };
}
