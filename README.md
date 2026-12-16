# Project Zomboid Server Map

![ServerGPS: a live player map for Project Zomboid servers](docs/images/banner.jpg)

A self-hosted live map for a **Project Zomboid (Build 42) dedicated server**. Your players open
a web page and see everyone who's online moving around the map in real time, on top of a
detailed isometric (or top-down) render of the world, including what players have built.

![Isometric view with points of interest and street names](docs/images/iso-view.jpg)

## Features

- **Live player positions**, updated every second: facing direction, in-vehicle and dead
  states, 10-minute trails, last-seen markers for people who logged off, and pop-ups when
  someone joins, leaves, dies or the server restarts.
- **Isometric and top-down views** (cube button or `V`), every floor from basements to
  rooftops, and floor-aware markers.
- **Your world, not the stock map**: a save-game overlay re-rendered every few minutes shows
  bases, farms and damage.
- **Find things**: search for players, towns, shops and streets; points of interest; street
  names; optional rooms, basements, zombie density, foraging zones and cell grid layers.
- **Follow a player**: the map tracks them and changes floor with them. Share links to an exact
  spot. Draw routes and notes (stored on your own device).
- **Works on phones**: touch controls, a bottom sheet for the player list, add to home screen.
- **Kiosk mode** for a spare screen: `?kiosk=1&cycle=20` cycles through online players.
- Optional shared password; HTTPS through Caddy.

![A player on a live server, shown at their exact spot and floor with the player list open](docs/images/live-player.jpg)

| Phone | Room outlines in iso |
|---|---|
| ![Phone layout](docs/images/phone.jpg) | ![Room outlines line up with the isometric tiles](docs/images/iso-rooms.jpg) |

## How it works

```
 PZ dedicated server                         this repository (Docker)
 ┌───────────────────────┐   players.json   ┌───────────────────────────────┐
 │ ServerGPS mod (Lua)   │ ───────────────▶ │ livemap: Flask API + viewer   │──┐
 │ writes positions      │                  │  /api/stream (SSE), tiles     │  │
 │ every second          │                  └───────────────────────────────┘  │  ┌───────┐
 │                       │   save folder    ┌───────────────────────────────┐  ├─▶│ Caddy │──▶ browsers
 │ world save (chunks)   │ ───────────────▶ │ saverender (cron, every 5 min)│  │  │ HTTPS │
 └───────────────────────┘                  │  pzmap2dzi → save overlay     │──┘  └───────┘
                                            └───────────────────────────────┘
  base map tiles: rendered once with pzmap2dzi (on the server or any computer) into map_data/
```

- `mods/ServerGPS/`: a server-side Lua mod that writes online players to
  `Zomboid/Lua/servergps/players.json`.
- `service/`: a small Flask app that serves the viewer, the tiles and the player feed. Its
  container is read-only with no capabilities, and it only reads the game's data.
- `service/static/`: the viewer (plain JavaScript, OpenSeadragon).
- `render/`: pzmap2dzi in a container: renders the base map once and the save-game overlay
  every few minutes, including a fix for 42.23 saves (`render/b42_sprite_fix.py`).
- `caddy/`: HTTPS with a certificate from Let's Encrypt via DuckDNS.

More detail: [docs/viewer.md](docs/viewer.md) (viewer, URL options, known issues) and
[docs/rendering-map-tiles.md](docs/rendering-map-tiles.md) (making the map tiles).

### The ServerGPS mod

[ServerGPS](https://steamcommunity.com/sharedfiles/filedetails/?id=3856588242) (Steam Workshop
ID 3856588242) is the small mod that feeds the live map. Project Zomboid doesn't make player
positions available to anything outside the game, so ServerGPS runs inside the dedicated server
and writes them to a file that the map can read. Without it the map still shows the world and
your bases, but no players.

How it works:

- It runs on the server only and does nothing on players' games. On each server tick it checks
  whether the update interval has passed (1 second by default), then writes a snapshot of
  everyone online to `Zomboid/Lua/servergps/players.json`.
- Each player entry holds their username, character name, position (x, y and floor), facing
  direction, whether they're dead or in a vehicle, their role and (optionally) their faction.
  The file also carries the server name and a session ID that changes when the server restarts,
  so the map can tell a restart apart from players logging off.
- The livemap service reads that file and pushes updates to everyone's browser as they happen
  (Server-Sent Events on `/api/stream`). The game can't write the file in one go, so the
  service expects to catch it half-written now and then and simply reads it again.
- If a write fails, the mod backs off (for up to a minute) rather than flooding the server log,
  and logs a line when it recovers.
- It only reads game state. It doesn't change gameplay, open any network connections or send
  data anywhere: the map is the only thing that uses the file.

The source is in [`mods/ServerGPS/`](mods/ServerGPS/), and the same mod is published on the
[Steam Workshop](https://steamcommunity.com/sharedfiles/filedetails/?id=3856588242).

## What you need

- A Linux machine that can read the PZ server's files (the same box, or one with the server's
  folder mounted), with **Docker** and Docker Compose.
- A few files from a **full game install** on the same version as the server (texture packs and
  tile definitions): a dedicated server doesn't ship them. Copy them from any computer with the
  game, or download the client with SteamCMD.
- Time and disk for the one-time map render, which can run on the server itself: the top view
  takes about an hour and under 1 GB; the optional isometric view needs 350–400 GB and several
  hours.
