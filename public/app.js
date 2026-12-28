import { sevenSegment, dotLine, AMBER, TEAL } from './vfd.js';
import { createInput, VIEWS } from './input.js';
import { createRipNav } from './ripnav.js';
import { createDemo } from './demo.js';
import { glyphs } from './font.js';
import { createVisualizerView } from './vizview.js';
import { createRipView, ripReadout } from './ripview.js';
import { createRipKey, ripAnswer } from './ripkey.js';

const $ = id => document.getElementById(id);
const params = new URLSearchParams(location.search);
const rotate = params.get('rotate') === '90' ? 90 : params.get('rotate') === '270' ? 270 : 0;
const frame = params.get('frame') === '1';
const device = params.get('device') === '1'; // on the Car Thing: lighter drawing
const motion = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
const reduced = Boolean(motion && motion.matches);
const VIEW_NAMES = { cd: 'CD', art: 'ART', lyrics: 'LYRICS', viz: 'VISUALIZER', rip: 'RIP' };
const VOLUME_STEP = 0.04;

let S = null; // last state from the server
let connected = true;
let anchor = { ms: 0, at: 0 };
const nav = createRipNav(savedView(), view => {
    try {
        localStorage.setItem('cd-display.view', view);
    } catch (e) {
        // storage may be unavailable
    }
});
let demo = null;
let stageScale = 1;
let drag = null; // {trackId, ms} while the progress bar is being dragged
let rip = null; // the service's rip status
let pending = null; // shown from a started rip until its first status
let pendingTimer = null;
let starting = false;
const PENDING_MS = 90000;

function savedView() {
    let value = params.get('view');
    if (!value) {
        try {
            value = localStorage.getItem('cd-display.view');
        } catch (e) {
            value = null;
        }
    }
    // 'rip' may be asked for in the address, but is never remembered.
    return VIEWS.indexOf(value) >= 0 || value === params.get('view') ? value : 'cd';
}

/* ---------- widgets ---------- */

const lines = [];
function line(id, options) {
    const widget = dotLine($(id), Object.assign({ reduced }, options));
    lines.push(widget);
    return widget;
}

const widgets = {
    cdTitle: line('cd-title', { pitch: 4 }),
    cdArtist: line('cd-artist', { pitch: 3 }),
    artTitle: line('art-title', { pitch: 4 }),
    artArtist: line('art-artist', { pitch: 3 }),
    artAlbum: line('art-album', { pitch: 3 }),
    lyricsTitle: line('lyrics-title', { pitch: 3 }),
    notice: line('notice-text', { pitch: 8, center: true }),
    signal: line('signal-text', { pitch: 8, center: true, color: AMBER }),
    message: line('lyrics-message', { pitch: 6, center: true }),
    source: line('source-text', { pitch: 6, center: true, color: TEAL }),
    vizTitle: line('viz-title', { pitch: 3 }),
};
const digits = {
    track: sevenSegment($('cd-track'), 100),
    cdTime: sevenSegment($('cd-time'), 60),
    elapsed: sevenSegment($('t-elapsed'), 22),
    total: sevenSegment($('t-total'), 22),
    vizTrack: sevenSegment($('viz-track'), 24),
};

function segments(id, count) {
    const host = $(id);
    const list = [];
    let lit = -1;
    for (let i = 0; i < count; i++) {
        const el = document.createElement('i');
        host.appendChild(el);
        list.push(el);
    }
    return fraction => {
        const next = Math.round(Math.min(1, Math.max(0, fraction)) * count);
        if (next === lit)
            return;
        lit = next;
        list.forEach((el, i) => el.classList.toggle('on', i < next));
    };
}
const progress = segments('seek-bar', 40);
const volumeBar = segments('volume-bar', 25);

/* ---------- disc ---------- */

