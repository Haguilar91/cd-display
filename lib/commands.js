// What the page may ask for, shared by the web server and the bridgething extension.

/** Returns the clean command, or null if the body is not an allowed command. */
export function validateCommand(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body))
        return null;
    const keys = Object.keys(body).filter(k => k !== 'action');
    switch (body.action) {
    case 'rip':
    case 'playpause':
    case 'stop':
    case 'next':
    case 'previous':
    case 'back':
        return keys.length ? null : { action: body.action };
    case 'volume':
        return keys.length === 1 && Number.isFinite(body.delta) ? { action: 'volume', delta: body.delta } : null;
    case 'seek':
        return keys.length === 2 && Number.isFinite(body.positionMs) && body.positionMs >= 0 &&
            typeof body.trackId === 'string' && body.trackId
            ? { action: 'seek', positionMs: body.positionMs, trackId: body.trackId } : null;
    case 'source':
        if (!keys.length)
            return { action: 'source' };
        return keys.length === 1 && typeof body.id === 'string' && body.id ? { action: 'source', id: body.id } : null;
    default:
        return null;
    }
}

/** Run a validated command. Resolves {status, body}: an HTTP status and a text or plain object. */
export async function runCommand(app, cmd) {
    if (cmd.id !== undefined && !app.state().sources.some(s => s.id === cmd.id))
        return { status: 400, body: 'unknown source' };
    if (cmd.action === 'seek') {
        const { track } = app.state();
        if (!track || track.id !== cmd.trackId)
            return { status: 409, body: { ok: false } };
        if (cmd.positionMs > track.durationMs)
            return { status: 400, body: 'bad position' };
    }
    if (cmd.action === 'rip') {
        const answer = app.startRip ? await app.startRip() : null;
        if (!answer)
            return { status: 409, body: { ok: false } };
        const started = answer.result === 'started' || answer.result === 'opened';
        return { status: 200, body: { ok: started, ...answer } };
    }
    const ok = await app.command(cmd);
    return { status: ok ? 200 : 409, body: { ok } };
}
