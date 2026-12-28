// Sample state for ?demo=..., with an invented song. Nothing here talks to the server.

const LINES = [
    'The harbour lights are counting down', 'from ninety-nine to one', '',
    'I kept your ticket in my coat', 'for ferries never run',
    'And every window on the hill', 'is tuning to the rain',
    'Hold the signal, hold it still', 'till morning comes again',
    'Glasswing, glasswing, over harbour nine', 'carry all the quiet that you find',
    'If the tide forgets the shore', 'I will draw it one more line',
    'Glasswing over harbour nine', '',
    'The radio is warm tonight', 'the dial is soft and slow',
    'Somebody left a lantern on', 'for someone down below',
];

function cover() {
    const c = document.createElement('canvas');
    c.width = c.height = 500;
    const x = c.getContext('2d');
    const sky = x.createLinearGradient(0, 0, 0, 500);
    sky.addColorStop(0, '#1b1340');
    sky.addColorStop(0.55, '#a4446a');
    sky.addColorStop(0.72, '#f2a15f');
    sky.addColorStop(0.73, '#16324a');
    sky.addColorStop(1, '#07121f');
    x.fillStyle = sky;
    x.fillRect(0, 0, 500, 500);
    x.fillStyle = '#ffe2a8';
    x.beginPath();
    x.arc(330, 300, 74, Math.PI, 0);
    x.fill();
    for (let i = 0; i < 9; i++) {
        x.fillStyle = `rgba(255, 214, 150, ${0.55 - i * 0.05})`;
        x.fillRect(330 - 74 + i * 6, 374 + i * 13, 148 - i * 12, 4);
    }
    x.fillStyle = '#0a0f1c';
    x.beginPath();
    x.moveTo(0, 365);
    x.lineTo(90, 300);
    x.lineTo(170, 365);
    x.fill();
    x.fillRect(80, 232, 20, 90);
    x.fillStyle = '#f4f0e6';
    x.font = 'bold 40px sans-serif';
    x.textAlign = 'center';
    x.fillText('SODIUM', 250, 74);
    x.fillText('WEATHER', 250, 116);
    return c.toDataURL('image/png');
}

const NAMES = ['1', 'long', 'plain', 'noart', 'nolyrics', 'instrumental', 'cd', 'cd20', 'notitles', 'paused', 'stopped', 'noseek', 'idle', 'nosignal', 'rip', 'ripplay', 'ripdone', 'ripfail',
    'cdonly', 'ripready', 'riparmed', 'ripdimmed', 'ripidle', 'riptrack'];

function ripping(art) {
    return {
        id: 'demo', state: 'running', stage: 'reading', track: 5, total: 12, tracksDone: 4,
        title: 'Lantern For Someone Down Below', album: 'Sodium Weather', artist: 'Marlowe Vantick',
        hdcd: true, trackPercent: 63, percent: 42, etaS: 260, error: '', artVersion: 'demo', artUrl: art,
    };
}

