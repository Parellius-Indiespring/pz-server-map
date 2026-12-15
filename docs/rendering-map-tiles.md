# Rendering the map tiles

[pzmap2dzi](https://github.com/cff29546/pzmap2dzi) (MIT) turns the game's map files into
zoomable Deep Zoom tiles. It needs the **full game install** for its textures. A dedicated
server doesn't have them, so the base map is rendered once on a PC that has the game, and the
output is copied to the server's `map_data/` folder.

The live **save-game overlay** is different: it runs on the server, every few minutes (section 5).

## 1. One-time setup on the PC

1. Install **Python 3.11** (not 3.12 or newer: pzmap2dzi imports `distutils`, which 3.12
   removed). On Windows, tick "Add python.exe to PATH", or run the commands below with
   `py -3.11` in place of `python`.
2. Download pzmap2dzi (Code → Download ZIP, or `git clone`), for example to `C:\pzmap2dzi`.
   This repository pins the version it was tested with as a submodule in `vendor/pzmap2dzi`.
3. Install its requirements (`install_requirements.bat` on Windows, or
   `pip install -r requirements.txt`).
4. Find the game folder: in Steam, right-click Project Zomboid → Manage → Browse local files.
   The game must be on the **same version as your server**.
5. Edit `conf/conf.yaml` in pzmap2dzi:

   ```yaml
   pz_root: |-
       D:/SteamLibrary/steamapps/common/ProjectZomboid   # your game folder, with forward slashes
   output_root: |-
       C:/pzmap                                          # any folder with enough free space
   ```

   Leave `base_map: default` for the vanilla map (Muldraugh, KY).

## 2. Top-view render (about 1 hour, under 1 GB)

```
python main.py deploy
python main.py unpack
python main.py render base_top zombie_top foraging_top rooms objects streets
```

(`run_top_view_only.bat` does the same on Windows.) A render can be stopped and resumed: run
it again and it carries on.

## 3. Isometric render (optional, big)

The isometric view is the detailed one, and the viewer opens in it when it exists. It needs
about **350–400 GB** of disk, **4–13 hours** and about **32 GB RAM**:

```
python main.py render base
```

(`run_isometric_only.bat` on Windows.) Copying hundreds of GB over a LAN takes hours; a USB
drive may be faster. Without it the viewer stays in top view and the cube button is disabled.

## 4. Copy the output to the server

pzmap2dzi writes everything to `<output_root>/html/`. Copy to the server's `map_data/` folder
(next to `docker-compose.yml`):
- the **contents** of `<output_root>/html/map_data/`
- `<output_root>/html/pzmap_config.json`

For example, from PowerShell on Windows (it has `scp` built in):

```powershell
scp -r C:\pzmap\html\map_data\* C:\pzmap\html\pzmap_config.json you@your-server:/path/to/server-live-map/map_data/
```

Then rebuild the place list the viewer uses (towns, points of interest, floors):

```
python3 service/tools/build_places.py map_data service/static/data/places.json
docker compose up -d --build livemap
```

Town centres in `build_places.py` are placed by hand for the vanilla map. For a modded map,
edit the `TOWNS` list in that script.

## 5. Game files for the live save overlay

The server renders the save-game overlay itself, so it needs the game's tile art and tile
definitions in `pz_client/` (no Steam login needed on the server). Copy them once, and again
after a game update that changes tiles:

```powershell
$pz = "D:\SteamLibrary\steamapps\common\ProjectZomboid\media"
scp "$pz\texturepacks\Tiles2x.floor.pack" "$pz\texturepacks\JumboTrees2x.pack" "$pz\texturepacks\JumboTreesBigs2x.pack" "$pz\texturepacks\Overlays2x.pack" "$pz\texturepacks\Tiles2x.pack" you@your-server:/path/to/server-live-map/pz_client/texturepacks/
scp "$pz\tile_definitions\*.tiles" you@your-server:/path/to/server-live-map/pz_client/
```

These are the game's own files: keep them on your server, don't publish them.

## 6. When to re-render the base map

Only when a **game update changes the map**. The base render draws the map as shipped; your
players' changes come from the save overlay.
