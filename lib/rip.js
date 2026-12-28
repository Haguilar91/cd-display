// Shows the state of a running CD rip. Read only: it never starts, stops or slows a rip.
// Primary source is the status file written by the CD Mode extension; without one, the
// running cdparanoia (or ffmpeg) of the current user is recognised through /proc.
import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeDiscId, lookupDisc, pad2, tocFromEntries } from './cd.js';

const TOC_SCRIPT = fileURLToPath(new URL('./toc.py', import.meta.url));
const MAX_STATUS = 8192;
const STALE_MS = 30000; // a "running" status file older than this is not believed
const RECENT_MS = 10000; // a finished status file this young is still news
const GAP_MS = 90000; // between tracks, with the rip folder still there
const END_MS = 10000; // how long the outcome is reported
const ETA_AFTER_MS = 20000;
const RETRY_MS = 60000;

const DEVICE = /^\/dev\/sr\d+$/;
const STAGES = ['lookup', 'reading', 'encoding'];
const STATES = ['running', 'done', 'cancelled', 'failed'];

const text = v => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 200) : '');
const count = v => (Number.isInteger(v) && v >= 0 && v <= 99 ? v : null);

/** Check the status file's shape. Returns the clean record or null. */
export function parseStatus(json) {
    let d;
    try {
        d = JSON.parse(json);
    } catch {
        return null;
    }
    if (!d || d.version !== 1 || !STATES.includes(d.state) || !STAGES.includes(d.stage) ||
        count(d.track) === null || count(d.total) === null || !DEVICE.test(d.device) ||
        !Number.isFinite(d.startedAt) || !Number.isFinite(d.updatedAt))
        return null;
    return {
        state: d.state, stage: d.stage, track: d.track, total: d.total, device: d.device,
        startedAt: d.startedAt, updatedAt: d.updatedAt, hdcd: d.hdcd === true,
        title: text(d.title), album: text(d.album), artist: text(d.artist), error: text(d.error),
    };
}

export const isFresh = (status, now) => Math.abs(now - status.updatedAt) <= STALE_MS;

/** The track file of a rip, only in exactly the shape the ripper uses. */
function ripWav(path, cacheDir) {
    const prefix = `${join(cacheDir, 'cd-mode')}/`;
    if (typeof path !== 'string' || !path.startsWith(prefix))
        return null;
    const m = /^(rip-[0-9a-f]{8})\/t([1-9]\d?)\.wav$/.exec(path.slice(prefix.length));
    return m ? { wav: path, dir: prefix + m[1], track: Number(m[2]) } : null;
}

/** What one process says about a rip, from its argument list. */
export function matchProcess(argv, cacheDir) {
    const program = basename(argv[0] || '');
    if (program === 'cdparanoia') {
        if (argv.length !== 6 || argv[1] !== '-d' || !DEVICE.test(argv[2]) || argv[3] !== '-w')
            return null;
        const file = ripWav(argv[5], cacheDir);
        return file && argv[4] === String(file.track) ? { ...file, stage: 'reading', device: argv[2] } : null;
    }
    if (program === 'ffmpeg') {
        const i = argv.indexOf('-i');
        const file = i > 0 ? ripWav(argv[i + 1], cacheDir) : null;
        if (!file)
            return null;
        // The HDCD test of the first track writes nowhere and belongs to reading it.
        const test = argv[argv.length - 1] === '-';
        return { ...file, stage: test ? 'reading' : 'encoding', device: null,
            hdcd: !test && argv.includes('hdcd') };
    }
    return null;
}

/** Look for the user's own rip processes. cdparanoia wins over ffmpeg. */
export async function scanProc(procDir, cacheDir, uid) {
    let names;
    try {
        names = await readdir(procDir);
    } catch {
        return null;
    }
    const found = await Promise.all(names.filter(n => /^\d+$/.test(n)).map(async name => {
        const dir = join(procDir, name);
        try {
            const comm = (await readFile(join(dir, 'comm'), 'utf8')).trim();
            if ((comm !== 'cdparanoia' && comm !== 'ffmpeg') || (await stat(dir)).uid !== uid)
                return null;
            const argv = (await readFile(join(dir, 'cmdline'), 'utf8')).split('\0');
            argv.pop();
            return matchProcess(argv, cacheDir);
        } catch {
            return null; // gone meanwhile
        }
    }));
    const matches = found.filter(Boolean);
    return matches.find(m => m.device) || matches[0] || null;
}

const bytesFor = sectors => sectors * 2352 + 44;

/** 0 to 1: how much of the current track has been read. */
export function trackFraction(size, sectors) {
    return sectors > 0 && size >= 0 ? Math.min(1, size / bytesFor(sectors)) : null;
}

