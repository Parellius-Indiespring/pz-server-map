"""Live map service: serves the viewer, map tiles and the live player feed.

Routes
  GET /                 viewer (static/)
  GET /map_data/<path>  rendered pzmap2dzi tiles (read-only mount)
  GET /api/players      latest players.json, wrapped with status/staleness
  GET /api/stream       Server-Sent Events push of the same payload
  GET /healthz          liveness for Docker

Everything is read-only. There are deliberately no routes that touch saves
or run commands (the stock pzmap2dzi server's /delete and /browse are gone).
"""
import base64
import hmac
import json
import os
import threading
import time
from collections import defaultdict, deque

import flask
import waitress

PLAYERS_FILE = os.environ.get("PLAYERS_FILE", "/data/servergps/players.json")
TILES_DIR = os.environ.get("TILES_DIR", "/data/map")
STATIC_DIR = os.environ.get("STATIC_DIR", os.path.join(os.path.dirname(__file__), "static"))
STALE_FACTOR = float(os.environ.get("STALE_FACTOR", "3"))
PASSWORD = os.environ.get("LIVEMAP_PASSWORD", "")  # optional shared password; empty = open
MAX_STREAMS = int(os.environ.get("MAX_STREAMS", "40"))
API_RATE = int(os.environ.get("API_RATE_PER_10S", "60"))  # per client IP, /api only
SERVER_TITLE = os.environ.get("SERVER_TITLE", "Live Map")

app = flask.Flask(__name__, static_folder=None)


# ---------------------------------------------------------------- players feed

class PlayersFeed:
    """Reads players.json, tolerating partial writes (the mod can't write atomically)."""

    def __init__(self, path):
        self.path = path
        self.lock = threading.Lock()
        self.mtime = None
        self.good = None  # last successfully parsed document

    def _read(self):
        for _ in range(4):
            try:
                with open(self.path, "rb") as f:
                    doc = json.loads(f.read().decode("utf-8"))
                if isinstance(doc, dict) and isinstance(doc.get("players"), list):
                    return doc
            except ValueError:
                pass  # caught mid-write; retry
            time.sleep(0.05)
        return None

    def payload(self):
        now = time.time()
        try:
            mtime = os.path.getmtime(self.path)
        except OSError:
            return {"status": "offline", "reason": "no data yet", "stale": True,
                    "players": [], "now": int(now * 1000)}
        with self.lock:
            if mtime != self.mtime:
                doc = self._read()
                if doc is not None:
                    self.good, self.mtime = doc, mtime
        doc = self.good
        if doc is None:
            return {"status": "offline", "reason": "unreadable", "stale": True,
                    "players": [], "now": int(now * 1000)}
        interval = doc.get("interval") or 1000
        age_ms = int((now - self.mtime) * 1000)
        stale = age_ms > STALE_FACTOR * interval
        return {
            "status": "stale" if stale else "live",
            "stale": stale,
            "age_ms": age_ms,
            "v": doc.get("v"),
            "session": doc.get("session"),
            "server": doc.get("server"),
            "t": doc.get("t"),
            "interval": interval,
            "now": int(now * 1000),
            # When stale, players is [] (per spec); the last known list is kept
            # separately so the viewer can draw "last seen" ghosts.
            "players": [] if stale else doc.get("players", []),
            "last_players": doc.get("players", []) if stale else None,
        }


feed = PlayersFeed(PLAYERS_FILE)


# ---------------------------------------------------------------- protection

_hits = defaultdict(deque)
_hits_lock = threading.Lock()
_streams = 0
_streams_lock = threading.Lock()


def client_ip():
    # Only the Caddy container can reach us (no published port), so its
    # X-Forwarded-For is trustworthy; take the address it appended last.
    xff = flask.request.headers.get("X-Forwarded-For", "")
    return xff.split(",")[-1].strip() if xff else (flask.request.remote_addr or "?")