- For access from outside your home: a domain name pointing at your home IP (free from
  [DuckDNS](https://www.duckdns.org)) and a **port forward** on your router.

Tested with Build 42.23 on the vanilla map (Muldraugh, KY).

## Setup

### 1. Get the code

```
git clone --recurse-submodules https://github.com/Parellius-Indiespring/pz-server-map.git
cd pz-server-map
mkdir -p map_data pz_client/texturepacks render_work   # data folders, kept out of git
```

`vendor/pzmap2dzi` is a submodule pinned to the pzmap2dzi version this was tested with.

### 2. Install the ServerGPS mod on the server

The easiest way is from the Steam Workshop. In your server's `.ini` (for example
`Zomboid/Server/servertest.ini`), add `3856588242` to the `WorkshopItems=` line and `ServerGPS`
to the `Mods=` line, then restart the server. Within a few seconds
`Zomboid/Lua/servergps/players.json` appears.

Multiplayer servers normally expect every mod in `Mods=` to be on each player's game too. Using
the Workshop version means players download it automatically when they join, so there's nothing
for them to install.

Alternatively, copy `mods/ServerGPS` from this repository into the server's mods folder
(`Zomboid/mods/ServerGPS`) and add `ServerGPS` to `Mods=`. If players then can't join, they'll
need the mod installed too, so the Workshop route is usually simpler.

Sandbox options (page "ServerGPS"): enable/disable, update interval (1–10 s), hide admins,
hide invisible players, include faction names.

Check the output any time with `python3 tools/check_players_json.py <path>/players.json`.

### 3. Configure

```
cp .env.example .env
```

Fill in `.env`:

| Setting | What it is |
|---|---|
| `LIVEMAP_DOMAIN` | Your public name, e.g. `yourname.duckdns.org` |
| `LIVEMAP_PORT` | Port the map listens on (default 8890) |
| `DUCKDNS_TOKEN` | Your DuckDNS token, used for the HTTPS certificate |
| `PZ_SERVER_DIR` | The server's data folder: it should contain `media/maps` and `.cache/Saves` |
| `PZ_LUA_DIR` | The folder that contains `servergps/` (usually `Zomboid/Lua`) |
| `PZ_SAVES_DIR` | Optional, if saves aren't in `$PZ_SERVER_DIR/.cache/Saves` (e.g. `~/Zomboid/Saves`) |
| `SAVE_NAME` | Your server name: `servertest` unless you start the server with `-servername` |
| `SERVER_TITLE` | Title shown on the map |
| `LIVEMAP_PASSWORD` | Optional shared password (any username). Empty means anyone with the link can see it |

The paths above match a Pterodactyl-style install, where the server's home folder holds
`.cache/`. On a plain install, `media/maps` is in the server's install folder and the rest is in
`~/Zomboid`: set `PZ_SERVER_DIR`, `PZ_LUA_DIR` and `PZ_SAVES_DIR` accordingly.

Not using DuckDNS? Edit `caddy/Caddyfile`: replace the `tls { dns duckdns ... }` block to suit
your DNS provider, or remove it and let Caddy get a certificate on ports 80/443.

### 4. Render the map tiles

Follow [docs/rendering-map-tiles.md](docs/rendering-map-tiles.md):

1. Copy a few files from a game install into `pz_client/`. The save overlay needs them too.
2. Render the base map, either on the server with one Docker command or on any computer
   with the game installed. The tiles end up in `map_data/`.

### 5. Start it

```
docker compose up -d --build
```

Open `https://<LIVEMAP_DOMAIN>:<LIVEMAP_PORT>`. For access from outside your network, forward
TCP `LIVEMAP_PORT` on your router to this machine.

### 6. Keep the save overlay fresh

Run the renderer once by hand (`FORCE=1` renders even if nothing changed):

```
FORCE=1 docker compose --profile render run --rm -T saverender
```

Then add it to cron (`crontab -e`) to run every 5 minutes. It only renders when the save has
changed, and it's niced and capped at 6 CPUs / 8 GB RAM so the game server keeps priority:

```
*/5 * * * * cd /path/to/pz-server-map && docker compose --profile render run --rm -T saverender >> render_work/save-render.log 2>&1
```

The game writes chunks at each world save (`SaveWorldEveryMinutes`), so new builds show up a
few minutes after the next world save. A full re-render takes around 15 minutes.

## Updating

```
git pull --recurse-submodules
docker compose up -d --build
```

After a game update that changes the map, re-render the base tiles. After one that changes
tiles, copy the game files into `pz_client/` again. If the save overlay turns into grey-white
noise after an update, the save format's sprite numbering has changed again: see "Known issues"
in [docs/viewer.md](docs/viewer.md).

## Privacy

Anyone who can open the map sees **where every online player is, live**, and the layout of
everyone's bases. Tell your players, set `LIVEMAP_PASSWORD`, and share the link only with your
community. ServerGPS can hide admins and invisible players.

## Credits and licences

- This project: MIT (see [LICENSE](LICENSE)).
- Inspired by [projectzomboidmap.com](https://projectzomboidmap.com) and its "GPS Cross-Device"
  mod ([Workshop 3793289804](https://steamcommunity.com/sharedfiles/filedetails/?id=3793289804)).
  No code or assets from either are used here; ServerGPS and the viewer were written for this project.
- [pzmap2dzi](https://github.com/cff29546/pzmap2dzi) by Min Xiang (MIT) renders the tiles and the
  save overlay; its save parser, pzdataspec, is downloaded at render time.
- [OpenSeadragon](https://openseadragon.github.io) (BSD-3-Clause), vendored with pzmap2dzi's
  small modification: see `service/static/vendor/`.
- Project Zomboid is © The Indie Stone. This project contains none of the game's files; map
  tiles are rendered from your own copy of the game.