/** Finished sectors plus the current part, over all audio sectors. toc is the audio tracks. */
export function overallFraction(toc, track, part) {
    if (!toc || !toc.length)
        return null;
    let done = 0;
    let all = 0;
    for (const t of toc) {
        all += t.length;
        if (t.number < track)
            done += t.length;
        else if (t.number === track)
            done += t.length * part;
    }
    return all ? Math.min(1, done / all) : null;
}

export function createRip({ exec, clock = Date.now, procDir = '/proc',
    runtimeDir = process.env.XDG_RUNTIME_DIR || '',
    cacheDir = process.env.XDG_CACHE_HOME || join(homedir(), '.cache'),
    uid = process.getuid(), online = true, fetch = globalThis.fetch, loadArt = async () => null,
    delaysMs, sleep, onChange = () => {} } = {}) {
    let job = null; // the rip being watched
    let ended = null; // {snapshot, until}
    let endedId = '';
    let snapshot = null;
    let lastJson = 'null';
    let art = null; // {body, type, version}
    let busy = false;

    async function readStatus() {
        if (!runtimeDir)
            return null;
        const path = join(runtimeDir, 'cd-mode', 'status.json');
        try {
            const info = await lstat(path);
            if (!info.isFile() || info.uid !== uid || info.size > MAX_STATUS)
                return null;
            return parseStatus(await readFile(path, 'utf8'));
        } catch {
            return null;
        }
    }

    /** The newest file of this track in any rip folder. */
    async function findWav(track) {
        const root = join(cacheDir, 'cd-mode');
        let best = null;
        try {
            for (const name of await readdir(root)) {
                if (!/^rip-[0-9a-f]{8}$/.test(name))
                    continue;
                const wav = join(root, name, `t${track}.wav`);
                const info = await stat(wav).catch(() => null);
                if (info && (!best || info.mtimeMs > best.mtimeMs))
                    best = { wav, mtimeMs: info.mtimeMs };
            }
        } catch {
            return null;
        }
        return best && best.wav;
    }

    /** The kernel's track list only: cdparanoia would fight the rip for the drive. */
    async function readToc(j) {
        if (j.toc || clock() < j.tocAt)
            return;
        j.tocAt = clock() + 10000;
        const r = await exec('/usr/bin/python3', ['-I', TOC_SCRIPT, j.device], { timeout: 10000 });
        if (!r.ok)
            return;
        try {
            const toc = tocFromEntries(JSON.parse(r.stdout));
            if (toc && toc.audio.length) {
                j.toc = toc.audio;
                j.discId = computeDiscId(toc.disc);
            }
        } catch {
            // try again later
        }
    }

    /** Names and cover, in the background. */
    function lookup(j) {
        if (!online || !j.discId || j.looking || j.info || clock() < j.lookupAt)
            return;
        j.looking = true;
        (async () => {
            const info = await lookupDisc(j.discId, { fetch, delaysMs, sleep, stillWanted: () => job === j });
            if (!info.found) {
                j.lookupAt = info.failed ? clock() + RETRY_MS : Infinity;
                return;
            }
            j.info = info;
            for (const [kind, id] of [['release', info.releaseId], ['release-group', info.releaseGroupId]]) {
                if (!id || job !== j)
                    continue;
                const url = `https://coverartarchive.org/${kind}/${encodeURIComponent(id)}/front-500`;
                const loaded = await loadArt(url);
                if (loaded && job === j) {
                    art = { ...loaded, version: createHash('sha1').update(url).digest('hex').slice(0, 12) };
                    break;
                }
            }
        })().catch(e => console.error(`rip lookup: ${e.message}`)).finally(() => {
            j.looking = false;
        });
    }

    /** What is happening now, or null. */
    async function observe(file) {
        const now = clock();
        if (file && file.state === 'running' && isFresh(file, now))
            return { ...file, id: `file:${file.startedAt}`, source: 'file' };
        const found = await scanProc(procDir, cacheDir, uid);
        if (found) {
            const device = found.device || (job && job.dir === found.dir ? job.device : null);
            return { source: 'proc', id: `proc:${found.dir}`, stage: found.stage, track: found.track,
                device, dir: found.dir, wav: found.wav, hdcd: Boolean(found.hdcd) };
        }
        if (job && job.source === 'proc' && now - job.seenAt < GAP_MS &&
            await stat(job.dir).then(s => s.isDirectory(), () => false))
            return { source: 'proc', id: job.id, stage: job.stage === 'lookup' ? 'lookup' : 'encoding',
                track: job.track, device: job.device, dir: job.dir, wav: job.wav, hdcd: job.hdcd, gap: true };
        return null;
    }

    async function progress(o) {
        const now = clock();
        if (!job || job.id !== o.id) {
            job = { id: o.id, device: o.device, toc: null, discId: null, tocAt: 0, info: null,
                looking: false, lookupAt: 0, hdcd: false, first: null, eta: null, seenAt: now };
            art = null;
            ended = null;
        }
        Object.assign(job, { source: o.source, stage: o.stage, track: o.track, dir: o.dir, wav: o.wav,
            device: o.device || job.device, hdcd: job.hdcd || o.hdcd });
        if (!o.gap)
            job.seenAt = now;
        if (job.device)
            await readToc(job);
        lookup(job);

        const toc = job.toc;
        const tocTrack = toc ? toc.find(t => t.number === o.track) : null;
        let trackPart = null;
        if (o.stage === 'reading' && tocTrack) {
            const wav = o.wav || await findWav(o.track);
            const info = wav ? await stat(wav).catch(() => null) : null;
            trackPart = info ? trackFraction(info.size, tocTrack.length) : null;
        }
        const total = toc ? toc[toc.length - 1].number : o.total || 0;
        // Lookups happen before the first track, or again after the last one.
        const lookedUpLate = o.stage === 'lookup' && o.track > 0 && o.track >= total;
        const part = o.stage === 'encoding' || lookedUpLate ? 1 : trackPart || 0;
        const overall = overallFraction(toc, o.track, part);

        let eta = null;
        if (overall !== null && o.stage !== 'lookup') {
            if (!job.first)
                job.first = { at: now, overall };
            const took = now - job.first.at;
            const gained = overall - job.first.overall;
            if (took >= ETA_AFTER_MS && gained > 0)
                eta = Math.round((1 - overall) * took / gained / 5000) * 5;
        }

        const info = job.info;
        const named = info && info.tracks[o.track];
        return {
            id: job.id,
            state: 'running',
            stage: o.stage,
            track: o.track,
            total,
            tracksDone: lookedUpLate ? total : Math.max(0, o.track - 1),
            title: o.title || (named && named.title) || (o.track ? `Track ${pad2(o.track)}` : ''),
            album: o.album || (info && info.album) || 'Audio CD',
            artist: o.artist || (info && info.albumArtist) || '',
            hdcd: job.hdcd,
            trackPercent: trackPart === null ? null : Math.floor(trackPart * 100),
            percent: overall === null ? null : Math.floor(overall * 100),
            etaS: eta,
            error: '',
            artVersion: art ? art.version : null,
        };
    }

    /** The rip is over. Without the status file nobody knows how it went. */
    function finish(base, state, error = '') {
        const snap = { ...base, state, stage: null, trackPercent: null, etaS: null, error,
            tracksDone: state === 'done' ? base.total : base.tracksDone,
            percent: state === 'done' ? 100 : base.percent };
        ended = { snapshot: snap, until: clock() + END_MS };
        endedId = base.id;
        job = null;
        return snap;
    }

    async function step() {
        const file = await readStatus();
        const now = clock();
        const o = await observe(file);
        const over = file && file.state !== 'running' ? `file:${file.startedAt}` : '';
        if (o) {
            snapshot = await progress(o);
            return;
        }
        if (job) {
            if (over && (job.source === 'file' ? job.id === over : now - file.updatedAt < RECENT_MS))
                snapshot = finish({ ...snapshot, id: over, hdcd: snapshot.hdcd || file.hdcd,
                    total: file.total || snapshot.total }, file.state, file.error);
            else
                snapshot = finish(snapshot, 'ended');
            return;
        }
        // A rip that began and ended between two looks.
        if (over && over !== endedId && now - file.updatedAt < RECENT_MS) {
            snapshot = finish({ id: over, track: file.track, total: file.total,
                tracksDone: Math.max(0, file.track - 1), title: file.title, album: file.album || 'Audio CD',
                artist: file.artist, hdcd: file.hdcd, percent: null, artVersion: null }, file.state, file.error);
            return;
        }
        if (ended && now >= ended.until) {
            ended = null;
            art = null;
        }
        snapshot = ended ? ended.snapshot : null;
    }

    return {
        /** Call once per poll; overlapping calls are ignored. */
        async update() {
            if (busy)
                return;
            busy = true;
            try {
                await step();
                const json = JSON.stringify(snapshot);
                if (json !== lastJson) {
                    lastJson = json;
                    onChange(snapshot);
                }
            } finally {
                busy = false;
            }
        },
        state: () => snapshot,
        art: () => art,
        busy: () => job !== null,
    };
}
