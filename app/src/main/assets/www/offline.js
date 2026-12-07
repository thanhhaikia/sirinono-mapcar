// Offline data: the Vietnam road pack (speed limits, cameras, signs) and map tile lists for download.
(function (root) {
  const CELL = 0.02; // degrees, about 2 km
  const cellOf = (lon, lat) => Math.floor(lon / CELL) + ':' + Math.floor(lat / CELL);

  // Google polyline, 5 decimals -> [[lon, lat], ...]
  function decode(s) {
    const out = [];
    let i = 0, lat = 0, lon = 0;
    while (i < s.length) {
      for (let k = 0; k < 2; k++) {
        let shift = 0, v = 0, b;
        do { b = s.charCodeAt(i++) - 63; v |= (b & 31) << shift; shift += 5; } while (b >= 32);
        const d = v & 1 ? ~(v >> 1) : v >> 1;
        if (k === 0) lat += d; else lon += d;
      }
      out.push([lon / 1e5, lat / 1e5]);
    }
    return out;
  }

  // -> {ways: Map(cell -> [way]), pois: Map(cell -> [poi]), counts}
  function index(data) {
    const ways = new Map(), pois = new Map();
    const put = (m, k, v) => { const a = m.get(k); if (a) a.push(v); else m.set(k, [v]); };
    for (const w of data.ways) {
      const line = decode(w.l), tags = { highway: w.h };
      if (w.s) tags.maxspeed = String(w.s);
      if (w.n) tags.name = w.n;
      if (w.o) tags.oneway = 'yes';
      if (w.ln) tags.lanes = String(w.ln);
      if (w.ot) tags.overtaking = 'no';
      if (w.mh) tags.maxheight = String(w.mh);
      if (w.mw) tags.maxweight = String(w.mw);
      if (w.ma) tags.maxaxleload = String(w.ma);
      const way = { id: w.i, tags, line }, seen = new Set();
      for (const p of line) {
        const c = cellOf(p[0], p[1]);
        if (!seen.has(c)) { seen.add(c); put(ways, c, way); }
      }
    }
    for (const p of data.pois) put(pois, cellOf(p[2], p[3]), { id: p[0], kind: p[1], lon: p[2], lat: p[3], name: p[4] || '' });
    return { ways, pois, counts: { ways: data.ways.length, pois: data.pois.length } };
  }

  // Everything in the 3x3 cells around a position.
  function near(map, lon, lat) {
    const out = [], seen = new Set();
    const cx = Math.floor(lon / CELL), cy = Math.floor(lat / CELL);
    for (let x = cx - 1; x <= cx + 1; x++) for (let y = cy - 1; y <= cy + 1; y++)
      for (const it of map.get(x + ':' + y) || []) if (!seen.has(it.id)) { seen.add(it.id); out.push(it); }
    return out;
  }

  // ---------- map tiles ----------
  const tileX = (lon, z) => Math.floor((lon + 180) / 360 * (1 << z));
  const tileY = (lat, z) => {
    const r = lat * Math.PI / 180;
    return Math.floor((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * (1 << z));
  };
  const MIN_Z = 8, MAX_Z = 14; // below 8 ships in the app, 14 is the most detailed level of the source

  // bbox: [west, south, east, north]
  function tilesForBox(b) {
    const out = [];
    for (let z = MIN_Z; z <= MAX_Z; z++)
      for (let x = tileX(b[0], z); x <= tileX(b[2], z); x++)
        for (let y = tileY(b[3], z); y <= tileY(b[1], z); y++) out.push(z + '/' + x + '/' + y);
    return out;
  }

  // Tiles along a route with one tile of margin on each side.
  function tilesForLine(line) {
    const set = new Set(), dense = [];
    // Long straight segments are filled in so no tile between two route points is skipped.
    line.forEach((p, i) => {
      if (i) {
        const q = line[i - 1], n = Math.ceil(Math.max(Math.abs(p[0] - q[0]), Math.abs(p[1] - q[1])) / 0.008);
        for (let k = 1; k < n; k++) dense.push([q[0] + (p[0] - q[0]) * k / n, q[1] + (p[1] - q[1]) * k / n]);
      }
      dense.push(p);
    });
    for (let z = MIN_Z; z <= MAX_Z; z++) {
      let prev = null;
      for (const p of dense) {
        const x = tileX(p[0], z), y = tileY(p[1], z), k = x + '/' + y;
        if (k === prev) continue;
        prev = k;
        for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) set.add(z + '/' + (x + dx) + '/' + (y + dy));
      }
    }
    return [...set];
  }

  function boxAround(lon, lat, km) {
    const dLat = km / 111, dLon = km / (111 * Math.cos(lat * Math.PI / 180));
    return [lon - dLon, lat - dLat, lon + dLon, lat + dLat];
  }

  const api = { decode, index, near, tilesForBox, tilesForLine, boxAround, CELL };
  if (typeof module !== 'undefined') module.exports = api; else root.Offline = api;
})(this);