function drawDisc() {
    const size = 344;
    const mid = size / 2;
    const face = $('disc-face').getContext('2d');
    const ring = (ctx, r, style, width) => {
        ctx.beginPath();
        ctx.arc(mid, mid, r, 0, Math.PI * 2);
        ctx.lineWidth = width;
        ctx.strokeStyle = style;
        ctx.stroke();
    };
    const wedge = (ctx, from, to, style) => {
        ctx.beginPath();
        ctx.arc(mid, mid, mid - 3, from, to);
        ctx.arc(mid, mid, 66, to, from, true);
        ctx.closePath();
        ctx.fillStyle = style;
        ctx.fill();
    };
    const metal = face.createRadialGradient(mid, mid, 60, mid, mid, mid);
    metal.addColorStop(0, '#515b61');
    metal.addColorStop(0.55, '#7d898e');
    metal.addColorStop(1, '#4a5358');
    face.beginPath();
    face.arc(mid, mid, mid - 1, 0, Math.PI * 2);
    face.fillStyle = metal;
    face.fill();
    for (let r = 100; r < mid - 4; r += 3)
        ring(face, r, r % 9 ? 'rgba(0,0,0,0.18)' : 'rgba(255,255,255,0.12)', 1);
    // Faint uneven sectors, so the turning is visible.
    wedge(face, 0.3, 0.75, 'rgba(255,255,255,0.07)');
    wedge(face, 2.6, 2.8, 'rgba(0,0,0,0.12)');
    wedge(face, 4.1, 4.9, 'rgba(255,255,255,0.04)');
    ring(face, mid - 2, '#aab6ba', 2);

    const shade = $('disc-shade').getContext('2d');
    const hues = [285, 225, 170, 95, 45, 5];
    const step = Math.PI / 180;
    [-2.25, 0.9].forEach(centre => {
        for (let d = -34; d <= 34; d++) {
            const hue = hues[Math.min(5, Math.floor((d + 34) / 12))];
            const strength = Math.exp(-(d * d) / 320);
            shade.beginPath();
            shade.arc(mid, mid, mid - 4, centre + d * step, centre + (d + 1.2) * step);
            shade.arc(mid, mid, 100, centre + (d + 1.2) * step, centre + d * step, true);
            shade.closePath();
            shade.fillStyle = `hsla(${hue}, 85%, 70%, ${0.34 * strength})`;
            shade.fill();
        }
    });
    ring(shade, 99, 'rgba(0,0,0,0.6)', 3);
    // Clear hub and spindle hole.
    shade.beginPath();
    shade.arc(mid, mid, 30, 0, Math.PI * 2);
    shade.fillStyle = 'rgba(190,205,210,0.55)';
    shade.fill();
    ring(shade, 30, '#d4dee1', 2);
    shade.beginPath();
    shade.arc(mid, mid, 15, 0, Math.PI * 2);
    shade.fillStyle = '#050807';
    shade.fill();
    ring(shade, 15, '#5d686d', 2);
}

const spin = { angle: 0, speed: 0, frame: 0, last: 0 };
function wantSpin() {
    return !reduced && connected && nav.view() === 'cd' && S && S.status === 'playing' ? 150 : 0;
}
function turnDisc(now) {
    const dt = Math.min(0.1, (now - spin.last) / 1000);
    spin.last = now;
    const target = wantSpin();
    // On the device the disc does not coast on behind another view: one animation at a time.
    if (device && nav.view() !== 'cd')
        spin.speed = 0;
    spin.speed += (target - spin.speed) * Math.min(1, dt * 2.5);
    if (!target && spin.speed < 4) {
        spin.speed = 0;
        spin.frame = 0;
        return;
    }
    spin.angle = (spin.angle + spin.speed * dt) % 360;
    $('disc-spin').style.transform = `rotate(${spin.angle}deg)`;
    spin.frame = requestAnimationFrame(turnDisc);
}
function updateSpin() {
    if (!spin.frame && wantSpin()) {
        spin.last = performance.now();
        spin.frame = requestAnimationFrame(turnDisc);
    }
}

/* ---------- time ---------- */

function position() {
    if (!S || !S.track)
        return 0;
    let ms = anchor.ms;
    if (connected && S.status === 'playing')
        ms += performance.now() - anchor.at;
    return S.track.durationMs ? Math.min(ms, S.track.durationMs) : ms;
}

function correct(ms, hard) {
    const diff = ms - position();
    // Small differences are eased in so the clock does not visibly jump.
    anchor = { ms: !hard && Math.abs(diff) < 800 ? ms - diff * 0.75 : ms, at: performance.now() };
}

function clock(ms) {
    const s = Math.floor(ms / 1000);
    const m = Math.floor(s / 60);
    return `${m < 10 ? '0' : ''}${Math.min(m, 999)}:${s % 60 < 10 ? '0' : ''}${s % 60}`;
}

