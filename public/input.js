// The only place that maps physical input to actions.

/** Car Thing controls (and the on-screen keys) and what each does. */
export const CONTROLS = {
    dialUp: { action: 'volume', steps: 1 },
    dialDown: { action: 'volume', steps: -1 },
    dialPress: { action: 'playpause' },
    preset1: { action: 'back' }, // previous: restarts the song first
    preset2: { action: 'playpause' },
    preset3: { action: 'stop' },
    preset4: { action: 'next' },
    top: { action: 'view' },
    back: { action: 'source' },
    swipeLeft: { action: 'next' },
    swipeRight: { action: 'previous' },
    swipeUp: { action: 'preset', step: 1 }, // visualizer only
    swipeDown: { action: 'preset', step: -1 },
};

export const VIEWS = ['cd', 'art', 'lyrics', 'viz'];

/** VIEW goes round the views; while there is a rip to show, its view is one of them. */
export function nextView(current, ripping = false) {
    const views = ripping ? VIEWS.concat('rip') : VIEWS;
    return views[(views.indexOf(current) + 1) % views.length];
}

/** How far along a progress bar a pointer is, 0 to 1, also when the page is rotated. */
export function seekFraction(event, box, rotate) {
    let f;
    if (rotate === 90)
        f = (event.clientY - box.top) / box.height;
    else if (rotate === 270)
        f = (box.top + box.height - event.clientY) / box.height;
    else
        f = (event.clientX - box.left) / box.width;
    return Math.min(1, Math.max(0, f || 0));
}

// Progress bar keys. None of them is a Car Thing key, so those keep their meaning.
const SEEK_KEYS = { ArrowLeft: -5000, ArrowRight: 5000, PageDown: -30000, PageUp: 30000, Home: -Infinity, End: Infinity };

const KEYS = {
    ArrowUp: 'dialUp', ArrowDown: 'dialDown', Enter: 'dialPress', Escape: 'back',
    1: 'preset1', 2: 'preset2', 3: 'preset3', 4: 'preset4', m: 'top', M: 'top',
};

/** {handled, control}: control is null for an ignored auto-repeat. */
export function keyControl(event) {
    if (event.ctrlKey || event.altKey || event.metaKey ||
        !Object.prototype.hasOwnProperty.call(KEYS, event.key))
        return { handled: false, control: null };
    const control = KEYS[event.key];
    if (event.repeat && control !== 'dialUp' && control !== 'dialDown')
        return { handled: true, control: null };
    return { handled: true, control };
}

const NOTCH = 100;
const THRESHOLD = 40;

/**
 * Turns wheel events into dial steps (positive is volume up). The larger axis wins;
 * right (deltaX > 0) and wheel-up (deltaY < 0) are up. Small deltas accumulate.
 */
export function createWheel() {
    let sum = 0;
    return function steps(event) {
        const horizontal = Math.abs(event.deltaX) > Math.abs(event.deltaY);
        let delta = horizontal ? event.deltaX : -event.deltaY;
        if (!delta)
            return 0;
        if (event.deltaMode)
            delta *= NOTCH; // lines or pages
        if (Math.abs(delta) >= THRESHOLD) {
            sum = 0;
            return Math.sign(delta) * Math.min(3, Math.max(1, Math.round(Math.abs(delta) / NOTCH)));
        }
        if (Math.sign(delta) !== Math.sign(sum))
            sum = 0;
        sum += delta;
        if (Math.abs(sum) < THRESHOLD)
            return 0;
        const step = Math.sign(sum);
        sum = 0;
        return step;
    };
}

/** A tap or a swipe (stage pixels), never both. A tap on empty screen does nothing. */
export function gestureControl(dx, dy) {
    if (Math.abs(dx) >= 60 && Math.abs(dx) > Math.abs(dy) * 1.5)
        return dx < 0 ? 'swipeLeft' : 'swipeRight';
    if (Math.abs(dy) >= 60 && Math.abs(dy) > Math.abs(dx) * 1.5)
        return dy < 0 ? 'swipeUp' : 'swipeDown';
    return Math.abs(dx) < 15 && Math.abs(dy) < 15 ? 'tap' : null;
}

/**
 * Listen for keys, wheel and touch. dispatch(action) acts; onRaw gets debug lines;
 * toStage(dx, dy) converts a screen movement into stage coordinates.
 */
