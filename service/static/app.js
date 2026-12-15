/* Live map viewer for the ServerGPS feed.
 * Own code. Tiles from pzmap2dzi (MIT), rendered with OpenSeadragon (BSD).
 * World coordinates = game squares. Two renders of the same world:
 *   top: map_data/base_top, 1 px per square, origin 0,0.
 *   iso: map_data/base, pzmap2dzi isometric. Square (x,y) on floor L is at pixel
 *        (x0 + (x-y)*sqr/2, y0 + (x+y)*sqr/4 - 1.5*sqr*L)  (pzmap2dzi html/pzmap/coordinates.js).
 * Everything drawn on top goes through proj()/unproj(), so overlays work in both views.
 */
"use strict";
(() => {
  const W = 19968, CELL = 256;
  const ISO = { w: 2314688, x0: 1036288, y0: -139296, sqr: 128 }; // map_data/base/map_info.json (re-read at boot)
  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  const KIOSK = params.get("kiosk") === "1";
  const KIOSK_CYCLE = Math.max(5, +params.get("cycle") || 20) * 1000;
  const GHOST_HOURS = Math.max(0.1, +params.get("ghost_hours") || 6);
  const TRAIL_MIN = 10;
  const PALETTE = ["#0A84FF", "#FF9F0A", "#BF5AF2", "#30D158", "#FF375F", "#64D2FF", "#FFD60A", "#AC8E68", "#5E5CE6", "#FF6482"];
  const PEN_COLORS = ["#D43B2A", "#FF9F0A", "#FFD60A", "#30D158", "#0A84FF", "#BF5AF2", "#FFFFFF", "#111111"];

  // ------------------------------------------------------------ storage
  const LS = {
    get(k, d) { try { const v = localStorage.getItem("livemap." + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem("livemap." + k, JSON.stringify(v)); } catch { /* full or blocked */ } },
  };
  const DEFAULTS = { save: true, poi: true, streetNames: true, streetLines: false, grid: false, zombie: false, foraging: false,
    rooms: false, basements: false, players: true, trails: true, names: true, ghosts: true, imperial: true,
    labelScale: 1, wake: false, toasts: true, view: "iso" };
  const S = Object.assign({}, DEFAULTS, LS.get("settings", {}));
  // v2: the save overlay render was fixed, so turn it back on once for browsers that stored save:false.
  if (!(S.v >= 2)) { S.save = true; S.v = 2; LS.set("settings", S); }
  // v3: isometric became the default view; earlier visits stored view:"top" without choosing it.
  if (!(S.v >= 3)) { S.view = "iso"; S.v = 3; LS.set("settings", S); }
  const saveSettings = () => LS.set("settings", S);

  // ------------------------------------------------------------ helpers
  function h(tag, attrs, ...kids) {
    const e = document.createElement(tag);
    if (attrs) for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === "class") e.className = v; else if (k === "style") e.style.cssText = v;
      else if (k.startsWith("on")) e.addEventListener(k.slice(2), v); else e.setAttribute(k, v);
    }
    for (const c of kids.flat()) if (c != null && c !== false) e.append(c instanceof Node ? c : String(c));
    return e;
  }
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const floorOf = (z) => Math.floor((+z || 0) + 0.5);
  const floorShort = (f) => f === 0 ? "G" : f > 0 ? String(f) : "B" + -f;
  const floorName = (f) => f === 0 ? "Ground" : f > 0 ? `Level ${f}` : `Basement ${-f}`;
  function hashColor(s) { let x = 0; for (const ch of String(s)) x = (x * 31 + ch.codePointAt(0)) >>> 0; return PALETTE[x % PALETTE.length]; }
  function fmtDist(sq) {
    if (S.imperial) { const mi = sq / 1609.34; return mi < 0.1 ? `${Math.round(sq * 3.281)} ft` : `${mi.toFixed(1)} mi`; }
    return sq < 1000 ? `${Math.round(sq)} m` : `${(sq / 1000).toFixed(1)} km`;
  }
  function ago(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    if (s < 60) return `${s}s ago`; if (s < 3600) return `${Math.round(s / 60)} min ago`;
    const hr = s / 3600; return hr < 48 ? `${hr.toFixed(hr < 10 ? 1 : 0)} h ago` : `${Math.round(hr / 24)} d ago`;
  }
  const COMPASS = ["E", "SE", "S", "SW", "W", "NW", "N", "NE"];
  function nearTown(x, y) {
    let best = null, bd = Infinity;
    for (const [name, tx, ty] of places.towns) { const d = Math.hypot(x - tx, y - ty); if (d < bd) { bd = d; best = [name, tx, ty]; } }
    if (!best) return { text: "", town: "" };
    if (bd < 450) return { text: `in ${best[0]}`, town: best[0], near: `near ${best[0]}` };
    const a = Math.atan2(y - best[2], x - best[1]);
    const dir = COMPASS[(Math.round(a / (Math.PI / 4)) + 8) % 8];
    return { text: `${fmtDist(bd)} ${dir} of ${best[0]}`, town: best[0], near: `near ${best[0]}` };
  }

  // ------------------------------------------------------------ state
  const st = {
    floor: 0, floors: [0], minF: 0, maxF: 0, saveName: null, saveFloors: new Set(), saveIso: false,
    iso: (params.get("view") || S.view) === "iso",
    follow: null, selected: null, dirty: true, viewerReady: false,
    conn: "connecting", payload: null, recvAt: 0, session: null, firstData: true,
  };
  const places = { towns: [], pois: [], basements: [] };
  let streets = [];       // [{name, vz, color, pts:[[x,y]...], bbox}]
  let rooms = null;       // Map(floor -> [{x0,y0,x1,y1,name,color,rects}])
  let roomsLoading = false;
  const players = new Map();  // user -> live player model
  const ghosts = new Map(Object.entries(LS.get("ghosts", {})));
  const trails = new Map();   // user -> [[t,x,y]]
  let hits = [];              // per-frame click targets

  // ------------------------------------------------------------ viewer
  // pzmap2dzi skips empty tiles, so most save-overlay tiles 404. OpenSeadragon treats
  // that as a failed load and keeps drawing a coarser ancestor tile stretched over the
  // gap, and opaque overlay tiles then blur the base map in patches. A missing tile is
  // empty, so hand OSD a transparent image instead of an error.
  const blanks = new Map(); // tile size -> transparent canvas (OSD draws tiles using the tile's own pixel bounds)
  function blank(size) {
    if (!blanks.has(size)) { const c = document.createElement("canvas"); c.width = c.height = size; blanks.set(size, c); }
    return blanks.get(size);
  }
  for (const T of [OpenSeadragon.TileSource, OpenSeadragon.DziTileSource]) {
    const orig = T.prototype.downloadTileStart;
    T.prototype.downloadTileStart = function (context) {
      const finish = context.finish, size = (this.getTileWidth && this.getTileWidth(0)) || 256;
      context.finish = function (data, request, err) {
        if (!data && err === "Image load aborted.") return finish.call(this, blank(size), request); // the 404 path; timeouts still retry
        return finish.apply(this, arguments);
      };
      return orig.call(this, context);
    };
  }

  const viewer = OpenSeadragon({
    element: $("map"), drawer: "canvas", prefixUrl: "", showNavigationControl: false,
    tileSources: st.iso ? "map_data/base/layer0.dzi" : "map_data/base_top/layer0.dzi",
    homeFillsViewer: false, constrainDuringPan: true, visibilityRatio: 0.3,
    // top view is 1 px per square: past 4x it is just blocks. Iso tiles are real art at 128 px per square.
    minZoomImageRatio: 0.5, maxZoomPixelRatio: st.iso ? 1.5 : 4, imageSmoothingEnabled: st.iso,
    animationTime: 0.7, springStiffness: 8, zoomPerScroll: 1.25, zoomPerClick: 2,
    gestureSettingsMouse: { clickToZoom: false, dblClickToZoom: true },
    gestureSettingsTouch: { pinchRotate: false, flickEnabled: true, clickToZoom: false, dblClickToZoom: true },
    preserveViewport: true, crossOriginPolicy: false,
  });
  const items = new Map(); // key -> {item, url}

  function layerUrl(key) {
    const [kind, l] = key.split(":");
    if (kind === "base") return `map_data/${st.iso ? "base" : "base_top"}/layer${l}.dzi`;
    if (kind === "save") return `map_data/saves/${encodeURIComponent(st.saveName)}/${st.iso ? "base" : "base_top"}/layer${l}.dzi`;
    return `map_data/${kind}_top/layer0.dzi`;
  }
  function desiredKeys() {
    const keys = [], f = st.floor;
    const shown = st.floors.filter((l) => f >= 0 ? l >= 0 && l <= f : l <= f).sort((a, b) => a - b);
    for (const l of shown) {
      keys.push("base:" + l);
      if (S.save && st.saveName && st.saveFloors.has(l) && (!st.iso || st.saveIso)) keys.push("save:" + l);
    }
    if (!st.iso && S.zombie && st.hasZombie) keys.push("zombie"); // zombie/foraging maps are top view only
    if (!st.iso && S.foraging && st.hasForaging) keys.push("foraging");
    return keys;
  }
  function reorder() {
    let i = 0;
    for (const k of desiredKeys()) {
      const e = items.get(k);
      if (e && e.item && viewer.world.getIndexOfItem(e.item) >= 0) viewer.world.setItemIndex(e.item, i++);
    }
  }
  function syncLayers() {
    if (!st.viewerReady) return;
    const want = desiredKeys(), wantSet = new Set(want);
    for (const [k, e] of items) {
      if (!wantSet.has(k)) { if (e.item) viewer.world.removeItem(e.item); items.delete(k); }
    }
    for (const k of want) {
      if (items.has(k)) continue;
      const e = { item: null };
      items.set(k, e);
      const overlay = k === "zombie" || k === "foraging";
      viewer.addTiledImage({
        tileSource: layerUrl(k), x: 0, y: 0, width: 1, opacity: overlay ? 0.6 : 1,
        success: (ev) => {
          if (items.get(k) !== e) { viewer.world.removeItem(ev.item); return; }
          e.item = ev.item; reorder();
        },
        error: () => { if (items.get(k) === e) e.failed = true; },
      });
    }
    reorder();
  }

  viewer.addHandler("open", () => {
    items.set("base:0", { item: viewer.world.getItemAt(0) });
    const first = !st.viewerReady;
    st.viewerReady = true;
    if (first) applyInitialView();
    else if (st.pendingView) { const v = st.pendingView; st.pendingView = null; flyTo(v.x, v.y, v.s, true); }
    syncLayers(); updateViewUI(); st.dirty = true; scheduleHash();
  });
  viewer.addHandler("open-failed", () => {
    if (st.iso) { toast("Isometric tiles could not be loaded: back to top view", "offline"); setView(false); return; }
    toast("Map tiles could not be loaded", "offline");
  });
  viewer.addHandler("viewport-change", () => { st.dirty = true; scheduleHash(); });
  viewer.addHandler("resize", () => { st.dirty = true; });
  viewer.addHandler("canvas-key", (e) => { e.preventDefaultAction = !/^Arrow/.test(e.originalEvent.key); });

  // square (x, y) on floor L -> OSD viewport coordinates (image width = 1), and back
  function proj(x, y, L) {
    if (!st.iso) return [x / W, y / W];
    const q = ISO.sqr;
    return [(ISO.x0 + (x - y) * q / 2) / ISO.w, (ISO.y0 + (x + y) * q / 4 - 1.5 * q * (L || 0)) / ISO.w];
  }
  function unproj(vx, vy, L) {
    if (!st.iso) return [vx * W, vy * W];
    const q = ISO.sqr, d = (vx * ISO.w - ISO.x0) / (q / 2), e = (vy * ISO.w - ISO.y0 + 1.5 * q * (L || 0)) / (q / 4);
    return [(d + e) / 2, (e - d) / 2];
  }
  // screen px per square: top = 1 image px per square; iso = half a tile diamond's width (similar on-screen size)
  const unit = () => st.iso ? ISO.w / (ISO.sqr / 2) : W;
  function frame() {
    const vp = viewer.viewport, b = vp.getBoundsNoRotate(true);
    const cw = viewer.container.clientWidth, ch = viewer.container.clientHeight;
    const k = cw / b.width; // screen px per viewport unit
    const s = k / unit(), L0 = st.floor;
    // P: square (+ floor) -> screen px
    const P = (x, y, L = L0) => { const [vx, vy] = proj(x, y, L); return [(vx - b.x) * k, (vy - b.y) * k]; };
    const U = (px, py) => unproj(b.x + px / k, b.y + py / k, L0);
    const [cx, cy] = U(cw / 2, ch / 2);
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity; // squares visible (bounding box)
    for (const [px, py] of [[0, 0], [cw, 0], [0, ch], [cw, ch]]) {
      const [x, y] = U(px, py); x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
    }
    return { x0, y0, x1, y1, s, cw, ch, cx, cy, P, U, iso: st.iso };
  }
  const pt = (x, y, L = st.floor) => { const [vx, vy] = proj(x, y, L); return new OpenSeadragon.Point(vx, vy); };
  const zoomForS = (s) => s * unit() / viewer.container.clientWidth;
  // viewport rect covering squares x0..x1, y0..y1 (a diamond in iso)
  function rectFor(x0, y0, x1, y1, L = st.floor) {
    let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
    for (const [x, y] of [[x0, y0], [x1, y0], [x0, y1], [x1, y1]]) {
      const [vx, vy] = proj(x, y, L); a = Math.min(a, vx); b = Math.min(b, vy); c = Math.max(c, vx); d = Math.max(d, vy);
    }
    return new OpenSeadragon.Rect(a, b, c - a, d - b);
  }

  // ------------------------------------------------------------ top / isometric switch
  function setView(iso) {
    iso = !!iso && st.hasIso !== false;
    if (iso === st.iso) { updateViewUI(); return; }
    const F = st.viewerReady ? frame() : null;
    st.iso = iso; S.view = iso ? "iso" : "top"; saveSettings();
    if (F) st.pendingView = { x: F.cx, y: F.cy, s: F.s };
    for (const [, e] of items) if (e.item) viewer.world.removeItem(e.item);
    items.clear();
    viewer.viewport.maxZoomPixelRatio = iso ? 1.5 : 4;
    viewer.imageSmoothingEnabled = iso; if (viewer.drawer.setImageSmoothingEnabled) viewer.drawer.setImageSmoothingEnabled(iso);
    viewer.open(layerUrl("base:0"));
    updateViewUI();
  }
  function updateViewUI() {
    const b = $("viewbtn"); if (!b) return;
    b.disabled = !st.hasIso && !st.iso;
    b.classList.toggle("on", st.iso);
    b.title = b.disabled ? "Isometric view: not rendered" : st.iso ? "Switch to top view (V)" : "Switch to isometric view (V)";
    b.setAttribute("aria-pressed", String(st.iso));
  }
  $("viewbtn").onclick = () => setView(!st.iso);
  function flyTo(x, y, s, immediate) {
    const vp = viewer.viewport;
    if (s) vp.zoomTo(clamp(zoomForS(s), vp.getMinZoom(), vp.getMaxZoom()), null, !!immediate);
    vp.panTo(pt(x, y), !!immediate);
  }

  // ------------------------------------------------------------ URL state
  let hashTimer = 0, applyingHash = false;
  function scheduleHash() {
    if (applyingHash || hashTimer) return;
    hashTimer = setTimeout(() => { hashTimer = 0; writeHash(); }, 500);
  }
  function writeHash() {
    if (!st.viewerReady) return;
    const F = frame();
    const p = new URLSearchParams(location.search);
    if (st.follow) p.set("follow", st.follow); else p.delete("follow");
    if (st.iso) p.set("view", "iso"); else p.delete("view");
    const qs = p.toString();
    const url = `${location.pathname}${qs ? "?" + qs : ""}#${Math.round(F.cx)}x${Math.round(F.cy)}x${+F.s.toFixed(2)}${st.floor ? "x" + st.floor : ""}`;
    if (url !== location.pathname + location.search + location.hash) history.replaceState(null, "", url);
  }
  function parseHash() {
    const m = /^#?(-?\d+(?:\.\d+)?)x(-?\d+(?:\.\d+)?)x(\d+(?:\.\d+)?)(?:x(-?\d+))?/.exec(decodeURIComponent(location.hash));
    return m ? { x: +m[1], y: +m[2], s: +m[3], f: m[4] != null ? +m[4] : 0 } : null;
  }
  function applyInitialView() {
    const v = parseHash();
    if (v) { if (st.floorsLoaded) setFloor(v.f, true); else st.pendingFloor = v.f; flyTo(v.x, v.y, v.s, true); }
    else viewer.viewport.goHome(true);
    const fu = params.get("follow");
    if (fu) { st.follow = fu; st.selected = fu; }
  }
  window.addEventListener("hashchange", () => {
    const v = parseHash(); if (!v) return;
    applyingHash = true; stopFollow(); setFloor(v.f); flyTo(v.x, v.y, v.s);
    setTimeout(() => { applyingHash = false; }, 900);
  });

  // ------------------------------------------------------------ floors
  function setFloor(f, quiet) {
    f = clamp(Math.round(f), st.minF, st.maxF);
    if (f === st.floor && !quiet) { updateFloorUI(); return; }
    st.floor = f;
    updateFloorUI(); syncLayers(); st.dirty = true; scheduleHash();
  }
  function updateFloorUI() {
    $("floorind").textContent = floorShort(st.floor);
    $("floorind").title = floorName(st.floor) + " (click to choose)";
    $("floorup").disabled = st.floor >= st.maxF; $("floordown").disabled = st.floor <= st.minF;
    if (!$("floorpick").hidden) buildFloorPicker();
  }
  function buildFloorPicker() {
    const counts = {};
    for (const p of players.values()) { const f = floorOf(p.z); counts[f] = (counts[f] || 0) + 1; }
    const fp = $("floorpick"); fp.replaceChildren();
    for (let f = st.maxF; f >= st.minF; f--) {
      const n = counts[f];
      fp.append(h("button", { class: f === st.floor ? "cur" : null, onclick: () => { setFloor(f); fp.hidden = true; } },
        floorName(f), n ? h("span", { class: "n" }, `${n} player${n > 1 ? "s" : ""}`) : null));
    }
    const cur = fp.querySelector(".cur"); if (cur) cur.scrollIntoView({ block: "center" });
  }
  $("floorup").onclick = () => setFloor(st.floor + 1);
  $("floordown").onclick = () => setFloor(st.floor - 1);
  $("floorind").onclick = (e) => { e.stopPropagation(); const fp = $("floorpick"); closePops(fp); fp.hidden = !fp.hidden; if (!fp.hidden) buildFloorPicker(); };
  // Shift + scroll changes floor (capture phase, before OpenSeadragon zooms).
  let wheelAcc = 0;
  $("map").addEventListener("wheel", (e) => {
    if (!e.shiftKey) return;
    e.preventDefault(); e.stopPropagation();
    wheelAcc += e.deltaY || e.deltaX;
    if (Math.abs(wheelAcc) > 60) { setFloor(st.floor + (wheelAcc < 0 ? 1 : -1)); wheelAcc = 0; }
  }, { capture: true, passive: false });

  async function exists(url) {
    try { const r = await fetch(url, { method: "HEAD", cache: "no-cache" }); return r.ok; } catch { return false; }
  }
  async function probeFloors() {
    // places.json lists the floors that have tiles (every layerN.dzi exists, even empty ones).
    st.floors = Array.isArray(places.floors) && places.floors.length ? places.floors.slice() : [0];
    if (!st.floors.includes(0)) st.floors.push(0);
    st.minF = Math.min(...st.floors); st.maxF = Math.max(...st.floors);
    try {
      const list = await (await fetch("map_data/saves/map_list.json", { cache: "no-cache" })).json();
      // The save overlay is re-rendered every few minutes and only covers changed areas:
      // load it on every floor and let missing tiles stay transparent.
      if (Array.isArray(list) && list.length && await exists(`map_data/saves/${encodeURIComponent(list[0])}/base_top/layer0.dzi`)) {
        st.saveName = String(list[0]); st.floors.forEach((l) => st.saveFloors.add(l));
      }
    } catch { /* no save overlay */ }
    [st.hasZombie, st.hasForaging, st.hasIso] = await Promise.all(
      ["map_data/zombie_top/layer0.dzi", "map_data/foraging_top/layer0.dzi", "map_data/base/layer0.dzi"].map(exists));
    if (st.hasIso) {
      try {
        const mi = await (await fetch("map_data/base/map_info.json")).json();
        if (mi.w && mi.sqr) Object.assign(ISO, { w: mi.w, x0: mi.x0, y0: mi.y0, sqr: mi.sqr });
      } catch { /* keep defaults */ }
      if (st.saveName) st.saveIso = await exists(`map_data/saves/${encodeURIComponent(st.saveName)}/base/layer0.dzi`);
    }
    if (!st.saveName) disableRow("save", "no save render yet");
    if (!st.hasZombie) disableRow("zombie"); if (!st.hasForaging) disableRow("foraging");
    updateViewUI();
    st.floorsLoaded = true;
    if (st.pendingFloor != null) { const f = st.pendingFloor; st.pendingFloor = null; setFloor(f, true); }
    updateFloorUI(); syncLayers();
  }
  function disableRow(key, why) { const r = document.querySelector(`[data-set="${key}"]`); if (r) { r.classList.add("disabled"); if (why) r.title = why; } }

  // ------------------------------------------------------------ static data
  async function loadPlaces() {
    try { Object.assign(places, await (await fetch("data/places.json")).json()); } catch { /* optional */ }
    try {
      const marks = await (await fetch("map_data/streets/marks.json")).json();
      streets = marks.filter((m) => m.type === "polyline" && m.points && m.points.length > 1).map((m) => {
        const pts = m.points.map((p) => [p.x, p.y]);
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const [x, y] of pts) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
        return { name: m.name || "", vz: m.visible_zoom_level || 0, color: m.color || "rgba(255,255,255,.5)", width: m.width || 8, pts, bbox: [x0, y0, x1, y1] };
      });
    } catch { disableRow("streetNames"); disableRow("streetLines"); }
    if (!places.basements.length) disableRow("basements");
    buildSearchIndex(); st.dirty = true;
  }
  async function ensureRooms() {
    if (rooms || roomsLoading || !S.rooms) return;
    roomsLoading = true; toast("Loading room data…");
    try {
      const marks = await (await fetch("map_data/rooms/marks.json")).json();
      rooms = new Map();
      for (const m of marks) {
        if (!m.rects || !m.rects.length) continue;
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const r of m.rects) { x0 = Math.min(x0, r.x); y0 = Math.min(y0, r.y); x1 = Math.max(x1, r.x + r.width); y1 = Math.max(y1, r.y + r.height); }
        const f = m.layer || 0;
        if (!rooms.has(f)) rooms.set(f, []);
        rooms.get(f).push({ x0, y0, x1, y1, name: m.name, color: m.color || "silver", rects: m.rects });
      }
    } catch { toast("Room data could not be loaded", "offline"); S.rooms = false; syncMenu(); }
    roomsLoading = false; st.dirty = true;
  }

  // ------------------------------------------------------------ overlay drawing
  const cv = $("overlay"), ctx = cv.getContext("2d");
  function sizeCanvas() {
    const dpr = window.devicePixelRatio || 1;
    cv.width = Math.round(innerWidth * dpr); cv.height = Math.round(innerHeight * dpr);
    cv.style.width = innerWidth + "px"; cv.style.height = innerHeight + "px";
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0); st.dirty = true;
  }
  window.addEventListener("resize", sizeCanvas); sizeCanvas();

  const placed = [];
  const UI_SEL = "#searchwrap, #menubtn, #title, #viewstack, #floorstack, #drawstack, #zoomstack, #status, #coords";
  function uiBoxes() {
    const out = [];
    for (const el of document.querySelectorAll(UI_SEL)) {
      if (!el.getClientRects().length || el.classList.contains("idle")) continue;
      const r = el.getBoundingClientRect(); out.push([r.left - 4, r.top - 4, r.right + 4, r.bottom + 4]);
    }
    return out;
  }
  function fits(x0, y0, x1, y1) {
    for (const b of placed) if (x0 < b[2] && x1 > b[0] && y0 < b[3] && y1 > b[1]) return false;
    placed.push([x0, y0, x1, y1]); return true;
  }
  function outlinedText(text, x, y, font, fill, align = "left", base = "middle") {
    ctx.font = font; ctx.textAlign = align; ctx.textBaseline = base;
    ctx.lineJoin = "round"; ctx.lineWidth = 3.2; ctx.strokeStyle = "rgba(0,0,0,.82)";
    ctx.strokeText(text, x, y); ctx.fillStyle = fill; ctx.fillText(text, x, y);
  }
  const FONT = '-apple-system,BlinkMacSystemFont,"SF Pro Text",Inter,"Segoe UI",Roboto,sans-serif';

  function draw(now) {
    const F = frame(), L = S.labelScale;
    ctx.clearRect(0, 0, F.cw, F.ch);
    placed.length = 0; hits = [];
    for (const el of uiBoxes()) placed.push(el); // map labels stay out from under the buttons
    const inView = (x0, y0, x1, y1, m = 0) => x1 >= F.x0 - m && x0 <= F.x1 + m && y1 >= F.y0 - m && y0 <= F.y1 + m;
    const P = F.P;
    // rectangle of squares as a path (a diamond in iso)
    const quad = (x, y, w, hh) => {
      const a = P(x, y), b = P(x + w, y), c = P(x + w, y + hh), d = P(x, y + hh);
      ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.lineTo(c[0], c[1]); ctx.lineTo(d[0], d[1]); ctx.closePath();
    };

    // possible basements (on ground floor and below)
    if (S.basements && st.floor <= 0 && F.s > 0.08) {
      ctx.fillStyle = "rgba(191,90,242,.28)"; ctx.strokeStyle = "rgba(191,90,242,.9)"; ctx.lineWidth = 1;
      for (const [x, y, w, hh] of places.basements) {
        if (!inView(x, y, x + w, y + hh)) continue;
        if (Math.min(w, hh) * F.s < 2) { const [a, b] = P(x + w / 2, y + hh / 2); ctx.fillRect(a - 1, b - 1, 2, 2); continue; }
        ctx.beginPath(); quad(x, y, w, hh); ctx.fill(); if (F.s > 0.6) ctx.stroke();
      }
    }
    // rooms on the current floor
    if (S.rooms && rooms && F.s > 0.25) {
      const list = rooms.get(st.floor) || [];
      ctx.lineWidth = 1;
      for (const r of list) {
        if (!inView(r.x0, r.y0, r.x1, r.y1)) continue;
        ctx.globalAlpha = .3; ctx.fillStyle = r.color;
        ctx.beginPath(); for (const q of r.rects) quad(q.x, q.y, q.width, q.height); ctx.fill();
        if (F.s > 1.5) { ctx.globalAlpha = .8; ctx.strokeStyle = r.color; ctx.stroke(); }
      }
      ctx.globalAlpha = 1;
      if (F.s > 3) for (const r of list) {
        if (!inView(r.x0, r.y0, r.x1, r.y1)) continue;
        const [x, y] = P((r.x0 + r.x1) / 2, (r.y0 + r.y1) / 2);
        if ((r.x1 - r.x0) * F.s > 40) outlinedText(r.name, x, y, `500 ${10 * L}px ${FONT}`, "#fff", "center");
      }
    }
    // street lines
    if (S.streetLines) {
      ctx.lineCap = "round"; ctx.lineJoin = "round";
      for (const st2 of streets) {
        if (!inView(...st2.bbox, 20)) continue;
        if (F.s < 0.25 && st2.vz > 0) continue;
        ctx.strokeStyle = st2.color; ctx.lineWidth = clamp(st2.width * F.s * 0.7, 1.5, 12);
        ctx.beginPath(); st2.pts.forEach(([x, y], i) => { const [X, Y] = P(x, y); i ? ctx.lineTo(X, Y) : ctx.moveTo(X, Y); }); ctx.stroke();
      }
    }
    // cell grid
    if (S.grid && F.s * CELL >= 18) {
      ctx.strokeStyle = "rgba(255,255,255,.28)"; ctx.lineWidth = 1; ctx.beginPath();
      const cx0 = Math.floor(F.x0 / CELL), cx1 = Math.ceil(F.x1 / CELL);
      const cy0 = Math.floor(F.y0 / CELL), cy1 = Math.ceil(F.y1 / CELL);
      const line = (ax, ay, bx, by) => { const a = P(ax, ay), b = P(bx, by); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); };
      for (let c = cx0; c <= cx1; c++) line(c * CELL, cy0 * CELL, c * CELL, cy1 * CELL);
      for (let c = cy0; c <= cy1; c++) line(cx0 * CELL, c * CELL, cx1 * CELL, c * CELL);
      ctx.stroke();
      if (F.s * CELL >= 110) for (let a = cx0; a <= cx1; a++) for (let b = cy0; b <= cy1; b++) {
        const [X, Y] = P(a * CELL, b * CELL);
        if (X > -60 && Y > -20 && X < F.cw && Y < F.ch) outlinedText(`${a},${b}`, X + (F.iso ? -12 : 5), Y + (F.iso ? 16 : 9), `600 ${10.5 * L}px ${FONT}`, "rgba(255,255,255,.75)");
      }
    }
    // drawings
    drawStrokes(F);
    // trails
    if (S.players && S.trails) drawTrails(F, now);

    // players first in the collision list, so labels avoid them
    const marks = playerMarks(F, now);
    for (const m of marks) placed.push(S.names && F.s >= 0.3 ? [m.sx - 55, m.sy - 34, m.sx + 55, m.sy + 12] : [m.sx - 10, m.sy - 10, m.sx + 10, m.sy + 10]);

    // towns
    if (F.s < 2.2) {
      const size = (F.s < 0.12 ? 12 : F.s < 0.5 ? 14 : 16) * L;
      ctx.font = `700 ${size}px ${FONT}`;
      for (const [name, x, y] of places.towns) {
        if (!inView(x, y, x, y, 400)) continue;
        const t = name.toUpperCase().split("").join(" "), w = ctx.measureText(t).width + name.length * 1.5;
        const [X, Y] = P(x, y);
        if (fits(X - w / 2, Y - size / 2, X + w / 2, Y + size / 2)) {
          ctx.letterSpacing = "2px"; outlinedText(name.toUpperCase(), X, Y, `700 ${size}px ${FONT}`, "#fff", "center"); ctx.letterSpacing = "0px";
        }
      }
    }
    // points of interest
    if (S.poi && F.s >= 1.1) {
      const size = 12 * L, font = `600 ${size}px ${FONT}`; ctx.font = font;
      for (const [name, x, y] of places.pois) {
        if (!inView(x, y, x, y, 50)) continue;
        const [X, Y] = P(x, y), w = ctx.measureText(name).width;
        if (!fits(X - 4, Y - size / 2 - 1, X + 8 + w, Y + size / 2 + 1)) continue;
        ctx.beginPath(); ctx.arc(X, Y, 2.8, 0, 7); ctx.fillStyle = "#fff"; ctx.fill(); ctx.lineWidth = 1.5; ctx.strokeStyle = "rgba(0,0,0,.7)"; ctx.stroke();
        outlinedText(name, X + 7, Y, font, "#fff");
      }
    }
    // street names along the road
    if (S.streetNames) {
      const minS = [0.45, 1.1, 2.2], size = 10.5 * L, font = `500 ${size}px ${FONT}`; ctx.font = font;
      const done = new Map();
      for (const r of streets) {
        if (!r.name || F.s < minS[r.vz] || !inView(...r.bbox, 10)) continue;
        const tw = ctx.measureText(r.name).width + 12;
        let best = null;
        for (let i = 1; i < r.pts.length; i++) {
          const [ax, ay] = P(...r.pts[i - 1]), [bx, by] = P(...r.pts[i]);
          const len = Math.hypot(bx - ax, by - ay);
          if (len < tw || (best && len <= best.len)) continue;
          const mx = (ax + bx) / 2, my = (ay + by) / 2;
          if (mx < 0 || my < 0 || mx > F.cw || my > F.ch) continue;
          best = { len, mx, my, a: Math.atan2(by - ay, bx - ax) };
        }
        if (!best) continue;
        const prev = done.get(r.name);
        if (prev && prev.some(([x, y]) => Math.hypot(x - best.mx, y - best.my) < 350)) continue;
        let a = best.a; if (a > Math.PI / 2) a -= Math.PI; if (a < -Math.PI / 2) a += Math.PI;
        const hw = Math.abs(Math.cos(a)) * tw / 2 + Math.abs(Math.sin(a)) * size / 2;
        const hh = Math.abs(Math.sin(a)) * tw / 2 + Math.abs(Math.cos(a)) * size / 2;
        if (!fits(best.mx - hw, best.my - hh, best.mx + hw, best.my + hh)) continue;
        (done.get(r.name) || done.set(r.name, []).get(r.name)).push([best.mx, best.my]);
        ctx.save(); ctx.translate(best.mx, best.my); ctx.rotate(a);
        outlinedText(r.name, 0, 0, font, "rgba(255,255,255,.95)", "center"); ctx.restore();
      }
    }
    drawPlayers(F, marks);
    updateEdges(F, marks);
  }

  // ------------------------------------------------------------ players: model
  function displayPos(p, now) {
    const k = p.dur > 0 ? clamp((now - p.t0) / p.dur, 0, 1) : 1;
    return [p.fx0 + (p.tx - p.fx0) * k, p.fy0 + (p.ty - p.fy0) * k, k < 1];
  }
  let animating = false;
  function playerMarks(F, now) {
    const out = []; animating = false;
    if (!S.players) return out;
    for (const p of players.values()) {
      const [x, y, moving] = displayPos(p, now); if (moving) animating = true;
      p.dx = x; p.dy = y;
      const [X, Y] = F.P(x, y, +p.z || 0);
      out.push({ p, x, y, sx: X, sy: Y, ghost: false });
    }
    if (S.ghosts) for (const g of ghosts.values()) {
      if (players.has(g.user)) continue;
      const [X, Y] = F.P(g.x, g.y, +g.z || 0);
      out.push({ p: g, x: g.x, y: g.y, sx: X, sy: Y, ghost: true });
    }
    return out;
  }
  function wedge(x, y, ang, len, color) {
    const g = ctx.createRadialGradient(x, y, 0, x, y, len);
    g.addColorStop(0, color + "C0"); g.addColorStop(1, color + "00");
    ctx.fillStyle = g; ctx.beginPath(); ctx.moveTo(x, y); ctx.arc(x, y, len, ang - 0.42, ang + 0.42); ctx.closePath(); ctx.fill();
  }
  function pillLabel(text, x, y, dim) {
    ctx.font = `600 ${12 * S.labelScale}px ${FONT}`;
    const w = ctx.measureText(text).width + 16, hgt = 20 * S.labelScale;
    ctx.globalAlpha = dim ? .55 : 1;
    ctx.fillStyle = "rgba(22,26,31,.82)"; ctx.strokeStyle = "rgba(255,255,255,.16)"; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.roundRect(x - w / 2, y - hgt / 2, w, hgt, hgt / 2); ctx.fill(); ctx.stroke();
    ctx.fillStyle = "#fff"; ctx.textAlign = "center"; ctx.textBaseline = "middle"; ctx.fillText(text, x, y + .5);
    ctx.globalAlpha = 1;
  }
  function drawPlayers(F, marks) {
    const full = F.s >= 0.3;
    // clusters at low zoom
    if (!full) {
      const groups = [];
      for (const m of marks) {
        if (m.ghost) continue;
        const g = groups.find((q) => Math.hypot(q.sx - m.sx, q.sy - m.sy) < 16);
        if (g) { g.n++; g.list.push(m); } else groups.push({ sx: m.sx, sy: m.sy, n: 1, list: [m] });
      }
      for (const m of marks) if (m.ghost) {
        ctx.globalAlpha = .5; ctx.setLineDash([2, 2]); ctx.strokeStyle = "#ddd"; ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.arc(m.sx, m.sy, 4, 0, 7); ctx.stroke(); ctx.setLineDash([]); ctx.globalAlpha = 1;
      }
      for (const g of groups) {
        const p = g.list[0].p, r = g.n > 1 ? 9 : 5.5;
        ctx.beginPath(); ctx.arc(g.sx, g.sy, r, 0, 7);
        ctx.fillStyle = g.n > 1 ? "#0A84FF" : (p.dead ? "#555" : p.color); ctx.fill();
        ctx.lineWidth = 2; ctx.strokeStyle = "#fff"; ctx.stroke();
        if (g.n > 1) { ctx.fillStyle = "#fff"; ctx.font = `700 10px ${FONT}`; ctx.textAlign = "center"; ctx.textBaseline = "middle"; ctx.fillText(g.n, g.sx, g.sy + .5); }
        else if (S.names) outlinedText(p.name || p.user, g.sx + 9, g.sy, `600 ${11 * S.labelScale}px ${FONT}`, "#fff");
        hits.push({ x: g.sx, y: g.sy, r: r + 6, users: g.list.map((m) => m.p.user) });
      }
      return;
    }
    for (const m of marks) {
      const p = m.p, X = m.sx, Y = m.sy;
      if (X < -80 || Y < -80 || X > F.cw + 80 || Y > F.ch + 80) continue;
      const pf = floorOf(p.z), other = pf !== st.floor;
      if (m.ghost) {
        ctx.globalAlpha = .55; ctx.setLineDash([3, 3]); ctx.strokeStyle = "#eee"; ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(X, Y, 7, 0, 7); ctx.stroke(); ctx.setLineDash([]); ctx.globalAlpha = 1;
        if (S.names) pillLabel(`${p.name || p.user} · ${ago(Date.now() - p.seen)}`, X, Y - 20, true);
        hits.push({ x: X, y: Y, r: 14, users: [p.user], ghost: true });
        continue;
      }
      ctx.globalAlpha = other ? .45 : 1;
      if (!p.dead && p.fxd != null && F.s >= 0.6) {
        const [ax, ay] = F.P(0, 0), [bx, by] = F.P(p.fxd, p.fyd); // facing in screen space (rotated in iso)
        wedge(X, Y, Math.atan2(by - ay, bx - ax), clamp(F.s * 14, 34, 80), p.color);
      }
      if (st.follow === p.user) {
        ctx.beginPath(); ctx.arc(X, Y, 15, 0, 7); ctx.fillStyle = "rgba(10,132,255,.18)"; ctx.fill();
        ctx.beginPath(); ctx.arc(X, Y, 11, 0, 7); ctx.fillStyle = "rgba(10,132,255,.3)"; ctx.fill();
      } else if (st.selected === p.user) {
        ctx.beginPath(); ctx.arc(X, Y, 12, 0, 7); ctx.strokeStyle = "rgba(255,255,255,.7)"; ctx.lineWidth = 1.5; ctx.stroke();
      }
      ctx.beginPath();
      if (p.vehicle && !p.dead) ctx.roundRect(X - 7.5, Y - 7.5, 15, 15, 4); else ctx.arc(X, Y, 7, 0, 7);
      ctx.fillStyle = p.dead ? "#3a3a3a" : p.color; ctx.fill();
      ctx.lineWidth = 2.5; ctx.strokeStyle = p.dead ? "#ccc" : "#fff"; ctx.stroke();
      if (p.dead) { ctx.strokeStyle = "#fff"; ctx.lineWidth = 1.8; ctx.beginPath(); ctx.moveTo(X - 3, Y - 3); ctx.lineTo(X + 3, Y + 3); ctx.moveTo(X + 3, Y - 3); ctx.lineTo(X - 3, Y + 3); ctx.stroke(); }
      if (other) {
        ctx.globalAlpha = 1; const t = floorShort(pf);
        ctx.font = `800 10px ${FONT}`; const w = ctx.measureText(t).width + 8;
        ctx.fillStyle = "#D43B2A"; ctx.beginPath(); ctx.roundRect(X + 5, Y + 3, w, 14, 4); ctx.fill();
        ctx.fillStyle = "#fff"; ctx.textAlign = "center"; ctx.textBaseline = "middle"; ctx.fillText(t, X + 5 + w / 2, Y + 10.5);
      }
      if (S.names) pillLabel((p.name || p.user) + (p.dead ? " (dead)" : ""), X, Y - 22, other);
      ctx.globalAlpha = 1;
      hits.push({ x: X, y: Y, r: 14, users: [p.user] });
    }
  }
  function drawTrails(F, now) {
    const cut = Date.now() - TRAIL_MIN * 60e3;
    ctx.lineCap = "round"; ctx.lineJoin = "round"; ctx.lineWidth = clamp(F.s * 1.5, 1.5, 4);
    for (const [user, tr] of trails) {
      while (tr.length && tr[0][0] < cut) tr.shift();
      const p = players.get(user); if (!p || tr.length < 2) continue;
      ctx.strokeStyle = p.color + "99"; ctx.beginPath();
      let prev = null;
      const pz = +p.z || 0;
      for (const [, x, y] of tr) {
        const [X, Y] = F.P(x, y, pz);
        if (!prev || Math.hypot(x - prev[0], y - prev[1]) > 60) ctx.moveTo(X, Y); else ctx.lineTo(X, Y);
        prev = [x, y];
      }
      if (prev && p.dx != null && Math.hypot(p.dx - prev[0], p.dy - prev[1]) < 60) ctx.lineTo(...F.P(p.dx, p.dy, pz));
      ctx.stroke();
    }
  }

  // off-screen indicators
  const edgeEls = new Map();
  function updateEdges(F, marks) {
    const seen = new Set(), cx = F.cw / 2, cy = F.ch / 2;
    const mx0 = 90, mx1 = F.cw - (F.cw <= 700 ? 110 : 150), my0 = 100, my1 = F.ch - 60; // keep clear of the floating controls
    if (KIOSK || document.body.classList.contains("hide-ui")) { for (const e of edgeEls.values()) e.remove(); edgeEls.clear(); return; }
    for (const m of marks) {
      if (m.ghost) continue;
      if (m.sx >= 0 && m.sy >= 0 && m.sx <= F.cw && m.sy <= F.ch) continue;
      const dx = m.sx - cx, dy = m.sy - cy;
      const kx = dx > 0 ? (mx1 - cx) / dx : dx < 0 ? (mx0 - cx) / dx : Infinity;
      const ky = dy > 0 ? (my1 - cy) / dy : dy < 0 ? (my0 - cy) / dy : Infinity;
      const k = Math.min(kx, ky), ex = cx + dx * k, ey = cy + dy * k;
      const user = m.p.user; seen.add(user);
      let el = edgeEls.get(user);
      if (!el) {
        el = h("button", { class: "edge glass", onclick: () => { select(user); flyTo(m.p.dx, m.p.dy, Math.max(frame().s, 2)); } },
          h("span", { class: "arr" }), h("span", { class: "t" }));
        $("edges").append(el); edgeEls.set(user, el);
      }
      el.style.setProperty("--c", m.p.color);
      const hw = el.offsetWidth / 2, hh = el.offsetHeight / 2;
      el.style.left = clamp(ex, 8 + hw, mx1 + (F.cw <= 700 ? 40 : 70) - hw) + "px";
      el.style.top = clamp(ey, my0 + hh - 30, my1 - hh) + "px";
      el.firstChild.style.transform = `rotate(${Math.atan2(dy, dx) * 180 / Math.PI + 90}deg)`;
      el.lastChild.textContent = `${m.p.name || user} · ${fmtDist(Math.hypot(m.x - F.cx, m.y - F.cy))}`;
    }
    for (const [u, el] of edgeEls) if (!seen.has(u)) { el.remove(); edgeEls.delete(u); }
  }

  // ------------------------------------------------------------ main loop
  function loop(now) {
    requestAnimationFrame(loop);
    if (st.follow) {
      const p = players.get(st.follow);
      if (p) {
        const [x, y] = displayPos(p, now);
        const F = frame();
        if (Math.abs(F.cx - x) * F.s > 0.5 || Math.abs(F.cy - y) * F.s > 0.5) viewer.viewport.panTo(pt(x, y), F.s * Math.hypot(F.cx - x, F.cy - y) < 400);
        const pf = floorOf(p.z); if (pf !== st.floor) setFloor(pf);
      }
    }
    if (st.dirty || animating || S.ghosts && ghosts.size) {
      st.dirty = false; draw(now);
    }
  }
  requestAnimationFrame(loop);

  // ------------------------------------------------------------ player feed
  function ingest(payload) {
    const now = performance.now(), wall = Date.now();
    st.payload = payload; st.recvAt = wall;
    const prevStatus = st.conn;
    st.conn = payload.status || "offline";
    if (payload.session && st.session && payload.session !== st.session && !st.firstData) toast("Server restarted", "stale");
    if (payload.session) st.session = payload.session;
    const list = Array.isArray(payload.players) ? payload.players : [];
    const interval = clamp(+payload.interval || 1000, 250, 10000);
    const seen = new Set();
    for (const d of list) {
      if (!d || d.user == null || !isFinite(+d.x) || !isFinite(+d.y)) continue;
      const user = String(d.user); seen.add(user);
      let p = players.get(user);
      const x = +d.x, y = +d.y;
      if (!p) {
        p = { user, fx0: x, fy0: y, tx: x, ty: y, t0: now, dur: 0 };
        players.set(user, p);
        if (!st.firstData) toast(`${d.name || user} joined ${nearTown(x, y).near || ""}`.trim(), "live");
        ghosts.delete(user);
      } else {
        const [cx, cy] = displayPos(p, now);
        const jump = Math.hypot(x - cx, y - cy) > 50 || floorOf(d.z) !== floorOf(p.z);
        p.fx0 = jump ? x : cx; p.fy0 = jump ? y : cy; p.tx = x; p.ty = y; p.t0 = now; p.dur = jump ? 0 : interval * 1.1;
        if (d.dead && !p.dead) toast(`${d.name || user} died ${nearTown(x, y).near || ""}`.trim(), "offline");
      }
      p.name = d.name || user; p.z = +d.z || 0; p.dead = !!d.dead; p.vehicle = !!d.vehicle; p.admin = !!d.admin;
      p.faction = d.faction || null; p.color = p.faction ? hashColor("f:" + p.faction) : hashColor(user);
      p.fxd = isFinite(+d.fx) && d.fx != null ? +d.fx : null; p.fyd = isFinite(+d.fy) && d.fy != null ? +d.fy : null;
      p.dataAt = wall - (+payload.age_ms || 0);
      p.lastPos = p.lastPos || [x, y]; p.idleSince = p.idleSince || wall;
      if (Math.hypot(x - p.lastPos[0], y - p.lastPos[1]) > 1) { p.lastPos = [x, y]; p.idleSince = wall; }
      const tr = trails.get(user) || trails.set(user, []).get(user);
      const last = tr[tr.length - 1];
      if (!last || Math.hypot(last[1] - x, last[2] - y) > 0.7) tr.push([wall, x, y]);
    }
    for (const [user, p] of players) {
      if (seen.has(user)) continue;
      players.delete(user);
      ghosts.set(user, { user, name: p.name, x: p.tx, y: p.ty, z: p.z, seen: wall });
      if (payload.status === "live") toast(`${p.name} left ${nearTown(p.tx, p.ty).near || ""}`.trim());
    }
    if (payload.status !== "live" && Array.isArray(payload.last_players)) {
      const seenAt = wall - (+payload.age_ms || 0);
      for (const d of payload.last_players) {
        if (!d || d.user == null || !isFinite(+d.x)) continue;
        const g = ghosts.get(String(d.user));
        if (!g || g.seen < seenAt) ghosts.set(String(d.user), { user: String(d.user), name: d.name || String(d.user), x: +d.x, y: +d.y, z: +d.z || 0, seen: seenAt });
      }
    }
    pruneGhosts();
    if (prevStatus === "lost" && st.conn !== "lost") toast("Reconnected", "live");
    st.firstData = false; st.dirty = true;
    renderStatus(); renderPanel();
    if (!$("floorpick").hidden) buildFloorPicker();
    if (!$("followmenu").hidden) buildFollowMenu();
    if (!$("results").hidden) runSearch();
  }
  function pruneGhosts() {
    const cut = Date.now() - GHOST_HOURS * 3600e3;
    for (const [u, g] of ghosts) if (!(g.seen > cut)) ghosts.delete(u);
    LS.set("ghosts", Object.fromEntries(ghosts));
  }

  let es = null, pollTimer = 0, pollDelay = 2000, lostTimer = 0;
  function connect() {
    if ("EventSource" in window && !st.noSSE) {
      es = new EventSource("api/stream");
      es.onmessage = (e) => { clearTimeout(lostTimer); try { ingest(JSON.parse(e.data)); } catch { /* ignore bad frame */ } };
      es.onerror = () => {
        if (es.readyState === EventSource.CLOSED) { es = null; st.noSSE = true; poll(); return; }
        clearTimeout(lostTimer);
        lostTimer = setTimeout(() => { st.conn = "lost"; renderStatus(); renderPanel(); }, 4000);
      };
    } else poll();
  }
  async function poll() {
    clearTimeout(pollTimer);
    try {
      const r = await fetch("api/players", { cache: "no-store" });
      if (!r.ok) throw new Error(r.status);
      ingest(await r.json()); pollDelay = 2000;
    } catch {
      if (st.conn !== "lost") { st.conn = "lost"; renderStatus(); renderPanel(); }
      pollDelay = Math.min(pollDelay * 1.6, 30000);
    }
    pollTimer = setTimeout(poll, pollDelay);
  }

  // ------------------------------------------------------------ status + panel
  function statusText() {
    const p = st.payload, n = players.size;
    if (st.conn === "lost") return ["offline", "Server offline · reconnecting"];
    if (!p || st.conn === "connecting") return ["", "Connecting…"];
    if (st.conn === "live") return ["live", `Live · ${n} online`];
    if (st.conn === "stale") {
      const age = (+p.age_ms || 0) + (Date.now() - st.recvAt);
      return ["stale", `Paused · last update ${ago(age)}`];
    }
    return ["offline", p.reason === "no data yet" ? "No data yet" : "Game server offline"];
  }
  function renderStatus() {
    const [cls, text] = statusText();
    for (const id of ["statusdot", "p-dot", "k-dot"]) $(id).className = "dot " + cls;
    $("statustext").textContent = text;
    $("m-online").textContent = players.size ? `${players.size} online` : "";
    const fname = st.follow && players.get(st.follow) ? ` · following ${players.get(st.follow).name}` : "";
    $("k-text").textContent = text + fname;
    $("p-sub").textContent = `${st.title || "Server"} · ${text}`;
  }
  function sortedPlayers() { return [...players.values()].sort((a, b) => (a.name || a.user).localeCompare(b.name || b.user)); }
  function stateWord(p) {
    if (p.dead) return "dead";
    if (p.vehicle) return "in vehicle";
    if (Date.now() - p.idleSince > 120e3) return `idle ${ago(Date.now() - p.idleSince).replace(" ago", "")}`;
    return "alive";
  }
  let panelPointer = false;
  $("plist").addEventListener("pointerdown", () => { panelPointer = true; });
  window.addEventListener("pointerup", () => { setTimeout(() => { panelPointer = false; }, 50); });
  function renderPanel() {
    if ($("panel").hidden || panelPointer) return;
    const list = $("plist"), rows = [];
    for (const p of sortedPlayers()) {
      const f = floorOf(p.z), following = st.follow === p.user;
      const meta = h("div", { class: "meta" },
        following ? h("span", { class: "chip blue" }, "Following") : null,
        h("span", { class: "chip" + (f !== 0 ? " red" : "") }, floorName(f)),
        `${stateWord(p)} · ${nearTown(p.tx, p.ty).text} · ${ago(Date.now() - p.dataAt)}`,
        p.faction ? ` · ${p.faction}` : "", p.admin ? " · staff" : "");
      const acts = (st.selected === p.user || following) ? h("div", { class: "acts" },
        h("button", { class: "btn primary", "data-act": "centre", "data-user": p.user }, "Centre on map"),
        h("button", { class: "btn", "data-act": following ? "unfollow" : "follow", "data-user": p.user }, following ? "Stop following" : "Follow")) : null;
      rows.push(h("div", { class: "prow", "data-user": p.user },
        h("span", { class: "cd", style: `background:${p.dead ? "#8E8E93" : p.color}` }),
        h("div", { class: "nm" }, p.name, " ", h("span", null, p.user !== p.name ? p.user : "")), meta, acts));
    }
    if (S.ghosts) for (const g of [...ghosts.values()].filter((g) => !players.has(g.user)).sort((a, b) => b.seen - a.seen)) {
      rows.push(h("div", { class: "prow ghost", "data-user": g.user, "data-ghost": "1" },
        h("span", { class: "cd" }), h("div", { class: "nm" }, g.name, " ", h("span", null, "offline")),
        h("div", { class: "meta" }, `last seen ${ago(Date.now() - g.seen)} · ${nearTown(g.x, g.y).text}`)));
    }
    if (!rows.length) rows.push(h("div", { class: "empty" }, st.conn === "live" ? "Nobody is online right now." : "No players to show. The game server is paused or offline."));
    list.replaceChildren(...rows);
  }
  $("plist").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-act]"), row = e.target.closest(".prow");
    const user = (btn || row) && (btn || row).dataset.user; if (!user) return;
    if (btn) {
      const a = btn.dataset.act;
      if (a === "centre") centreOn(user); else if (a === "follow") follow(user); else stopFollow();
    } else centreOn(user);
    if (innerWidth <= 700 && btn) $("panel").classList.add("peek");
    renderPanel();
  });
  function openPanel(show = true) {
    $("panel").hidden = !show; $("panel").classList.remove("peek"); renderPanel();
  }
  $("p-close").onclick = () => openPanel(false);
  $("panel").querySelector(".grab").onclick = () => $("panel").classList.toggle("peek");
  $("status").onclick = () => openPanel($("panel").hidden);
  setInterval(() => { renderStatus(); renderPanel(); if (S.ghosts && ghosts.size) pruneGhosts(); }, 1000);

  // ------------------------------------------------------------ follow / select
  function select(user) { st.selected = user; st.dirty = true; renderPanel(); }
  function centreOn(user) {
    select(user);
    const p = players.get(user) || ghosts.get(user); if (!p) return;
    if (st.follow && st.follow !== user) stopFollow();
    const x = p.dx ?? p.tx ?? p.x, y = p.dy ?? p.ty ?? p.y;
    setFloor(floorOf(p.z)); flyTo(x, y, Math.max(frame().s, 2.5));
  }
  function follow(user) {
    if (!players.has(user)) { centreOn(user); return; }
    st.follow = user; st.selected = user; $("locate").classList.add("on");
    const p = players.get(user); setFloor(floorOf(p.z));
    viewer.viewport.zoomTo(clamp(zoomForS(Math.max(frame().s, 2.5)), 0, viewer.viewport.getMaxZoom()));
    renderPanel(); renderStatus(); scheduleHash(); st.dirty = true;
  }
  function stopFollow() {
    if (!st.follow) return;
    st.follow = null; $("locate").classList.remove("on"); renderPanel(); renderStatus(); scheduleHash(); st.dirty = true;
  }
  function fitAll() {
    const list = [...players.values()];
    if (!list.length) { toast("Nobody online: showing the whole map"); viewer.viewport.goHome(); return; }
    stopFollow();
    if (list.length === 1) { flyTo(list[0].tx, list[0].ty, 2.5); setFloor(floorOf(list[0].z)); return; }
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const p of list) { x0 = Math.min(x0, p.tx); y0 = Math.min(y0, p.ty); x1 = Math.max(x1, p.tx); y1 = Math.max(y1, p.ty); }
    const pad = Math.max(80, (x1 - x0) * .15, (y1 - y0) * .15);
    viewer.viewport.fitBounds(rectFor(x0 - pad, y0 - pad, x1 + pad, y1 + pad));
  }
  // manual pan stops follow (pinch-zoom does not)
  const activePointers = new Set();
  $("map").addEventListener("pointerdown", (e) => activePointers.add(e.pointerId), true);
  window.addEventListener("pointerup", (e) => activePointers.delete(e.pointerId), true);
  window.addEventListener("pointercancel", (e) => activePointers.delete(e.pointerId), true);
  viewer.addHandler("canvas-drag", (e) => {
    if (draw_.active) { e.preventDefaultAction = true; return; }
    if (st.follow && activePointers.size <= 1 && Math.hypot(e.delta.x, e.delta.y) > 2) stopFollow();
  });
  viewer.addHandler("canvas-scroll", (e) => {
    if (!st.follow) return;
    e.preventDefaultAction = true;
    viewer.viewport.zoomBy(e.scroll > 0 ? 1.25 : 0.8); viewer.viewport.applyConstraints();
  });
  viewer.addHandler("canvas-click", (e) => {
    if (!e.quick || draw_.active) return;
    const { x, y } = e.position;
    const hit = hits.filter((t) => Math.hypot(t.x - x, t.y - y) <= t.r).sort((a, b) => Math.hypot(a.x - x, a.y - y) - Math.hypot(b.x - x, b.y - y))[0];
    if (!hit) { closePops(); return; }
    if (hit.users.length > 1) { flyTo(...toWorldXY(x, y), frame().s * 4); return; }
    const user = hit.users[0];
    if (hit.ghost) { select(user); openPanel(true); return; }
    if (st.selected === user && !st.follow) follow(user); else { select(user); openPanel(true); }
  });
  function toWorldXY(px, py) { return frame().U(px, py); }
  $("locate").onclick = () => {
    if (st.follow) { stopFollow(); return; }
    if (st.selected && players.has(st.selected)) follow(st.selected); else fitAll();
  };
  $("zoomin").onclick = () => { viewer.viewport.zoomBy(1.6); viewer.viewport.applyConstraints(); };
  $("zoomout").onclick = () => { viewer.viewport.zoomBy(1 / 1.6); viewer.viewport.applyConstraints(); };

  // ------------------------------------------------------------ coordinates readout
  let coordIdle = 0;
  function showCoords(x, y) {
    const cxl = Math.floor(x / CELL), cyl = Math.floor(y / CELL);
    const el = $("coords");
    el.replaceChildren(h("b", null, `${Math.floor(x)}x${Math.floor(y)}`),
      h("span", null, `· Cell ${cxl}x${cyl} · Rel ${Math.floor(x - cxl * CELL)}x${Math.floor(y - cyl * CELL)} · ${floorName(st.floor)}`));
    el.classList.remove("idle"); clearTimeout(coordIdle);
    coordIdle = setTimeout(() => el.classList.add("idle"), 2500);
  }
  $("map").addEventListener("mousemove", (e) => { const [x, y] = toWorldXY(e.clientX, e.clientY); showCoords(x, y); });
  viewer.addHandler("canvas-drag-end", () => { if (activePointers.size === 0) { const F = frame(); showCoords(F.cx, F.cy); } });
  $("coords").onclick = async () => {
    writeHash();
    try { await navigator.clipboard.writeText(location.href); toast("Link to this view copied"); }
    catch { toast("Copy failed: the link is in the address bar"); }
  };
  $("map").addEventListener("mousemove", (e) => {
    const hit = hits.some((t) => Math.hypot(t.x - e.clientX, t.y - e.clientY) <= t.r);
    $("map").style.cursor = draw_.active ? "crosshair" : hit ? "pointer" : "";
  });

  // ------------------------------------------------------------ toasts
  function toast(text, kind) {
    if (!S.toasts && kind !== undefined && /joined|left|died/.test(text)) return;
    const t = h("div", { class: "toast glass" }, kind ? h("span", { class: "dot " + kind }) : null, text);
    const box = $("toasts"); box.append(t);
    while (box.children.length > 4) box.firstChild.remove();
    setTimeout(() => { t.classList.add("out"); setTimeout(() => t.remove(), 450); }, 4000);
  }

  // ------------------------------------------------------------ search
  let index = [];
  function buildSearchIndex() {
    index = [];
    for (const [name, x, y] of places.towns) index.push({ name, type: "Town", x, y, s: 0.7, ctx: "" });
    const seen = new Set();
    for (const [name, x, y] of places.pois) {
      const t = nearTown(x, y).town; const k = name + "|" + Math.round(x / 300) + "|" + Math.round(y / 300);
      if (seen.has(k)) continue; seen.add(k);
      index.push({ name, type: "Place", x, y, s: 3, ctx: t });
    }
    const byName = new Map();
    for (const r of streets) {
      if (!r.name) continue;
      let best = null;
      for (let i = 1; i < r.pts.length; i++) {
        const [ax, ay] = r.pts[i - 1], [bx, by] = r.pts[i], len = Math.hypot(bx - ax, by - ay);
        if (!best || len > best[0]) best = [len, (ax + bx) / 2, (ay + by) / 2];
      }
      const town = nearTown(best[1], best[2]).town, k = r.name + "|" + town;
      const prev = byName.get(k);
      if (!prev || best[0] > prev.len) byName.set(k, { name: r.name, type: /rail|branch line/i.test(r.name) ? "Railroad" : "Street", x: best[1], y: best[2], s: 2.5, ctx: town, len: best[0] });
    }
    index.push(...byName.values());
  }
  let results = [], sel = 0;
  function score(name, q) {
    const n = name.toLowerCase();
    if (n === q) return 0; if (n.startsWith(q)) return 1;
    if (n.split(/[\s'().-]+/).some((w) => w.startsWith(q))) return 2;
    return n.includes(q) ? 3 : -1;
  }
  function runSearch() {
    const q = $("q").value.trim().toLowerCase(), box = $("results");
    if (!q) { box.hidden = true; return; }
    const F = frame();
    const pl = [...players.values(), ...[...ghosts.values()].filter((g) => !players.has(g.user))]
      .map((p) => ({ p, sc: Math.min(...[p.name, p.user].map((n) => n ? score(String(n), q) : -1).filter((v) => v >= 0), 9) }))
      .filter((r) => r.sc < 9).sort((a, b) => a.sc - b.sc).slice(0, 6)
      .map(({ p }) => ({ name: p.name || p.user, type: players.has(p.user) ? "Player" : "Last seen", user: p.user, x: p.tx ?? p.x, y: p.ty ?? p.y }));
    const other = [];
    for (const it of index) { const sc = score(it.name, q); if (sc >= 0) other.push([sc, it]); }
    other.sort((a, b) => a[0] - b[0] || (a[1].type === "Town" ? -1 : 0) || Math.hypot(a[1].x - F.cx, a[1].y - F.cy) - Math.hypot(b[1].x - F.cx, b[1].y - F.cy));
    results = [...pl, ...other.slice(0, 30).map((o) => o[1])];
    sel = 0; box.replaceChildren(); box.hidden = false;
    if (!results.length) { box.append(h("div", { class: "empty" }, "No matches")); return; }
    let grp = null;
    results.forEach((r, i) => {
      const g = r.user ? "PLAYERS" : "MAP";
      if (g !== grp) { grp = g; box.append(h("div", { class: "grp" }, g)); }
      const bits = [r.type];
      if (r.ctx && r.type !== "Town") bits.push(r.ctx);
      if (r.type !== "Town" || !r.user) bits.push(fmtDist(Math.hypot(r.x - F.cx, r.y - F.cy)));
      box.append(h("div", { class: "r" + (i === sel ? " sel" : ""), "data-i": i, onmousedown: (e) => { e.preventDefault(); choose(i); } },
        h("span", null, r.name), h("span", { class: "ctx" }, bits.join(" · "))));
    });
  }
  function choose(i) {
    const r = results[i]; if (!r) return;
    $("results").hidden = true; $("q").blur();
    if (r.user) { stopFollow(); centreOn(r.user); return; }
    stopFollow(); flyTo(r.x, r.y, r.s);
  }
  $("q").addEventListener("input", runSearch);
  $("q").addEventListener("focus", runSearch);
  $("q").addEventListener("blur", () => setTimeout(() => { $("results").hidden = true; }, 150));
  $("q").addEventListener("keydown", (e) => {
    const rows = $("results").querySelectorAll(".r");
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault(); if (!rows.length) return;
      sel = (sel + (e.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length;
      rows.forEach((r, i) => r.classList.toggle("sel", i === sel)); rows[sel].scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter") { e.preventDefault(); choose(sel); }
    else if (e.key === "Escape") { $("q").value = ""; $("results").hidden = true; $("q").blur(); }
  });

  // ------------------------------------------------------------ menu
  function closePops(except) {
    for (const id of ["menu", "floorpick", "followmenu", "colorpick", "drawmore", "help"]) if ($(id) !== except) $(id).hidden = true;
  }
  $("menubtn").onclick = (e) => { e.stopPropagation(); const m = $("menu"); const show = m.hidden; closePops(); m.hidden = !show; syncMenu(); };
  document.addEventListener("click", (e) => {
    if (!e.target.closest("#menu,#menubtn,#floorpick,#floorind,#followmenu,#colorpick,#d-color,#drawmore,#d-more,#help")) closePops();
  });
  function syncMenu() {
    for (const r of document.querySelectorAll("#menu [data-set]")) r.classList.toggle("on", !!S[r.dataset.set]);
    for (const b of document.querySelectorAll("#labelsize button")) b.classList.toggle("on", +b.dataset.v === S.labelScale);
    document.querySelector('[data-act="fullscreen"] .right-meta').textContent = document.fullscreenElement ? "on" : "";
  }
  $("menu").addEventListener("click", (e) => {
    const r = e.target.closest("[data-set],[data-act]"); if (!r) return;
    if (r.dataset.set) { toggleSetting(r.dataset.set); return; }
    const a = r.dataset.act;
    if (a === "players") { closePops(); openPanel(true); }
    else if (a === "followmenu") { e.stopPropagation(); closePops($("followmenu")); buildFollowMenu(true); }
    else if (a === "fit") { closePops(); fitAll(); }
    else if (a === "hide") { closePops(); setHidden(true); }
    else if (a === "help") { closePops($("help")); $("help").hidden = false; }
    else if (a === "fullscreen") {
      if (document.fullscreenElement) document.exitFullscreen(); else document.documentElement.requestFullscreen?.().catch(() => toast("Full screen is not available here"));
    }
  });
  $("labelsize").addEventListener("click", (e) => { const b = e.target.closest("button"); if (!b) return; S.labelScale = +b.dataset.v; saveSettings(); syncMenu(); st.dirty = true; });
  document.addEventListener("fullscreenchange", syncMenu);
  if (!document.documentElement.requestFullscreen) document.querySelector('[data-act="fullscreen"]').hidden = true;
  function toggleSetting(key) {
    S[key] = !S[key]; saveSettings(); syncMenu(); st.dirty = true;
    if (["save", "zombie", "foraging"].includes(key)) syncLayers();
    if (key === "rooms") ensureRooms();
    if (key === "wake") applyWake();
    if (key === "imperial") { renderPanel(); buildSearchIndex(); }
    if (key === "ghosts") renderPanel();
  }
  function buildFollowMenu(open) {
    const m = $("followmenu");
    if (open) { const r = $("menu").getBoundingClientRect(); m.style.left = r.left + "px"; m.style.top = (r.top + 40) + "px"; m.hidden = false; }
    const list = sortedPlayers();
    m.replaceChildren(...(list.length ? list.map((p, i) => h("button", { onclick: () => { closePops(); follow(p.user); } },
      `${i < 9 ? i + 1 + ". " : ""}${p.name}${st.follow === p.user ? " (following)" : ""}`)) : [h("button", { disabled: true }, "Nobody online")]));
  }
  function setHidden(v) { document.body.classList.toggle("hide-ui", v); if (v) toast("Interface hidden: press H or Esc to show it"); st.dirty = true; }

  // wake lock
  let wakeLock = null;
  async function applyWake() {
    if (!("wakeLock" in navigator)) return;
    try {
      if (S.wake && !wakeLock && document.visibilityState === "visible") {
        wakeLock = await navigator.wakeLock.request("screen");
        wakeLock.addEventListener("release", () => { wakeLock = null; });
      } else if (!S.wake && wakeLock) { await wakeLock.release(); wakeLock = null; }
    } catch { /* denied */ }
  }
  if (!("wakeLock" in navigator)) $("m-wake").hidden = true;
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") applyWake(); });

  // ------------------------------------------------------------ drawing tools
  const draw_ = { open: false, active: false, tool: "pen", color: LS.get("penColor", PEN_COLORS[0]), strokes: LS.get("drawings", []), undo: [], redo: [], cur: null };
  if (!Array.isArray(draw_.strokes)) draw_.strokes = [];
  function snapshot() { draw_.undo.push(JSON.stringify(draw_.strokes)); if (draw_.undo.length > 60) draw_.undo.shift(); draw_.redo = []; }
  function persist() { LS.set("drawings", draw_.strokes); st.dirty = true; }
  function setTool(t) {
    draw_.tool = t; draw_.active = draw_.open && (t === "pen" || t === "erase");
    $("d-pen").classList.toggle("on", draw_.open && t === "pen"); $("d-erase").classList.toggle("on", draw_.open && t === "erase");
    viewer.gestureSettingsMouse.dblClickToZoom = !draw_.active;
  }
  $("d-swatch").style.background = draw_.color;
  $("drawbtn").onclick = () => {
    draw_.open = !draw_.open; $("drawstack").classList.toggle("open", draw_.open); $("drawbtn").classList.toggle("on", draw_.open);
    if (draw_.open) stopFollow();
    setTool("pen"); closePops();
  };
  $("d-pen").onclick = () => setTool("pen");
  $("d-erase").onclick = () => setTool("erase");
  $("d-undo").onclick = () => { if (!draw_.undo.length) return; draw_.redo.push(JSON.stringify(draw_.strokes)); draw_.strokes = JSON.parse(draw_.undo.pop()); persist(); };
  $("d-redo").onclick = () => { if (!draw_.redo.length) return; draw_.undo.push(JSON.stringify(draw_.strokes)); draw_.strokes = JSON.parse(draw_.redo.pop()); persist(); };
  $("d-color").onclick = (e) => {
    e.stopPropagation(); const cp = $("colorpick"), show = cp.hidden; closePops(); if (!show) return;
    const r = $("drawstack").getBoundingClientRect(); cp.style.top = (r.bottom + 8) + "px";
    cp.replaceChildren(...PEN_COLORS.map((c) => h("button", { class: c === draw_.color ? "on" : null, style: `background:${c}`, "aria-label": c,
      onclick: () => { draw_.color = c; LS.set("penColor", c); $("d-swatch").style.background = c; cp.hidden = true; setTool("pen"); } })));
    cp.hidden = false;
  };
  $("d-more").onclick = (e) => {
    e.stopPropagation(); const m = $("drawmore"), show = m.hidden; closePops(); if (!show) return;
    const r = $("drawstack").getBoundingClientRect(); m.style.top = (r.bottom + 8) + "px"; m.hidden = false;
  };
  $("drawmore").addEventListener("click", (e) => {
    const b = e.target.closest("[data-d]"); if (!b) return;
    const a = b.dataset.d;
    if (a === "export") {
      const blob = new Blob([JSON.stringify({ v: 1, kind: "livemap-drawings", strokes: draw_.strokes })], { type: "application/json" });
      const url = URL.createObjectURL(blob); h("a", { href: url, download: "livemap-drawings.json" }).click(); setTimeout(() => URL.revokeObjectURL(url), 5000);
    } else if (a === "import") { $("d-file").click(); return; }
    else if (a === "clear") { if (draw_.strokes.length && confirm("Delete all drawings on this device?")) { snapshot(); draw_.strokes = []; persist(); } }
    $("drawmore").hidden = true;
  });
  $("d-file").onchange = async () => {
    const f = $("d-file").files[0]; $("d-file").value = ""; $("drawmore").hidden = true; if (!f) return;
    try {
      const doc = JSON.parse(await f.text());
      const list = (Array.isArray(doc) ? doc : doc.strokes || []).filter((s) => s && Array.isArray(s.p) && s.p.every((q) => Array.isArray(q) && q.length === 2 && q.every(isFinite)))
        .map((s) => ({ c: /^#[0-9a-f]{3,8}$/i.test(s.c) ? s.c : PEN_COLORS[0], p: s.p.map(([x, y]) => [+x, +y]) }));
      snapshot(); draw_.strokes.push(...list); persist(); toast(`Imported ${list.length} drawing${list.length === 1 ? "" : "s"}`);
    } catch { toast("That file is not a drawings export"); }
  };
  function eraseAt(px, py) {
    const [x, y] = toWorldXY(px, py), r = 10 / frame().s;
    const keep = draw_.strokes.filter((s) => !s.p.some(([a, b]) => Math.hypot(a - x, b - y) < r));
    if (keep.length !== draw_.strokes.length) { if (!draw_.erasing) { snapshot(); draw_.erasing = true; } draw_.strokes = keep; persist(); }
  }
  viewer.addHandler("canvas-press", (e) => {
    if (!draw_.active) return;
    if (draw_.tool === "erase") { draw_.erasing = false; eraseAt(e.position.x, e.position.y); return; }
    const [x, y] = toWorldXY(e.position.x, e.position.y);
    draw_.cur = { c: draw_.color, p: [[+x.toFixed(1), +y.toFixed(1)]] }; st.dirty = true;
  });
  viewer.addHandler("canvas-drag", (e) => {
    if (!draw_.active) return;
    if (draw_.tool === "erase") { eraseAt(e.position.x, e.position.y); return; }
    if (!draw_.cur) return;
    const [x, y] = toWorldXY(e.position.x, e.position.y), last = draw_.cur.p[draw_.cur.p.length - 1];
    if (Math.hypot(x - last[0], y - last[1]) * frame().s > 2) { draw_.cur.p.push([+x.toFixed(1), +y.toFixed(1)]); st.dirty = true; }
  });
  viewer.addHandler("canvas-release", () => {
    if (!draw_.active) return;
    draw_.erasing = false;
    if (draw_.cur) { if (draw_.cur.p.length > 1) { snapshot(); draw_.strokes.push(draw_.cur); persist(); } draw_.cur = null; st.dirty = true; }
  });
  function drawStrokes(F) {
    ctx.lineCap = "round"; ctx.lineJoin = "round";
    for (const s of draw_.cur ? [...draw_.strokes, draw_.cur] : draw_.strokes) {
      ctx.strokeStyle = s.c; ctx.lineWidth = 3.5; ctx.beginPath();
      s.p.forEach(([x, y], i) => { const [X, Y] = F.P(x, y); i ? ctx.lineTo(X, Y) : ctx.moveTo(X, Y); });
      ctx.shadowColor = "rgba(0,0,0,.6)"; ctx.shadowBlur = 3; ctx.stroke(); ctx.shadowBlur = 0;
    }
  }

  // ------------------------------------------------------------ keyboard
  document.addEventListener("keydown", (e) => {
    if (e.target.closest("input,textarea") || e.ctrlKey || e.metaKey || e.altKey) return;
    const k = e.key;
    if (k === "," || k === "<") setFloor(st.floor - 1);
    else if (k === "." || k === ">") setFloor(st.floor + 1);
    else if (k === "g" || k === "G") toggleSetting("grid");
    else if (k === "v" || k === "V") { if (!$("viewbtn").disabled) setView(!st.iso); }
    else if (k === "h" || k === "H") setHidden(!document.body.classList.contains("hide-ui"));
    else if (k === "f" || k === "F") fitAll();
    else if (k === "/") { e.preventDefault(); setHidden(false); $("q").focus(); }
    else if (k === "?") { closePops($("help")); $("help").hidden = !$("help").hidden; }
    else if (/^[1-9]$/.test(k)) { const p = sortedPlayers()[+k - 1]; if (p) follow(p.user); }
    else if (k === "Escape") {
      if (document.body.classList.contains("hide-ui")) setHidden(false);
      else if (draw_.open) $("drawbtn").click();
      else { closePops(); stopFollow(); }
    } else return;
    e.preventDefault();
  });

  // ------------------------------------------------------------ kiosk
  if (KIOSK) {
    document.body.classList.add("kiosk");
    let i = 0;
    setInterval(() => {
      const list = sortedPlayers();
      if (!list.length) { if (st.follow) stopFollow(); return; }
      i = (i + 1) % list.length; follow(list[i].user);
    }, KIOSK_CYCLE);
    setTimeout(() => { const p = sortedPlayers()[0]; if (p && !st.follow) follow(p.user); else if (!p) viewer.viewport.goHome(); }, 3000);
  }

  // ------------------------------------------------------------ boot
  async function boot() {
    syncMenu(); renderStatus(); updateFloorUI();
    try {
      const cfg = await (await fetch("api/config", { cache: "no-store" })).json();
      if (cfg.title) { st.title = cfg.title; $("title").textContent = cfg.title; document.title = cfg.title; }
    } catch { /* keep default */ }
    renderStatus();
    loadPlaces().then(probeFloors); ensureRooms(); applyWake(); connect();
    if (st.follow) $("locate").classList.add("on");
  }
  if (params.get("debug") === "1") window.__livemap = { viewer, st, items, players, S };
  if (innerWidth <= 700) $("q").placeholder = innerWidth < 370 ? "Search the map" : "Search players and places";
  boot();
})();