function seekable() {
    return Boolean(connected && S && S.track && S.track.durationMs && S.canSeek !== false);
}

function tick() {
    const track = S && S.track;
    const ms = position();
    const length = track ? track.durationMs : 0;
    // While dragging, the displays show where the release would go.
    const shown = drag ? drag.ms : ms;
    const time = track ? clock(shown) : '--:--';
    digits.cdTime.set(time);
    digits.elapsed.set(time);
    digits.total.set(length ? clock(length) : '--:--');
    progress(length ? shown / length : 0);
    const slider = $('seek');
    slider.setAttribute('aria-valuemax', String(Math.round(length / 1000)));
    slider.setAttribute('aria-valuenow', String(Math.round(shown / 1000)));
    slider.setAttribute('aria-valuetext', length ? `${time} of ${clock(length)}` : 'unknown');
    lyrics.follow(ms, length ? ms / length : 0);
}

/* ---------- progress bar ---------- */

function showDrag() {
    $('seek').classList.toggle('drag', Boolean(drag));
    $('t-elapsed').classList.toggle('drag', Boolean(drag));
    tick();
}

function seek(trackId, ms) {
    ripKey.disarm();
    if (nav.held())
        leaveRip();
    if (!S || !S.track || S.track.id !== trackId)
        return;
    anchor = { ms, at: performance.now() };
    post({ action: 'seek', positionMs: Math.round(ms), trackId });
    tick();
}

const slider = {
    begin() {
        if (!seekable())
            return false;
        drag = { trackId: S.track.id, ms: position() };
        return true;
    },
    preview(fraction) {
        if (!drag)
            return;
        drag.ms = fraction * S.track.durationMs;
        showDrag();
    },
    commit(fraction) {
        const held = drag;
        drag = null;
        if (held && seekable() && S.track.id === held.trackId)
            seek(held.trackId, fraction * S.track.durationMs);
        showDrag();
    },
    cancel() {
        drag = null;
        showDrag();
    },
    nudge(by) {
        if (seekable())
            seek(S.track.id, Math.min(S.track.durationMs, Math.max(0, position() + by)));
    },
};

/* ---------- lyrics ---------- */

const lyrics = (() => {
    const box = $('lyrics-box');
    const list = $('lyrics-lines');
    let key = '';
    let data = { state: 'none', lines: [] };
    let nodes = [];
    let timed = [];
    let current = -2;
    let height = 0;

    function paint(index) {
        nodes.forEach((node, i) => {
            const d = Math.abs(i - index);
            node.className = i === index ? 'd0' : d === 1 ? 'd1' : d === 2 ? 'd2' : 'far';
        });
    }

    return {
        set(trackId, next) {
            const id = `${trackId}|${next.state}|${next.lines.length}`;
            if (id === key)
                return;
            key = id;
            data = next;
            current = -2;
            list.textContent = '';
            list.style.transform = 'translateY(0)';
            const synced = next.state === 'synced';
            const plain = next.state === 'plain';
            box.className = next.state;
            nodes = (synced || plain ? next.lines : []).map(entry => {
                const node = document.createElement('p');
                node.textContent = entry.text || (synced ? '\u00b7 \u00b7 \u00b7' : '\u00a0');
                list.appendChild(node);
                return node;
            });
            timed = synced ? next.lines.map(l => l.t) : [];
            $('lyrics-unsynced').hidden = !plain;
            const message = { loading: 'LOADING', instrumental: 'INSTRUMENTAL', none: 'NO LYRICS', off: 'LYRICS OFF' }[next.state];
            $('lyrics-message').hidden = !message;
            widgets.message.set(message || '');
        },
        /** Forget measurements, e.g. after the view became visible. */
        measure() {
            current = -2;
            height = 0;
        },
        follow(ms, fraction) {
            if (nav.view() !== 'lyrics' || !nodes.length)
                return;
            if (!height)
                height = $('lyrics-box').clientHeight;
            if (data.state === 'plain') {
                const travel = Math.max(0, list.offsetHeight - height);
                list.style.transform = `translateY(${-Math.round(travel * fraction)}px)`;
                return;
            }
            let index = -1;
            while (index + 1 < timed.length && timed[index + 1] <= ms + 150)
                index++;
            if (index === current)
                return;
            current = index;
            paint(index);
            const node = nodes[Math.max(0, index)];
            list.style.transform = `translateY(${Math.round(height / 2 - node.offsetTop - node.offsetHeight / 2)}px)`;
        },
    };
})();

