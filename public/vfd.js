// Vacuum fluorescent display widgets: seven segment digits and a dot matrix line.
import { glyphs, CELL_ROWS, BASE_ROW } from './font.js';

export const TEAL = '#5ff2d6';
export const AMBER = '#ffb347';
const SVG = 'http://www.w3.org/2000/svg';

const SEGMENTS = {
    a: '12,3 52,3 56,7 49,14 17,14 9,7',
    b: '57,9 57,47 52,51 46,46 46,16',
    c: '57,57 57,95 46,88 46,58 52,53',
    d: '17,90 43,90 51,97 48,101 12,101 8,97',
    e: '3,57 8,53 14,58 14,88 3,95',
    f: '3,9 14,16 14,46 8,51 3,47',
    g: '13,52 18,46.5 42,46.5 47,52 42,57.5 18,57.5',
};
const DIGITS = {
    0: 'abcdef', 1: 'bc', 2: 'abged', 3: 'abgcd', 4: 'fgbc', 5: 'afgcd', 6: 'afgedc', 7: 'abc',
    8: 'abcdefg', 9: 'abcdfg', '-': 'g', ' ': '',
};

function svg(tag, attrs, parent) {
    const el = document.createElementNS(SVG, tag);
    for (const name of Object.keys(attrs))
        el.setAttribute(name, attrs[name]);
    if (parent)
        parent.appendChild(el);
    return el;
}

/** Seven segment readout; digits, '-', ' ' and ':'. */
export function sevenSegment(container, height) {
    let shape = '';
    let last = null;
    let cells = [];

    function build(text) {
        container.textContent = '';
        cells = [];
        let width = 0;
        for (const ch of text)
            width += ch === ':' ? 28 : 72;
        const root = svg('svg', {
            class: 'seg', height, width: Math.round((width + 6) * height / 104),
            viewBox: `-3 0 ${width + 6} 104`, 'aria-hidden': 'true',
        }, container);
        const slant = svg('g', { transform: 'translate(10 0) skewX(-6)' }, root);
        let x = 0;
        for (const ch of text) {
            const g = svg('g', { transform: `translate(${x} 0)` }, slant);
            if (ch === ':') {
                svg('rect', { class: 'on', x: 6, y: 28, width: 12, height: 12 }, g);
                svg('rect', { class: 'on', x: 6, y: 66, width: 12, height: 12 }, g);
                cells.push(null);
                x += 28;
            } else {
                const cell = {};
                for (const key of Object.keys(SEGMENTS))
                    cell[key] = svg('polygon', { points: SEGMENTS[key] }, g);
                cells.push(cell);
                x += 72;
            }
        }
    }

    return {
        set(text) {
            if (text === last)
                return;
            last = text;
            const next = text.replace(/[^:]/g, '8');
            if (next !== shape) {
                shape = next;
                build(text);
            }
            container.setAttribute('aria-label', text);
            for (let i = 0; i < text.length; i++) {
                if (!cells[i])
                    continue;
                const lit = DIGITS[text[i]] || '';
                for (const key of Object.keys(cells[i]))
                    cells[i][key].setAttribute('class', lit.indexOf(key) >= 0 ? 'on' : 'off');
            }
        },
    };
}

/**
 * One line of dot matrix text. Short text stays still; long text scrolls a dot column
 * at a time with a pause at each end. Text is pre-rendered and only moved afterwards.
 */
