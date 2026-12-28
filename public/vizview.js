// Parent side of the visualizer: owns the frame, gets audio and passes it on.
import { createSimulator } from './simulate.js';

export function createVisualizerView({ host, reduced, demo, scale, fps = 30, playing, source }) {
    const $ = id => document.getElementById(id);
    let active = false;
    let started = false;
    let frame = null;
    let ready = false;
    let hush = null;
    let watchdog = 0;
    let nameTimer = 0;
    let trackId = null;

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

    /** Over the store version's link the sound may have to be made up, and must say so. */
    function note(text) {
        $('viz-demo').textContent = text || 'DEMO';
        $('viz-demo').hidden = !(demo || text);
    }

    function listen() {
        if (demo) {
            // Demo only: there is no real audio, and the screen says DEMO.
            const simulate = createSimulator();
            const synth = setInterval(() => deliver(simulate(playing())), 33);
            hush = () => clearInterval(synth);
        } else {
            hush = source(deliver, note, playing);
        }
    }

    function quiet() {
        if (hush)
            hush();
        hush = null;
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
            note('');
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
