# CD Display

A web page that looks like the front of a late-1990s CD player and shows what any Linux media
player is playing (Spotify, VLC including audio CDs, browsers), with cover art, synced lyrics and
button control. It is designed for 800x480, to run in a desktop browser now and on a Spotify Car
Thing later.

![The CD view with the Car Thing style buttons around it](docs/images/player.png)

| Album art | Synced lyrics |
|---|---|
| ![Album art view](docs/images/art.png) | ![Lyrics view, the current line lit](docs/images/lyrics.png) |
| **Visualizer** | **CD ripping** |
| ![Butterchurn visualizer view](docs/images/visualizer.png) | ![Rip progress for the track and the disc](docs/images/rip.png) |

The pictures show the built-in demo (`?demo=cd`, `?demo=rip`); its album, cover and lyrics are invented.

## Requirements

Node 26, `playerctl`, `wpctl` (PipeWire). For audio CDs, `cdparanoia`. For the visualizer,
`parec` and `pactl`. No npm packages; Butterchurn is vendored in `public/vendor/`.

## Run

    node server.js            # then open http://localhost:8790/
    node server.js --port 9000
    node server.js --no-lyrics
    node server.js --offline  # no online lookups at all
    node --test               # tests, no players or network needed

The server listens on 127.0.0.1 only. It does not start at login.

## Controls

Along the bottom of every view: PREVIOUS, PLAY/PAUSE, STOP, NEXT and the progress bar.

| Car Thing control | In the browser | Action |
|---|---|---|
| Preset 1 | `1` | Previous (restarts the song after 3 s) |
| Preset 2 | `2` | Play / pause |
| Preset 3 | `3` | Stop |
| Preset 4 | `4` | Next track |
| Small top button | `M` | Change view: CD, Art, Lyrics, Visualizer (remembered) |
| Back | Esc | Switch source (also: tap the source name at the top) |
| Turn dial | Mouse wheel (either axis), Up / Down | System volume (0 to 100%) |
| Press dial | Enter | Play / pause |
| Touch | Click, drag | Swipe left: next. Swipe right: previous. In the visualizer, swipe up or down: other preset |

Wheel up or right turns the volume up. Tapping an empty part of the screen does nothing. All
input mapping is in `public/input.js`.

**Progress bar.** Tap or drag to seek; the target time shows while dragging and one seek is sent on
release. With the bar focused (Tab), Left / Right move 5 s, Page Up / Down 30 s, Home / End go to
the ends. It is dimmed when the length is unknown or the player cannot seek.

**Stop** pauses and goes back to the start of the track (`playerctl stop` would make VLC drop the
disc from its list). The stopped player stays shown until you switch source, so Play resumes it.

## Page options

| Option | Effect |
|---|---|
| `?frame=1` | Clickable Car Thing style controls around the screen |
| `?debug=1` | Overlay with raw key, wheel and pointer events and the action taken |
| `?rotate=90` or `270` | For a 480x800 screen mounted upright |
| `?view=cd`, `art`, `lyrics`, `viz` | Start in that view |
| `?demo=1` | Made-up sample data, no server state needed. Also `long`, `plain`, `noart`, `nolyrics`, `instrumental`, `cd`, `cd20`, `notitles`, `paused`, `stopped`, `noseek`, `idle`, `nosignal`, `rip`, `ripplay`, `ripdone`, `ripfail`, `ripready`, `riparmed`, `ripdimmed`, `ripidle`, `riptrack` |
| `?vizscale=0.6` | Visualizer render size, 0.25 to 1; lowered automatically if frames are slow |
| `?demo=1&t=90&overlay=volume` | Demo position in seconds; `overlay` is `volume` or `source` |

## What is shown

The source shown is the player that most recently started playing, else the most recently active
paused one. The back button picks another; that choice holds until the player closes.

## Ripping status