/* ---------- visualizer ---------- */

const visualizer = createVisualizerView({
    host: $('viz'),
    reduced,
    demo: params.has('demo'),
    scale: Number(params.get('vizscale')) || (device ? 0.4 : 0.6),
    fps: device ? 20 : 30,
    playing: () => Boolean(S && S.status === 'playing'),
});

/* ---------- render ---------- */

function setText(id, text) {
    const el = $(id);
    if (el.textContent !== text)
        el.textContent = text;
}

function lit(id, on) {
    $(id).classList.toggle('on', Boolean(on));
}

let artShown = null;
function showArt() {
    const src = S && S.track && S.artVersion ? (S.artUrl || `art?v=${encodeURIComponent(S.artVersion)}`) : null;
    if (src === artShown)
        return;
    artShown = src;
    ['disc-art', 'art-cover'].forEach(id => {
        const img = $(id);
        img.hidden = !src;
        if (src)
            img.src = src;
        else
            img.removeAttribute('src');
    });
}

const ripView = createRipView({ reduced, register: widget => { lines.push(widget); return widget; } });

function setRip(next) {
    rip = next || null;
    // Any news of a new rip replaces the placeholder.
    if (pending && rip && (rip.state === 'running' || rip.id !== pending.after))
        endPending();
}

function endPending() {
    clearTimeout(pendingTimer);
    pending = null;
}

function showMessage(text) {
    setText('rip-message', text);
    flash('rip-message', 3000);
}

/** The service accepted the rip: show its view at once. */
function started() {
    if (!(rip && rip.state === 'running')) {
        clearTimeout(pendingTimer);
        pending = {
            id: 'pending', after: rip ? rip.id : '', state: 'running', stage: 'lookup', track: 0, total: 0,
            tracksDone: 0, title: '', album: '', artist: '', hdcd: false, trackPercent: null, percent: null,
            etaS: null, error: '', artVersion: null,
        };
        pendingTimer = setTimeout(() => {
            pending = null;
            showMessage('NO RIP STATUS');
            render();
        }, PENDING_MS);
    }
    render(); // tells the navigation about the new rip
    nav.open();
    render();
}

function startRip() {
    if (starting)
        return;
    starting = true;
    const request = demo ? Promise.resolve(demo.command({ action: 'rip' })) : fetch('command', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'rip' }),
    }).then(response => response.json());
    request.then(answer => {
        const text = ripAnswer(answer, S && S.ripControl);
        if (text)
            showMessage(text);
        else
            started();
    }).catch(() => showMessage('COULD NOT START')).then(() => {
        starting = false;
    });
}

const ripRunning = () => Boolean(pending || (rip && rip.state === 'running'));

const ripKey = createRipKey({
    control: () => (connected && S ? S.ripControl : null),
    running: ripRunning,
    start: startRip,
    open: () => {
        nav.open();
        render();
    },
    message: showMessage,
    changed: () => renderRipKey(),
});

function renderRipKey() {
    const control = connected && S ? S.ripControl : null;
    const key = $('ripkey');
    const running = ripRunning();
    const onRip = $('screen').getAttribute('data-screen') === 'rip';
    if (onRip || running || !control || !control.available || getComputedStyle(key).visibility === 'hidden')
        ripKey.disarm();
    // On the RIP view it is the way out, whether or not rips can be started from here.
    key.hidden = !control && !onRip;
    key.classList.toggle('back', onRip);
    $('leg-rip').setAttribute('aria-label', onRip ? 'Back to the player' : 'Open the rip status');
    $('view-cd').classList.toggle('has-ripkey', Boolean(control));
    if (onRip) {
        key.classList.remove('armed', 'dim');
        setText('ripkey-text', 'BACK TO PLAYER');
        return;
    }
    if (!control)
        return;
    key.classList.toggle('disc', control.disc || running);
    key.classList.toggle('armed', ripKey.armed());
    key.classList.toggle('dim', !running && !control.available);
    setText('ripkey-text', running ? 'RIP STATUS' : ripKey.armed() ? 'RIP? TAP AGAIN' : 'RIP CD');
}