def rate_limited():
    now = time.monotonic()
    ip = client_ip()
    with _hits_lock:
        q = _hits[ip]
        while q and now - q[0] > 10:
            q.popleft()
        if len(q) >= API_RATE:
            return True
        q.append(now)
        if len(_hits) > 5000:  # bound memory under a scan
            for k in [k for k, v in _hits.items() if not v]:
                del _hits[k]
    return False


@app.before_request
def guard():
    if flask.request.path == "/healthz":
        return None
    if PASSWORD:
        auth = flask.request.headers.get("Authorization", "")
        ok = False
        if auth.startswith("Basic "):
            try:
                _, _, pw = base64.b64decode(auth[6:]).decode("utf-8").partition(":")
                ok = hmac.compare_digest(pw.encode(), PASSWORD.encode())
            except (ValueError, UnicodeDecodeError):
                ok = False
        if not ok:
            return flask.Response("Password required", 401,
                                  {"WWW-Authenticate": 'Basic realm="Live map"'})
    if flask.request.path.startswith("/api/") and rate_limited():
        return flask.Response("Too many requests", 429, {"Retry-After": "10"})
    return None


@app.after_request
def headers(resp):
    resp.headers["X-Content-Type-Options"] = "nosniff"
    resp.headers["Referrer-Policy"] = "no-referrer"
    resp.headers["X-Frame-Options"] = "DENY"
    resp.headers["Permissions-Policy"] = "geolocation=(), camera=(), microphone=()"
    resp.headers["Content-Security-Policy"] = (
        "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; "
        "script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
    return resp


# ---------------------------------------------------------------- routes

@app.get("/healthz")
def healthz():
    return "ok"


@app.get("/api/players")
def api_players():
    resp = flask.jsonify(feed.payload())
    resp.headers["Cache-Control"] = "no-store"
    return resp


@app.get("/api/config")
def api_config():
    return flask.jsonify({"title": SERVER_TITLE,
                          "has_tiles": os.path.isfile(os.path.join(TILES_DIR, "pzmap_config.json"))
                          or os.path.isdir(os.path.join(TILES_DIR, "base"))})


@app.get("/api/stream")
def api_stream():
    global _streams
    with _streams_lock:
        if _streams >= MAX_STREAMS:
            return flask.Response("Too many live connections; poll /api/players", 503,
                                  {"Retry-After": "30"})
        _streams += 1

    def gen():
        global _streams
        try:
            last_key, last_send = None, 0.0
            yield "retry: 3000\n\n"
            while True:
                p = feed.payload()
                key = (p.get("t"), p.get("status"))
                now = time.monotonic()
                if key != last_key:
                    yield "data: " + json.dumps(p, separators=(",", ":")) + "\n\n"
                    last_key, last_send = key, now
                elif now - last_send > 15:
                    yield ": keepalive\n\n"
                    last_send = now
                time.sleep(0.25)
        finally:
            with _streams_lock:
                _streams -= 1

    return flask.Response(gen(), mimetype="text/event-stream",
                          headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"})


@app.get("/map_data/<path:filename>")
def tiles(filename):
    resp = flask.send_from_directory(TILES_DIR, filename, max_age=86400)
    return resp


@app.get("/")
def index():
    return flask.send_from_directory(STATIC_DIR, "index.html", max_age=0)


@app.get("/<path:filename>")
def static_files(filename):
    # The viewer's own files change on every deploy: make browsers revalidate
    # (cheap 304 via ETag) so updates show on the next reload. Vendored
    # libraries only change with a version bump, so they can be cached.
    max_age = 86400 if filename.startswith("vendor/") else 0
    resp = flask.send_from_directory(STATIC_DIR, filename, max_age=max_age)
    if not max_age:
        resp.headers["Cache-Control"] = "no-cache"
    return resp


if __name__ == "__main__":
    waitress.serve(app, host=os.environ.get("HOST", "0.0.0.0"),
                   port=int(os.environ.get("PORT", "8000")),
                   threads=MAX_STREAMS + 16, channel_timeout=60, ident=None)
