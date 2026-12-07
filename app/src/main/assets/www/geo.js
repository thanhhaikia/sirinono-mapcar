// Small geodesy helpers on [lon, lat] pairs. Distances in metres, bearings in degrees.
(function (root) {
  const R = 6371000, RAD = Math.PI / 180;

  function dist(a, b) {
    const dLat = (b[1] - a[1]) * RAD, dLon = (b[0] - a[0]) * RAD;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * RAD) * Math.cos(b[1] * RAD) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }

  function bearing(a, b) {
    const y = Math.sin((b[0] - a[0]) * RAD) * Math.cos(b[1] * RAD);
    const x = Math.cos(a[1] * RAD) * Math.sin(b[1] * RAD) - Math.sin(a[1] * RAD) * Math.cos(b[1] * RAD) * Math.cos((b[0] - a[0]) * RAD);
    return (Math.atan2(y, x) / RAD + 360) % 360;
  }

  function angleDiff(a, b) {
    const d = Math.abs(a - b) % 360;
    return d > 180 ? 360 - d : d;
  }

  // Nearest point to p on segment a-b: {d: distance, t: 0..1 along the segment, pt}.
  function toSegment(p, a, b) {
    const kx = Math.cos(p[1] * RAD) * R * RAD, ky = R * RAD;
    const ax = (a[0] - p[0]) * kx, ay = (a[1] - p[1]) * ky, bx = (b[0] - p[0]) * kx, by = (b[1] - p[1]) * ky;
    const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
    const t = len2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
    const x = ax + t * dx, y = ay + t * dy;
    return { d: Math.hypot(x, y), t, pt: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t] };
  }

  // Nearest point to p on a polyline: {d, along: metres from the start, seg, pt, bearing}.
  function toLine(p, line, cum) {
    let best = null;
    for (let i = 0; i < line.length - 1; i++) {
      const s = toSegment(p, line[i], line[i + 1]);
      if (!best || s.d < best.d) best = { d: s.d, seg: i, t: s.t, pt: s.pt };
    }
    if (!best) return null;
    const a = line[best.seg], b = line[best.seg + 1];
    best.bearing = bearing(a, b);
    best.along = (cum ? cum[best.seg] : 0) + dist(a, b) * best.t;
    return best;
  }

  function cumulative(line) {
    const cum = [0];
    for (let i = 1; i < line.length; i++) cum.push(cum[i - 1] + dist(line[i - 1], line[i]));
    return cum;
  }

  // Point at `m` metres along the line, with the bearing of its segment.
  function pointAt(line, cum, m) {
    let i = 0;
    while (i < cum.length - 2 && cum[i + 1] < m) i++;
    const span = cum[i + 1] - cum[i], t = span ? Math.max(0, Math.min(1, (m - cum[i]) / span)) : 0;
    const a = line[i], b = line[i + 1];
    return { pt: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], bearing: bearing(a, b) };
  }

  const api = { dist, bearing, angleDiff, toSegment, toLine, cumulative, pointAt };
  if (typeof module !== 'undefined') module.exports = api; else root.Geo = api;
})(this);
