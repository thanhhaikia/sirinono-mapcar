/* Siri Mapcar: driving map, speed limit alerts, search, turn-by-turn navigation. */
(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  const N = window.SiriNative || null;
  const O = window.Offline;
  const G = window.Geo, L = window.Limits;

  const OVERPASS = [
    'https://overpass-api.de/api/interpreter',
    'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
    'https://overpass.private.coffee/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter'
  ];
  const STYLE = { light: 'https://tiles.openfreemap.org/styles/liberty', dark: 'https://tiles.openfreemap.org/styles/dark' };
  const HCM = [106.6980, 10.7725];

  // ---------- persisted state ----------
  const store = {
    get(k, d) { try { const v = localStorage.getItem('sm.' + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem('sm.' + k, JSON.stringify(v)); } catch (e) { /* storage full or blocked */ } }
  };
  const settings = Object.assign(
    { vehicle: 'car', alert: 'voice', margin: 3, theme: 'auto', vibrate: true, ahead: true, threeD: true, limitVoice: true, background: true, autoUpdate: true, wifiOnly: true },
    store.get('settings', {}));
  let overrides = store.get('overrides', {});   // wayId -> km/h, set by the driver
  let reports = store.get('reports', []);       // [{type, lon, lat, value?, hours?, t}]
  let places = store.get('places', {});         // home / work
  const saveSettings = () => store.set('settings', settings);

  // ---------- runtime state ----------
  let pos = null;            // {lon, lat, speed (km/h), heading}
  let lastFix = null;
  let follow = true;
  let limit = null;          // {value, estimated, wayId}
  let road = { ways: [], pois: [], center: null, loading: false, urban: false };
  let route = null;          // {routes, sel, dest}
  let nav = null;            // {line, cum, steps, total, duration, dest, said, offCount}
  let demo = null;
  let over = { on: false, last: 0 };
  const announced = new Set();
  const trip = { dist: 0, moving: 0, max: 0, sinceRest: 0, stopped: 0, restSaid: 0 };

  // ---------- small UI helpers ----------
  let toastTimer;
  function toast(msg, ms) {
    $('toast').textContent = msg;
    $('toast').classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => $('toast').classList.add('hidden'), ms || 2600);
  }
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtDist = m => m >= 1000 ? (m / 1000).toFixed(m >= 10000 ? 0 : 1).replace('.', ',') + ' km' : Math.max(10, Math.round(m / 10) * 10) + ' m';
  const fmtDur = s => { const m = Math.max(1, Math.round(s / 60)); return m >= 60 ? Math.floor(m / 60) + ' giờ ' + (m % 60) + ' phút' : m + ' phút'; };
  const sayDist = m => m >= 1000 ? (m / 1000).toFixed(1).replace('.', ' phẩy ').replace(' phẩy 0', '') + ' ki lô mét' : Math.round(m / 50) * 50 + ' mét';

  function modal(html) {
    const m = $('modal');
    m.innerHTML = '<div class="box">' + html + '</div>';
    m.classList.remove('hidden');
    m.onclick = e => { if (e.target === m) closeModal(); };
    return m.firstChild;
  }
  function closeModal() { $('modal').classList.add('hidden'); $('modal').innerHTML = ''; }

  // ---------- sound ----------
  let audioCtx;
  function beep(ms) {
    if (N) return N.beep(ms);
    try {
      audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
      const o = audioCtx.createOscillator(), g = audioCtx.createGain();
      o.frequency.value = 980; g.gain.value = 0.2;
      o.connect(g); g.connect(audioCtx.destination);
      o.start(); o.stop(audioCtx.currentTime + ms / 1000);
    } catch (e) { /* no audio device */ }
  }
  function speak(text, important) {
    if (settings.alert === 'mute') return;
    if (settings.alert === 'beep') { if (important) beep(350); return; }
    if (N) { if (!N.speak(text)) beep(350); return; }
    if (window.speechSynthesis) {
      const u = new SpeechSynthesisUtterance(text);
      u.lang = 'vi-VN';
      speechSynthesis.cancel();
      speechSynthesis.speak(u);
    } else beep(350);
  }

  // ---------- theme ----------
  function isDark() {
    if (settings.theme !== 'auto') return settings.theme === 'dark';
    const h = new Date().getHours();
    return h >= 18 || h < 6;
  }
  let darkNow = null;
  function applyTheme() {
    const d = isDark();
    if (d === darkNow) return;
    darkNow = d;
    document.body.classList.toggle('dark', d);
    if (N) N.setDark(d);
    if (map) map.setStyle(STYLE[d ? 'dark' : 'light']);
  }

  // ---------- map ----------
  let map, carMarker, destMarker;
  let resultMarkers = [], reportMarkers = [], camMarkers = [];
  const CAR_SVG = '<svg viewBox="0 0 34 54" class="carMarker"><ellipse cx="17" cy="28" rx="16" ry="25" fill="rgba(40,200,120,.25)"/><rect x="7" y="6" width="20" height="42" rx="8" fill="#f28a1e" stroke="#b85d08" stroke-width="1.5"/><rect x="10" y="14" width="14" height="9" rx="3" fill="#263238"/><rect x="10" y="33" width="14" height="7" rx="3" fill="#263238"/><rect x="9" y="7" width="5" height="3" rx="1" fill="#fff6c9"/><rect x="20" y="7" width="5" height="3" rx="1" fill="#fff6c9"/></svg>';

  function el(cls, html) { const d = document.createElement('div'); d.className = cls; d.innerHTML = html || ''; return d; }

  function initMap() {
    darkNow = isDark();
    document.body.classList.toggle('dark', darkNow);
    if (N) N.setDark(darkNow);
    const last = store.get('lastPos', HCM);
    map = new maplibregl.Map({
      container: 'map', style: STYLE[darkNow ? 'dark' : 'light'], center: last, zoom: 15,
      pitch: settings.threeD ? 60 : 0, attributionControl: { compact: true }, maxPitch: 70
    });
    map.touchZoomRotate.disableRotation();
    carMarker = new maplibregl.Marker({ element: el('', CAR_SVG), rotationAlignment: 'map', pitchAlignment: 'map' }).setLngLat(last).addTo(map);
    map.on('dragstart', () => { follow = false; $('recenterBtn').classList.remove('hidden'); });
    map.on('style.load', drawRoutes);
    map.on('click', e => { if (!nav && !route) closeSearchUi(); });
    let pressTimer;
    map.on('touchstart', e => {
      clearTimeout(pressTimer);
      if (e.points.length !== 1 || nav) return;
      const ll = e.lngLat;
      pressTimer = setTimeout(() => showPlace({ name: 'Điểm đã chọn', sub: ll.lat.toFixed(5) + ', ' + ll.lng.toFixed(5), lon: ll.lng, lat: ll.lat }), 650);
    });
    ['touchend', 'touchmove', 'touchcancel'].forEach(ev => map.on(ev, () => clearTimeout(pressTimer)));
    drawReportMarkers();
  }

  function drawRoutes() {
    if (!map || !map.isStyleLoaded()) return;
    const fc = f => ({ type: 'FeatureCollection', features: f });
    const line = c => ({ type: 'Feature', geometry: { type: 'LineString', coordinates: c }, properties: {} });
    let main = [], alt = [];
    if (nav) main = [line(nav.line)];
    else if (route) route.routes.forEach((r, i) => (i === route.sel ? main : alt).push(line(r.geometry.coordinates)));
    for (const [id, data, color, w] of [['route-alt', alt, '#8b96a8', 6], ['route', main, '#1fbf5b', 8]]) {
      if (map.getSource(id)) map.getSource(id).setData(fc(data));
      else {
        map.addSource(id, { type: 'geojson', data: fc(data) });
        map.addLayer({ id, type: 'line', source: id, layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': color, 'line-width': w, 'line-opacity': 0.85 } });
      }
    }
  }

  function camera(animated) {
    if (!pos || !follow) return;
    const driving = pos.speed > 3 || nav || demo;
    map.easeTo({
      center: [pos.lon, pos.lat], bearing: driving ? pos.heading : map.getBearing(),
      pitch: settings.threeD ? 60 : 0, zoom: settings.threeD ? 17.2 : 16.2,
      padding: { top: Math.round(window.innerHeight * 0.38), bottom: 0, left: 0, right: 0 },
      duration: animated === false ? 0 : 950, easing: t => t
    });
  }

  function clearMarkers(list) { list.forEach(m => m.remove()); list.length = 0; }
  const REPORT_ICON = { sign: '🚫', camera: '📷', jam: '🚗', noentry: '⛔' };
  function drawReportMarkers() {
    clearMarkers(reportMarkers);
    for (const r of reports) {
      const txt = r.type === 'sign' ? r.value : REPORT_ICON[r.type];
      reportMarkers.push(new maplibregl.Marker({ element: el('dot rep', esc(txt)) }).setLngLat([r.lon, r.lat]).addTo(map));
    }
  }
  function drawCamMarkers() {
    clearMarkers(camMarkers);
    for (const p of nearPois()) if (p.kind === 'camera')
      camMarkers.push(new maplibregl.Marker({ element: el('dot cam', '📷') }).setLngLat([p.lon, p.lat]).addTo(map));
  }

  // ---------- road data (OpenStreetMap through Overpass) ----------
  async function overpass(q) {
    let err;
    for (const url of OVERPASS) {
      try {
        const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 25000);
        const r = await fetch(url, { method: 'POST', body: 'data=' + encodeURIComponent(q), headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: ctl.signal });
        clearTimeout(t);
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return await r.json();
      } catch (e) { err = e; }
    }
    throw err;
  }

  const ROAD_RADIUS = 900, ROAD_REFETCH = 500;
  async function loadRoads() {
    if (road.loading || !pos) return;
    const here = [pos.lon, pos.lat];
    if (road.center && G.dist(road.center, here) < ROAD_REFETCH) return;
    if (road.failedAt && Date.now() - road.failedAt < 15000) return;
    road.loading = true;
    const a = `(around:${ROAD_RADIUS},${pos.lat.toFixed(5)},${pos.lon.toFixed(5)})`, b = `(around:2500,${pos.lat.toFixed(5)},${pos.lon.toFixed(5)})`;
    const q = `[out:json][timeout:20];way${a}[highway~"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street)(_link)?$"];out tags geom;` +
      `(node${b}[highway~"^(traffic_signals|speed_camera)$"];node${b}[man_made=surveillance]["surveillance:zone"=traffic];node${b}[barrier=toll_booth];node${b}[railway=level_crossing];nwr${b}[amenity~"^(fuel|charging_station)$"];);out tags center;`;
    try {
      const data = await overpass(q);
      const ways = [], pois = [];
      for (const e of data.elements) {
        if (e.type === 'way' && e.geometry && e.tags && e.tags.highway && L.DRIVABLE.test(e.tags.highway))
          ways.push({ id: e.id, tags: e.tags, line: e.geometry.map(p => [p.lon, p.lat]) });
        else if (e.tags) {
          const t = e.tags, c = e.center || e;
          const kind = t.highway === 'traffic_signals' ? 'light' : t.highway === 'speed_camera' || t.man_made === 'surveillance' ? 'camera' : t.railway === 'level_crossing' ? 'rail' : t.barrier === 'toll_booth' ? 'toll' : t.amenity === 'fuel' ? 'fuel' : t.amenity === 'charging_station' ? 'ev' : null;
          if (kind && c.lon != null) pois.push({ id: e.type[0] + e.id, kind, lon: c.lon, lat: c.lat, name: t.name || t.brand || '' });
        }
      }
      // Dense street grids are treated as built-up areas for the estimate.
      const small = ways.filter(w => /^(residential|living_street|tertiary|unclassified)/.test(w.tags.highway)).length;
      road = { ways, pois, center: here, loading: false, urban: small >= 25 };
      drawCamMarkers();
      updateLimit();
    } catch (e) {
      road.loading = false;
      road.failedAt = Date.now();
    }
  }

  // ---------- offline road pack ----------
  // Speed limits, cameras and signs for all of Vietnam, shipped with the app and updated in the background.
  let pack = null, packNear = { at: null, ways: [], pois: [] };
  async function loadPack() {
    try {
      const [data, meta] = await Promise.all(['data/vn-data.json', 'data/vn-data.version.json'].map(u => fetch(u, { cache: 'no-store' }).then(r => r.json())));
      pack = Object.assign(O.index(data), { version: meta.version });
      packNear.at = null;
      if (pos) { drawCamMarkers(); updateLimit(); }
    } catch (e) { /* the app still works on live data and estimates */ }
    renderOffline();
  }
  function packAround() {
    if (!pack || !pos) return packNear;
    const here = [pos.lon, pos.lat];
    if (!packNear.at || G.dist(packNear.at, here) > 300) {
      packNear = { at: here, ways: O.near(pack.ways, pos.lon, pos.lat), pois: O.near(pack.pois, pos.lon, pos.lat) };
      setTimeout(drawCamMarkers, 0);
    }
    return packNear;
  }
  // Live points first, then pack points that the live answer does not already contain.
  function nearPois() {
    const live = road.center && pos && G.dist(road.center, [pos.lon, pos.lat]) < 2500 ? road.pois : [];
    const ids = new Set(live.map(p => p.id));
    return live.concat(packAround().pois.filter(p => !ids.has(p.id)));
  }

  // ---------- speed limit ----------
  // Fallback while OSM road data is missing: road shapes from the map tiles already on screen.
  // They carry the road class but no signed limit, so the result is always an estimate.
  const TILE_CLASS = { motorway: 'motorway', trunk: 'trunk', primary: 'primary', secondary: 'secondary', tertiary: 'tertiary', minor: 'residential', service: 'service' };
  let tileCache = { at: null, t: 0, ways: [], names: [], urban: false };
  function tileLines(layer, keep) {
    const out = [];
    let feats = [];
    try { feats = map.querySourceFeatures('openmaptiles', { sourceLayer: layer }); } catch (e) { return out; }
    for (const f of feats) {
      const props = keep(f.properties);
      if (!props) continue;
      const g = f.geometry, lines = g.type === 'LineString' ? [g.coordinates] : g.type === 'MultiLineString' ? g.coordinates : [];
      for (const line of lines)
        if (line.length > 1 && line.some(c => Math.abs(c[0] - pos.lon) < 0.003 && Math.abs(c[1] - pos.lat) < 0.003)) out.push(Object.assign({ line }, props));
    }
    return out;
  }
  function tileWays() {
    const here = [pos.lon, pos.lat], now = Date.now();
    if (tileCache.at && G.dist(tileCache.at, here) < 60 && now - tileCache.t < 5000) return tileCache;
    const ways = tileLines('transportation', p => {
      const h = TILE_CLASS[p.class];
      if (!h || p.brunnel === 'tunnel' && h === 'service') return null;
      const tags = { highway: h + (p.ramp == 1 && h !== 'residential' && h !== 'service' ? '_link' : '') };
      if (p.oneway == 1) tags.oneway = 'yes';
      return { tags };
    });
    const names = tileLines('transportation_name', p => p.name || p.ref ? { name: p.name || p.ref } : null);
    tileCache = { at: here, t: now, ways, names, urban: ways.filter(w => w.tags.highway === 'residential').length >= 12 };
    return tileCache;
  }

  let limitVoice = { value: null, seen: 0, said: null, at: 0 };
  function announceLimit() {
    if (!limit || !settings.limitVoice) return;
    if (limitVoice.value !== limit.value) { limitVoice.value = limit.value; limitVoice.seen = 1; return; }
    if (++limitVoice.seen < 3 || limitVoice.said === limit.value) return;
    const first = limitVoice.said == null;
    limitVoice.said = limit.value;
    if (first || pos.speed < 10 || over.on || Date.now() - limitVoice.at < 8000) return;
    limitVoice.at = Date.now();
    speak('Giới hạn tốc độ ' + limit.value, false);
  }

  function updateLimit() {
    if (!pos) return;
    const here = [pos.lon, pos.lat], heading = pos.speed > 5 ? pos.heading : null;
    const haveOsm = road.center && G.dist(road.center, here) < ROAD_RADIUS;
    let m = haveOsm ? L.matchWay(here, heading, road.ways, 35) : null;
    let roadName = '', urban = road.urban;
    if (!haveOsm && map && map.isStyleLoaded()) {
      const tc = tileWays();
      m = L.matchWay(here, heading, tc.ways, 35);
      urban = tc.urban;
      // The pack only holds roads with a signed limit or restriction; prefer it when it is the road we are on.
      const pm = L.matchWay(here, heading, packAround().ways, 30);
      if (pm && (!m || pm.d <= m.d + 12)) m = pm;
      if (m) {
        let best = 40;
        for (const n of tc.names) { const hit = G.toLine(here, n.line); if (hit && hit.d < best) { best = hit.d; roadName = n.name; } }
      }
    }
    if (m) {
      const w = m.way;
      roadName = w.tags.name || w.tags.ref || roadName;
      if (w.id && overrides[w.id]) limit = { value: overrides[w.id], estimated: false, wayId: w.id };
      else limit = Object.assign(L.limitFor(w.tags, settings.vehicle, urban), { wayId: w.id });
    }
    showWaySigns(m ? m.way : null);
    const txt = limit ? (limit.estimated ? '~' : '') + limit.value : '--';
    $('limitVal').textContent = txt;
    $('limitSign').classList.toggle('est', !!(limit && limit.estimated));
    $('clLimit').textContent = txt;
    $('clRoad').textContent = roadName;
    $('roadName').textContent = roadName;
    $('roadName').classList.toggle('hidden', !roadName || !!nav || searchOpen);
    announceLimit();
  }

  // Restrictions signed on the current road: no overtaking, height and weight limits.
  let waySigns = '';
  function showWaySigns(w) {
    const t = w ? w.tags : {}, items = [], say = [];
    const num = v => String(parseFloat(v)).replace('.', ',');
    if (t.overtaking === 'no') { items.push('<span class="sign ban">🚗🚙</span> Cấm vượt'); say.push('đoạn đường cấm vượt'); }
    if (parseFloat(t.maxheight)) { items.push('<span class="sign">↕ ' + num(t.maxheight) + ' m</span> Chiều cao'); say.push('giới hạn chiều cao ' + num(t.maxheight) + ' mét'); }
    if (parseFloat(t.maxweight)) { items.push('<span class="sign">' + num(t.maxweight) + ' t</span> Tải trọng'); say.push('giới hạn tải trọng ' + num(t.maxweight) + ' tấn'); }
    if (parseFloat(t.maxaxleload)) items.push('<span class="sign">' + num(t.maxaxleload) + ' t</span> Tải trọng trục');
    const key = say.join(', ');
    $('waySigns').innerHTML = items.map(i => '<div>' + i + '</div>').join('');
    $('waySigns').classList.toggle('hidden', !items.length || searchOpen);
    if (key && key !== waySigns && settings.ahead && pos.speed > 10 && !over.on) speak('Chú ý, ' + key, false);
    waySigns = key;
  }

  function checkOverspeed() {
    const excess = limit ? Math.round(pos.speed) - limit.value : 0;
    const isOver = limit && excess > settings.margin;
    document.body.classList.toggle('over', !!isOver);
    $('overBanner').classList.toggle('hidden', !isOver);
    if (!isOver) { over.on = false; return; }
    $('overBanner').textContent = 'QUÁ TỐC ĐỘ ' + excess + ' km/h';
    const now = Date.now();
    if (!over.on || now - over.last > 12000) {
      over.on = true; over.last = now;
      speak('Bạn đang vượt quá tốc độ. Giới hạn ' + limit.value + ' ki lô mét trên giờ.', true);
      if (settings.vibrate && N) N.vibrate(400);
    }
  }

  function pickLimit() {
    const vals = [20, 30, 40, 50, 60, 70, 80, 90, 100, 120];
    const box = modal('<h3>Sửa giới hạn tốc độ đoạn đường này</h3><div class="pick">' + vals.map(v => `<button data-v="${v}">${v}</button>`).join('') + '</div>' +
      (limit && overrides[limit.wayId] ? '<button class="btn" data-v="0">Bỏ giá trị đã sửa</button>' : '') + '<button class="btn" data-v="x">Đóng</button>');
    box.onclick = e => {
      const v = e.target.dataset && e.target.dataset.v;
      if (v == null) return;
      closeModal();
      if (v === 'x') return;
      if (!limit || !limit.wayId) return toast('Chưa tải được dữ liệu đoạn đường này để ghi nhớ. Hãy thử lại sau ít giây.');
      if (v === '0') delete overrides[limit.wayId]; else overrides[limit.wayId] = +v;
      store.set('overrides', overrides);
      updateLimit();
      toast(v === '0' ? 'Đã bỏ giá trị đã sửa.' : 'Đã ghi nhớ giới hạn ' + v + ' km/h cho đoạn này.');
    };
  }

  // ---------- what is ahead ----------
  const POI_LABEL = { fuel: ['⛽', 'Trạm xăng'], ev: ['🔌', 'Trạm sạc'], light: ['🚦', 'Đèn giao thông'], camera: ['📷', 'Camera giám sát'], toll: ['💳', 'Trạm thu phí'], rail: ['🚆', 'Đường sắt cắt ngang'], jam: ['🚗', 'Ùn tắc'], noentry: ['⛔', 'Biển cấm'],
    bump: ['〰️', 'Gờ giảm tốc'], stop: ['🛑', 'Biển dừng lại'], yield: ['🔻', 'Nhường đường'], city: ['🏘️', 'Khu đông dân cư'], limit: ['🚫', 'Biển tốc độ'], sign: ['⚠️', 'Biển báo'],
    no_left_turn: ['↰', 'Cấm rẽ trái'], no_right_turn: ['↱', 'Cấm rẽ phải'], no_u_turn: ['↩️', 'Cấm quay đầu'], no_straight_on: ['⬆️', 'Cấm đi thẳng'] };
  // These matter only close to the spot, so they show up later than cameras or toll booths.
  const POI_CLOSE = { bump: 1, stop: 1, yield: 1, no_left_turn: 1, no_right_turn: 1, no_u_turn: 1, no_straight_on: 1, sign: 1 };
  const POI_SAY = { camera: 'Phía trước có camera giám sát', toll: 'Phía trước có trạm thu phí', rail: 'Chú ý, phía trước có đường sắt cắt ngang', light: null, jam: 'Phía trước có báo cáo ùn tắc', noentry: 'Phía trước có biển cấm',
    bump: 'Phía trước có gờ giảm tốc', stop: 'Phía trước có biển dừng lại', yield: 'Phía trước phải nhường đường', city: 'Sắp vào khu đông dân cư',
    no_left_turn: 'Phía trước cấm rẽ trái', no_right_turn: 'Phía trước cấm rẽ phải', no_u_turn: 'Phía trước cấm quay đầu', no_straight_on: 'Phía trước cấm đi thẳng' };

  function updateAhead() {
    const here = [pos.lon, pos.lat];
    const moving = pos.speed > 5;
    const all = nearPois().concat(reports.filter(r => r.type !== 'sign').map(r => ({ id: 'r' + r.t, kind: r.type, lon: r.lon, lat: r.lat, name: r.hours || '' })));
    let service = null, alert = null;
    for (const p of all) {
      const d = G.dist(here, [p.lon, p.lat]);
      const isService = p.kind === 'fuel' || p.kind === 'ev';
      if (d > (isService ? 2000 : POI_CLOSE[p.kind] ? 200 : 500)) continue;
      if (moving && G.angleDiff(pos.heading, G.bearing(here, [p.lon, p.lat])) > (isService ? 60 : 35)) continue;
      if (!moving && !isService) continue;
      const item = { p, d };
      if (isService) { if (!service || d < service.d) service = item; }
      else if (!alert || d < alert.d) alert = item;
    }
    const poiText = p => p.kind === 'limit' ? 'Biển tốc độ ' + p.name : p.kind === 'camera' && p.name ? 'Camera · ' + p.name + ' km/h' : p.kind === 'sign' || !p.name ? (p.kind === 'sign' ? p.name : POI_LABEL[p.kind][1]) : POI_LABEL[p.kind][1].startsWith('Cấm') ? POI_LABEL[p.kind][1] + ' · ' + p.name : p.name;
    const show = (id, it) => {
      const node = $(id);
      node.classList.toggle('hidden', !it || searchOpen);
      if (it) node.innerHTML = POI_LABEL[it.p.kind][0] + ' ' + esc(poiText(it.p)) + '<b>' + fmtDist(it.d) + '</b>';
    };
    show('aheadPoi', service);
    show('aheadAlert', alert);
    if (alert && settings.ahead && alert.d < 350 && POI_SAY[alert.p.kind] && !announced.has(alert.p.id)) {
      announced.add(alert.p.id);
      if (!over.on || Date.now() - over.last > 4000) speak(POI_SAY[alert.p.kind], true);
    }
  }

  // ---------- offline maps and data updates ----------
  const CITIES = { hcm: ['TP. Hồ Chí Minh', 106.70, 10.80, 30], hn: ['Hà Nội', 105.83, 21.02, 30], dn: ['Đà Nẵng', 108.21, 16.05, 20], hp: ['Hải Phòng', 106.68, 20.85, 20],
    ct: ['Cần Thơ', 105.77, 10.03, 18], nt: ['Nha Trang', 109.19, 12.25, 18], dl: ['Đà Lạt', 108.44, 11.94, 15], hue: ['Huế', 107.58, 16.46, 15], vt: ['Vũng Tàu', 107.10, 10.38, 18],
    bh: ['Biên Hoà · Bình Dương', 106.78, 10.98, 22], hl: ['Hạ Long', 107.05, 20.96, 18], qn: ['Quy Nhơn', 109.22, 13.78, 15], bmt: ['Buôn Ma Thuột', 108.04, 12.68, 15], vinh: ['Vinh', 105.68, 18.68, 15] };
  const MAX_TILES = 15000;
  let offAreas = store.get('offAreas', []);   // [{name, tiles}] kept so a newer map dataset can refresh them
  let offJob = null, updManual = false;
  const mb = b => (b / 1048576).toFixed(b < 10485760 ? 1 : 0).replace('.', ',') + ' MB';
  const tilesVersion = () => fetch('https://tiles.openfreemap.org/planet').then(r => r.json()).then(j => (/planet\/([^/]+)\//.exec(j.tiles[0]) || [])[1] || '');

  function areaTiles(key) {
    if (key === 'route') return route ? { name: 'Lộ trình đến ' + route.dest.name, tiles: O.tilesForLine(route.routes[route.sel].geometry.coordinates) } : null;
    if (key === 'view') { const b = map.getBounds(); return { name: 'Vùng đã chọn trên bản đồ', tiles: O.tilesForBox([b.getWest(), b.getSouth(), b.getEast(), b.getNorth()]) }; }
    if (key === 'me25' || key === 'me60') {
      if (!pos) return null;
      const km = key === 'me25' ? 25 : 60;
      return { name: 'Quanh vị trí của tôi ' + km + ' km', tiles: O.tilesForBox(O.boxAround(pos.lon, pos.lat, km)) };
    }
    const c = CITIES[key];
    return { name: c[0], tiles: O.tilesForBox(O.boxAround(c[1], c[2], c[3])) };
  }
  function startOffline(area, force) {
    offJob = { area, force, names: area.name };
    $('offBtn').textContent = 'Dừng tải';
    N.offlineDownload(area.tiles.join(','), !!force);
  }
  function renderOffline() {
    $('offAreas').textContent = offAreas.length ? 'Đã tải: ' + offAreas.map(a => a.name).join(', ') : 'Chưa tải khu vực nào.';
    $('dataInfo').textContent = pack ? 'Dữ liệu tốc độ, camera, biển báo toàn quốc: bản ' + pack.version.slice(0, 10).split('-').reverse().join('/') +
      ' · ' + pack.counts.ways.toLocaleString('vi') + ' đoạn đường, ' + pack.counts.pois.toLocaleString('vi') + ' điểm' : 'Chưa nạp được dữ liệu tốc độ và biển báo.';
    if (N) N.offlineUsage();
  }
  async function autoUpdate(manual) {
    if (!N) return manual && toast('Chỉ cập nhật được trong ứng dụng Android.');
    if (!manual && !settings.autoUpdate) return;
    try {
      const v = await tilesVersion(), had = store.get('offTilesVer', '');
      if (!had || !offAreas.length) return store.set('offTilesVer', v);
      if (v === had || offJob) return;
      if (settings.wifiOnly && !N.unmetered()) return manual && toast('Có bản đồ mới. Sẽ tải khi có Wi-Fi.');
      const all = [...new Set(offAreas.flatMap(a => a.tiles))];
      toast('Đang cập nhật bản đồ offline…');
      offJob = { update: v };
      $('offBtn').textContent = 'Dừng tải';
      N.offlineDownload(all.join(','), true);
    } catch (e) { /* offline: try again next time */ }
  }
  // Every start: look for a newer road pack, install it, then open the driving screen.
  // A slow or missing connection must not keep the driver waiting, so the wait is capped.
  let bootDone = null;
  async function boot() {
    if (N && settings.autoUpdate) {
      const d = await new Promise(done => {
        bootDone = done;
        N.updateData();
        setTimeout(() => { if (bootDone) { bootDone = null; done({ state: 'slow' }); } }, 45000);
      });
      if (d.state === 'updated') toast('Đã cập nhật dữ liệu tốc độ, camera, biển báo.');
    }
    await loadPack();
    $('boot').classList.add('hidden');
    autoUpdate(false);
  }
  function initOffline() {
    const sel = $('offArea');
    sel.innerHTML = '<option value="me25">Quanh vị trí của tôi 25 km</option><option value="me60">Quanh vị trí của tôi 60 km</option>' +
      '<option value="route">Dọc lộ trình đang chọn</option><option value="view">Vùng đang xem trên bản đồ</option>' +
      Object.keys(CITIES).map(k => `<option value="${k}">${CITIES[k][0]}</option>`).join('');
    $('offBtn').onclick = () => {
      if (!N) return toast('Chỉ tải được bản đồ offline trong ứng dụng Android.');
      if (offJob) { N.offlineCancel(); offJob = null; $('offBtn').textContent = 'Tải bản đồ'; $('offProg').textContent = 'Đã dừng. Phần đã tải vẫn dùng được.'; return renderOffline(); }
      const area = areaTiles(sel.value);
      if (!area) return toast(sel.value === 'route' ? 'Hãy chọn một điểm đến trước.' : 'Chưa có vị trí GPS.');
      if (area.tiles.length > MAX_TILES) return toast('Vùng này quá lớn. Hãy phóng to bản đồ hoặc chọn vùng nhỏ hơn.');
      startOffline(area, false);
    };
    $('offClear').onclick = () => { if (N) N.offlineClear(); offAreas = []; store.set('offAreas', offAreas); $('offProg').textContent = ''; renderOffline(); };
    $('updBtn').onclick = () => { toast('Đang kiểm tra…'); if (N) { updManual = true; N.updateData(); } autoUpdate(true); };
    window.onOfflineProgress = p => {
      if (!offJob) return;
      $('offProg').textContent = p.state === 'error' ? 'Không kết nối được máy chủ bản đồ.' : 'Đang tải ' + p.done + '/' + p.total + ' ô bản đồ · ' + mb(p.bytes);
      if (p.state === 'running') return;
      const job = offJob;
      offJob = null;
      $('offBtn').textContent = 'Tải bản đồ';
      if (p.state === 'done') {
        const ok = p.failed <= p.total * 0.02;
        if (job.update) { if (ok) store.set('offTilesVer', job.update); }
        else if (ok) {
          offAreas = offAreas.filter(a => a.name !== job.area.name).concat([job.area]);
          store.set('offAreas', offAreas);
          if (!store.get('offTilesVer', '')) tilesVersion().then(v => store.set('offTilesVer', v)).catch(() => {});
        }
        $('offProg').textContent = ok ? (job.update ? 'Đã cập nhật bản đồ offline.' : 'Đã tải xong ' + job.area.name + '.') : 'Tải thiếu ' + p.failed + ' ô bản đồ. Hãy bấm tải lại.';
      }
      renderOffline();
    };
    window.onOfflineUsage = u => { $('offUsage').textContent = u.tiles ? 'Bản đồ đã lưu: ' + mb(u.bytes) + ' (' + u.tiles.toLocaleString('vi') + ' ô)' : ''; $('offClear').classList.toggle('hidden', !u.tiles); };
    window.onDataUpdate = d => {
      if (d.state === 'downloading') { $('bootText').textContent = 'Đang tải dữ liệu mới…'; return; }
      if (bootDone) { const f = bootDone; bootDone = null; return f(d); }
      const manual = updManual;
      updManual = false;
      if (d.state === 'updated') { loadPack(); toast('Đã cập nhật dữ liệu tốc độ, camera, biển báo.'); }
      else if (manual) toast(d.state === 'error' ? 'Chưa kiểm tra được bản mới. Hãy thử lại khi có mạng.' : 'Dữ liệu đang là bản mới nhất.');
    };
    boot();
  }

  // ---------- trip ----------
  function updateTrip(dt, moved) {
    if (pos.speed > 3) {
      trip.dist += moved; trip.moving += dt; trip.sinceRest += dt; trip.stopped = 0;
      trip.max = Math.max(trip.max, pos.speed);
    } else {
      trip.stopped += dt;
      if (trip.stopped >= 15 * 60000) trip.sinceRest = 0;
    }
    if (trip.sinceRest >= 4 * 3600000 && Date.now() - trip.restSaid > 10 * 60000) {
      trip.restSaid = Date.now();
      speak('Bạn đã lái xe liên tục 4 giờ. Hãy dừng nghỉ ít nhất 15 phút.', true);
      toast('Đã lái liên tục 4 giờ. Hãy dừng nghỉ 15 phút.', 8000);
    }
  }
  function renderTrip() {
    const min = Math.floor(trip.moving / 60000);
    $('tDist').textContent = (trip.dist / 1000).toFixed(1).replace('.', ',');
    $('tTime').textContent = Math.floor(min / 60) + ':' + String(min % 60).padStart(2, '0');
    $('tAvg').textContent = trip.moving > 5000 ? Math.round(trip.dist / (trip.moving / 1000) * 3.6) : 0;
    $('tMax').textContent = Math.round(trip.max);
    const left = Math.max(0, 4 * 3600000 - trip.sinceRest), lm = Math.round(left / 60000);
    $('tRest').textContent = left ? 'Còn ' + Math.floor(lm / 60) + ' giờ ' + (lm % 60) + ' phút lái liên tục trước khi cần nghỉ (4 giờ). Dừng xe 15 phút sẽ tính lại từ đầu.' : 'Đã lái liên tục 4 giờ. Hãy dừng nghỉ ít nhất 15 phút.';
  }

  // ---------- location ----------
  function onLocation(f) {
    const now = Date.now();
    const p = [f.lon, f.lat];
    let speed = f.speed >= 0 ? f.speed * 3.6 : null, heading = f.bearing >= 0 ? f.bearing : null;
    let moved = 0, dt = 0;
    if (lastFix) {
      dt = Math.min(now - lastFix.t, 5000);
      moved = G.dist(lastFix.p, p);
      if (speed == null && dt > 0) speed = moved / (dt / 1000) * 3.6;
      if (heading == null && moved > 3) heading = G.bearing(lastFix.p, p);
    }
    if (speed == null) speed = 0;
    if (speed < 1.5) speed = 0;
    if (heading == null || speed < 3) heading = pos ? pos.heading : 0;
    const first = !pos;
    pos = { lon: f.lon, lat: f.lat, speed, heading };
    lastFix = { p, t: now };
    $('gpsNote').classList.add('hidden');

    carMarker.setLngLat(p).setRotation(heading);
    $('speedVal').textContent = Math.round(speed);
    $('clSpeed').textContent = Math.round(speed);
    camera(!first);
    loadRoads();
    updateLimit();
    checkOverspeed();
    updateAhead();
    if (dt) updateTrip(dt, moved);
    if (nav) updateNav();
    if (!$('tripView').classList.contains('hidden')) renderTrip();
    if (now - (onLocation.saved || 0) > 30000 && !demo) { onLocation.saved = now; store.set('lastPos', p); }
  }
  window.onNativeLocation = f => { if (!demo) onLocation(f); };
  window.onNativeGpsStatus = s => {
    if (demo || pos) return;
    const n = $('gpsNote');
    if (s === 'on') { n.innerHTML = 'Đang tìm tín hiệu GPS…<button class="btn primary" id="gDemo">Chạy mô phỏng</button>'; }
    else if (s === 'off') n.innerHTML = 'GPS đang tắt. Hãy bật Vị trí để xem tốc độ và giới hạn.<button class="btn primary" id="gOpen">Mở cài đặt Vị trí</button><button class="btn" id="gDemo">Chạy mô phỏng</button>';
    else n.innerHTML = 'Ứng dụng cần quyền Vị trí để hiển thị tốc độ và cảnh báo.<button class="btn primary" id="gRetry">Cấp quyền</button><button class="btn" id="gDemo">Chạy mô phỏng</button>';
    n.classList.remove('hidden');
    if ($('gOpen')) $('gOpen').onclick = () => N.openLocationSettings();
    if ($('gRetry')) $('gRetry').onclick = startGps;
    if ($('gDemo')) $('gDemo').onclick = startDemo;
  };

  function startGps() {
    if (N) return N.startLocation();
    if (!navigator.geolocation) return window.onNativeGpsStatus('off');
    window.onNativeGpsStatus('on');
    navigator.geolocation.watchPosition(
      g => window.onNativeLocation({ lat: g.coords.latitude, lon: g.coords.longitude, speed: g.coords.speed == null ? -1 : g.coords.speed, bearing: g.coords.heading == null || isNaN(g.coords.heading) ? -1 : g.coords.heading }),
      () => window.onNativeGpsStatus('denied'), { enableHighAccuracy: true, maximumAge: 1000 });
  }

  // ---------- search ----------
  let searchOpen = false;
  const CHIP_QUERY = {
    fuel: ['Xăng dầu', 'nwr(around:5000,LAT,LON)[amenity=fuel];'],
    ev: ['Trạm sạc', 'nwr(around:15000,LAT,LON)[amenity=charging_station];'],
    airport: ['Sân bay', 'nwr(around:150000,LAT,LON)[aeroway=aerodrome][iata];'],
    bus: ['Bến xe', 'nwr(around:25000,LAT,LON)[amenity=bus_station];'],
    train: ['Ga tàu', 'nwr(around:40000,LAT,LON)[railway=station][station!=subway];']
  };
  const origin = () => pos ? [pos.lon, pos.lat] : [map.getCenter().lng, map.getCenter().lat];

  function openSearchUi() {
    searchOpen = true;
    $('chips').classList.remove('hidden');
    ['aheadPoi', 'aheadAlert', 'roadName'].forEach(i => $(i).classList.add('hidden'));
  }
  function closeSearchUi() {
    searchOpen = false;
    $('chips').classList.add('hidden');
    $('searchInput').blur();
    $('searchInput').value = '';
    $('clearBtn').classList.add('hidden');
    $('voiceBtn').classList.remove('hidden');
    closeSheet();
    clearMarkers(resultMarkers);
  }
  function openSheet(html) {
    const s = $('sheet');
    s.innerHTML = '<button class="close" id="sheetClose">✕</button>' + html;
    s.classList.remove('hidden');
    s.scrollTop = 0;
    document.body.classList.add('sheet-open');
    $('sheetClose').onclick = () => { if (route) cancelRoute(); closeSearchUi(); };
  }
  function closeSheet() { $('sheet').classList.add('hidden'); document.body.classList.remove('sheet-open'); }

  async function searchText(q) {
    q = q.trim();
    if (!q) return;
    openSheet('<h3>' + esc(q) + '</h3><div class="sub">Đang tìm…</div>');
    try {
      const o = origin();
      const url = 'https://nominatim.openstreetmap.org/search?format=jsonv2&limit=12&countrycodes=vn&accept-language=vi&q=' + encodeURIComponent(q) +
        `&viewbox=${o[0] - 0.5},${o[1] + 0.5},${o[0] + 0.5},${o[1] - 0.5}`;
      const data = await (await fetch(url)).json();
      showResults(q, data.map(d => {
        const parts = d.display_name.split(', ');
        return { name: d.name || parts[0], sub: parts.slice(1, 4).join(', '), lon: +d.lon, lat: +d.lat };
      }));
    } catch (e) { openSheet('<h3>' + esc(q) + '</h3><div class="sub">Không tìm được. Hãy kiểm tra kết nối mạng.</div>'); }
  }

  async function searchChip(kind) {
    const [title, tpl] = CHIP_QUERY[kind];
    const o = origin();
    openSheet('<h3>' + title + '</h3><div class="sub">Đang tìm quanh bạn…</div>');
    try {
      const data = await overpass('[out:json][timeout:20];' + tpl.replace('LAT', o[1].toFixed(5)).replace('LON', o[0].toFixed(5)) + 'out tags center 60;');
      showResults(title, data.elements.map(e => {
        const c = e.center || e, t = e.tags || {};
        return { name: t.name || t.brand || t.operator || title, sub: [t['addr:housenumber'], t['addr:street'], t['addr:city']].filter(Boolean).join(' '), lon: c.lon, lat: c.lat };
      }).filter(r => r.lon != null));
    } catch (e) { openSheet('<h3>' + title + '</h3><div class="sub">Không tải được dữ liệu. Hãy kiểm tra kết nối mạng.</div>'); }
  }

  function showResults(title, list) {
    const o = origin();
    list.forEach(r => { r.d = G.dist(o, [r.lon, r.lat]); });
    list.sort((a, b) => a.d - b.d);
    list = list.slice(0, 20);
    clearMarkers(resultMarkers);
    if (!list.length) return openSheet('<h3>' + esc(title) + '</h3><div class="sub">Không có kết quả.</div>');
    openSheet('<h3>' + esc(title) + '</h3><div class="sub">' + list.length + ' kết quả</div>' +
      list.map((r, i) => `<button class="result" data-i="${i}"><i>📍</i><div><b>${esc(r.name)}</b><span>${esc(r.sub)}</span></div><em>${fmtDist(r.d)}</em></button>`).join(''));
    $('sheet').querySelectorAll('.result').forEach(b => { b.onclick = () => showPlace(list[+b.dataset.i]); });
    const bounds = new maplibregl.LngLatBounds();
    list.forEach((r, i) => {
      resultMarkers.push(new maplibregl.Marker({ element: el('dot', String(i + 1)) }).setLngLat([r.lon, r.lat]).addTo(map));
      bounds.extend([r.lon, r.lat]);
    });
    bounds.extend(o);
    follow = false; $('recenterBtn').classList.remove('hidden');
    map.fitBounds(bounds, { padding: { top: 130, bottom: Math.round(window.innerHeight * 0.55), left: 40, right: 40 }, pitch: 0, bearing: 0, maxZoom: 15 });
  }

  function showPlace(p) {
    clearMarkers(resultMarkers);
    resultMarkers.push(new maplibregl.Marker({ element: el('dot dest', '★') }).setLngLat([p.lon, p.lat]).addTo(map));
    follow = false; $('recenterBtn').classList.remove('hidden');
    map.easeTo({ center: [p.lon, p.lat], zoom: 15.5, pitch: 0, bearing: 0, padding: { top: 0, bottom: 260, left: 0, right: 0 } });
    openSheet(`<h3>${esc(p.name)}</h3><div class="sub">${esc(p.sub || '')}</div>
      <button class="btn primary" id="pGo">➤ Chỉ đường</button>
      <div class="rowBtns"><button class="btn" id="pHome">🏠 Đặt làm Nhà</button><button class="btn" id="pWork">💼 Đặt làm Cơ quan</button></div>`);
    $('pGo').onclick = () => planRoute(p);
    const save = (k, label) => () => { places[k] = p; store.set('places', places); toast('Đã lưu ' + label + '.'); };
    $('pHome').onclick = save('home', 'Nhà');
    $('pWork').onclick = save('work', 'Cơ quan');
  }

  // ---------- routing (OSRM) ----------
  async function fetchRoutes(from, to, alternatives) {
    const url = `https://router.project-osrm.org/route/v1/driving/${from[0].toFixed(6)},${from[1].toFixed(6)};${to[0].toFixed(6)},${to[1].toFixed(6)}?overview=full&geometries=geojson&steps=true&alternatives=${alternatives ? 'true' : 'false'}`;
    const data = await (await fetch(url)).json();
    if (data.code !== 'Ok' || !data.routes.length) throw new Error(data.code || 'no route');
    return data.routes;
  }

  let countdown;
  async function planRoute(dest) {
    if (!pos) return toast('Chưa có vị trí của bạn. Hãy chờ GPS hoặc chạy mô phỏng.');
    openSheet('<h3>' + esc(dest.name) + '</h3><div class="sub">Đang tính đường…</div>');
    try {
      const routes = (await fetchRoutes([pos.lon, pos.lat], [dest.lon, dest.lat], true)).slice(0, 3);
      route = { routes, sel: 0, dest };
      renderRoute(true);
    } catch (e) { route = null; openSheet('<h3>' + esc(dest.name) + '</h3><div class="sub">Không tính được đường đi. Hãy kiểm tra kết nối mạng.</div>'); }
  }

  function mainRoad(r) {
    let best = null;
    for (const s of r.legs[0].steps) if (s.name && (!best || s.distance > best.distance)) best = s;
    return best ? best.name : '';
  }

  function renderRoute(fit) {
    clearInterval(countdown);
    const r = route.routes[route.sel];
    openSheet(`<h3>${esc(route.dest.name)}</h3><div class="sub">${esc(route.dest.sub || '')}</div>` +
      route.routes.map((x, i) => `<button class="routeOpt ${i === route.sel ? 'sel' : ''}" data-i="${i}"><b>${fmtDur(x.duration)} · ${fmtDist(x.distance)}</b> <span>${mainRoad(x) ? '· qua ' + esc(mainRoad(x)) : ''}</span></button>`).join('') +
      '<div class="rowBtns"><button class="btn" id="rSteps">☰ Các bước</button><button class="btn primary" id="rStart">➤ Bắt đầu (10)</button></div><div id="rStepList"></div>');
    $('sheet').querySelectorAll('.routeOpt').forEach(b => { b.onclick = () => { route.sel = +b.dataset.i; renderRoute(false); }; });
    $('rStart').onclick = startNav;
    $('rSteps').onclick = () => {
      clearInterval(countdown); $('rStart').textContent = '➤ Bắt đầu';
      $('rStepList').innerHTML = r.legs[0].steps.map(s => { const t = stepText(s); return `<div class="step"><i>${t.icon}</i><span>${esc(t.text)}</span><em>${fmtDist(s.distance)}</em></div>`; }).join('');
    };
    let left = 10;
    countdown = setInterval(() => {
      if (!route || nav) return clearInterval(countdown);
      left--;
      if (left <= 0) { clearInterval(countdown); startNav(); } else $('rStart').textContent = '➤ Bắt đầu (' + left + ')';
    }, 1000);
    $('sheet').addEventListener('touchstart', () => { clearInterval(countdown); if ($('rStart')) $('rStart').textContent = '➤ Bắt đầu'; }, { once: true, passive: true });
    clearMarkers(resultMarkers);
    if (destMarker) destMarker.remove();
    destMarker = new maplibregl.Marker({ element: el('dot dest', '★') }).setLngLat([route.dest.lon, route.dest.lat]).addTo(map);
    drawRoutes();
    if (fit) {
      const b = new maplibregl.LngLatBounds();
      r.geometry.coordinates.forEach(c => b.extend(c));
      follow = false; $('recenterBtn').classList.remove('hidden');
      map.fitBounds(b, { padding: { top: 90, bottom: Math.round(window.innerHeight * 0.5), left: 40, right: 40 }, pitch: 0, bearing: 0 });
    }
  }

  function cancelRoute() {
    clearInterval(countdown);
    route = null;
    if (destMarker && !nav) { destMarker.remove(); destMarker = null; }
    drawRoutes();
  }

  // ---------- navigation ----------
  const TURN = {
    left: ['↰', 'Rẽ trái'], right: ['↱', 'Rẽ phải'], 'slight left': ['↖', 'Chếch sang trái'], 'slight right': ['↗', 'Chếch sang phải'],
    'sharp left': ['↰', 'Rẽ gắt sang trái'], 'sharp right': ['↱', 'Rẽ gắt sang phải'], uturn: ['↶', 'Quay đầu'], straight: ['↑', 'Đi thẳng']
  };
  function stepText(s) {
    const m = s.maneuver, name = s.name ? ' vào ' + s.name : '';
    if (m.type === 'depart') return { icon: '↑', text: 'Xuất phát' + (s.name ? ' theo ' + s.name : '') };
    if (m.type === 'arrive') return { icon: '🏁', text: 'Đến nơi' };
    if (m.type === 'roundabout' || m.type === 'rotary') return { icon: '⟳', text: 'Vào vòng xuyến, ra ở lối thứ ' + (m.exit || 1) + name };
    if (m.type === 'exit roundabout' || m.type === 'exit rotary') return { icon: '↗', text: 'Ra khỏi vòng xuyến' + name };
    const t = TURN[m.modifier] || TURN.straight;
    if (m.type === 'off ramp') return { icon: t[0], text: 'Đi theo lối ra' + name };
    if (m.type === 'merge') return { icon: t[0], text: 'Nhập làn' + name };
    if (m.type === 'new name' || m.type === 'continue') return { icon: t[0], text: (m.modifier === 'straight' || !m.modifier ? 'Tiếp tục đi thẳng' : t[1]) + name };
    return { icon: t[0], text: t[1] + name };
  }

  function beginNav(r, dest, quiet) {
    const line = r.geometry.coordinates, steps = [];
    let at = 0;
    for (const s of r.legs[0].steps) { steps.push(Object.assign({ at }, stepText(s))); at += s.distance; }
    nav = { line, cum: G.cumulative(line), steps, total: r.distance, duration: r.duration, dest, said: {}, off: 0, rerouting: false };
    document.body.classList.add('navigating');
    ['navBanner', 'etaBar'].forEach(i => $(i).classList.remove('hidden'));
    drawRoutes();
    follow = true; $('recenterBtn').classList.add('hidden');
    if (!quiet) speak('Bắt đầu dẫn đường đến ' + dest.name, true);
    updateNav();
    camera();
  }

  function startNav() {
    if (!route) return;
    clearInterval(countdown);
    const r = route.routes[route.sel], dest = route.dest;
    route = null;
    closeSearchUi();
    beginNav(r, dest);
  }

  function stopNav(arrived) {
    nav = null;
    document.body.classList.remove('navigating');
    ['navBanner', 'etaBar'].forEach(i => $(i).classList.add('hidden'));
    if (destMarker) { destMarker.remove(); destMarker = null; }
    drawRoutes();
    if (!arrived) toast('Đã dừng dẫn đường.');
  }

  async function reroute() {
    if (nav.rerouting) return;
    nav.rerouting = true;
    const dest = nav.dest;
    try {
      const routes = await fetchRoutes([pos.lon, pos.lat], [dest.lon, dest.lat], false);
      if (!nav || nav.dest !== dest) return;
      speak('Đang tính lại đường', false);
      beginNav(routes[0], dest, true);
    } catch (e) { if (nav) { nav.rerouting = false; nav.off = 0; } }
  }

  function updateNav() {
    const hit = G.toLine([pos.lon, pos.lat], nav.line, nav.cum);
    if (hit.d > 60) { if (++nav.off >= 4) reroute(); } else nav.off = 0;
    const remain = Math.max(0, nav.total - hit.along);
    if (remain < 35 && hit.d < 60) {
      speak('Bạn đã đến nơi', true);
      toast('Đã đến ' + nav.dest.name, 5000);
      return stopNav(true);
    }
    let i = nav.steps.findIndex(s => s.at > hit.along + 5);
    if (i < 0) i = nav.steps.length - 1;
    const step = nav.steps[i], d = Math.max(0, step.at - hit.along);
    $('navIcon').textContent = step.icon;
    $('navDist').textContent = fmtDist(d);
    $('navText').textContent = step.text;
    const far = pos.speed > 60 ? 600 : 300;
    if (d <= far && d > 120 && !nav.said[i + 'a']) { nav.said[i + 'a'] = 1; speak('Còn ' + sayDist(d) + ', ' + step.text, true); }
    else if (d <= 60 && !nav.said[i + 'b']) { nav.said[i + 'b'] = nav.said[i + 'a'] = 1; speak(step.text, true); }
    const secs = nav.duration * (remain / nav.total), eta = new Date(Date.now() + secs * 1000);
    $('etaTime').textContent = fmtDur(secs);
    $('etaSub').textContent = fmtDist(remain) + ' · đến lúc ' + String(eta.getHours()).padStart(2, '0') + ':' + String(eta.getMinutes()).padStart(2, '0');
  }

  // ---------- reports (kept on this phone) ----------
  function openReport() {
    if (!pos) return toast('Chưa có vị trí của bạn.');
    const box = modal('<h3>Báo cáo tại vị trí này</h3><button class="btn" data-r="sign">🚫 Biển giới hạn tốc độ</button><button class="btn" data-r="camera">📷 Camera giám sát</button><button class="btn" data-r="jam">🚗 Ùn tắc</button><button class="btn" data-r="noentry">⛔ Biển cấm theo giờ</button><p class="note">Báo cáo được lưu trên máy này và dùng để nhắc bạn lần sau đi qua.</p>');
    box.onclick = e => {
      const r = e.target.dataset && e.target.dataset.r;
      if (!r) return;
      closeModal();
      const rep = { type: r, lon: pos.lon, lat: pos.lat, t: Date.now() };
      if (r === 'sign') return pickReportSign(rep);
      if (r === 'noentry') return pickHours(rep);
      addReport(rep);
    };
  }
  function pickReportSign(rep) {
    const box = modal('<h3>Biển ghi bao nhiêu?</h3><div class="pick">' + [30, 40, 50, 60, 70, 80, 90, 100].map(v => `<button data-v="${v}">${v}</button>`).join('') + '</div>');
    box.onclick = e => {
      const v = e.target.dataset && e.target.dataset.v;
      if (!v) return;
      closeModal();
      rep.value = +v;
      if (limit && limit.wayId) { overrides[limit.wayId] = +v; store.set('overrides', overrides); updateLimit(); }
      addReport(rep);
    };
  }
  function pickHours(rep) {
    const box = modal('<h3>Cấm trong khung giờ nào?</h3>' + ['06:00-09:00', '16:00-20:00', '06:00-22:00', 'Cả ngày'].map(h => `<button class="btn" data-h="${h}">${h}</button>`).join('') +
      '<label style="display:block;margin-top:12px">Hoặc nhập giờ: <input id="hFrom" type="time" value="06:00"> - <input id="hTo" type="time" value="09:00"> <button class="btn" data-h="custom">Lưu giờ đã nhập</button></label>');
    box.onclick = e => {
      let h = e.target.dataset && e.target.dataset.h;
      if (!h) return;
      if (h === 'custom') h = $('hFrom').value + '-' + $('hTo').value;
      closeModal();
      rep.hours = 'Cấm ' + h;
      addReport(rep);
    };
  }
  function addReport(rep) {
    reports.push(rep);
    announced.add('r' + rep.t);
    store.set('reports', reports);
    drawReportMarkers();
    toast('Đã lưu báo cáo.');
  }

  // ---------- demo drive ----------
  const DEMO_FALLBACK = [[106.6980, 10.7725], [106.7003, 10.7745], [106.7031, 10.7770], [106.7055, 10.7792], [106.7078, 10.7815], [106.7100, 10.7838]];
  async function startDemo() {
    if (demo) return;
    $('gpsNote').classList.add('hidden');
    switchTab('map');
    toast('Đang chuẩn bị mô phỏng…');
    let line = DEMO_FALLBACK;
    try { line = (await fetchRoutes(HCM, [106.7218, 10.7950], false))[0].geometry.coordinates; } catch (e) { /* offline: straight fallback path */ }
    const cum = G.cumulative(line);
    demo = { line, cum, m: 0, t: 0, v: 0 };
    $('demoBadge').classList.remove('hidden');
    follow = true; $('recenterBtn').classList.add('hidden');
    lastFix = null; pos = null;
    demo.timer = setInterval(() => {
      demo.t += 0.5;
      // Cruise around 40 km/h with a burst above the limit every 40 s.
      const phase = demo.t % 40, target = phase > 22 && phase < 32 ? 68 : 30 + 12 * Math.sin(demo.t / 6);
      demo.v += Math.max(-4, Math.min(3, target - demo.v));
      demo.m += demo.v / 3.6 * 0.5;
      if (demo.m >= cum[cum.length - 1]) demo.m = 0;
      const p = G.pointAt(line, cum, demo.m);
      onLocation({ lon: p.pt[0], lat: p.pt[1], speed: demo.v / 3.6, bearing: p.bearing });
    }, 500);
  }
  function stopDemo() {
    if (!demo) return;
    clearInterval(demo.timer);
    demo = null; pos = null; lastFix = null;
    $('demoBadge').classList.add('hidden');
    document.body.classList.remove('over');
    $('overBanner').classList.add('hidden');
    $('speedVal').textContent = '0'; $('clSpeed').textContent = '0';
    if (nav) stopNav(true);
    toast('Đã dừng mô phỏng.');
    startGps();
  }

  // ---------- tabs and settings ----------
  function switchTab(tab) {
    document.querySelectorAll('#tabbar button').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
    $('clusterView').classList.toggle('hidden', tab !== 'cluster');
    $('tripView').classList.toggle('hidden', tab !== 'trip');
    $('settingsView').classList.toggle('hidden', tab !== 'settings');
    if (tab === 'trip') renderTrip();
    if (tab === 'map' && map) map.resize();
  }
  const currentTab = () => document.querySelector('#tabbar button.active').dataset.tab;

  function renderMute() { $('muteBtn').textContent = settings.alert === 'mute' ? '🔇' : settings.alert === 'beep' ? '🔔' : '🔊'; }

  function initUi() {
    document.querySelectorAll('#tabbar button').forEach(b => { b.onclick = () => switchTab(b.dataset.tab); });
    $('limitSign').onclick = pickLimit;
    $('reportBtn').onclick = openReport;
    $('recenterBtn').onclick = () => { follow = true; $('recenterBtn').classList.add('hidden'); if (pos) camera(); else toast('Chưa có vị trí của bạn.'); };
    $('dimBtn').textContent = settings.threeD ? '2D' : '3D';
    $('dimBtn').onclick = () => {
      settings.threeD = !settings.threeD; saveSettings();
      $('dimBtn').textContent = settings.threeD ? '2D' : '3D';
      if (follow && pos) camera(); else map.easeTo({ pitch: settings.threeD ? 60 : 0 });
    };
    renderMute();
    $('muteBtn').onclick = () => {
      settings.alert = settings.alert === 'mute' ? 'voice' : 'mute'; saveSettings();
      $('sAlert').value = settings.alert; renderMute();
      toast(settings.alert === 'mute' ? 'Đã tắt tiếng cảnh báo.' : 'Đã bật giọng nói cảnh báo.');
    };
    $('stopNavBtn').onclick = () => stopNav(false);
    $('demoBadge').onclick = stopDemo;
    $('hudBtn').onclick = () => $('clusterView').classList.toggle('hud');
    $('tripReset').onclick = () => { Object.assign(trip, { dist: 0, moving: 0, max: 0, sinceRest: 0, stopped: 0, restSaid: 0 }); renderTrip(); };

    const si = $('searchInput');
    si.onfocus = openSearchUi;
    si.oninput = () => { $('clearBtn').classList.toggle('hidden', !si.value); $('voiceBtn').classList.toggle('hidden', !!si.value); };
    si.onkeydown = e => { if (e.key === 'Enter') { si.blur(); searchText(si.value); } };
    $('clearBtn').onclick = () => { if (route) cancelRoute(); closeSearchUi(); };
    $('voiceBtn').onclick = () => { if (N) N.voiceSearch(); else toast('Tìm bằng giọng nói chỉ có trên điện thoại.'); };
    window.onNativeVoice = text => { openSearchUi(); si.value = text; si.oninput(); searchText(text); };
    window.onNativeVoiceError = () => toast('Máy chưa có dịch vụ nhận giọng nói của Google.');
    $('chips').onclick = e => {
      const c = e.target.dataset && e.target.dataset.chip;
      if (!c) return;
      si.blur();
      if (c === 'home' || c === 'work') {
        if (places[c]) planRoute(places[c]);
        else toast('Chưa lưu ' + (c === 'home' ? 'Nhà' : 'Cơ quan') + '. Tìm một địa điểm rồi bấm “Đặt làm ' + (c === 'home' ? 'Nhà' : 'Cơ quan') + '”.', 4500);
      } else searchChip(c);
    };

    const bind = (id, key, ev, after) => {
      const n = $(id);
      if (n.type === 'checkbox') n.checked = settings[key]; else n.value = settings[key];
      n[ev] = () => { settings[key] = n.type === 'checkbox' ? n.checked : n.type === 'range' ? +n.value : n.value; saveSettings(); if (after) after(); };
    };
    bind('sVehicle', 'vehicle', 'onchange', updateLimit);
    bind('sAlert', 'alert', 'onchange', renderMute);
    bind('sMargin', 'margin', 'oninput', () => { $('sMarginVal').textContent = settings.margin; });
    $('sMarginVal').textContent = settings.margin;
    bind('sTheme', 'theme', 'onchange', applyTheme);
    bind('sVibrate', 'vibrate', 'onchange');
    bind('sAhead', 'ahead', 'onchange');
    bind('sLimitVoice', 'limitVoice', 'onchange');
    bind('sAutoUpdate', 'autoUpdate', 'onchange');
    bind('sWifiOnly', 'wifiOnly', 'onchange');
    bind('sBackground', 'background', 'onchange', () => { if (N) N.setBackground(settings.background); });
    if (N) N.setBackground(settings.background);
    $('demoBtn').onclick = () => demo ? stopDemo() : startDemo();
    $('clearDataBtn').onclick = () => {
      overrides = {}; reports = [];
      store.set('overrides', overrides); store.set('reports', reports);
      drawReportMarkers(); updateLimit();
      toast('Đã xoá.');
    };

    window.onNativeBack = () => {
      if (!$('modal').classList.contains('hidden')) { closeModal(); return true; }
      if (currentTab() !== 'map') { switchTab('map'); return true; }
      if (route) { cancelRoute(); closeSearchUi(); return true; }
      if (searchOpen || !$('sheet').classList.contains('hidden')) { closeSearchUi(); return true; }
      return false;
    };
    setInterval(applyTheme, 60000);
  }

  initUi();
  initOffline();
  initMap();
  startGps();
  window.__siri = { startDemo, stopDemo, state: () => ({ pos, limit, nav: !!nav, road: { ways: road.ways.length, pois: road.pois.length, urban: road.urban }, trip }) };
})();
