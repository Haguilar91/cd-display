// MusicBrainz: the request rate limit shared by the whole app, and the cover search.
import { normalise } from './lyrics.js';

const USER_AGENT = 'cd-display/1.0';
const sleepMs = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Wrap fetch so that requests start at least gapMs apart (MusicBrainz allows one a second). */
export function rateLimited(fetch, { gapMs = 1100, clock = Date.now, sleep = sleepMs } = {}) {
    let free = 0;
    return async (url, options = {}) => {
        const now = clock();
        const at = Math.max(now, free);
        free = at + gapMs;
        if (at > now)
            await sleep(at - now);
        // The timeout starts when the request does, not while it waits its turn.
        const { timeoutMs, ...rest } = options;
        return fetch(url, timeoutMs ? { ...rest, signal: AbortSignal.timeout(timeoutMs) } : rest);
    };
}

export const escapeLucene = s => String(s).replace(/[+\-&|!(){}[\]^"~*?:\\/]/g, '\\$&');

// Names made only of punctuation normalise to nothing, so compare those as written.
const same = (a, b) => (normalise(a) || String(a).trim().toLowerCase()) === (normalise(b) || String(b).trim().toLowerCase());

/** Release group IDs whose album and artist both match, albums first. */
export function matchReleaseGroups(data, { artist, album }) {
    const groups = (data && data['release-groups']) || [];
    return groups.filter(g => {
        const credits = g['artist-credit'] || [];
        const names = credits.map(c => c.name || (c.artist && c.artist.name) || '');
        const joined = credits.map((c, i) => names[i] + (c.joinphrase || '')).join('');
        return g.id && same(g.title || '', album) && [joined, ...names].some(n => n && same(n, artist));
    }).sort((a, b) => (b['primary-type'] === 'Album') - (a['primary-type'] === 'Album')).slice(0, 3).map(g => g.id);
}

/** Cover Art Archive addresses for an artist and album. Results and misses are cached. */
export function createCoverSearch({ fetch, limit = 200 }) {
    const cache = new Map();
    return async function search({ artist, album }) {
        const key = JSON.stringify([artist, album]);
        if (cache.has(key))
            return cache.get(key);
        const query = `releasegroup:"${escapeLucene(album)}" AND artist:"${escapeLucene(artist)}"`;
        const url = `https://musicbrainz.org/ws/2/release-group/?${new URLSearchParams({ query, fmt: 'json', limit: '10' })}`;
        const pending = (async () => {
            const res = await fetch(url, {
                headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' }, timeoutMs: 15000,
            });
            if (res.status !== 200)
                throw new Error(`HTTP ${res.status}`);
            return matchReleaseGroups(await res.json(), { artist, album })
                .map(id => `https://coverartarchive.org/release-group/${encodeURIComponent(id)}/front-500`);
        })().catch(e => {
            console.error(`cover search: ${e.message}`);
            cache.delete(key); // a failure is not a miss
            return [];
        });
        cache.set(key, pending);
        while (cache.size > limit)
            cache.delete(cache.keys().next().value);
        return pending;
    };
}
