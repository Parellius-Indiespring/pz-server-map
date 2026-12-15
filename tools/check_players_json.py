#!/usr/bin/env python3
"""Validate ServerGPS players.json.

  check_players_json.py FILE            validate once (exit 1 if invalid)
  check_players_json.py FILE --watch    re-check every 0.25 s and report how often
                                        the file actually changes vs its declared interval
"""
import argparse
import json
import math
import os
import sys
import time

PLAYER_FIELDS = {
    "user": str, "name": str, "x": (int, float), "y": (int, float), "z": int,
    "fx": (int, float), "fy": (int, float), "dead": bool, "admin": bool,
    "role": str, "vehicle": bool,
}


def validate(doc):
    errors = []
    if not isinstance(doc, dict):
        return ["top level is not an object"]
    if doc.get("v") != 1:
        errors.append(f"unsupported schema version {doc.get('v')!r}")
    for key, typ in (("session", str), ("server", str), ("t", (int, float)),
                     ("interval", int), ("players", list)):
        if not isinstance(doc.get(key), typ):
            errors.append(f"'{key}' missing or wrong type")
    if isinstance(doc.get("interval"), int) and not 1000 <= doc["interval"] <= 10000:
        errors.append(f"interval {doc['interval']} outside 1000-10000 ms")
    for i, p in enumerate(doc.get("players") or []):
        if not isinstance(p, dict):
            errors.append(f"players[{i}] is not an object")
            continue
        for key, typ in PLAYER_FIELDS.items():
            if not isinstance(p.get(key), typ) or (typ is not bool and isinstance(p.get(key), bool)):
                errors.append(f"players[{i}].{key} missing or wrong type")
        if not (p.get("faction") is None or isinstance(p.get("faction"), str)):
            errors.append(f"players[{i}].faction must be string or null")
        if isinstance(p.get("z"), int) and not -32 <= p["z"] <= 32:
            errors.append(f"players[{i}].z {p['z']} out of range")
        fx, fy = p.get("fx"), p.get("fy")
        if isinstance(fx, (int, float)) and isinstance(fy, (int, float)):
            mag = math.hypot(fx, fy)
            if mag and not 0.9 <= mag <= 1.1:
                errors.append(f"players[{i}] facing vector length {mag:.2f} is not ~1")
    users = [p.get("user") for p in doc.get("players") or [] if isinstance(p, dict)]
    if len(users) != len(set(users)):
        errors.append("duplicate usernames")
    return errors


def load(path):
    with open(path, "rb") as f:
        raw = f.read()
    return json.loads(raw.decode("utf-8"))


def check_once(path):
    try:
        doc = load(path)
    except (OSError, ValueError) as e:
        print(f"INVALID: {e}")
        return False
    errors = validate(doc)
    age = time.time() * 1000 - doc.get("t", 0) if isinstance(doc.get("t"), (int, float)) else None
    if errors:
        print("INVALID:\n  " + "\n  ".join(errors))
        return False
    print(f"OK: {len(doc['players'])} player(s), session {doc['session']}, "
          f"interval {doc['interval']} ms" + (f", file mtime age {time.time() - os.path.getmtime(path):.1f} s" if age is not None else ""))
    for p in doc["players"]:
        print(f"  {p['user']:<20} ({p['name']}) x={p['x']} y={p['y']} z={p['z']} "
              f"dead={p['dead']} vehicle={p['vehicle']} role={p['role']} faction={p['faction']}")
    return True


def watch(path):
    last_t, changes, partial, invalid = None, [], 0, 0
    print("watching; Ctrl+C to stop")
    try:
        while True:
            try:
                doc = load(path)
            except ValueError:
                partial += 1  # caught mid-write; the map service retries the same way
                time.sleep(0.25)
                continue
            except OSError as e:
                print(f"cannot read: {e}")
                time.sleep(1)
                continue
            if validate(doc):
                invalid += 1
            if doc.get("t") != last_t:
                if last_t is not None:
                    changes.append(doc["t"] - last_t)
                    avg = sum(changes[-20:]) / len(changes[-20:])
                    print(f"update: {len(doc['players'])} player(s), gap {changes[-1]} ms "
                          f"(avg {avg:.0f}, declared {doc.get('interval')}), "
                          f"partial reads {partial}, invalid {invalid}")
                last_t = doc.get("t")
            time.sleep(0.25)
    except KeyboardInterrupt:
        pass
    return invalid == 0


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("file")
    ap.add_argument("--watch", action="store_true")
    a = ap.parse_args()
    sys.exit(0 if (watch(a.file) if a.watch else check_once(a.file)) else 1)
