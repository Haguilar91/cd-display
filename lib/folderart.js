// A cover image lying next to a local music file.
import { readdir, lstat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const NAMES = ['cover', 'folder', 'front'];
const PATTERN = /^(cover|folder|front)\.(jpe?g|png)$/i;

/** file:// URLs of cover images beside the track. trackUrl must be the player's own file:// URL. */
export async function folderArt(trackUrl) {
    if (!/^file:\/\//i.test(trackUrl || ''))
        return [];
    try {
        const folder = dirname(fileURLToPath(trackUrl)); // rejects remote hosts
        const found = (await readdir(folder)).filter(name => PATTERN.test(name))
            .sort((a, b) => NAMES.indexOf(a.split('.')[0].toLowerCase()) - NAMES.indexOf(b.split('.')[0].toLowerCase()));
        const urls = [];
        for (const name of found) {
            // Regular files only: no links, pipes or folders.
            if ((await lstat(join(folder, name))).isFile())
                urls.push(pathToFileURL(join(folder, name)).href);
        }
        return urls;
    } catch {
        return [];
    }
}
