// Lyrics from LRCLIB.
const BASE = 'https://lrclib.net/api';
const USER_AGENT = 'cd-display/1.0';

/** Parse LRC text into [{t (ms), text}] sorted by time. */
export function parseLrc(text) {
    let offset = 0;
    const lines = [];
    for (const raw of String(text || '').split(/\r?\n/)) {
        let rest = raw.trim();
        const off = /^\[offset:\s*([+-]?\d+)\s*\]$/i.exec(rest);
        if (off) {
            offset = Number(off[1]);
            continue;
        }
        const times = [];
        let m;
        while ((m = /^\[(\d{1,3}):([0-5]?\d)(?:[.:](\d{1,3}))?\]/.exec(rest))) {
            const frac = m[3] ? Number(m[3].padEnd(3, '0')) : 0;
            times.push(Number(m[1]) * 60000 + Number(m[2]) * 1000 + frac);
            rest = rest.slice(m[0].length).trimStart();
        }
        if (!times.length)
            continue; // blank and metadata lines
        const words = rest.replace(/<\d+:\d+(\.\d+)?>/g, '').trim();
        for (const t of times)
            lines.push({ t, text: words });
    }
    // A positive offset makes lyrics appear sooner.
    return lines.map(l => ({ t: Math.max(0, l.t - offset), text: l.text })).sort((a, b) => a.t - b.t);
}

export function normalise(s) {
    return String(s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
        .replace(/&/g, ' and ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/^the /, '');
}

function artistMatches(wanted, found) {
    const forms = s => [normalise(s), normalise(String(s || '').split(/,|;| feat\.? | ft\.? /i)[0])].filter(Boolean);
    const b = forms(found);
    return forms(wanted).some(a => b.includes(a));
}

/** First acceptable search result (artist matches, duration within 3 s), synced preferred. */
export function pickSearchResult(results, { artist, durationS }) {
    if (!Array.isArray(results) || !durationS)
        return null;
    const ok = results.filter(r => r && artistMatches(artist, r.artistName) &&
        Number.isFinite(r.duration) && Math.abs(r.duration - durationS) <= 3);
    return ok.find(r => r.syncedLyrics) || ok.find(r => r.plainLyrics || r.instrumental) || null;
}

const GENERIC_TITLE = /^(audio cd)?\s*-?\s*(track\s*\d+)?$|^unknown( title)?$|^(cdda|file|https?):\/\//i;
const GENERIC_ARTIST = /^(unknown( artist)?|audio cd|various( artists)?|\[unknown\])$/i;

export function canLookUp({ title, artist }) {
    const t = String(title || '').trim();
    const a = String(artist || '').trim();
    return Boolean(t && a && !GENERIC_TITLE.test(t) && !GENERIC_ARTIST.test(a));
}

export function toLyrics(data) {
    if (data && data.instrumental)
        return { state: 'instrumental', lines: [] };
    const synced = parseLrc(data && data.syncedLyrics);
    if (synced.some(l => l.text))
        return { state: 'synced', lines: synced.slice(0, 600) };
    const plain = String((data && data.plainLyrics) || '').split(/\r?\n/).map(s => s.trim());
    while (plain.length && !plain[plain.length - 1])
        plain.pop();
    if (plain.some(Boolean))
        return { state: 'plain', lines: plain.slice(0, 600).map(text => ({ text })) };
    return { state: 'none', lines: [] };
}

export function createLyrics({ fetch = globalThis.fetch, clock = Date.now, limit = 100 } = {}) {
    const cache = new Map();
    let blockedUntil = 0;

    function retryMs(header) {
        const seconds = Number(header);
        if (header && Number.isFinite(seconds))
            return Math.max(1000, seconds * 1000);
        const date = Date.parse(header || '');
        return Number.isFinite(date) ? Math.max(1000, date - clock()) : 30000;
    }

    async function request(path, params) {
        if (clock() < blockedUntil)
            throw Object.assign(new Error('rate limited'), { retryAfterMs: blockedUntil - clock() });
        const res = await fetch(`${BASE}${path}?${new URLSearchParams(params)}`, {
            headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
            signal: AbortSignal.timeout(10000),
        });
        if (res.status === 429) {
            const wait = retryMs(res.headers.get('retry-after'));
            blockedUntil = clock() + wait;
            throw Object.assign(new Error('rate limited'), { retryAfterMs: wait });
        }
        if (res.status === 404)
            return null;
        if (res.status !== 200)
            throw new Error(`HTTP ${res.status}`);
        return res.json();
    }

    async function find({ title, artist, album, durationS }) {
        const params = { track_name: title, artist_name: artist };
        if (album)
            params.album_name = album;
        if (durationS)
            params.duration = String(durationS);
        let data = await request('/get', params);
        if (!data) {
            const results = await request('/search', { track_name: title, artist_name: artist });
            data = pickSearchResult(results, { artist, durationS });
        }
        return toLyrics(data);
    }

    return {
        /** Resolves to {state, lines}; on failure also {failed, retryAfterMs} and nothing is cached. */
        async get(query) {
            const key = JSON.stringify([query.title, query.artist, query.album, query.durationS]);
            const hit = cache.get(key);
            if (hit) {
                cache.delete(key);
                cache.set(key, hit);
                return hit;
            }
            try {
                const result = await find(query);
                cache.set(key, result);
                while (cache.size > limit)
                    cache.delete(cache.keys().next().value);
                return result;
            } catch (e) {
                console.error(`lyrics: ${e.message}`);
                return { state: 'none', lines: [], failed: true, retryAfterMs: e.retryAfterMs || 15000 };
            }
        },
    };
}
