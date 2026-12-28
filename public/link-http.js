// The page's link to the service when a web server serves it: events in, commands by POST.
import { FRAME } from './simulate.js';

export function createHttpLink() {
    function connect(on) {
        let source = null;
        let heard = performance.now();
        let retry = 0;
        const open = () => {
            retry = 0;
            heard = performance.now();
            source = new EventSource('events');
            const listen = (name, fn) => source.addEventListener(name, event => {
                heard = performance.now();
                fn(JSON.parse(event.data));
            });
            listen('state', on.state);
            listen('position', on.position);
            listen('rip', on.rip);
            listen('ping', () => {});
            source.onerror = fail;
        };
        const fail = () => {
            if (source)
                source.close();
            source = null;
            on.lost();
            if (!retry)
                retry = setTimeout(open, 2000);
        };
        setInterval(() => {
            if (source && performance.now() - heard > 14000)
                fail();
        }, 2000);
        open();
    }

    const post = command => fetch('command', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(command),
    });

    /** Feed the newest audio frame to deliver() until the returned function is called. */
    function audio(deliver) {
        let control = null;
        let retry = 0;
        const listen = () => {
            const mine = new AbortController();
            control = mine;
            let held = new Uint8Array(0);
            const again = () => {
                if (control === mine && !mine.signal.aborted)
                    retry = setTimeout(listen, 2000);
            };
            fetch('audio', { signal: mine.signal }).then(response => {
                if (!response.ok || !response.body)
                    throw new Error('no audio');
                const reader = response.body.getReader();
                const read = () => reader.read().then(result => {
                    if (result.done)
                        return again();
                    const joined = new Uint8Array(held.length + result.value.length);
                    joined.set(held);
                    joined.set(result.value, held.length);
                    const whole = Math.floor(joined.length / FRAME);
                    // Only the newest frame matters.
                    if (whole)
                        deliver(joined.slice((whole - 1) * FRAME, whole * FRAME));
                    held = joined.slice(whole * FRAME);
                    return read();
                });
                return read();
            }).catch(again);
        };
        listen();
        return () => {
            clearTimeout(retry);
            if (control)
                control.abort();
            control = null;
        };
    }

    return {
        connect,
        send: command => post(command).catch(() => {}),
        startRip: () => post({ action: 'rip' }).then(response => response.json()),
        audio,
    };
}
