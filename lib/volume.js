// System volume through wpctl.
const SINK = '@DEFAULT_AUDIO_SINK@';
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export function parseVolume(text) {
    const m = /Volume:\s*([0-9]*\.?[0-9]+)/.exec(text || '');
    return m ? { volume: clamp(Number(m[1]), 0, 1), muted: /\[MUTED\]/.test(text) } : null;
}

export function createVolume({ exec, onChange = () => {} }) {
    let volume = null;
    let muted = false;
    let target = null;
    let unmute = false;
    let busy = null;
    let generation = 0;

    async function refresh() {
        if (busy)
            return;
        const seen = generation;
        const r = await exec('wpctl', ['get-volume', SINK]);
        const v = r.ok ? parseVolume(r.stdout) : null;
        // Ignore a reading that raced with a change.
        if (!v || seen !== generation || busy)
            return;
        if (v.volume !== volume || v.muted !== muted) {
            volume = v.volume;
            muted = v.muted;
            onChange();
        }
    }

    async function apply() {
        // Only the latest target is written, so a fast dial does not pile up processes.
        while (target !== null || unmute) {
            if (unmute) {
                unmute = false;
                await exec('wpctl', ['set-mute', SINK, '0']);
            }
            if (target !== null) {
                const value = target;
                target = null;
                await exec('wpctl', ['set-volume', SINK, value.toFixed(2)]);
            }
        }
    }

    return {
        refresh,
        get state() {
            return { volume, muted };
        },
        async change(delta) {
            if (volume === null)
                await refresh();
            if (volume === null)
                return;
            const step = clamp(delta, -0.1, 0.1);
            volume = Math.round(clamp(volume + step, 0, 1) * 100) / 100;
            target = volume;
            generation++;
            if (step > 0 && muted) {
                muted = false;
                unmute = true;
            }
            onChange();
            if (!busy) {
                busy = apply().finally(() => { busy = null; });
            }
            await busy;
        },
    };
}
