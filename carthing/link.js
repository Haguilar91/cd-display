#!/usr/bin/env node
// Keeps a reverse SSH tunnel to the Car Thing, so that http://localhost:8790/ on the device is
// the CD Display service on this PC. Starts nothing else.
import { spawn as nodeSpawn } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findDevice, KEY_CHANGED_HELP, keyChanged, knownHostsPath, prepareKnownHosts, sshOptions } from './common.js';

export const FORWARD = '127.0.0.1:8790:127.0.0.1:8790';
const UP_AFTER_MS = 6000; // longer than the connect timeout: still running means connected
const STABLE_MS = 30000;
const MAX_WAIT_MS = 10000;

export const tunnelArgs = (address, knownHosts) => [
    ...sshOptions(knownHosts), '-N', '-T', '-o', 'ExitOnForwardFailure=yes', '-R', FORWARD, `root@${address}`,
];

export function createLink({ spawn = nodeSpawn, find = findDevice, knownHosts = knownHostsPath(),
    log = console.log, clock = Date.now, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
    let stopped = false;
    let child = null;
    let exited = null;
    let wake = null;
    let said = '';

    const say = text => {
        if (text !== said)
            log(text);
        said = text;
    };
    const wait = ms => new Promise(done => {
        const timer = setTimer(done, ms);
        wake = () => {
            clearTimer(timer);
            done();
        };
    });

    function connect(address) {
        return new Promise(done => {
            let stderr = '';
            child = spawn('ssh', tunnelArgs(address, knownHosts), { stdio: ['ignore', 'ignore', 'pipe'] });
            child.stderr?.on('data', d => { stderr = (stderr + d).slice(-4000); });
            const up = setTimer(() => say(`link up: the Car Thing's localhost:8790 is this PC (${address})`), UP_AFTER_MS);
            const end = () => {
                clearTimer(up);
                child = null;
                done(stderr);
            };
            child.once('exit', end);
            child.once('error', e => {
                stderr += e.message;
                end();
            });
        });
    }

    async function run() {
        let delay = 1000;
        while (!stopped) {
            let address = null;
            try {
                address = await find();
                if (!address)
                    say('waiting for the Car Thing...');
            } catch (e) {
                say(e.message);
            }
            if (stopped)
                break;
            if (!address) {
                await wait(2000);
                continue;
            }
            const started = clock();
            exited = connect(address);
            const stderr = await exited;
            if (stopped)
                break;
            if (keyChanged(stderr))
                return 'key-changed';
            if (clock() - started > STABLE_MS)
                delay = 1000;
            const last = stderr.trim().split('\n').pop();
            say(`link down${last ? `: ${last}` : ''}; trying again`);
            await wait(delay);
            delay = Math.min(delay * 2, MAX_WAIT_MS);
        }
        return 'stopped';
    }

    return {
        run,
        /** Ends the loop and the ssh process; resolves once ssh has gone. */
        async stop() {
            stopped = true;
            wake?.();
            if (!child)
                return;
            child.kill('SIGTERM');
            const hard = setTimer(() => child?.kill('SIGKILL'), 3000);
            await exited;
            clearTimer(hard);
        },
    };
}

async function main() {
    const args = process.argv.slice(2);
    if (args.some(a => a !== '--forget-key')) {
        console.log('Usage: node carthing/link.js [--forget-key]\nSUPERBIRD_HOST overrides the device\'s name.');
        process.exit(args.includes('--help') ? 0 : 2);
    }
    const knownHosts = knownHostsPath();
    await prepareKnownHosts(knownHosts, { forget: args.includes('--forget-key') });
    const link = createLink({ knownHosts });
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'])
        process.on(signal, () => link.stop().then(() => process.exit(0)));
    if (await link.run() === 'key-changed') {
        console.error(KEY_CHANGED_HELP);
        process.exit(1);
    }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
    main();