/** Leave the RIP view. */
function leaveRip() {
    nav.leave();
    // The RIP CD key is near this one: a double tap must not arm it.
    ripKey.rest();
    lyrics.measure();
    render();
}

function calendar(total, number) {
    const host = $('cd-calendar');
    const count = total && total <= 20 ? total : 0;
    $('cd-info').classList.toggle('no-calendar', !count);
    if (host.childElementCount !== count) {
        host.textContent = '';
        for (let i = 1; i <= count; i++) {
            const el = document.createElement('b');
            el.textContent = String(i);
            host.appendChild(el);
        }
    }
    for (let i = 0; i < count; i++)
        host.children[i].classList.toggle('on', i + 1 === number);
}

function render() {
    const track = S && S.track;
    if (connected && S)
        nav.update(pending && !(rip && rip.state === 'running') ? pending : rip, Boolean(track), S.status === 'playing');
    const ripping = connected && S ? nav.shown() : null;
    const view = nav.view();
    const screen = !connected ? 'signal' : !S ? 'blank' : view === 'rip' && ripping ? 'rip' :
        !track ? 'idle' : view === 'rip' ? nav.previous() : view;
    $('screen').setAttribute('data-screen', screen);

    const status = connected && S ? S.status : 'none';
    lit('leg-play', status === 'playing');
    lit('leg-pause', status === 'paused');
    lit('leg-cd', connected && S && S.isCd);
    lit('leg-stop', status === 'stopped');
    const usable = Boolean(connected && S && S.source);
    ['key-prev', 'key-play', 'key-stop', 'key-next'].forEach(id => { $(id).disabled = !usable; });
    $('key-play').classList.toggle('playing', status === 'playing');
    $('key-play').classList.toggle('lamp', status === 'playing');
    $('key-play').setAttribute('aria-label', status === 'playing' ? 'Pause' : 'Play');
    $('key-stop').classList.toggle('lamp', status === 'stopped');
    // A drag does not survive the track it started on.
    if (drag && (!seekable() || S.track.id !== drag.trackId)) {
        drag = null;
        $('seek').classList.remove('drag');
        $('t-elapsed').classList.remove('drag');
    }
    $('seek').classList.toggle('dim', !seekable());
    $('seek').setAttribute('aria-disabled', String(!seekable()));
    $('leg-titles').hidden = !(connected && S && S.titlesPending);
    const readout = ripReadout(ripping);
    setText('leg-rip', readout);
    setText('viz-rip', readout);
    $('leg-rip').hidden = !readout;
    $('viz-rip').hidden = !readout;
    $('legends').classList.toggle('ripping', Boolean(readout));
    $('viz-strip').classList.toggle('ripping', Boolean(readout));
    if (screen === 'rip')
        ripView.render(ripping);
    renderRipKey();
    const label = connected && S && S.source ? S.source.label : '';
    setText('leg-source', label);
    $('leg-source').hidden = !label;
    $('leg-source').setAttribute('aria-label', `Source ${label}. Switch source`);
    const volume = connected && S && typeof S.volume === 'number' ? Math.round(S.volume * 100) : null;
    lit('leg-vol', volume !== null);
    setText('leg-level', volume === null ? '' : String(volume));
    $('leg-mute').hidden = !(connected && S && S.muted);
    if (frame)
        $('dial').classList.toggle('playing', status === 'playing');
    if (frame)
        $('dial').setAttribute('aria-pressed', String(status === 'playing'));

    if (screen === 'signal')
        widgets.signal.set('NO SIGNAL');
    if (screen === 'idle')
        widgets.notice.set(S.ripControl && S.ripControl.disc ? 'AUDIO CD' : 'NO DISC');

    // The visualizer (and with it the audio capture) exists only while it is on screen.
    visualizer.show(screen === 'viz' && !document.hidden, track ? track.id : null);
    showArt();
    const title = track ? track.title : '';
    const artist = track ? track.artist : '';
    if (screen === 'cd') {
        widgets.cdTitle.set(title);
        widgets.cdArtist.set(artist);
        const n = track.number;
        digits.track.set(n ? (n < 10 ? `0${n}` : String(n)) : '--');
        setText('cd-total', track.total ? `OF ${track.total}` : '');
        calendar(S.isCd ? track.total : null, n);
    } else if (screen === 'art') {
        widgets.artTitle.set(title);
        widgets.artArtist.set(artist);
        widgets.artAlbum.set(track.album);
    } else if (screen === 'viz') {
        widgets.vizTitle.set(artist ? `${title} – ${artist}` : title);
        const n = track.number;
        digits.vizTrack.set(n ? (n < 10 ? `0${n}` : String(n)) : '--');
    } else if (screen === 'lyrics') {
        const both = artist ? `${title} – ${artist}` : title;
        // Keep the dot matrix for the title if only the artist needs a system font.
        widgets.lyricsTitle.set(!glyphs(both) && glyphs(title) ? title : both);
    }
    if (track)
        lyrics.set(track.id, S.lyrics);
    else
        lyrics.set('', { state: 'none', lines: [] });
    tick();
    updateSpin();
}

