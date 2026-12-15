# Live map viewer

The viewer is the static site in `service/static/` (`index.html`, `app.css`, `app.js`), served by `service/app.py`.
It uses OpenSeadragon (BSD, vendored from pzmap2dzi under `static/vendor/`) to draw the pzmap2dzi tiles (top view and isometric) from `map_data/`.
Everything else is drawn on one canvas on top of the tiles: labels, players, the grid and drawings.

Deploy after changing it:

    docker compose up -d --build livemap

## What it shows

| Layer (≡ menu) | Source |
|---|---|
| Base map, floors B17 to Level 29 | `map_data/base_top/layerN.dzi` (top) or `map_data/base/layerN.dzi` (isometric). Floors above ground are stacked on the ground floor; basements are stacked from the deepest one up. |
| Save-game changes | `map_data/saves/<first entry of map_list.json>/base_top/`, re-rendered by cron every 5 minutes when the save changes. |
| Points of interest, Possible basements, town names | `static/data/places.json` (see below) |
| Street names / Street lines | `map_data/streets/marks.json` |
| Rooms | `map_data/rooms/marks.json` (13 MB, loaded only when you switch the layer on) |
| Zombie density / Foraging zones | `map_data/zombie_top`, `map_data/foraging_top` |
| Players, trails, names, last-seen markers | `/api/stream` (SSE). The viewer falls back to polling `/api/players`. |

Settings, drawings and last-seen markers are stored in the browser's localStorage, so they belong to that browser on that device.

## URL options

- `#X x Y x Zoom[x Floor]`, for example `#10612x9438x2.5x-1`: open at that spot. Zoom is screen pixels per game square.
- `?follow=<username>`: follow that player as soon as they are online.
- `?kiosk=1&cycle=20`: hide all controls and switch the followed player every 20 s.
- `?ghost_hours=6`: how long last-seen markers are kept.
- `?view=iso` or `?view=top`: open in that view.
- `?debug=1`: exposes `window.__livemap` for troubleshooting.

Keyboard: `,` `.` change floor (or Shift + scroll), `V` switches top / isometric, `G` toggles the grid, `H` hides the interface, `F` fits all players, `/` opens search, `1`–`9` follow the nth player, `?` shows help, `Esc` stops following.

## Rebuilding places.json

`places.json` holds the floor list, town centres, POIs and basement outlines.
It is generated from the render output, so rebuild it after re-rendering the base map:

    python3 service/tools/build_places.py map_data service/static/data/places.json

Town centres are placed by hand in that script, checked against the tiles.
POIs come from ground-floor room names (for example `spiffoskitchen` becomes "Spiffo's").
The script has to list floors because pzmap2dzi writes `layerN.dzi` for every floor -32..32, even empty ones.

## Known issues

- **Save overlay on 42.23 needs a sprite-ID fix.** pzdataspec (the save parser pzmap2dzi downloads) decodes sprite IDs the 42.22 way, and 42.23 saves number them differently, so every square was drawn with the wrong tile (white speckle). `render/b42_sprite_fix.py` wraps the render with the right mapping. If a game update changes it again, the overlay will turn to noise again: compare a save tile with the base tile, and set `B42_SPRITE_FIX=0` to test the stock mapping.  Comparison: `docs/images/save-overlay-fix-compare.png`.
- pzmap2dzi skips empty tiles, so the browser console shows 404s for missing tiles. That is expected.
- Isometric is the default view (each browser remembers its own choice; `?view=top` or `?view=iso` in links). Switch with the cube button or V. It uses `map_data/base/` (pzmap2dzi iso render, 1024 px jpg tiles, 128 px per square). Overlays and players are projected with pzmap2dzi's formula, reading `x0`, `y0` and `sqr` from `map_data/base/map_info.json`. The save overlay, zombie and foraging maps are top view only, so they are hidden in iso. If `saves/<name>/base/` ever exists (render job with `RENDER_ISO=1`), the viewer uses it automatically.
- Street lines from `map_data/streets/marks.json` run a couple of squares off the roads in both views: that is the street data, not the viewer.
- Last-seen markers only appear for players who were online while that browser had the map open, or who appear in `last_players` when the feed goes stale.
