// The RIP view and its readout. Status only: there is nothing here to start or stop a rip.
import { sevenSegment, dotLine, AMBER } from './vfd.js';

const $ = id => document.getElementById(id);
const STAGES = { lookup: 'LOOKING UP DISC', reading: 'READING', encoding: 'ENCODING' };
const OUTCOMES = { done: 'RIP COMPLETE', cancelled: 'RIP CANCELLED', failed: 'RIP FAILED', ended: 'RIP ENDED' };
const two = n => (n < 10 ? `0${n}` : String(n));

/** The legend readout, e.g. "RIP 05/12 42%". */
export function ripReadout(rip) {
    if (!rip)
        return '';
    if (rip.state !== 'running')
        return OUTCOMES[rip.state] || 'RIP ENDED';
    let text = 'RIP';
    if (rip.track && rip.total)
        text += ` ${two(rip.track)}/${two(rip.total)}`;
    if (rip.percent !== null && rip.percent !== undefined && rip.track)
        text += ` ${rip.percent}%`;
    return text;
}

export function ripHeadline(rip) {
    return rip.state === 'running' ? STAGES[rip.stage] || 'RIPPING' : OUTCOMES[rip.state] || 'RIP ENDED';
}

export function timeLeft(seconds) {
    if (seconds === null || seconds === undefined)
        return '';
    return seconds < 90 ? 'ABOUT 1 MIN LEFT' : `ABOUT ${Math.round(seconds / 60)} MIN LEFT`;
}

function setText(id, text) {
    const el = $(id);
    if (el.textContent !== text)
        el.textContent = text;
}

export function createRipView({ reduced, register }) {
    const headline = register(dotLine($('rip-headline'), { pitch: 4, color: AMBER, reduced }));
    const title = register(dotLine($('rip-title'), { pitch: 3, reduced }));
    const album = register(dotLine($('rip-album'), { pitch: 3, reduced }));
    const track = sevenSegment($('rip-track'), 64);
    const bars = ['rip-bar-track', 'rip-bar-disc'].map(id => {
        const cells = [];
        for (let i = 0; i < 30; i++)
            cells.push($(id).appendChild(document.createElement('i')));
        return percent => {
            const lit = Math.round((percent || 0) / 100 * cells.length);
            cells.forEach((el, i) => el.classList.toggle('on', i < lit));
        };
    });
    let artShown = null;
    let copied = false;

    function disc(rip) {
        const src = rip.artVersion ? rip.artUrl || `rip-art?v=${encodeURIComponent(rip.artVersion)}` : null;
        if (src !== artShown) {
            artShown = src;
            const img = $('rip-art');
            img.hidden = !src;
            if (src)
                img.src = src;
            else
                img.removeAttribute('src');
        }
        if (!copied) {
            copied = true;
            const ctx = $('rip-face').getContext('2d');
            ctx.drawImage($('disc-face'), 0, 0);
            ctx.drawImage($('disc-shade'), 0, 0);
        }
    }

    function calendar(rip) {
        const host = $('rip-calendar');
        const count = rip.total && rip.total <= 45 ? rip.total : 0;
        if (host.childElementCount !== count) {
            host.textContent = '';
            for (let i = 1; i <= count; i++)
                host.appendChild(document.createElement('b')).textContent = String(i);
        }
        for (let i = 0; i < count; i++) {
            host.children[i].classList.toggle('on', i + 1 <= rip.tracksDone);
            host.children[i].classList.toggle('now',
                rip.state === 'running' && i + 1 === rip.track && i + 1 > rip.tracksDone);
        }
    }

    return {
        render(rip) {
            const running = rip.state === 'running';
            disc(rip);
            setText('rip-caption', running ? 'RIPPING' : 'CD RIP');
            headline.set(ripHeadline(rip));
            const number = running ? rip.track : rip.tracksDone;
            track.set(number ? two(number) : '--');
            setText('rip-of', running ? (rip.total ? `OF ${rip.total}` : '') :
                (rip.total ? `OF ${rip.total} TRACKS` : 'TRACKS'));
            setText('rip-number-caption', running ? 'TRACK' : 'RIPPED');
            title.set(running ? rip.title : rip.error || '');
            $('rip-title').hidden = !(running ? rip.title : rip.error);
            album.set(rip.artist ? `${rip.album} – ${rip.artist}` : rip.album);
            $('rip-bars').hidden = !running;
            bars[0](rip.trackPercent);
            bars[1](rip.percent);
            const known = value => value !== null && value !== undefined;
            setText('rip-pct-track', known(rip.trackPercent) ? `${rip.trackPercent}%` :
                (rip.stage === 'encoding' ? 'ENCODE' : ''));
            setText('rip-pct-disc', known(rip.percent) ? `${rip.percent}%` : '');
            setText('rip-left', running ? timeLeft(rip.etaS) : '');
            $('rip-hdcd').classList.toggle('on', Boolean(rip.hdcd));
            calendar(rip);
        },
    };
}