export function createDemo(name, onState) {
    const kind = NAMES.indexOf(name) >= 0 ? name : '1';
    const art = cover();
    const sources = [{ id: 'spotify', label: 'SPOTIFY' }, { id: 'vlc', label: 'VLC' }];
    const s = {
        status: 'playing',
        source: sources[kind.indexOf('cd') === 0 || kind === 'notitles' || kind === 'ripready' || kind === 'riparmed' || kind === 'ripdimmed' ? 1 : 0],
        sources,
        track: {
            id: kind, title: 'Glasswing Over Harbour Nine', artist: 'Marlowe Vantick',
            album: 'Sodium Weather', number: 4, total: null, durationMs: 214000,
        },
        positionMs: 74000,
        artVersion: 'demo',
        artUrl: art,
        lyrics: { state: 'synced', lines: LINES.map((text, i) => ({ t: 8000 + i * 9500, text })) },
        volume: 0.62,
        muted: false,
        isCd: false,
        canSeek: true,
        ripControl: { available: true, reason: '', disc: true, installed: true, ripper: 'builtin' },
    };
    const refuse = reason => Object.assign(s.ripControl, { available: false, reason });
    if (kind === 'long') {
        s.track.title = 'Der lange Weg zurück über die schlafenden Straßen – “Ñandú” (Épilogue pour un phare éteint, versão ao vivo)';
        s.track.artist = '灯台の合唱団';
        s.track.album = 'Ça ira très bien: l’été où j’ai oublié l’heure';
        s.lyrics.lines[7].text = 'Hold the signal, hold it perfectly still for as long as the longest night of the winter will let you';
    } else if (kind === 'plain') {
        s.lyrics = { state: 'plain', lines: LINES.map(text => ({ text })) };
    } else if (kind === 'noart') {
        s.artVersion = null;
        s.artUrl = null;
    } else if (kind === 'nolyrics') {
        s.lyrics = { state: 'none', lines: [] };
    } else if (kind === 'instrumental') {
        s.lyrics = { state: 'instrumental', lines: [] };
    } else if (kind === 'cd' || kind === 'cd20' || kind === 'cdonly' || kind === 'ripready' || kind === 'riparmed' || kind === 'ripdimmed') {
        s.isCd = true;
        s.track.total = kind === 'cd20' ? 20 : 12;
        if (kind === 'cdonly') // no CD Mode extension, as for most people
            s.ripControl = { available: false, reason: 'no-extension', disc: true, installed: false, ripper: '' };
        if (kind === 'ripdimmed')
            refuse('no-extension');
        if (kind === 'cd20')
            s.track.number = 17;
    } else if (kind === 'paused') {
        s.status = 'paused';
    } else if (kind === 'stopped') {
        s.status = 'stopped';
        s.positionMs = 0;
    } else if (kind === 'noseek') {
        s.canSeek = false;
    } else if (kind === 'notitles') {
        Object.assign(s.track, { title: 'Track 04', artist: '', album: '', total: 12 });
        Object.assign(s, { isCd: true, titlesPending: true, muted: true, artVersion: null, artUrl: null,
            lyrics: { state: 'none', lines: [] } });
    } else if (kind === 'ripplay' || kind === 'riptrack') {
        s.rip = ripping(art);
        refuse('busy');
    } else if (kind === 'idle' || kind === 'ripidle' || kind === 'rip' || kind === 'ripdone' || kind === 'ripfail') {
        if (kind === 'idle') {
            refuse('no-disc');
            s.ripControl.disc = false;
        } else if (kind !== 'ripidle') {
            s.rip = ripping(art);
        }
        if (kind === 'rip')
            refuse('busy');
        if (kind === 'ripdone')
            Object.assign(s.rip, { state: 'done', stage: null, track: 12, tracksDone: 12, percent: 100,
                trackPercent: null, etaS: null });
        if (kind === 'ripfail')
            Object.assign(s.rip, { state: 'failed', stage: null, trackPercent: null, etaS: null,
                error: 'Reading track 5 failed' });
        Object.assign(s, {
            status: 'none', source: null, sources: [], track: null, positionMs: 0,
            artVersion: null, artUrl: null, lyrics: { state: 'none', lines: [] },
        });
    }

    let since = performance.now();
    function send() {
        onState(JSON.parse(JSON.stringify(s)));
    }
    function position() {
        const moved = s.status === 'playing' ? performance.now() - since : 0;
        return s.track ? Math.min(s.track.durationMs, s.positionMs + moved) : 0;
    }
    return {
        offline: kind === 'nosignal',
        armed: kind === 'riparmed',
        start: send,
        seek(ms) {
            s.positionMs = ms;
            since = performance.now();
        },
        command(cmd) {
            if (cmd.action === 'rip')
                return { result: 'started', ripper: 'builtin' };
            s.positionMs = position();
            since = performance.now();
            if (cmd.action === 'volume') {
                s.volume = Math.min(1, Math.max(0, s.volume + cmd.delta));
            } else if (s.track && cmd.action === 'playpause') {
                s.status = s.status === 'playing' ? 'paused' : 'playing';
            } else if (s.track && cmd.action === 'stop') {
                s.status = 'stopped';
                s.positionMs = 0;
            } else if (s.track && cmd.action === 'seek') {
                if (cmd.trackId === s.track.id) {
                    s.positionMs = cmd.positionMs;
                    if (s.status === 'stopped' && cmd.positionMs > 1000)
                        s.status = 'paused';
                }
            } else if (cmd.action === 'source' && s.sources.length) {
                s.source = s.sources[(s.sources.findIndex(x => x.id === s.source.id) + 1) % s.sources.length];
            } else if (s.track) {
                s.positionMs = 0;
                if (cmd.action !== 'back')
                    s.track.number += cmd.action === 'next' ? 1 : -1;
                s.track.id = `${kind}-${s.track.number}`;
            }
            send();
            return null;
        },
    };
}
