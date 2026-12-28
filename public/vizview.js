// Parent side of the visualizer: owns the frame, fetches audio and passes it on.

const FRAME = 2048; // 1024 left samples then 1024 right, unsigned, 128 is silence

export function createVisualizerView({ host, reduced, demo, scale, fps = 30, playing }) {
    const $ = id => document.getElementById(id);
    let active = false;
    let started = false;
    let frame = null;
    let ready = false;
    let request = null;
    let retry = 0;
    let synth = 0;
    let watchdog = 0;
    let nameTimer = 0;
    let trackId = null;
    let clock = 0;

    function message(text, hint, startable) {
        $('viz-start').disabled = !startable;
        $('viz-message').hidden = !text;
        $('viz-message-text').textContent = text || '';
        $('viz-message-hint').textContent = hint || '';
    }

    function send(data) {
        if (frame && ready)
            frame.contentWindow.postMessage(data, location.origin);
    }

    function deliver(samples) {
        send({ type: 'audio', data: samples.buffer });
    }

    // Demo only: there is no real audio, and the screen says DEMO.
    function synthesize() {
        const samples = new Uint8Array(FRAME);
        samples.fill(128);
        if (playing()) {
            clock += 0.033;
            const beat = Math.exp(-(clock % 0.5) * 9);
            for (let i = 0; i < FRAME / 2; i++) {
                const t = clock + i / 44100;
                const bass = 70 * beat * Math.sin(t * 2 * Math.PI * 62);
                const mid = 22 * Math.sin(t * 2 * Math.PI * 440) * (0.6 + 0.4 * Math.sin(clock * 1.7));
                samples[i] = 128 + bass + mid + 8 * Math.sin(t * 2 * Math.PI * 3100);
                samples[FRAME / 2 + i] = 128 + bass + 22 * Math.sin(t * 2 * Math.PI * 554) + 6 * Math.sin(t * 2 * Math.PI * 5200);
            }
        }
        deliver(samples);
    }

    function listen() {
        if (demo) {
            synth = setInterval(synthesize, 33);
            return;
        }
        const control = new AbortController();
        request = control;
        let held = new Uint8Array(0);
        const again = () => {
            if (request === control && !control.signal.aborted)
                retry = setTimeout(listen, 2000);
        };
        fetch('audio', { signal: control.signal }).then(response => {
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
    }

    function quiet() {
        clearInterval(synth);
        clearTimeout(retry);
        if (request)
            request.abort();
        request = null;
    }

    function close() {
        quiet();
        clearTimeout(watchdog);
        if (frame)
            host.removeChild(frame);
        frame = null;
        ready = false;
    }

    function unavailable() {
        close();
        message('VISUALIZER NOT AVAILABLE', 'Press M for the next view, or the button below for the cover art');
    }

    function open() {
        message('');
        frame = document.createElement('iframe');
        frame.title = 'Visualizer';
        frame.tabIndex = -1;
        frame.setAttribute('scrolling', 'no');
        frame.src = `viz.html?scale=${scale}&fps=${fps}`;
        host.insertBefore(frame, host.firstChild);
        watchdog = setTimeout(unavailable, 8000);
    }

    window.addEventListener('message', event => {
        if (!frame || event.origin !== location.origin || event.source !== frame.contentWindow || !event.data)
            return;
        const data = event.data;
        if (data.type === 'ready') {
            clearTimeout(watchdog);
            ready = true;
            listen();
        } else if (data.type === 'preset') {
            const label = $('viz-name');
            label.textContent = String(data.name);
            label.hidden = false;
            clearTimeout(nameTimer);
            nameTimer = setTimeout(() => { label.hidden = true; }, 2000);
        } else if (data.type === 'unavailable') {
            unavailable();
        }
    });

    function begin() {
        started = true;
        open();
    }

    return {
        show(on, track) {
            const changed = track !== trackId;
            trackId = track;
            if (on === active) {
                if (on && changed)
                    send({ type: 'step', step: 1 });
                return;
            }
            active = on;
            document.getElementById('stage').classList.toggle('viz', on);
            $('viz-demo').hidden = !demo;
            $('viz-name').hidden = true;
            if (!on) {
                close();
                started = false;
                message('');
            } else if (reduced) {
                message('MOTION IS REDUCED', 'MilkDrop pictures move and can flash. Tap here to start.', true);
            } else {
                begin();
            }
        },
        /** Start after the reduced motion notice; false if there was nothing to start. */
        start() {
            if (!active || started)
                return false;
            begin();
            return true;
        },
        step(step) {
            if (active)
                send({ type: 'step', step });
        },
    };
}
