# Rendering the map tiles

The map is drawn from Deep Zoom tiles made by
[pzmap2dzi](https://github.com/cff29546/pzmap2dzi) (MIT). There are two kinds:

- **Base map**: the world as shipped, top view and (optionally) isometric. Rendered once, and
  again only when a game update changes the map.
- **Save overlay**: what your players have changed. The server renders it every few minutes
  (see "Keep the save overlay fresh" in the README).

Both need some of the game's own files, and a dedicated server install doesn't include them.
Once they're in place you can render wherever you like: on the server with the included Docker
image (section 2), or on any computer with the game installed (section 3). The output is the
same; we checked tiles from both routes pixel for pixel.

## 1. Get the game files into `pz_client/`

The renderer needs the game's texture packs and tile definitions, on the **same game version as
your server**. They come from a full game install's `media` folder (in Steam: right-click
Project Zomboid → Manage → Browse local files). Copy:

| From the game's `media/` | To this repository |
|---|---|
| `texturepacks/Tiles2x.floor.pack`, `Tiles2x.pack`, `Overlays2x.pack`, `JumboTrees2x.pack`, `JumboTreesBigs2x.pack` | `pz_client/texturepacks/` |
| `tile_definitions/*.tiles` | `pz_client/` |

For example, from PowerShell on a Windows PC with the game (Windows has `scp` built in):

```powershell
$pz = "C:\Program Files (x86)\Steam\steamapps\common\ProjectZomboid\media"
scp "$pz\texturepacks\Tiles2x.floor.pack" "$pz\texturepacks\Tiles2x.pack" "$pz\texturepacks\Overlays2x.pack" "$pz\texturepacks\JumboTrees2x.pack" "$pz\texturepacks\JumboTreesBigs2x.pack" you@your-server:/path/to/pz-server-map/pz_client/texturepacks/
scp "$pz\tile_definitions\*.tiles" you@your-server:/path/to/pz-server-map/pz_client/
```

With no PC to hand, SteamCMD can download the game client (app 108600) straight onto the server
with a Steam account that owns the game; copy the same files from its `media` folder.

Copy them again after a game update that changes tiles. These are the game's files: keep them
on your server and don't publish them.

## 2. Render on the server (Docker)

This uses the render image from this repository, the map files from your server install
(`PZ_SERVER_DIR/media/maps`) and the files from step 1. Run it from the repository folder.

Try one cell first (Muldraugh), to check everything is in place:

```
CELLS="41,37" docker compose --profile render run --rm -T --entrypoint render-map saverender
```

Then the full top view, plus zombie density, foraging zones, rooms, objects and street names:

```
docker compose --profile render run --rm -T --entrypoint render-map saverender
```

The top view took about an hour on a 6-core desktop CPU and needs under 1 GB of disk. It's niced,
so a running game server keeps priority. It can be stopped and resumed: run it again and it
carries on. The cron save render waits while it runs.

**Isometric view (optional, big):** add the `base` job. It needs about **350–400 GB** of disk,
**4–13 hours** and more memory than the default 8 GB limit:

```
RENDER_MEM=32g docker compose --profile render run --rm -T --entrypoint render-map saverender base
```

Set `RENDER_CPUS` to give it more or fewer cores (default 6). Without the isometric tiles the
viewer stays in top view and its cube button is disabled.

Output goes straight into `map_data/`. Continue with section 4.

## 3. Or render on any computer with the game installed

Useful if the server is short on CPU or disk, or you'd rather not install Docker there.

1. Install **Python 3.11** (not 3.12 or newer: pzmap2dzi imports `distutils`, which 3.12
   removed).
2. Get pzmap2dzi: this repository pins the tested version as the `vendor/pzmap2dzi` submodule,
   or download it from its GitHub page. Install its requirements
   (`pip install -r requirements.txt`, or `install_requirements.bat` on Windows).
3. Edit pzmap2dzi's `conf/conf.yaml`: set `pz_root` to the game folder and `output_root` to any
   folder with enough free space. Use forward slashes, also on Windows. Leave
   `base_map: default` for the vanilla map.
4. Render:

   ```
   python main.py deploy
   python main.py unpack
   python main.py render base_top zombie_top foraging_top rooms objects streets
   ```

   Add `base` to the last line for the isometric view (sizes as in section 2). On Windows,
   `run_top_view_only.bat` and `run_isometric_only.bat` do the same.
5. Copy the **contents** of `<output_root>/html/map_data/` into this repository's `map_data/`
   on the server (`scp -r`, rsync, or a USB drive for the isometric render).

## 4. After a base render

Rebuild the place list the viewer uses (floors, towns, points of interest, basements), then
restart the map service:

```
python3 service/tools/build_places.py map_data service/static/data/places.json
docker compose up -d --build livemap
```

Town centres in `build_places.py` are placed by hand for the vanilla map. For a modded map,
edit the `TOWNS` list in that script.

## When to re-render

- **Base map:** only after a game update that changes the map. It draws the map as shipped;
  your players' changes come from the save overlay.
- **Game files in `pz_client/`:** after a game update that changes tiles, copy them again, then
  re-render. The save overlay uses them too.