/* ---------- overlays ---------- */

const timers = {};
function flash(id, ms) {
    $(id).hidden = false;
    clearTimeout(timers[id]);
    timers[id] = setTimeout(() => { $(id).hidden = true; }, ms);
}

function showVolume() {
    if (!S || typeof S.volume !== 'number')
        return;
    volumeBar(S.volume);
    setText('volume-value', String(Math.round(S.volume * 100)));
    $('volume-mute').hidden = !S.muted;
    flash('volume', 1500);
}

function announce(caption, text) {
    setText('source-caption', caption);
    flash('source', 1500);
    widgets.source.set(text);
}

function showSource() {
    if (S && S.source)
        announce('SOURCE', S.source.label);
}

/* ---------- state ---------- */

function apply(next) {
    const before = S;
    const sameTrack = before && before.track && next.track && before.track.id === next.track.id;
    const hard = !sameTrack || before.status !== next.status || !connected;
    // Keep the old clock reading before the state changes underneath it.
    const shown = position();
    connected = true;
    S = next;
    setRip(next.rip);
    if (hard) {
        anchor = { ms: next.positionMs, at: performance.now() };
    } else {
        anchor = { ms: shown, at: performance.now() };
        correct(next.positionMs);
    }
    render();
    if (before && (before.volume !== next.volume || before.muted !== next.muted) && before.volume !== null)
        showVolume();
    if (before && before.source && next.source && before.source.id !== next.source.id)
        showSource();
}

function lost() {
    if (!connected)
        return;
    anchor = { ms: position(), at: performance.now() };
    connected = false;
    render();
}

function connect() {
    let source = null;
    let heard = performance.now();
    let retry = 0;
    const open = () => {
        retry = 0;
        heard = performance.now();
        source = new EventSource('events');
        const on = (name, fn) => source.addEventListener(name, event => {
            heard = performance.now();
            fn(JSON.parse(event.data));
        });
        on('state', apply);
        on('position', p => {
            if (!S || !S.track || S.track.id !== p.trackId || S.status !== p.status)
                return;
            correct(p.positionMs);
        });
        on('rip', next => {
            setRip(next);
            render();
        });
        on('ping', () => {});
        source.onerror = fail;
    };
    const fail = () => {
        if (source)
            source.close();
        source = null;
        lost();
        if (!retry)
            retry = setTimeout(open, 2000);
    };
    setInterval(() => {
        if (source && performance.now() - heard > 14000)
            fail();
    }, 2000);
    open();
}

/* ---------- commands ---------- */

function post(command) {
    if (demo) {
        demo.command(command);
        return Promise.resolve();
    }
    return fetch('command', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(command),
    }).catch(() => {});
}

// One volume request at a time; turns made meanwhile are added up.
const dial = { pending: 0, busy: false };
function sendVolume() {
    if (dial.busy || Math.abs(dial.pending) < 0.001)
        return;
    const delta = Math.round(Math.max(-0.1, Math.min(0.1, dial.pending)) * 100) / 100;
    dial.pending -= delta;
    dial.busy = true;
    post({ action: 'volume', delta }).then(() => {
        dial.busy = false;
        sendVolume();
    });
}