export function createInput({ dispatch, onRaw = () => {}, toStage, rotate = 0 }) {
    const wheel = createWheel();

    function press(control, raw) {
        const action = control ? CONTROLS[control] : null;
        onRaw(raw || { type: 'button', key: control }, action);
        if (action)
            dispatch(action);
    }

    function turn(steps, raw) {
        for (let i = 0; i < Math.abs(steps); i++)
            press(steps > 0 ? 'dialUp' : 'dialDown', raw);
    }

    function listen(screen) {
        window.addEventListener('keydown', event => {
            const { handled, control } = keyControl(event);
            // Enter on a focused frame button presses that button, as usual.
            if (event.key === 'Enter' && event.target && event.target.tagName === 'BUTTON')
                return;
            if (handled)
                event.preventDefault();
            press(control, event);
        });
        window.addEventListener('wheel', event => {
            if (event.ctrlKey || event.metaKey || event.altKey)
                return;
            event.preventDefault();
            const steps = wheel(event);
            if (steps)
                turn(steps, event);
            else
                onRaw(event, null);
        }, { passive: false });

        let start = null;
        screen.addEventListener('pointerdown', event => {
            if (event.button !== 0 || !event.isPrimary || (event.target.closest && event.target.closest('button, [role="slider"]')))
                return;
            start = { x: event.clientX, y: event.clientY, id: event.pointerId };
            if (screen.setPointerCapture)
                screen.setPointerCapture(event.pointerId);
            onRaw(event, null);
        });
        screen.addEventListener('pointerup', event => {
            if (!start || start.id !== event.pointerId)
                return;
            const move = toStage(event.clientX - start.x, event.clientY - start.y);
            start = null;
            press(gestureControl(move.x, move.y), event);
        });
        screen.addEventListener('pointercancel', () => { start = null; });
    }

    /** The on-screen dial: click presses, dragging around it turns. */
    function bindDial(button) {
        let angle = null;
        let turned = false;
        let pending = 0;
        const angleOf = event => {
            const box = button.getBoundingClientRect();
            return Math.atan2(event.clientY - box.top - box.height / 2,
                event.clientX - box.left - box.width / 2) * 180 / Math.PI;
        };
        button.addEventListener('pointerdown', event => {
            if (event.button !== 0)
                return;
            event.preventDefault();
            angle = angleOf(event);
            turned = false;
            pending = 0;
            button.setPointerCapture(event.pointerId);
        });
        button.addEventListener('pointermove', event => {
            if (angle === null)
                return;
            const now = angleOf(event);
            let diff = now - angle;
            if (diff > 180)
                diff -= 360;
            if (diff < -180)
                diff += 360;
            angle = now;
            pending += diff;
            while (Math.abs(pending) >= 20) {
                turned = true;
                turn(Math.sign(pending), event);
                pending -= Math.sign(pending) * 20;
            }
        });
        const end = () => { angle = null; };
        button.addEventListener('pointerup', end);
        button.addEventListener('pointercancel', end);
        button.addEventListener('click', event => {
            if (!turned)
                press('dialPress', event);
            turned = false;
        });
    }

    function bindButton(button, control) {
        // Keep keyboard focus off after a mouse press, so Enter still means the dial.
        button.addEventListener('mousedown', event => event.preventDefault());
        button.addEventListener('click', event => press(control, event));
    }

    /**
     * The progress bar. Drag previews, release seeks once, cancel does nothing.
     * slider: {begin() -> false to refuse, preview(fraction), commit(fraction), cancel(), nudge(ms)}
     */
    function bindSeek(element, slider) {
        let pointer = null;
        const at = event => seekFraction(event, element.getBoundingClientRect(), rotate);
        element.addEventListener('pointerdown', event => {
            event.stopPropagation(); // never also a swipe
            if (event.button !== 0 || !event.isPrimary || pointer !== null || !slider.begin())
                return;
            event.preventDefault();
            pointer = event.pointerId;
            element.setPointerCapture(pointer);
            slider.preview(at(event));
            onRaw(event, null);
        });
        element.addEventListener('pointermove', event => {
            if (event.pointerId === pointer)
                slider.preview(at(event));
        });
        element.addEventListener('pointerup', event => {
            if (event.pointerId !== pointer)
                return;
            pointer = null;
            onRaw(event, { action: 'seek' });
            slider.commit(at(event));
        });
        const cancel = event => {
            if (event.pointerId !== pointer)
                return;
            pointer = null;
            slider.cancel();
        };
        element.addEventListener('pointercancel', cancel);
        element.addEventListener('lostpointercapture', cancel);
        element.addEventListener('keydown', event => {
            if (event.ctrlKey || event.altKey || event.metaKey ||
                !Object.prototype.hasOwnProperty.call(SEEK_KEYS, event.key))
                return;
            event.preventDefault();
            event.stopPropagation();
            if (!event.repeat)
                slider.nudge(SEEK_KEYS[event.key]);
        });
    }

    return { listen, bindButton, bindDial, bindSeek };
}
