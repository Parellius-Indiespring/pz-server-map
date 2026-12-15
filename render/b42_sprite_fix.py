"""Run pzmap2dzi's main.py with a sprite-ID table that matches B42.23 saves.

pzdataspec (v1.12.251, "supports up to 42.22") maps save-chunk sprite IDs as
110000 + tileset*1000 + index for newtiledefinitions, and 512*512*file + ...
for the other files. Saves written by the 42.23 server use instead

    id = (file_no - 1) << 20 | (tileset_number - 1) << bits | index

where bits is 10 for newtiledefinitions (file 1) and 9 for the other files.
File 1 was checked against ~28,000 squares of a 42.23 multiplayer save versus the
base map (see docs/images/save-overlay-fix-compare.png). For files 2 and 3 (erosion
grass, bushes, plants and trees) 9 bits is the only layout under which every
sprite in that save has a texture; with 10 bits only 16% and 38% did, and grass
and trees went missing from the overlay. Files 4 and 5 did not occur in that save.
Every slot of a sheet gets a name, because erosion uses indexes past the count a
sheet declares. Jumbo trees: jumbo_trees_big.tiles is file 3; jumbo_trees.tiles
is file 3 with its tileset numbers offset by 512 (in 10-bit terms).

Usage (same arguments as main.py):  python b42_sprite_fix.py -c conf.yaml render save_top
Set B42_SPRITE_FIX=0 to run the stock mapping.
"""
import os
import runpy
import sys

PZMAP = "/opt/pzmap2dzi"
LIB = os.environ.get("PZDATASPEC_LIB", "/work/lib")  # <output_root>/lib, where main.py caches pzdataspec

INDEX_BITS = {1: 10}  # bits for the tile index per file; every other file uses 9

FILES = [  # (file_no, tile definition file, tileset number offset, in 10-bit terms)
    (1, "newtiledefinitions.tiles", 0),
    (2, "tiledefinitions_erosion.tiles", 0),
    (3, "jumbo_trees_big.tiles", 0),
    (3, "jumbo_trees.tiles", 512),
    (4, "tiledefinitions_overlays.tiles", 0),
    (5, "tiledefinitions_b42chunkcaching.tiles", 0),
]


def install():
    sys.path.insert(0, PZMAP)
    sys.path.insert(0, LIB)
    try:
        from pzdataspec import utils
        from pzdataspec.utils import TileDef, decode_str_value
    except ImportError:
        print("[b42-sprite-fix] pzdataspec not downloaded yet; using stock mapping for this run")
        return
    stock = utils.load_tile_defs

    def load_tile_defs(pz_root, mod_root=None, version=None):
        if version is not None and int(version) == 41:
            return stock(pz_root, mod_root, version)
        defs = {}
        for file_no, name, offset in FILES:
            path = os.path.join(pz_root, "media", name)
            if not os.path.isfile(path):
                print(f"[b42-sprite-fix] missing {path}")
                continue
            bits = INDEX_BITS.get(file_no, 9)
            for sheet in TileDef.parse_file(path).tile_sheets:
                sheet_name = decode_str_value(sheet.name, "utf-8").strip()
                tsn = int(sheet.tileset_number) + (offset << (10 - bits))
                base = ((file_no - 1) << 20) + ((tsn - 1) << bits)
                for i in range(1 << bits):
                    defs[base + i] = f"{sheet_name}_{i}"
        return defs

    utils.load_tile_defs = load_tile_defs
    # The stock jumbo-tree IDs use the old numbering and would clash; the table above covers them.
    import pzmap2dzi.plants
    pzmap2dzi.plants.jumbo_tree_defs = lambda file_number: {}
    print("[b42-sprite-fix] using B42.23 sprite-ID mapping")


if os.environ.get("B42_SPRITE_FIX", "1") != "0":
    install()
sys.argv = [os.path.join(PZMAP, "main.py")] + sys.argv[1:]
os.chdir(PZMAP)
runpy.run_path(os.path.join(PZMAP, "main.py"), run_name="__main__")
