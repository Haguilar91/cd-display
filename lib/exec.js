import { execFile } from 'node:child_process';

/** Run a program with an argument array (never a shell). Never rejects. */
export function exec(cmd, args, { timeout = 4000 } = {}) {
    return new Promise(resolve => {
        execFile(cmd, args, { timeout, maxBuffer: 1024 * 1024, encoding: 'utf8' }, (error, stdout, stderr) => {
            resolve({ ok: !error, stdout: stdout || '', stderr: stderr || '' });
        });
    });
}