While a CD is being ripped, an amber `RIP 05/12 42%` readout appears in every view and the VIEW
button gains a RIP view: disc, stage, track, progress of the track and of the disc, time left
(once there is enough data to measure), HDCD and a track calendar. With nothing playing it takes
the screen by itself. There is no cancel control here. In the RIP view the key reads BACK TO PLAYER; it, the amber
readout and VIEW all leave, and the view is not forced back for that rip. With no track, VIEW
alternates between RIP and the idle screen.

The state comes from `$XDG_RUNTIME_DIR/cd-mode/status.json`, written by the CD Mode GNOME
extension. Without that file the service recognises the ripper's own `cdparanoia` and `ffmpeg`
processes of your user in `/proc`; the outcome is then unknown and shows as `RIP ENDED`. The
track list is read with the kernel's ioctls only, and `cdparanoia` is never started during a rip.
Disc names and cover are looked up on MusicBrainz and Cover Art Archive (not with `--offline`).

**RIP CD key** (CD view, RIP view, and the idle screen with an audio disc in). Tap twice within
4 s to start CD Mode's ripper with your CD Mode settings. While a rip runs it reads `RIP STATUS`
and opens the RIP view, as does the amber readout at the top. The service asks the extension over
D-Bus (`busctl`, never starting a service); whether an audio disc is in comes from udev's records,
so the drive is not touched. A dimmed key with the extension installed means it is not loaded
yet: log out and back in.

## Visualizer

MilkDrop visuals (Butterchurn) driven by what the computer is playing.

**The pictures move fast and can flash.** Do not use it if flashing images affect you. Four presets
that flashed hard in a test are left out, but that test used synthetic sound and cannot promise the
rest never flash. With "reduce motion" set, it waits for a tap on the notice before starting.

It listens only to the monitor of the default output (never a microphone), only while a page is
showing the visualizer, and checks that the capture really is on a monitor before using it. The
audio goes from this service to the page on this computer and nowhere else; nothing is stored.
It follows the whole output, so other sounds move the picture too.

The visualizer page `viz.html` runs in a frame and is the only page allowed to compile code
(`unsafe-eval`, needed by the presets); it has no network access of its own.

## On a Spotify Car Thing

