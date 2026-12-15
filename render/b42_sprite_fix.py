"""Run pzmap2dzi's main.py with a sprite-ID table that matches B42.23 saves.

pzdataspec (v1.12.251, "supports up to 42.22") maps save-chunk sprite IDs as
110000 + tileset*1000 + index for newtiledefinitions, and 512*512*file + ...
for the other files. Saves written by the 42.23 server use instead

    id = (file_no - 1) << 20 | (tileset_number - 1) << 10 | index

Checked against ~28,000 squares of a 42.23 multiplayer save versus the base map
(see docs/images/save-overlay-fix-compare.png). Erosion plants and jumbo trees use
indexes past the count a sheet declares, so every slot 0..1023 gets a name.
Jumbo trees: jumbo_trees_big.tiles is file 3; jumbo_trees.tiles is file 3 with
its tileset numbers offset by 512.

Usage (same arguments as main.py):  python b42_sprite_fix.py -c conf.yaml render save_top
Set B42_SPRITE_FIX=0 to run the stock mapping.
"""
import os
import runpy
import sys

PZMAP = "/opt/pzmap2dzi"
LIB = os.environ.get("PZDATASPEC_LIB", "/work/lib")  # <output_root>/lib, where main.py caches pzdataspec

FILES = [  # (file_no, tile definition file, tileset number offset)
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
            for sheet in TileDef.parse_file(path).tile_sheets:
                sheet_name = decode_str_value(sheet.name, "utf-8").strip()
                base = ((file_no - 1) << 20) + ((int(sheet.tileset_number) + offset - 1) << 10)
                for i in range(1024):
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
