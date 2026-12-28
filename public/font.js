// 5x7 bitmap font. Each glyph is five column bytes, bit 0 at the top.
// A cell is 10 rows: two for accents, seven for the letter, one below for cedillas.
export const CELL_ROWS = 10;
export const BASE_ROW = 2;

const ASCII =
    '0000000000' + '00005f0000' + '0007000700' + '147f147f14' + '242a7f2a12' + '2313086462' + '3649552250' + '0005030000' +
    '001c224100' + '0041221c00' + '082a1c2a08' + '08083e0808' + '0050300000' + '0808080808' + '0060600000' + '2010080402' +
    '3e5149453e' + '00427f4000' + '4261514946' + '2141454b31' + '1814127f10' + '2745454539' + '3c4a494930' + '0171090503' +
    '3649494936' + '064949291e' + '0036360000' + '0056360000' + '0008142241' + '1414141414' + '4122140800' + '0201510906' +
    '324979413e' + '7e1111117e' + '7f49494936' + '3e41414122' + '7f4141221c' + '7f49494941' + '7f09090101' + '3e41415132' +
    '7f0808087f' + '00417f4100' + '2040413f01' + '7f08142241' + '7f40404040' + '7f0204027f' + '7f0408107f' + '3e4141413e' +
    '7f09090906' + '3e4151215e' + '7f09192946' + '4649494931' + '01017f0101' + '3f4040403f' + '1f2040201f' + '7f2018207f' +
    '6314081463' + '0304780403' + '6151494543' + '00007f4141' + '0204081020' + '41417f0000' + '0402010204' + '4040404040' +
    '0001020400' + '2054545478' + '7f48444438' + '3844444420' + '384444487f' + '3854545418' + '087e090102' + '085454543c' +
    '7f08040478' + '00447d4000' + '2040443d00' + '007f102844' + '00417f4000' + '7c04180478' + '7c08040478' + '3844444438' +
    '7c14141408' + '081414187c' + '7c08040408' + '4854545420' + '043f444020' + '3c4040207c' + '1c2040201c' + '3c4030403c' +
    '4428102844' + '0c5050503c' + '4464544c44' + '0008364100' + '00007f0000' + '0041360800' + '0804081008';

const EXTRA = {
    '\u2018': '0004020100', '\u2019': '0005030000', '\u201a': '0050300000', '\u201c': '0403000403',
    '\u201d': '0503000503', '\u201e': '5030005030', '\u2013': '0808080808', '\u2014': '0808080808',
    '\u2026': '4000400040', '\u00ab': '0814001422', '\u00bb': '2214001408', '\u2039': '0008142200',
    '\u203a': '0022140800', '\u00bf': '30484d4020', '\u00a1': '00007d0000', '\u00b0': '0006090906',
    '\u00b7': '0000080000', '\u2022': '001c1c1c00', '\u00df': '7e01494936', '\u00e6': '2054783854',
    '\u00c6': '7e097f4941', '\u0153': '3844385458', '\u0152': '3e417f4949', '\u00f8': '583c544878',
    '\u00d8': '3e6149433e', '\u20ac': '143e554122', '\u00a3': '487e494142', '\u00d7': '2214081422',
    '\u00aa': '002629252e', '\u00ba': '0026292926', '\u0131': '00447c4000',
    '\u2212': '0808080808', '\u2010': '0008080800', '\u00a0': '0000000000',
};

// Combining marks as two 5-bit rows, leftmost column is the high bit.
const MARKS = {
    '\u0300': [0b01000, 0b00100], // grave
    '\u0301': [0b00010, 0b00100], // acute
    '\u0302': [0b00100, 0b01010], // circumflex
    '\u0303': [0b01101, 0b10110], // tilde
    '\u0308': [0b00000, 0b01010], // diaeresis
    '\u030a': [0b01110, 0b01010], // ring
    '\u030c': [0b01010, 0b00100], // caron
};
const CEDILLA = '\u0327';

function columns(hex) {
    const out = [];
    for (let i = 0; i < 10; i += 2)
        out.push(parseInt(hex.substr(i, 2), 16));
    return out;
}

function baseGlyph(ch) {
    const code = ch.charCodeAt(0);
    if (ch.length === 1 && code >= 32 && code <= 126)
        return columns(ASCII.substr((code - 32) * 10, 10));
    return Object.prototype.hasOwnProperty.call(EXTRA, ch) ? columns(EXTRA[ch]) : null;
}

/** Rows (10 numbers of 5 bits) for one composed character, or null if not in the font. */
export function glyph(ch) {
    let cols = baseGlyph(ch);
    let mark = null;
    let cedilla = false;
    let small = false;
    if (!cols) {
        const parts = ch.normalize('NFD');
        if (parts.length !== 2)
            return null;
        const letter = parts[0];
        const accent = parts[1];
        cedilla = accent === CEDILLA;
        if (!cedilla && !MARKS[accent])
            return null;
        cols = baseGlyph(letter === 'i' ? '\u0131' : letter);
        if (!cols || !/[A-Za-z]/.test(letter))
            return null;
        mark = cedilla ? null : MARKS[accent];
        small = letter >= 'a' && letter <= 'z' && !/[bdfhklt]/.test(letter);
    }
    const rows = new Array(CELL_ROWS).fill(0);
    for (let y = 0; y < 7; y++) {
        for (let x = 0; x < 5; x++) {
            if (cols[x] & (1 << y))
                rows[BASE_ROW + y] |= 16 >> x;
        }
    }
    if (mark) {
        // Lowercase letters leave their two top rows empty, so the accent sits closer.
        const top = small ? BASE_ROW : 0;
        rows[top] |= mark[0];
        rows[top + (small && !mark[0] ? 0 : 1)] |= mark[1];
    }
    if (cedilla)
        rows[CELL_ROWS - 1] |= 0b00100;
    return rows;
}

/** Glyphs for a whole string, or null if any character needs a system font. */
export function glyphs(text) {
    const out = [];
    for (const ch of String(text).normalize('NFC')) {
        const g = glyph(ch);
        if (!g)
            return null;
        out.push(g);
    }
    return out;
}
