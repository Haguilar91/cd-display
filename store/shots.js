#!/usr/bin/env node
// Takes the store's 800x480 screenshots from the built page in demo mode, with headless Chromium.
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { bundleFiles } from './build.js';

// 4-visualizer.png is docs/images/visualizer.png: which preset runs is chance, so it was picked by eye.
const SHOTS = [
    ['1-cd', 'demo=cdonly'], ['2-art', 'demo=1&view=art'], ['3-lyrics', 'demo=1&view=lyrics&t=54'],
    ['5-rip', 'demo=rip&view=rip'],
];
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2', '.svg': 'image/svg+xml' };

const files = new Map((await bundleFiles()).map(f => [f.name, f.data]));
const server = http.createServer((req, res) => {
    const name = new URL(req.url, 'http://x').pathname.slice(1) || 'index.html';
    res.writeHead(files.has(name) ? 200 : 404, { 'Content-Type': TYPES[extname(name)] || 'application/octet-stream' });
    res.end(files.get(name));
});
await new Promise(done => server.listen(0, '127.0.0.1', done));
const out = join(dirname(fileURLToPath(import.meta.url)), 'screenshots');
await mkdir(out, { recursive: true });
const profile = await mkdtemp(join(tmpdir(), 'cd-shots-'));
try {
    for (const [name, query] of SHOTS) {
        await promisify(execFile)(process.env.CHROMIUM || 'chromium', ['--headless=new', `--user-data-dir=${profile}`,
            '--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--window-size=800,480', '--hide-scrollbars',
            '--virtual-time-budget=6000', `--screenshot=${join(out, `${name}.png`)}`,
            `http://127.0.0.1:${server.address().port}/?${query}`], { timeout: 90000 });
        console.log(`${name}.png`);
    }
} finally {
    server.close();
    await rm(profile, { recursive: true, force: true });
}
