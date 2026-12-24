// Tomato Live demo console: helpers shared by the journey, live city and race pages.
// Plain browser JS, no build step. Everything hangs off window.TL.
(() => {
  const $ = (s, el = document) => el.querySelector(s);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random());

  /** fetch wrapper: never throws on HTTP errors, returns { status, data, ms }. */
  async function api(method, path, { token, body, headers = {} } = {}) {
    const t0 = performance.now();
    let res;
    try {
      res = await fetch(path, {
        method,
        headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: 'Bearer ' + token } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (e) {
      return { status: 0, data: { error: { code: 'NETWORK', message: String(e.message || e) } }, ms: performance.now() - t0 };
    }
    let data = null; try { data = await res.json(); } catch {}
    return { status: res.status, data, ms: performance.now() - t0 };
  }
  const errText = (r) => (r.data && r.data.error ? r.data.error.message + ' (' + r.data.error.code + ')' : 'HTTP ' + r.status);

  // ---------- geography ----------
  const jitter = (c, km) => {
    const r = km * Math.sqrt(Math.random()), t = Math.random() * 2 * Math.PI;
    return { lat: c.lat + (r * Math.cos(t)) / 111.32, lng: c.lng + (r * Math.sin(t)) / (111.32 * Math.cos(c.lat * Math.PI / 180)) };
  };
  function haversine(a, b) {
    const R = 6371, dLat = (b.lat - a.lat) * Math.PI / 180, dLng = (b.lng - a.lng) * Math.PI / 180;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * Math.PI / 180) * Math.cos(b.lat * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }
  /** move from a towards b by at most km; returns { pos, arrived } */
  function stepTowards(a, b, km) {
    const d = haversine(a, b);
    if (d <= km || d === 0) return { pos: { ...b }, arrived: true };
    const f = km / d;
    return { pos: { lat: a.lat + (b.lat - a.lat) * f, lng: a.lng + (b.lng - a.lng) * f }, arrived: false };
  }
  // a random spot near central Bengaluru, so parallel demos don't share riders
  const randomCenter = () => jitter({ lat: 12.9716, lng: 77.5946 }, 12);

  // ---------- SVG map ----------
  const NS = 'http://www.w3.org/2000/svg';
  function el(tag, attrs, parent) {
    const n = document.createElementNS(NS, tag);
    for (const k in attrs) {
      const v = String(attrs[k]);
      // SVG presentation attributes can't resolve CSS variables, inline styles can
      if ((k === 'fill' || k === 'stroke') && v.startsWith('var(')) n.style[k] = v; else n.setAttribute(k, v);
    }
    if (parent) parent.appendChild(n);
    return n;
  }

  /**
   * Turns an empty <svg viewBox="0 0 600 600"> into a city map centred on `center`,
   * spanKm kilometres either side. Returns the projection and the layer groups.
   */
  function createMap(svg, center, spanKm = 3.2) {
    svg.innerHTML = '';
    const defs = el('defs', {}, svg);
    const f = el('filter', { id: svg.id + '-glow', x: '-50%', y: '-50%', width: '200%', height: '200%' }, defs);
    el('feGaussianBlur', { stdDeviation: 3, result: 'b' }, f);
    const m = el('feMerge', {}, f); el('feMergeNode', { in: 'b' }, m); el('feMergeNode', { in: 'SourceGraphic' }, m);
    const L = {};
    for (const name of ['roads', 'routes', 'places', 'riders', 'labels']) L[name] = el('g', {}, svg);
    const map = { center, svg, layers: L, glow: `url(#${svg.id}-glow)` };
    const k = 300 / spanKm;
    map.proj = (p) => ({
      x: 300 + (p.lng - center.lng) * 111.32 * Math.cos(center.lat * Math.PI / 180) * k,
      y: 300 - (p.lat - center.lat) * 111.32 * k,
    });
    drawRoads(L.roads);
    return map;
  }

  function drawRoads(g) {
    el('rect', { x: 0, y: 0, width: 600, height: 600, fill: 'var(--map-ground)' }, g);
    el('path', { d: 'M420 70c40-10 90 10 100 55s-30 80-75 78-70-30-72-62 10-63 47-71z', fill: 'var(--map-water)' }, g);
    el('rect', { x: 70, y: 380, width: 110, height: 85, fill: 'var(--map-park)' }, g);
    let seed = 7; const rnd = () => (seed = (seed * 9301 + 49297) % 233280) / 233280;
    for (let i = 0; i < 15; i++) {
      const x = 20 + i * 40 + rnd() * 14, y = 20 + i * 40 + rnd() * 14;
      el('line', { x1: x, y1: 0, x2: x + rnd() * 30 - 15, y2: 600, stroke: 'var(--map-street)', 'stroke-width': 2 }, g);
      el('line', { x1: 0, y1: y, x2: 600, y2: y + rnd() * 30 - 15, stroke: 'var(--map-street)', 'stroke-width': 2 }, g);
    }
    for (const d of ['M0 330 C 160 300, 300 360, 600 280', 'M250 0 C 270 200, 210 380, 290 600', 'M0 90 L 600 520']) {
      el('path', { d, fill: 'none', stroke: 'var(--map-casing)', 'stroke-width': 11, 'stroke-linecap': 'round' }, g);
      el('path', { d, fill: 'none', stroke: 'var(--map-arterial)', 'stroke-width': 7, 'stroke-linecap': 'round' }, g);
    }
  }

  function restaurantPin(g, p, label) {
    const t = el('g', { transform: `translate(${p.x},${p.y})` }, g);
    el('path', { d: 'M0 0c-8-12-13-17-13-25a13 13 0 0 1 26 0c0 8-5 13-13 25z', fill: 'var(--primary)', stroke: 'var(--background)', 'stroke-width': 2 }, t);
    el('circle', { cx: 0, cy: -25, r: 4.5, fill: 'var(--background)' }, t);
    if (label) { const x = el('text', { x: 0, y: -42, 'text-anchor': 'middle', 'font-size': 12, 'font-weight': 700, fill: 'var(--foreground)' }, t); x.textContent = label; }
    return t;
  }
  function housePin(g, p, label, done) {
    const t = el('g', { transform: `translate(${p.x},${p.y})` }, g);
    el('path', { d: 'M-9 2v-11l9-8 9 8v11z', fill: done ? 'var(--go)' : 'var(--foreground)', stroke: 'var(--background)', 'stroke-width': 2 }, t);
    if (label) { const x = el('text', { x: 0, y: 16, 'text-anchor': 'middle', 'font-size': 11, 'font-weight': 600, fill: 'var(--muted-foreground)' }, t); x.textContent = label; }
    return t;
  }
  /** state: 'free' | 'offered' | 'assigned' | 'offline' */
  function riderDot(g, p, state, label) {
    const color = { free: 'var(--rider-free)', offered: 'var(--accent)', assigned: 'var(--go)', offline: 'var(--muted)' }[state];
    if (state === 'offered') el('circle', { class: 'ring', cx: p.x, cy: p.y, r: 20, fill: 'none', stroke: 'var(--accent)', 'stroke-width': 2.5 }, g);
    el('circle', { cx: p.x, cy: p.y, r: state === 'assigned' ? 8 : 6.5, fill: color, stroke: 'var(--background)', 'stroke-width': 2.5 }, g);
    if (label) {
      const t = el('text', { x: p.x + 11, y: p.y - 9, 'font-size': 12.5, 'font-weight': 700, fill: state === 'offered' ? 'var(--accent)' : 'var(--foreground)' }, g);
      t.textContent = label;
    }
  }

  const clock = (d) => new Date(d).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const secs = (ms) => (ms < 1000 ? Math.max(0, Math.round(ms)) + ' ms' : (ms < 10000 ? (ms / 1000).toFixed(1) : Math.round(ms / 1000)) + ' s');
  function pct(values, p) {
    if (!values.length) return null;
    const s = [...values].sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
  }

  function feed(ul, kind, detail, cls) {
    if (ul.dataset.started !== '1') { ul.innerHTML = ''; ul.dataset.started = '1'; }
    const li = document.createElement('li');
    li.innerHTML = '<time></time><span class="kind"></span><span class="detail"></span>';
    li.querySelector('time').textContent = clock(Date.now());
    const k = li.querySelector('.kind'); k.textContent = kind; k.classList.add('k-' + (cls || kind));
    li.querySelector('.detail').textContent = detail;
    ul.prepend(li);
    while (ul.children.length > 120) ul.lastChild.remove();
  }

  // ---------- replay ----------
  const EVENT_WORDS = {
    ORDER_PLACED: ['Order placed', 'one order, however many retries'], PAYMENT_SUCCEEDED: ['Paid', 'signed webhook verified'], PAYMENT_APPLIED: ['Paid', 'signed webhook verified'],
    OFFER_CREATED: ['Offer sent', ''], OFFER_EXPIRED: ['Offer expired', 'no answer in time, moved on'], OFFER_REJECTED: ['Offer declined', ''],
    RIDER_ASSIGNED: ['Rider assigned', 'one accept won'], STATUS_CHANGED: ['Status', ''],
  };
  function describe(e) {
    if (e.to_status && (e.type === 'STATUS_CHANGED' || e.type === 'STATUS')) {
      const words = { ACCEPTED: 'Kitchen accepted', READY: 'Food ready, dispatch starts', PICKED_UP: 'Picked up', DELIVERED: 'Delivered', CANCELLED: 'Cancelled' };
      return [words[e.to_status] || e.to_status, e.from_status ? `${e.from_status} to ${e.to_status}` : ''];
    }
    const [what, sub] = EVENT_WORDS[e.type] || [e.type.replace(/_/g, ' ').toLowerCase().replace(/^./, (c) => c.toUpperCase()), ''];
    let extra = sub;
    if (e.type === 'OFFER_CREATED' && e.data) extra = `to a rider ${e.data.distance_km} km away, searched ${e.data.radius_km} km${e.data.batched ? ', batched with another order on the way' : ''}`;
    if (e.type === 'OFFER_EXPIRED' && e.data && e.data.late_accept) extra = 'rider tapped after the window closed';
    return [what, extra];
  }

  let replayRoot = null;
  /**
   * Full-screen replay of one order: its event timeline plus the rider's recorded route,
   * scrubbable. Needs a token that may view the order (the customer's, in the demo).
   */
  async function openReplay({ orderId, token, title }) {
    if (!replayRoot) {
      replayRoot = document.createElement('div');
      replayRoot.className = 'replay'; replayRoot.hidden = true;
      replayRoot.setAttribute('role', 'dialog'); replayRoot.setAttribute('aria-modal', 'true'); replayRoot.setAttribute('aria-labelledby', 'rp-title');
      replayRoot.innerHTML = `
        <div class="replay-box">
          <div class="map"><svg id="rp-map" viewBox="0 0 600 600" role="img" aria-label="Replay map"></svg></div>
          <div class="replay-side">
            <div class="replay-head"><div><h2 id="rp-title">Replay</h2><p id="rp-sub"></p></div><button id="rp-close">Close</button></div>
            <div class="scrub"><button class="primary" id="rp-play">Play</button><label class="sr" for="rp-range">Time</label><input type="range" id="rp-range" min="0" max="1000" value="0"><output id="rp-time">0 s</output></div>
            <ol class="tl" id="rp-tl"></ol>
          </div>
        </div>`;
      document.body.appendChild(replayRoot);
      $('#rp-close', replayRoot).addEventListener('click', closeReplay);
      replayRoot.addEventListener('click', (e) => { if (e.target === replayRoot) closeReplay(); });
      document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !replayRoot.hidden) closeReplay(); });
    }
    const R = replayRoot;
    R.hidden = false; $('#rp-title', R).textContent = title || 'Replay'; $('#rp-sub', R).textContent = 'Loading the order’s history…';
    $('#rp-tl', R).innerHTML = '';
    $('#rp-close', R).focus();
    const r = await api('GET', `/api/orders/${orderId}/replay`, { token });
    if (r.status !== 200) { $('#rp-sub', R).textContent = 'Could not load it: ' + errText(r); return; }
    const { order, events, path } = r.data;
    const t0 = new Date(events[0].created_at).getTime();
    const tEnd = Math.max(new Date(events[events.length - 1].created_at).getTime(), path.length ? path[path.length - 1].t : 0);
    const dur = Math.max(1000, tEnd - t0);
    $('#rp-sub', R).textContent = `${events.length} events · ${path.length} rider positions · ${secs(dur)} from order to ${order.status.toLowerCase()}`;

    const mid = { lat: (order.pickup.lat + order.dropoff.lat) / 2, lng: (order.pickup.lng + order.dropoff.lng) / 2 };
    const pts = [order.pickup, order.dropoff, ...path];
    const span = Math.max(1, ...pts.map((p) => haversine(mid, p))) * 1.35;
    const map = createMap($('#rp-map', R), mid, span);
    const A = map.proj(order.pickup), B = map.proj(order.dropoff);
    restaurantPin(map.layers.places, A); housePin(map.layers.places, B, '', order.status === 'DELIVERED');

    const tl = $('#rp-tl', R);
    const items = events.map((e) => {
      const at = new Date(e.created_at).getTime() - t0;
      const [what, sub] = describe(e);
      const li = document.createElement('li');
      li.innerHTML = '<time></time><span class="what"><span class="sub"></span></span>';
      li.querySelector('time').textContent = '+' + secs(at);
      li.querySelector('.what').prepend(what);
      li.querySelector('.sub').textContent = sub;
      li.addEventListener('click', () => { setT(at); stop(); });
      tl.appendChild(li);
      return { at, li };
    });

    const range = $('#rp-range', R), out = $('#rp-time', R);
    let cur = 0;
    function riderAt(ms) {
      const abs = t0 + ms;
      if (!path.length || abs < path[0].t) return null;
      let i = path.findIndex((p) => p.t > abs);
      if (i === -1) return path[path.length - 1];
      const a = path[i - 1], b = path[i], f = (abs - a.t) / Math.max(1, b.t - a.t);
      return { lat: a.lat + (b.lat - a.lat) * f, lng: a.lng + (b.lng - a.lng) * f };
    }
    function setT(ms) {
      cur = Math.max(0, Math.min(dur, ms));
      range.value = String(Math.round((cur / dur) * 1000));
      out.textContent = '+' + secs(cur);
      const g = map.layers.routes; g.innerHTML = '';
      const done = path.filter((p) => p.t <= t0 + cur).map(map.proj);
      const pos = riderAt(cur);
      if (pos) done.push(map.proj(pos));
      if (done.length > 1) el('polyline', { points: done.map((p) => `${p.x},${p.y}`).join(' '), fill: 'none', stroke: 'var(--go)', 'stroke-width': 3, 'stroke-linejoin': 'round', filter: map.glow }, g);
      map.layers.riders.innerHTML = '';
      if (pos) riderDot(map.layers.riders, map.proj(pos), 'assigned');
      let last = -1; items.forEach((it, i) => { if (it.at <= cur) last = i; });
      items.forEach((it, i) => { it.li.classList.toggle('past', i < last); it.li.classList.toggle('now', i === last); });
    }
    range.oninput = () => { stop(); setT((Number(range.value) / 1000) * dur); };
    let raf = null;
    function stop() { if (raf) cancelAnimationFrame(raf); raf = null; $('#rp-play', R).textContent = 'Play'; }
    function play() {
      if (cur >= dur) setT(0);
      $('#rp-play', R).textContent = 'Pause';
      const speed = dur / 12000; // whole order in about 12 s
      let last = performance.now();
      const tick = (now) => { setT(cur + (now - last) * speed); last = now; if (cur < dur) raf = requestAnimationFrame(tick); else stop(); };
      raf = requestAnimationFrame(tick);
    }
    $('#rp-play', R).onclick = () => (raf ? stop() : play());
    R._stop = stop;
    setT(0); play();
  }
  function closeReplay() { if (replayRoot) { replayRoot._stop && replayRoot._stop(); replayRoot.hidden = true; } }

  window.TL = { $, sleep, uuid, api, errText, jitter, haversine, stepTowards, randomCenter, el, createMap, restaurantPin, housePin, riderDot, clock, secs, pct, feed, openReplay };
})();
