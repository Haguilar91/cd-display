#!/usr/bin/env node
// Builds the store's static site into dist/store/: the catalog, the app's zip, icon,
// screenshots and a landing page. No dependencies; the same sources give the same bytes.
// Publishes nothing.
import { createHash } from 'node:crypto';
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { zip } from '../carthing/zip.js';

const STORE = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(STORE);
const readJson = async path => JSON.parse(await readFile(path, 'utf8'));

const PAGE_CSP = "default-src 'self'; img-src 'self' data: blob:; object-src 'none'; base-uri 'none'; form-action 'none'";
// The visualizer alone may compile code: MilkDrop presets use new Function.
const VIZ_CSP = "default-src 'none'; script-src 'self' 'unsafe-eval'; style-src 'self'; img-src data:; " +
    "base-uri 'none'; form-action 'none'";

async function walk(dir) {
    const found = [];
    for (const entry of await readdir(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory())
            found.push(...await walk(path));
        else if (entry.isFile() && !entry.name.startsWith('.'))
            found.push(path);
    }
    return found;
}

function withMeta(html, meta) {
    const marked = html.replace('<meta charset="utf-8">', `<meta charset="utf-8">\n${meta}`);
    if (marked === html)
        throw new Error('page has no charset line');
    return marked;
}

const csp = value => `<meta http-equiv="Content-Security-Policy" content="${value}">`;

/** The files of the webapp bundle, sorted by name: [{name, data}]. */
export async function bundleFiles() {
    const files = new Map();
    const add = async (name, path) => files.set(name, await readFile(path));
    // The desktop app unpacks only extension/, so everything the computer half needs goes there.
    // desktop/ and lib/ stay side by side, as in the repository, so imports need no rewriting.
    for (const [folder, prefix] of [['public', ''], ['lib', 'extension/lib/'], ['extension', 'extension/desktop/']]) {
        for (const path of await walk(join(ROOT, folder)))
            await add(prefix + relative(join(ROOT, folder), path).split(sep).join('/'), path);
    }
    await add('manifest.json', join(STORE, 'manifest.json'));
    await add('icon.svg', join(ROOT, 'carthing/app/icon.svg'));
    await add('LICENSE', join(ROOT, 'LICENSE'));
    await add('THIRD-PARTY.md', join(ROOT, 'THIRD-PARTY.md'));
    const page = (name, meta) => files.set(name, Buffer.from(withMeta(files.get(name).toString(), meta)));
    page('index.html', `<meta name="cd-transport" content="forward">\n${csp(PAGE_CSP)}`);
    page('viz.html', csp(VIZ_CSP));
    return [...files.keys()].sort().map(name => ({ name, data: files.get(name) }));
}

const escape = text => String(text).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

function changelogs(text) {
    const sections = {};
    for (const part of text.split(/^## /m).slice(1)) {
        const [version, ...body] = part.split('\n');
        sections[version.trim()] = body.join('\n').trim();
    }
    return sections;
}

function landing(source, app) {
    const shots = app.screenshots.map(url => `<img src="${escape(url)}" alt="Screenshot" width="400" height="240">`).join('\n');
    const version = app.versions[0];
    return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(source.name)}</title>
<style>
  body { margin: 0 auto; padding: 2rem 1rem; max-width: 52rem; background: #040807; color: #cfe; font: 16px/1.6 system-ui, sans-serif; }
  h1 { color: #5ff2d6; margin-bottom: 0; }
  code { display: block; padding: .8rem 1rem; background: #10201d; overflow-x: auto; }
  img { max-width: 100%; height: auto; border: 1px solid #1c3a34; margin: .25rem; }
  a { color: #5ff2d6; }
</style>
<h1>${escape(app.name)}</h1>
<p>${escape(app.description)}</p>
<p>For a Spotify Car Thing running bridgething, with its desktop app on a Linux, macOS or Windows computer.</p>
<p>Linux only: real sound in the visualizer, CD track lists and rip status. Tried on Linux; the macOS and Windows support has not been tried on those systems yet.</p>
<p>Add this address as a source in the bridgething app, then install ${escape(app.name)} ${escape(version.version)}:</p>
<code>${escape(source.base_url)}/catalog.v1.json</code>
<p><a href="${escape(app.source)}">Source, licence and notes</a></p>
${shots}
</html>
`;
}

export async function build(out = join(ROOT, 'dist/store'), { base } = {}) {
    const source = await readJson(join(STORE, 'source.json'));
    const meta = await readJson(join(STORE, 'catalog.json'));
    const manifest = await readJson(join(STORE, 'manifest.json'));
    const log = changelogs(await readFile(join(STORE, 'CHANGELOG.md'), 'utf8'));
    source.base_url = (base || source.base_url).replace(/\/$/, '');
    const url = path => `${source.base_url}/${path}`;
    const released = meta.released_at[manifest.version];
    if (!released || !log[manifest.version])
        throw new Error(`version ${manifest.version} needs a released_at and a changelog entry`);

    const archive = zip(await bundleFiles());
    const zipPath = `r/${manifest.id}/${manifest.version}.zip`;
    const iconPath = `icons/${manifest.id}.svg`;
    await rm(out, { recursive: true, force: true });
    await mkdir(join(out, dirname(zipPath)), { recursive: true });
    await mkdir(join(out, 'icons'), { recursive: true });
    await writeFile(join(out, zipPath), archive);
    await cp(join(ROOT, 'carthing/app/icon.svg'), join(out, iconPath));

    const shotDir = join(STORE, 'screenshots');
    const shots = (await readdir(shotDir).catch(() => [])).filter(n => n.endsWith('.png')).sort().slice(0, 6);
    await mkdir(join(out, 'screenshots', manifest.id), { recursive: true });
    for (const shot of shots)
        await cp(join(shotDir, shot), join(out, 'screenshots', manifest.id, shot));

    const app = {
        id: manifest.id,
        name: manifest.name,
        description: manifest.description,
        author: meta.author,
        icon: url(iconPath),
        ...(shots.length ? { screenshots: shots.map(s => url(`screenshots/${manifest.id}/${s}`)) } : {}),
        categories: meta.categories,
        homepage: meta.homepage,
        source: meta.source,
        versions: [{
            version: manifest.version,
            released_at: released,
            download: { url: url(zipPath), size: archive.length, sha256: createHash('sha256').update(archive).digest('hex') },
            permissions: manifest.permissions,
            extension: { desktop: true, permissions: manifest.extension.permissions },
            min_libbridgething_version: meta.min_libbridgething_version,
            changelog: log[manifest.version],
        }],
    };
    const catalog = {
        $schema: 'https://apps.bridgething.com/schemas/catalog/v1.json',
        schema: 'catalog.v1',
        updated_at: released,
        repo: { name: source.name, description: source.description, homepage: source.homepage, icon: url(iconPath) },
        apps: [app],
        recommended_sources: [],
    };
    await writeFile(join(out, 'catalog.v1.json'), `${JSON.stringify(catalog, null, 2)}\n`);
    await writeFile(join(out, 'index.html'), landing(source, app));
    await writeFile(join(out, '.nojekyll'), '');
    return { out, catalog, zipPath };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const { out, catalog, zipPath } = await build();
    const { download } = catalog.apps[0].versions[0];
    console.log(`built ${relative(process.cwd(), out)}: ${zipPath} (${download.size} bytes, sha256 ${download.sha256})`);
}