For a Car Thing running [bridgething](https://github.com/JoeyEamigh/bridgething), on a USB cable
to this PC.

    node server.js             # the service (restart it if it was started before this version)
    node carthing/install.js   # once, and after changes to carthing/app/
    node carthing/link.js      # leave running while you use the display

`link.js` waits for the device, keeps a reverse SSH tunnel up and reconnects after an unplug.
Through it the device's `localhost:8790` is this PC's service, which still listens on 127.0.0.1
only. The webapp shows `CONNECT TO PC` until the service answers, then goes to it. Changes to the
page itself need no reinstall.

| Command | Effect |
|---|---|
| `node carthing/install.js --zip` | Writes a zip to install from the companion app |
| `node carthing/install.js --dry-run` | Shows what would be run; contacts nothing |
| `node carthing/install.js --remove` | Removes this webapp, and only it |
| `--forget-key` (install or link) | Accept a new SSH key, after flashing the device again |
| `SUPERBIRD_HOST=...` | The device's name or address, if not `bridgething.local` |

Both scripts contact only addresses in 10.42.1.0/24, the Car Thing's USB network. They ignore
your SSH configuration and keys, forward nothing else, and keep the device's host key in
`$XDG_STATE_HOME/cd-display` (normally `~/.local/state`). bridgething's root login has an empty
password: anyone with the cable can enter the device, and while the tunnel is up the device can
reach this service (its player, volume and rip controls).

Five quick presses of the small top button (M) return to bridgething's launcher, so change view
at an easier pace. On the device the page drops its glow effects and draws the visualizer smaller
and at 20 frames a second.

**Tried on a device** (by hand, with a tunnel made by `ssh -R`): the page loads through the
tunnel, and the CD view runs at 60 frames a second. **Not yet tried on hardware:** `link.js`,
`install.js` and the waiting screen, installing from a zip, the buttons, dial and touch, the
visualizer's speed, pairing prompts while the display is open, and what happens if the device
reloads the page while the cable is out (switching to the launcher and back should recover).

The interface font is a subset of Roboto Condensed, under the SIL Open Font License
(`public/fonts/OFL.txt`).

## What is sent online

- **MusicBrainz**, audio CDs: the disc ID computed from the track layout. If MusicBrainz cannot be
  reached, the page shows `NO TITLES YET` and the service tries again about once a minute while
  that disc is shown.
- **MusicBrainz**, other music without usable art: the artist and album name, to search for the
  cover. Only when the player gives no working art and there is no cover image in the file's folder.
- **Cover Art Archive**: the matched release or release group ID, to download the cover.
- **LRCLIB**: title, artist, album and duration of each song, to find lyrics.
- **Cover downloads**: whatever `http(s)` address the media player gives for its artwork.

MusicBrainz gets at most one request a second. Requests identify themselves only as
`cd-display/1.0`. These lookups happen while the server runs, whether or not the page is open.
Nothing is written to disk by the server.

- `--no-lyrics` turns off LRCLIB only.
- `--offline` turns off every online request: lyrics, disc names, cover search and downloads,
  including artwork addresses given by the player.

Cover images read from disk (art the player saved locally, or `cover`, `folder` or `front`
`.jpg`/`.jpeg`/`.png` next to a music file) work offline too.

The CD's track list is read with the kernel's ioctls (`lib/toc.py`, using `/usr/bin/python3`);
`cdparanoia` is only a fallback.

## Known limits

- The visualizer needs WebGL 2 and a reasonably fast GPU. The Car Thing may not manage it; it
  then shows "Visualizer not available" or runs slowly.
- On a real Car Thing only part of this has been tried: see below.
- A CD with a data track may not be recognised by MusicBrainz. Box sets may show the box cover.
- If the kernel cannot give the track list, `cdparanoia` reads it, which uses the drive while the
  player is using it.
- Art is not loaded from local or private network addresses.
- Titles in scripts outside the built-in dot font (for example Japanese or Cyrillic) use a system
  font.

## bridgething store version

The same page, installed from bridgething's desktop app. No terminal and no SSH. On Linux the
computer half runs as an extension, with the same `lib/` as above. On macOS and Windows the page
asks the desktop app's own media controls, and the extension only looks up lyrics the app does
not have. bridgething's desktop app connects over the USB cable, not
Bluetooth. A phone with bridgething's app connects over Bluetooth and uses the same surfaces, with
simulated motion; that is untested.

| | Linux | macOS | Windows |
|---|---|---|---|
| Player, cover art, keys, seek, volume | yes | yes | yes |
| Synced lyrics | yes | yes | yes |
| Visualizer | real sound | simulated | simulated |
| Track number and CD track list | yes | no | no |
| Rip status and RIP CD (CD Mode GNOME extension) | yes | no | no |

Linux has been tried on a device. macOS and Windows are written from bridgething's source and
tested against a stand-in; nobody has tried them on those systems yet.

On Linux it needs `playerctl`; volume, visualizer sound, CD data and ripping use `wpctl`,
`pactl`, `parec`, `busctl`, `udevadm`, `cdparanoia` and `/usr/bin/python3`. The screen names what
is missing. Without `playerctl` or the extension the player is shown as on the other systems.

Differences from the version above: no cover images from the music's folder, no art that a
browser leaves in `/tmp`, and art a player links to is fetched only from the hosts listed in
`store/manifest.json`.

It has the same app id as the sideloaded webapp, so it replaces it. To go back, run
`node carthing/install.js`.

| Command | What it does |
|---|---|
| `node store/shots.js` | Retakes the screenshots, except the visualizer, from demo mode (needs Chromium) |
| `node store/build.js` | Builds the static store site into `dist/store/`; publishes nothing |

The store tests run the extension against a fake daemon: under Node with a stand-in for Deno, and
under the real Deno where one is found (`DENO`, the `PATH`, or the copy bridgething downloads).

## License

MIT, see `LICENSE`. Vendored and ported parts keep their own notices: `THIRD-PARTY.md`.