function dispatch(action) {
    ripKey.disarm();
    // The next input after a rip has ended leaves its view.
    if (nav.held()) {
        leaveRip();
        if (action.action === 'view' && !action.view)
            return;
    }
    if (action.action === 'preset') {
        visualizer.step(action.step);
    } else if (action.action === 'view') {
        let now = action.view;
        if (now)
            nav.choose(now);
        else
            now = nav.cycle();
        lyrics.measure();
        announce('VIEW', VIEW_NAMES[now] || 'PLAYER');
        render();
    } else if (action.action === 'volume') {
        dial.pending = Math.max(-0.5, Math.min(0.5, dial.pending + action.steps * VOLUME_STEP));
        sendVolume();
        showVolume();
    } else {
        if (action.action === 'source')
            showSource();
        post({ action: action.action });
    }
}

/* ---------- layout, frame, debug ---------- */

function layout() {
    const box = $('device');
    const w = frame ? 940 : 800;
    const h = frame ? 590 : 480;
    const upright = rotate !== 0;
    stageScale = Math.min(window.innerWidth / (upright ? h : w), window.innerHeight / (upright ? w : h));
    box.style.transform = `scale(${stageScale}) rotate(${rotate}deg)`;
    const sharp = Math.min(2, Math.max(1, (window.devicePixelRatio || 1) * stageScale));
    lines.forEach(widget => widget.rescale(sharp));
    lyrics.measure();
}

function toStage(dx, dy) {
    const x = dx / stageScale;
    const y = dy / stageScale;
    if (rotate === 90)
        return { x: y, y: -x };
    if (rotate === 270)
        return { x: -y, y: x };
    return { x, y };
}

const debugLines = [];
function debug(event, action) {
    const parts = [event.type];
    ['key', 'code', 'repeat', 'deltaX', 'deltaY', 'deltaMode', 'pointerType'].forEach(name => {
        if (event[name] !== undefined && event[name] !== '')
            parts.push(`${name}=${event[name]}`);
    });
    if (event.clientX !== undefined)
        parts.push(`at=${Math.round(event.clientX)},${Math.round(event.clientY)}`);
    parts.push(`-> ${action ? JSON.stringify(action) : 'no action'}`);
    debugLines.push(parts.join(' '));
    while (debugLines.length > 8)
        debugLines.shift();
    $('debug').textContent = debugLines.join('\n');
}

function start() {
    if (frame)
        document.body.classList.add('frame');
    if (device)
        document.body.classList.add('device');
    const input = createInput({ dispatch, toStage, rotate, onRaw: params.get('debug') === '1' ? debug : undefined });
    input.listen($('stage'));
    document.querySelectorAll('[data-control]').forEach(b => input.bindButton(b, b.getAttribute('data-control')));
    input.bindButton($('leg-source'), 'back'); // the same as the Car Thing's back button
    input.bindSeek($('seek'), slider);
    $('leg-rip').addEventListener('mousedown', event => event.preventDefault());
    $('leg-rip').addEventListener('click', () => {
        ripKey.disarm();
        if (nav.view() === 'rip') {
            leaveRip();
        } else {
            nav.open();
            render();
        }
    });
    $('ripkey').addEventListener('mousedown', event => event.preventDefault());
    $('ripkey').addEventListener('click', () => {
        if ($('screen').getAttribute('data-screen') === 'rip')
            leaveRip();
        else
            ripKey.tap();
    });
    // A held Enter must not count as the second tap.
    $('ripkey').addEventListener('keydown', event => {
        if (event.repeat)
            event.preventDefault();
    });
    if (frame)
        input.bindDial($('dial'));
    $('debug').hidden = params.get('debug') !== '1';
    drawDisc();
    layout();
    window.addEventListener('resize', layout);
    // Fallback text may be drawn before system fonts are ready.
    if (document.fonts && document.fonts.ready)
        document.fonts.ready.then(layout);
    render();
    setInterval(tick, 200);
    document.addEventListener('visibilitychange', render);
    $('viz-art').addEventListener('click', () => dispatch({ action: 'view', view: 'art' }));
    $('viz-start').addEventListener('click', () => visualizer.start());

    if (params.has('demo')) {
        demo = createDemo(params.get('demo'), apply);
        if (params.has('t'))
            demo.seek(Number(params.get('t')) * 1000);
        if (demo.offline) {
            lost();
            return;
        }
        demo.start();
        if (demo.armed)
            ripKey.tap();
        const overlay = params.get('overlay');
        if (overlay === 'volume')
            showVolume();
        if (overlay === 'source')
            showSource();
    } else {
        connect();
    }
}

start();
