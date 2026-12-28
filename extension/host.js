// The stdio protocol between bridgething's desktop app and an extension: one JSON message per
// line. Follows packages/extension-ts (protocol.ts, runtime.ts) of bridgething, MIT License,
// Copyright (c) 2026 Joey Eamigh, https://github.com/JoeyEamigh/bridgething
// Only what this extension uses; stdout belongs to the protocol.

const MAX_LINE = 1 << 20;

export async function runHost({ readable, writable, start }) {
    const writer = writable.getWriter();
    const encoder = new TextEncoder();
    let tail = Promise.resolve();
    const emit = message => {
        const line = encoder.encode(`${JSON.stringify(message)}\n`);
        tail = tail.then(() => writer.write(line)).catch(() => {});
        return tail;
    };
    const host = {
        send: (device, message) => emit({ t: 'device.send', device, message }),
        log: (level, text) => emit({ t: 'log', level, message: String(text).slice(0, 500) }),
    };
    let service = null;
    const decoder = new TextDecoder();
    let held = '';
    let skipping = false;
    const handle = line => {
        let m;
        try {
            m = JSON.parse(line);
        } catch {
            return host.log('warn', 'unreadable line from the host');
        }
        if (!m || typeof m !== 'object')
            return undefined;
        if (m.t === 'hello' && !service) {
            service = start(host);
            return emit({ t: 'ready' });
        }
        if (!service || typeof m.device !== 'string')
            return undefined;
        if (m.t === 'device.connected')
            service.device(m.device, m.active === true);
        else if (m.t === 'device.active')
            service.device(m.device, m.active === true);
        else if (m.t === 'device.disconnected')
            service.gone(m.device);
        else if (m.t === 'device.message' && m.message)
            service.message(m.device, m.message);
        return undefined;
    };
    const reader = readable.getReader();
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done)
                break;
            held += decoder.decode(value, { stream: true });
            for (let cut = held.indexOf('\n'); cut >= 0; cut = held.indexOf('\n')) {
                const line = held.slice(0, cut);
                held = held.slice(cut + 1);
                if (!skipping && line.trim()) {
                    if (/^\s*\{\s*"t"\s*:\s*"stop"/.test(line))
                        return;
                    handle(line);
                }
                skipping = false;
            }
            if (held.length > MAX_LINE) {
                held = '';
                skipping = true;
            }
        }
    } finally {
        service?.stop();
        await tail;
    }
}
