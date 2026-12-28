// Audio CD support: table of contents, MusicBrainz disc ID and names.
// parseToc, parseRelease, pad2 and the retry policy come from the CD Mode ripper.
import { createHash } from 'node:crypto';
import { readFile as nodeReadFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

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

const TOC_SCRIPT = fileURLToPath(new URL('./toc.py', import.meta.url));
const LEADOUT = 170;
const SESSION_GAP = 11400; // sectors between the audio session and a data session

/**
 * Turn [[track, startSector, control]] (from toc.py) into {audio, disc}: the audio tracks,
 * and the tracks the disc ID is made of. Data tracks after the audio (Enhanced CD) are left
 * out of both; a data track before it (mixed mode) counts for the disc ID only.
 */
export function tocFromEntries(entries) {
    if (!Array.isArray(entries) || !entries.every(e => Array.isArray(e) && e.every(Number.isInteger)))
        return null;
    const leadout = entries.find(e => e[0] === LEADOUT);
    const list = entries.filter(e => e[0] >= 1 && e[0] <= 99).sort((a, b) => a[0] - b[0]);
    const isData = e => Boolean(e[2] & 4);
    let last = list.length - 1;
    while (last >= 0 && isData(list[last]))
        last--;
    if (!leadout || last < 0)
        return null;
    const disc = [];
    for (let i = 0; i <= last; i++) {
        let end = i < last ? list[i + 1][1] : leadout[1];
        if (i === last && last < list.length - 1)
            end = list[last + 1][1] - SESSION_GAP;
        if (!(end > list[i][1]))
            return null;
        disc.push({ number: list[i][0], begin: list[i][1], length: end - list[i][1] });
    }
    return { disc, audio: disc.filter((t, i) => !isData(list[i])) };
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
    const matches = [];
    for (const rel of data.releases ?? []) {
        const medium = (rel.media ?? []).find(m => (m.discs ?? []).some(d => d.id === discId));
        if (medium)
            matches.push({ rel, medium });
    }
    if (!matches.length)
        return info;
    // Fewest media first; among equals prefer one with front art and a date.
    const size = m => (m.rel.media ?? []).length;
    const score = m => (m.rel['cover-art-archive']?.front ? 2 : 0) + (m.rel.date ? 1 : 0);
    const best = [...matches].sort((a, b) => size(a) - size(b) || score(b) - score(a))[0];
    const { rel, medium } = best;
    info.others = matches.filter(m => m !== best).sort((a, b) => score(b) - score(a)).slice(0, 3)
        .map(m => ({ releaseId: m.rel.id, releaseGroupId: m.rel['release-group']?.id ?? null }));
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
        timeoutMs: 15000, // restarts the timeout after any rate limit wait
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
 * Keeps the table of contents and names of the disc in the drive. update() is cheap and
 * drives the retries; the drive is read once per disc. onChange fires when something new is known.
 */
export function createCd({ exec, fetch = globalThis.fetch, onChange = () => {}, readFile = nodeReadFile,
    online = true, clock = Date.now, retryMs = 60000, delaysMs, sleep, driveBusy = () => false } = {}) {
    let disc = null; // {key, size, toc, discId, info, ...}
    let reading = false;
    let checkedTrack = '';
    const known = new Map(); // disc ID -> found info

    async function discSize(device) {
        try {
            return (await readFile(`/sys/block/${device.slice(5)}/size`, 'utf8')).trim();
        } catch {
            return '';
        }
    }

    /** The kernel's table first; cdparanoia only if that fails, as it disturbs playback. */
    async function readToc(device) {
        const quick = await exec('/usr/bin/python3', ['-I', TOC_SCRIPT, device], { timeout: 10000 });
        if (quick.ok) {
            try {
                const toc = tocFromEntries(JSON.parse(quick.stdout));
                if (toc && toc.audio.length)
                    return toc;
            } catch {
                // fall through
            }
        }
        if (driveBusy())
            return null; // a rip has the drive
        const r = await exec('cdparanoia', ['-d', device, '-Q'], { timeout: 30000 });
        const tracks = parseToc(`${r.stderr}\n${r.stdout}`);
        return tracks.length ? { audio: tracks, disc: tracks } : null;
    }

    function lookup(d, delays) {
        d.looking = true;
        lookupDisc(d.discId, { fetch, delaysMs: delays, sleep, stillWanted: () => disc === d }).then(info => {
            d.looking = false;
            if (info.found) {
                known.set(d.discId, info);
                if (known.size > 20)
                    known.delete(known.keys().next().value);
            }
            if (disc !== d)
                return;
            d.info = info;
            // Only "could not reach" is worth another try; no match is an answer.
            d.nextLookup = info.failed ? clock() + retryMs : Infinity;
            onChange();
        });
    }

    async function load(device, key, size, failures) {
        const d = { key, size, toc: null, discId: null, info: null, looking: false,
            nextLookup: Infinity, failures, readAgainAt: Infinity };
        const toc = await readToc(device);
        disc = d;
        if (!toc) {
            d.failures++;
            d.readAgainAt = clock() + Math.min(60000, 5000 * 2 ** (d.failures - 1));
            console.error('cd: could not read the table of contents');
            return;
        }
        d.toc = toc.audio;
        d.discId = computeDiscId(toc.disc);
        d.info = known.get(d.discId) ?? null;
        onChange();
        if (online && !d.info)
            lookup(d, delaysMs);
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
                const again = !changed && !disc.toc && clock() >= disc.readAgainAt;
                // A mismatching table is read again once per track change.
                const suspect = !changed && disc.toc && trackKey !== checkedTrack && !fitsToc(player, disc.toc);
                checkedTrack = trackKey;
                if (changed || again || suspect)
                    await load(device, key, size, again ? disc.failures : 0);
                else if (online && disc.info?.failed && !disc.looking && clock() >= disc.nextLookup)
                    lookup(disc, []); // one quiet attempt, while this disc is shown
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
            const art = new Set();
            const releases = info ? [info, ...(info.others ?? [])] : [];
            // The chosen release and its group first, then the other matching releases.
            for (const list of [releases.slice(0, 1), releases.slice(1)]) {
                for (const [kind, field] of [['release', 'releaseId'], ['release-group', 'releaseGroupId']]) {
                    for (const r of list) {
                        if (r[field])
                            art.add(`https://coverartarchive.org/${kind}/${encodeURIComponent(r[field])}/front-500`);
                    }
                }
            }
            return {
                number,
                total: d ? d.toc[d.toc.length - 1].number : null,
                pending: Boolean(d && d.info && d.info.failed),
                title: named ? named.title : (generic ? (number ? `Track ${pad2(number)}` : 'Audio CD') : player.title),
                artist: named ? named.artist : player.artist,
                album: info ? info.album : player.album,
                durationMs: player.durationMs || (tocTrack ? Math.round(tocTrack.length / 75 * 1000) : 0),
                art: [...art],
            };
        },
    };
}
