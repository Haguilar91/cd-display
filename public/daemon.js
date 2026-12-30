// The daemon's websocket, on the address that serves the page. Shared by the two links of the
// store version. Messages are JSON: {id, meta: {kind}, data: {type, data}}.

export function createDaemon() {
    let socket = null;
    const listeners = [];
    const opened = [];
    const closed = [];
    const waiting = new Map(); // request id -> resolve, reject, timer

    function send(data, kind = 'command', id = crypto.randomUUID()) {
        if (!socket || socket.readyState !== 1)
            return false;
        socket.send(JSON.stringify({ id, meta: { kind }, data }));
        return true;
    }

    /** Resolves to the answering message's data; rejects when nothing answers. */
    function request(data, timeout = 10000) {
        const id = crypto.randomUUID();
        return new Promise((resolve, reject) => {
            if (!send(data, 'request', id)) {
                reject(new Error('not connected'));
                return;
            }
            const timer = setTimeout(() => {
                waiting.delete(id);
                reject(new Error('no answer'));
            }, timeout);
            waiting.set(id, { resolve, reject, timer });
        });
    }

    function open() {
        socket = new WebSocket(`ws://${location.host}/`);
        socket.onopen = () => opened.forEach(fn => fn());
        socket.onmessage = event => {
            if (typeof event.data !== 'string')
                return;
            let message;
            try {
                message = JSON.parse(event.data);
            } catch (e) {
                return;
            }
            const data = message && message.data;
            if (!data || typeof data.type !== 'string')
                return;
            const meta = message.meta;
            if (meta && meta.kind === 'response' && meta.data) {
                const call = waiting.get(meta.data.requestId);
                if (call) {
                    waiting.delete(meta.data.requestId);
                    clearTimeout(call.timer);
                    call.resolve(data);
                    return;
                }
            }
            listeners.forEach(fn => fn(data));
        };
        socket.onclose = () => {
            waiting.forEach(call => {
                clearTimeout(call.timer);
                call.reject(new Error('link lost'));
            });
            waiting.clear();
            closed.forEach(fn => fn());
            setTimeout(open, 1000);
        };
    }

    return {
        send,
        request,
        start: open,
        onMessage: fn => listeners.push(fn),
        onOpen: fn => opened.push(fn),
        onClose: fn => closed.push(fn),
    };
}
