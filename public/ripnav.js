// Which view is on screen, and when the RIP view comes and goes. No page access here.
import { nextView, VIEWS } from './input.js';

export function createRipNav(start = 'cd', remember = () => {}) {
    let view = start === 'rip' || VIEWS.indexOf(start) >= 0 ? start : 'cd';
    let previous = view === 'rip' ? 'cd' : view; // never 'rip'
    let rip = null; // the latest news: the service's rip, or a placeholder after starting one
    let held = null; // an outcome kept on the RIP view until the user leaves
    let dismissed = ''; // id of an outcome the user has already left
    let active = false; // a rip is running
    let lastId = '';
    let endedId = '';
    let left = false; // the user left the view for this rip: do not pull them back
    let track = false;

    const shown = () => held || (rip && !(rip.state !== 'running' && rip.id === dismissed) ? rip : null);

    function open() {
        if (view === 'rip' || !shown())
            return;
        previous = view;
        view = 'rip';
        if (rip && rip.state !== 'running')
            held = rip; // an outcome stays until the user leaves
    }

    function leave() {
        if (view !== 'rip')
            return;
        view = previous;
        left = true;
        if (held)
            dismissed = held.id;
        held = null;
    }

    function choose(next) {
        if (next === 'rip') {
            open();
            return;
        }
        if (view === 'rip')
            leave();
        view = next;
        previous = next;
        remember(next);
    }

    return {
        view: () => view,
        previous: () => previous,
        held: () => held,
        shown,
        open,
        leave,
        choose,
        toggle() {
            if (view === 'rip')
                leave();
            else
                open();
        },
        /** The VIEW button. With no track the other views all look alike, so RIP and idle alternate. */
        cycle() {
            if (!track && shown()) {
                if (view === 'rip')
                    leave();
                else
                    open();
                return view === 'rip' ? 'rip' : 'idle';
            }
            choose(nextView(view, Boolean(shown())));
            return view;
        },
        /** Call whenever the rip, the track or playback may have changed. */
        update(next, hasTrack, playing) {
            rip = next || null;
            if (rip && rip.state === 'running') {
                // A placeholder turning into the real rip, or a rip resuming, is not a new one.
                const same = rip.id !== 'pending' && (rip.id === lastId || (active && lastId === 'pending'));
                const repeat = active && rip.id === lastId;
                held = null;
                if (!same && !repeat) {
                    left = false;
                    if (!playing)
                        open();
                } else if (track && !hasTrack && !left) {
                    open();
                }
                active = true;
                lastId = rip.id;
            } else {
                active = false;
                if (rip && rip.id !== dismissed) {
                    const first = rip.id !== endedId;
                    endedId = rip.id;
                    if (first && !hasTrack && !left)
                        open();
                    if (view === 'rip' && (first || held))
                        held = rip;
                }
            }
            track = hasTrack;
            if (view === 'rip' && !shown())
                view = previous;
        },
    };
}
