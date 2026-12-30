// Finds a real Deno: $DENO, one on PATH, or the one bridgething's desktop app downloaded.
import { execFileSync } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

async function find() {
    const runtime = join(homedir(), '.local/share/bridgething/runtime');
    const own = (await readdir(runtime).catch(() => [])).filter(n => /^deno-\d/.test(n)).sort().map(n => join(runtime, n, 'deno'));
    for (const path of [process.env.DENO, 'deno', ...own].filter(Boolean)) {
        try {
            // The full path: tests start it with a PATH of their own.
            return execFileSync(path, ['eval', 'console.log(Deno.execPath())'], { stdio: ['ignore', 'pipe', 'ignore'] })
                .toString().trim();
        } catch {
            // not there
        }
    }
    return undefined;
}

export const deno = await find();
