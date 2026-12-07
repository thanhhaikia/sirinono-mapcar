#!/usr/bin/env python3
"""Build the Vietnam road data pack from OpenStreetMap (speed limits, cameras, signs).

Writes vn-data.json and vn-data.version.json into the output directory (default: the app assets).
The app ships with one copy and downloads newer ones from the `data` branch.
"""
import datetime
import hashlib
import json
import os
import sys
import time
import urllib.parse
import urllib.request

ENDPOINTS = [
    "https://overpass-api.de/api/interpreter",
    "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
]
AREA = 'area["ISO3166-1"="VN"][admin_level=2]->.a;'
# South to north bands keep each answer small enough for busy servers.
BANDS = [(8.0, 10.6), (10.6, 11.2), (11.2, 13.0), (13.0, 16.5), (16.5, 20.6), (20.6, 21.2), (21.2, 23.5)]
WAY_KEYS = ("maxspeed", "maxheight", "maxweight", "maxaxleload")
DRIVABLE = "^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|service)(_link)?$"


CACHE = os.environ.get("OSM_CACHE")  # optional directory that keeps answers, so a failed run can resume


def overpass(query):
    path = CACHE and os.path.join(CACHE, hashlib.sha1(query.encode()).hexdigest() + ".json")
    if path and os.path.exists(path):
        return json.load(open(path))
    els = fetch(query)
    if path:
        os.makedirs(CACHE, exist_ok=True)
        json.dump(els, open(path, "w"))
    return els


def fetch(query):
    body = urllib.parse.urlencode({"data": "[out:json][timeout:240];" + query}).encode()
    last = None
    for attempt in range(10):
        for url in ENDPOINTS:
            try:
                req = urllib.request.Request(url, body, {"User-Agent": "siri-mapcar-data/1.0"})
                with urllib.request.urlopen(req, timeout=300) as r:
                    data = json.load(r)
                if "remark" in data and "error" in data["remark"]:
                    raise RuntimeError(data["remark"])
                return data["elements"]
            except Exception as e:  # try the next server
                last = e
        time.sleep(15)
    raise SystemExit(f"Overpass failed: {last}")


def encode(line):
    """Google polyline, 5 decimals, [lon, lat] pairs."""
    out, prev = [], (0, 0)
    for lon, lat in line:
        cur = (round(lat * 1e5), round(lon * 1e5))
        for d in (cur[0] - prev[0], cur[1] - prev[1]):
            v = ~(d << 1) if d < 0 else d << 1
            while v >= 0x20:
                out.append(chr((0x20 | (v & 0x1F)) + 63))
                v >>= 5
            out.append(chr(v + 63))
        prev = cur
    return "".join(out)


def speed(v):
    try:
        n = int(str(v).split()[0].split(";")[0])
        return n if 5 <= n <= 120 else None
    except ValueError:
        return None


def number(v):
    try:
        return float(str(v).replace(",", ".").split()[0].rstrip("mt"))
    except (ValueError, IndexError):
        return None