export function dotLine(container, { pitch, color = TEAL, center = false, ghost = true, reduced = false }) {
    const pad = pitch * 2;
    const height = CELL_ROWS * pitch;
    const cell = 6 * pitch;
    let text = null;
    let scale = 1;
    let animation = null;
    let pager = null;
    container.classList.add('dots');
    container.style.height = `${height}px`;
    const back = document.createElement('canvas');
    back.className = 'ghost';
    const moving = document.createElement('canvas');
    moving.className = 'ink';
    container.appendChild(back);
    container.appendChild(moving);

    function size(canvas, w, h) {
        canvas.width = Math.ceil(w * scale);
        canvas.height = Math.ceil(h * scale);
        canvas.style.width = `${w}px`;
        canvas.style.height = `${h}px`;
        const ctx = canvas.getContext('2d');
        ctx.setTransform(scale, 0, 0, scale, 0, 0);
        return ctx;
    }

    function dot(ctx, x, y) {
        const side = pitch - Math.max(0.8, pitch * 0.18);
        ctx.fillRect(x, y, side, side);
    }

    function drawGhost(width) {
        const ctx = size(back, width, height);
        if (!ghost)
            return;
        ctx.fillStyle = color;
        ctx.globalAlpha = 0.07;
        for (let c = 0; c + 5 * pitch <= width; c += cell) {
            for (let y = BASE_ROW; y < BASE_ROW + 7; y++) {
                for (let x = 0; x < 5; x++)
                    dot(ctx, c + x * pitch, y * pitch);
            }
        }
    }

    // Draw the lit dots once, then add the glow in a single blurred copy.
    function drawInk(list, value) {
        const font = `bold ${Math.round(pitch * 7.6)}px "Roboto Condensed", "Noto Sans Condensed", "DejaVu Sans Condensed", "Arial Narrow", sans-serif`;
        let width;
        if (list) {
            width = Math.max(1, list.length * cell - pitch);
        } else {
            const probe = back.getContext('2d');
            probe.save();
            probe.font = font;
            width = Math.ceil(probe.measureText(value).width);
            probe.restore();
        }
        const flat = document.createElement('canvas');
        const fctx = size(flat, width + pad * 2, height + pad * 2);
        fctx.fillStyle = color;
        if (list) {
            list.forEach((rows, i) => {
                rows.forEach((bits, y) => {
                    for (let x = 0; x < 5; x++) {
                        if (bits & (16 >> x))
                            dot(fctx, pad + i * cell + x * pitch, pad + y * pitch);
                    }
                });
            });
        } else {
            fctx.font = font;
            fctx.textBaseline = 'alphabetic';
            fctx.fillText(value, pad, pad + (BASE_ROW + 6) * pitch);
        }
        const ctx = size(moving, width + pad * 2, height + pad * 2);
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.shadowColor = color;
        ctx.shadowBlur = pitch * 2 * scale;
        ctx.drawImage(flat, 0, 0);
        ctx.shadowBlur = 0;
        ctx.drawImage(flat, 0, 0);
        return width;
    }

    function stop() {
        if (animation)
            animation.cancel();
        animation = null;
        clearInterval(pager);
        pager = null;
    }

    function place(x) {
        return `translate(${x - pad}px, ${-pad}px)`;
    }

    function render() {
        stop();
        const room = container.clientWidth;
        if (!room)
            return false;
        const value = String(text || '').slice(0, 200);
        const list = glyphs(value);
        const full = drawInk(list, value);
        const columns = Math.floor((room + pitch) / cell);
        const usable = columns * cell - pitch;
        const ghostWidth = usable > 0 ? usable : room;
        const left = center ? Math.floor((room - ghostWidth) / 2) : 0;
        drawGhost(ghostWidth);
        back.style.transform = `translate(${left}px, 0)`;
        const clip = `${ghostWidth}px`;
        container.style.setProperty('--clip', clip);
        if (full <= ghostWidth) {
            let x = 0;
            if (center)
                x = list ? Math.floor((ghostWidth - full) / 2 / cell) * cell : Math.floor((ghostWidth - full) / 2);
            moving.style.transform = place(left + x);
            return true;
        }
        const distance = Math.ceil((full - ghostWidth) / pitch) * pitch;
        moving.style.transform = place(left);
        if (reduced) {
            // No motion: step through the text a page at a time.
            let page = 0;
            const step = Math.max(cell, (columns - 2) * cell);
            const pages = Math.ceil(distance / step) + 1;
            pager = setInterval(() => {
                page = (page + 1) % pages;
                moving.style.transform = place(left - Math.min(distance, page * step));
            }, 3000);
            return true;
        }
        const travel = distance / (pitch * 14) * 1000;
        const pause = 2000;
        const total = travel + pause * 2;
        animation = moving.animate([
            { transform: place(left), offset: 0 },
            { transform: place(left), offset: pause / total, easing: `steps(${Math.round(distance / pitch)}, end)` },
            { transform: place(left - distance), offset: (pause + travel) / total },
            { transform: place(left - distance), offset: 1 },
        ], { duration: total, iterations: Infinity });
        return true;
    }

    let drawn = false;
    return {
        set(value) {
            const next = String(value || '');
            // Redraw if it changed, or if it could not be drawn while hidden.
            if (next === text && drawn)
                return;
            text = next;
            container.setAttribute('aria-label', next);
            drawn = render();
        },
        rescale(k) {
            scale = k;
            drawn = text !== null && render();
        },
    };
}
