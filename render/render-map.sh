#!/bin/bash
# Render the base map tiles with pzmap2dzi, inside the render container.
# Needs the game's texture packs and tile definitions in pz_client/ and the map
# files from the server install (see docs/rendering-map-tiles.md).
#
#   docker compose --profile render run --rm -T --entrypoint render-map saverender [jobs...]
#
# jobs: default "base_top zombie_top foraging_top rooms objects streets" (top view).
#       Add "base" for the isometric view (hundreds of GB and many hours).
#   CELLS="41,37 41,38"  render only these 256x256 cells, to try it out first.
# Output goes to map_data/ (mounted at /work/html/map_data).
set -uo pipefail
log() { echo "$(date -Is) [render-map] $*"; }

jobs=("$@")
[ ${#jobs[@]} -eq 0 ] && jobs=(base_top zombie_top foraging_top rooms objects streets)
for j in "${jobs[@]}"; do
    case "$j" in base|base_top|zombie|zombie_top|foraging|foraging_top|rooms|objects|streets) ;;
        *) log "unknown job '$j'"; exit 2;; esac
done

for f in Tiles2x.floor.pack JumboTrees2x.pack JumboTreesBigs2x.pack Overlays2x.pack Tiles2x.pack; do
    [ -f "/pz/media/texturepacks/$f" ] || { log "missing pz_client/texturepacks/$f (see docs/rendering-map-tiles.md)"; exit 2; }
done
[ -d /pz/media/maps ] || { log "no map files at /pz/media/maps: check PZ_SERVER_DIR"; exit 2; }

# One render at a time; the cron save render skips while this holds the lock.
exec 9>/work/.lock
flock -n 9 || { log "another render is running; try again later"; exit 1; }

# Writable copy of the conf (pzmap2dzi reads files next to conf.yaml).
rm -rf /tmp/pzconf && cp -r /opt/pzmap2dzi/conf /tmp/pzconf
CONF=/tmp/pzconf/conf.yaml
sed -i "s|__SAVE_NAME__|${SAVE_NAME:-servertest}|" "$CONF"
if [ -n "${CELLS:-}" ]; then
    list=""
    for c in $CELLS; do
        [[ "$c" =~ ^-?[0-9]+,-?[0-9]+$ ]] || { log "bad cell '$c' (want x,y)"; exit 2; }
        list+="\n        - [${c%,*}, ${c#*,}]"
    done
    sed -i "s|^    render_cell_range: all|    render_cell_range:$list|" "$CONF"
    log "only rendering cells: $CELLS"
fi

cd /opt/pzmap2dzi
if [ ! -f /work/.textures-unpacked ] || \
   [ -n "$(find /pz/media/texturepacks -name '*.pack' -newer /work/.textures-unpacked)" ]; then
    log "unpacking textures"
    python main.py -c "$CONF" unpack || { log "texture unpack failed"; exit 4; }
    touch /work/.textures-unpacked
fi

start=$(date +%s)
log "rendering ${jobs[*]}"
nice -n 19 python main.py -c "$CONF" render "${jobs[@]}"; rc=$?
log "finished in $(( $(date +%s) - start ))s (rc=$rc)"
exit $rc
