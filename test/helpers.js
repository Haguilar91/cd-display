/** One player as `playerctl` would print it with our format. */
export const record = (f = {}) => '\x1e' + [f.instance ?? 'vlc.instance1', f.name ?? 'vlc', f.status ?? 'Playing',
    f.position ?? '', f.trackid ?? '', f.art ?? '', f.length ?? '', f.title ?? '', f.artist ?? '', f.album ?? '',
    f.number ?? '', f.lower ?? '', f.url ?? ''].join('\x1f') + '\x1d\n';
