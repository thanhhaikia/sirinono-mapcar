// Speed limit for a road: the OSM maxspeed tag when present, otherwise an estimate from
// Vietnam's speed table (Thông tư 38/2024/TT-BGTVT) by road type and vehicle.
(function (root) {
  const G = typeof module !== 'undefined' ? require('./geo.js') : root.Geo;

  const DRIVABLE = /^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|service)(_link)?$/;

  // Outside built-up areas: [divided or one-way with 2+ lanes, two-way undivided or single lane].
  const RURAL = { car: [90, 80], bus: [80, 70], truck: [80, 70], moto: [70, 60], trailer: [60, 50] };
  const MOTORWAY = { car: 100, bus: 90, truck: 80, moto: 70, trailer: 80 };

  function parseMaxspeed(v) {
    if (!v) return null;
    const m = /^(\d+)(\s*mph)?/.exec(String(v).trim());
    if (!m) return null;
    const n = +m[1];
    if (!n) return null;
    return m[2] ? Math.round(n * 1.609) : n;
  }

  function isWide(tags) {
    const lanes = parseInt(tags.lanes, 10) || 0;
    if (tags.oneway === 'yes' || tags.oneway === '1') return lanes >= 2 || /^(motorway|trunk|primary)$/.test(tags.highway);
    return tags.dual_carriageway === 'yes';
  }

  function isUrban(tags, urbanArea) {
    const h = tags.highway.replace('_link', '');
    if (h === 'residential' || h === 'living_street') return true;
    if (h === 'motorway') return false;
    return !!urbanArea;
  }

  // -> {value, estimated}
  function limitFor(tags, vehicle, urbanArea) {
    const exact = parseMaxspeed(tags.maxspeed);
    if (exact) return { value: exact, estimated: false };
    const h = tags.highway, base = h.replace('_link', ''), link = h !== base;
    let v;
    if (base === 'living_street' || base === 'service') v = 30;
    else if (base === 'motorway') v = link ? 60 : (MOTORWAY[vehicle] || 100);
    else if (isUrban(tags, urbanArea)) v = isWide(tags) ? 60 : 50;
    else v = (RURAL[vehicle] || RURAL.car)[isWide(tags) ? 0 : 1];
    if (link && base !== 'motorway') v = Math.min(v, 60);
    return { value: v, estimated: true };
  }

  // Pick the way the vehicle is on: nearest geometry, penalising ways that run across the heading.
  function matchWay(pos, heading, ways, maxDist) {
    let best = null;
    for (const w of ways) {
      const hit = G.toLine(pos, w.line);
      if (!hit || hit.d > (maxDist || 35)) continue;
      let score = hit.d;
      if (heading != null) {
        let diff = G.angleDiff(heading, hit.bearing);
        if (diff > 90 && !(w.tags.oneway === 'yes')) diff = 180 - diff;
        score += diff * 0.5;
      }
      if (!best || score < best.score) best = { way: w, score, d: hit.d };
    }
    return best;
  }

  const api = { DRIVABLE, parseMaxspeed, limitFor, matchWay };
  if (typeof module !== 'undefined') module.exports = api; else root.Limits = api;
})(this);
