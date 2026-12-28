// Runs Butterchurn inside its own frame. Talks to the parent page by postMessage only.
(function () {
    'use strict';
    var parentWindow = window.parent;
    var origin = location.origin;
    var SIZE = 1024;
    var BLEND = 2.7;
    var CYCLE_MS = 45000;
    var FPS = Number((/[?&]fps=([0-9]+)/.exec(location.search) || [])[1]) || 30;
    var FRAME_MS = 1000 / Math.min(30, Math.max(10, FPS));
    // Left out because they flash: in a headless test with a steady beat, their mean brightness
    // jumped by more than a fifth from one frame to the next, again and again.
    var EXCLUDE = [
        '$$$ Royal - Mashup (197)',
        'An AdamFX n Martin Infusion 2 flexi - Why The Sky Looks Diffrent Today - AdamFx n Martin Infusion - Tack Tile Disfunction B',
        'Geiss - Reaction Diffusion 2',
        'Martin - acid wiring',
    ];

    function tell(message) {
        parentWindow.postMessage(message, origin);
    }

    var canvas = document.getElementById('screen');
    var scale = Number((/[?&]scale=([0-9.]+)/.exec(location.search) || [])[1]) || 0.6;
    scale = Math.min(1, Math.max(0.25, scale));
    var visualizer = null;
    var presets = {};
    var names = [];
    var index = 0;
    var changedAt = 0;
    var dead = false;

    var mono = new Uint8Array(SIZE).fill(128);
    var left = new Uint8Array(SIZE).fill(128);
    var right = new Uint8Array(SIZE).fill(128);
    var audioAt = 0;

    function fail() {
        if (dead)
            return;
        dead = true;
        tell({ type: 'unavailable' });
    }

    function resize() {
        canvas.width = Math.round(800 * scale);
        canvas.height = Math.round(480 * scale);
    }

    function load(next, blend) {
        for (var tries = 0; tries < names.length; tries++) {
            index = ((next % names.length) + names.length) % names.length;
            try {
                visualizer.loadPreset(presets[names[index]], blend);
                changedAt = performance.now();
                tell({ type: 'preset', name: names[index] });
                return;
            } catch (e) {
                next++;
            }
        }
        fail();
    }

    try {
        resize();
        var butterchurn = window.butterchurn.default || window.butterchurn;
        var pack = window.butterchurnPresetsMinimal.default || window.butterchurnPresetsMinimal;
        if (!document.createElement('canvas').getContext('webgl2'))
            throw new Error('no WebGL 2');
        presets = pack.getPresets();
        names = Object.keys(presets).filter(function (name) { return EXCLUDE.indexOf(name) < 0; });
        for (var i = names.length - 1; i > 0; i--) {
            var j = Math.floor(Math.random() * (i + 1));
            var held = names[i];
            names[i] = names[j];
            names[j] = held;
        }
        // No AudioContext: the samples arrive from the parent, and nothing is played.
        visualizer = butterchurn.createVisualizer(null, canvas, {
            width: canvas.width, height: canvas.height, pixelRatio: 1, textureRatio: 1,
            meshWidth: 32, meshHeight: 24,
        });
    } catch (e) {
        fail();
        return;
    }

    canvas.addEventListener('webglcontextlost', function (event) {
        event.preventDefault();
        fail();
    });

    window.addEventListener('message', function (event) {
        if (event.source !== parentWindow || event.origin !== origin || !event.data)
            return;
        var data = event.data;
        if (data.type === 'audio' && data.data && data.data.byteLength === SIZE * 2) {
            var samples = new Uint8Array(data.data);
            left.set(samples.subarray(0, SIZE));
            right.set(samples.subarray(SIZE));
            for (var i = 0; i < SIZE; i++)
                mono[i] = (left[i] + right[i]) >> 1;
            audioAt = performance.now();
        } else if (data.type === 'step') {
            load(index + (data.step < 0 ? -1 : 1), BLEND);
        }
    });

    var last = 0;
    var frames = 0;
    var since = 0;
    var errors = 0;
    function draw(now) {
        if (dead)
            return;
        requestAnimationFrame(draw);
        if (now - last < FRAME_MS - 3)
            return;
        // A long gap (hidden page) says nothing about speed.
        if (now - last > 500) {
            frames = 0;
            since = now;
        }
        last = now;
        // No fresh audio means silence, never a repeat of the last sound.
        if (now - audioAt > 500) {
            mono.fill(128);
            left.fill(128);
            right.fill(128);
        }
        if (now - changedAt > CYCLE_MS)
            load(index + 1, BLEND);
        try {
            visualizer.render({ audioLevels: { timeByteArray: mono, timeByteArrayL: left, timeByteArrayR: right } });
            errors = 0;
        } catch (e) {
            // A broken preset: move on, and give up if nothing draws.
            if (++errors > 30)
                fail();
            else if (errors % 5 === 0)
                load(index + 1, 0);
        }
        // Lower the internal size when frames are slow.
        if (++frames >= 60) {
            if ((now - since) / frames > FRAME_MS * 1.35 && scale > 0.3) {
                scale = Math.max(0.3, scale * 0.8);
                resize();
                visualizer.setRendererSize(canvas.width, canvas.height);
            }
            frames = 0;
            since = now;
        }
    }

    load(0, 0);
    tell({ type: 'ready' });
    requestAnimationFrame(draw);
}());
