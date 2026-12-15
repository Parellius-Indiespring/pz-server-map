#!/bin/bash
# Render the server's save game (player-built structures, farms, damage) as a
# map overlay. Cheap when nothing changed: it stages a copy of the save, and
# only renders if the chunk files differ from the last successful render.
#   FORCE=1       render even if nothing changed
#   RENDER_ISO=1  also render the isometric save layer (needs an isometric base)
set -uo pipefail
log() { echo "$(date -Is) [save-render] $*"; }

LIVE=/save-live
SAVE_NAME=${SAVE_NAME:?set SAVE_NAME in .env (the server name, e.g. servertest)}
case "$SAVE_NAME" in */*|*..*) log "bad SAVE_NAME"; exit 2;; esac
STAGE=/work/saves/Multiplayer/$SAVE_NAME
STAMP=/work/.last-render-manifest
# The image is read-only: write the conf with this server's save name into /tmp.
# Copy the whole conf folder: pzmap2dzi reads files that sit next to conf.yaml.
rm -rf /tmp/pzconf && cp -r /opt/pzmap2dzi/conf /tmp/pzconf
CONF=/tmp/pzconf/conf.yaml
sed -i "s|__SAVE_NAME__|$SAVE_NAME|" "$CONF"
# The save parser (pzdataspec) reads B42 tile definitions flat from <pz_root>/media.
for t in newtiledefinitions.tiles tiledefinitions_erosion.tiles tiledefinitions_overlays.tiles tiledefinitions_b42chunkcaching.tiles jumbo_trees.tiles jumbo_trees_big.tiles; do
    if [ ! -f "/pz/media/$t" ]; then
        log "missing pz_client/$t: copy media/tile_definitions/*.tiles from a game install into pz_client/ (see docs/rendering-map-tiles.md)"
        exit 2
    fi
done
PACKS=(Tiles2x.floor.pack JumboTrees2x.pack JumboTreesBigs2x.pack Overlays2x.pack Tiles2x.pack)

exec 9>/work/.lock
if ! flock -n 9; then log "previous run still going; skipping"; exit 0; fi

for f in "${PACKS[@]}"; do
    if [ ! -f "/pz/media/texturepacks/$f" ]; then
        log "missing pz_client/texturepacks/$f: copy it from a game install (see docs/rendering-map-tiles.md)"
        exit 2
    fi
done

# Stage a copy. The server writes chunks during a world save; if the second
# (dry-run) pass still finds differences we caught it mid-save, so wait.
mkdir -p "$STAGE"
RSYNC=(rsync -a --delete --exclude 'players.db*' --exclude '*-journal' --exclude 'backups/')
settled=0
for attempt in 1 2 3 4 5; do
    "${RSYNC[@]}" "$LIVE/" "$STAGE/"; rc=$?
    if [ $rc -ne 0 ] && [ $rc -ne 24 ]; then log "rsync failed ($rc)"; exit 3; fi
    pending=$("${RSYNC[@]}" --dry-run --itemize-changes "$LIVE/" "$STAGE/" | wc -l)
    if [ "$pending" -eq 0 ]; then settled=1; break; fi
    sleep 20
done
if [ $settled -ne 1 ]; then log "save kept changing during copy; will retry next run"; exit 0; fi

manifest=$(cd "$STAGE" && find map chunkdata -type f -printf '%P %s %T@\n' 2>/dev/null | sort | md5sum | cut -d' ' -f1)
if [ "${FORCE:-0}" != 1 ] && [ -f "$STAMP" ] && [ "$(cat "$STAMP")" = "$manifest" ]; then
    exit 0  # nothing new since the last render; stay quiet
fi

# Unpack textures on first run, or when new packs were copied in.
if [ ! -f /work/.textures-unpacked ] || \
   [ -n "$(find /pz/media/texturepacks -name '*.pack' -newer /work/.textures-unpacked)" ]; then
    log "unpacking textures"
    python main.py -c "$CONF" unpack || { log "texture unpack failed"; exit 4; }
    touch /work/.textures-unpacked
fi

jobs=(save_top)
[ "${RENDER_ISO:-0}" = 1 ] && jobs+=(save)
start=$(date +%s)
log "save changed; rendering ${jobs[*]}"
# b42_sprite_fix.py wraps main.py with the 42.23 sprite-ID mapping (B42_SPRITE_FIX=0 disables it).
out=$(nice -n 19 python /opt/b42_sprite_fix.py -c "$CONF" render "${jobs[@]}" 2>&1); rc=$?
echo "$out" | tail -n 40
elapsed=$(( $(date +%s) - start ))
if [ $rc -eq 0 ] && ! grep -q -i -E "error|traceback|failed|no module named|no image to render" <<<"$out"; then
    echo "$manifest" > "$STAMP"
    log "done in ${elapsed}s"
else
    log "render FAILED after ${elapsed}s (rc=$rc); will retry next run"
    exit 5
fi
