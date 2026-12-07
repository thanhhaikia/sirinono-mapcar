#!/usr/bin/env python3
"""Download the map files shipped inside the APK: styles, fonts, sprites and the Vietnam overview tiles."""
import json
import math
import os
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor

HOST = "https://tiles.openfreemap.org/"
OUT = "app/src/main/assets/ofm/"
BOX = (102.0, 8.0, 110.0, 23.5)  # Vietnam: west, south, east, north
MAX_Z = 7


def get(path):
    with urllib.request.urlopen(urllib.request.Request(HOST + urllib.parse.quote(path), headers={"User-Agent": "siri-mapcar-seed/1.0"}), timeout=60) as r:
        return r.read()


def save(key, data):
    os.makedirs(os.path.dirname(OUT + key), exist_ok=True)
    with open(OUT + key, "wb") as f:
        f.write(data)


def tiles(max_z):
    for z in range(max_z + 1):
        n = 1 << z
        xs = range(int((BOX[0] + 180) / 360 * n), int((BOX[2] + 180) / 360 * n) + 1)
        y = lambda lat: int((1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * n)
        for x in xs:
            for yy in range(y(BOX[3]), y(BOX[1]) + 1):
                yield z, x, yy


def main():
    jobs = []
    fonts, sprite = set(), None
    for name in ("liberty", "dark"):
        raw = get("styles/" + name)
        save(f"styles/{name}.json", raw)
        style = json.loads(raw)
        sprite = style["sprite"].replace(HOST, "")
        for layer in style["layers"]:
            fonts.update(layer.get("layout", {}).get("text-font", []))
    index = get("planet")
    save("planet.json", index)
    template = json.loads(index)["tiles"][0].replace(HOST, "")
    for ext in (".json", ".png", "@2x.json", "@2x.png"):
        jobs.append((sprite + ext, sprite + ext))
    # Latin, Latin Extended and the Vietnamese block.
    for font in fonts:
        for rng in ("0-255", "256-511", "768-1023", "7680-7935", "8192-8447"):
            jobs.append((f"fonts/{font}/{rng}.pbf",) * 2)
    for z, x, y in tiles(MAX_Z):
        jobs.append((template.format(z=z, x=x, y=y), f"planet/{z}/{x}/{y}.pbf"))
    for z, x, y in tiles(6):
        jobs.append((f"natural_earth/ne2sr/{z}/{x}/{y}.png",) * 2)
    with ThreadPoolExecutor(8) as pool:
        list(pool.map(lambda j: save(j[1], get(j[0])), jobs))
    print(len(jobs), "files")


if __name__ == "__main__":
    main()
