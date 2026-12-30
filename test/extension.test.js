// The extension under the real Deno, unpacked and started as the desktop app does it, on
// whatever system runs this. Needs Deno only: no browser, shell or Linux program.
// On Linux it also runs with Deno told (by the test's own entry script) that it is elsewhere.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { bundleFiles } from '../store/build.js';
import { deno } from './deno.js';

const hello = { v: 1, t: 'hello', sid: 's', full: true };

/** Starts the extension; os: what Deno.build.os should claim instead of the truth. */
async function run(t, os) {
    const dir = await mkdtemp(join(tmpdir(), 'cdd-ext-'));
    t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    for (const { name, data } of await bundleFiles()) {
        if (!name.startsWith('extension/'))
            continue;
        await mkdir(dirname(join(dir, name)), { recursive: true });
        await writeFile(join(dir, name), data);
    }
    let entry = 'extension/desktop/main.js';
    if (os) {
        await writeFile(join(dir, 'elsewhere.js'), `Object.defineProperty(Deno, 'build', { value: { ...Deno.build, os: '${os}' } });\n` +
            `await import('./${entry}');\n`);
        entry = 'elsewhere.js';
    }
    const manifest = JSON.parse(await readFile(new URL('../store/manifest.json', import.meta.url), 'utf8'));
    const kinds = {};
    for (const permission of manifest.extension.permissions) {
        const [, kind, scope] = /^(\w+):(.+)$/.exec(permission);
        // As the desktop app does it: ~ becomes the home folder.
        (kinds[kind] ??= []).push(scope.replace(/^~(?=\/)/, homedir()));
    }
    const flags = Object.entries(kinds).map(([kind, scopes]) => `--allow-${kind}=${scopes.join(',')}`);
    await mkdir(join(dir, 'empty'));
    const env = { PATH: join(dir, 'empty'), DENO_DIR: join(dir, 'deno'), DENO_NO_PACKAGE_JSON: '1',
        DENO_NO_UPDATE_CHECK: '1', NO_COLOR: '1' };
    for (const name of ['SystemRoot', 'TEMP', 'TMP', 'USERPROFILE']) {
        if (process.env[name])
            env[name] = process.env[name];
    }
    const child = spawn(deno, ['run', '--no-prompt', ...flags, entry], { cwd: dir, env, stdio: ['pipe', 'pipe', 'pipe'] });
    t.after(() => child.kill());
    let errors = '';
    child.stderr.on('data', d => { errors += d; });
    const sent = [];
    const logs = [];
    createInterface({ input: child.stdout }).on('line', line => {
        const m = JSON.parse(line);
        if (m.t === 'device.send' && m.message.encoding === 'json')
            sent.push(m.message.data);
        else if (m.t === 'log')
            logs.push(`${m.level}: ${m.message}`);
    });
    const write = m => child.stdin.write(`${JSON.stringify(m)}\n`);
    const say = data => write({ t: 'device.message', device: 'd', message: { encoding: 'json', data } });
    const heard = async (type, timeout = 15000) => {
        for (const end = Date.now() + timeout; Date.now() < end;) {
            const found = sent.find(m => m.t === type);
            if (found)
                return found;
            await new Promise(done => setTimeout(done, 50));
        }
        throw new Error(`nothing of type ${type}; stderr: ${errors}; logs: ${logs.join('; ')}`);
    };
    write({ t: 'hello', api: 1, webapp: { id: 'x', name: 'CD Display', version: '0.3.0' }, dataDir: dir });
    write({ t: 'device.connected', device: 'd', name: 'Car Thing', config: {}, active: true });
    say(hello);
    return {
        dir, say, heard, sent, logs,
        errors: () => errors,
        async stop() {
            const gone = once(child, 'exit');
            write({ t: 'stop' });
            const [code] = await gone;
            return code;
        },
    };
}

/** Common to every system: a lookup that needs no network, a command, a polite stop. */
async function exercise(x) {
    // A generic title is never looked up, so this stays offline.
    x.say({ v: 1, t: 'lyrics', sid: 's', id: 7, title: 'Track 1', artist: 'Unknown Artist', album: '', durationS: 0 });
    assert.deepEqual(await x.heard('found'), { v: 1, t: 'found', id: 7, state: 'none', lines: [] });
    x.say({ v: 1, t: 'cmd', sid: 's', id: 1, command: { action: 'next' } });
    assert.equal((await x.heard('result')).ok, false);
    x.say({ v: 1, t: 'audio', sid: 's', on: false });
    assert.equal(await x.stop(), 0);
    assert.doesNotMatch(x.errors(), /NotCapable|Requires \w+ access|Uncaught|Module not found|error:/);
}

const elsewhere = async (t, x) => {
    assert.deepEqual(await x.heard('problem'), { v: 1, t: 'problem', linux: false, missing: [] });
    await exercise(x);
    assert.ok(!x.sent.some(m => m.t === 'state'), 'it watches no player');
    assert.deepEqual(x.logs.filter(l => /^(warn|error)/.test(l)), []);
};

test('the extension starts, answers and stops under Deno on this system', { skip: !deno && 'no Deno', timeout: 40000 }, async t => {
    const x = await run(t);
    if (process.platform !== 'linux')
        return elsewhere(t, x);
    // Linux with none of the programs: still up, and it says which are missing.
    const problem = await x.heard('problem');
    assert.equal(problem.linux, true);
    await x.heard('state');
    await exercise(x);
});

for (const os of ['darwin', 'windows']) {
    test(`Deno told it is on ${os}: no program is run or reported missing`,
        { skip: (!deno && 'no Deno') || (process.platform !== 'linux' && 'the real system is tested above'), timeout: 40000 },
        async t => elsewhere(t, await run(t, os)));
}

test('the bundle has the same names on every system', async () => {
    const names = (await bundleFiles()).map(f => f.name);
    assert.ok(names.includes('extension/desktop/main.js') && names.every(n => !n.includes('\\')), names.join(' '));
    assert.ok((await readdir(new URL('../extension', import.meta.url))).every(n => names.includes(`extension/desktop/${n}`)));
});
