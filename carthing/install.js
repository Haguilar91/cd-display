#!/usr/bin/env node
// Copies the CD Display webapp onto a Car Thing running bridgething, and opens it.
// The staged copy follows bridgething's scripts/bridgething-push-webapp (MIT License,
// Copyright (c) 2026 Joey Eamigh).
import { spawn as nodeSpawn } from 'node:child_process';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findDevice, KEY_CHANGED_HELP, keyChanged, knownHostsPath, prepareKnownHosts, sshOptions } from './common.js';
import { GATEWAY_PORT, switchTo } from './gateway.js';
import { zip } from './zip.js';

export const APP = join(dirname(fileURLToPath(import.meta.url)), 'app');
export const ROOT = '/var/bridgething/webapps';

export async function readManifest(app = APP) {
    return JSON.parse(await readFile(join(app, 'manifest.json'), 'utf8'));
}

/** The folder bridgething expects: the uuid without dashes. Nothing else ever reaches the shell. */
export function folderName(id) {
    const hex = String(id).replace(/-/g, '').toLowerCase();
    if (!/^[0-9a-f]{32}$/.test(hex))
        throw new Error('the manifest id is not a uuid');
    return hex;
}

// The device's shell and tools are BusyBox: keep to the basics.
export function receiveScript(name) {
    const staged = `.push.${name}`;
    return ['set -e', `cd ${ROOT}`, `rm -rf ${staged} .old.${name}`, `mkdir -p ${staged}`, `tar -xzf - -C ${staged}`,
        `if [ -d ${name} ]; then mv ${name} .old.${name}; fi`, `mv ${staged} ${name}`, `rm -rf .old.${name}`].join('; ');
}

export const removeScript = name => `rm -rf ${ROOT}/${name} ${ROOT}/.push.${name} ${ROOT}/.old.${name}`;
export const tarArgs = app => ['-czf', '-', '--owner=0', '--group=0', '-C', app, '.'];

/** Run ssh, optionally fed by a local tar. */
function run(spawn, sshArgs, tar) {
    return new Promise((ok, fail) => {
        let stderr = '';
        let waiting = tar ? 2 : 1;
        let failure = '';
        const watch = (child, what) => {
            let over = false;
            const settle = problem => {
                if (over)
                    return;
                over = true;
                failure = failure || problem;
                if (--waiting)
                    return;
                if (!failure)
                    return ok();
                fail(new Error(keyChanged(stderr) ? KEY_CHANGED_HELP : `${failure}: ${stderr.trim().split('\n').pop() || 'no message'}`));
            };
            child.stderr?.on('data', d => { stderr = (stderr + d).slice(-4000); });
            child.once('error', e => settle(`${what} could not start (${e.message})`));
            child.once('close', code => settle(code === 0 ? '' : `${what} failed (${code})`));
        };
        const ssh = spawn('ssh', sshArgs, { stdio: [tar ? 'pipe' : 'ignore', 'inherit', 'pipe'] });
        watch(ssh, 'ssh');
        if (tar) {
            const source = spawn('tar', tar, { stdio: ['ignore', 'pipe', 'pipe'] });
            ssh.stdin.on('error', () => {}); // ssh's own exit code says what happened
            source.stdout.pipe(ssh.stdin);
            watch(source, 'tar');
        }
    });
}

export function parseArgs(argv) {
    const options = { action: 'install', dryRun: false, forget: false, out: '' };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--dry-run') {
            options.dryRun = true;
        } else if (a === '--forget-key') {
            options.forget = true;
        } else if (a === '--remove' && options.action === 'install') {
            options.action = 'remove';
        } else if (a === '--zip' && options.action === 'install') {
            options.action = 'zip';
            if (argv[i + 1] && !argv[i + 1].startsWith('--'))
                options.out = argv[++i];
        } else {
            return null;
        }
    }
    return options;
}

export async function main(argv, { spawn = nodeSpawn, find = findDevice, show = switchTo, log = console.log,
    knownHosts = knownHostsPath(), app = APP } = {}) {
    const options = parseArgs(argv);
    if (!options) {
        log('Usage: node carthing/install.js [--zip [file] | --remove] [--dry-run] [--forget-key]');
        return 2;
    }
    const manifest = await readManifest(app);
    const name = folderName(manifest.id);

    if (options.action === 'zip') {
        const out = options.out || `cd-display-${String(manifest.version).replace(/[^\w.-]/g, '')}.zip`;
        const names = (await readdir(app)).sort();
        const files = await Promise.all(names.map(async n => ({ name: n, data: await readFile(join(app, n)) })));
        if (!options.dryRun)
            await writeFile(out, zip(files));
        log(`${options.dryRun ? 'would write' : 'wrote'} ${out} (${names.join(', ')})`);
        return 0;
    }

    const script = options.action === 'remove' ? removeScript(name) : receiveScript(name);
    if (options.dryRun) {
        // Nothing is looked up or contacted.
        const ssh = ['ssh', ...sshOptions(knownHosts), 'root@<car-thing>', `'${script}'`].join(' ');
        log(options.action === 'remove' ? ssh : `tar ${tarArgs(app).join(' ')} | ${ssh}`);
        if (options.action === 'install')
            log(`then ask ws://<car-thing>:${GATEWAY_PORT}/ to show ${manifest.id}`);
        return 0;
    }

    await prepareKnownHosts(knownHosts, { forget: options.forget });
    const address = await find();
    if (!address) {
        log('No Car Thing found. Is it plugged in and started? SUPERBIRD_HOST can name it.');
        return 1;
    }
    const sshArgs = [...sshOptions(knownHosts), `root@${address}`, script];
    if (options.action === 'remove') {
        await run(spawn, sshArgs);
        log('removed CD Display from the Car Thing');
        return 0;
    }
    await run(spawn, sshArgs, tarArgs(app));
    log(`copied CD Display ${manifest.version} to the Car Thing`);
    try {
        await show(address, manifest.id);
        log('opened it. Now keep "node carthing/link.js" running.');
    } catch (e) {
        log(`could not open it (${e.message}). Choose CD Display in the launcher instead.`);
    }
    return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main(process.argv.slice(2)).then(code => process.exit(code)).catch(e => {
        console.error(e.message);
        process.exit(1);
    });
}
