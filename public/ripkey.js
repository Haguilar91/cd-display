// The RIP CD key: two taps to start, so that a stray touch cannot.

export const ARM_MS = 4000;
const BOUNCE_MS = 250;
const REST_MS = 600;

export function ripRefusal(reason, control) {
    if (reason === 'no-extension')
        return control && control.installed ? 'LOG OUT AND BACK IN TO ENABLE' : 'CD MODE NOT INSTALLED';
    return { busy: 'ALREADY RIPPING', 'no-disc': 'NO AUDIO CD' }[reason] || 'COULD NOT START';
}

/** What to say about the answer to a start request; '' when the rip has started. */
export function ripAnswer(answer, control) {
    const result = answer && answer.result;
    if (result === 'started')
        return '';
    if (result === 'opened')
        return `OPENED ${{ laser: 'LASER', rubyripper: 'RUBYRIPPER' }[answer.ripper] || 'RIPPER'}`;
    if (result === 'not-configured')
        return 'SET UP RIPPER IN CD MODE';
    return ripRefusal(result, control);
}

export function createRipKey({ control, running, start, open, message, changed,
    clock = () => Date.now(), setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = id => clearTimeout(id) }) {
    let armed = false;
    let armedAt = 0;
    let timer = null;
    let restUntil = 0;

    function disarm() {
        if (!armed)
            return;
        armed = false;
        clearTimer(timer);
        changed();
    }

    return {
        disarm,
        armed: () => armed,
        /** Ignore taps for a moment, after the key under the finger has changed. */
        rest() {
            disarm();
            restUntil = clock() + REST_MS;
        },
        tap() {
            if (running()) {
                disarm();
                open();
                return;
            }
            const now = control();
            if (!now || clock() < restUntil)
                return;
            if (!now.available) {
                disarm();
                message(ripRefusal(now.reason, now));
            } else if (!armed) {
                armed = true;
                armedAt = clock();
                timer = setTimer(disarm, ARM_MS);
                changed();
            } else if (clock() - armedAt >= BOUNCE_MS) {
                disarm();
                start();
            }
        },
    };
}
