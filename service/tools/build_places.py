#!/usr/bin/env python3
"""Build service/static/data/places.json from the pzmap2dzi render output.

  python3 service/tools/build_places.py map_data service/static/data/places.json

Rerun after re-rendering the map. Output:
  floors:    base_top layers that have any tiles
  towns:     [name, x, y]          hand-placed town centres (checked against the tiles)
  pois:      [label, x, y]         shops/services found from ground-floor room names
  basements: [[x, y, w, h], ...]   rooms below ground, grouped per building
"""
import json
import os
import sys

TOWNS = [
    ("Louisville", 12700, 2100), ("Valley Station", 13600, 5800), ("West Point", 11900, 6900),
    ("Riverside", 6400, 5400), ("Brandenburg", 2000, 6000), ("Fallas Lake", 7300, 8300),
    ("Muldraugh", 10750, 9600), ("Rosewood", 8100, 11600), ("March Ridge", 10000, 12700),
    ("Ekron", 700, 9800), ("Echo Creek", 3600, 10900), ("Irvington", 2300, 14300),
]

POI = {
    "spiffoskitchen": "Spiffo's", "spiffo_dining": "Spiffo's", "bank": "Bank",
    "gasstore": "Gas Station", "gas2go": "Gas 2 Go", "fossoil": "Fossoil", "church": "Church",
    "electronicsstore": "Electronics Store", "toolstore": "Hardware Store", "generalstore": "General Store",
    "clothesstore": "Clothing Store", "bar": "Bar", "burgerkitchen": "Burger Joint", "grocery": "Grocery",
    "mechanic": "Auto Repair", "zippeestore": "Zippee Market", "policeoffice": "Police",
    "medclinic": "Clinic", "clinic": "Clinic", "pharmacy": "Pharmacy", "library": "Library",
    "post": "Post Office", "gunstore": "Gun Store", "liquorstore": "Liquor Store",
    "bookstore": "Bookstore", "bakery": "Bakery", "departmentstore": "Department Store",
    "furniturestore": "Furniture Store", "cafe": "Café", "restaurant": "Restaurant", "diner": "Diner",
    "pizzawhirled": "Pizza Whirled", "jayschicken_dining": "Jay's Chicken", "firegarage": "Fire Station",
    "gigamart": "Gigamart", "motelreception": "Motel", "hospitalhallway": "Hospital",
    "school": "School", "elementaryclassroom": "School", "secondaryclassroom": "High School",
    "pawnshop": "Pawn Shop", "sportstore": "Sports Store", "toystore": "Toy Store",
    "musicstore": "Music Store", "jewelrystore": "Jewelry Store", "hunting": "Hunting Store",
    "armysurplus": "Army Surplus", "camping": "Camping Store", "carsupply": "Car Supply",
    "cardealershipoffice": "Car Dealership", "brewery": "Brewery", "theatre": "Theatre",
    "gym": "Gym", "warehouse": "Warehouse", "prisoncells": "Prison", "movierental": "Video Rental",
    "butcher": "Butcher", "cornerstore": "Corner Store", "icecream": "Ice Cream",
    "hairdresser": "Hairdresser", "daycare": "Daycare", "aircraftgarage": "Airfield",
}
MERGE = 48  # same label within this many squares = one place


def main(root, out):
    rooms = json.load(open(f"{root}/rooms/marks.json"))
    found = {}
    basements = []
    for m in rooms:
        rects = m.get("rects") or []
        if not rects:
            continue
        layer = m.get("layer", 0)
        if layer < 0:
            basements.extend([r["x"], r["y"], r["width"], r["height"]] for r in rects)
            continue
        label = POI.get(m.get("name"))
        if layer != 0 or not label:
            continue
        area = sum(r["width"] * r["height"] for r in rects)
        x = sum((r["x"] + r["width"] / 2) * r["width"] * r["height"] for r in rects) / area
        y = sum((r["y"] + r["height"] / 2) * r["width"] * r["height"] for r in rects) / area
        found.setdefault(label, []).append((x, y, area))
    pois = []
    for label, pts in found.items():
        clusters = []  # [sx, sy, area]
        for x, y, a in pts:
            for c in clusters:
                cx, cy = c[0] / c[2], c[1] / c[2]
                if abs(cx - x) < MERGE and abs(cy - y) < MERGE:
                    c[0] += x * a; c[1] += y * a; c[2] += a
                    break
            else:
                clusters.append([x * a, y * a, a])
        pois.extend([label, round(c[0] / c[2]), round(c[1] / c[2])] for c in clusters if c[2] >= 12)
    pois.sort(key=lambda p: (p[2], p[1]))
    floors = []
    for l in range(-64, 65):
        d = f"{root}/base_top/layer{l}_files"
        if os.path.isdir(d) and any(files for _, _, files in os.walk(d)):
            floors.append(l)
    doc = {"floors": floors, "towns": [list(t) for t in TOWNS], "pois": pois, "basements": basements}
    with open(out, "w") as f:
        json.dump(doc, f, separators=(",", ":"))
    print(f"floors {floors[0]}..{floors[-1]}, {len(pois)} POIs, {len(basements)} basement rects -> {out}")


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
