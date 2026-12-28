// The device's loader page in a real headless Chromium, against a throwaway server.
// Skipped without Chromium, or if port 8891 (where bridgething serves webapps) is taken.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { test } from 'node:test';
import { APP } from '../carthing/install.js';
import { createServer } from '../server.js';

const CHROMIUM = process.env.CHROMIUM || 'chromium';
function missing() {
    try {
        execFileSync(CHROMIUM, ['--version'], { stdio: 'ignore' });
        return false;
    } catch {
        return 'no Chromium';
    }
}

const listen = (server, port) => new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(port, '127.0.0.1', () => ok(server.address().port));
});
const close = server => {
    server.closeAllConnections();
    return new Promise(done => server.close(done));
};

async function until(check, what, timeout = 20000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
        if (await check().catch(() => false))
            return;
        await new Promise(done => setTimeout(done, 100));
    }
    assert.fail(`timed out: ${what}`);
}

test('loader waits, moves to the PC page, and the page survives a lost link', { skip: missing(), timeout: 90000 }, async t => {
    const device = http.createServer(async (req, res) => {
        const name = new URL(req.url, 'http://x').pathname.slice(1) || 'index.html';
        try {
            const body = await readFile(join(APP, name));
            res.writeHead(200, { 'Content-Type': { '.html': 'text/html', '.js': 'text/javascript',
                '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json' }[extname(name)] });
            res.end(body);
        } catch {
            res.writeHead(404).end();
        }
    });
    try {
        await listen(device, 8891);
    } catch {
        return t.skip('port 8891 is in use');
    }
    t.after(() => close(device));

    const app = { subscribe: () => () => {}, state: () => ({ status: 'stopped', sources: [] }), art: () => null,
        command: async () => true };
    const probe = http.createServer();
    const port = await listen(probe, 0);
    await close(probe);
    let pc = null;
    const start = async () => {
        pc = createServer({ app });
        await listen(pc, port);
    };
    t.after(() => pc?.listening && close(pc));

    const profile = await mkdtemp(join(tmpdir(), 'cdd-chromium-'));
    const browser = spawn(CHROMIUM, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
        '--window-size=800,480', '--no-first-run', '--disable-gpu', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
    t.after(async () => {
        browser.kill();
        await once(browser, 'exit').catch(() => {});
        await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    });
    const debugPort = await new Promise((ok, fail) => {
        let text = '';
        browser.stderr.on('data', d => {
            text += d;
            const m = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(text);
            if (m)
                ok(m[1]);
        });
        browser.once('exit', () => fail(new Error('Chromium ended')));
    });
    const targets = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
    const ws = new WebSocket(targets.find(target => target.type === 'page').webSocketDebuggerUrl);
    await once(ws, 'open');
    t.after(() => ws.close());
    let next = 0;
    const waiting = new Map();
    const problems = [];
    ws.addEventListener('message', event => {
        const m = JSON.parse(event.data);
        if (m.id)
            waiting.get(m.id)?.(m.result);
        if (m.method === 'Runtime.exceptionThrown' || (m.method === 'Log.entryAdded' && /Content Security Policy/.test(m.params.entry.text)))
            problems.push(JSON.stringify(m.params).slice(0, 300));
    });
    const call = (method, params = {}) => new Promise(done => {
        waiting.set(++next, done);
        ws.send(JSON.stringify({ id: next, method, params }));
    });
    const run = async expression => (await call('Runtime.evaluate', { expression, returnByValue: true })).result.value;
    await call('Runtime.enable');
    await call('Log.enable');

    await call('Page.navigate', { url: `http://127.0.0.1:8891/?port=${port}` });
    await until(() => run('!!document.getElementById("sign")'), 'loader');
    // Nothing there yet: it stays, and keeps looking.
    await new Promise(done => setTimeout(done, 2500));
    assert.equal(await run('location.host'), '127.0.0.1:8891');
    assert.match(await run('document.body.textContent'), /Waiting for CD Display/);

    await start();
    await until(() => run(`location.href === "http://localhost:${port}/?device=1" && document.body.classList.contains("device")`), 'the PC page');
    await until(() => run('document.fonts.check(\'20px "CD Condensed"\') && [...document.fonts].some(f => f.family.includes("CD Condensed") && f.status === "loaded")'), 'the bundled font');
    const shownText = () => run('document.body.innerText');
    await until(async () => !(await shownText()).includes('Reconnecting'), 'connected');

    await close(pc);
    await until(async () => (await shownText()).includes('Reconnecting'), 'NO SIGNAL');
    await start();
    await until(async () => !(await shownText()).includes('Reconnecting'), 'reconnected');
    // The loader is not in the history, so "back" cannot bounce through it.
    assert.equal((await call('Page.getNavigationHistory')).entries.filter(e => e.url.includes('8891')).length, 0);
    assert.deepEqual(problems, []);
});
