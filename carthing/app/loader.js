// Waits for the PC's CD Display (reached through the USB tunnel), then goes to it.
'use strict';

// A port in the address is for tests; the host is always this device itself.
const port = Number(new URLSearchParams(location.search).get('port')) || 8790;
const PC = `http://localhost:${port}/`;

// The CONNECT TO PC sign in a 5x7 dot matrix, one number per row.
const GLYPHS = {
    C: [14, 17, 16, 16, 16, 17, 14],
    O: [14, 17, 17, 17, 17, 17, 14],
    N: [17, 25, 25, 21, 19, 19, 17],
    E: [31, 16, 16, 30, 16, 16, 31],
    T: [31, 4, 4, 4, 4, 4, 4],
    P: [30, 17, 17, 30, 16, 16, 16],
    ' ': [0, 0, 0, 0, 0, 0, 0],
};

function sign(text) {
    const ctx = document.getElementById('sign').getContext('2d');
    const pitch = 9;
    const left = (800 - (text.length * 6 - 1) * pitch) / 2;
    for (let i = 0; i < text.length; i++) {
        for (let y = 0; y < 7; y++) {
            for (let x = 0; x < 5; x++) {
                const on = GLYPHS[text[i]][y] & (16 >> x);
                ctx.fillStyle = on ? '#5ff2d6' : 'rgba(95, 242, 214, 0.07)';
                ctx.fillRect(left + (i * 6 + x) * pitch, 20 + y * pitch, pitch - 2, pitch - 2);
            }
        }
    }
}

async function look() {
    const control = new AbortController();
    const timer = setTimeout(() => control.abort(), 900);
    try {
        const answer = await fetch(`${PC}ping`, { cache: 'no-store', signal: control.signal });
        if (answer.status === 204) {
            location.replace(`${PC}?device=1`);
            return;
        }
    } catch (e) {
        // not there yet
    } finally {
        clearTimeout(timer);
    }
    setTimeout(look, 1000);
}

sign('CONNECT TO PC');
look();
