import test from 'node:test';
import assert from 'node:assert/strict';
import { dotLine } from '../public/vfd.js';

// Just enough of a canvas and DOM to run the renderer.
function fakeElement() {
    const drawn = [];
    const context = new Proxy({ measureText: () => ({ width: 90 }) }, {
        get: (target, name) => target[name] ?? ((...args) => drawn.push([name, ...args])),
        set: () => true,
    });
    return {
        drawn, clientWidth: 300, style: { setProperty() {} }, classList: { add() {} },
        appendChild() {}, setAttribute() {}, getContext: () => context,
    };
}

test('dot line draws both the dot font and the system font fallback', () => {
    const made = [];
    global.document = { createElement: () => { const el = fakeElement(); made.push(el); return el; } };
    const line = dotLine(fakeElement(), { pitch: 3 });
    line.set('ab');
    assert.ok(made.some(c => c.drawn.some(d => d[0] === 'fillRect')));
    line.set('灯台');
    assert.ok(made.some(c => c.drawn.some(d => d[0] === 'fillText' && d[1] === '灯台')));
    delete global.document;
});
