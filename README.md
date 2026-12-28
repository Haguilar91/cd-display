# CD Display

A web page that looks like the front of a late-1990s CD player and shows what any Linux media
player is playing (Spotify, VLC including audio CDs, browsers), with cover art, synced lyrics and
button control. It is designed for 800x480, to run in a desktop browser now and on a Spotify Car
Thing later.

## Requirements

Node 26, `playerctl`, `wpctl` (PipeWire). For audio CDs, `cdparanoia`. No npm packages.

## Run

    node server.js            # then open http://localhost:8790/
    node server.js --port 9000
    node server.js --no-lyrics
    node --test               # tests, no players or network needed

The server listens on 127.0.0.1 only. It does not start at login.

## Controls

| Car Thing control | In the browser | Action |
|---|---|---|
| Turn dial | Mouse wheel (either axis), Up / Down | System volume (0 to 100%) |
| Press dial | Enter | Play / pause |
| Back | Esc | Restart the song after 3 s, otherwise previous track |
| Preset 1 / 2 / 3 | `1` / `2` / `3` | CD / Art / Lyrics view (remembered) |
| Preset 4 | `4` | Next track |
| Small top button | `M` | Switch source |
| Touch | Click, drag | Tap: play/pause. Swipe left: next. Swipe right: previous |

Wheel up or right turns the volume up. All input mapping is in `public/input.js`.

## Page options

| Option | Effect |
|---|---|
| `?frame=1` | Clickable Car Thing style controls around the screen |
| `?debug=1` | Overlay with raw key, wheel and pointer events and the action taken |
| `?rotate=90` or `270` | For a 480x800 screen mounted upright |
| `?view=cd`, `art`, `lyrics` | Start in that view |
| `?demo=1` | Made-up sample data, no server state needed. Also `long`, `plain`, `noart`, `nolyrics`, `instrumental`, `cd`, `idle`, `nosignal` |
| `?demo=1&t=90&overlay=volume` | Demo position in seconds; `overlay` is `volume` or `source` |

## What is shown

The source shown is the player that most recently started playing, else the most recently active
paused one. `M` picks another; that choice holds until the player closes.

## What is sent online

- **MusicBrainz** (audio CDs only): the disc ID computed from the track layout.
- **Cover Art Archive** (audio CDs only): the matched release ID, to download the cover.
- **LRCLIB**: title, artist, album and duration of each song, to find lyrics. Turn this off with
  `--no-lyrics`.
- **Cover downloads**: whatever `http(s)` address the media player gives for its artwork.

Requests identify themselves only as `cd-display/1.0`. These lookups happen while the server runs,
whether or not the page is open. Nothing is written to disk by the server.

## Known limits

- Not tested on a real Car Thing. Its browser version, and which events its dial and buttons send,
  are unconfirmed. Open the page with `?debug=1` there, press everything, and adjust
  `public/input.js`.
- The page is served to this computer only, so the Car Thing will need its own way to reach it.
- A CD with a data track may not be recognised by MusicBrainz. Box sets may show the box cover.
- Reading a new disc's track list uses the drive while the player is using it.
- Art is not loaded from local or private network addresses.
- Titles in scripts outside the built-in dot font (for example Japanese or Cyrillic) use a system
  font.
