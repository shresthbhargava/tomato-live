/**
 * Load simulator: 100 moving riders, 200 orders (override with env).
 *   BASE_URL=http://localhost:3100 WEBHOOK_SECRET=whsec_aiopen_r2_test npm run simulate
 * Riders ping every PING_MS, poll offers every second, accept greedily (sometimes twice in parallel to
 * provoke races), drive to the restaurant and the customer at an accelerated speed, and deliver.
 * At the end it verifies: zero double assignment, capacity never exceeded, all orders delivered.
 */
import { createHmac, randomUUID } from 'node:crypto';

const BASE = process.env.BASE_URL ?? 'http://localhost:3100';
const SECRET = process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const RIDERS = Number(process.env.RIDERS ?? 100);
const ORDERS = Number(process.env.ORDERS ?? 200);
const RESTAURANTS = Number(process.env.RESTAURANTS ?? 25);
const CUSTOMERS = Number(process.env.CUSTOMERS ?? 80);
const ORDER_WINDOW_MS = Number(process.env.ORDER_WINDOW_MS ?? 60000);
const PING_MS = Number(process.env.PING_MS ?? 5000);
const SPEED_KMH = Number(process.env.SIM_SPEED_KMH ?? 600); // accelerated so a run takes ~2 min
const IGNORE_RATE = Number(process.env.IGNORE_RATE ?? 0.1); // riders sometimes ignore an offer -> timeout path
const near = { lat: Number(process.env.LAT ?? 12.9716), lng: Number(process.env.LNG ?? 77.5946) };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const http = { statuses: new Map<string, number>(), slow: 0, maxMs: 0, netErrors: 0 };
async function call(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
  const raw = body === undefined ? undefined : JSON.stringify(body);
  const t = Date.now();
  try {
    const res = await fetch(BASE + path, {
      method, body: raw, signal: AbortSignal.timeout(15000),
      headers: { ...(raw ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    });
    const text = await res.text();
    let json: any; try { json = JSON.parse(text); } catch { json = text; }
    const key = `${res.status}${res.status >= 400 && json?.error?.code ? ' ' + json.error.code : ''}`;
    http.statuses.set(key, (http.statuses.get(key) ?? 0) + 1);
    return { status: res.status, body: json };
  } catch (e: any) {
    http.netErrors++;
    const key = `net ${e?.name === 'TimeoutError' ? 'timeout' : e?.cause?.code ?? e?.message}`;
    http.statuses.set(key, (http.statuses.get(key) ?? 0) + 1);
    return { status: 0, body: null };
  } finally {
    const ms = Date.now() - t;
    if (ms > 3000) http.slow++;
    http.maxMs = Math.max(http.maxMs, ms);
  }
}

interface P { lat: number; lng: number }
const km = (a: P, b: P) => {
  const R = 6371, r = Math.PI / 180;
  const s = Math.sin(((b.lat - a.lat) * r) / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(((b.lng - a.lng) * r) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
};
const moveToward = (a: P, b: P, stepKm: number): P => {
  const d = km(a, b);
  if (d <= stepKm || d === 0) return { ...b };
  const f = stepKm / d;
  return { lat: a.lat + (b.lat - a.lat) * f, lng: a.lng + (b.lng - a.lng) * f };
};

const stats = {
  created: 0, assigned: 0, delivered: 0, acceptOk: 0, accept409: 0, offersIgnored: 0,
  assignLatency: [] as number[], acceptWinners: new Map<string, string[]>(), maxLoad: 0, errors: 0,
};

async function main() {
  console.log(`simulating against ${BASE}: ${RIDERS} riders, ${ORDERS} orders`);
  const a = await call('POST', '/api/eval/actors', undefined, { riders: RIDERS, restaurants: RESTAURANTS, customers: CUSTOMERS, near, rider_capacity: 2 });
  if (a.status !== 201) throw new Error(`eval actors failed: ${a.status} ${JSON.stringify(a.body)}`);
  const { riders, restaurants, customers } = a.body;
  const t0 = Date.now();
  const readyAt = new Map<string, number>();
  let done = false;

  // ---- riders ----
  const riderLoops = riders.map(async (r: any, idx: number) => {
    let pos: P = { lat: near.lat + (Math.random() - 0.5) * 0.04, lng: near.lng + (Math.random() - 0.5) * 0.04 };
    const jobs: { id: string; pickup: P; dropoff: P; picked: boolean }[] = [];
    let lastPing = 0;
    await sleep(idx * 20);
    while (!done) {
      const tick = Date.now();
      // move
      const target = jobs.find((j) => !j.picked)?.pickup ?? jobs[0]?.dropoff;
      if (target) pos = moveToward(pos, target, (SPEED_KMH * 1) / 3600);
      if (tick - lastPing >= PING_MS) {
        lastPing = tick;
        call('POST', `/api/riders/${r.id}/location`, r.token, { ...pos, speed_kmh: 22 }).catch(() => stats.errors++);
      }
      // arrive?
      for (const j of [...jobs]) {
        if (!j.picked && km(pos, j.pickup) < 0.05) {
          const u = await call('POST', `/api/orders/${j.id}/status`, r.token, { status: 'PICKED_UP' });
          if (u.status === 200) j.picked = true;
          else if (u.status === 409) {
            const o = await call('GET', `/api/orders/${j.id}`, r.token);
            if (o.body?.status === 'PICKED_UP' || o.body?.status === 'DELIVERED') j.picked = true; else stats.errors++;
          } else stats.errors++;
        } else if (j.picked && km(pos, j.dropoff) < 0.05 && jobs.find((x) => !x.picked) === undefined) {
          const u = await call('POST', `/api/orders/${j.id}/status`, r.token, { status: 'DELIVERED' });
          if (u.status === 200) { stats.delivered++; jobs.splice(jobs.indexOf(j), 1); }
          else if (u.status === 409) {
            // an earlier attempt may have succeeded server-side while the response was lost: check the truth
            const o = await call('GET', `/api/orders/${j.id}`, r.token);
            if (o.body?.status === 'DELIVERED') { stats.delivered++; jobs.splice(jobs.indexOf(j), 1); } else stats.errors++;
          } else stats.errors++;
        }
      }
      // offers
      const offers = (await call('GET', `/api/riders/${r.id}/offers`, r.token)).body?.offers ?? [];
      for (const off of offers) {
        if (Math.random() < IGNORE_RATE) { stats.offersIgnored++; continue; }
        const tries = await Promise.all([0, 1].map(() => call('POST', `/api/riders/${r.id}/offers/${off.offer_id}/accept`, r.token)));
        for (const t of tries) {
          if (t.status === 200) {
            stats.acceptOk++;
            const list = stats.acceptWinners.get(off.order_id) ?? [];
            list.push(r.id);
            stats.acceptWinners.set(off.order_id, list);
            const o = t.body.order;
            jobs.push({ id: o.id, pickup: o.pickup, dropoff: o.dropoff, picked: false });
            stats.assigned++;
            stats.maxLoad = Math.max(stats.maxLoad, jobs.length);
            const ra = readyAt.get(o.id); if (ra) stats.assignLatency.push(Date.now() - ra);
          } else stats.accept409++;
        }
      }
      await sleep(Math.max(0, 1000 - (Date.now() - tick)));
    }
  });

  // ---- orders ----
  const orderFlows = Array.from({ length: ORDERS }, async (_, i) => {
    await sleep(Math.random() * ORDER_WINDOW_MS);
    const c = customers[i % customers.length];
    const rest = restaurants[i % restaurants.length];
    const o = await call('POST', '/api/orders', c.token, { restaurant_id: rest.id, items: [{ name: 'Meal', price: 150 + (i % 7) * 20, qty: 1 }] }, { 'idempotency-key': randomUUID() });
    if (o.status !== 201) { stats.errors++; return; }
    stats.created++;
    const raw = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: o.body.id, amount: o.body.total } });
    const t = Math.floor(Date.now() / 1000);
    const sig = `t=${t},v1=${createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex')}`;
    const p = await call('POST', '/api/payments/webhook', undefined, JSON.parse(raw), { 'x-signature': sig }).catch(() => ({ status: 0 }));
    if (p.status !== 200) { stats.errors++; return; }
    await call('POST', `/api/orders/${o.body.id}/status`, rest.token, { status: 'ACCEPTED' });
    await sleep(1000 + Math.random() * 3000); // "cooking"
    const rdy = await call('POST', `/api/orders/${o.body.id}/status`, rest.token, { status: 'READY' });
    if (rdy.status === 200) readyAt.set(o.body.id, Date.now()); else stats.errors++;
  });

  const progress = setInterval(() => {
    console.log(`t=${Math.round((Date.now() - t0) / 1000)}s created=${stats.created} assigned=${stats.assigned} delivered=${stats.delivered} 409s=${stats.accept409} ignored=${stats.offersIgnored} errors=${stats.errors} slow>3s=${http.slow} max=${http.maxMs}ms net=${http.netErrors}`);
  }, 5000);

  await Promise.all(orderFlows);
  const deadline = Date.now() + Number(process.env.MAX_WAIT_MS ?? 240000);
  while (stats.delivered < stats.created && Date.now() < deadline) await sleep(500);
  done = true;
  clearInterval(progress);
  await Promise.all(riderLoops);

  const doubles = [...stats.acceptWinners.entries()].filter(([, w]) => w.length > 1);
  const lat = stats.assignLatency.sort((x, y) => x - y);
  const pct = (p: number) => lat.length ? lat[Math.min(lat.length - 1, Math.floor(lat.length * p))] : null;
  const report = {
    seconds: Math.round((Date.now() - t0) / 1000),
    orders_created: stats.created, orders_assigned: stats.assigned, orders_delivered: stats.delivered,
    double_assignments: doubles.length, max_orders_held_by_one_rider: stats.maxLoad,
    accept_ok: stats.acceptOk, accept_rejected_409: stats.accept409, offers_ignored_to_test_timeout: stats.offersIgnored,
    ready_to_assigned_ms: { p50: pct(0.5), p95: pct(0.95), max: lat[lat.length - 1] ?? null },
    errors: stats.errors,
    http_statuses: Object.fromEntries(http.statuses), slow_requests_over_3s: http.slow, slowest_request_ms: http.maxMs,
  };
  console.log(JSON.stringify(report, null, 2));
  const ok = doubles.length === 0 && stats.maxLoad <= 2 && stats.delivered === stats.created;
  console.log(ok ? 'PASS' : 'FAIL');
  process.exit(ok ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
