import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { keyControl, createWheel, gestureControl, nextView, seekFraction, CONTROLS } from '../public/input.js';
import { glyph, glyphs } from '../public/font.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
const files = ext => readdirSync(root).filter(f => f.endsWith(ext)).map(f => [f, readFileSync(join(root, f), 'utf8')]);

// Things an old Car Thing browser (about Chromium 69) does not have.
const BANNED_JS = {
    'optional chaining': /\?\.(?!\d)/, 'nullish coalescing': /\?\?/, replaceAll: /\.replaceAll\(/,
    'Array.at': /\.at\(/, 'private fields': /(this\.#|^\s*#\w+)/m, 'top-level await': /^(const |let |var )?[^\s/].*\bawait\b|^await\b/m,
    'logical assignment': /(\|\||&&)=/, globalThis: /\bglobalThis\b/, fromEntries: /fromEntries|matchAll|allSettled/,
    'class fields': /^ {4}(static )?\w+ = .*;$(?=[\s\S]*^class )/m,
};
const BANNED_CSS = {
    'flex gap': /(^|[\s;{])(row-|column-)?gap\s*:/m, inset: /(^|[\s;{])inset\s*:/m, 'aspect-ratio': /aspect-ratio/,
    ':is/:where': /:(is|where)\(/, ':focus-visible': /:focus-visible/, nesting: /^\s+&/m, container: /@container/,
    'backdrop-filter': /backdrop-filter/, 'min/max/clamp': /\b(min|max|clamp)\(/,
};

test('public/ avoids syntax old browsers lack', () => {
    for (const [ext, rules] of [['.js', BANNED_JS], ['.css', BANNED_CSS]]) {
        for (const [file, text] of files(ext)) {
            for (const [name, pattern] of Object.entries(rules))
                assert.doesNotMatch(text, pattern, `${file}: ${name}`);
        }
    }
});

test('pages have no inline script or style, and no outside addresses', () => {
    for (const [file, text] of files('.html')) {
        assert.doesNotMatch(text, /<script(?![^>]*\bsrc=)|\sstyle=|\son\w+=|https?:\/\//i, file);
    }
    for (const [file, text] of files('.js'))
        assert.doesNotMatch(text, /innerHTML|https?:\/\/(?!www\.w3\.org)/, file);
});

test('keys map to the controls in the table', () => {
    const k = (key, extra = {}) => keyControl({ key, ...extra });
    assert.deepEqual(['ArrowUp', 'ArrowDown', 'Enter', 'Escape', '1', '2', '3', '4', 'm'].map(x => k(x).control),
        ['dialUp', 'dialDown', 'dialPress', 'back', 'preset1', 'preset2', 'preset3', 'preset4', 'top']);
    assert.equal(k('r', { ctrlKey: true }).handled, false);
    assert.equal(k('1', { altKey: true }).handled, false);
    assert.equal(k('constructor').handled, false);
    assert.equal(k('Enter', { repeat: true }).control, null);
    assert.equal(k('ArrowUp', { repeat: true }).control, 'dialUp');
    assert.equal(CONTROLS.preset4.action, 'next');
});

test('wheel: larger axis, one notch one step, small deltas accumulate', () => {
    const wheel = createWheel();
    const w = (deltaX, deltaY, deltaMode = 0) => wheel({ deltaX, deltaY, deltaMode });
    assert.equal(w(0, -100), 1);
    assert.equal(w(0, 120), -1);
    assert.equal(w(100, 5), 1);
    assert.equal(w(-53, 0), -1);
    assert.deepEqual([w(0, -15), w(0, -15), w(0, -15), w(0, -15)], [0, 0, 1, 0]);
    assert.equal(w(0, 3, 1), -3);
    assert.equal(w(0, 0), 0);
});

test('gestures: a swipe is never also a tap', () => {
    assert.equal(gestureControl(-120, 10), 'swipeLeft');
    assert.equal(gestureControl(120, 10), 'swipeRight');
    assert.equal(gestureControl(3, 2), 'tap');
    assert.equal(gestureControl(40, 0), null);
    assert.equal(gestureControl(10, -120), 'swipeUp');
    assert.equal(gestureControl(10, 120), 'swipeDown');
    assert.equal(gestureControl(90, 90), null);
});

test('dot font covers Latin accents and punctuation', () => {
    assert.ok(glyphs('ÁÉÍÓÚ áéíóúñü ¿¡ àâçèêëîïôûùÿ äöüß ãõ ÀÇÑÃÕ ‘’“” – — … «» œæø €'));
    assert.equal(glyphs('灯台'), null);
    assert.equal(glyphs('Привет'), null);
    for (let code = 32; code < 127; code++)
        assert.equal(glyph(String.fromCharCode(code)).length, 10);
});

test('the physical buttons: transport, view cycle and source', () => {
    const actions = ['preset1', 'preset2', 'preset3', 'preset4', 'top', 'back', 'dialPress', 'dialUp']
        .map(name => CONTROLS[name].action);
    assert.deepEqual(actions, ['back', 'playpause', 'stop', 'next', 'view', 'source', 'playpause', 'volume']);
    assert.deepEqual(['cd', 'art', 'lyrics', 'viz'].map(v => nextView(v)), ['art', 'lyrics', 'viz', 'cd']);
    assert.equal(CONTROLS.tap, undefined);
    assert.equal(CONTROLS.swipeUp.action, 'preset');
});

test('a progress bar position follows the page rotation', () => {
    const box = { left: 100, top: 50, width: 400, height: 40 };
    assert.equal(seekFraction({ clientX: 200, clientY: 60 }, box, 0), 0.25);
    assert.equal(seekFraction({ clientX: 900, clientY: 60 }, box, 0), 1);
    assert.equal(seekFraction({ clientX: 0, clientY: 60 }, box, 0), 0);
    const tall = { left: 0, top: 100, width: 40, height: 400 };
    assert.equal(seekFraction({ clientX: 5, clientY: 200 }, tall, 90), 0.25);
    assert.equal(seekFraction({ clientX: 5, clientY: 200 }, tall, 270), 0.75);
});

test('visualizer files keep to old syntax and need no inline code', () => {
    const viz = readFileSync(join(root, 'viz.js'), 'utf8');
    assert.doesNotMatch(viz, /=>|\bconst |\blet |\beval\(/);
});
