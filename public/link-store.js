// The store version's link. Two ways to the computer: the desktop extension (Linux, everything)
// and the daemon's own media surfaces (any system). Which one is shown is decided here only.
import { createDaemon } from './daemon.js';
import { createBridgeLink } from './link-bridge.js';
import { createForwardLink, WAITING } from './link-forward.js';
import { createSimulator } from './simulate.js';

const FALLBACK_MS = 8000; // how long a Linux computer's extension may take before doing without

/**
 * 'local' (extension), 'bridge' (media surfaces), or null to leave things as they are.
 * caps: the daemon's capabilities or null. ext: the extension's last word or null.
 */
export function chooseLink({ caps, ext, hasTrack, waitedMs }) {
    const gateway = caps && caps.gateway;
    if (gateway && gateway.osName !== 'linux')
        return 'bridge';
    // Only a Linux extension counts: another computer's may answer too.
    const linux = Boolean(ext && ext.linux);
    if (linux && ext.missing.indexOf('playerctl') < 0)
        return 'local';
    if (gateway)
        return linux || waitedMs >= FALLBACK_MS ? 'bridge' : null;
    if (caps)
        return hasTrack ? 'bridge' : null; // a phone without a companion app
    return ext ? 'bridge' : null;
}

export function createStoreLink() {
    const daemon = createDaemon();
    let on = null;
    let chosen = null;
    let caps = null;
    let ext = null;
    let since = performance.now(); // without an extension's word since
    let computer = '';
    const local = { state: null, rip: null, lost: null, problem: '' };
    const players = new Set(); // running visualizer audio: restarted when the source changes

    const forward = createForwardLink(daemon);
    const bridge = createBridgeLink(daemon, {
        capabilities: () => caps,
        active: () => chosen === 'bridge',
        fallback: query => forward.lyrics(query),
    });

    const soundSource = () => (ext && ext.linux ? 'capture' : 'simulate');

    function show() {
        const next = chooseLink({ caps, ext, hasTrack: bridge.hasTrack(), waitedMs: performance.now() - since });
        const changed = next !== null && next !== chosen;
        if (changed) {
            chosen = next;
            on.lost(WAITING);
            if (chosen === 'local') {
                on.problem(local.problem);
                if (local.state)
                    on.state(local.state);
            } else {
                bridge.resume();
            }
        }
        if (chosen === 'bridge') {
            on.problem(ext && ext.linux && ext.missing.indexOf('playerctl') >= 0 ? 'MISSING ON YOUR PC: playerctl' : '');
            // Nothing is connected and nothing plays.
            if (caps && !caps.gateway && !bridge.hasTrack())
                on.lost(WAITING);
        }
        players.forEach(player => player.check());
    }

    function capabilities(next) {
        if (!next)
            return;
        const gateway = next.gateway;
        const id = gateway ? `${gateway.osName}|${gateway.address}|${gateway.name}` : '';
        caps = next;
        if (id && computer && id !== computer) {
            // The Car Thing moved: nothing from the other computer stays.
            ext = null;
            since = performance.now();
            local.state = null;
            bridge.reset(false);
            forward.restart();
            on.lost(WAITING);
            chosen = null;
            bridge.ask();
        }
        if (id)
            computer = id;
        bridge.setCapabilities(next);
        show();
    }

    function connect(handlers) {
        on = handlers;
        on.lost(WAITING);
        forward.connect({
            state: state => {
                local.state = state;
                // Only a Linux extension sends state: enough, should its other word get lost.
                if (!ext) {
                    ext = { linux: true, missing: [] };
                    show();
                }
                if (chosen === 'local')
                    on.state(state);
            },
            position: p => {
                if (chosen === 'local')
                    on.position(p);
            },
            rip: rip => {
                if (chosen === 'local')
                    on.rip(rip);
            },
            lost: why => {
                local.state = null;
                if (ext)
                    since = performance.now();
                ext = null;
                if (chosen === 'local')
                    on.lost(why);
            },
            problem: text => {
                local.problem = text;
                if (chosen === 'local')
                    on.problem(text);
            },
            computer: word => {
                // Another computer's extension must not overrule the Linux one.
                if (word.linux || !(caps && caps.gateway && caps.gateway.osName === 'linux'))
                    ext = word;
                show();
            },
        });
        bridge.connect({
            state: state => {
                if (chosen !== 'bridge') {
                    show(); // a phone: its first track decides
                    return;
                }
                if (state.track || !caps || caps.gateway)
                    on.state(state);
                else
                    on.lost(WAITING);
            },
            notice: text => on.notice(text),
        });
        daemon.onMessage(data => {
            if (data.type === 'capabilities' && data.data && data.data.data)
                capabilities(data.data.data.capabilities);
        });
        daemon.onOpen(() => {
            daemon.request({ type: 'capabilities', data: { event: 'get' } }).then(data => {
                if (data.type === 'capabilities' && data.data && data.data.data)
                    capabilities(data.data.data.capabilities);
            }, () => {});
        });
        daemon.onClose(() => {
            caps = null;
            computer = '';
            since = performance.now();
            bridge.reset(true);
            if (chosen === 'bridge')
                on.lost(WAITING);
            chosen = null;
        });
        daemon.start();
        setInterval(show, 1000);
    }

    function audio(deliver, note, playing) {
        let kind = '';
        let stop = null;
        const player = {
            check() {
                const next = chosen === 'local' ? 'capture' : soundSource();
                if (next === kind)
                    return;
                if (stop)
                    stop();
                kind = next;
                if (next === 'capture') {
                    stop = forward.audio(deliver, note, playing);
                } else {
                    // No way to the computer's sound here: say that the motion is made up.
                    const simulate = createSimulator();
                    const timer = setInterval(() => deliver(simulate(playing())), 50);
                    note('SIMULATED MOTION');
                    stop = () => clearInterval(timer);
                }
            },
        };
        player.check();
        players.add(player);
        return () => {
            players.delete(player);
            if (stop)
                stop();
        };
    }

    return {
        connect,
        send: command => (chosen === 'bridge' ? bridge : forward).send(command),
        startRip: () => forward.startRip(),
        audio,
    };
}