def main():
    out_dir = sys.argv[1] if len(sys.argv) > 1 else "app/src/main/assets/www/data"
    ways, pois = {}, {}

    for s, n in BANDS:
        box = f"({s},102.0,{n},110.0)"
        for key in WAY_KEYS + ("overtaking",):
            flt = '[overtaking=no]' if key == "overtaking" else f"[{key}]"
            for e in overpass(f'{AREA}way[highway~"{DRIVABLE}"]{flt}(area.a){box};out tags geom;'):
                if "geometry" not in e:
                    continue
                t = e["tags"]
                w = {"i": e["id"], "h": t["highway"], "l": encode([(p["lon"], p["lat"]) for p in e["geometry"]])}
                if speed(t.get("maxspeed")):
                    w["s"] = speed(t["maxspeed"])
                if t.get("name") or t.get("ref"):
                    w["n"] = t.get("name") or t.get("ref")
                if t.get("oneway") in ("yes", "1"):
                    w["o"] = 1
                if t.get("lanes", "").isdigit():
                    w["ln"] = int(t["lanes"])
                if t.get("overtaking") == "no":
                    w["ot"] = 1
                if number(t.get("maxheight")):
                    w["mh"] = number(t["maxheight"])
                if number(t.get("maxweight")):
                    w["mw"] = number(t["maxweight"])
                if number(t.get("maxaxleload")):
                    w["ma"] = number(t["maxaxleload"])
                if len(w) > 3 and not set(w) <= {"i", "h", "l", "n", "o", "ln"}:
                    ways[e["id"]] = w
        print(f"band {s}-{n}: {len(ways)} ways", flush=True)

    def poi(e, kind, text=""):
        pois[f'{e["type"][0]}{e["id"]}'] = [kind, round(e["lon"], 5), round(e["lat"], 5), text]

    q = (f'{AREA}(node[highway~"^(speed_camera|stop|give_way)$"](area.a);node[man_made=surveillance]["surveillance:zone"=traffic](area.a);'
         'node[barrier=toll_booth](area.a);node[railway=level_crossing](area.a);node[traffic_calming](area.a);'
         'node[traffic_sign](area.a););out;')
    for e in overpass(q):
        t = e["tags"]
        name = t.get("name") or t.get("operator") or ""
        sign = t.get("traffic_sign", "")
        if t.get("highway") == "speed_camera" or t.get("man_made") == "surveillance":
            poi(e, "camera", t.get("maxspeed", ""))
        elif t.get("barrier") == "toll_booth":
            poi(e, "toll", name)
        elif t.get("railway") == "level_crossing":
            poi(e, "rail")
        elif t.get("traffic_calming"):
            poi(e, "bump")
        elif t.get("highway") == "stop" or sign == "stop":
            poi(e, "stop")
        elif t.get("highway") == "give_way":
            poi(e, "yield")
        elif sign == "city_limit":
            poi(e, "city", name)
        elif sign == "maxspeed" and speed(t.get("maxspeed")):
            poi(e, "limit", str(speed(t["maxspeed"])))
        elif sign not in ("", "yes", "maxspeed", "distance_marker"):
            poi(e, "sign", sign[:80])

    # Turn restrictions are placed at their via node.
    els = overpass(f'{AREA}relation[type=restriction](area.a);out body;node(r:via);out skel;')
    nodes = {e["id"]: e for e in els if e["type"] == "node"}
    for r in (e for e in els if e["type"] == "relation"):
        kind = r["tags"].get("restriction", "")
        via = next((m["ref"] for m in r.get("members", []) if m["role"] == "via" and m["type"] == "node"), None)
        if via in nodes and kind in ("no_left_turn", "no_right_turn", "no_u_turn", "no_straight_on"):
            n = nodes[via]
            pois[f'r{r["id"]}'] = [kind, round(n["lon"], 5), round(n["lat"], 5), r["tags"].get("restriction:conditional", "")[:60]]

    if len(ways) < 20000 or len(pois) < 5000:
        raise SystemExit(f"Refusing to publish a suspiciously small pack: {len(ways)} ways, {len(pois)} points")

    os.makedirs(out_dir, exist_ok=True)
    body = json.dumps({"ways": sorted(ways.values(), key=lambda w: w["i"]),
                       "pois": [[k] + v for k, v in sorted(pois.items())]}, ensure_ascii=False, separators=(",", ":")).encode()
    digest = hashlib.sha256(body).hexdigest()
    path = os.path.join(out_dir, "vn-data.version.json")
    try:
        old = json.load(open(path))
    except (OSError, ValueError):
        old = {}
    if old.get("sha256") == digest:
        print("No change.")
        return
    with open(os.path.join(out_dir, "vn-data.json"), "wb") as f:
        f.write(body)
    meta = {"version": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%MZ"), "sha256": digest,
            "size": len(body), "ways": len(ways), "pois": len(pois)}
    with open(path, "w") as f:
        json.dump(meta, f)
    print(meta)


if __name__ == "__main__":
    main()
