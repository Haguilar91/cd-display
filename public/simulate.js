// Made-up audio for the visualizer: used by the demo, and over a link too slow for the real thing.
export const FRAME = 2048; // 1024 left samples then 1024 right, unsigned, 128 is silence

export function createSimulator() {
    let clock = 0;
    return playing => {
        const samples = new Uint8Array(FRAME);
        samples.fill(128);
        if (playing) {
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
        return samples;
    };
}
